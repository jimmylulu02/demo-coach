//! The round timeline of the per-round dual replay (TA-2b; docs/ROUND_REPLAY.md A.1-A.7, F.1-F.2). At import, before
//! the exports and the intermediate tables go, the engine derives for every round what both teams' views share: Life
//! (A.2), the event registry K1-K12 and U with its SV / PP (K3, K9, U) / AV rows (A.1), the evidence the pane choice
//! reads from each TA-2a scene build, and the rotate holds (B.4). It knows no team perspective and no language. The
//! app (`coach/round_replay`) adds the per-view PP rows against the coach DTO, the pane choice, the moments and the
//! row, and hands the rows back to `Analysis::write_round_replay`. The reference is
//! research/ai2/round_replay_proto.py.
mod life;
mod registry;
mod tamper;

pub use crate::schematics::script::{EditFacts, Evidence, Mark, Observed, SimFacts, Vars};
pub use crate::schematics::stat::{clock, decimals, round_time, tenths};
pub use life::{Life, NOT_REVIVE_GAP_MS, SELF_REVIVE_ULT_MS};
pub use registry::{other_team, result_key, Registry, COUNTED};
#[doc(hidden)]
pub use tamper::Tamper;

use crate::schematics::{
    data::{Data, Moves, Round},
    script, stat, Kind, RoundFacts,
};
use crate::{db::InterruptGuard, Analysis, CancelToken, Result};
use duckdb::{params, Connection};
use serde::Serialize;
use serde_json::Value;

/// The projection version of `team_round_replay` rows (C1: read before anything else).
pub const PROJ_V: i64 = 3;
/// The rule set PROJ_V 3 stands for.
pub const RULES_V: &str = "round-replay/8";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Class {
    SV,
    PP,
    INV,
    AV,
}

impl Class {
    pub fn name(self) -> &'static str {
        match self {
            Self::SV => "SV",
            Self::PP => "PP",
            Self::INV => "INV",
            Self::AV => "AV",
        }
    }
}

/// One check row: (code, class, result). The reference's explanatory text is not kept.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct CheckRow {
    pub code: &'static str,
    pub class: Class,
    pub ok: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum EventKind {
    Kill,
    Claim,
    Exec,
    Entry,
    Plant,
    Defuse,
    Explode,
    End,
    Clutch,
    Arrival,
    LeftEarly,
    Setup15,
    Util,
}

impl EventKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Kill => "kill",
            Self::Claim => "claim",
            Self::Exec => "exec",
            Self::Entry => "entry",
            Self::Plant => "plant",
            Self::Defuse => "defuse",
            Self::Explode => "explode",
            Self::End => "end",
            Self::Clutch => "clutch",
            Self::Arrival => "arrival",
            Self::LeftEarly => "left_early",
            Self::Setup15 => "setup15",
            Self::Util => "util",
        }
    }
}

/// The fact fields of an event; which ones are set depends on its kind (A.1, C.0).
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Facts {
    pub kid: Option<i64>,
    pub drawable: Option<bool>,
    pub untraded: Option<bool>,
    pub avenged: Option<i64>,
    pub site: Option<String>,
    pub kinds: Option<Vec<String>>,
    pub team: Option<String>,
    pub dry: Option<bool>,
    pub died_s: Option<f64>,
    pub traded: Option<bool>,
    pub kill_off: Option<i64>,
    pub support_last_s: Option<f64>,
    /// Alive players per team at the plant.
    pub alive: Option<Vec<(String, i64)>>,
    pub res: Option<String>,
    pub winner: Option<String>,
    pub term: Option<String>,
    pub term_t: Option<i64>,
    pub n_opp: Option<i64>,
    pub n: Option<i64>,
    pub util_before: Option<bool>,
    pub first_alone: Option<bool>,
    pub died: Option<i64>,
    pub second: Option<i64>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub seen: Option<i64>,
    pub util: Option<bool>,
    pub arr: Option<i64>,
    pub lanes: Option<Vec<String>>,
    pub kind: Option<String>,
    pub lane: Option<String>,
}

/// One registry event: its id (`kill:<kill_id>`, `exec:<r>`, ...), kind, time, actors (engine labels) and check rows.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Event {
    pub id: String,
    pub kind: EventKind,
    pub t: i64,
    pub actors: Vec<String>,
    pub f: Facts,
    pub rows: Vec<CheckRow>,
}

impl Event {
    /// No non-AV row failed.
    pub fn ok(&self) -> bool {
        self.rows.iter().all(|r| r.class == Class::AV || r.ok)
    }
}

/// A kill_events row as the per-view PP rows and moments read it.
#[derive(Clone, Debug, Serialize)]
pub struct KillInfo {
    pub id: i64,
    pub t: i64,
    pub killer: Option<String>,
    pub victim: Option<String>,
    pub killer_team: Option<String>,
    pub victim_team: Option<String>,
    pub opening: bool,
    /// The coach DTO's form of the kill time ('+N.N' from the plant on, else the round clock).
    pub dto_t: String,
    /// K5 (mate_verified): the nearest alive teammate's distance to the death from the replay frames, metres; None
    /// when the kill has no single replay row with a victim position or nobody was sampled.
    pub mate_frames_m: Option<f64>,
}

/// A replay utility row (the U events and the S17 retake effects).
#[derive(Clone, Debug, Serialize)]
pub struct UtilInfo {
    pub seq: i64,
    pub t: i64,
    pub team: Option<String>,
    pub kind: String,
    pub lane: Option<String>,
    /// C2: exactly one tactical record of the same actor, time, kind and lane within 5 cm.
    pub witnessed: bool,
}

/// `team_retake_facts` of one team.
#[derive(Clone, Debug, Serialize)]
pub struct RetakeInfo {
    pub team: String,
    pub site: Option<String>,
    pub util_before: Option<bool>,
    pub first_alone: Option<bool>,
    pub anchors: usize,
    pub alive: Option<i64>,
}

/// Where the departing defender was at the guarded execute (S17 rotate).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub enum ExecLane {
    /// Their own frame at the execute, and its lane.
    Frame(Option<String>),
    /// Alive but not sampled at the execute.
    AliveUnknown,
    /// Dead before the execute, no death position.
    DeathUnknown,
    /// Dead before the execute, in this lane.
    Death(Option<String>),
}

#[derive(Clone, Debug)]
pub struct RotateBuilt {
    pub evidence: Evidence,
    /// The stored rotate script (`src: rotate`): no coordinates.
    pub script: Value,
    pub alive_at_hold: bool,
    pub at_exec: ExecLane,
}

#[derive(Clone, Debug)]
pub enum RotateStage {
    ExecElsewhere,
    NoFrame,
    Eligibility,
    Track,
    Built(Box<RotateBuilt>),
}

impl RotateStage {
    pub fn note(&self) -> Option<&'static str> {
        match self {
            Self::ExecElsewhere => Some("exec_elsewhere"),
            Self::NoFrame => Some("no_frame"),
            Self::Eligibility => Some("eligibility"),
            Self::Track => Some("track"),
            Self::Built(_) => None,
        }
    }
}

/// One flagged departure (attackers_seen <= 1, no counted effect) of the defending team, in (left_ms, defender)
/// order, with the registry's guarded execute (H3).
#[derive(Clone, Debug)]
pub struct RotateAttempt {
    /// The departure's registry event.
    pub event: String,
    pub stage: RotateStage,
}

/// What both teams' views share about one round.
#[derive(Clone, Debug)]
pub struct RoundTimeline {
    pub round: i64,
    pub buy_end: i64,
    pub end: i64,
    /// The engine plant (round_tactics), which may lie after the round end.
    pub plant: Option<i64>,
    pub attacker: Option<String>,
    pub winner: Option<String>,
    pub registry: Registry,
    pub kills: Vec<KillInfo>,
    pub util: Vec<UtilInfo>,
    pub retake: Vec<RetakeInfo>,
    /// The registry entrant has a frame at the entry (a timing cue may draw its star).
    pub entry_drawable: bool,
    /// The defending team's rotate holds, when the registry has an execute.
    pub rotate: Vec<RotateAttempt>,
    /// Life at every hold the views may ask about.
    pub life: Life,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum SceneOutcome {
    Drawn,
    Dropped,
    NotApplicable,
}

/// S17 trade: the held trader's and the actual trader's distance to the death, metres.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct TradeS17 {
    /// None: the hold frame or the death position is missing.
    pub held_m: Option<f64>,
    /// None: the trader was not sampled at the death.
    pub actual_m: Option<f64>,
}

/// One TA-2a candidate (team, round, principle) as the pane choice reads it.
#[derive(Clone, Debug)]
pub struct SceneEvidence {
    pub team: String,
    pub round: i64,
    pub principle: String,
    pub kind: Kind,
    pub outcome: SceneOutcome,
    pub subject_kill: Option<i64>,
    /// The first ghost element's index.
    pub ghost: Option<usize>,
    pub ring: bool,
    /// The trade scene's nearest teammate (the `near` label).
    pub trader: Option<String>,
    /// A drawn scene's build.
    pub built: Option<Evidence>,
    /// M4: each simulation edit's actor is alive (Life) at the hold.
    pub alive_at_hold: Vec<bool>,
    pub trade: Option<TradeS17>,
    /// Ruling 7: replay kill rows that match the kill marker's (t, killer, victim); None without a kill marker.
    pub kill_marker_rows: Option<usize>,
}

/// The engine's part of the round replay for one import.
#[derive(Clone, Debug, Default)]
pub struct Timeline {
    pub rounds: Vec<RoundTimeline>,
    pub scenes: Vec<SceneEvidence>,
}

impl Timeline {
    pub fn round(&self, r: i64) -> Option<&RoundTimeline> {
        self.rounds.iter().find(|x| x.round == r)
    }
    pub fn scene(&self, team: &str, kind: Kind, r: i64) -> Option<&SceneEvidence> {
        self.scenes
            .iter()
            .find(|s| s.team == team && s.kind == kind && s.round == r)
    }
}

fn dto_time(rd: &Round, ms: i64) -> String {
    round_time(ms, rd.buy_end, rd.tactic_plant)
}

/// Life, the registry and the per-round facts of every round (no movement witness is needed here).
pub(crate) fn rounds(data: &Data) -> Vec<RoundTimeline> {
    let mut out = Vec::new();
    for (r, rd) in data.rounds() {
        let life = Life::new(&data.players, rd);
        let registry = registry::build(&registry::Inputs {
            data,
            rd,
            life: &life,
            r,
        });
        let team_of = |ps: Option<i64>| ps.and_then(|ps| data.player(ps)).map(|p| p.team.clone());
        let label = |ps: Option<i64>| ps.and_then(|ps| data.player(ps)).map(|p| p.label.clone());
        let kills = rd
            .kill_events
            .iter()
            .map(|k| {
                let rk = rd.kills_like(k.t, k.killer, k.victim);
                let mate_frames_m = match (rk.as_slice(), k.victim) {
                    ([one], Some(victim)) => one.victim_uv.and_then(|vuv| {
                        let vt = team_of(Some(victim));
                        data.players
                            .iter()
                            .filter(|p| Some(&p.team) == vt.as_ref() && p.ps != victim)
                            .filter(|p| life.alive_ps(p.ps, k.t))
                            .filter_map(|p| registry::frame_at(rd, p.ps, k.t, 200))
                            .map(|(_, uv)| data.meters(uv, vuv))
                            .min_by(f64::total_cmp)
                    }),
                    _ => None,
                };
                KillInfo {
                    id: k.id,
                    t: k.t,
                    killer: label(k.killer),
                    victim: label(k.victim),
                    killer_team: team_of(k.killer),
                    victim_team: team_of(k.victim),
                    opening: k.opening,
                    dto_t: dto_time(rd, k.t),
                    mate_frames_m,
                }
            })
            .collect();
        let util = rd
            .utility
            .iter()
            .map(|u| UtilInfo {
                seq: u.seq,
                t: u.t,
                team: team_of(Some(u.ps)),
                kind: u.kind.clone(),
                lane: u.lane.clone(),
                witnessed: data.util_witnessed(rd, u),
            })
            .collect();
        let retake = rd
            .retake
            .iter()
            .map(|f| RetakeInfo {
                team: f.team.clone(),
                site: f.site.clone(),
                util_before: f.util_before,
                first_alone: f.first_alone,
                anchors: f.anchor_players.len(),
                alive: f.alive,
            })
            .collect();
        let entry_drawable = registry
            .get(&format!("entry:{r}"))
            .and_then(|e| data.by_label(e.actors.first()?))
            .is_some_and(|p| {
                let te = registry.get(&format!("entry:{r}")).map_or(0, |e| e.t);
                registry::frame_at(rd, p.ps, te, 200).is_some()
            });
        out.push(RoundTimeline {
            round: r,
            buy_end: rd.buy_end,
            end: rd.end,
            plant: rd.tactic_plant,
            attacker: rd.attacker.clone(),
            winner: rd.winner.clone(),
            registry,
            kills,
            util,
            retake,
            entry_drawable,
            rotate: Vec::new(),
            life,
        });
    }
    out
}

/// The rotate holds of one round (B.4), in (left_ms, defender) order. Runs inside the movement-witness pass loop.
pub(crate) fn rotate_attempts(data: &Data, moves: &Moves, tl: &RoundTimeline) -> Vec<RotateAttempt> {
    let r = tl.round;
    let (Some(rd), Some(ex)) = (data.round(r), tl.registry.get(&format!("exec:{r}"))) else {
        return Vec::new();
    };
    let Some(att) = ex.f.team.as_deref() else {
        return Vec::new();
    };
    let dfn = other_team(att);
    let facts = RoundFacts {
        round: r,
        side: String::new(),
        won: None,
        result: None,
        kills: Vec::new(),
        exec: None,
        plant: None,
        retake: None,
    };
    let scene = stat::Scene::blank();
    let cx = stat::Context {
        data,
        moves,
        round: rd,
        team: dfn,
        facts: &facts,
        r,
    };
    let mut cands: Vec<_> = tl
        .registry
        .events
        .iter()
        .filter(|e| e.kind == EventKind::LeftEarly && e.f.seen.is_some_and(|s| s <= 1) && e.f.util != Some(true))
        .collect();
    cands.sort_by(|a, b| (a.t, &a.actors[0]).cmp(&(b.t, &b.actors[0])));
    let life = &tl.life;
    let mut out = Vec::new();
    for e in cands {
        let stage = (|| {
            let ps = data.by_label(&e.actors[0])?.ps;
            let (from, left, arr, t_ex) = (e.f.from.as_deref(), e.t, e.f.arr.unwrap_or_default(), ex.t);
            if ex.f.site.as_deref() != from {
                return Some(RotateStage::ExecElsewhere);
            }
            let Some((hold, uv)) = registry::frame_at(rd, ps, left, 200) else {
                return Some(RotateStage::NoFrame);
            };
            let (lane, zone) = data.zone(uv);
            if !(lane == from
                && zone == Some("defense")
                && life.alive_ps(ps, hold)
                && rd.buy_end <= hold
                && hold <= left
                && left < arr
                && arr < t_ex
                && t_ex < rd.end)
            {
                return Some(RotateStage::Eligibility);
            }
            let alive = |p: i64, t: i64| life.alive_ps(p, t);
            let Some((evidence, script)) = script::rotate(
                &cx,
                &scene,
                ps,
                hold,
                left,
                from,
                t_ex,
                ex.f.site.as_deref(),
                &alive,
            ) else {
                return Some(RotateStage::Track);
            };
            let at_exec = if let Some((_, uv)) = registry::frame_at(rd, ps, t_ex, 200) {
                ExecLane::Frame(data.zone(uv).0.map(str::to_owned))
            } else if life.alive_ps(ps, t_ex) {
                ExecLane::AliveUnknown
            } else {
                match rd
                    .replay_kills
                    .iter()
                    .filter(|k| k.victim == Some(ps) && k.t <= t_ex)
                    .filter_map(|k| k.victim_uv)
                    .next_back()
                {
                    Some(uv) => ExecLane::Death(data.zone(uv).0.map(str::to_owned)),
                    None => ExecLane::DeathUnknown,
                }
            };
            Some(RotateStage::Built(Box::new(RotateBuilt {
                evidence,
                script,
                alive_at_hold: life.alive_ps(ps, hold),
                at_exec,
            })))
        })();
        out.push(RotateAttempt {
            event: e.id.clone(),
            stage: stage.unwrap_or(RotateStage::NoFrame),
        });
    }
    out
}

/// The evidence of one TA-2a candidate; `built` is its scene build when drawn.
pub(crate) fn scene_evidence(
    cx: &stat::Context<'_>,
    tl: &RoundTimeline,
    principle: &str,
    scene: &stat::Scene,
    outcome: SceneOutcome,
    built: Option<&script::Built>,
) -> SceneEvidence {
    let (data, rd) = (cx.data, cx.round);
    let evidence = built.map(|b| b.evidence.clone());
    let sim = evidence.as_ref().and_then(|e| e.sim.as_ref());
    let alive_at_hold = sim.map_or_else(Vec::new, |s| {
        s.edits.iter().map(|e| tl.life.alive_ps(e.ps, e.hold)).collect()
    });
    let trade = (scene.kind == Kind::Trade)
        .then_some(sim)
        .flatten()
        .and_then(|s| {
            let e = s.edits.first()?;
            let k = rd.kill_event(*s.kills.first()?)?;
            let victim = rd
                .replay_kills
                .iter()
                .find(|x| x.t == k.t && x.victim == k.victim)
                .and_then(|x| x.victim_uv);
            let hold = rd.frames(e.ps).iter().find(|f| f.t == e.hold).and_then(|f| f.uv);
            let held_m = victim.zip(hold).map(|(v, h)| data.meters(h, v));
            let actual_m = victim.and_then(|v| {
                registry::frame_at(rd, e.ps, k.t, 200).map(|(_, uv)| data.meters(uv, v))
            });
            Some(TradeS17 { held_m, actual_m })
        });
    let kill_marker_rows = evidence.as_ref().and_then(|ev| {
        let kr = ev.marks.iter().find(|m| m.at == "kill")?;
        let kill = ev.sim.as_ref().and_then(|s| s.enemy_kill);
        let mm = kill.and_then(|id| {
            ev.actual
                .iter()
                .find(|m| m.kill == Some(Some(id)) && m.actors.len() >= 2)
        });
        let killer_label = data.player(kr.ps).map(|p| p.label.as_str());
        Some(match mm {
            Some(mm) if Some(mm.actors[1].as_str()) == killer_label => {
                let killer = data.by_label(&mm.actors[1]).map(|p| p.ps);
                let victim = data.by_label(&mm.actors[0]).map(|p| p.ps);
                rd.replay_kills
                    .iter()
                    .filter(|x| x.t == kr.t && x.killer == killer && x.victim == victim)
                    .count()
            }
            _ => 0,
        })
    });
    let drawn = built.is_some();
    SceneEvidence {
        team: cx.team.to_owned(),
        round: cx.r,
        principle: principle.to_owned(),
        kind: scene.kind,
        outcome,
        subject_kill: drawn.then(|| scene.subject["kill_id"].as_i64()).flatten(),
        ghost: scene.index("ghost"),
        ring: scene.covers("ring"),
        trader: (scene.kind == Kind::Trade).then(|| cx.label(scene.extra.near).to_owned()),
        built: evidence,
        alive_at_hold,
        trade,
        kill_marker_rows,
    }
}

/// One `team_round_replay` row as the app built it.
#[derive(Clone, Debug, PartialEq)]
pub struct ReplayRow {
    pub team: String,
    pub round: i64,
    pub row: Value,
}

/// A stored row, version first: `json` is read only for a row of the current version.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredRow {
    pub team: String,
    pub round: i64,
    pub v: Option<i64>,
    pub json: Option<String>,
}

/// What a reader sees in a stored `team_round_replay`.
#[derive(Clone, Debug, PartialEq)]
pub enum StoredRows {
    Rows(Vec<StoredRow>),
    /// No table, or a layout this build does not know.
    Missing,
}

/// Sorted-key compact JSON (Python `json.dumps(sort_keys=True, separators=(',', ':'), ensure_ascii=False)`).
pub fn canonical(value: &Value) -> String {
    fn sort(v: &Value) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<_> = m.keys().collect();
                keys.sort();
                Value::Object(keys.into_iter().map(|k| (k.clone(), sort(&m[k]))).collect())
            }
            Value::Array(a) => Value::Array(a.iter().map(sort).collect()),
            other => other.clone(),
        }
    }
    sort(value).to_string()
}

fn write(con: &Connection, rows: &[ReplayRow]) -> Result<()> {
    con.execute_batch("BEGIN TRANSACTION")?;
    let result = (|| -> Result<()> {
        con.execute_batch("DELETE FROM team_round_replay")?;
        let mut insert = con.prepare("INSERT INTO team_round_replay VALUES (?, ?, ?, ?, ?)")?;
        for r in rows {
            insert.execute(params![PROJ_V, r.team, r.round, canonical(&r.row), RULES_V])?;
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

/// Version first (C1): `v` is read for every row; the JSON only where it is the current version.
fn read(con: &Connection, team: &str) -> Result<StoredRows> {
    let count = |sql: &str| -> Result<i64> { Ok(con.query_row(sql, [], |r| r.get(0))?) };
    if count(
        "SELECT count(*) FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = 'team_round_replay'
         AND ((column_name = 'v' AND data_type = 'INTEGER') OR (column_name = 'team' AND data_type = 'VARCHAR')
              OR (column_name = 'round' AND data_type = 'INTEGER'))",
    )? != 3
    {
        return Ok(StoredRows::Missing);
    }
    let mut statement = con.prepare(
        "SELECT team, round::BIGINT, v::BIGINT FROM team_round_replay WHERE team = ? ORDER BY round, rowid",
    )?;
    let keys: Vec<(String, i64, Option<i64>)> = statement
        .query_map([team], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<duckdb::Result<_>>()?;
    let mut out = Vec::new();
    for (team, round, v) in keys {
        let json = if v == Some(PROJ_V) {
            con.query_row(
                "SELECT row_json FROM team_round_replay WHERE team = ? AND round = ? AND v = ? LIMIT 1",
                params![team, round, PROJ_V],
                |r| r.get::<_, Option<String>>(0),
            )?
        } else {
            None
        };
        out.push(StoredRow { team, round, v, json });
    }
    Ok(StoredRows::Rows(out))
}

/// A retained player as the reader sees it: player state, team and engine label ("Red Sage").
#[derive(Clone, Debug, PartialEq)]
pub struct ReaderPlayer {
    pub ps: i64,
    pub team: String,
    pub label: String,
}

/// One retained replay frame (`replay_frames`): map position (None when not sampled) and alive flag.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TrackRow {
    pub t: i64,
    pub u: Option<f64>,
    pub v: Option<f64>,
    pub alive: bool,
}

/// One retained replay kill (`replay_kills`) with the killer's map position.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct KillRow {
    pub t: i64,
    pub killer: Option<i64>,
    pub victim: Option<i64>,
    pub ku: Option<f64>,
    pub kv: Option<f64>,
}

/// The replay tracks of one round the reader derives enemy markers from: frames from `from` on, by player state,
/// in time order; every replay kill of the round.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReaderTracks {
    pub frames: std::collections::BTreeMap<i64, Vec<TrackRow>>,
    pub kills: Vec<KillRow>,
}

/// One round's replay tracks as the reader gets them, or why there are none (the page then shows the static
/// fallback with that reason).
#[derive(Clone, Debug, PartialEq)]
pub enum RoundTracks {
    Tracks(ReaderTracks),
    /// `no_table`: a replay table is missing; `no_replay`: the round has no replay; `no_frames`: the round has no
    /// frame from `from` on.
    Missing(&'static str),
}

const TRACK_TABLES: [&str; 3] = ["replay_rounds", "replay_frames", "replay_kills"];

impl Analysis {
    /// The retained players, by player state.
    pub fn round_replay_players(&self) -> Result<Vec<ReaderPlayer>> {
        let mut st = self
            .con
            .prepare("SELECT player_state, team, agent_en FROM players ORDER BY player_state")?;
        let rows = st
            .query_map([], |r| {
                let (team, agent): (String, String) = (r.get(1)?, r.get(2)?);
                Ok(ReaderPlayer {
                    ps: r.get(0)?,
                    label: format!("{team} {agent}"),
                    team,
                })
            })?
            .collect::<duckdb::Result<_>>()?;
        Ok(rows)
    }

    /// Map units per metre (the reference's `m_to_u(1)`): 100 x |x_multiplier| of the one `replay_transform` row.
    pub fn round_replay_units_per_metre(&self) -> Result<Option<f64>> {
        let mut st = self.con.prepare("SELECT x_multiplier::DOUBLE FROM replay_transform")?;
        let xs: Vec<Option<f64>> = st.query_map([], |r| r.get(0))?.collect::<duckdb::Result<_>>()?;
        Ok(match xs.as_slice() {
            [Some(x)] => Some(100.0 * x.abs()),
            _ => None,
        })
    }

    /// The replay tracks of one round (one-based), frames at or after `from`, or why there are none: a missing replay
    /// table, a round without a replay, or no frame from `from` on (TA-2b fix F3). Never an error for missing data.
    pub fn round_replay_tracks(&self, round: i64, from: i64) -> Result<RoundTracks> {
        let list = TRACK_TABLES.iter().map(|t| format!("'{t}'")).collect::<Vec<_>>().join(", ");
        let tables: i64 = self.con.query_row(
            &format!(
                "SELECT count(DISTINCT table_name) FROM information_schema.tables
                 WHERE table_schema = 'main' AND table_name IN ({list})"
            ),
            [],
            |r| r.get(0),
        )?;
        if tables != TRACK_TABLES.len() as i64 {
            return Ok(RoundTracks::Missing("no_table"));
        }
        let n: i64 = self.con.query_row(
            "SELECT count(*) FROM replay_rounds WHERE round_number = ?",
            [round - 1],
            |r| r.get(0),
        )?;
        if n != 1 {
            return Ok(RoundTracks::Missing("no_replay"));
        }
        let mut out = ReaderTracks::default();
        let mut st = self.con.prepare(
            "SELECT player_state, t, u::DOUBLE, v::DOUBLE, coalesce(alive, false) FROM replay_frames
             WHERE round_number = ? AND t >= ? ORDER BY player_state, t",
        )?;
        let rows = st.query_map(params![round - 1, from], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                TrackRow {
                    t: r.get(1)?,
                    u: r.get(2)?,
                    v: r.get(3)?,
                    alive: r.get(4)?,
                },
            ))
        })?;
        for row in rows {
            let (ps, f) = row?;
            out.frames.entry(ps).or_default().push(f);
        }
        let mut st = self.con.prepare(
            "SELECT t, killer, victim, killer_u::DOUBLE, killer_v::DOUBLE FROM replay_kills WHERE round_number = ?
             ORDER BY t, killer NULLS LAST, victim NULLS LAST",
        )?;
        out.kills = st
            .query_map([round - 1], |r| {
                Ok(KillRow {
                    t: r.get(0)?,
                    killer: r.get(1)?,
                    victim: r.get(2)?,
                    ku: r.get(3)?,
                    kv: r.get(4)?,
                })
            })?
            .collect::<duckdb::Result<_>>()?;
        if out.frames.is_empty() {
            return Ok(RoundTracks::Missing("no_frames"));
        }
        Ok(RoundTracks::Tracks(out))
    }

    /// Write every `team_round_replay` row of the import in one transaction (before `discard_export` and
    /// `compact`). A failure or a cancel leaves the table as it was; the import then fails.
    pub fn write_round_replay(&mut self, rows: &[ReplayRow], cancel: &CancelToken) -> Result<()> {
        cancel.check()?;
        let guard = InterruptGuard::new(&self.con, cancel);
        let result = write(&self.con, rows);
        drop(guard);
        cancel.check()?;
        result
    }

    /// The stored rows of one team, version first.
    pub fn round_replay_rows(&self, team: &str) -> Result<StoredRows> {
        read(&self.con, team)
    }

    /// The JSON this import stores in (`team_schematics`, `team_round_replay`), in bytes (checkpoint A budget).
    pub fn stored_json_bytes(&self) -> Result<(i64, i64)> {
        stored_json_bytes(&self.con)
    }
}

/// Checkpoint A (user, 2026-12-02): `team_schematics` + `team_round_replay` per match at most 256 KiB.
pub const BUDGET_BYTES: i64 = 256 * 1024;

/// The stored content of one import (docs/ROUND_REPLAY.md F.3, the TA-2b measure). `team_schematics`: every text
/// column, its keys and 20 B per row for the integers; `team_round_replay`: every row's JSON, its team and 12 B per
/// row for the integers.
pub(crate) fn stored_json_bytes(con: &Connection) -> Result<(i64, i64)> {
    let one = |sql: &str| -> Result<i64> { Ok(con.query_row(sql, [], |r| r.get::<_, Option<i64>>(0))?.unwrap_or(0)) };
    Ok((
        one("SELECT (sum(strlen(coalesce(script,'')) + strlen(coalesce(elements,'')) + strlen(coalesce(checks,''))
             + strlen(coalesce(inputs,'')) + strlen(coalesce(coverage,'')) + strlen(coalesce(subject,''))
             + strlen(coalesce(near,'')) + strlen(status) + strlen(team) + strlen(principle) + strlen(coalesce(kind,''))
             + strlen(coalesce(mode,'')) + strlen(coalesce(replay_fact,'')) + strlen(coalesce(script_reason,''))
             + strlen(rules_version)) + 20 * count(*))::BIGINT FROM team_schematics")?,
        one("SELECT (sum(strlen(row_json) + strlen(team)) + 12 * count(*))::BIGINT FROM team_round_replay")?,
    ))
}

#[cfg(test)]
mod tests;
