//! Headless local analysis. SQL/CSV assets are embedded; no Python or network is used.
mod db;
pub mod error;
pub mod export;
pub mod files;
pub mod levels;
pub mod owner;
mod ranking;
mod replay;
pub mod report;
pub mod schematics;
pub mod timeline;
mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded.rs"));
}
use db::{rows, InterruptGuard};
use duckdb::Connection;
pub use error::{EngineError, ErrorKind, ExportError, Result};
pub use export::{CancelToken, CliExporter, Exporter, Stage};
pub use ranking::Combined;
pub use replay::RoundReplay;
pub use report::MatchReport;
use std::{
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

/// Local account identity, deliberately neither serializable nor printable.
#[derive(Clone, PartialEq, Eq)]
pub struct AccountKey(String);
impl AccountKey {
    /// For the native settings file only. Never include this value in IPC or diagnostics.
    pub fn local_settings_value(&self) -> &str {
        &self.0
    }
    pub fn from_local(value: impl Into<String>) -> Self {
        Self(value.into())
    }
}
pub struct PlayerIdentity {
    pub player_state: i64,
    pub account: AccountKey,
}
#[derive(Debug, Default, Clone, Copy)]
pub struct Timings {
    pub export_seconds: f64,
    pub pipeline_seconds: f64,
    pub ranking_seconds: f64,
    pub replay_seconds: f64,
}
#[derive(Default)]
pub struct Options {
    pub keep: bool,
    pub selected: Option<AccountKey>,
    /// DuckDB worker threads for this analysis (None = DuckDB's default, every core). The App's import service
    /// shares the cores between jobs that run at the same time (`service.rs` job policy).
    pub threads: Option<usize>,
}

pub struct Analysis {
    pub report: MatchReport,
    pub identities: Vec<PlayerIdentity>,
    pub timings: Timings,
    pub kept_export: Option<PathBuf>,
    pub(crate) con: Connection,
    pub(crate) match_id: String,
    /// TD-2: what the levels step did (the read-back whitelist's map vocabulary after `compact()`).
    pub(crate) levels_built: levels::Built,
    /// PERF-5b: the owner lock of a staged kept export (`kept_prefix` other than `KEPT_PREFIX`), until the App takes
    /// it over (`take_kept_lock`).
    kept_lock: Option<owner::OwnerLock>,
    // PERF-5b: the working directory's owner lock. Declared before `_job` so that it is dropped (unlocked and closed)
    // before the directory is removed: Windows cannot remove a file that is still open.
    job_lock: Option<owner::OwnerLock>,
    // Own the job until drop (or `release_job`); compact() removes raw views and pipeline intermediates.
    _job: Option<tempfile::TempDir>,
    owned_export: Option<PathBuf>,
}
impl Analysis {
    /// Remove the analysis' working directory (`engine-job-*`: the reference CSVs the pipeline read) now instead of
    /// on drop. Call it only after `compact()`: the compacted connection holds every retained table in memory and
    /// reads no file of it. An analysis the App keeps for its whole run would otherwise hold the directory until the
    /// process drops it, and a process that ends without dropping it (killed, crashed, or quit without closing the
    /// window) leaves it behind (PERF-5). A failed removal is returned and not retried; the App sweeps leftovers.
    /// PERF-5b: its owner lock is released first; a directory that is already gone counts as removed.
    pub fn release_job(&mut self) -> std::io::Result<()> {
        drop(self.job_lock.take());
        match self._job.take().map(tempfile::TempDir::close) {
            Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
    /// PERF-5b: hand over the owner lock of a staged kept export (`analyze_with_kept_prefix` with a prefix other
    /// than `KEPT_PREFIX`) to whoever publishes or removes it. None when there is no staged export, or its lock could
    /// not be taken (the directory then has no lock file).
    pub fn take_kept_lock(&mut self) -> Option<owner::OwnerLock> {
        self.kept_lock.take()
    }
    /// Delete owned exports; materialized output tables stay open, raw views do not.
    pub fn discard_export(&mut self) -> Result<()> {
        if self.kept_export.is_none() {
            if let Some(path) = self.owned_export.take() {
                fs::remove_dir_all(path)?;
            }
        }
        Ok(())
    }
    pub fn account_for(&self, player_state: i64) -> Option<&AccountKey> {
        self.identities
            .iter()
            .find(|p| p.player_state == player_state)
            .map(|p| &p.account)
    }
    /// Read-only diagnostics for local tests. Never send this connection over IPC.
    pub fn connection(&self) -> &Connection {
        &self.con
    }
}

pub fn analyze(
    input: &Path,
    exporter: &dyn Exporter,
    options: &Options,
    progress: &dyn Fn(Stage),
    cancel: &CancelToken,
) -> Result<Analysis> {
    analyze_with_cache(input, exporter, options, progress, cancel, None)
}

/// Name prefix of a kept export (`Options::keep`) below the cache.
pub const KEPT_PREFIX: &str = "engine-kept-";
/// Name prefix of an analysis' working directory below the cache (removed with the analysis, or by `release_job`).
pub const JOB_PREFIX: &str = "engine-job-";

/// The cache directory `analyze_with_cache` would use for `path`: created if missing, canonical, and refused inside
/// OneDrive (also through a symlink). The App validates its cache with this before it sweeps leftovers there
/// (PERF-5), so a sweep never runs in a directory the analysis would refuse.
pub fn validate_cache(path: &Path) -> Result<PathBuf> {
    db::validate_cache(path.to_owned())
}

/// Analyze inside a validated app-owned cache without changing global environment.
pub fn analyze_with_cache(
    input: &Path,
    exporter: &dyn Exporter,
    options: &Options,
    progress: &dyn Fn(Stage),
    cancel: &CancelToken,
    cache: Option<&Path>,
) -> Result<Analysis> {
    analyze_with_kept_prefix(input, exporter, options, progress, cancel, cache, KEPT_PREFIX)
}

/// `analyze_with_cache` with the kept export created under `kept_prefix` instead of `KEPT_PREFIX`. The App stages
/// it under a name its cache scan never reads, writes the replay's SHA-256 marker inside, and only then renames it to
/// `KEPT_PREFIX` (PERF-4). The analysis reads the export at this path until `compact()`.
pub fn analyze_with_kept_prefix(
    input: &Path,
    exporter: &dyn Exporter,
    options: &Options,
    progress: &dyn Fn(Stage),
    cancel: &CancelToken,
    cache: Option<&Path>,
    kept_prefix: &str,
) -> Result<Analysis> {
    cancel.check()?;
    let metadata = fs::metadata(input).map_err(|e| {
        EngineError::new(
            if e.kind() == std::io::ErrorKind::NotFound {
                ErrorKind::NotFound
            } else {
                ErrorKind::Unreadable
            },
            e.to_string(),
        )
    })?;
    let cache = match cache {
        Some(path) => db::validate_cache(path.to_owned())?,
        None => db::cache_root()?,
    };
    // PERF-5b: each directory gets its owner lock right after it is created (`owner`). In between it has no lock
    // file, and a sweep would judge it by age alone, but it has just been created, so it is not old enough to be
    // swept. Each lock is declared after its directory, so an early return drops (unlocks) it before the directory
    // is removed. A published kept export (`KEPT_PREFIX`, the command line's `--keep`) is never swept: no lock.
    let job = tempfile::Builder::new()
        .prefix(JOB_PREFIX)
        .tempdir_in(&cache)?;
    let job_lock = owner::OwnerLock::acquire(job.path());
    let owned_export = !metadata.is_dir();
    let retained = if options.keep && owned_export {
        Some(
            tempfile::Builder::new()
                .prefix(kept_prefix)
                .tempdir_in(&cache)?,
        )
    } else {
        None
    };
    let kept_lock = retained
        .as_ref()
        .filter(|_| kept_prefix != KEPT_PREFIX)
        .and_then(|dir| owner::OwnerLock::acquire(dir.path()));
    let mut timings = Timings::default();
    let export_dir = if owned_export {
        let path = retained.as_ref().unwrap_or(&job).path().join("replay");
        timings.export_seconds = exporter.export(input, &path, progress, cancel)?.seconds;
        path
    } else {
        input.canonicalize()?
    };
    export::validate_manifest(&export_dir)?;
    cancel.check()?;
    progress(Stage::Analyzing);
    let started = Instant::now();
    let refs = job.path().join("ref");
    fs::create_dir(&refs)?;
    for (name, content) in embedded::CSV {
        fs::write(refs.join(name), content)?;
    }
    let con = db::connection()?;
    if let Some(threads) = options.threads {
        con.execute_batch(&format!("SET threads = {}", threads.max(1)))?;
    }
    let guard = InterruptGuard::new(&con, cancel);
    let export_literal = db::literal(&export_dir)?;
    let ref_literal = db::literal(&refs)?;
    for (name, sql) in embedded::SQL {
        cancel.check()?;
        let sql_started = Instant::now();
        let fast_asof = db::uses_fast_asof(name);
        if fast_asof {
            con.execute_batch(db::FAST_ASOF_ON)?;
        }
        let result = con.execute_batch(
            &sql.replace("{export_dir}", &export_literal)
                .replace("{ref_dir}", &ref_literal),
        );
        if fast_asof {
            con.execute_batch(db::FAST_ASOF_OFF)?;
        }
        cancel.check()?;
        result.map_err(|e| EngineError::new(ErrorKind::PipelineFailed, format!("{name}: {e}")))?;
        if name.starts_with("80_") {
            timings.replay_seconds += sql_started.elapsed().as_secs_f64();
        }
    }
    if con.query_row(
        "SELECT count(*) FROM checks WHERE status = 'fail'",
        [],
        |r| r.get::<_, i64>(0),
    )? > 0
    {
        return Err(EngineError::new(
            ErrorKind::CheckFailed,
            "pipeline cross-check failed",
        ));
    }
    let match_id: String = con.query_row("SELECT match_id FROM match", [], |r| r.get(0))?;
    // A replay identifier is derived from the match, never from a user-controlled path.
    let replay = match_id.chars().take(8).collect::<String>();
    let identities = rows(
        &con,
        "SELECT player_state, subject FROM players ORDER BY player_state",
        [],
    )?
    .into_iter()
    .map(|p| {
        Ok(PlayerIdentity {
            player_state: p["player_state"]
                .as_i64()
                .ok_or_else(|| EngineError::new(ErrorKind::Corrupt, "player state missing"))?,
            account: AccountKey::from_local(
                p["subject"]
                    .as_str()
                    .ok_or_else(|| EngineError::new(ErrorKind::Corrupt, "account missing"))?,
            ),
        })
    })
    .collect::<Result<Vec<_>>>()?;
    let scoreboard = report::scoreboard(
        &con,
        &replay,
        options.selected.as_ref().map(|p| p.0.as_str()),
    )?;
    timings.pipeline_seconds = started.elapsed().as_secs_f64();
    progress(Stage::Ranking);
    cancel.check()?;
    let started = Instant::now();
    let ranking_result = ranking::match_ranking(&con);
    cancel.check()?;
    let ranking = ranking_result?;
    timings.ranking_seconds = started.elapsed().as_secs_f64();
    let report_result: Result<MatchReport> = (|| {
        Ok(MatchReport {
        schema: 1, scoreboard, ranking,
        detector_compare: report::table(&con, "SELECT * FROM detector_compare ORDER BY player_state, metric_id")?,
        detector_events: report::table(&con, "SELECT * FROM detector_events ORDER BY player_state, group_id, event_type, time_ms, round_number, other_player NULLS LAST, value NULLS LAST, problem")?,
        detector_flags: report::table(&con, "SELECT * FROM detector_flags ORDER BY player_state")?,
        round_tactics: report::table(&con, "SELECT * FROM round_tactics ORDER BY round_number, side")?,
        round_setup_items: report::table(&con, "SELECT * FROM round_setup_items ORDER BY round_number, team, item_order")?,
        tactic_patterns: report::table(&con, "SELECT * FROM tactic_patterns ORDER BY team, side, pattern, key")?,
        tactic_events: report::table(&con, "SELECT * FROM tactic_events ORDER BY event_id")?,
        tactic_meta: report::table(&con, "SELECT * FROM tactic_meta")?,
        player_facts: report::table(&con, "SELECT * FROM player_facts WHERE (SELECT supported FROM tactic_meta) ORDER BY player_state,key")?,
        player_fact_rounds: report::table(&con, "SELECT * FROM player_fact_rounds WHERE (SELECT supported FROM tactic_meta) ORDER BY player_state,key,round_number")?,
        player_round_rows: report::table(&con, "SELECT * FROM player_round_rows WHERE (SELECT supported FROM tactic_meta) ORDER BY player_state,round_number")?,
        player_utility_effects: report::table(&con, "SELECT * FROM player_utility_effects WHERE (SELECT supported FROM tactic_meta) ORDER BY ALL")?,
        player_ult_casts: report::table(&con, "SELECT * FROM player_ult_casts WHERE (SELECT supported FROM tactic_meta) ORDER BY player_state,round_number,time_ms")?,
        team_exec_util: report::table(&con, "SELECT * FROM team_exec_util WHERE (SELECT supported FROM tactic_meta) ORDER BY team,player_state")?,
        team_exec_facts: report::table(&con, "SELECT * FROM team_exec_facts ORDER BY ALL")?,
        team_entrants: report::table(&con, "SELECT * FROM team_entrants ORDER BY round_number, team, entry_order NULLS LAST, player")?,
        team_round_facts: report::table(&con, "SELECT * FROM team_round_facts ORDER BY ALL")?,
        team_left_early: report::table(&con, "SELECT * FROM team_left_early ORDER BY ALL")?,
        team_retake_facts: report::table(&con, "SELECT * FROM team_retake_facts ORDER BY ALL")?,
        team_retake_arrivals: report::table(&con, "SELECT * FROM team_retake_arrivals ORDER BY ALL")?,
        team_comp: report::table(&con, "SELECT * FROM team_comp ORDER BY ALL")?,
        coach_kills: report::table(&con, "
            SELECT k.round_number, k.time_ms, k.killer, k.victim, k.traded,
                   z.lane, z.region_en, d.nearest_teammate_m
            FROM kill_events k
            LEFT JOIN death_context d USING (kill_id)
            LEFT JOIN pf_deaths p ON p.round_number = k.round_number
                AND p.player_state = k.victim AND p.time_ms = k.time_ms
            LEFT JOIN callout_zones z ON z.callout_id = p.callout_id
            WHERE NOT k.post_round
            ORDER BY k.time_ms, k.kill_id")?,
        // P6-0b-fix: the void deaths team_round_facts.deaths adds (in the round, not after it).
        coach_falls: report::table(&con, "
            SELECT k.round_number, k.victim_player_state AS victim
            FROM kills k JOIN rounds r USING (round_number)
            WHERE k.is_void_death AND k.victim_team IS NOT NULL AND k.time_ms <= r.end_ms
            ORDER BY k.time_ms, victim")?,
        coach_economy: report::table(&con, "
            SELECT round_number, player_state, desync FROM economy_rounds
            ORDER BY round_number, player_state")?,
        coach_rounds: report::table(&con, "
            SELECT round_number, buy_end_ms FROM rounds ORDER BY round_number")?,
        coach_started_at_us: con.query_row("SELECT epoch_us(started_at_utc) FROM match", [], |row| row.get(0))?,
    })
    })();
    cancel.check()?;
    let report = report_result?;
    drop(guard);
    let kept_export = retained.map(|kept| kept.keep().join("replay"));
    progress(Stage::Done);
    Ok(Analysis {
        report,
        identities,
        timings,
        kept_export,
        con,
        match_id,
        levels_built: levels::Built::No,
        kept_lock,
        job_lock,
        _job: Some(job),
        owned_export: owned_export.then_some(export_dir),
    })
}

#[cfg(test)]
mod fast_asof_tests {
    use super::*;

    #[test]
    fn fast_asof_is_scoped_to_named_pipeline_files() {
        let names: Vec<&str> = embedded::SQL.iter().map(|(name, _)| *name).collect();
        for file in db::FAST_ASOF_FILES {
            assert!(names.contains(file), "{file} is not an embedded pipeline file");
        }
        assert!(!db::uses_fast_asof("90_checks.sql"));
        assert!(!db::uses_fast_asof("31_shots.sql"));
        let con = db::connection().unwrap();
        let default: String = con
            .query_row("SELECT current_setting('asof_loop_join_threshold')::VARCHAR", [], |r| r.get(0))
            .unwrap();
        assert_eq!(default, "64", "a fresh connection must keep DuckDB's default plan");
        con.execute_batch(db::FAST_ASOF_ON).unwrap();
        con.execute_batch(db::FAST_ASOF_OFF).unwrap();
        let reset: String = con
            .query_row("SELECT current_setting('asof_loop_join_threshold')::VARCHAR", [], |r| r.get(0))
            .unwrap();
        assert_eq!(reset, default, "the setting must not leak into the next file");
    }

    /// PERF-2 Sol review: one weapon fires two shots with different owners in the same millisecond (Owner switch
    /// between two ammo writes). S2 in `90_checks.sql` matches the hit to a shot by ASOF; with the default plan the
    /// hit's real damager is found, as before PERF-2. Keeps S2 out of the fast-ASOF files.
    #[test]
    fn s2_shooter_tie_keeps_the_pre_perf2_result() {
        let con = db::connection().unwrap();
        con.execute_batch(
            "CREATE TABLE shots(weapon_net_guid INTEGER, time_ms BIGINT, player_state INTEGER);
             INSERT INTO shots VALUES (1, 1000, 10), (1, 1000, 20);
             CREATE TABLE player_hits(weapon_net_guid INTEGER, time_ms BIGINT, damager_player_state INTEGER);
             INSERT INTO player_hits VALUES (1, 1000, 10);",
        )
        .unwrap();
        let s2 = "SELECT count(*) FILTER (WHERE s.player_state = h.damager_player_state)
                  FROM player_hits h
                  ASOF JOIN shots s ON s.weapon_net_guid = h.weapon_net_guid AND h.time_ms + 50 >= s.time_ms";
        let matched: i64 = con.query_row(s2, [], |r| r.get(0)).unwrap();
        assert_eq!(matched, 1);
    }
}
