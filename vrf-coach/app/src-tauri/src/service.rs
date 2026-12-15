//! Native command service. Account keys and open DuckDB connections never cross IPC.
use crate::coach::files::HashFailure;
use demo_coach_engine::{
    analyze_with_kept_prefix, validate_cache, AccountKey, Analysis, CancelToken, CliExporter, Combined,
    EngineError, ErrorKind, Options, RoundReplay, Stage, JOB_PREFIX, KEPT_PREFIX,
};
use demo_coach_engine::owner::{self, Claim, OwnerLock};
use serde::Serialize;
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex, PoisonError,
    },
    time::Instant,
};

#[derive(Clone, Serialize)]
pub struct Progress {
    pub file_id: String,
    pub status: String,
    pub pct: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fixture: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}
impl Progress {
    fn stage(id: &str, status: &str, pct: u32) -> Self {
        Self {
            file_id: id.into(),
            status: status.into(),
            pct,
            fixture: None,
            error: None,
        }
    }
}
#[derive(Default)]
struct Registry {
    analyses: HashMap<String, Analysis>,
    identities: Vec<AccountKey>,
    export_paths: HashMap<String, Vec<String>>,
    content_hashes: HashMap<String, String>,
}
impl Registry {
    fn key(&mut self, account: &AccountKey) -> String {
        let i = self
            .identities
            .iter()
            .position(|a| a == account)
            .unwrap_or_else(|| {
                self.identities.push(account.clone());
                self.identities.len() - 1
            });
        format!("player-{i}")
    }
    fn account(&self, key: &str) -> Option<AccountKey> {
        key.strip_prefix("player-")?
            .parse::<usize>()
            .ok()
            .and_then(|i| self.identities.get(i).cloned())
    }
}
#[derive(Default)]
pub struct Service {
    next: AtomicU64,
    registry: Mutex<Registry>,
    tokens: Mutex<HashMap<String, CancelToken>>,
    slots: Mutex<usize>,
    available: Condvar,
    /// Validated caches this service has already swept for leftovers (once per cache per app run).
    swept: Mutex<HashSet<PathBuf>>,
    /// Test only: (logical cores, available RAM in bytes, u64::MAX = unknown) in place of the machine's.
    #[cfg(test)]
    machine: Mutex<Option<(usize, Arc<AtomicU64>)>>,
    /// Test only: the age from which a directory counts as left over, in place of `LEFTOVER_STALE_AFTER`.
    #[cfg(test)]
    stale_after: Mutex<Option<std::time::Duration>>,
    /// Test only: told when `wake_gate` is about to take the `slots` lock and when it has notified (PERF-5 tests).
    #[cfg(test)]
    wake_probe: Mutex<Option<std::sync::mpsc::Sender<WakeStep>>>,
}
pub struct Job {
    pub path: PathBuf,
    pub id: String,
    pub cancel: CancelToken,
    pub cache: PathBuf,
    pub keep: bool,
}
impl Service {
    pub fn coach_input(
        &self,
        selected: &[crate::coach::Pick],
        me: Option<&AccountKey>,
        language: &str,
    ) -> Result<crate::coach::Input, crate::coach::InputError> {
        self.coach_input_with_anchor(selected, me, language, false)
    }

    pub fn coach_input_with_anchor(
        &self,
        selected: &[crate::coach::Pick],
        me: Option<&AccountKey>,
        language: &str,
        opening: bool,
    ) -> Result<crate::coach::Input, crate::coach::InputError> {
        use crate::coach::{self, store::Replay, InputError, Source, Team};
        let registry = self.registry.lock().unwrap();
        let mut sources = Vec::new();
        let mut matches = HashMap::new();
        let mut accounts = Vec::new();
        if !(1..=5).contains(&selected.len()) {
            return Err(InputError::InputLimit);
        }
        for pick in selected {
            let analysis = registry
                .analyses
                .get(&pick.match_id)
                .ok_or(InputError::Selection)?;
            let hash = registry
                .content_hashes
                .get(&pick.match_id)
                .ok_or(InputError::Selection)?;
            let report = &analysis.report;
            let focus = analysis
                .identities
                .iter()
                .find(|p| me == Some(&p.account))
                .map(|p| p.player_state);
            let own_team = focus
                .map(|state| {
                    let p = report
                        .scoreboard
                        .players
                        .iter()
                        .find(|p| p["player_state"] == state)
                        .ok_or(InputError::Data)?;
                    match p["team"].as_str() {
                        Some("Blue") => Ok(Team::Blue),
                        Some("Red") => Ok(Team::Red),
                        _ => Err(InputError::Data),
                    }
                })
                .transpose()?;
            let anchor = if opening {
                pick.anchor_team.ok_or(InputError::Selection)?
            } else {
                let anchor = own_team.or(pick.anchor_team).ok_or(InputError::Selection)?;
                if pick.anchor_team.is_some_and(|chosen| anchor != chosen) {
                    return Err(InputError::Selection);
                }
                anchor
            };
            let replay = Replay {
                replay_hash: hash.clone(),
                anchor_team: anchor,
            };
            if matches
                .insert(report.scoreboard.replay.as_str(), (&pick.match_id, replay))
                .is_some()
            {
                return Err(InputError::Selection);
            }
            accounts.extend(
                analysis
                    .identities
                    .iter()
                    .map(|p| p.account.local_settings_value().to_owned()),
            );
            sources.push(Source {
                report,
                anchor,
                focus: focus.filter(|_| own_team == Some(anchor)),
            });
        }
        let request = coach::build(&mut sources, language, &accounts)?;
        let mut replays = Vec::new();
        let mut aliases = std::collections::BTreeMap::new();
        for (i, source) in sources.iter().enumerate() {
            let (id, replay) = &matches[source.report.scoreboard.replay.as_str()];
            replays.push(replay.clone());
            aliases.insert(format!("M{}", i + 1), (*id).clone());
        }
        Ok(coach::Input {
            request,
            accounts,
            replays,
            aliases,
        })
    }

    pub fn coach_saved_context(
        &self,
        replays: &[crate::coach::store::Replay],
    ) -> (
        Vec<crate::coach::Pick>,
        Vec<String>,
        std::collections::BTreeMap<String, String>,
    ) {
        let registry = self.registry.lock().unwrap();
        let mut picks = Vec::new();
        let mut accounts = Vec::new();
        let mut aliases = std::collections::BTreeMap::new();
        for (i, replay) in replays.iter().enumerate() {
            if let Some((id, analysis)) = registry
                .content_hashes
                .iter()
                .filter(|(_, hash)| *hash == &replay.replay_hash)
                .filter_map(|(id, _)| registry.analyses.get(id).map(|a| (id, a)))
                .min_by_key(|(id, _)| *id)
            {
                picks.push(crate::coach::Pick {
                    match_id: id.clone(),
                    anchor_team: Some(replay.anchor_team),
                });
                accounts.extend(
                    analysis
                        .identities
                        .iter()
                        .map(|p| p.account.local_settings_value().to_owned()),
                );
                aliases.insert(format!("M{}", i + 1), id.clone());
            }
        }
        (picks, accounts, aliases)
    }

    pub fn coach_moment(
        &self,
        id: &str,
        team: crate::coach::Team,
        round: i64,
        fact: &str,
    ) -> Option<i64> {
        let registry = self.registry.lock().unwrap();
        let analysis = registry.analyses.get(id)?;
        crate::coach::dto::replay_ms(&analysis.report, team, round, fact)
    }

    pub fn coach_export_context(
        &self,
        hashes: &[String],
        cache: &Path,
    ) -> Result<(Vec<String>, Vec<String>, Vec<String>), String> {
        const PRIVACY: &str = "export.error.privacy";
        if !(1..=5).contains(&hashes.len())
            || hashes
                .iter()
                .any(|hash| hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(PRIVACY.into());
        }
        let mut accounts = Vec::new();
        let mut ids = hashes.to_vec();
        let mut paths = Vec::new();
        let registry = self.registry.lock().unwrap();
        for (id, hash) in &registry.content_hashes {
            if hashes.contains(hash) {
                ids.push(id.clone());
                if let Some(analysis) = registry.analyses.get(id) {
                    accounts.extend(
                        analysis
                            .identities
                            .iter()
                            .map(|p| p.account.local_settings_value().to_owned()),
                    );
                }
                paths.extend(registry.export_paths.get(id).into_iter().flatten().cloned());
            }
        }
        drop(registry);
        let cache = cache.join("demo-coach-intermediate");
        if cache.is_symlink() {
            return Err(PRIVACY.into());
        }
        let entries = match std::fs::read_dir(cache) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok((accounts, ids, paths))
            }
            Err(_) => return Err(PRIVACY.into()),
        };
        for entry in entries {
            let entry = entry.map_err(|_| PRIVACY)?;
            if !entry.file_type().map_err(|_| PRIVACY)?.is_dir()
                || !entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(KEPT_PREFIX)
            {
                continue;
            }
            let replay = entry.path().join("replay");
            let marker = replay.join("coach-replay.sha256");
            if replay.is_symlink() || marker.is_symlink() {
                continue;
            }
            let hash = match std::fs::read_to_string(marker) {
                Ok(hash) => hash,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(PRIVACY.into()),
            };
            if !hashes.iter().any(|h| h == hash.trim()) {
                continue;
            }
            let manifest = replay.join("manifest.json");
            if manifest.is_symlink() {
                return Err(PRIVACY.into());
            }
            let manifest: Value =
                serde_json::from_slice(&std::fs::read(manifest).map_err(|_| PRIVACY)?)
                    .map_err(|_| PRIVACY)?;
            let players = manifest["players"].as_array().ok_or(PRIVACY)?;
            for player in players {
                if let Some(subject) = player["subject"].as_str() {
                    accounts.push(subject.to_owned());
                }
            }
        }
        Ok((accounts, ids, paths))
    }

    pub fn export_context(
        &self,
        ids: &[String],
        key: &str,
    ) -> Result<(Vec<String>, Vec<String>), String> {
        let registry = self.registry.lock().unwrap();
        let account = registry.account(key).ok_or("export.error.privacy")?;
        if ids.is_empty()
            || ids.len() > 100
            || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
        {
            return Err("export.error.privacy".into());
        }
        let mut accounts = Vec::new();
        let mut paths = Vec::new();
        for id in ids {
            let analysis = registry.analyses.get(id).ok_or("export.error.privacy")?;
            if !analysis.identities.iter().any(|p| p.account == account) {
                return Err("export.error.privacy".into());
            }
            accounts.extend(
                analysis
                    .identities
                    .iter()
                    .map(|p| p.account.local_settings_value().to_owned()),
            );
            paths.extend(registry.export_paths.get(id).into_iter().flatten().cloned());
        }
        Ok((accounts, paths))
    }
    /// TA-4 phase 2: the local team assessment's input (`coach::local`). One pick without a team: both teams of that
    /// match. 2-5 picks with their teams: the merged report. The focus player is the local account where it played on
    /// the assessed team. Errors are the coach input error keys.
    ///
    /// TA-4 fix 1: `me` is the page's own session key of the ★ me player (`settings.me`), passed with the request,
    /// never the settings file on disk (a save still in flight would give the previous account while the page caches
    /// the answer under the new one). The key is resolved here; an unknown key is a selection error. A known account
    /// that did not play a match simply has no focus there.
    pub fn team_assessment(
        &self,
        selected: &[crate::coach::Pick],
        me: Option<&str>,
    ) -> Result<Value, String> {
        use crate::coach::{local, Team};
        let registry = self.registry.lock().unwrap();
        let me = match me {
            Some(key) => Some(registry.account(key).ok_or_else(|| crate::coach::InputError::Selection.key())?),
            None => None,
        };
        let me = me.as_ref();
        let single = selected.len() == 1 && selected[0].anchor_team.is_none();
        if !(1..=5).contains(&selected.len()) || (!single && selected.iter().any(|p| p.anchor_team.is_none())) {
            return Err(crate::coach::InputError::Selection.key());
        }
        let mut picks = Vec::new();
        let mut accounts = Vec::new();
        for pick in selected {
            let analysis = registry
                .analyses
                .get(&pick.match_id)
                .ok_or_else(|| crate::coach::InputError::Selection.key())?;
            let state = analysis
                .identities
                .iter()
                .find(|p| me == Some(&p.account))
                .map(|p| p.player_state);
            let team = pick.anchor_team.unwrap_or(Team::Red);
            let on_team = |state: i64| {
                analysis
                    .report
                    .scoreboard
                    .players
                    .iter()
                    .any(|p| p["player_state"] == state && p["team"] == team.name())
            };
            accounts.extend(analysis.identities.iter().map(|p| p.account.local_settings_value().to_owned()));
            picks.push(local::Pick {
                id: &pick.match_id,
                analysis,
                team,
                focus: if single { state } else { state.filter(|s| on_team(*s)) },
            });
        }
        local::answer(&picks, &accounts, single).map_err(|e| e.key())
    }
    /// TA-4 phase 3: the stored static schematics of one team for the report export (`coach::local::schematics`).
    pub fn team_schematics(&self, match_id: &str, team: crate::coach::Team) -> Result<Value, String> {
        let registry = self.registry.lock().unwrap();
        let analysis = registry.analyses.get(match_id).ok_or("error.not_found")?;
        Ok(crate::coach::local::schematics(analysis, team))
    }
    /// TA-2b: the language-free round replay response of one team (docs/ROUND_REPLAY.md A.7).
    pub fn round_replay(
        &self,
        match_id: &str,
        team: crate::coach::Team,
        round: Option<i64>,
    ) -> Result<serde_json::Value, String> {
        let registry = self.registry.lock().unwrap();
        let analysis = registry.analyses.get(match_id).ok_or("error.not_found")?;
        crate::coach::round_replay::reader::read(analysis, team, round)
            .map_err(|_| "error.internal".into())
    }
    /// TD-2: the stored tactical detail level facts of one team (`coach::levels::read`).
    pub fn tactics_levels(
        &self,
        match_id: &str,
        team: crate::coach::Team,
    ) -> Result<serde_json::Value, String> {
        let registry = self.registry.lock().unwrap();
        let analysis = registry.analyses.get(match_id).ok_or("error.not_found")?;
        crate::coach::levels::read(analysis, team).map_err(|_| "error.internal".into())
    }
    pub fn replay_round(&self, match_id: &str, round: i64) -> Result<RoundReplay, String> {
        let registry = self.registry.lock().unwrap();
        let analysis = registry.analyses.get(match_id).ok_or("error.not_found")?;
        analysis
            .replay_round(round)
            .map_err(|_| "error.internal".into())
    }
    // A compact occupancy mask, from ALL rounds of ALL loaded matches on this map.
    // No full-match frame array crosses IPC and no deleted export is reopened.
    pub fn replay_outline(&self, map: &str) -> Result<Vec<i64>, String> {
        let registry = self.registry.lock().unwrap();
        let mut cells = std::collections::BTreeSet::new();
        for analysis in registry.analyses.values() {
            if analysis.report.scoreboard.match_info["map_codename"].as_str() != Some(map) {
                continue;
            }
            let mut stmt = analysis.connection().prepare(
                "SELECT DISTINCT cast(floor(u * 256) AS BIGINT) + 256 * cast(floor(v * 256) AS BIGINT) FROM replay_frames WHERE alive AND u >= 0 AND u < 1 AND v >= 0 AND v < 1"
            ).map_err(|_| "error.internal")?;
            let rows = stmt
                .query_map([], |r| r.get::<_, i64>(0))
                .map_err(|_| "error.internal")?;
            for cell in rows {
                cells.insert(cell.map_err(|_| "error.internal")?);
            }
        }
        Ok(cells.into_iter().collect())
    }
    pub fn clear_cache(&self, root: &Path) -> Result<(), String> {
        let tokens = self.tokens.lock().unwrap();
        if !tokens.is_empty() {
            return Err("error.cache_busy".into());
        }
        let own = root.join("demo-coach-intermediate");
        if own.is_symlink() {
            return Err("error.internal".into());
        }
        if own.exists() {
            fs::remove_dir_all(own).map_err(|_| "error.internal")?;
        }
        Ok(())
    }
    pub fn next(&self) -> u64 {
        self.next.fetch_add(1, Ordering::Relaxed)
    }
    pub fn register_many(&self, ids: &[String]) -> Result<Vec<CancelToken>, String> {
        let mut tokens = self.tokens.lock().unwrap();
        if ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len()
            || ids.iter().any(|id| tokens.contains_key(id))
        {
            return Err("error.internal".into());
        }
        Ok(ids
            .iter()
            .map(|id| {
                let token = CancelToken::default();
                tokens.insert(id.clone(), token.clone());
                token
            })
            .collect())
    }
    #[cfg(test)]
    pub fn register(&self, id: &str) -> Result<CancelToken, String> {
        Ok(self.register_many(&[id.into()])?.remove(0))
    }
    /// A registered job whose worker never started (PERF-5): drop its cancel token and return its final event,
    /// `failed` / `internal`.
    pub fn not_started(&self, id: &str) -> Progress {
        self.tokens.lock().unwrap().remove(id);
        let mut event = Progress::stage(id, "failed", 0);
        event.error = Some(json!({"code":"internal","detail":"WorkerSpawn"}));
        event
    }
    pub fn cancel(&self, id: &str) {
        let token = self.tokens.lock().unwrap().get(id).cloned();
        if let Some(token) = token {
            token.cancel();
            self.wake_gate();
        }
    }
    /// Wake the jobs waiting at the gate after a cancel. The notify is sent under the `slots` lock, the lock a waiter
    /// holds from its token check until `Condvar::wait` releases it, so a waiter between the two cannot miss it
    /// (PERF-4). Lock order: `tokens` and `slots` are never held together.
    fn wake_gate(&self) {
        #[cfg(test)]
        self.probe_wake(WakeStep::Locking);
        let _slots = self.lock_slots_to_wake();
        self.available.notify_all();
        #[cfg(test)]
        self.probe_wake(WakeStep::Notified {
            slots_held: matches!(self.slots.try_lock(), Err(std::sync::TryLockError::WouldBlock)),
        });
    }
    /// `wake_gate`'s `slots` lock. Tests first try it without waiting and report `Contended` when another thread
    /// holds it (PERF-5b: the explicit sign that the cancel waits for a queued job that is between its token check and
    /// its wait, instead of a time window).
    fn lock_slots_to_wake(&self) -> std::sync::MutexGuard<'_, usize> {
        #[cfg(test)]
        match self.slots.try_lock() {
            Ok(slots) => return slots,
            Err(std::sync::TryLockError::WouldBlock) => self.probe_wake(WakeStep::Contended),
            Err(std::sync::TryLockError::Poisoned(_)) => {}
        }
        self.slots.lock().unwrap()
    }
    #[cfg(test)]
    fn probe_wake(&self, step: WakeStep) {
        if let Some(probe) = &*self.wake_probe.lock().unwrap() {
            let _ = probe.send(step);
        }
    }
    pub fn shutdown(&self) {
        self.cancel_all();
        let mut slots = self.slots.lock().unwrap();
        while *slots > 0 {
            slots = self.available.wait(slots).unwrap();
        }
        self.registry.lock().unwrap().analyses.clear();
    }
    pub fn cancel_all(&self) {
        let tokens: Vec<CancelToken> = self.tokens.lock().unwrap().values().cloned().collect();
        for token in &tokens {
            token.cancel();
        }
        self.wake_gate();
    }
    pub fn remove(&self, id: &str) {
        let mut registry = self.registry.lock().unwrap();
        registry.analyses.remove(id);
        registry.export_paths.remove(id);
        registry.content_hashes.remove(id);
    }
    /// Test only: register an already imported analysis the way `run` does (its players get session keys).
    #[cfg(test)]
    pub(crate) fn insert_for_test(&self, analysis: Analysis) -> String {
        let mut registry = self.registry.lock().unwrap();
        let id = analysis.report.scoreboard.match_info["match_id"].as_str().unwrap().to_owned();
        for p in &analysis.identities {
            registry.key(&p.account);
        }
        registry.analyses.insert(id.clone(), analysis);
        id
    }
    pub fn identity(&self, key: &str) -> Option<AccountKey> {
        self.registry.lock().unwrap().account(key)
    }
    pub fn opaque(&self, account: &AccountKey) -> String {
        self.registry.lock().unwrap().key(account)
    }
    /// Run one import job and emit its progress, ending with exactly one final event (`done`, `failed` or
    /// `cancelled`). PERF-5: the native worker boundary. A panic that unwinds out of the job is caught here, after
    /// the job's own guards (hash thread, kept staging, slot) have run during the unwinding; a job that had not sent
    /// its final event yet then gets `failed` / `internal`, so its row ends and the front end gets its import back.
    pub fn run(&self, job: Job, sidecar: &Path, emit: impl Fn(Progress)) {
        let id = job.id.clone();
        let cache = job.cache.clone();
        let ended = Cell::new(false);
        let started = Instant::now();
        let tracked = |event: Progress| {
            if matches!(event.status.as_str(), "done" | "failed" | "cancelled") {
                ended.set(true);
            }
            emit(event)
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.run_job(job, sidecar, &tracked)));
        if outcome.is_err() && !ended.get() {
            // the slot guard already removed the token; not if the panic came before the job took its slot
            self.tokens.lock().unwrap_or_else(PoisonError::into_inner).remove(&id);
            let mut event = Progress::stage(&id, "failed", 0);
            event.error = Some(json!({"code":"internal","detail":"Panic"}));
            log_job(&cache, &event, started, " panic=1");
            emit(event);
        }
    }
    fn run_job(&self, job: Job, sidecar: &Path, emit: &dyn Fn(Progress)) {
        // One global gate, including independent analyze_files calls; this gate is the authority on how many
        // imports run (the front end only queues). Cancelled waiters never export. PERF-3: the limit is computed
        // from the RAM available at each attempt to take a slot (a queued job does not keep the figure it saw when
        // it was queued), and the check and the increment happen under the same lock. PERF-4: the token is checked
        // under that lock too, and a cancel notifies under it (`wake_gate`), so no cancel is lost before the wait.
        let cores = self.cores();
        #[cfg(test)]
        let mut at_gate = GATE_HOOK.with(|hook| hook.borrow_mut().take());
        let mut slots = self.slots.lock().unwrap();
        while !job.cancel.is_cancelled() {
            let limit = job_limit(cores, self.available_ram());
            if *slots < limit {
                break;
            }
            #[cfg(test)]
            if let Some(hook) = at_gate.as_mut() {
                hook(limit);
            }
            slots = self.available.wait(slots).unwrap();
        }
        if job.cancel.is_cancelled() {
            drop(slots);
            self.tokens.lock().unwrap().remove(&job.id);
            emit(Progress::stage(&job.id, "cancelled", 0));
            return;
        }
        *slots += 1;
        let threads = job_threads(cores, *slots);
        drop(slots);
        // PERF-4: from here the slot and the token belong to this guard, released on every exit, a panic included.
        // Declared before the job closure runs, so everything the closure owns (the hash thread, the kept staging)
        // is dropped first.
        let slot = Slot {
            service: self,
            id: &job.id,
        };
        let started = Instant::now();
        // The first kept-cache cleanup that failed (its error kind only), for the diagnostic log (PERF-4).
        let cleanup = Cell::new(None);
        // What the start-of-run sweep did, if this job ran it (PERF-5), for the diagnostic log.
        let mut sweep = None;
        let result = (|| {
            if !job
                .path
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("vrf"))
            {
                return Err(json!({"code":"not_vrf"}));
            }
            // PERF-5: sweep only a cache the analysis would accept (the engine's own validation: created, canonical,
            // not in OneDrive); an invalid cache is left untouched and the analysis reports it.
            if let Ok(root) = validate_cache(&job.cache) {
                sweep = self.sweep_leftovers(&root);
            }
            let exporter = CliExporter {
                vrfkit: sidecar.to_owned(),
            };
            // The replay's content hash is only needed after the analysis: compute it on its own thread meanwhile
            // (PERF-2 C3). The file is opened here, before the analysis, as the pre-PERF-2 hash did: a replay that
            // cannot be opened (moved away while queued) still fails as `unreadable`, whatever the analysis says.
            // PERF-3 review: only regular files. A named pipe or device called `*.vrf` would block `open` / `read`
            // in a system call that no stop flag can interrupt, holding the slot and the window close; reject it
            // before opening (the path's type), and again on the opened handle.
            let unreadable = || {
                error(if job.cancel.is_cancelled() {
                    ErrorKind::Cancelled
                } else {
                    ErrorKind::Unreadable
                })
            };
            if !fs::metadata(&job.path).is_ok_and(|m| m.is_file()) {
                return Err(unreadable());
            }
            let file = fs::File::open(&job.path).map_err(|_| unreadable())?;
            if !file.metadata().is_ok_and(|m| m.is_file()) {
                return Err(unreadable());
            }
            // PERF-3/4: the kept export ("keep cache") is written under a staging name, gets its SHA-256 marker
            // there, and is renamed to `engine-kept-*` only then; otherwise it is removed. Declared before the
            // analysis so that it is dropped after it: the analysis' connection may still hold files of that export
            // (Windows can neither delete nor rename open files).
            let mut kept = KeptStaging::new(&cleanup);
            let hasher = HashJob::start(file, job.cancel.clone())?;
            let mut analysis = analyze_with_kept_prefix(
                &job.path,
                &exporter,
                &Options {
                    keep: job.keep,
                    selected: None,
                    threads,
                },
                &|stage| {
                    let (name, pct) = match stage {
                        Stage::Exporting => ("reading", 5),
                        Stage::Analyzing => ("analyzing", 35),
                        Stage::Ranking => ("analyzing", 90),
                        Stage::Done => return,
                    };
                    emit(Progress::stage(&job.id, name, pct));
                },
                &job.cancel,
                Some(&job.cache),
                KEPT_STAGING_PREFIX,
            )
            .map_err(engine_error);
            if let Ok(analysis) = &mut analysis {
                let lock = analysis.take_kept_lock();
                kept.adopt(analysis.kept_export.as_deref(), lock);
            }
            // Analysis failed: the hash is no longer needed, stop it. Either way the hash thread ends here, before
            // the native slot is released (on a panic too: `HashJob` stops and joins on drop).
            let hash = match analysis {
                Ok(_) => hasher.finish(),
                Err(_) => hasher.stop(),
            };
            let (mut analysis, content_hash) = settle(job.cancel.is_cancelled(), analysis, hash)?;
            kept.mark(&content_hash)
                .map_err(|_| error(ErrorKind::Unreadable))?;
            // TD-2: the tactical detail level facts (docs/TACTICS_LEVELS.md), before the exports go. The levels step
            // runs on a second connection while the scenes and round replay steps run on this one (they write other
            // tables); its connection is closed before compact().
            #[cfg(test)]
            if let Some(fault) = LEVELS_FAULT.take() {
                fault(&mut analysis, &job.cancel);
            }
            let levels = analysis.levels_prepare().map_err(engine_error)?;
            let has_levels = levels.is_some();
            let (scenes, levels) = std::thread::scope(|scope| {
                let cancel = &job.cancel;
                let levels = levels.map(|job| scope.spawn(move || job.run(cancel)));
                let scenes = (|| {
                    let (_, timeline) = crate::coach::scenes::build_with_timeline(&mut analysis, cancel)?;
                    crate::coach::round_replay::build(&mut analysis, timeline.as_ref(), cancel)
                })();
                (scenes, levels.map(|h| h.join()))
            });
            scenes.map_err(engine_error)?;
            if let Some(levels) = levels {
                levels
                    .map_err(|_| error(ErrorKind::PipelineFailed))?
                    .map_err(engine_error)?;
            }
            if has_levels {
                analysis.levels_finish();
            }
            analysis.discard_export().map_err(engine_error)?;
            analysis.compact().map_err(engine_error)?;
            // PERF-5: the compacted analysis reads no file of its working directory; remove it now rather than when
            // the analysis is dropped, which a process that ends without closing its window never does.
            if let Err(e) = analysis.release_job() {
                if cleanup.get().is_none() {
                    cleanup.set(Some(e.kind()));
                }
            }
            // compact() closed the DuckDB instance that read the export: no file of it is open, so the rename also
            // works on Windows.
            if let Some(published) = kept.publish().map_err(|_| error(ErrorKind::Unreadable))? {
                analysis.kept_export = Some(published);
            }
            let mut registry = self.registry.lock().unwrap();
            if job.cancel.is_cancelled() {
                return Err(error(ErrorKind::Cancelled));
            }
            let id = analysis.report.scoreboard.match_info["match_id"]
                .as_str()
                .unwrap()
                .to_owned();
            if registry.analyses.contains_key(&id) {
                return Err(error(ErrorKind::DuplicateMatch));
            }
            let dto = project(&analysis, &mut registry)?;
            registry.export_paths.insert(
                id.clone(),
                vec![
                    job.path.to_string_lossy().into_owned(),
                    job.path
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                    job.cache.to_string_lossy().into_owned(),
                ],
            );
            registry.content_hashes.insert(id.clone(), content_hash);
            registry.analyses.insert(id, analysis);
            Ok(dto)
        })();
        let event = match result {
            Ok(dto) => {
                let mut e = Progress::stage(&job.id, "done", 100);
                e.fixture = Some(dto);
                e
            }
            Err(e) if e["code"] == "cancelled" => Progress::stage(&job.id, "cancelled", 0),
            Err(e) => {
                let mut event = Progress::stage(&job.id, "failed", 0);
                event.error = Some(e);
                event
            }
        };
        let mut extra = cleanup.get().map(|kind| format!(" cleanup={kind:?}")).unwrap_or_default();
        if let Some(sweep) = &sweep {
            extra.push_str(&sweep.log_fields());
        }
        log_job(&job.cache, &event, started, &extra);
        drop(slot);
        emit(event);
    }
    pub fn combined(&self, ids: &[String], key: &str) -> Result<Value, String> {
        let registry = self.registry.lock().unwrap();
        let account = registry.account(key).ok_or("error.internal")?;
        let mut combined = Combined::new().map_err(|_| "error.internal")?;
        for id in ids {
            combined
                .append(registry.analyses.get(id).ok_or("error.internal")?)
                .map_err(|_| "error.internal")?;
        }
        let report = combined
            .report(Some(&account), &CancelToken::default())
            .map_err(|_| "error.internal")?;
        serde_json::to_value(&report.players["me"]).map_err(|_| "error.internal".into())
    }
}
/// One line of `<cache>/analysis.log` for a finished job. Diagnostic codes, timings and error kinds only: no replay
/// paths, raw parser stderr or account keys.
fn log_job(cache: &Path, event: &Progress, started: Instant, extra: &str) {
    let _ = fs::create_dir_all(cache);
    if let Ok(mut log) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(cache.join("analysis.log"))
    {
        let _ = writeln!(
            log,
            "status={} match={} code={} seconds={:.3}{}",
            event.status,
            event.fixture.as_ref().and_then(|v| v["id"].as_str()).unwrap_or("-"),
            event.error.as_ref().and_then(|v| v["code"].as_str()).unwrap_or("ok"),
            started.elapsed().as_secs_f64(),
            extra
        );
    }
}
fn error(kind: ErrorKind) -> Value {
    let code = match kind {
        ErrorKind::Cancelled => "cancelled",
        ErrorKind::NotFound => "not_found",
        ErrorKind::Unreadable => "unreadable",
        ErrorKind::UnsupportedBuild => "unsupported_version_unknown",
        ErrorKind::Corrupt => "corrupt",
        ErrorKind::ToolMissing => "tool_missing",
        ErrorKind::DuplicateMatch => "duplicate",
        // a cross-check against another source in the replay failed: most likely a game build the reader or the
        // pipeline does not handle yet (P6-0b), not a bug the user can report as a crash
        ErrorKind::CheckFailed => "check_failed",
        _ => "internal",
    };
    json!({"code":code,"detail":format!("{kind:?}")})
}
fn engine_error(e: EngineError) -> Value {
    let mut value = error(e.kind);
    if e.kind == ErrorKind::UnsupportedBuild {
        if let Some(build) = e.build {
            value["code"] = json!("unsupported_version");
            value["build"] = json!(build);
        }
    }
    value
}
fn project(analysis: &Analysis, registry: &mut Registry) -> Result<Value, Value> {
    let report = &analysis.report;
    let board = &report.scoreboard;
    let mut players = board.players.clone();
    for p in &mut players {
        let state = p["player_state"]
            .as_i64()
            .ok_or_else(|| error(ErrorKind::Corrupt))?;
        p["flags"] = json!(if report
            .detector_flags
            .iter()
            .any(|f| f["player_state"] == state && f["view_hit_mismatch"] == true)
        {
            vec!["view_hit_mismatch"]
        } else {
            vec![]
        });
        p["account"] = json!(registry.key(
            analysis
                .account_for(state)
                .ok_or_else(|| error(ErrorKind::Corrupt))?
        ));
        // Replay markers join this local actor key, never the opaque account alias.
    }
    let labels: HashMap<_, _> = board
        .players
        .iter()
        .map(|p| (p["player_state"].as_i64().unwrap(), p["key"].clone()))
        .collect();
    let label = |v: &Value| {
        v.as_i64()
            .and_then(|n| labels.get(&n))
            .cloned()
            .unwrap_or(Value::Null)
    };
    // Preserve the existing compact tactics renderer contract, deriving columns from runtime rows.
    let compact =
        |rows: &[demo_coach_engine::report::Row], rename: bool| -> (Vec<String>, Vec<Vec<Value>>) {
            let names: Vec<String> = rows
                .first()
                .map(|r| r.keys().cloned().collect())
                .unwrap_or_default();
            let columns = names
                .iter()
                .map(|k| {
                    if rename {
                        match k.as_str() {
                            "player_state" => "player",
                            "round_number" => "round",
                            "item_order" => "order",
                            "event_type" => "type",
                            _ => k,
                        }
                        .to_owned()
                    } else {
                        k.clone()
                    }
                })
                .collect();
            let values = rows
                .iter()
                .map(|r| {
                    names
                        .iter()
                        .map(|k| {
                            if k == "player_state" {
                                label(&r[k])
                            } else if k == "ref"
                                && (r.get("event_type") == Some(&json!("kill"))
                                    || r.get("item") == Some(&json!("opening")))
                            {
                                label(&json!(r[k].as_str().and_then(|s| s.parse::<i64>().ok())))
                            } else {
                                r[k].clone()
                            }
                        })
                        .collect()
                })
                .collect();
            (columns, values)
        };
    let (rc, rounds) = compact(&report.round_tactics, false);
    let (ic, items) = compact(&report.round_setup_items, true);
    let (pc, patterns) = compact(&report.tactic_patterns, false);
    let (ec, events) = compact(&report.tactic_events, true);
    let replay_supported: bool = analysis
        .connection()
        .query_row("SELECT supported FROM replay_meta", [], |r| r.get(0))
        .map_err(|_| error(ErrorKind::PipelineFailed))?;
    let mut match_info = board.match_info.clone();
    match_info["replay_supported"] = json!(replay_supported);
    let teamwork = json!({
        "team_exec_facts": report.team_exec_facts,
        "team_entrants": report.team_entrants,
        "team_round_facts": report.team_round_facts,
        "team_left_early": report.team_left_early,
        "team_retake_facts": report.team_retake_facts,
        "team_retake_arrivals": report.team_retake_arrivals,
        "team_comp": report.team_comp,
    });
    Ok(
        json!({"id":board.match_info["match_id"],"match":match_info,"rounds":board.rounds,"players":players,"ranking":report.ranking.players,"teamwork":teamwork,
        "tactics":{"map":board.match_info["map_codename"],"callouts":report.tactic_meta.first().map(|r|&r["n_callouts"]),"round_columns":rc,"rounds":rounds,"item_columns":ic,"setup_items":items,"pattern_columns":pc,"patterns":patterns,"event_columns":ec,"events":events}}),
    )
}

/// Background replay hash owned by its job (PERF-3). The loop stops on the job's cancel token or on `stop`;
/// dropping a `HashJob` on any path (an early `?`, a panic) stops it and joins the thread, so no read of the replay
/// outlives the job's native slot.
struct HashJob {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<Result<String, HashFailure>>>,
    /// Test only: called on the job's thread right before it joins the hash thread (PERF-5 sync point).
    #[cfg(test)]
    joining: Option<Box<dyn FnOnce()>>,
}
/// How the hash ended: a digest, a failure, or None when the hash thread panicked.
type HashOutcome = Option<Result<String, HashFailure>>;
impl HashJob {
    /// Starts the hash thread; a thread the system refuses to create is the job's `internal` error (PERF-4).
    fn start(file: fs::File, cancel: CancelToken) -> Result<Self, Value> {
        let stop = Arc::new(AtomicBool::new(false));
        #[cfg_attr(not(test), allow(unused_mut))]
        let mut reader: Box<dyn Read + Send> = Box::new(file);
        #[cfg(test)]
        if let Some(wrap) = HASH_READER.with(|hook| hook.borrow_mut().take()) {
            reader = wrap(reader);
        }
        let body = {
            let stop = stop.clone();
            move || {
                crate::coach::files::hash_reader(reader, &|| {
                    stop.load(Ordering::Acquire) || cancel.is_cancelled()
                })
            }
        };
        let builder = std::thread::Builder::new().name("replay-hash".into());
        #[cfg(test)]
        let spawned = if HASH_SPAWN_FAILS.with(Cell::take) {
            Err(std::io::Error::other("injected spawn failure"))
        } else {
            builder.spawn(body)
        };
        #[cfg(not(test))]
        let spawned = builder.spawn(body);
        let thread = spawned.map_err(|_| error(ErrorKind::PipelineFailed))?;
        Ok(Self {
            stop,
            thread: Some(thread),
            #[cfg(test)]
            joining: HASH_JOIN_HOOK.with(|hook| hook.borrow_mut().take()),
        })
    }
    /// Wait for the digest.
    fn finish(mut self) -> HashOutcome {
        self.join()
    }
    fn join(&mut self) -> HashOutcome {
        let thread = self.thread.take()?;
        #[cfg(test)]
        if let Some(joining) = self.joining.take() {
            joining();
        }
        thread.join().ok()
    }
    /// Ask the loop to stop before its next block read, then wait for it.
    fn stop(self) -> HashOutcome {
        self.stop.store(true, Ordering::Release);
        self.finish()
    }
}
impl Drop for HashJob {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = self.join();
    }
}

/// One job's verdict once both the analysis and the background hash have ended (PERF-3). Priority:
/// 1. cancelled: the user stopped the job, whatever else failed;
/// 2. hash read error → `unreadable`: before PERF-2 the hash ran first and its failure ended the job before the
///    analysis started (`52aa7e4`), so a replay that cannot be read keeps that wording even when the analysis also
///    failed. Only a read error the hash met before it was stopped counts: after an analysis failure the hash stops
///    at its next block and does not read on to find one;
/// 3. the analysis error;
/// 4. hash thread panicked or stopped without a cancel (cannot happen): `internal`, as before.
fn settle<A>(
    cancelled: bool,
    analysis: Result<A, Value>,
    hash: HashOutcome,
) -> Result<(A, String), Value> {
    if cancelled {
        return Err(error(ErrorKind::Cancelled));
    }
    if hash == Some(Err(HashFailure::Unreadable)) {
        return Err(error(ErrorKind::Unreadable));
    }
    let analysis = analysis?;
    match hash {
        Some(Ok(content_hash)) => Ok((analysis, content_hash)),
        _ => Err(error(ErrorKind::PipelineFailed)),
    }
}

/// One running job's native slot (PERF-4). Dropped on every exit of the job, a panic included: removes the job's
/// cancel token, gives the slot back and wakes the gate. `tokens` and `slots` are never held together.
struct Slot<'a> {
    service: &'a Service,
    id: &'a str,
}
impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let service = self.service;
        service
            .tokens
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(self.id);
        let mut slots = service.slots.lock().unwrap_or_else(PoisonError::into_inner);
        *slots -= 1;
        service.available.notify_all();
    }
}

/// Name prefix of a kept export while it is staged (PERF-4). It does not start with `KEPT_PREFIX`, the only name the
/// cache scan (`coach_export_context`) reads, so a staged export is never treated as published.
const KEPT_STAGING_PREFIX: &str = "engine-staging-kept-";
/// A staging or working directory (`engine-staging-kept-*`, `engine-job-*`) is a leftover only once it has not changed
/// for this long (PERF-4 review, PERF-5) and no running process holds its owner lock (PERF-5b, `owner`): an import
/// uses them for seconds to minutes (the working directory is removed right after `compact()`), but a suspended or
/// stuck one can keep them for hours, so age alone does not prove a directory is left over.
const LEFTOVER_STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(6 * 3600);

/// A job's staged kept export (`<cache>/engine-staging-kept-*`, PERF-4). `mark` writes the replay's SHA-256 marker
/// inside it; `publish` then renames it, in the same parent directory (so on the same filesystem), to
/// `engine-kept-*`. Dropped unpublished: a marked export (a later step failed, as before PERF-3) is still published,
/// any other is removed. A rename or removal that fails is recorded in `failure` (its error kind) for the
/// diagnostic log, and the next app run removes the leftover (`Service::sweep_leftovers`).
struct KeptStaging<'a> {
    dir: Option<PathBuf>,
    /// PERF-5b: the staged directory's owner lock, taken over from the analysis; held until the directory is
    /// published (`OwnerLock::release_keep` right before the rename) or removed (dropped right before).
    lock: Option<OwnerLock>,
    marked: bool,
    failure: &'a Cell<Option<std::io::ErrorKind>>,
    #[cfg(test)]
    hook: Option<KeptHook>,
}
impl<'a> KeptStaging<'a> {
    fn new(failure: &'a Cell<Option<std::io::ErrorKind>>) -> Self {
        Self {
            dir: None,
            lock: None,
            marked: false,
            failure,
            #[cfg(test)]
            hook: KEPT_HOOK.with(|hook| hook.borrow_mut().take()),
        }
    }
    /// Take over the analysis' kept export (`.../replay`) and its owner lock: only a real directory with the staging
    /// name (any other lock is dropped).
    fn adopt(&mut self, replay: Option<&Path>, lock: Option<OwnerLock>) {
        self.dir = replay.and_then(Path::parent).map(Path::to_path_buf).filter(|dir| {
            staging_name(dir).is_some() && !dir.is_symlink()
        });
        self.lock = lock.filter(|_| self.dir.is_some());
    }
    fn record(&self, kind: std::io::ErrorKind) {
        if self.failure.get().is_none() {
            self.failure.set(Some(kind));
        }
    }
    fn mark(&mut self, content_hash: &str) -> std::io::Result<()> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        #[cfg(test)]
        if let Some(hook) = self.hook.as_mut() {
            hook(KeptPoint::Marker, dir)?;
        }
        fs::write(dir.join("replay").join("coach-replay.sha256"), content_hash)?;
        self.marked = true;
        Ok(())
    }
    /// Publish a marked export; returns its published path (`.../replay`). On failure it stays staged and is
    /// removed on drop.
    fn publish(&mut self) -> std::io::Result<Option<PathBuf>> {
        let Some(dir) = self.dir.as_ref().filter(|_| self.marked) else {
            return Ok(None);
        };
        self.marked = false;
        #[cfg(test)]
        if let Some(hook) = self.hook.as_mut() {
            hook(KeptPoint::Publish, dir)?;
        }
        let suffix = staging_name(dir).unwrap_or_default();
        let target = dir.with_file_name(format!("{KEPT_PREFIX}{suffix}"));
        // PERF-5b: give up the owner lock first. `release_keep` removes the lock file (the published directory has
        // none) and refreshes the directory's time while still holding it, so a sweep cannot take the directory in
        // the moment before the rename; then it closes the file, so nothing of ours is open below the directory
        // that Windows would refuse to rename. A lock file that stays is recorded and does not stop the publish:
        // nothing reads it, and the published name is never swept.
        if let Some(lock) = self.lock.take() {
            if let Err(e) = lock.release_keep() {
                self.record(e.kind());
            }
        }
        let renamed = if target.symlink_metadata().is_ok() {
            Err(std::io::ErrorKind::AlreadyExists.into())
        } else {
            // On Windows another program (an antivirus scan) may still have a staged file open: wait for it a little.
            demo_coach_engine::files::rename_dir(dir, &target, &|| false)
        };
        if let Err(e) = renamed {
            self.record(e.kind());
            return Err(e);
        }
        self.dir = None;
        Ok(Some(target.join("replay")))
    }
}
impl Drop for KeptStaging<'_> {
    fn drop(&mut self) {
        if self.marked && self.publish().is_ok() {
            return;
        }
        let Some(dir) = self.dir.take() else {
            return;
        };
        #[cfg(test)]
        if let Some(hook) = self.hook.as_mut() {
            let _ = hook(KeptPoint::Cleanup, &dir);
        }
        // PERF-5b: unlock and close the lock file before removing it (Windows cannot remove an open file). From here
        // a sweep may remove the directory too, once it is old enough; either removal will do.
        drop(self.lock.take());
        match fs::remove_dir_all(&dir) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => self.record(e.kind()),
            _ => {}
        }
    }
}
/// The random suffix of a staging directory's name, None for any other name.
fn staging_name(dir: &Path) -> Option<&str> {
    dir.file_name()?.to_str()?.strip_prefix(KEPT_STAGING_PREFIX)
}

/// What one start-of-run sweep did (PERF-5): how many leftovers it removed, how many old candidates it left because
/// a running process holds their owner lock (PERF-5b), and each failure by step and error kind (`list`: reading the
/// cache, `entry`: one directory entry, `type`, `age`, `lock`: reading the owner lock, `remove`).
#[derive(Debug, Default, PartialEq, Eq)]
struct Sweep {
    removed: usize,
    busy: usize,
    errors: BTreeMap<(&'static str, String), usize>,
}
impl Sweep {
    fn failed(&mut self, step: &'static str, error: &std::io::Error) {
        *self.errors.entry((step, format!("{:?}", error.kind()))).or_default() += 1;
    }
    /// ` swept=N sweep_busy=N sweep_errors=remove:PermissionDenied*2,type:NotFound` (only the parts that are not
    /// empty).
    fn log_fields(&self) -> String {
        let mut fields = String::new();
        if self.removed > 0 {
            fields.push_str(&format!(" swept={}", self.removed));
        }
        if self.busy > 0 {
            fields.push_str(&format!(" sweep_busy={}", self.busy));
        }
        if !self.errors.is_empty() {
            let errors: Vec<String> = self
                .errors
                .iter()
                .map(|((step, kind), n)| if *n == 1 { format!("{step}:{kind}") } else { format!("{step}:{kind}*{n}") })
                .collect();
            fields.push_str(&format!(" sweep_errors={}", errors.join(",")));
        }
        fields
    }
}
/// The app's own leftovers in a cache (PERF-4/5): kept-export staging and analysis working directories.
const LEFTOVER_PREFIXES: [&str; 2] = [KEPT_STAGING_PREFIX, JOB_PREFIX];

/// Remove the app's own leftovers directly below a validated cache `root`: real directories (never a symlink; a
/// directory entry's type is not followed) named `engine-staging-kept-*` or `engine-job-*` that have not changed
/// for `stale_after` (a modification time in the future counts as fresh) and whose owner no longer runs (PERF-5b):
/// the sweep takes the directory's owner lock without waiting and leaves the directory if another process (or
/// another job of this one) holds it. With the lock in hand it reads the age again, because an owner that gave the
/// directory up a moment before (`OwnerLock::release_keep`, right before its publish rename) refreshed it; it then
/// drops the lock and removes the directory. A directory without a lock file (made by a build before PERF-5b) is
/// judged by age alone. Every failure is counted by step and error kind; none stops the sweep. None when the root
/// does not exist (any more): nothing was swept.
fn sweep_leftovers(root: &Path, stale_after: std::time::Duration) -> Option<Sweep> {
    let mut sweep = Sweep::default();
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            sweep.failed("list", &e);
            return Some(sweep);
        }
    };
    let age_of = |path: &Path| {
        fs::symlink_metadata(path)
            .and_then(|m| m.modified())
            .map(|modified| std::time::SystemTime::now().duration_since(modified).unwrap_or_default())
    };
    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                sweep.failed("entry", &e);
                continue;
            }
        };
        let name = entry.file_name();
        if !name.to_str().is_some_and(|name| LEFTOVER_PREFIXES.iter().any(|p| name.starts_with(p))) {
            continue;
        }
        match entry.file_type() {
            Ok(t) if t.is_dir() => {}
            Ok(_) => continue,
            Err(e) => {
                sweep.failed("type", &e);
                continue;
            }
        }
        let path = entry.path();
        match age_of(&path) {
            Ok(age) if age >= stale_after => {}
            Ok(_) => continue,
            Err(e) => {
                sweep.failed("age", &e);
                continue;
            }
        }
        #[cfg(test)]
        SWEEP_AGED_HOOK.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(&path);
            }
        });
        let lock = match owner::claim(&path) {
            Ok(Claim::Busy) => {
                sweep.busy += 1;
                continue;
            }
            Ok(Claim::Unowned) => None,
            Ok(Claim::Claimed(lock)) => Some(lock),
            Err(e) => {
                sweep.failed("lock", &e);
                continue;
            }
        };
        match age_of(&path) {
            Ok(age) if age >= stale_after => {}
            Ok(_) => continue,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                sweep.failed("age", &e);
                continue;
            }
        }
        // unlocked and closed before the removal: Windows cannot remove an open file
        drop(lock);
        match fs::remove_dir_all(&path) {
            Ok(()) => sweep.removed += 1,
            // removed meanwhile by another sweep or by its owner's own cleanup
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => sweep.failed("remove", &e),
        }
    }
    Some(sweep)
}

impl Service {
    /// PERF-4/5: remove what an earlier app run left behind in this cache (a crash, a quit without closing the
    /// window, a cleanup that failed), once per validated cache per service, before any job of this run can create
    /// its own directories there (every job passes here before its analysis, and the first holds the lock while it
    /// sweeps). `root` is the cache as `validate_cache` returned it (canonical), so another spelling of the same
    /// directory is not swept twice; a cache that fails validation is never swept nor recorded, nor one that has
    /// disappeared again before it could be listed (PERF-5b, Sol review). Returns what the sweep did, None when this
    /// cache was already swept or could not be.
    fn sweep_leftovers(&self, root: &Path) -> Option<Sweep> {
        let mut swept = self.swept.lock().unwrap();
        if !swept.insert(root.to_owned()) {
            return None;
        }
        let sweep = sweep_leftovers(root, self.stale_after());
        if sweep.is_none() {
            swept.remove(root);
        }
        sweep
    }
    fn stale_after(&self) -> std::time::Duration {
        #[cfg(test)]
        if let Some(age) = *self.stale_after.lock().unwrap() {
            return age;
        }
        LEFTOVER_STALE_AFTER
    }
    fn cores(&self) -> usize {
        #[cfg(test)]
        if let Some((cores, _)) = &*self.machine.lock().unwrap() {
            return *cores;
        }
        std::thread::available_parallelism().map_or(2, |n| n.get())
    }
    fn available_ram(&self) -> Option<u64> {
        #[cfg(test)]
        if let Some((_, ram)) = &*self.machine.lock().unwrap() {
            let ram = ram.load(Ordering::Acquire);
            return (ram != u64::MAX).then_some(ram);
        }
        available_ram()
    }
}

/// Most imports that run at once (job policy, PERF-1). The front end hands the service up to this many files
/// (`MAX_PARALLEL_IMPORTS` in `app/src/state.tsx`, checked by a test); `Service::run`'s gate decides how many run.
const MAX_JOBS: usize = 6;
const GIB: u64 = 1 << 30;
/// Peak memory of one running import, rounded up (PERF-1: 13 imports at 6 jobs peaked at ~0.35 GB more per job).
const JOB_RAM: u64 = GIB * 2 / 5;

/// How many imports may run at once: min(clamp(cores / 2, 1, 6), max(1, (available RAM - 1 GiB) / 0.4 GiB)). Half the
/// cores is where the 13-match sweep stopped gaining (PERF-1 section 3); the RAM term keeps a small laptop out of
/// swap. RAM unknown: at most 2 jobs, the limit before PERF-1. Pure: `Service::run` passes the RAM available at
/// the moment a job tries to take a slot.
fn job_limit(cores: usize, available_ram: Option<u64>) -> usize {
    let by_cores = (cores / 2).clamp(1, MAX_JOBS);
    let by_ram = available_ram.map_or(2, |ram| {
        (ram.saturating_sub(GIB) / JOB_RAM).clamp(1, MAX_JOBS as u64) as usize
    });
    by_cores.min(by_ram)
}

/// DuckDB threads for a job that starts with `running` imports running (itself included): alone it gets every core
/// (None = DuckDB's default), else its share of the cores, at least 2. The share is fixed when the job starts.
fn job_threads(cores: usize, running: usize) -> Option<usize> {
    (running > 1).then(|| (cores / running).max(2))
}

/// Available physical memory in bytes, None where the platform does not say. Plain OS calls, no extra crate.
fn available_ram() -> Option<u64> {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct MemoryStatusEx {
            length: u32,
            memory_load: u32,
            total_phys: u64,
            avail_phys: u64,
            total_page_file: u64,
            avail_page_file: u64,
            total_virtual: u64,
            avail_virtual: u64,
            avail_extended_virtual: u64,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
        }
        let mut status = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        // SAFETY: MEMORYSTATUSEX layout (all fields fixed-size, dwLength set as the API requires); the call only
        // writes into this struct.
        (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(status.avail_phys)
    }
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, c_int, c_void};
        extern "C" {
            fn sysctlbyname(
                name: *const c_char,
                old: *mut c_void,
                old_len: *mut usize,
                new: *mut c_void,
                new_len: usize,
            ) -> c_int;
        }
        fn read<T: Copy + Default>(name: &std::ffi::CStr) -> Option<T> {
            let mut value = T::default();
            let mut len = std::mem::size_of::<T>();
            // SAFETY: `value` is a plain integer of `len` bytes; sysctlbyname writes at most `len` bytes into it.
            let out = &mut value as *mut T as *mut c_void;
            let ok = unsafe { sysctlbyname(name.as_ptr(), out, &mut len, std::ptr::null_mut(), 0) } == 0;
            (ok && len == std::mem::size_of::<T>()).then_some(value)
        }
        // The share of memory the system counts as available (what memory pressure is computed from).
        let total = read::<u64>(c"hw.memsize")?;
        let level = read::<u32>(c"kern.memorystatus_level")?;
        (level <= 100).then(|| total / 100 * u64::from(level))
    }
    #[cfg(target_os = "linux")]
    {
        let info = std::fs::read_to_string("/proc/meminfo").ok()?;
        let line = info.lines().find(|l| l.starts_with("MemAvailable:"))?;
        line.split_whitespace().nth(1)?.parse::<u64>().ok().map(|kib| kib * 1024)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// TD-2 lifecycle tests prepare the next level step on their own thread (break an input, the table or the token);
/// the levels step itself then fails or stops.
#[cfg(test)]
type LevelsFault = fn(&mut Analysis, &CancelToken);
#[cfg(test)]
thread_local! {
    static LEVELS_FAULT: std::cell::Cell<Option<LevelsFault>> = const { std::cell::Cell::new(None) };
}
/// PERF-3 tests wrap the next job's hash reader (slow or failing reads); taken by the thread that runs the job.
#[cfg(test)]
type HashReaderHook = Box<dyn FnOnce(Box<dyn Read + Send>) -> Box<dyn Read + Send>>;
#[cfg(test)]
thread_local! {
    static HASH_READER: std::cell::RefCell<Option<HashReaderHook>> = const { std::cell::RefCell::new(None) };
}
/// PERF-4 tests: the next job's gate calls this with its limit each time it is about to wait (the `slots` lock held,
/// the token checked and the RAM read); taken by the thread that runs the job.
#[cfg(test)]
type GateHook = Box<dyn FnMut(usize)>;
/// PERF-4 tests: the next job's kept staging calls this before it writes the marker (an error fails the write) and
/// before it removes an unpublished staging directory.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum KeptPoint {
    Marker,
    /// Before the rename that publishes a marked export (PERF-5).
    Publish,
    Cleanup,
}
/// PERF-5 tests: what `wake_gate` reports to `Service::wake_probe`.
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WakeStep {
    /// About to take the `slots` lock (the token is already cancelled).
    Locking,
    /// The `slots` lock is held by another thread: `wake_gate` waits for it (PERF-5b).
    Contended,
    /// The gate was notified; `slots_held`: the `slots` lock was still held right after the notify (PERF-5b).
    Notified { slots_held: bool },
}
#[cfg(test)]
type KeptHook = Box<dyn FnMut(KeptPoint, &Path) -> std::io::Result<()>>;
#[cfg(test)]
thread_local! {
    static GATE_HOOK: std::cell::RefCell<Option<GateHook>> = const { std::cell::RefCell::new(None) };
    static KEPT_HOOK: std::cell::RefCell<Option<KeptHook>> = const { std::cell::RefCell::new(None) };
    /// The next hash thread of this thread's job fails to start, as if the system refused to create it.
    static HASH_SPAWN_FAILS: Cell<bool> = const { Cell::new(false) };
    /// PERF-5: the next job's `HashJob` calls this right before it joins its hash thread.
    static HASH_JOIN_HOOK: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
    /// PERF-5b: a sweep on this thread calls this for each candidate that its first age check found old enough,
    /// before it claims the candidate's owner lock.
    static SWEEP_AGED_HOOK: std::cell::RefCell<Option<Box<dyn FnMut(&Path)>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::Arc, thread, time::Duration};
    #[test]
    fn job_policy_follows_cores_and_available_ram() {
        let gb = |n: f64| Some((n * GIB as f64) as u64);
        // (logical cores, available RAM) -> jobs
        let table = [
            (4, gb(8.0), 2),    // 4-core / 8 GB laptop: cores decide
            (4, gb(2.0), 2),    // (2 - 1) / 0.4 = 2.5
            (4, gb(1.5), 1),    // (1.5 - 1) / 0.4 = 1.25
            (12, gb(16.0), 6),  // this Mac's class: 6 jobs
            (12, gb(2.6), 4),   // (2.6 - 1) / 0.4 = 4
            (12, gb(0.5), 1),   // under 1 GiB free: still one job
            (2, gb(4.0), 1),    // 2 cores / 4 GB: one job
            (1, gb(64.0), 1),
            (32, gb(64.0), 6),  // never more than 6
            (12, None, 2),      // RAM unknown: the limit before PERF-1
            (2, None, 1),
        ];
        for (cores, ram, jobs) in table {
            assert_eq!(job_limit(cores, ram), jobs, "{cores} cores, {ram:?} bytes");
        }
        assert_eq!(job_threads(12, 1), None);
        assert_eq!(job_threads(12, 2), Some(6));
        assert_eq!(job_threads(12, 6), Some(2));
        assert_eq!(job_threads(4, 2), Some(2));
    }
    /// Platform smoke test, apart from the pure policy above: Windows, macOS and Linux all have a source. A sandbox
    /// may refuse the call (`Operation not permitted`, PERF-2 review), or a source may lack the figure: the interface
    /// says unknown (None), and the fallback limit applies (PERF-4: no errno read, it may belong to another call).
    #[test]
    fn available_ram_reads_the_machine_or_reports_unknown() {
        match available_ram() {
            Some(ram) => assert!(ram > 64 << 20, "{ram}"),
            None => assert_eq!(job_limit(64, None), 2),
        }
    }
    /// PERF-3 error priority: cancel > hash read error (`unreadable`) > analysis error.
    #[test]
    fn settle_orders_cancel_then_hash_read_error_then_analysis_error() {
        let code = |r: Result<((), String), Value>| r.err().map(|e| e["code"].as_str().unwrap().to_owned());
        let failed = || Err(json!({"code": "corrupt"}));
        let digest = || Some(Ok("ab".to_owned()));
        let unreadable = || Some(Err(HashFailure::Unreadable));
        let stopped = || Some(Err(HashFailure::Stopped));
        assert_eq!(settle(false, Ok(()), digest()).unwrap().1, "ab");
        assert_eq!(code(settle(true, Ok(()), digest())).as_deref(), Some("cancelled"));
        assert_eq!(code(settle(true, failed(), unreadable())).as_deref(), Some("cancelled"));
        assert_eq!(code(settle(true, Ok(()), stopped())).as_deref(), Some("cancelled"));
        assert_eq!(code(settle(false, Ok(()), unreadable())).as_deref(), Some("unreadable"));
        assert_eq!(code(settle(false, failed(), unreadable())).as_deref(), Some("unreadable"));
        assert_eq!(code(settle(false, failed(), stopped())).as_deref(), Some("corrupt"));
        assert_eq!(code(settle(false, failed(), digest())).as_deref(), Some("corrupt"));
        assert_eq!(code(settle(false, Ok(()), None)).as_deref(), Some("internal"));
        assert_eq!(code(settle(false, Ok(()), stopped())).as_deref(), Some("internal"));
    }
    /// PERF-3 test sidecar: a stand-in for vrfkit that runs `body` (sh), so a job's export blocks or fails at will.
    #[cfg(unix)]
    fn fake_tool(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let tool = dir.join("fake-vrfkit");
        fs::write(&tool, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&tool, fs::Permissions::from_mode(0o755)).unwrap();
        tool
    }
    /// What a PERF-5 test job reports, in order, on one channel: the hash reader is dropped (its thread ended), the
    /// job is about to join its hash thread, a progress event (status, error code).
    #[derive(Debug, Clone, PartialEq, Eq)]
    enum Step {
        ReaderDropped,
        Joining,
        Event(String, Option<String>),
    }
    fn event_step(e: &Progress) -> Step {
        Step::Event(e.status.clone(), e.error.as_ref().and_then(|v| v["code"].as_str()).map(str::to_owned))
    }
    /// A replay of `blocks` 64 KiB blocks of zeros. Each read says when it starts; reads from `hold_from` on stay in
    /// flight until the test releases them (at most `BOUND` each, so a failing test never hangs on them). The reader
    /// says when it is dropped: the hash thread drops it as it ends, so this proves the thread ended (PERF-4/5).
    struct HeldReader {
        reads: Arc<std::sync::atomic::AtomicUsize>,
        blocks: usize,
        hold_from: usize,
        started: std::sync::mpsc::Sender<usize>,
        release: std::sync::mpsc::Receiver<()>,
        log: std::sync::mpsc::Sender<Step>,
        /// Created when the first read starts (a fake export can wait for it).
        first_read: Option<PathBuf>,
    }
    impl Read for HeldReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.reads.fetch_add(1, Ordering::SeqCst);
            let _ = self.started.send(n);
            if let Some(path) = self.first_read.take() {
                fs::write(path, b"").unwrap();
            }
            if n >= self.blocks {
                return Ok(0);
            }
            if n >= self.hold_from {
                let _ = self.release.recv_timeout(BOUND);
            }
            let len = buf.len().min(65536);
            buf[..len].fill(0);
            Ok(len)
        }
    }
    impl Drop for HeldReader {
        fn drop(&mut self) {
            let _ = self.log.send(Step::ReaderDropped);
        }
    }
    /// One held hash: each read's start, the release of the held read, and the ordered log (`log_to` for the job's
    /// events).
    struct HeldHash {
        started: std::sync::mpsc::Receiver<usize>,
        release: std::sync::mpsc::Sender<()>,
        log_to: std::sync::mpsc::Sender<Step>,
        log: std::sync::mpsc::Receiver<Step>,
    }
    impl HeldHash {
        /// The next step in the log, within `BOUND`.
        fn next(&self) -> Step {
            self.log.recv_timeout(BOUND).expect("the job went quiet")
        }
    }
    /// Wrap the next job's hash reader and hook its join (call on the thread that runs the job). The join hook logs
    /// `Joining`; with `release_on_join` it also releases the held read, from the job's thread right before the join.
    fn held_hash(
        reads: &Arc<std::sync::atomic::AtomicUsize>,
        blocks: usize,
        hold_from: usize,
        first_read: Option<PathBuf>,
        release_on_join: bool,
    ) -> HeldHash {
        let (started, started_rx) = std::sync::mpsc::channel();
        let (release, release_rx) = std::sync::mpsc::channel();
        let (log, log_rx) = std::sync::mpsc::channel();
        let reads = reads.clone();
        let reader_log = log.clone();
        HASH_READER.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |_| {
                Box::new(HeldReader {
                    reads,
                    blocks,
                    hold_from,
                    started,
                    release: release_rx,
                    log: reader_log,
                    first_read,
                })
            }))
        });
        let (join_log, join_release) = (log.clone(), release.clone());
        HASH_JOIN_HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                let _ = join_log.send(Step::Joining);
                if release_on_join {
                    let _ = join_release.send(());
                }
            }))
        });
        HeldHash {
            started: started_rx,
            release,
            log_to: log,
            log: log_rx,
        }
    }
    /// Run `body` on its own thread and fail the test if it has not finished within `limit` (PERF-5: a deadlock
    /// regression fails instead of hanging the test run; the stuck thread is left behind). A panic in `body` is the
    /// test's.
    fn within(limit: Duration, body: impl FnOnce() + Send + 'static) {
        let (done, finished) = std::sync::mpsc::channel();
        let worker = thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(body));
            let _ = done.send(());
            outcome
        });
        if finished.recv_timeout(limit).is_err() {
            panic!("the test did not finish within {limit:?}");
        }
        if let Err(panic) = worker.join().unwrap() {
            std::panic::resume_unwind(panic);
        }
    }
    /// Task deadlines: synthetic jobs (fake vrfkit), and jobs on the real replay (several imports each).
    const SHORT: Duration = Duration::from_secs(30);
    const LONG: Duration = Duration::from_secs(300);
    /// The next job's gate reports its limit on `sender` each time it is about to wait (call on the job's thread).
    fn report_gate(sender: std::sync::mpsc::Sender<usize>) {
        GATE_HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |limit| {
                let _ = sender.send(limit);
            }))
        });
    }
    /// Frees every slot and wakes the gate when dropped: a failing assertion still lets a queued worker finish.
    struct Release<'a>(&'a Service);
    impl Drop for Release<'_> {
        fn drop(&mut self) {
            *self.0.slots.lock().unwrap_or_else(PoisonError::into_inner) = 0;
            self.0.available.notify_all();
        }
    }
    /// Cancels a job when dropped: a failing wait still ends a worker blocked in its export.
    struct CancelOnDrop<'a>(&'a Service, &'a str);
    impl Drop for CancelOnDrop<'_> {
        fn drop(&mut self) {
            self.0.cancel(self.1);
        }
    }
    const BOUND: Duration = Duration::from_secs(5);
    fn job(service: &Service, path: PathBuf, id: &str, cache: &Path, keep: bool) -> Job {
        Job {
            path,
            id: id.into(),
            cancel: service.register(id).unwrap(),
            cache: cache.into(),
            keep,
        }
    }
    /// PERF-3 item 1: the hash thread belongs to its job. Cancel mid-export, or an export that fails at once,
    /// stops the hash loop and joins it before the slot is released; the slot can then be taken again. PERF-5: a
    /// read is held in flight when the job ends, and released only once the job has reached its join; the reader is
    /// dropped (the hash thread ended) before the job's final event, so the thread was joined, not left behind.
    #[cfg(unix)]
    #[test]
    fn hash_thread_stops_with_its_job_and_the_slot_is_free_again() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("slow.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let blocking = fake_tool(dir.path(), "exec sleep 30"); // exec: the kill on cancel reaches the sleep
            let service = Arc::new(Service::default());
            // 2000 blocks; the second read stays in flight until the test releases it
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let (sender, receiver) = std::sync::mpsc::channel();
            thread::scope(|scope| {
                let _cancel = CancelOnDrop(&service, "cancel");
                let (service, replay, cache, blocking, reads) = (&service, &replay, &cache, &blocking, &reads);
                scope.spawn(move || {
                    let hash = held_hash(reads, 2000, 1, None, false);
                    let log = hash.log_to.clone();
                    sender.send(hash).unwrap();
                    service.run(job(service, replay.clone(), "cancel", cache, false), blocking, |e| {
                        let _ = log.send(event_step(&e));
                    });
                });
                let hash = receiver.recv_timeout(BOUND).unwrap();
                for n in 0..2 {
                    assert_eq!(hash.started.recv_timeout(BOUND).expect("the hash did not read"), n);
                }
                assert_eq!(hash.next(), Step::Event("reading".into(), None));
                service.cancel("cancel");
                assert_eq!(hash.next(), Step::Joining, "the cancelled job did not join its hash thread");
                hash.release.send(()).unwrap();
                assert_eq!(hash.next(), Step::ReaderDropped, "the job ended before its hash thread");
                assert_eq!(hash.next(), Step::Event("cancelled".into(), None));
            });
            assert_eq!(reads.load(Ordering::SeqCst), 2, "the hash read on after the cancel");
            assert_eq!(*service.slots.lock().unwrap(), 0);

            // the export fails at once (once the first read has started, at most 5 s): the analysis error is
            // reported, and the hash stops instead of reading on (its first read is released only at the join)
            let first_read = dir.path().join("first-read");
            let failing = fake_tool(
                dir.path(),
                &format!(
                    "i=0; while [ ! -e '{}' ] && [ $i -lt 500 ]; do sleep 0.01; i=$((i+1)); done; echo boom >&2; exit 3",
                    first_read.display()
                ),
            );
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let hash = held_hash(&reads, 2000, 0, Some(first_read), true);
            let log = hash.log_to.clone();
            service.run(job(&service, replay.clone(), "early", &cache, false), &failing, |e| {
                let _ = log.send(event_step(&e));
            });
            assert_eq!(hash.next(), Step::Event("reading".into(), None));
            assert_eq!(hash.next(), Step::Joining);
            assert_eq!(hash.next(), Step::ReaderDropped);
            assert_eq!(hash.next(), Step::Event("failed".into(), Some("internal".into())));
            assert_eq!(reads.load(Ordering::SeqCst), 1, "the hash read on after the analysis failed");
            assert_eq!(*service.slots.lock().unwrap(), 0);

            // the slot can be taken again (whole hash read this time: the analysis error, not a hash one, is reported)
            let events = run(&service, replay, "again", &cache, &failing);
            assert_eq!(events.last().unwrap().error.as_ref().unwrap()["code"], "internal");
            assert_eq!(*service.slots.lock().unwrap(), 0);
        });
    }
    /// PERF-4 item 1, PERF-5 item 1: a job that panics (here in its stage callback, once its hash thread is in a
    /// read) still joins the hash thread, gives its slot back and removes its cancel token; PERF-5: the panic stops
    /// at the worker boundary (`run`), which then sends the job's one final event, `failed` / `internal`, after the
    /// guards ran, and logs it. The next job runs. A hash thread the system refuses to create is the job's
    /// `internal` error, through the normal return.
    #[cfg(unix)]
    #[test]
    fn a_panicking_job_ends_with_one_failed_event_after_its_guards() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("panic.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            *service.machine.lock().unwrap() = Some((4, Arc::new(AtomicU64::new(8 * GIB))));
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let hash = held_hash(&reads, 2000, 0, None, true);
            let log = hash.log_to.clone();
            let job = job(&service, replay.clone(), "panic", &cache, false);
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                service.run(job, &tool, |e| {
                    let _ = log.send(event_step(&e));
                    if e.status == "reading" {
                        // the hash thread is in its first read (held until the join)
                        hash.started.recv_timeout(BOUND).expect("the hash did not read");
                        panic!("injected stage panic");
                    }
                })
            }));
            assert!(outcome.is_ok(), "the panic got past the worker boundary");
            assert_eq!(hash.next(), Step::Event("reading".into(), None));
            assert_eq!(hash.next(), Step::Joining);
            assert_eq!(hash.next(), Step::ReaderDropped, "the hash thread outlived the panicking job");
            assert_eq!(hash.next(), Step::Event("failed".into(), Some("internal".into())));
            assert!(hash.log.try_recv().is_err(), "more than one final event");
            assert_eq!(*service.slots.lock().unwrap(), 0, "the panicking job kept its slot");
            assert!(!service.tokens.lock().unwrap().contains_key("panic"));
            assert!(last_log_line(&cache).starts_with("status=failed match=- code=internal "), "{}", last_log_line(&cache));
            assert!(last_log_line(&cache).ends_with(" panic=1"), "{}", last_log_line(&cache));

            let events = run(&service, replay.clone(), "next", &cache, &tool);
            assert_eq!(events.last().unwrap().error.as_ref().unwrap()["code"], "internal");
            assert_eq!(*service.slots.lock().unwrap(), 0);

            HASH_SPAWN_FAILS.set(true);
            let events = run(&service, replay, "no thread", &cache, &tool);
            let event = events.last().unwrap();
            assert_eq!((event.status.as_str(), &event.error.as_ref().unwrap()["code"]), ("failed", &json!("internal")));
            assert!(!HASH_SPAWN_FAILS.get());
            assert_eq!(*service.slots.lock().unwrap(), 0);
            assert!(service.tokens.lock().unwrap().is_empty());
        });
    }
    /// PERF-5: a job that panics while it is still queued (no slot taken, so no slot guard) also ends with one
    /// `failed` / `internal` event, and the boundary removes its cancel token. (The injected panic poisons the
    /// `slots` lock this throwaway service then keeps.)
    #[cfg(unix)]
    #[test]
    fn a_job_that_panics_before_its_slot_ends_and_leaves_no_token() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let replay = dir.path().join("queued.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            *service.machine.lock().unwrap() = Some((4, Arc::new(AtomicU64::new(8 * GIB))));
            *service.slots.lock().unwrap() = 2; // limit 2: the job queues
            GATE_HOOK.with(|hook| *hook.borrow_mut() = Some(Box::new(|_| panic!("injected gate panic"))));
            let events = run(&service, replay, "queued", &dir.path().join("cache"), &tool);
            let statuses: Vec<_> = events.iter().map(|e| (e.status.as_str(), e.error.as_ref().map(|v| v["code"].clone()))).collect();
            assert_eq!(statuses, [("failed", Some(json!("internal")))]);
            assert!(service.tokens.lock().unwrap().is_empty(), "the queued job's token was left behind");
        });
    }
    /// PERF-5: a registered job whose worker thread could not be created ends as `failed` / `internal` and leaves no
    /// cancel token behind (a later batch may use the id again).
    #[test]
    fn a_job_whose_worker_never_started_ends_and_frees_its_id() {
        let service = Service::default();
        service.register("orphan").unwrap();
        let event = service.not_started("orphan");
        assert_eq!((event.status.as_str(), &event.error.as_ref().unwrap()["code"]), ("failed", &json!("internal")));
        assert!(service.tokens.lock().unwrap().is_empty());
        service.register("orphan").unwrap();
    }
    /// PERF-5: a panic after the job already sent its final event (here in the final event's own callback) adds no
    /// second final event.
    #[cfg(unix)]
    #[test]
    fn a_panic_after_the_final_event_sends_no_second_one() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("late-panic.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            let statuses = Mutex::new(Vec::new());
            service.run(job(&service, replay, "late", &cache, false), &tool, |e| {
                statuses.lock().unwrap().push(e.status.clone());
                if e.status == "failed" {
                    panic!("injected panic in the final event");
                }
            });
            assert_eq!(statuses.into_inner().unwrap().iter().filter(|s| *s == "failed").count(), 1);
            assert_eq!(*service.slots.lock().unwrap(), 0);
        });
    }
    /// PERF-4 item 2: a cancel that comes after a queued job checked its token, but before it waits, still wakes it.
    /// PERF-5b: no time window decides the order. The job's gate stops at that boundary (the `slots` lock held) until
    /// the cancel has set the token, reached `wake_gate` and found the lock held there (`Contended`: it waits for
    /// the job instead of notifying past it); only then does the gate go on to wait. The notify that follows still
    /// holds the lock. Every wait is bounded and names the checkpoint it missed.
    #[cfg(unix)]
    #[test]
    fn cancel_reaches_a_job_between_its_gate_check_and_its_wait() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("late.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            *service.machine.lock().unwrap() = Some((4, Arc::new(AtomicU64::new(8 * GIB))));
            *service.slots.lock().unwrap() = 2; // limit 2: the job queues
            let (probe, wakes) = std::sync::mpsc::channel();
            *service.wake_probe.lock().unwrap() = Some(probe);
            let (at_gate, at_gate_rx) = std::sync::mpsc::channel();
            let (events, events_rx) = std::sync::mpsc::channel();
            let (boundary, boundary_rx) = std::sync::mpsc::channel();
            thread::scope(|scope| {
                let _release = Release(&service);
                let (service, replay, cache, tool) = (&service, &replay, &cache, &tool);
                scope.spawn(move || {
                    let job = job(service, replay.clone(), "late", cache, false);
                    let token = job.cancel.clone();
                    let mut wakes = Some(wakes);
                    GATE_HOOK.with(|hook| {
                        *hook.borrow_mut() = Some(Box::new(move |_| {
                            let _ = at_gate.send(());
                            let Some(wakes) = wakes.take() else { return };
                            let locking = wakes.recv_timeout(BOUND);
                            let cancelled = token.is_cancelled();
                            // still at the boundary: the cancel must now wait for this lock
                            let contended = wakes.recv_timeout(BOUND);
                            let _ = boundary.send((locking, cancelled, contended, wakes));
                        }))
                    });
                    service.run(job, tool, |e| {
                        let _ = events.send(e.status);
                    })
                });
                at_gate_rx.recv_timeout(BOUND).expect("the job did not queue");
                scope.spawn(move || service.cancel("late"));
                let (locking, cancelled, contended, wakes) =
                    boundary_rx.recv_timeout(BOUND * 3).expect("checkpoint missed: the gate hook did not return");
                assert_eq!(locking, Ok(WakeStep::Locking), "checkpoint missed: the cancel never reached wake_gate");
                assert!(cancelled, "wake_gate ran before the token was cancelled");
                assert_eq!(
                    contended,
                    Ok(WakeStep::Contended),
                    "checkpoint missed: wake_gate did not wait for the slots lock the queued job held"
                );
                assert_eq!(
                    wakes.recv_timeout(BOUND),
                    Ok(WakeStep::Notified { slots_held: true }),
                    "checkpoint missed: the gate was not notified under the slots lock"
                );
                let status = events_rx.recv_timeout(BOUND).expect("the cancel's wake-up was lost at the gate");
                assert_eq!(status, "cancelled");
            });
            assert!(!service.tokens.lock().unwrap().contains_key("late"));
        });
    }
    /// PERF-3 item 2: a replay moved away while its job waits for a slot fails as `unreadable`, the pre-PERF-2
    /// wording (the analysis alone would say `not_found`). PERF-4: the file moves once the job waits at the gate.
    #[cfg(unix)]
    #[test]
    fn replay_moved_away_while_queued_is_unreadable() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("moved.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            *service.machine.lock().unwrap() = Some((4, Arc::new(AtomicU64::new(8 * GIB))));
            *service.slots.lock().unwrap() = 2; // two imports already run: this one queues
            let (at_gate, waiting) = std::sync::mpsc::channel();
            let events = thread::scope(|scope| {
                let _release = Release(&service);
                let (service, replay, cache, tool) = (&service, &replay, &cache, &tool);
                let worker = scope.spawn(move || {
                    report_gate(at_gate);
                    run(service, replay.clone(), "moved", cache, tool)
                });
                waiting.recv_timeout(BOUND).expect("the job should be queued");
                fs::rename(replay, dir.path().join("elsewhere.vrf")).unwrap();
                *service.slots.lock().unwrap() = 0;
                service.available.notify_all();
                worker.join().unwrap()
            });
            let event = events.last().unwrap();
            assert_eq!(event.status, "failed");
            assert_eq!(event.error.as_ref().unwrap()["code"], "unreadable");
            assert_eq!(*service.slots.lock().unwrap(), 0);
        });
    }
    /// PERF-3 review (blocking): a named pipe called `*.vrf` with no writer would block `open` forever. It is
    /// rejected as `unreadable` before anything opens it, vrfkit never runs, and the slot is free again.
    #[cfg(unix)]
    #[test]
    fn named_pipe_replay_is_rejected_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let cache = dir.path().join("cache");
        let pipe = dir.path().join("pipe.vrf");
        let made = std::process::Command::new("mkfifo").arg(&pipe).status().unwrap();
        assert!(made.success());
        let marker = dir.path().join("vrfkit-ran");
        let tool = fake_tool(dir.path(), &format!("touch '{}'; exit 3", marker.display()));
        let service = Arc::new(Service::default());
        *service.machine.lock().unwrap() = Some((4, Arc::new(AtomicU64::new(8 * GIB))));
        let (sender, receiver) = std::sync::mpsc::channel();
        // A plain thread (not scoped) with a bounded wait: if the pipe blocks, the test fails instead of hanging.
        let worker = {
            let service = service.clone();
            let cache = cache.clone();
            thread::spawn(move || sender.send(run(&service, pipe, "pipe", &cache, &tool)).unwrap())
        };
        let events = receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("a named pipe blocked the import");
        worker.join().unwrap();
        let event = events.last().unwrap();
        assert_eq!(event.status, "failed");
        assert_eq!(event.error.as_ref().unwrap()["code"], "unreadable");
        assert!(!marker.exists(), "vrfkit ran on a named pipe");
        assert_eq!(*service.slots.lock().unwrap(), 0);
    }
    /// PERF-3 item 3: a queued job computes its limit from the RAM available when it tries to take a slot. 4 cores
    /// with 2.0 GiB free allow 2 jobs; while the third waits, free RAM drops to 1.1 GiB (limit 1): one of the two
    /// finishing is not enough, it starts only when both are done. PERF-4: the gate reports each limit it computed
    /// before it waits, so the test knows the job waited with 2.0 GiB and then again with 1.1 GiB.
    #[cfg(unix)]
    #[test]
    fn queued_job_rechecks_available_ram_when_it_tries_a_slot() {
        within(SHORT, || {
            let dir = tempfile::tempdir().unwrap();
            let cache = dir.path().join("cache");
            let replay = dir.path().join("third.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let tool = fake_tool(dir.path(), "exit 3");
            let service = Service::default();
            let ram = Arc::new(AtomicU64::new(2 * GIB));
            *service.machine.lock().unwrap() = Some((4, ram.clone()));
            assert_eq!(job_limit(4, Some(2 * GIB)), 2);
            assert_eq!(job_limit(4, Some(GIB * 11 / 10)), 1);
            *service.slots.lock().unwrap() = 2;
            let (at_gate, limits) = std::sync::mpsc::channel();
            let (sender, statuses) = std::sync::mpsc::channel();
            thread::scope(|scope| {
                let _release = Release(&service);
                let (service, replay, cache, tool) = (&service, &replay, &cache, &tool);
                let worker = scope.spawn(move || {
                    report_gate(at_gate);
                    service.run(job(service, replay.clone(), "third", cache, false), tool, move |e| {
                        sender.send(e.status).unwrap()
                    })
                });
                assert_eq!(limits.recv_timeout(BOUND).expect("the job should be queued"), 2);
                ram.store(GIB * 11 / 10, Ordering::Release);
                *service.slots.lock().unwrap() = 1;
                service.available.notify_all();
                // woken, it reads the RAM again and waits with limit 1 (an earlier spurious wake-up may report 2 first)
                let deadline = Instant::now() + BOUND;
                while limits
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .expect("started with the RAM figure it saw when queued")
                    != 1
                {}
                assert!(statuses.try_recv().is_err(), "the job started");
                assert_eq!(*service.slots.lock().unwrap(), 1);
                *service.slots.lock().unwrap() = 0;
                service.available.notify_all();
                worker.join().unwrap();
            });
            let statuses: Vec<_> = statuses.try_iter().collect();
            assert_eq!(statuses.last().map(String::as_str), Some("failed"), "{statuses:?}");
            assert_eq!(*service.slots.lock().unwrap(), 0);

            // control: RAM unchanged, one finishing lets it start
            ram.store(2 * GIB, Ordering::Release);
            *service.slots.lock().unwrap() = 2;
            let (at_gate, limits) = std::sync::mpsc::channel();
            thread::scope(|scope| {
                let _release = Release(&service);
                let (service, replay, cache, tool) = (&service, &replay, &cache, &tool);
                let worker = scope.spawn(move || {
                    report_gate(at_gate);
                    run(service, replay.clone(), "control", cache, tool)
                });
                assert_eq!(limits.recv_timeout(BOUND).expect("the job should be queued"), 2);
                *service.slots.lock().unwrap() = 1;
                service.available.notify_all();
                assert_eq!(worker.join().unwrap().last().unwrap().status, "failed");
                assert_eq!(*service.slots.lock().unwrap(), 1);
            });
        });
    }
    /// Whether `dir` (the folder `var` names) holds an entry `keep` accepts. `false` for zero input: `var` unset, the
    /// folder missing, or nothing in it that `keep` accepts (the caller skips). Local data that is there but cannot be
    /// read fails the test instead (P6-1a review suggestion 6): a path that is not a folder, no permission, an entry
    /// that cannot be read.
    fn has_local(var: &str, dir: Option<&Path>, keep: impl Fn(&Path) -> bool) -> bool {
        let Some(dir) = dir else { return false };
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
            Err(e) => panic!("{var} is set but cannot be read as a folder: {e}"),
        };
        for entry in entries {
            let entry = entry.unwrap_or_else(|e| panic!("{var}: an entry cannot be read: {e}"));
            if keep(&entry.path()) {
                return true;
            }
        }
        false
    }
    /// Zero input skips; unreadable local input fails (`has_local`).
    #[test]
    fn unreadable_local_replays_fail_instead_of_skipping() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let vrf = |p: &Path| p.extension().is_some_and(|x| x == "vrf");
        assert!(!has_local("V", None, vrf), "unset: zero input");
        assert!(!has_local("V", Some(&root.join("no-such-folder")), vrf), "missing: zero input");
        assert!(!has_local("V", Some(&root.join("src")), vrf), "no replay in it: zero input");
        assert!(has_local("V", Some(root), |p| p.ends_with("Cargo.toml")));
        let file = root.join("Cargo.toml");
        let failed = std::panic::catch_unwind(|| has_local("V", Some(&file), vrf));
        assert!(failed.is_err(), "a path that is not a folder must fail, not skip");
    }
    /// `VRF_COACH_HOME`, `VRF_COACH_REPLAYS` and `VRFKIT_BIN` for a test that reads the local replays, or `None`
    /// after one "skipped" line when this machine has none (a clean checkout, CI): no `VRF_COACH_REPLAYS`, no such
    /// folder or no `.vrf` file in it. A `VRF_COACH_REPLAYS` that cannot be read fails (`has_local`). With replays
    /// present nothing is skipped and every assertion runs as before (a missing replay or vrfkit still fails). The
    /// line goes straight to stderr, past the test harness's output capture.
    fn local_replays(test: &str) -> Option<(PathBuf, PathBuf, PathBuf)> {
        let replays = std::env::var_os("VRF_COACH_REPLAYS").map(PathBuf::from);
        let present =
            has_local("VRF_COACH_REPLAYS", replays.as_deref(), |p| p.extension().is_some_and(|x| x == "vrf"));
        if !present {
            use std::io::Write as _;
            let _ = writeln!(
                std::io::stderr(),
                "skipped: needs local replays (.vrf files in VRF_COACH_REPLAYS): {test}"
            );
            return None;
        }
        let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").unwrap());
        let tool = PathBuf::from(std::env::var_os("VRFKIT_BIN").unwrap());
        Some((home, replays.unwrap(), tool))
    }
    /// The local replay `03a473ff`, the real vrfkit and a throwaway cache below `VRF_COACH_HOME`; `None` (skipped)
    /// without local replays.
    fn real_replay(test: &str) -> Option<(PathBuf, PathBuf, tempfile::TempDir)> {
        let (home, replays, tool) = local_replays(test)?;
        let replay = fs::read_dir(&replays)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.file_name().unwrap().to_str().unwrap().starts_with("03a473ff"))
            .expect("local replay");
        Some((replay, tool, tempfile::tempdir_in(&home).unwrap()))
    }
    /// The directories of `cache` whose name starts with `prefix`.
    fn dirs(cache: &Path, prefix: &str) -> Vec<PathBuf> {
        fs::read_dir(cache)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.file_name().unwrap().to_str().unwrap().starts_with(prefix))
            .collect()
    }
    /// Run one import with "keep cache" on, calling `hook` at the kept staging's points; its last event.
    fn import_kept(service: &Service, replay: &Path, id: &str, cache: &Path, tool: &Path, hook: Option<KeptHook>) -> Progress {
        KEPT_HOOK.with(|slot| *slot.borrow_mut() = hook);
        let events = Mutex::new(Vec::new());
        service.run(job(service, replay.into(), id, cache, true), tool, |e| events.lock().unwrap().push(e));
        events.into_inner().unwrap().pop().unwrap()
    }
    fn last_log_line(cache: &Path) -> String {
        fs::read_to_string(cache.join("analysis.log")).unwrap().lines().last().unwrap().to_owned()
    }
    /// PERF-3 item 2 with "keep cache" on and a real replay: the hash read fails (fault injection) while the
    /// analysis succeeds → `unreadable`, nothing registered, and no kept directory is left, published or staged.
    /// Control: the same import with a working hash publishes one `engine-kept-*` directory with the right marker.
    #[test]
    fn hash_read_failure_after_a_good_analysis_leaves_no_unmarked_kept_cache() {
        within(LONG, || {
            let Some((replay, tool, temporary)) = real_replay("hash_read_failure_after_a_good_analysis_leaves_no_unmarked_kept_cache") else {
                return;
            };
            let cache = temporary.path();
            let service = Service::default();
            let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            // fails on the third block read, after the analysis has been running a while
            let fault = reads.clone();
            HASH_READER.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |real| {
                    struct Faulty(Box<dyn Read + Send>, Arc<std::sync::atomic::AtomicUsize>);
                    impl Read for Faulty {
                        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                            if self.1.fetch_add(1, Ordering::SeqCst) == 2 {
                                return Err(std::io::Error::other("injected read fault"));
                            }
                            self.0.read(buf)
                        }
                    }
                    Box::new(Faulty(real, fault))
                }))
            });
            // the staging directory is removed only when the analysis returned one: the analysis succeeded (PERF-4)
            let cleaned = Arc::new(AtomicBool::new(false));
            let seen = cleaned.clone();
            let hook: KeptHook = Box::new(move |point, dir| {
                assert_eq!(point, KeptPoint::Cleanup, "no marker for a replay whose hash failed");
                assert!(dir.join("replay/manifest.json").is_file());
                seen.store(true, Ordering::SeqCst);
                Ok(())
            });
            let event = import_kept(&service, &replay, "fault", cache, &tool, Some(hook));
            assert_eq!(event.status, "failed");
            assert_eq!(event.error.as_ref().unwrap()["code"], "unreadable");
            assert_eq!(reads.load(Ordering::SeqCst), 3);
            assert!(cleaned.load(Ordering::SeqCst), "the analysis did not complete");
            assert!(dirs(cache, KEPT_PREFIX).is_empty(), "{:?}", dirs(cache, KEPT_PREFIX));
            assert!(dirs(cache, KEPT_STAGING_PREFIX).is_empty());
            assert!(!last_log_line(cache).contains("cleanup="));
            assert!(service.registry.lock().unwrap().analyses.is_empty());
            assert_eq!(*service.slots.lock().unwrap(), 0);

            // PERF-5b: while the import runs, its staging and working directories are owned (their locks held), so
            // no sweep can take them; the lock does not stop the publish rename or the working directory's removal
            let owned = Arc::new(AtomicBool::new(false));
            let seen = owned.clone();
            let hook: KeptHook = Box::new(move |point, dir| {
                if point == KeptPoint::Publish {
                    let busy = |dir: &Path| matches!(owner::claim(dir), Ok(Claim::Busy));
                    assert!(busy(dir), "the staged export is not owned");
                    assert!(dirs(dir.parent().unwrap(), JOB_PREFIX).is_empty(), "the working directory outlived compact()");
                    seen.store(true, Ordering::SeqCst);
                }
                Ok(())
            });
            let job_owned = Arc::new(AtomicBool::new(false));
            let job_seen = job_owned.clone();
            let probe_cache = cache.to_owned();
            HASH_JOIN_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move || {
                    // the analysis has finished; its working directory still exists and is owned
                    let jobs = dirs(&probe_cache, JOB_PREFIX);
                    assert_eq!(jobs.len(), 1, "{jobs:?}");
                    assert!(matches!(owner::claim(&jobs[0]), Ok(Claim::Busy)), "the working directory is not owned");
                    job_seen.store(true, Ordering::SeqCst);
                }))
            });
            let event = import_kept(&service, &replay, "good", cache, &tool, Some(hook));
            assert_eq!(event.status, "done", "{:?}", event.error);
            assert!(owned.load(Ordering::SeqCst) && job_owned.load(Ordering::SeqCst), "an ownership probe did not run");
            let published = dirs(cache, KEPT_PREFIX);
            assert_eq!(published.len(), 1);
            assert!(!published[0].join(owner::LOCK_FILE).exists(), "the published export kept its lock file");
            assert!(dirs(cache, KEPT_STAGING_PREFIX).is_empty());
            let marker = fs::read_to_string(published[0].join("replay/coach-replay.sha256")).unwrap();
            assert_eq!(marker, crate::coach::files::hash_replay(&replay).unwrap());
            // PERF-5: the registered analysis no longer holds its working directory (removed after compact())
            assert!(dirs(cache, JOB_PREFIX).is_empty(), "{:?}", dirs(cache, JOB_PREFIX));
            assert!(!last_log_line(cache).contains("cleanup="), "{}", last_log_line(cache));
            let registry = service.registry.lock().unwrap();
            let analysis = registry.analyses.values().next().unwrap();
            assert_eq!(analysis.kept_export.as_deref(), Some(published[0].join("replay").as_path()));
        });
    }
    /// PERF-4 item 3, real replay with "keep cache": the export is staged under a name the cache scan never reads
    /// until its marker is written. A failed marker write leaves nothing. A cleanup that fails too (a read-only
    /// staging directory) is logged by its error kind; the leftover stays for this run and the next app run removes
    /// it, and never a symlink that only has the staging name.
    #[cfg(unix)]
    #[test]
    fn kept_export_is_published_only_once_marked_and_a_failed_cleanup_is_swept_next_start() {
        within(LONG, || {
            use std::os::unix::fs::PermissionsExt;
            let Some((replay, tool, temporary)) = real_replay("kept_export_is_published_only_once_marked_and_a_failed_cleanup_is_swept_next_start") else {
                return;
            };
            let cache = temporary.path();
            let service = Service::default();
            // the marker write fails; while staged, nothing under the published name exists
            let failing_marker = |read_only: bool| -> KeptHook {
                Box::new(move |point, dir| match point {
                    KeptPoint::Marker => {
                        assert!(staging_name(dir).is_some(), "{dir:?}");
                        assert!(dir.join("replay/manifest.json").is_file());
                        assert!(dirs(dir.parent().unwrap(), KEPT_PREFIX).is_empty(), "published before its marker");
                        Err(std::io::ErrorKind::PermissionDenied.into())
                    }
                    KeptPoint::Publish => Ok(()),
                    KeptPoint::Cleanup => {
                        if read_only {
                            fs::set_permissions(dir, fs::Permissions::from_mode(0o555)).unwrap();
                        }
                        Ok(())
                    }
                })
            };
            let event = import_kept(&service, &replay, "marker", cache, &tool, Some(failing_marker(false)));
            assert_eq!((event.status.as_str(), &event.error.as_ref().unwrap()["code"]), ("failed", &json!("unreadable")));
            assert!(dirs(cache, KEPT_PREFIX).is_empty());
            assert!(dirs(cache, KEPT_STAGING_PREFIX).is_empty());
            assert!(!last_log_line(cache).contains("cleanup="));
            assert!(service.registry.lock().unwrap().analyses.is_empty());
            assert_eq!(*service.slots.lock().unwrap(), 0);

            // the cleanup fails as well: recorded, and the leftover is not published
            let event = import_kept(&service, &replay, "stuck", cache, &tool, Some(failing_marker(true)));
            assert_eq!(event.error.as_ref().unwrap()["code"], "unreadable");
            let leftover = dirs(cache, KEPT_STAGING_PREFIX);
            assert_eq!(leftover.len(), 1);
            assert!(dirs(cache, KEPT_PREFIX).is_empty());
            assert!(last_log_line(cache).ends_with(" cleanup=PermissionDenied"), "{}", last_log_line(cache));
            fs::set_permissions(&leftover[0], fs::Permissions::from_mode(0o755)).unwrap();
            // a symlink with the staging name, to a directory outside the cache
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join("keep.txt"), b"not the cache's").unwrap();
            let link = cache.join(format!("{KEPT_STAGING_PREFIX}link"));
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();

            // the same run does not sweep again
            let other = temporary.path().join("other.vrf");
            fs::write(&other, b"replay bytes").unwrap();
            let fake = fake_tool(temporary.path(), "exit 3");
            run(&service, other.clone(), "same run", cache, &fake);
            assert!(leftover[0].exists());

            // the next start removes the leftover (once it is old enough), not the symlink nor what it points to
            let next = Service::default();
            *next.stale_after.lock().unwrap() = Some(std::time::Duration::ZERO);
            let event = run(&next, other, "next start", cache, &fake).pop().unwrap();
            assert_eq!(event.error.as_ref().unwrap()["code"], "internal");
            assert!(!leftover[0].exists(), "the leftover staging survived the next start");
            assert!(link.is_symlink());
            assert!(outside.path().join("keep.txt").is_file());
            assert!(!last_log_line(cache).contains("cleanup="));
        });
    }
    /// PERF-4 review (blocking): a staging directory a running import still uses is never swept, neither by a second
    /// app process (another `Service`) nor through another spelling of the same cache (a symlinked path).
    #[cfg(unix)]
    #[test]
    fn a_fresh_staging_directory_survives_a_second_process_and_an_alias() {
        within(SHORT, || {
            let temporary = tempfile::tempdir().unwrap();
            let cache = temporary.path().join("cache");
            let active = cache.join(format!("{KEPT_STAGING_PREFIX}active"));
            fs::create_dir_all(active.join("replay")).unwrap();
            fs::write(active.join("replay/manifest.json"), b"{}").unwrap();
            let alias = temporary.path().join("alias");
            std::os::unix::fs::symlink(&cache, &alias).unwrap();
            let replay = temporary.path().join("other.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let fake = fake_tool(temporary.path(), "exit 3");
            // the first process sweeps under one spelling, a second process and an alias sweep again
            let first = Service::default();
            run(&first, replay.clone(), "first", &cache, &fake);
            run(&first, replay.clone(), "alias", &alias, &fake);
            let second = Service::default();
            run(&second, replay.clone(), "second", &alias, &fake);
            assert!(active.join("replay/manifest.json").is_file(), "an active staging directory was swept");
            // the same directory once it is old enough is a leftover
            let third = Service::default();
            *third.stale_after.lock().unwrap() = Some(std::time::Duration::ZERO);
            run(&third, replay, "third", &alias, &fake);
            assert!(!active.exists(), "a stale leftover survived");
        });
    }
    /// Sets `dir`'s permission bits now and back to 0o755 when dropped (a failing test still leaves a removable
    /// temporary directory).
    #[cfg(unix)]
    struct Mode(PathBuf);
    #[cfg(unix)]
    impl Mode {
        fn set(dir: &Path, mode: u32) -> Self {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir, fs::Permissions::from_mode(mode)).unwrap();
            Self(dir.to_owned())
        }
    }
    #[cfg(unix)]
    impl Drop for Mode {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
    }
    /// Make `dir` look untouched for `age`.
    fn age(dir: &Path, age: Duration) {
        fs::File::open(dir).unwrap().set_modified(std::time::SystemTime::now() - age).unwrap();
    }
    const SEVEN_HOURS: Duration = Duration::from_secs(7 * 3600);
    /// PERF-4 review item 4 / PERF-5 item 4, real replay with "keep cache": the rename that publishes a marked
    /// export fails (the cache directory turned read-only just before it). The job fails as `unreadable`, nothing is
    /// registered or published, the staged export is removed (the directory is writable again for the cleanup), and
    /// the rename's error kind is in `analysis.log`.
    #[cfg(unix)]
    #[test]
    fn a_failed_publish_rename_publishes_nothing_and_is_logged() {
        within(LONG, || {
            let Some((replay, tool, temporary)) = real_replay("a_failed_publish_rename_publishes_nothing_and_is_logged") else {
                return;
            };
            let cache = temporary.path().to_owned();
            let service = Service::default();
            let root = cache.clone();
            let mut read_only: Option<Mode> = None;
            let renamed = Arc::new(AtomicBool::new(false));
            let tried = renamed.clone();
            let hook: KeptHook = Box::new(move |point, dir| {
                match point {
                    KeptPoint::Marker => {}
                    KeptPoint::Publish => {
                        assert!(dir.join("replay/coach-replay.sha256").is_file(), "published before its marker");
                        tried.store(true, Ordering::SeqCst);
                        read_only.replace(Mode::set(&root, 0o555));
                    }
                    KeptPoint::Cleanup => drop(read_only.take()),
                }
                Ok(())
            });
            let event = import_kept(&service, &replay, "rename", &cache, &tool, Some(hook));
            assert!(renamed.load(Ordering::SeqCst), "the import never tried to publish");
            assert_eq!((event.status.as_str(), &event.error.as_ref().unwrap()["code"]), ("failed", &json!("unreadable")));
            assert!(dirs(&cache, KEPT_PREFIX).is_empty(), "{:?}", dirs(&cache, KEPT_PREFIX));
            assert!(dirs(&cache, KEPT_STAGING_PREFIX).is_empty(), "{:?}", dirs(&cache, KEPT_STAGING_PREFIX));
            assert!(last_log_line(&cache).ends_with(" cleanup=PermissionDenied"), "{}", last_log_line(&cache));
            assert!(service.registry.lock().unwrap().analyses.is_empty());
            assert_eq!(*service.slots.lock().unwrap(), 0);
        });
    }
    /// PERF-5 items 2 and 3: the start-of-run sweep removes the app's own leftovers that have not changed for 6 hours,
    /// kept-export staging and analysis working directories (`engine-job-*`) alike, and nothing else: not a fresh
    /// one, not a published `engine-kept-*`, not another name, not a file, not a symlink (nor what it points to,
    /// although that is old). Each failure is logged by step and error kind, with the number removed.
    #[cfg(unix)]
    #[test]
    fn sweep_removes_stale_app_leftovers_only_and_logs_each_failure_kind() {
        within(SHORT, || {
            let temporary = tempfile::tempdir().unwrap();
            let cache = temporary.path().join("cache");
            let make = |name: &str, old: bool| {
                let dir = cache.join(name);
                fs::create_dir_all(dir.join("ref")).unwrap();
                fs::write(dir.join("ref/table.csv"), b"a,b").unwrap();
                if old {
                    age(&dir, SEVEN_HOURS);
                }
                dir
            };
            let old_job = make(&format!("{JOB_PREFIX}old"), true);
            let old_staging = make(&format!("{KEPT_STAGING_PREFIX}old"), true);
            let fresh_job = make(&format!("{JOB_PREFIX}fresh"), false);
            let published = make(&format!("{KEPT_PREFIX}old"), true);
            let other = make("other-old", true);
            let locked = make(&format!("{JOB_PREFIX}locked"), true);
            let _locked = Mode::set(&locked, 0o555); // its contents cannot be removed
            let file = cache.join(format!("{JOB_PREFIX}file"));
            fs::write(&file, b"not a directory").unwrap();
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join("keep.txt"), b"not the cache's").unwrap();
            age(outside.path(), SEVEN_HOURS);
            let link = cache.join(format!("{JOB_PREFIX}link"));
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();
            let replay = temporary.path().join("other.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let fake = fake_tool(temporary.path(), "exit 3");

            let service = Service::default(); // the real 6 h rule
            run(&service, replay, "sweep", &cache, &fake);
            assert!(!old_job.exists(), "a stale working directory survived");
            assert!(!old_staging.exists(), "a stale staging directory survived");
            for kept in [&fresh_job, &published, &other, &locked] {
                assert!(kept.is_dir(), "{kept:?} was removed");
            }
            assert!(file.is_file());
            assert!(link.is_symlink());
            assert!(outside.path().join("keep.txt").is_file());
            let line = last_log_line(&cache);
            assert!(line.contains(" swept=2 "), "{line}");
            assert!(line.ends_with(" sweep_errors=remove:PermissionDenied"), "{line}");
        });
    }
    /// PERF-5 item 2: the sweep runs only once the engine's own cache validation has passed, and only then counts
    /// as done. A cache that resolves into OneDrive (here through a symlinked spelling) is refused and keeps its
    /// directories, old as they are; a cache path that is not a directory yet is not recorded as swept, so the same
    /// app run sweeps it once it has become a valid directory.
    #[cfg(unix)]
    #[test]
    fn sweep_waits_for_a_validated_cache() {
        within(SHORT, || {
            let temporary = tempfile::tempdir().unwrap();
            let replay = temporary.path().join("other.vrf");
            fs::write(&replay, b"replay bytes").unwrap();
            let fake = fake_tool(temporary.path(), "exit 3");
            let service = Service::default();

            let refused = temporary.path().join("OneDrive-test").join("cache");
            let staged = refused.join(format!("{KEPT_STAGING_PREFIX}old"));
            let working = refused.join(format!("{JOB_PREFIX}old"));
            for dir in [&staged, &working] {
                fs::create_dir_all(dir).unwrap();
                age(dir, SEVEN_HOURS);
            }
            let alias = temporary.path().join("alias");
            std::os::unix::fs::symlink(&refused, &alias).unwrap();
            let event = run(&service, replay.clone(), "refused", &alias, &fake).pop().unwrap();
            assert_eq!(event.status, "failed");
            assert!(staged.is_dir() && working.is_dir(), "a sweep ran in a cache the engine refuses");
            assert!(service.swept.lock().unwrap().is_empty());

            let late = temporary.path().join("late");
            fs::write(&late, b"not a directory yet").unwrap();
            run(&service, replay.clone(), "not yet", &late, &fake);
            assert!(service.swept.lock().unwrap().is_empty(), "an invalid cache was recorded as swept");
            fs::remove_file(&late).unwrap();
            let leftover = late.join(format!("{JOB_PREFIX}old"));
            fs::create_dir_all(&leftover).unwrap();
            age(&leftover, SEVEN_HOURS);
            run(&service, replay, "valid now", &late, &fake);
            assert!(!leftover.exists(), "the now valid cache was never swept");
            assert!(last_log_line(&late).contains(" swept=1"), "{}", last_log_line(&late));
        });
    }
    /// The environment variable that turns `owner_lock_child_holder` into a lock holder (PERF-5b).
    const HOLD_LOCKS: &str = "VRF_COACH_TEST_HOLD_OWNER_LOCKS";
    /// PERF-5b helper, a no-op in a normal test run: run as a child process of a test (`LockHolder`), it takes the
    /// owner lock of each directory in `HOLD_LOCKS` the way an import does (`OwnerLock::acquire`), says `HELD`, and
    /// keeps the locks until it is killed or its stdin closes.
    #[test]
    fn owner_lock_child_holder() {
        let Some(dirs) = std::env::var_os(HOLD_LOCKS) else { return };
        let locks: Vec<OwnerLock> = std::env::split_paths(&dirs)
            .map(|dir| OwnerLock::acquire(&dir).expect("the child could not lock its directory"))
            .collect();
        println!("HELD");
        std::io::stdout().flush().unwrap();
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        drop(locks);
    }
    /// Another process (this test binary, running `owner_lock_child_holder`) that owns `dirs`; killed when dropped.
    struct LockHolder(std::process::Child);
    impl LockHolder {
        fn spawn(dirs: &[PathBuf]) -> Self {
            use std::io::BufRead;
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["service::tests::owner_lock_child_holder", "--exact", "--nocapture", "--test-threads=1"])
                .env(HOLD_LOCKS, std::env::join_paths(dirs).unwrap())
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let stdout = child.stdout.take().unwrap();
            let (held, held_rx) = std::sync::mpsc::channel();
            thread::spawn(move || {
                for line in std::io::BufReader::new(stdout).lines() {
                    // the harness may print `test ... ` on the same line first
                    if line.is_ok_and(|line| line.trim_end().ends_with(" HELD") || line.trim() == "HELD") {
                        let _ = held.send(());
                    }
                }
            });
            let holder = Self(child);
            held_rx.recv_timeout(BOUND).expect("checkpoint missed: the child process did not take its locks");
            holder
        }
        /// End the child the hard way (as a crash would) and wait until it is gone.
        fn kill(mut self) {
            self.end();
        }
        fn end(&mut self) {
            let _ = self.0.kill();
            let deadline = Instant::now() + BOUND;
            while self.0.try_wait().unwrap().is_none() {
                assert!(Instant::now() < deadline, "the child process did not end");
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
    impl Drop for LockHolder {
        fn drop(&mut self) {
            self.end();
        }
    }
    /// PERF-5b (Sol review, blocking): a working or staging directory older than 6 hours whose owner lock is held,
    /// by another handle in this process or by another process (a suspended or stuck import), survives a sweep by a
    /// second app process through an alias of the cache, and through the cache's own path, for both prefixes. Old
    /// directories nobody holds go: one without a lock file (an older build's) and one whose owner died. Once the
    /// holders end (the child killed, as in a crash), the same sweep removes the rest.
    #[cfg(unix)]
    #[test]
    fn a_held_owner_lock_keeps_an_old_directory_through_any_sweep() {
        within(SHORT, || {
            let temporary = tempfile::tempdir().unwrap();
            let cache = temporary.path().join("cache");
            fs::create_dir_all(&cache).unwrap();
            let alias = temporary.path().join("alias");
            std::os::unix::fs::symlink(&cache, &alias).unwrap();
            let make = |name: String| {
                let dir = cache.join(name);
                fs::create_dir_all(dir.join("replay")).unwrap();
                fs::write(dir.join("replay/manifest.json"), b"{}").unwrap();
                dir
            };
            let (mut here, mut there, mut gone) = (Vec::new(), Vec::new(), Vec::new());
            let mut locks = Vec::new();
            for prefix in LEFTOVER_PREFIXES {
                let dir = make(format!("{prefix}here"));
                locks.push(OwnerLock::acquire(&dir).unwrap());
                here.push(dir);
                there.push(make(format!("{prefix}child")));
                gone.push(make(format!("{prefix}legacy")));
                let orphan = make(format!("{prefix}orphan"));
                drop(OwnerLock::acquire(&orphan).unwrap());
                assert!(orphan.join(owner::LOCK_FILE).is_file());
                gone.push(orphan);
            }
            let holder = LockHolder::spawn(&there);
            for dir in here.iter().chain(&there).chain(&gone) {
                age(dir, SEVEN_HOURS);
            }
            let live = || here.iter().chain(&there);

            let second = Service::default(); // the real 6 h rule
            let sweep = second.sweep_leftovers(&validate_cache(&alias).unwrap()).unwrap();
            assert_eq!((sweep.removed, sweep.busy), (4, 4), "{sweep:?}");
            assert!(sweep.errors.is_empty(), "{sweep:?}");
            assert!(sweep.log_fields().contains(" sweep_busy=4"));
            for dir in live() {
                assert!(dir.join("replay/manifest.json").is_file(), "{dir:?}, owned by a running process, was swept");
            }
            for dir in &gone {
                assert!(!dir.exists(), "{dir:?}, owned by nobody, survived");
            }
            for root in [&cache, &alias] {
                let sweep = sweep_leftovers(root, LEFTOVER_STALE_AFTER).unwrap();
                assert_eq!((sweep.removed, sweep.busy), (0, 4), "{sweep:?}");
            }
            assert!(live().all(|dir| dir.is_dir()));

            drop(locks);
            holder.kill();
            let sweep = sweep_leftovers(&alias, LEFTOVER_STALE_AFTER).unwrap();
            assert_eq!((sweep.removed, sweep.busy), (4, 0), "{sweep:?}");
            assert!(live().all(|dir| !dir.exists()), "a directory whose owner ended survived");
        });
    }
    /// PERF-5b: an owner that gives its directory up for the publish rename (`release_keep`) between a sweep's age
    /// check and its claim leaves a directory the sweep must not take: the lock file is gone (no lock to claim) but
    /// the directory's time is fresh again, which the sweep's second age check sees. No lock file is left behind.
    #[cfg(unix)]
    #[test]
    fn a_directory_its_owner_gives_up_during_a_sweep_is_not_swept() {
        within(SHORT, || {
            let cache = tempfile::tempdir().unwrap();
            let staged = cache.path().join(format!("{KEPT_STAGING_PREFIX}publishing"));
            fs::create_dir_all(staged.join("replay")).unwrap();
            let lock = OwnerLock::acquire(&staged).unwrap();
            age(&staged, SEVEN_HOURS);
            let sweep = sweep_leftovers(cache.path(), LEFTOVER_STALE_AFTER).unwrap();
            assert_eq!((sweep.removed, sweep.busy), (0, 1));
            let mut lock = Some(lock);
            SWEEP_AGED_HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |dir| {
                    if let Some(lock) = lock.take() {
                        assert!(staging_name(dir).is_some());
                        lock.release_keep().unwrap();
                    }
                }))
            });
            let sweep = sweep_leftovers(cache.path(), LEFTOVER_STALE_AFTER).unwrap();
            SWEEP_AGED_HOOK.with(|hook| hook.borrow_mut().take());
            assert_eq!((sweep.removed, sweep.busy), (0, 0), "{sweep:?}");
            assert!(staged.join("replay").is_dir(), "a directory given up for its publish was swept");
            assert!(!staged.join(owner::LOCK_FILE).exists());
        });
    }
    /// PERF-5b (Sol review): a validated cache that disappears before the sweep lists it is not recorded as swept;
    /// the same app run sweeps it once it exists again.
    #[test]
    fn a_cache_that_disappears_before_its_sweep_is_not_recorded_as_swept() {
        let temporary = tempfile::tempdir().unwrap();
        let root = validate_cache(&temporary.path().join("cache")).unwrap();
        fs::remove_dir(&root).unwrap();
        let service = Service::default();
        *service.stale_after.lock().unwrap() = Some(Duration::ZERO);
        assert_eq!(service.sweep_leftovers(&root), None);
        assert!(service.swept.lock().unwrap().is_empty(), "a cache that was never listed counts as swept");
        let leftover = root.join(format!("{JOB_PREFIX}old"));
        fs::create_dir_all(&leftover).unwrap();
        let sweep = service.sweep_leftovers(&root).expect("the cache was not swept once it existed");
        assert_eq!(sweep.removed, 1);
        assert!(!leftover.exists());
        assert_eq!(service.sweep_leftovers(&root), None, "swept twice in one run");
    }
    #[test]
    fn front_end_queue_hands_over_at_most_the_native_ceiling() {
        // the native gate is authoritative; the front end must not hold back files the gate could run, nor assume
        // more than it can ever run
        let state = include_str!("../../src/state.tsx");
        assert!(state.contains(&format!("const MAX_PARALLEL_IMPORTS = {MAX_JOBS};")), "state.tsx out of step");
        assert!(state.contains("running.current.size < MAX_PARALLEL_IMPORTS"));
    }
    #[test]
    fn coach_export_handles_missing_replays_and_scans_the_selected_cached_manifest() {
        let root = tempfile::tempdir().unwrap();
        let cache = root.path().join("demo-coach-intermediate");
        let hash = "1".repeat(64);
        let absent = "2".repeat(64);
        let unrelated = "3".repeat(64);
        let account = "01234567-89ab-cdef-0123-456789abcdef";
        let other = "33333333-4444-5555-6666-777777777777";
        for (hash, subject) in [(&hash, account), (&unrelated, other)] {
            let replay = cache
                .join(format!("engine-kept-{}", &hash[..8]))
                .join("replay");
            std::fs::create_dir_all(&replay).unwrap();
            std::fs::write(replay.join("coach-replay.sha256"), hash).unwrap();
            std::fs::write(
                replay.join("manifest.json"),
                json!({"players":[{"subject":subject}]}).to_string(),
            )
            .unwrap();
        }
        let svc = Service::default();
        let (accounts, ids, paths) = svc
            .coach_export_context(&[hash, absent], root.path())
            .unwrap();
        assert_eq!(accounts, vec![account]);
        let ai = crate::llm::Llm::default();
        assert!(
            crate::report_export::scan("<p>anon facts</p>", &accounts, &ids, &paths, &ai).is_ok()
        );
        assert!(
            crate::report_export::scan("<p>3456789a</p>", &accounts, &ids, &paths, &ai).is_err()
        );
        assert!(crate::report_export::scan(
            &format!("<p>{other}</p>"),
            &accounts,
            &ids,
            &paths,
            &ai
        )
        .is_err());
    }

    #[test]
    fn unsupported_build_uses_a_version_or_versionless_text() {
        let diagnostic = |branch: &str| {
            format!(
            "error: unsupported branch: no payload transform is registered for replay branch '{branch}'; known branches: ++Ares-Core+release-13.09"
        )
        };
        let known = engine_error(EngineError::new(
            ErrorKind::UnsupportedBuild,
            diagnostic("++Ares-Core+release-99.01"),
        ));
        assert_eq!(known["code"], "unsupported_version");
        assert_eq!(known["build"], "99.01");
        for detail in [
            "",
            "error: unsupported branch: future",
            &diagnostic("/private/replays/demo.vrf"),
            &diagnostic("++Ares-Core+release-99.01/private/demo.vrf"),
        ] {
            let unknown = engine_error(EngineError::new(ErrorKind::UnsupportedBuild, detail));
            assert_eq!(unknown["code"], "unsupported_version_unknown");
            assert!(unknown.get("build").is_none());
            assert!(!unknown.to_string().contains("/private"));
        }
    }
    #[test]
    fn failed_cross_check_is_not_an_internal_error() {
        let value = engine_error(EngineError::new(ErrorKind::CheckFailed, "K2_deaths: Red Neon"));
        assert_eq!(value["code"], "check_failed");
        assert_eq!(error(ErrorKind::PipelineFailed)["code"], "internal");
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../i18n");
        for lang in ["zh-CN", "en"] {
            let ui: Value = serde_json::from_slice(&fs::read(root.join(format!("ui.{lang}.json"))).unwrap()).unwrap();
            let text = ui["error"]["check_failed"].as_str().unwrap_or_default();
            assert!(!text.is_empty() && !text.contains("{{"), "{lang}: error.check_failed");
        }
    }
    fn read(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).expect("required local fixture missing")).unwrap()
    }
    fn run(service: &Service, path: PathBuf, id: &str, cache: &Path, tool: &Path) -> Vec<Progress> {
        let cancel = service.register(id).unwrap();
        let events = Mutex::new(Vec::new());
        service.run(
            Job {
                path,
                id: id.into(),
                cancel,
                cache: cache.into(),
                keep: false,
            },
            tool,
            |e| events.lock().unwrap().push(e),
        );
        events.into_inner().unwrap()
    }
    fn exact(a: &Value, b: &Value) {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => assert_eq!(x.as_f64(), y.as_f64()),
            (Value::Array(x), Value::Array(y)) => {
                assert_eq!(x.len(), y.len());
                for (a, b) in x.iter().zip(y) {
                    exact(a, b);
                }
            }
            (Value::Object(x), Value::Object(y)) => {
                assert_eq!(x.len(), y.len());
                for (k, a) in x {
                    exact(a, &y[k]);
                }
            }
            _ => assert_eq!(a, b),
        }
    }
    fn strip_metadata(ranking: &mut Value) {
        for f in ranking["ranked"].as_array_mut().unwrap() {
            for k in ["min_n", "better", "trend"] {
                f.as_object_mut().unwrap().remove(k);
            }
        }
    }
    /// TA-2a: the loaded matches keep their schematics whatever the next import does.
    #[test]
    fn schematics_survive_every_import_outcome() {
        use crate::coach::{scenes::tests as scenes, InputError, Pick, Team};
        let Some((home, replays, tool)) = local_replays("schematics_survive_every_import_outcome") else {
            return;
        };
        let temporary = tempfile::tempdir_in(&home).unwrap();
        let cache = temporary.path();
        let file = |id: &str| {
            fs::read_dir(&replays)
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.file_name().unwrap().to_str().unwrap().starts_with(id))
                .expect("local replay")
        };
        let (first, second) = (file("03a473ff"), file("bfd96ba4"));
        let service = Service::default();
        let import =
            |path: &Path, job: &str| run(&service, path.into(), job, cache, &tool).pop().unwrap();
        let loaded = |event: &Progress| {
            assert_eq!(event.status, "done", "{:?}", event.error);
            event.fixture.as_ref().unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let rows = |id: &str| scenes::rows(&service.registry.lock().unwrap().analyses[id]);
        let code = |event: &Progress| event.error.as_ref().unwrap()["code"].clone();

        // readable after the exports went and compact() ran
        let a = loaded(&import(&first, "a"));
        let before = rows(&a);
        scenes::assert_golden("03a473ff", &before);

        assert_eq!(code(&import(&first, "again")), "duplicate");
        assert_eq!(rows(&a), before);

        // the last candidate's round does not exist: the engine fails after it computed all other scenes
        scenes::FAULT.set(Some(|input, _| {
            let team = input.teams.last_mut().unwrap();
            let mut facts = team.rounds[0].clone();
            facts.round = 99;
            team.rounds.push(facts);
            let mut candidate = team.candidates[0].clone();
            candidate.round = 99;
            team.candidates.push(candidate);
        }));
        let event = import(&second, "broken");
        assert_eq!(event.status, "failed");
        assert_eq!(code(&event), "internal");
        assert!(event.fixture.is_none());
        assert_eq!(service.registry.lock().unwrap().analyses.len(), 1);
        assert_eq!(rows(&a), before);

        // F2: a broken fact on a supported replay fails the import with the existing analysis error, not an empty table
        scenes::REPORT_FAULT.set(Some(scenes::lose_a_round_fact));
        let event = import(&second, "no fact");
        assert_eq!(
            (event.status.as_str(), code(&event)),
            ("failed", json!("internal"))
        );
        assert!(event.fixture.is_none());
        assert_eq!(service.registry.lock().unwrap().analyses.len(), 1);
        assert_eq!(rows(&a), before);

        scenes::FAULT.set(Some(|_, cancel| cancel.cancel()));
        let event = import(&second, "stopped");
        assert_eq!(event.status, "cancelled");
        assert!(event.fixture.is_none());
        assert_eq!(service.registry.lock().unwrap().analyses.len(), 1);
        assert_eq!(rows(&a), before);

        let b = loaded(&import(&second, "b"));
        let other = rows(&b);
        scenes::assert_golden("bfd96ba4", &other);
        assert_eq!(rows(&a), before);

        // switching the team and the player reads the same rows
        let players: Vec<_> = service.registry.lock().unwrap().identities.clone();
        assert!(players.len() >= 10);
        for player in &players {
            for team in [Team::Blue, Team::Red] {
                let picks: Vec<_> = [&a, &b]
                    .into_iter()
                    .map(|id| Pick {
                        match_id: id.clone(),
                        anchor_team: Some(team),
                    })
                    .collect();
                let built: Result<_, InputError> =
                    service.coach_input_with_anchor(&picks, Some(player), "en", true);
                assert!(built.is_ok());
            }
        }
        assert_eq!((rows(&a), rows(&b)), (before.clone(), other.clone()));

        service.remove(&a);
        assert_eq!(service.registry.lock().unwrap().analyses.len(), 1);
        // F2b: the supported map of the first replay lost its metadata during the import. Each case fails the import
        // with the existing error and leaves nothing; the other match stays readable.
        for (name, fault) in scenes::LOST_MAP_METADATA {
            scenes::ANALYSIS_FAULT.set(Some(fault));
            let event = import(&first, name);
            assert_eq!(
                (event.status.as_str(), code(&event)),
                ("failed", json!("internal")),
                "{name}"
            );
            assert!(event.fixture.is_none(), "{name}");
            assert_eq!(service.registry.lock().unwrap().analyses.len(), 1, "{name}");
            assert_eq!(rows(&b), other, "{name}");
        }
        assert_eq!(loaded(&import(&first, "back")), a);
        assert_eq!((rows(&a), rows(&b)), (before, other));
        // the broken and the stopped import left nothing behind
        service.remove(&a);
        service.remove(&b);
        assert!(!fs::read_dir(cache)
            .unwrap()
            .any(|e| e.unwrap().path().is_dir()));
    }
    /// TA-2b (acceptance 12): the loaded matches keep their round replay rows whatever the next import does; a
    /// failure or a cancel inside the round replay step registers nothing; the rows read the same after `compact()`
    /// and after a perspective switch; remove then import again gives the same rows. Carried test 3: map metadata of
    /// another map is a broken import (the TA-2a readiness rule, `schematics::supported`), never "unsupported map".
    #[test]
    fn round_replay_survives_every_import_outcome() {
        use crate::coach::{round_replay, scenes::tests as scenes, InputError, Pick, Team};
        let Some((home, replays, tool)) = local_replays("round_replay_survives_every_import_outcome") else {
            return;
        };
        let temporary = tempfile::tempdir_in(&home).unwrap();
        let cache = temporary.path();
        let file = |id: &str| {
            fs::read_dir(&replays)
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.file_name().unwrap().to_str().unwrap().starts_with(id))
                .expect("local replay")
        };
        let (first, second) = (file("03a473ff"), file("bfd96ba4"));
        let service = Service::default();
        let import =
            |path: &Path, job: &str| run(&service, path.into(), job, cache, &tool).pop().unwrap();
        let loaded = |event: &Progress| {
            assert_eq!(event.status, "done", "{:?}", event.error);
            event.fixture.as_ref().unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let code = |event: &Progress| event.error.as_ref().unwrap()["code"].clone();
        let stored = |id: &str| {
            let registry = service.registry.lock().unwrap();
            let a = &registry.analyses[id];
            [a.round_replay_rows("Red").unwrap(), a.round_replay_rows("Blue").unwrap()]
        };
        let read = |id: &str| [Team::Red, Team::Blue].map(|t| service.round_replay(id, t, None).unwrap());
        let failed = |event: &Progress, want: &str, name: &str| {
            assert_eq!(event.status, want, "{name}");
            if want == "failed" {
                assert_eq!(code(event), json!("internal"), "{name}");
            }
            assert!(event.fixture.is_none(), "{name}");
            assert_eq!(service.registry.lock().unwrap().analyses.len(), 1, "{name}");
        };

        // readable after the exports went and compact() ran
        let a = loaded(&import(&first, "a"));
        let (before, read_a) = (stored(&a), read(&a));
        for rows in &before {
            let demo_coach_engine::timeline::StoredRows::Rows(rows) = rows else { panic!("no table") };
            assert!(!rows.is_empty() && rows.iter().all(|x| x.v == Some(3) && x.json.is_some()));
        }
        assert!(read_a.iter().all(|x| x["read"] == "ok"));
        assert_eq!(service.round_replay("missing", Team::Red, None), Err("error.not_found".into()));

        assert_eq!(code(&import(&first, "again")), "duplicate");
        assert_eq!((stored(&a), read(&a)), (before.clone(), read_a.clone()));

        // a failure inside this step, after every row was built
        round_replay::FAULT.set(Some(|_, _, _| {
            Err(EngineError::new(ErrorKind::PipelineFailed, "round replay fixture"))
        }));
        failed(&import(&second, "broken step"), "failed", "broken step");
        assert_eq!(stored(&a), before);
        // a write that fails half-way (the table refuses the middle row)
        round_replay::FAULT.set(Some(|analysis, rows, _| {
            analysis
                .connection()
                .execute_batch(
                    "DROP TABLE team_round_replay;
                     CREATE TABLE team_round_replay (v INTEGER, team VARCHAR CHECK (team <> ''), round INTEGER,
                                                     row_json VARCHAR, rules_version VARCHAR);",
                )
                .unwrap();
            let middle = rows.len() / 2;
            rows[middle].team.clear();
            Ok(())
        }));
        failed(&import(&second, "broken write"), "failed", "broken write");
        assert_eq!(stored(&a), before);
        // a cancel inside this step
        round_replay::FAULT.set(Some(|_, _, cancel| {
            cancel.cancel();
            Ok(())
        }));
        failed(&import(&second, "stopped"), "cancelled", "stopped");
        assert_eq!(stored(&a), before);

        let b = loaded(&import(&second, "b"));
        let (other, read_b) = (stored(&b), read(&b));
        assert!(read_b.iter().all(|x| x["read"] == "ok"));
        assert_eq!((stored(&a), read(&a)), (before.clone(), read_a.clone()));

        // switching the team and the player reads the same rows
        let players: Vec<_> = service.registry.lock().unwrap().identities.clone();
        assert!(players.len() >= 10);
        for player in &players {
            for team in [Team::Blue, Team::Red] {
                let picks: Vec<_> = [&a, &b]
                    .into_iter()
                    .map(|id| Pick {
                        match_id: id.clone(),
                        anchor_team: Some(team),
                    })
                    .collect();
                let built: Result<_, InputError> =
                    service.coach_input_with_anchor(&picks, Some(player), "en", true);
                assert!(built.is_ok());
            }
        }
        assert_eq!((stored(&a), stored(&b)), (before.clone(), other.clone()));
        assert_eq!((read(&a), read(&b)), (read_a.clone(), read_b.clone()));
        // compact() again: still readable, the same
        service.registry.lock().unwrap().analyses.get_mut(&a).unwrap().compact().unwrap();
        assert_eq!((stored(&a), read(&a)), (before.clone(), read_a.clone()));

        service.remove(&a);
        assert_eq!(service.round_replay(&a, Team::Red, None), Err("error.not_found".into()));
        for (name, fault) in scenes::LOST_MAP_METADATA {
            scenes::ANALYSIS_FAULT.set(Some(fault));
            failed(&import(&first, name), "failed", name);
            assert_eq!((stored(&b), read(&b)), (other.clone(), read_b.clone()), "{name}");
        }
        // remove then import again: the same rows
        assert_eq!(loaded(&import(&first, "back")), a);
        assert_eq!((stored(&a), read(&a)), (before, read_a));
        assert_eq!((stored(&b), read(&b)), (other, read_b));
        service.remove(&a);
        service.remove(&b);
        assert!(!fs::read_dir(cache)
            .unwrap()
            .any(|e| e.unwrap().path().is_dir()));
    }
    /// TD-2 (handoff phase 2.3): the level facts are stored at import and survive `compact()`; a failure inside the
    /// level step (a missing input, a write that fails half-way) or a cancel there registers nothing and leaves the
    /// loaded match's rows as they were.
    #[test]
    fn levels_step_failure_or_cancel_registers_nothing() {
        use demo_coach_engine::levels::{StoredLevels, LEVELS_V};
        let Some((home, replays, tool)) = local_replays("levels_step_failure_or_cancel_registers_nothing") else {
            return;
        };
        let temporary = tempfile::tempdir_in(&home).unwrap();
        let cache = temporary.path();
        let file = |id: &str| {
            fs::read_dir(&replays)
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.file_name().unwrap().to_str().unwrap().starts_with(id))
                .expect("local replay")
        };
        let (first, second) = (file("03a473ff"), file("bfd96ba4"));
        let service = Service::default();
        let import = |path: &Path, job: &str| run(&service, path.into(), job, cache, &tool).pop().unwrap();
        let stored = |id: &str| {
            let registry = service.registry.lock().unwrap();
            let a = &registry.analyses[id];
            [a.levels_rows("Blue").unwrap(), a.levels_rows("Red").unwrap()]
        };
        let failed = |event: &Progress, want: &str, name: &str| {
            assert_eq!(event.status, want, "{name}");
            if want == "failed" {
                assert_eq!(event.error.as_ref().unwrap()["code"], json!("internal"), "{name}");
            }
            assert!(event.fixture.is_none(), "{name}");
            assert_eq!(service.registry.lock().unwrap().analyses.len(), 1, "{name}");
        };
        let done = import(&first, "a");
        assert_eq!(done.status, "done", "{:?}", done.error);
        let a = done.fixture.as_ref().unwrap()["id"].as_str().unwrap().to_owned();
        let before = stored(&a);
        for rows in &before {
            let StoredLevels::Rows(rows) = rows else { panic!("no team_levels after compact()") };
            assert!(rows.len() > 1 && rows[0].round == 0);
            assert!(rows.iter().all(|x| x.v == Some(LEVELS_V) && x.json.is_some()));
        }

        // an input of the step is missing
        LEVELS_FAULT.set(Some(|analysis, _| {
            analysis.connection().execute_batch("DROP TABLE levels_kills").unwrap();
        }));
        failed(&import(&second, "broken input"), "failed", "broken input");
        assert_eq!(stored(&a), before);
        // the write fails half-way (the table refuses a middle row): the transaction leaves nothing
        LEVELS_FAULT.set(Some(|analysis, _| {
            analysis
                .connection()
                .execute_batch(
                    "DROP TABLE team_levels;
                     CREATE TABLE team_levels (v INTEGER, team VARCHAR, round INTEGER CHECK (round <> 7),
                                               row_json VARCHAR, rules_version VARCHAR);",
                )
                .unwrap();
        }));
        failed(&import(&second, "broken write"), "failed", "broken write");
        assert_eq!(stored(&a), before);
        // a cancel at the step
        LEVELS_FAULT.set(Some(|_, cancel| cancel.cancel()));
        failed(&import(&second, "stopped"), "cancelled", "stopped");
        assert_eq!(stored(&a), before);

        let done = import(&second, "b");
        assert_eq!(done.status, "done", "{:?}", done.error);
        let b = done.fixture.as_ref().unwrap()["id"].as_str().unwrap().to_owned();
        assert!(stored(&b).iter().all(|r| matches!(r, StoredLevels::Rows(rows) if rows.len() > 1)));
        assert_eq!(stored(&a), before);
        service.remove(&a);
        service.remove(&b);
    }
    #[test]
    fn batch_registration_is_atomic_and_cache_clear_preserves_the_root() {
        let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").unwrap());
        let temporary = tempfile::tempdir_in(home).unwrap();
        let root = temporary.path();
        fs::write(root.join("user-sentinel"), b"keep").unwrap();
        fs::create_dir(root.join("demo-coach-intermediate")).unwrap();
        fs::write(root.join("demo-coach-intermediate/test"), b"cache").unwrap();
        let service = Service::default();
        service.register("existing").unwrap();
        assert!(service
            .register_many(&["new".into(), "existing".into()])
            .is_err());
        assert_eq!(service.tokens.lock().unwrap().len(), 1);
        assert!(service.clear_cache(root).is_err());
        service.tokens.lock().unwrap().clear();
        service.clear_cache(root).unwrap();
        assert!(root.join("user-sentinel").exists());
        assert!(!root.join("demo-coach-intermediate").exists());
        #[cfg(unix)]
        {
            let other = tempfile::tempdir_in(root).unwrap();
            fs::write(other.path().join("sentinel"), b"keep").unwrap();
            std::os::unix::fs::symlink(other.path(), root.join("demo-coach-intermediate")).unwrap();
            assert!(service.clear_cache(root).is_err());
            assert!(other.path().join("sentinel").exists());
        }
    }
    /// The ids of the 13 golden replays (`tests/golden/<id>.json`). The replay folder can hold more (P6-0b: eleven
    /// 13.11 replays beside them); the golden-bound tests take only these.
    fn golden_replay_ids() -> Vec<String> {
        let golden = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/golden");
        let mut ids: Vec<String> = fs::read_dir(golden)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .map(|p| p.file_stem().unwrap().to_string_lossy().into_owned())
            .collect();
        ids.sort();
        assert_eq!(ids.len(), 13, "golden replay ids");
        ids
    }
    #[test]
    fn command_layer_real_replays_privacy_combined_cancel_and_errors() {
        let Some((home, replays, tool)) = local_replays("command_layer_real_replays_privacy_combined_cancel_and_errors")
        else {
            return;
        };
        let root = PathBuf::from(std::env::var_os("VRF_COACH_REPO").unwrap());
        let temporary = tempfile::tempdir_in(&home).unwrap();
        let cache = temporary.path();
        let service = Arc::new(Service::default());
        let files = crate::coach::scenes::tests::golden_replay_files(&replays, &golden_replay_ids());
        assert_eq!(files.len(), 13);
        // Actual mid-export cancellation through the same command service as Tauri.
        let token = service.register("cancel").unwrap();
        let child = service.clone();
        let canceller = Mutex::new(None);
        service.run(
            Job {
                path: files[0].clone(),
                id: "cancel".into(),
                cancel: token,
                cache: cache.into(),
                keep: false,
            },
            &tool,
            |e| {
                if e.status == "reading" {
                    let child = child.clone();
                    *canceller.lock().unwrap() = Some(thread::spawn(move || {
                        thread::sleep(Duration::from_millis(50));
                        child.cancel("cancel");
                    }));
                }
                if e.status == "cancelled" {
                    assert!(e.fixture.is_none());
                }
                assert_ne!(e.status, "done");
            },
        );
        canceller.into_inner().unwrap().unwrap().join().unwrap();
        assert!(!fs::read_dir(cache)
            .unwrap()
            .any(|e| e.unwrap().path().is_dir()));
        let corrupt = cache.join("corrupt.vrf");
        fs::write(&corrupt, b"broken replay").unwrap();
        assert_eq!(
            run(&service, corrupt, "corrupt", cache, &tool)
                .last()
                .unwrap()
                .error
                .as_ref()
                .unwrap()["code"],
            "corrupt"
        );
        assert_eq!(
            run(
                &service,
                files[0].clone(),
                "missing",
                cache,
                &cache.join("absent-tool")
            )
            .last()
            .unwrap()
            .error
            .as_ref()
            .unwrap()["code"],
            "tool_missing"
        );
        assert_eq!(
            run(&service, cache.join("fake.txt"), "invalid", cache, &tool)
                .last()
                .unwrap()
                .error
                .as_ref()
                .unwrap()["code"],
            "not_vrf"
        );
        let results = Mutex::new(Vec::new());
        // Two simultaneous callers, not a front-end-only concurrency limit.
        thread::scope(|scope| {
            for (chunk, part) in files.chunks(5).enumerate() {
                let service = &service;
                let results = &results;
                let tool = &tool;
                scope.spawn(move || {
                    for (i, file) in part.iter().enumerate() {
                        let events = run(
                            service,
                            file.clone(),
                            &format!("real-{chunk}-{i}"),
                            cache,
                            tool,
                        );
                        assert!(events.iter().any(|e| e.status == "reading"));
                        assert!(events.iter().any(|e| e.status == "analyzing"));
                        let event = events.last().unwrap();
                        assert_eq!(event.status, "done", "{:?}", event.error);
                        results.lock().unwrap().push(event.fixture.clone().unwrap());
                    }
                });
            }
        });
        let matches = results.into_inner().unwrap();
        // Optional local benchmark: sample this process after all 13 imports settle,
        // before combined queries or removal. The marker never contains identities.
        if let Some(marker) = std::env::var_os("VRF_COACH_APP_IDLE_PROBE") {
            let marker = PathBuf::from(marker);
            fs::write(&marker, std::process::id().to_string()).unwrap();
            let started = Instant::now();
            while !marker.with_extension("resume").exists() {
                assert!(
                    started.elapsed() < Duration::from_secs(60),
                    "idle probe timed out"
                );
                thread::sleep(Duration::from_millis(100));
            }
        }
        let selected = AccountKey::from_local(std::env::var("VRF_COACH_ME").unwrap());
        let key = service.opaque(&selected);
        let ids: Vec<_> = matches
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect();
        let (accounts, paths) = service.export_context(&ids, &key).unwrap();
        assert_eq!(accounts.len(), 130);
        assert!(service.export_context(&ids, "unknown-player").is_err());
        if let Some(samples) = std::env::var_os("DC_EXPORT_SAMPLES") {
            let ai = crate::llm::Llm::default();
            for file in fs::read_dir(samples).unwrap().flatten() {
                if file.path().extension().is_some_and(|e| e == "html") {
                    let html = fs::read_to_string(file.path()).unwrap();
                    assert!(
                        crate::report_export::scan(&html, &accounts, &ids, &paths, &ai).is_ok(),
                        "sample export failed privacy scan"
                    );
                } else if file.path().extension().is_some_and(|e| e == "pdf") {
                    let bytes = fs::read(file.path()).unwrap();
                    let raw = String::from_utf8_lossy(&bytes);
                    assert!(
                        ai.scan_export(&raw, &accounts).is_ok(),
                        "PDF account/key scan failed"
                    );
                    let lower = raw.to_lowercase();
                    assert!(
                        !ids.iter()
                            .chain(&paths)
                            .any(|s| !s.is_empty() && lower.contains(&s.to_lowercase())),
                        "PDF identifier/path scan failed"
                    );
                }
            }
            let changed = std::process::Command::new("git")
                .args(["diff", "HEAD", "--", "vrf-coach/app", "PROGRESS.md"])
                .current_dir(&root)
                .output()
                .unwrap();
            // Source tests intentionally contain synthetic UUID canaries. Check actual
            // account fragments here; the export documents additionally reject all UUIDs.
            let fragments: std::collections::HashSet<Vec<u8>> = accounts
                .iter()
                .flat_map(|id| [id.to_lowercase(), id.to_lowercase().replace('-', "")])
                .flat_map(|form| {
                    form.as_bytes()
                        .windows(8)
                        .map(|w| w.to_vec())
                        .collect::<Vec<_>>()
                })
                .collect();
            let diff = String::from_utf8(changed.stdout).unwrap().to_lowercase();
            assert!(
                !diff.as_bytes().windows(8).any(|w| fragments.contains(w)),
                "actual account fragment in changed source"
            );
        }
        let combined = service.combined(&ids, &key).unwrap();
        let mut actual = combined.clone();
        strip_metadata(&mut actual);
        exact(
            &actual,
            &read(&root.join("vrf-coach/tests/golden/ranking/combined_me.json"))["players"]["me"],
        );
        for m in &matches {
            let stem = &m["id"].as_str().unwrap()[..8];
            // All 13 compacted analyses use the actual lazy command service.
            let id = m["id"].as_str().unwrap();
            let replay = service.replay_round(id, 0).unwrap();
            assert_eq!(replay.players.len(), 10);
            assert!(m["match"]["replay_supported"].as_bool().unwrap());
            for p in &replay.players {
                assert!(m["players"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|v| v["player_state"] == p["player_state"]));
            }
            assert!(service.replay_round(id, -1).is_err());
            if let Some(out) = std::env::var_os("VRF_COACH_REPLAY_QA") {
                let out = PathBuf::from(out);
                fs::create_dir_all(&out).unwrap();
                fs::write(
                    out.join(format!("{stem}-0.json")),
                    serde_json::to_vec(&replay).unwrap(),
                )
                .unwrap();
                if stem == "e79d7399" {
                    let largest = service.replay_round(id, 1).unwrap();
                    assert!(largest.frames.len() > replay.frames.len());
                    fs::write(
                        out.join(format!("{stem}-1.json")),
                        serde_json::to_vec(&largest).unwrap(),
                    )
                    .unwrap();
                }
                let map = replay.meta["map"].as_str().unwrap();
                let outline = service.replay_outline(map).unwrap();
                assert!(!outline.is_empty());
                fs::write(
                    out.join(format!("outline-{map}.json")),
                    serde_json::to_vec(&outline).unwrap(),
                )
                .unwrap();
            }
            let expected = read(&root.join(format!("vrf-coach/tests/golden/{stem}.json")));
            for p in m["players"].as_array().unwrap() {
                let expected = expected["players"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| v["key"] == p["key"])
                    .unwrap();
                for field in ["kills", "deaths", "assists", "acs", "adr", "headshot_pct"] {
                    exact(&p[field], &expected[field]);
                }
                assert!(p["account"].as_str().unwrap().starts_with("player-"));
            }
            let golden = read(&root.join(format!("vrf-coach/tests/golden/ranking/{stem}.json")));
            for (player, ranking) in m["ranking"].as_object().unwrap() {
                let mut r = ranking.clone();
                strip_metadata(&mut r);
                exact(&r, &golden["players"][player]);
            }
        }
        let duplicate = run(&service, files[0].clone(), "duplicate", cache, &tool);
        assert_eq!(
            duplicate.last().unwrap().error.as_ref().unwrap()["code"],
            "duplicate"
        );
        // Subset selection must actually re-evaluate; trend rows come only from selected matches.
        let subset = service.combined(&ids[..2], &key).unwrap();
        for f in subset["ranked"].as_array().unwrap() {
            for point in f["trend"].as_array().unwrap() {
                assert!(ids[..2]
                    .iter()
                    .any(|id| id == point["match_id"].as_str().unwrap()));
            }
        }
        let serialized =
            serde_json::to_string(&json!({"matches":matches,"combined":combined})).unwrap();
        let log = fs::read_to_string(cache.join("analysis.log")).unwrap();
        let registry = service.registry.lock().unwrap();
        for account in &registry.identities {
            let id = account.local_settings_value();
            assert!(!serialized.contains(id));
            assert!(!log.contains(id));
            assert!(!serialized.contains(&id[..8]));
            assert!(!log.contains(&id[..8]));
        }
        drop(registry);
        assert!(!log.contains(root.to_str().unwrap()));
        // Optional local QA artifact contains only the IPC DTOs, never identity mappings.
        if let Some(out) = std::env::var_os("VRF_COACH_APP_QA") {
            fs::write(PathBuf::from(&out).with_extension("log"), &log).unwrap();
            fs::write(out, serialized).unwrap();
        }
        for id in &ids {
            service.remove(id);
        }
        assert!(service.replay_round(&ids[0], 0).is_err());
        assert!(service.replay_outline("Infinity").unwrap().is_empty());
        assert!(service.registry.lock().unwrap().analyses.is_empty());
        assert!(!fs::read_dir(cache)
            .unwrap()
            .any(|e| e.unwrap().path().is_dir()));
    }
}
