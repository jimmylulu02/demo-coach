//! Retained schematics (TA-2a; docs/TEAM_ASSESSMENT.md 3.3, 3.6, 3.13). The app passes the candidates and the facts
//! of its guarded request layer; the scenes, scripts and checks are computed here from the import connection and
//! written to `team_schematics` before the exports and the intermediate tables go. The reference is
//! research/ai2/schematics.py and animated_proto.py (research/ai2/team_schematics.py).
pub(crate) mod data;
pub(crate) mod script;
pub(crate) mod stat;

use crate::timeline::{self, RoundTimeline, SceneEvidence, SceneOutcome, Timeline};
use crate::{db::InterruptGuard, Analysis, CancelToken, EngineError, ErrorKind, Result};
use data::{supported, Data, Moves};
use duckdb::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// Table layout version, separate from the rule version. Readers select it alone first.
pub const SCHEMA_VERSION: i64 = 1;

/// Candidates and language-independent facts, both teams. Players are engine labels ("Red Sage"), never accounts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SceneInput {
    pub rules_version: String,
    pub teams: Vec<TeamScenes>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TeamScenes {
    pub team: String,
    pub candidates: Vec<Candidate>,
    /// Facts of every round with a candidate.
    pub rounds: Vec<RoundFacts>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Trade,
    Retake,
    Exec,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Trade => "trade",
            Self::Retake => "retake",
            Self::Exec => "exec",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Candidate {
    pub principle: String,
    pub kind: Kind,
    /// One-based round.
    pub round: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RoundFacts {
    pub round: i64,
    pub side: String,
    pub won: Option<bool>,
    pub result: Option<String>,
    pub kills: Vec<KillFact>,
    pub exec: Option<ExecFact>,
    pub plant: Option<PlantFact>,
    pub retake: Option<RetakeFact>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct KillFact {
    pub t: String,
    pub killer: Option<String>,
    pub victim: String,
    pub traded_3s: Option<bool>,
    pub mate_m: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ExecFact {
    pub ours: bool,
    pub site: Option<String>,
    pub clock: Option<String>,
    pub kinds: Option<Vec<String>>,
    pub entry: Option<EntryFact>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EntryFact {
    pub who: Option<String>,
    pub clock: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PlantFact {
    pub site: Option<String>,
    pub clock: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RetakeFact {
    pub ours: bool,
    pub anchors: Option<i64>,
    pub anchor_players: Vec<String>,
    pub arrivals: Vec<ArrivalFact>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ArrivalFact {
    pub who: String,
    pub t: String,
}

/// One row of `team_schematics`; a dropped row has only its key, status, checks and versions.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Schematic {
    pub schema_version: i64,
    pub status: String,
    pub team: String,
    pub round: i64,
    pub principle: String,
    pub kind: Option<String>,
    pub mode: Option<String>,
    pub coverage: Value,
    pub subject: Value,
    pub replay_fact: Option<String>,
    pub anchor_ms: Option<i64>,
    pub elements: Value,
    pub near: Value,
    pub script: Value,
    pub script_reason: Option<String>,
    pub checks: Value,
    pub inputs: Value,
    pub rules_version: String,
}

impl Schematic {
    /// Readers treat a dropped row as "no schematic".
    pub fn drawn(&self) -> bool {
        self.status == "drawn"
    }
}

/// What the import step did. Not-applicable units have no row; they are only counted here.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct SceneSummary {
    pub drawn: usize,
    pub dropped: usize,
    pub not_applicable: BTreeMap<&'static str, usize>,
    /// Why a match has no scenes at all: `unsupported_map` or `duplicate_agent`. None when the scenes were computed.
    pub skipped: Option<&'static str>,
}

impl SceneSummary {
    /// A match whose scenes are not computed; the import goes on with an empty table.
    pub fn skipped(reason: &'static str) -> Self {
        Self {
            skipped: Some(reason),
            ..Self::default()
        }
    }
}

/// What a reader sees in a stored table.
#[derive(Clone, Debug, PartialEq)]
pub enum Schematics {
    Rows(Vec<Schematic>),
    /// No table, or a layout this build does not know: "old data, re-import". Nothing else was read.
    OldData,
}

/// Whether the shipped reference supports a map (fix round 2, F2b): it has a row in `map_minimap.csv` and callouts
/// in `map_callouts.csv`, the files the engine embeds. The app adds the catalog test (`coach/dto.rs`). Nothing the
/// import derives decides this.
pub fn reference_has_map(map: &str) -> bool {
    ["map_minimap.csv", "map_callouts.csv"].iter().all(|file| {
        crate::embedded::CSV
            .iter()
            .find(|(name, _)| name == file)
            .is_some_and(|(_, text)| {
                let mut lines = text.lines();
                lines.next().and_then(|h| h.split(',').next()) == Some("map_codename")
                    && lines.any(|l| l.split(',').next() == Some(map))
            })
    })
}

/// Compute every row from the import connection; writes nothing.
pub fn compute(
    con: &Connection,
    input: &SceneInput,
    cancel: &CancelToken,
) -> Result<(Vec<Schematic>, SceneSummary)> {
    compute_with_timeline(con, input, cancel).map(|(rows, summary, _)| (rows, summary))
}

/// The schematics and the round timeline of the round replay (TA-2b) from one read of the import tables. The
/// timeline is None when the map is not supported (no scenes, no round replay rows).
pub fn compute_with_timeline(
    con: &Connection,
    input: &SceneInput,
    cancel: &CancelToken,
) -> Result<(Vec<Schematic>, SceneSummary, Option<Timeline>)> {
    cancel.check()?;
    if !supported(con)? {
        return Ok((Vec::new(), SceneSummary::skipped("unsupported_map"), None));
    }
    let data = Data::load(con, input)?;
    compute_from(con, &data, input, cancel).map(|(rows, summary, timeline)| (rows, summary, Some(timeline)))
}

/// `compute_with_timeline` from loaded data (the import, or the TA-2b fixtures' tampered copy).
pub(crate) fn compute_from(
    con: &Connection,
    data: &Data,
    input: &SceneInput,
    cancel: &CancelToken,
) -> Result<(Vec<Schematic>, SceneSummary, Timeline)> {
    let mut rounds = timeline::rounds(data);
    // Which frames need a movement witness depends on the scene, and player_movement holds millions of rows. So a
    // pass collects the windows it asked for and counts them as seen; the pass that asks for nothing new is the result.
    let moves = Moves::default();
    loop {
        cancel.check()?;
        let (rows, summary, scenes) = pass(data, &moves, input, &rounds, cancel)?;
        let rotate: Vec<_> = rounds
            .iter()
            .map(|tl| timeline::rotate_attempts(data, &moves, tl))
            .collect();
        if !moves.fetch(con)? {
            for (tl, attempts) in rounds.iter_mut().zip(rotate) {
                tl.rotate = attempts;
            }
            return Ok((rows, summary, Timeline { rounds, scenes }));
        }
    }
}

type Pass = (Vec<Schematic>, SceneSummary, Vec<SceneEvidence>);

fn pass(
    data: &Data,
    moves: &Moves,
    input: &SceneInput,
    rounds: &[RoundTimeline],
    cancel: &CancelToken,
) -> Result<Pass> {
    let mut rows = Vec::new();
    let mut summary = SceneSummary::default();
    let mut evidence = Vec::new();
    for team in &input.teams {
        for c in &team.candidates {
            cancel.check()?;
            let facts = team
                .rounds
                .iter()
                .find(|r| r.round == c.round)
                .ok_or_else(|| {
                    EngineError::new(ErrorKind::InvalidInput, "scene facts are missing")
                })?;
            let round = data.round(c.round).ok_or_else(|| {
                EngineError::new(ErrorKind::InvalidInput, "scene round does not exist")
            })?;
            let tl = rounds.iter().find(|x| x.round == c.round).ok_or_else(|| {
                EngineError::new(ErrorKind::InvalidInput, "scene round does not exist")
            })?;
            let cx = stat::Context {
                data,
                moves,
                round,
                team: &team.team,
                facts,
                r: c.round,
            };
            let scene = cx.scene(c.kind);
            let mut row = Schematic {
                schema_version: SCHEMA_VERSION,
                status: "dropped".into(),
                team: team.team.clone(),
                round: c.round,
                principle: c.principle.clone(),
                kind: None,
                mode: None,
                coverage: Value::Null,
                subject: Value::Null,
                replay_fact: None,
                anchor_ms: None,
                elements: Value::Null,
                near: Value::Null,
                script: Value::Null,
                script_reason: None,
                checks: Value::Null,
                inputs: Value::Null,
                rules_version: input.rules_version.clone(),
            };
            match scene.outcome() {
                stat::Outcome::NotApplicable => {
                    *summary.not_applicable.entry(c.kind.name()).or_default() += 1;
                    evidence.push(timeline::scene_evidence(
                        &cx,
                        tl,
                        &c.principle,
                        &scene,
                        SceneOutcome::NotApplicable,
                        None,
                    ));
                    continue;
                }
                stat::Outcome::Dropped => {
                    summary.dropped += 1;
                    row.checks = scene.checks.stored().into();
                    evidence.push(timeline::scene_evidence(
                        &cx,
                        tl,
                        &c.principle,
                        &scene,
                        SceneOutcome::Dropped,
                        None,
                    ));
                }
                stat::Outcome::Drawn => {
                    summary.drawn += 1;
                    let built = script::build(&cx, &scene);
                    evidence.push(timeline::scene_evidence(
                        &cx,
                        tl,
                        &c.principle,
                        &scene,
                        SceneOutcome::Drawn,
                        Some(&built),
                    ));
                    let mut checks = scene.checks.stored();
                    checks.extend(built.checks.stored());
                    row.status = "drawn".into();
                    row.kind = Some(c.kind.name().into());
                    row.mode = Some(scene.mode().into());
                    row.coverage = scene.coverage_json();
                    row.replay_fact = Some(scene.replay_fact.into());
                    row.anchor_ms = Some(scene.anchor_ms);
                    row.elements = scene.elements_json();
                    row.near = scene.near.clone().into();
                    row.script = built.script;
                    row.script_reason = built.script_reason.map(Into::into);
                    row.inputs = cx.inputs(c.kind);
                    row.checks = checks.into();
                    row.subject = scene.subject;
                }
            }
            rows.push(row);
        }
    }
    Ok((rows, summary, evidence))
}

impl Analysis {
    /// Compute the schematics and write them to `team_schematics`. Runs during import, before `discard_export` and
    /// `compact`. All rows are written in one transaction: an error or a cancelled import leaves the table as it was.
    pub fn build_schematics(
        &mut self,
        input: &SceneInput,
        cancel: &CancelToken,
    ) -> Result<SceneSummary> {
        self.build_schematics_with_timeline(input, cancel)
            .map(|(summary, _)| summary)
    }

    /// `build_schematics`, and the round timeline the round replay rows are built from (TA-2b). None for a map the
    /// shipped reference does not support.
    pub fn build_schematics_with_timeline(
        &mut self,
        input: &SceneInput,
        cancel: &CancelToken,
    ) -> Result<(SceneSummary, Option<Timeline>)> {
        let guard = InterruptGuard::new(&self.con, cancel);
        let result =
            compute_with_timeline(&self.con, input, cancel).and_then(|(rows, summary, timeline)| {
                write(&self.con, &rows)?;
                Ok((summary, timeline))
            });
        drop(guard);
        cancel.check()?;
        result
    }

    /// The stored schematics, version first.
    pub fn schematics(&self) -> Result<Schematics> {
        read(&self.con)
    }
}

fn write(con: &Connection, rows: &[Schematic]) -> Result<()> {
    con.execute_batch("BEGIN TRANSACTION")?;
    let result = (|| -> Result<()> {
        con.execute_batch("DELETE FROM team_schematics")?;
        let mut insert = con.prepare(
            "INSERT INTO team_schematics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )?;
        for r in rows {
            let text = |v: &Value| (!v.is_null()).then(|| v.to_string());
            insert.execute(params![
                r.schema_version,
                r.status,
                r.team,
                r.round,
                r.principle,
                r.kind,
                r.mode,
                text(&r.coverage),
                text(&r.subject),
                r.replay_fact,
                r.anchor_ms,
                text(&r.elements),
                text(&r.near),
                text(&r.script),
                r.script_reason,
                text(&r.checks),
                text(&r.inputs),
                r.rules_version
            ])?;
        }
        Ok(())
    })();
    match result.and_then(|_| Ok(con.execute_batch("COMMIT")?)) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = con.execute_batch("ROLLBACK");
            Err(e)
        }
    }
}

/// Version first (docs/ROUND_REPLAY.md A.6): nothing but `schema_version` is read until it is known.
fn read(con: &Connection) -> Result<Schematics> {
    let count = |sql: &str| -> Result<i64> { Ok(con.query_row(sql, [], |r| r.get(0))?) };
    if count(
        "SELECT count(*) FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = 'team_schematics'
         AND column_name = 'schema_version' AND data_type = 'INTEGER'",
    )? == 0
        || count(&format!(
            "SELECT count(*) FROM team_schematics WHERE schema_version IS DISTINCT FROM {SCHEMA_VERSION}"
        ))? > 0
    {
        return Ok(Schematics::OldData);
    }
    let mut statement = con.prepare(
        "SELECT schema_version::BIGINT, status, team, round::BIGINT, principle, kind, mode, coverage, subject, replay_fact,
                anchor_ms, elements, near, script, script_reason, checks, inputs, rules_version
         FROM team_schematics ORDER BY team, rowid",
    )?;
    let mut cursor = statement.query([])?;
    let mut rows = Vec::new();
    while let Some(r) = cursor.next()? {
        let json = |i: usize| -> Result<Value> {
            Ok(match r.get::<_, Option<String>>(i)? {
                Some(text) => serde_json::from_str(&text)?,
                None => Value::Null,
            })
        };
        rows.push(Schematic {
            schema_version: r.get(0)?,
            status: r.get(1)?,
            team: r.get(2)?,
            round: r.get(3)?,
            principle: r.get(4)?,
            kind: r.get(5)?,
            mode: r.get(6)?,
            coverage: json(7)?,
            subject: json(8)?,
            replay_fact: r.get(9)?,
            anchor_ms: r.get(10)?,
            elements: json(11)?,
            near: json(12)?,
            script: json(13)?,
            script_reason: r.get(14)?,
            checks: json(15)?,
            inputs: json(16)?,
            rules_version: r.get(17)?,
        });
    }
    Ok(Schematics::Rows(rows))
}

#[cfg(test)]
mod tests;
