//! Import tables of every round, held in memory; the checks look every position up here again. TA-2a reads the rounds
//! with candidates; the TA-2b round timeline (`crate::timeline`) reads all of them, with the registry's own inputs.
use super::{reference_has_map, SceneInput};
use crate::{EngineError, ErrorKind, Result};
use duckdb::{params_from_iter, Connection};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet, HashMap},
};

pub type P = [f64; 2];

// Parameters of docs/TEAM_ASSESSMENT.md part 3; the same values as research/ai2/schematics.py.
pub const FRESH_MS: i64 = 200; // a position sample older than one replay step is not used
pub const FRAME_TOL_M: f64 = 2.7; // two players can drift 2 x 6.75 m/s x 0.2 s apart between frames
pub const WITNESS_MS: i64 = 200; // a movement witness lies within one replay step of the frame ...
const WITNESS_TOL_M: f64 = 0.5; // ... and this close to the drawn position
const UTIL_POS_TOL_M: f64 = 0.05; // a replay effect and its tactical record are the same event within 5 cm

pub struct Player {
    pub ps: i64,
    pub team: String,
    pub agent: String,
    pub label: String,
}

#[derive(Clone, Copy)]
pub struct Frame {
    pub t: i64,
    pub uv: Option<P>,
    pub alive: bool,
}

impl Frame {
    /// The position of an alive frame.
    pub fn seen(&self) -> Option<P> {
        self.uv.filter(|_| self.alive)
    }
}

pub struct ReplayKill {
    pub t: i64,
    pub killer: Option<i64>,
    pub victim: Option<i64>,
    pub killer_uv: Option<P>,
    pub victim_uv: Option<P>,
}

pub struct KillEvent {
    pub id: i64,
    pub t: i64,
    pub killer: Option<i64>,
    pub killer_team: Option<String>,
    pub victim: Option<i64>,
    pub victim_team: Option<String>,
    pub traded: bool,
    pub post_round: bool,
    pub opening: bool,
    pub trade_kill: bool,
    pub victim_teammates_alive: Option<i64>,
    pub killer_team_alive: Option<i64>,
    pub killer_xy: Option<P>,
    pub victim_xy: Option<P>,
    pub nearest_teammate_m: Option<f64>,
}

pub struct Utility {
    pub seq: i64,
    pub t: i64,
    pub ps: i64,
    pub kind: String,
    pub uv: Option<P>,
    pub lane: Option<String>,
}

pub struct TacticUtility {
    ps: i64,
    t: i64,
    kind: String,
    lane: Option<String>,
    xy: Option<P>,
}

impl TacticUtility {
    /// Whether this tactical record is the one `util_witnessed` matches for a stream row (before the position test).
    pub(crate) fn same_record(&self, ps: i64, t: i64, kind: &str, lane: Option<&str>) -> bool {
        self.ps == ps && self.t == t && self.kind == kind && self.lane.as_deref() == lane
    }
}

/// A lethal damage RPC (`damage_events` with `killed`): (time, damager, victim).
pub struct Lethal {
    pub t: i64,
    pub damager: Option<i64>,
    pub victim: Option<i64>,
}

/// `team_left_early`: a defender leaving a lane before the execute.
pub struct Departure {
    pub team: String,
    pub defender: String,
    pub from: Option<String>,
    pub to: Option<String>,
    pub left: i64,
    pub arrived: i64,
    pub seen: Option<i64>,
    pub util: bool,
}

pub struct TacticPos {
    pub ps: i64,
    pub t: i64,
    pub xy: Option<P>,
    pub lane: Option<String>,
    pub zone: Option<String>,
}

pub struct Plant {
    pub t: i64,
    pub site: Option<String>,
    pub xy: Option<P>,
}

pub struct ExecFacts {
    pub team: String,
    pub site: Option<String>,
    pub exec_ms: Option<i64>,
    pub kinds: Option<Vec<String>>,
    pub entry_first: Option<String>,
    pub entry_ms: Option<i64>,
    pub entry_dry: Option<bool>,
    pub entry_died_s: Option<f64>,
    pub entry_traded_3s: Option<bool>,
    pub entry_support_last_s: Option<f64>,
}

pub struct RetakeFacts {
    pub team: String,
    pub site: Option<String>,
    pub plant_ms: Option<i64>,
    pub alive: Option<i64>,
    pub anchor_players: Vec<String>,
    pub util_before: Option<bool>,
    pub first_alone: Option<bool>,
}

pub struct Arrival {
    pub team: String,
    pub order: i64,
    pub player: String,
    pub t: i64,
}

/// `team_entrants`: (team, entry_order, player, entry_ms).
pub struct Entrant {
    pub team: String,
    pub order: Option<i64>,
    pub player: Option<String>,
    pub t: Option<i64>,
}

#[derive(Default)]
pub struct Round {
    pub buy_end: i64,
    pub end: i64,
    pub plant_ms: Option<i64>,
    pub plant_uv: Option<P>,
    pub defuse: Option<i64>,
    pub explode: Option<i64>,
    /// `replay_rounds`: the attacking team and the PlantedAtSite enum.
    pub attacker: Option<String>,
    pub plant_site: Option<String>,
    /// `rounds`: the round window [start, next_start), the winner, the engine result and its RPC time.
    pub start: i64,
    pub next_start: Option<i64>,
    pub winner: Option<String>,
    pub result: Option<String>,
    pub result_ms: Option<i64>,
    /// Lethal damage RPCs, alive spans and spike events inside the round window.
    pub lethal: Vec<Lethal>,
    pub spans: Vec<(i64, i64, i64)>,
    pub spike: Vec<(String, i64)>,
    /// `player_ult_casts` (player, time) from 15 s before the round window to its end: Life's revive exception
    /// (LIFE-3i) reads them. No account IDs.
    pub ults: Vec<(i64, i64)>,
    /// `replay_utility_active`: (util_seq, on_t, off_t).
    pub active: Vec<(i64, i64, i64)>,
    pub entrants: Vec<Entrant>,
    pub departures: Vec<Departure>,
    /// `team_round_facts.def_empty15` per team.
    pub empty15: Vec<(String, Option<Vec<String>>)>,
    /// `round_tactics`: the origin of the +N.N times.
    pub tactic_plant: Option<i64>,
    pub frames: HashMap<i64, Vec<Frame>>,
    pub replay_kills: Vec<ReplayKill>,
    pub kill_events: Vec<KillEvent>,
    pub utility: Vec<Utility>,
    pub tactic_utility: Vec<TacticUtility>,
    pub tactic_pos: Vec<TacticPos>,
    pub plants: Vec<Plant>,
    pub exec: Vec<ExecFacts>,
    pub retake: Vec<RetakeFacts>,
    pub arrivals: Vec<Arrival>,
}

impl Round {
    pub fn frames(&self, ps: i64) -> &[Frame] {
        self.frames.get(&ps).map_or(&[], Vec::as_slice)
    }
    /// Frames with t0 <= t <= t1.
    pub fn frames_in(&self, ps: i64, t0: i64, t1: i64) -> &[Frame] {
        let all = self.frames(ps);
        let a = all.partition_point(|f| f.t < t0);
        let b = all.partition_point(|f| f.t <= t1);
        &all[a..b.max(a)]
    }
    /// Frames at exactly t; a drawn sample must be the only one.
    pub fn frame_at(&self, ps: i64, t: i64) -> Option<&Frame> {
        match self.frames_in(ps, t, t) {
            [one] => Some(one),
            _ => None,
        }
    }
    /// The latest frame at or before t, with a position.
    pub fn before(&self, ps: i64, t: i64) -> Option<(Frame, P)> {
        let all = self.frames(ps);
        let f = all[..all.partition_point(|f| f.t <= t)].last()?;
        Some((*f, f.uv?))
    }
    /// The first frame at or after t, with a position.
    pub fn after(&self, ps: i64, t: i64) -> Option<(Frame, P)> {
        let all = self.frames(ps);
        let f = all[all.partition_point(|f| f.t < t)..].first()?;
        Some((*f, f.uv?))
    }
    /// The position at t, only if the sample is alive and at most one replay step old.
    pub fn fresh(&self, ps: i64, t: i64) -> Option<(i64, P)> {
        let (f, p) = self.before(ps, t)?;
        (f.alive && t - f.t <= FRESH_MS).then_some((f.t, p))
    }
    /// replay_kills rows of one kill.
    pub fn kills_like(&self, t: i64, killer: Option<i64>, victim: Option<i64>) -> Vec<&ReplayKill> {
        self.replay_kills
            .iter()
            .filter(|k| k.t == t && k.killer == killer && k.victim == victim)
            .collect()
    }
    pub fn kill_event(&self, id: i64) -> Option<&KillEvent> {
        self.kill_events.iter().find(|k| k.id == id)
    }
}

struct Callout {
    xy: P,
    lane: Option<String>,
    zone: Option<String>,
}

pub struct Data {
    pub players: Vec<Player>,
    xm: f64,
    ym: f64,
    xa: f64,
    ya: f64,
    callouts: Vec<Callout>,
    /// Times of `spikePlanted` events.
    pub spike_planted: Vec<i64>,
    /// (agent, reference radius) of every non-ultimate smoke class.
    pub smokes: Vec<(String, Option<f64>)>,
    /// (player, radius) of every recorded smoke of the match.
    pub smoke_radii: Vec<(i64, f64)>,
    rounds: BTreeMap<i64, Round>,
}

/// Whether the map of this import is supported (fix round 2, F2b). Only the shipped reference decides that
/// (`reference_has_map`; the app adds the catalog test before it calls the engine): false means no scenes, reason
/// `unsupported_map`. For a supported map the import's own tables must agree: exactly one `tactic_meta` row with
/// `supported = true`, exactly one complete `replay_transform` row and exactly one `replay_meta` row with
/// `supported = true`, each naming the match's own map (re-check 2, F2b). A missing row, column or value, a `false`,
/// a row of another map, or a match without a map (missing or blank) is a broken import: an error, never a silent skip.
pub fn supported(con: &Connection) -> Result<bool> {
    let broken =
        |what: &str| EngineError::new(ErrorKind::InvalidInput, format!("scene input: {what}"));
    let maps: Vec<Option<String>> = list(con, "SELECT map_codename FROM match", &[], |r| r.get(0))
        .map_err(|_| broken("match"))?;
    let [Some(map)] = maps.as_slice() else {
        return Err(broken("match.map_codename"));
    };
    if map.trim().is_empty() {
        return Err(broken("match.map_codename"));
    }
    if !reference_has_map(map) {
        return Ok(false);
    }
    for (table, sql) in [
        (
            "tactic_meta",
            "SELECT count(*) = 1 AND bool_and(supported IS TRUE
                    AND map_codename IS NOT DISTINCT FROM (SELECT map_codename FROM match)) FROM tactic_meta",
        ),
        (
            "replay_transform",
            "SELECT count(*) = 1 AND bool_and(x_multiplier IS NOT NULL AND y_multiplier IS NOT NULL
                    AND x_scalar_add IS NOT NULL AND y_scalar_add IS NOT NULL
                    AND map_codename IS NOT DISTINCT FROM (SELECT map_codename FROM match)) FROM replay_transform",
        ),
        (
            "replay_meta",
            "SELECT count(*) = 1 AND bool_and(supported IS TRUE
                    AND map IS NOT DISTINCT FROM (SELECT map_codename FROM match)) FROM replay_meta",
        ),
    ] {
        let agrees: Vec<Option<bool>> = list(con, sql, &[], |r| r.get(0)).map_err(|_| broken(table))?;
        if agrees != [Some(true)] {
            return Err(broken(table));
        }
    }
    Ok(true)
}

impl Data {
    /// The tables of a supported map (`supported` said so).
    pub fn load(con: &Connection, input: &SceneInput) -> Result<Self> {
        let transform = con
            .prepare("SELECT x_multiplier, y_multiplier, x_scalar_add, y_scalar_add FROM replay_transform")?
            .query_map([], |r| Ok([r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?]))?
            .next()
            .transpose()?;
        let Some([xm, ym, xa, ya]) = transform else {
            return Err(EngineError::new(
                ErrorKind::InvalidInput,
                "scene input: replay_transform",
            ));
        };
        let mut data = Self {
            players: list(con, "SELECT player_state, team, agent_en FROM players ORDER BY player_state", &[], |r| {
                let (team, agent): (String, String) = (r.get(1)?, r.get(2)?);
                Ok(Player { ps: r.get(0)?, label: format!("{team} {agent}"), team, agent })
            })?,
            xm,
            ym,
            xa,
            ya,
            callouts: list(
                con,
                "SELECT m.x, m.y, z.lane, z.zone FROM map_callouts m LEFT JOIN callout_zones z USING (callout_id)
                 ORDER BY callout_id",
                &[],
                |r| Ok(Callout { xy: [r.get(0)?, r.get(1)?], lane: r.get(2)?, zone: r.get(3)? }),
            )?,
            spike_planted: list(con, "SELECT t FROM spike_events WHERE kind = 'spikePlanted'", &[], |r| r.get(0))?,
            smokes: list(
                con,
                "SELECT c.agent_en, s.radius_m FROM utility_classes c LEFT JOIN utility_shapes s USING (class_name)
                 WHERE c.kind = 'smoke' AND NOT c.ult ORDER BY c.class_name",
                &[],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?,
            smoke_radii: list(
                con,
                "SELECT player_state, radius_m FROM replay_utility WHERE kind = 'smoke' AND radius_m IS NOT NULL",
                &[],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?,
            rounds: BTreeMap::new(),
        };
        // TA-2b: every round (the round timeline reads them all); TA-2a still reads only its candidates' rounds.
        let mut wanted: BTreeSet<i64> = input
            .teams
            .iter()
            .flat_map(|t| t.candidates.iter().map(|c| c.round - 1))
            .collect();
        wanted.extend(list(con, "SELECT round_number FROM replay_rounds", &[], |r| r.get::<_, i64>(0))?);
        let wanted: Vec<i64> = wanted.into_iter().collect();
        if !wanted.is_empty() {
            data.load_rounds(con, &wanted)?;
        }
        Ok(data)
    }

    /// Lanes A, B, C of the map's callouts, sorted.
    pub fn lanes(&self) -> Vec<String> {
        let set: BTreeSet<&str> = self
            .callouts
            .iter()
            .filter_map(|c| c.lane.as_deref())
            .filter(|l| ["A", "B", "C"].contains(l))
            .collect();
        set.into_iter().map(str::to_owned).collect()
    }

    /// Every loaded round, one-based.
    pub fn rounds(&self) -> impl Iterator<Item = (i64, &Round)> {
        self.rounds.iter().map(|(n, r)| (n + 1, r))
    }

    fn load_rounds(&mut self, con: &Connection, wanted: &[i64]) -> Result<()> {
        let marks = vec!["?"; wanted.len()].join(",");
        let within = format!("round_number IN ({marks})");
        let round = |r: &duckdb::Row<'_>| r.get::<_, i64>(0);
        let rows = list(
            con,
            &format!(
                "SELECT round_number, buy_end_ms, end_ms, plant_ms, plant_u, plant_v, defuse_ms, explode_ms,
                        attacker_team, plant_site
                 FROM replay_rounds WHERE {within}"
            ),
            wanted,
            |r| {
                Ok((round(r)?, Round {
                    buy_end: r.get(1)?,
                    end: r.get(2)?,
                    plant_ms: r.get(3)?,
                    plant_uv: point(r, 4)?,
                    defuse: r.get(6)?,
                    explode: r.get(7)?,
                    attacker: r.get(8)?,
                    plant_site: r.get(9)?,
                    ..Round::default()
                }))
            },
        )?;
        self.rounds = rows.into_iter().collect();
        for (n, start, next, winner, result, result_ms) in list(
            con,
            &format!(
                "SELECT round_number, start_ms, next_start_ms, winning_team, result, result_ms FROM rounds WHERE {within}"
            ),
            wanted,
            |r| Ok((round(r)?, r.get::<_, i64>(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
        )? {
            self.put(n, |x| {
                (x.start, x.next_start, x.winner, x.result, x.result_ms) = (start, next, winner, result, result_ms)
            });
        }
        // the round window [start, next_start) of the time-keyed tables
        let windows: Vec<(i64, i64, i64)> = self
            .rounds
            .iter()
            .map(|(n, r)| (*n, r.start, r.next_start.unwrap_or(i64::MAX)))
            .collect();
        let lethal = list(
            con,
            "SELECT time_ms, damager_player_state, victim_player_state FROM damage_events WHERE killed ORDER BY time_ms",
            &[],
            |r| Ok(Lethal { t: r.get(0)?, damager: r.get(1)?, victim: r.get(2)? }),
        )?;
        let spans: Vec<(i64, i64, i64)> = list(
            con,
            "SELECT player_state, alive_from, alive_until FROM player_alive_spans ORDER BY player_state, alive_from",
            &[],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let spike: Vec<(String, i64)> =
            list(con, "SELECT kind, t FROM spike_events ORDER BY t", &[], |r| Ok((r.get(0)?, r.get(1)?)))?;
        let ults: Vec<(i64, i64)> = list(
            con,
            "SELECT player_state, time_ms FROM player_ult_casts ORDER BY time_ms, player_state",
            &[],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        for (n, lo, hi) in windows {
            let round = self.rounds.get_mut(&n).expect("loaded round");
            round.lethal = lethal
                .iter()
                .filter(|x| lo <= x.t && x.t < hi)
                .map(|x| Lethal { t: x.t, damager: x.damager, victim: x.victim })
                .collect();
            round.spans = spans.iter().filter(|s| s.1 < hi && s.2 > lo).copied().collect();
            round.spike = spike.iter().filter(|s| lo <= s.1 && s.1 < hi).cloned().collect();
            round.ults = ults
                .iter()
                .filter(|u| lo.saturating_sub(crate::timeline::SELF_REVIVE_ULT_MS) <= u.1 && u.1 < hi)
                .copied()
                .collect();
        }
        for (n, a) in list(
            con,
            &format!("SELECT round_number, util_seq, on_t, off_t FROM replay_utility_active WHERE {within}"),
            wanted,
            |r| Ok((round(r)?, (r.get(1)?, r.get(2)?, r.get(3)?))),
        )? {
            self.put(n, |x| x.active.push(a));
        }
        for (n, e) in list(
            con,
            &format!(
                "SELECT round_number, team, entry_order, player, entry_ms FROM team_entrants WHERE {within}
                 ORDER BY round_number, team, entry_order"
            ),
            wanted,
            |r| Ok((round(r)?, Entrant { team: r.get(1)?, order: r.get(2)?, player: r.get(3)?, t: r.get(4)? })),
        )? {
            self.put(n, |x| x.entrants.push(e));
        }
        for (n, d) in list(
            con,
            &format!(
                "SELECT round_number, team, defender, from_lane, to_lane, left_ms, arrived_ms, attackers_seen,
                        coalesce(att_util_there, false)
                 FROM team_left_early WHERE {within}"
            ),
            wanted,
            |r| {
                Ok((round(r)?, Departure {
                    team: r.get(1)?,
                    defender: r.get(2)?,
                    from: r.get(3)?,
                    to: r.get(4)?,
                    left: r.get(5)?,
                    arrived: r.get(6)?,
                    seen: r.get(7)?,
                    util: r.get(8)?,
                }))
            },
        )? {
            self.put(n, |x| x.departures.push(d));
        }
        for (n, team, lanes) in list(
            con,
            &format!(
                "SELECT round_number, team, to_json(def_empty15)::VARCHAR FROM team_round_facts WHERE {within}"
            ),
            wanted,
            |r| Ok((round(r)?, r.get::<_, String>(1)?, names(r, 2)?)),
        )? {
            self.put(n, |x| x.empty15.push((team, lanes)));
        }
        for (n, t) in list(
            con,
            &format!(
                "SELECT round_number, plant_ms FROM round_tactics WHERE plant_ms IS NOT NULL AND {within}
                 ORDER BY round_number, side"
            ),
            wanted,
            |r| Ok((round(r)?, r.get(1)?)),
        )? {
            self.put(n, |x| x.tactic_plant = Some(t));
        }
        for (n, ps, f) in list(
            con,
            &format!(
                "SELECT round_number, player_state, t, u, v, coalesce(alive, false) FROM replay_frames WHERE {within}
                 ORDER BY round_number, player_state, t"
            ),
            wanted,
            |r| Ok((round(r)?, r.get::<_, i64>(1)?, Frame { t: r.get(2)?, uv: point(r, 3)?, alive: r.get(5)? })),
        )? {
            self.put(n, |x| x.frames.entry(ps).or_default().push(f));
        }
        for (n, k) in list(
            con,
            &format!(
                "SELECT round_number, t, killer, victim, killer_u, killer_v, victim_u, victim_v
                 FROM replay_kills WHERE {within} ORDER BY t, victim"
            ),
            wanted,
            |r| {
                Ok((
                    round(r)?,
                    ReplayKill {
                        t: r.get(1)?,
                        killer: r.get(2)?,
                        victim: r.get(3)?,
                        killer_uv: point(r, 4)?,
                        victim_uv: point(r, 6)?,
                    },
                ))
            },
        )? {
            self.put(n, |x| x.replay_kills.push(k));
        }
        for (n, k) in list(
            con,
            &format!(
                "SELECT k.round_number, k.kill_id, k.time_ms, k.killer, k.killer_team, k.victim, k.victim_team,
                        coalesce(k.traded, false), coalesce(k.post_round, false), k.killer_x, k.killer_y,
                        k.victim_x, k.victim_y, d.nearest_teammate_m, coalesce(k.opening, false),
                        coalesce(k.trade_kill, false), k.victim_teammates_alive, k.killer_team_alive
                 FROM kill_events k LEFT JOIN death_context d USING (kill_id)
                 WHERE k.round_number IN ({marks}) ORDER BY k.time_ms, k.kill_id"
            ),
            wanted,
            |r| {
                Ok((round(r)?, KillEvent {
                    id: r.get(1)?,
                    t: r.get(2)?,
                    killer: r.get(3)?,
                    killer_team: r.get(4)?,
                    victim: r.get(5)?,
                    victim_team: r.get(6)?,
                    traded: r.get(7)?,
                    post_round: r.get(8)?,
                    killer_xy: point(r, 9)?,
                    victim_xy: point(r, 11)?,
                    nearest_teammate_m: r.get(13)?,
                    opening: r.get(14)?,
                    trade_kill: r.get(15)?,
                    victim_teammates_alive: r.get(16)?,
                    killer_team_alive: r.get(17)?,
                }))
            },
        )? {
            self.put(n, |x| x.kill_events.push(k));
        }
        for (n, u) in list(
            con,
            &format!(
                "SELECT round_number, util_seq, t, player_state, kind, u, v, lane FROM replay_utility WHERE {within}
                 ORDER BY t, util_seq"
            ),
            wanted,
            |r| {
                Ok((round(r)?, Utility {
                    seq: r.get(1)?,
                    t: r.get(2)?,
                    ps: r.get(3)?,
                    kind: r.get(4)?,
                    uv: point(r, 5)?,
                    lane: r.get(7)?,
                }))
            },
        )? {
            self.put(n, |x| x.utility.push(u));
        }
        for (n, u) in list(
            con,
            &format!(
                "SELECT round_number, player_state, time_ms, kind, lane, x, y FROM tactic_utility
                 WHERE {within} AND player_state IS NOT NULL"
            ),
            wanted,
            |r| {
                Ok((
                    round(r)?,
                    TacticUtility {
                        ps: r.get(1)?,
                        t: r.get(2)?,
                        kind: r.get(3)?,
                        lane: r.get(4)?,
                        xy: point(r, 5)?,
                    },
                ))
            },
        )? {
            self.put(n, |x| x.tactic_utility.push(u));
        }
        for (n, p) in list(
            con,
            &format!(
                "SELECT round_number, player_state, t_ms, x, y, lane, zone FROM tactic_pos WHERE {within}
                 ORDER BY round_number, t_ms"
            ),
            wanted,
            |r| {
                Ok((round(r)?, TacticPos {
                    ps: r.get(1)?,
                    t: r.get(2)?,
                    xy: point(r, 3)?,
                    lane: r.get(5)?,
                    zone: r.get(6)?,
                }))
            },
        )? {
            self.put(n, |x| x.tactic_pos.push(p));
        }
        for (n, p) in list(
            con,
            &format!("SELECT round_number, plant_ms, plant_site, x::DOUBLE, y::DOUBLE FROM round_plants WHERE {within}"),
            wanted,
            |r| Ok((round(r)?, Plant { t: r.get(1)?, site: r.get(2)?, xy: point(r, 3)? })),
        )? {
            self.put(n, |x| x.plants.push(p));
        }
        for (n, e) in list(
            con,
            &format!(
                "SELECT round_number, team, site, exec_ms, to_json(exec_kinds)::VARCHAR, entry_first, entry_ms,
                        entry_dry, entry_died_s, entry_traded_3s, entry_support_last_s
                 FROM team_exec_facts WHERE {within}"
            ),
            wanted,
            |r| {
                Ok((round(r)?, ExecFacts {
                    team: r.get(1)?,
                    site: r.get(2)?,
                    exec_ms: r.get(3)?,
                    kinds: names(r, 4)?,
                    entry_first: r.get(5)?,
                    entry_ms: r.get(6)?,
                    entry_dry: r.get(7)?,
                    entry_died_s: r.get(8)?,
                    entry_traded_3s: r.get(9)?,
                    entry_support_last_s: r.get(10)?,
                }))
            },
        )? {
            self.put(n, |x| x.exec.push(e));
        }
        for (n, f) in list(
            con,
            &format!(
                "SELECT round_number, team, plant_site, plant_ms, to_json(anchor_players)::VARCHAR, util_before,
                        first_alone, alive FROM team_retake_facts WHERE {within}"
            ),
            wanted,
            |r| {
                Ok((round(r)?, RetakeFacts {
                    team: r.get(1)?,
                    site: r.get(2)?,
                    plant_ms: r.get(3)?,
                    alive: r.get(7)?,
                    anchor_players: names(r, 4)?.unwrap_or_default(),
                    util_before: r.get(5)?,
                    first_alone: r.get(6)?,
                }))
            },
        )? {
            self.put(n, |x| x.retake.push(f));
        }
        for (n, a) in list(
            con,
            &format!(
                "SELECT round_number, team, player, arrival_ms, arrival_order FROM team_retake_arrivals WHERE {within}
                 ORDER BY round_number, team, arrival_order"
            ),
            wanted,
            |r| Ok((round(r)?, Arrival { team: r.get(1)?, player: r.get(2)?, t: r.get(3)?, order: r.get(4)? })),
        )? {
            self.put(n, |x| x.arrivals.push(a));
        }
        Ok(())
    }

    fn put(&mut self, n: i64, f: impl FnOnce(&mut Round)) {
        if let Some(round) = self.rounds.get_mut(&n) {
            f(round);
        }
    }

    /// One-based round.
    pub fn round(&self, r: i64) -> Option<&Round> {
        self.rounds.get(&(r - 1))
    }
    /// One-based round, for the TA-2b fixture tampering (`timeline::Tamper`).
    pub(crate) fn round_mut(&mut self, r: i64) -> Option<&mut Round> {
        self.rounds.get_mut(&(r - 1))
    }
    pub fn player(&self, ps: i64) -> Option<&Player> {
        self.players.iter().find(|p| p.ps == ps)
    }
    pub fn by_label(&self, label: &str) -> Option<&Player> {
        self.players.iter().find(|p| p.label == label)
    }

    pub fn to_uv(&self, [x, y]: P) -> P {
        [y * self.xm + self.xa, x * self.ym + self.ya]
    }
    fn to_xy(&self, [u, v]: P) -> P {
        [(v - self.ya) / self.ym, (u - self.xa) / self.xm]
    }
    /// Map-plane distance in metres.
    pub fn meters(&self, a: P, b: P) -> f64 {
        let (a, b) = (self.to_xy(a), self.to_xy(b));
        (a[0] - b[0]).hypot(a[1] - b[1]) / 100.0
    }
    pub fn metres_per_unit(&self) -> f64 {
        1.0 / (100.0 * self.xm.abs())
    }
    /// (lane, zone) of the nearest callout, the engine's own region test (75_tactics_1_base).
    pub fn zone(&self, uv: P) -> (Option<&str>, Option<&str>) {
        let [x, y] = self.to_xy(uv);
        let mut best: Option<(f64, &Callout)> = None;
        for c in &self.callouts {
            let d = (c.xy[0] - x).powi(2) + (c.xy[1] - y).powi(2);
            if best.is_none_or(|(b, _)| d < b) {
                best = Some((d, c));
            }
        }
        best.map_or((None, None), |(_, c)| {
            (c.lane.as_deref(), c.zone.as_deref())
        })
    }
    /// The C2 witness of one effect: exactly one tactical record has its actor, time, kind and lane and lies within
    /// 5 cm of its position.
    pub fn util_witnessed(&self, round: &Round, u: &Utility) -> bool {
        let Some(uv) = u.uv else { return false };
        round
            .tactic_utility
            .iter()
            .filter(|x| x.ps == u.ps && x.t == u.t && x.kind == u.kind && x.lane == u.lane)
            .filter(|x| {
                x.xy.is_some_and(|xy| self.meters(self.to_uv(xy), uv) <= UTIL_POS_TOL_M)
            })
            .count()
            == 1
    }
}

/// Raw rows of `player_movement` within 200 ms of a (player, time), fetched in batches by `compute`. Every row is
/// kept, with or without a position: replay_frames and replay_kills copy from all of them (fix round 2, F4b).
#[derive(Default)]
pub struct Moves {
    windows: RefCell<HashMap<(i64, i64), Vec<(i64, Option<P>)>>>,
    wanted: RefCell<BTreeSet<(i64, i64)>>,
}

impl Moves {
    fn window<T>(&self, ps: i64, t: i64, f: impl FnOnce(&[(i64, Option<P>)]) -> T) -> Option<T> {
        match self.windows.borrow().get(&(ps, t)) {
            Some(rows) => Some(f(rows)),
            None => {
                self.wanted.borrow_mut().insert((ps, t));
                None
            }
        }
    }

    /// The position of the movement row at exactly t (world coordinates); a row without one is no sample.
    pub fn at(&self, ps: i64, t: i64) -> Option<P> {
        self.window(ps, t, |rows| {
            rows.iter().find(|m| m.0 == t).and_then(|m| m.1)
        })
        .flatten()
    }

    /// A raw movement row the frame was not copied from lies at `uv`. replay_frames copies the latest row at or before
    /// t, so the witnesses are exactly two raw rows, picked whether or not they have a position: the first row after t
    /// and the last row before the copied one, within 200 ms of t. One of them with a position must lie within 0.5 m.
    /// A designated row without a position cannot witness and no farther row takes its place; no witness means the
    /// check fails (ruling 5, fix round 2 F4b).
    pub fn witness(&self, data: &Data, ps: i64, t: i64, uv: P) -> bool {
        self.window(ps, t, |rows| {
            let i = rows.partition_point(|m| m.0 <= t);
            let copied = rows[..i].last().map(|m| m.0);
            let after = rows.get(i);
            let before = copied.and_then(|c| rows[..i].iter().rev().find(|m| m.0 < c));
            after.into_iter().chain(before).any(|m| {
                m.1.is_some_and(|xy| data.meters(data.to_uv(xy), uv) <= WITNESS_TOL_M)
            })
        })
        .unwrap_or(true)
    }

    /// Fetch what the last pass asked for; false when it asked for nothing new.
    pub fn fetch(&self, con: &Connection) -> Result<bool> {
        let wanted = std::mem::take(&mut *self.wanted.borrow_mut());
        if wanted.is_empty() {
            return Ok(false);
        }
        let mut windows = self.windows.borrow_mut();
        let keys: Vec<_> = wanted.iter().map(|(ps, t)| format!("({ps},{t})")).collect();
        for key in wanted {
            windows.insert(key, Vec::new());
        }
        // Equality on a 200 ms bucket keeps this a hash join over the long movement table.
        let sql = format!(
            "WITH wanted(ps, t) AS (VALUES {}),
             buckets AS (SELECT ps, t, unnest([t // {WITNESS_MS} - 1, t // {WITNESS_MS}, t // {WITNESS_MS} + 1]) AS bucket
                         FROM wanted)
             SELECT b.ps, b.t, m.time_ms, m.pos_x, m.pos_y
             FROM buckets b JOIN player_movement m ON m.player_state = b.ps AND m.time_ms // {WITNESS_MS} = b.bucket
             WHERE m.time_ms BETWEEN b.t - {WITNESS_MS} AND b.t + {WITNESS_MS}
             ORDER BY b.ps, b.t, m.time_ms",
            keys.join(",")
        );
        for (ps, t, m) in list(con, &sql, &[], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                (r.get::<_, i64>(2)?, point(r, 3)?),
            ))
        })? {
            windows.entry((ps, t)).or_default().push(m);
        }
        Ok(true)
    }
}

fn list<T>(
    con: &Connection,
    sql: &str,
    params: &[i64],
    row: impl Fn(&duckdb::Row<'_>) -> duckdb::Result<T>,
) -> Result<Vec<T>> {
    let mut statement = con.prepare(sql)?;
    let rows = statement
        .query_map(params_from_iter(params), |r| row(r))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// The one position rule (fix round 2, F1b): a row has a position only when both coordinates are there. The tables
/// write them together, so a row with one of them is damaged and counts as having none. Every position read from an
/// import table goes through here.
fn point(r: &duckdb::Row<'_>, i: usize) -> duckdb::Result<Option<P>> {
    Ok(match (r.get(i)?, r.get(i + 1)?) {
        (Some(a), Some(b)) => Some([a, b]),
        _ => None,
    })
}

fn names(r: &duckdb::Row<'_>, i: usize) -> duckdb::Result<Option<Vec<String>>> {
    r.get::<_, Option<String>>(i)?
        .map(|text| {
            serde_json::from_str(&text).map_err(|e| {
                duckdb::Error::FromSqlConversionFailure(i, duckdb::types::Type::Text, Box::new(e))
            })
        })
        .transpose()
}
