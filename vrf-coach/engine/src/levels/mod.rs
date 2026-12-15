//! TD-2: the tactical detail level facts (docs/TACTICS_LEVELS.md), computed once at import (after the round replay
//! rows, before `discard_export` and `compact`), validated against one whitelist (`schema.json`, R10) and written in
//! one transaction into the retained `team_levels` table. The level setting is never an input (S3): the same import
//! always stores the same rows. The independent reference is research/tactics/td2_expect.py.
mod validate;

#[cfg(test)]
mod tests;

pub use validate::{account_like, vocab, Reject, Validator, Vocab, VOCAB};

use crate::schematics::data::{KillEvent, Player, Round};
use crate::timeline::{canonical, Life};
use crate::{db::InterruptGuard, Analysis, CancelToken, EngineError, ErrorKind, Result};
use duckdb::{params, Connection};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// Layout version of `team_levels` rows (read first).
pub const LEVELS_V: i64 = 1;
/// The rule set `LEVELS_V` stands for.
pub const RULES_V: &str = "team-levels/1";
/// The whitelist shared with the client (`app/src/levels-validate.ts`) and the generator.
pub const SCHEMA: &str = include_str!("schema.json");

// ---- thresholds (docs/TACTICS_LEVELS.md) -----------------------------------------------------------------------------
const EXEC_BEFORE: i64 = 8000;
const EXEC_AFTER: i64 = 10_000;
const SUPPORT_BEFORE: i64 = 15_000;
const OWN_AFTER: i64 = 1000;
const TIGHT_MS: i64 = 3000;
const COVER_KINDS: [&str; 4] = ["smoke", "flash", "molly", "stun"];
const COUNTED_NO_TRAP: [&str; 6] = ["smoke", "flash", "molly", "stun", "wall", "recon"];
const ORDER_BEFORE: i64 = 8000;
const ORDER_AFTER: i64 = 3000;
const STACK_T0: [i64; 3] = [15_000, 20_000, 25_000];
const STACK_LEN: i64 = 2000;
const STACK_STEP: i64 = 100;
const STACK_LEAD: i64 = 3000;
const STACK_CM: f64 = 400.0;
const STACK_DEG: f64 = 30.0;
const STACK_DZ: f64 = 150.0;
const STACK_SPEED: f64 = 150.0;
const POST_PLANT_MS: i64 = 10_000;
const NEAR_CM: f64 = 600.0;
const POS_LAG: i64 = 100;
const MATE_LAG: i64 = 200;
const ANCHOR_LAG: i64 = 1000;
/// The 1 Hz samples (`tactic_pos`): a player's last movement sample at most 200 ms before the tick.
const TICK_LAG: i64 = 200;
const TICKS: i64 = 240;
const LURK_CM: f64 = 2500.0;
const ROTATE_CM: f64 = 2500.0;
const ROTATE_RUN: i64 = 5;
const SETUP_S: i64 = 15;
const SEEN4_MS: i64 = 4000;
const VIA_LOOK: i64 = 1000;
const VIA_GAP: i64 = 500;
/// R9: a time point is seekable inside [buy_end, end + SEEK_AFTER_END] (both inclusive).
pub const SEEK_AFTER_END: i64 = 1500;
const KILLS_AFTER_END: i64 = 3000;

/// Seconds to 0.1, half away from zero, from integer ms (`stat::tenths`).
pub fn tenths(ms: i64) -> f64 {
    let t = (ms.abs() + 50) / 100;
    (if ms < 0 { -t } else { t }) as f64 / 10.0
}

/// Metres to 0.1, half away from zero, from centimetres.
pub fn metres(cm: f64) -> f64 {
    let v = (cm.abs() / 10.0 + 0.5).floor() / 10.0;
    if cm < 0.0 {
        -v
    } else {
        v
    }
}

/// R9: whether a time point of a round can be shown by the dual replay (docs/TACTICS_LEVELS.md 3).
pub fn seekable(t: i64, buy_end: i64, end: i64) -> bool {
    buy_end <= t && t <= end + SEEK_AFTER_END
}

// ---- inputs (whole match, no movement) -------------------------------------------------------------------------------
#[derive(Clone, Debug)]
pub struct Plant {
    pub t: i64,
    pub site: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug)]
pub struct RoundIn {
    pub start: i64,
    pub next_start: Option<i64>,
    pub buy_end: i64,
    pub end: i64,
    pub attacker: String,
    pub winner: Option<String>,
    pub defuse: Option<i64>,
    /// The plant, only when it is before the round end.
    pub plant: Option<Plant>,
}

#[derive(Clone, Debug)]
pub struct Callout {
    pub cell: String,
    pub lane: String,
    pub x: f64,
    pub y: f64,
    pub zone: String,
}

#[derive(Clone, Debug)]
pub struct Kill {
    pub id: i64,
    pub rn: i64,
    pub t: i64,
    pub killer: Option<i64>,
    pub killer_team: Option<String>,
    pub victim: Option<i64>,
    pub victim_team: Option<String>,
    pub weapon: Option<String>,
    pub traded: bool,
    pub opening: bool,
    pub post_round: bool,
    pub victim_xyz: Option<[f64; 3]>,
    pub cell: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Util {
    pub rn: i64,
    pub t: i64,
    pub effect: i64,
    pub ps: i64,
    pub team: String,
    pub kind: String,
    pub ult: bool,
    pub cell: Option<String>,
    pub lane: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Entrant {
    pub order: Option<i64>,
    pub player: String,
    pub pre_in: bool,
    pub t: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct RoundFacts {
    pub def_util: Option<bool>,
    pub buy: Option<String>,
}

/// An active effect of a counted cast (`pf_effect_source` x `replay_utility_active`, as the team facts' `tf_active`).
#[derive(Clone, Debug)]
pub struct Active {
    pub rn: i64,
    pub team: String,
    pub lane: Option<String>,
    pub t: i64,
    pub on: i64,
    pub off: i64,
}

#[derive(Clone, Debug)]
pub struct Departure {
    pub t: i64,
    pub who: String,
    pub from: Option<String>,
    pub to: Option<String>,
}

type Key = (i64, String);

/// Everything the facts read, except movement. Rounds are 0-based (`round_number`).
#[derive(Default)]
pub struct Inputs {
    pub players: Vec<Player>,
    pub rounds: BTreeMap<i64, RoundIn>,
    pub callouts: Vec<Callout>,
    pub kills: Vec<Kill>,
    pub util: Vec<Util>,
    /// `team_exec_facts` with an execute: (site, exec_ms).
    pub exec: HashMap<Key, (String, i64)>,
    pub entrants: HashMap<Key, Vec<Entrant>>,
    /// `team_round_facts` (`def_util`, `buy_label`).
    pub rfacts: HashMap<Key, RoundFacts>,
    /// `team_retake_arrivals`: (arrival_ms, label) in arrival order.
    pub arrivals: HashMap<Key, Vec<(i64, String)>>,
    /// Active effects of counted utility (the at15 "empty" lanes).
    pub active: Vec<Active>,
    /// `player_ult_casts`: (t, player, round_at).
    pub ults: Vec<(i64, i64, Option<i64>)>,
    /// `player_alive_spans` (player, from, until).
    pub spans: Vec<(i64, i64, i64)>,
}

/// One movement sample (128 Hz `player_movement`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    pub t: i64,
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub yaw: f64,
    pub sp: f64,
}

/// The movement of one round window, by player, in time order.
#[derive(Clone, Debug, Default)]
pub struct Moves(pub HashMap<i64, Vec<Sample>>);

impl Moves {
    fn list(&self, ps: i64) -> &[Sample] {
        self.0.get(&ps).map_or(&[][..], Vec::as_slice)
    }
    /// The last sample at or before t, when it is at most `lag` ms old.
    pub fn at(&self, ps: i64, t: i64, lag: i64) -> Option<&Sample> {
        let s = self.list(ps);
        let i = s.partition_point(|x| x.t <= t);
        (i > 0 && t - s[i - 1].t <= lag).then(|| &s[i - 1])
    }
}

impl Inputs {
    fn label(&self, ps: Option<i64>) -> Option<String> {
        ps.and_then(|ps| self.players.iter().find(|p| p.ps == ps))
            .map(|p| p.label.clone())
    }
    fn lab(&self, ps: i64) -> String {
        self.label(Some(ps)).unwrap_or_default()
    }
    fn ps_of(&self, label: &str) -> Option<i64> {
        self.players.iter().find(|p| p.label == label).map(|p| p.ps)
    }
    fn team_of(&self, ps: i64) -> Option<&str> {
        self.players.iter().find(|p| p.ps == ps).map(|p| p.team.as_str())
    }
    fn team(&self, team: &str) -> Vec<i64> {
        let mut v: Vec<i64> = self.players.iter().filter(|p| p.team == team).map(|p| p.ps).collect();
        v.sort_unstable();
        v
    }
    /// The 2D nearest callout's cell (`docs/TACTICS.md` 1); ties: the first by `callout_id`.
    pub fn cell_xy(&self, x: f64, y: f64) -> Option<&Callout> {
        let mut best: Option<(f64, &Callout)> = None;
        for c in &self.callouts {
            let d = (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y);
            if best.is_none_or(|(b, _)| d < b) {
                best = Some((d, c));
            }
        }
        best.map(|(_, c)| c)
    }
    fn cell_of(&self, s: Option<&Sample>) -> Option<String> {
        s.and_then(|s| self.cell_xy(s.x, s.y)).map(|c| c.cell.clone())
    }
    fn site_cells(&self, site: &str) -> BTreeSet<String> {
        self.callouts
            .iter()
            .filter(|c| c.lane == site && c.zone == "defense")
            .map(|c| c.cell.clone())
            .collect()
    }
    fn zone(&self, cell: &str) -> Option<&str> {
        self.callouts.iter().find(|c| c.cell == cell).map(|c| c.zone.as_str())
    }
    fn has_lane(&self, lane: &str) -> bool {
        self.callouts.iter().any(|c| c.lane == lane)
    }
    /// The lanes of a formation label, in order (A, Mid, B, C; Mid only on two-site maps): `map_lanes.in_label`.
    fn label_lanes(&self) -> Vec<&'static str> {
        ["A", "Mid", "B", "C"]
            .into_iter()
            .filter(|&l| self.has_lane(l) && !(l == "Mid" && self.has_lane("C")))
            .collect()
    }
    /// The map's sites (`A` / `B` / `C` lanes it has).
    fn site_lanes(&self) -> Vec<&'static str> {
        ["A", "B", "C"].into_iter().filter(|&l| self.has_lane(l)).collect()
    }

    /// Life of one round (docs/ROUND_REPLAY.md A.2), from the same inputs the round timeline uses.
    pub fn life(&self, rn: i64) -> Life {
        let r = &self.rounds[&rn];
        let (lo, hi) = (r.start, r.next_start.unwrap_or(i64::MAX));
        let round = Round {
            start: r.start,
            next_start: r.next_start,
            buy_end: r.buy_end,
            end: r.end,
            spans: self.spans.iter().filter(|s| s.1 < hi && s.2 > lo).copied().collect(),
            ults: self
                .ults
                .iter()
                .filter(|u| lo.saturating_sub(crate::timeline::SELF_REVIVE_ULT_MS) <= u.0 && u.0 < hi)
                .map(|u| (u.1, u.0))
                .collect(),
            kill_events: self
                .kills
                .iter()
                .filter(|k| k.rn == rn)
                .map(|k| KillEvent {
                    id: k.id,
                    t: k.t,
                    killer: k.killer,
                    killer_team: k.killer_team.clone(),
                    victim: k.victim,
                    victim_team: k.victim_team.clone(),
                    traded: k.traded,
                    post_round: k.post_round,
                    opening: k.opening,
                    trade_kill: false,
                    victim_teammates_alive: None,
                    killer_team_alive: None,
                    killer_xy: None,
                    victim_xy: None,
                    nearest_teammate_m: None,
                })
                .collect(),
            ..Round::default()
        };
        Life::new(&self.players, &round)
    }
}

// ---- the facts of one round ------------------------------------------------------------------------------------------
struct Ctx<'a> {
    inp: &'a Inputs,
    rn: i64,
    r: &'a RoundIn,
    mv: &'a Moves,
    life: &'a Life,
}

fn opp(team: &str) -> &'static str {
    if team == "Blue" {
        "Red"
    } else {
        "Blue"
    }
}

fn sorted_set<I: IntoIterator<Item = String>>(it: I) -> Vec<String> {
    it.into_iter().collect::<BTreeSet<_>>().into_iter().collect()
}

impl Ctx<'_> {
    fn exec(&self, team: &str) -> Option<&(String, i64)> {
        self.inp.exec.get(&(self.rn, team.to_owned()))
    }
    fn alive_team(&self, team: &str, t: i64) -> Vec<i64> {
        self.life.alive(team, t)
    }
    fn kills(&self) -> impl Iterator<Item = &Kill> {
        self.inp.kills.iter().filter(move |k| k.rn == self.rn)
    }
    /// Our counted casts of the round (kinds), optionally in [lo, hi], in the lane, before the round end.
    fn utils(&self, team: &str, lo: Option<i64>, hi: Option<i64>, kinds: &[&str], lane: Option<&str>) -> Vec<&Util> {
        self.inp
            .util
            .iter()
            .filter(|u| {
                u.rn == self.rn
                    && u.team == team
                    && lo.is_none_or(|lo| u.t >= lo)
                    && hi.is_none_or(|hi| u.t <= hi)
                    && kinds.contains(&u.kind.as_str())
                    && lane.is_none_or(|l| u.lane.as_deref() == Some(l))
                    && u.t < self.r.end
            })
            .collect()
    }
    fn entrants(&self, team: &str) -> Vec<&Entrant> {
        let mut v: Vec<&Entrant> = self
            .inp
            .entrants
            .get(&(self.rn, team.to_owned()))
            .map(|v| v.iter().filter(|x| !x.pre_in && x.t.is_some_and(|t| self.alive_label(&x.player, t))).collect())
            .unwrap_or_default();
        v.sort_by_key(|x| x.order);
        v
    }
    /// The frozen `team_entrants` / `team_retake_arrivals` use `pf_alive` (inside an alive span, no revive rule); a
    /// player Life calls dead at the sample did not get there (orchestrator ruling 2026-12-05: `f951cd7b` Blue R12,
    /// a 1 Hz arrival 27 ms after the death). An unknown label is kept (cannot be checked; never seen).
    fn alive_label(&self, label: &str, t: i64) -> bool {
        self.inp.ps_of(label).is_none_or(|ps| self.life.alive_ps(ps, t))
    }
    fn first_death(&self, ps: i64, at_or_after: Option<i64>) -> Option<&Kill> {
        self.kills()
            .find(|k| k.victim == Some(ps) && at_or_after.is_none_or(|a| k.t >= a))
    }
    fn pos(&self, ps: i64, t: i64, lag: i64) -> Option<&Sample> {
        self.mv.at(ps, t, lag)
    }

    /// R6 (docs 4): the cell outside the site the player came from, <= 500 ms before the first in-site sample.
    fn via(&self, ps: i64, arrival: i64, site: &str, refine: bool) -> Option<String> {
        let cells = self.inp.site_cells(site);
        let s = self.mv.list(ps);
        let inside = |x: &Sample| self.inp.cell_xy(x.x, x.y).is_some_and(|c| cells.contains(&c.cell));
        let ti = if refine {
            let lo = s.partition_point(|x| x.t <= arrival - VIA_LOOK);
            let hi = s.partition_point(|x| x.t <= arrival);
            (lo..hi).find(|&i| inside(&s[i]))?
        } else {
            let i = s.partition_point(|x| x.t < arrival);
            (i < s.len() && s[i].t == arrival && inside(&s[i])).then_some(i)?
        };
        if ti == 0 || s[ti].t - s[ti - 1].t > VIA_GAP {
            return None;
        }
        let came = self.inp.cell_xy(s[ti - 1].x, s[ti - 1].y)?;
        (!cells.contains(&came.cell)).then(|| came.cell.clone())
    }
    fn seen4(&self, ps: i64, arrival: i64) -> Option<String> {
        self.inp.cell_of(self.pos(ps, arrival - SEEN4_MS, POS_LAG))
    }

    // -- attack --
    fn timing(&self, team: &str) -> Value {
        let mut out = json!({"cls": "none", "site": null, "exec_t": null, "entry_t": null, "entrant": null,
            "kinds": [], "last_s": null, "support_kinds": [], "support_by": [], "smoke_before": null,
            "smoke_after": null});
        let Some((site, ex)) = self.exec(team) else { return out };
        let win = self.utils(
            team,
            Some(ex - EXEC_BEFORE),
            Some(ex + EXEC_AFTER),
            &COUNTED_NO_TRAP,
            Some(site),
        );
        out["site"] = json!(site);
        out["exec_t"] = json!(ex);
        out["kinds"] = json!(sorted_set(win.iter().map(|u| u.kind.clone())));
        out["cls"] = json!("exec_only");
        let ents = self.entrants(team);
        let Some(first) = ents.first() else { return out };
        let te = first.t.unwrap_or_default();
        if self.r.plant.as_ref().is_some_and(|p| te >= p.t) {
            return out;
        }
        let Some(eps) = self.inp.ps_of(&first.player) else {
            return out;
        };
        let near = self.utils(
            team,
            Some(te - SUPPORT_BEFORE),
            Some(te + OWN_AFTER),
            &COUNTED_NO_TRAP,
            Some(site),
        );
        let sup: Vec<&&Util> = near.iter().filter(|u| u.ps != eps && u.t <= te).collect();
        let own = near.iter().any(|u| u.ps == eps);
        let last = sup.iter().map(|u| u.t).max();
        let cls = match last {
            None if own => "self_only",
            None => "dry",
            Some(l) if te - l <= TIGHT_MS => "tight",
            Some(_) => "early",
        };
        let smokes: Vec<&&Util> = win.iter().filter(|u| u.kind == "smoke").collect();
        out["cls"] = json!(cls);
        out["entry_t"] = json!(te);
        out["entrant"] = json!(first.player);
        out["last_s"] = json!(last.map(|l| tenths(te - l)));
        out["support_kinds"] = json!(sorted_set(sup.iter().map(|u| u.kind.clone())));
        out["support_by"] = json!(sorted_set(sup.iter().map(|u| self.inp.lab(u.ps))));
        out["smoke_before"] = json!(smokes.iter().any(|u| u.effect <= te));
        out["smoke_after"] = json!(smokes.iter().any(|u| u.effect > te));
        out
    }

    fn entry(&self, team: &str) -> (Value, Value) {
        let Some((site, ex)) = self.exec(team) else {
            return (Value::Null, json!("no_exec"));
        };
        let mut ents = self.entrants(team);
        if ents.is_empty() {
            return (Value::Null, json!("no_entry"));
        }
        if let Some(p) = &self.r.plant {
            if *ex >= p.t {
                return (Value::Null, json!("after_plant"));
            }
            ents.retain(|x| x.t.is_some_and(|t| t < p.t));
            if ents.is_empty() {
                return (Value::Null, json!("after_plant"));
            }
        }
        let mut order = Vec::new();
        let mut vias = Vec::new();
        for x in &ents {
            let t = x.t.unwrap_or_default();
            let ps = self.inp.ps_of(&x.player);
            let via = ps.and_then(|ps| self.via(ps, t, site, false));
            vias.push(via.clone());
            order.push(json!({"who": x.player, "t": t, "via": via, "seen4": ps.and_then(|ps| self.seen4(ps, t))}));
        }
        let te = ents[0].t.unwrap_or_default();
        let eps = self.inp.ps_of(&ents[0].player);
        let mut mate: Option<f64> = None;
        if let Some(me) = eps.and_then(|e| self.pos(e, te, MATE_LAG)) {
            for ps in self.alive_team(team, te) {
                if Some(ps) == eps {
                    continue;
                }
                if let Some(q) = self.pos(ps, te, MATE_LAG) {
                    let d = ((me.x - q.x).powi(2) + (me.y - q.y).powi(2) + (me.z - q.z).powi(2)).sqrt();
                    mate = Some(mate.map_or(d, |m: f64| m.min(d)));
                }
            }
        }
        let k = eps.and_then(|e| self.first_death(e, Some(te)));
        let pre_in = self
            .inp
            .entrants
            .get(&(self.rn, team.to_owned()))
            .map_or(0, |v| v.iter().filter(|x| x.pre_in).count());
        let ways = vias
            .iter()
            .all(Option::is_some)
            .then(|| vias.iter().flatten().collect::<BTreeSet<_>>().len());
        (
            json!({"order": order, "pre_in": pre_in,
                "second_s": (ents.len() > 1).then(|| tenths(ents[1].t.unwrap_or_default() - te)),
                "mate_m": mate.map(metres), "died_s": k.map(|k| tenths(k.t - te)), "traded_3s": k.map(|k| k.traded),
                "ways": ways}),
            Value::Null,
        )
    }

    fn coverage(&self, team: &str, kinds: &[&str]) -> Value {
        let Some((site, ex)) = self.exec(team) else {
            return Value::Null;
        };
        let cells = self.inp.site_cells(site);
        if cells.is_empty() {
            return Value::Null;
        }
        let (mut smoke, mut other) = (BTreeSet::new(), BTreeSet::new());
        for u in self.utils(team, Some(ex - EXEC_BEFORE), Some(ex + EXEC_AFTER), kinds, None) {
            if let Some(c) = u.cell.as_ref().filter(|c| cells.contains(*c)) {
                if u.kind == "smoke" {
                    smoke.insert(c.clone());
                } else {
                    other.insert(c.clone());
                }
            }
        }
        let other: BTreeSet<String> = other.difference(&smoke).cloned().collect();
        let none: Vec<&String> = cells
            .iter()
            .filter(|c| !smoke.contains(*c) && !other.contains(*c))
            .collect();
        json!({"site": site, "cells": cells, "smoke": smoke, "other": other, "none": none})
    }

    fn spread30(&self, team: &str) -> Value {
        match self.formation(team, 30) {
            Some((label, lanes)) => json!({"label": label, "lanes": lanes}),
            None => Value::Null,
        }
    }

    fn decision(&self, team: &str) -> Value {
        let Some((_, ex)) = self.exec(team) else {
            return Value::Null;
        };
        let last = self
            .utils(team, None, None, &COUNTED_NO_TRAP, None)
            .into_iter()
            .filter(|u| u.t < *ex)
            .map(|u| u.t)
            .max();
        json!({"last_util_t": last, "exec_t": ex})
    }

    fn util_order(&self, team: &str, entry_t: &Value) -> Value {
        let Some((_, ex)) = self.exec(team) else {
            return Value::Null;
        };
        let us = self.utils(
            team,
            Some(ex - ORDER_BEFORE),
            Some(ex + ORDER_AFTER),
            &COUNTED_NO_TRAP,
            None,
        );
        let items: Vec<Value> = us
            .iter()
            .take(6)
            .map(|u| json!({"t": u.t, "who": self.inp.lab(u.ps), "kind": u.kind}))
            .collect();
        json!({"exec_t": ex, "entry_t": entry_t, "items": items, "more": us.len().saturating_sub(6)})
    }

    /// A11 (fix 2, B1): at the execute's 1 Hz sample, an attacker alive by Life and measured, outside the execute's
    /// lane and the attacker spawn, whose nearest measured teammate is more than 25 m away (3D): `tactic_lurks` with
    /// Life instead of the alive spans. `kills` = their kills after the execute (not post-round, no suicides).
    fn lurk(&self, team: &str) -> Value {
        let Some((site, ex)) = self.exec(team) else {
            return json!([]);
        };
        let Some(t) = self.tick_time((ex - self.r.buy_end).div_euclid(1000)) else {
            return json!([]);
        };
        let pts: Vec<(i64, &Callout, &Sample)> = self
            .inp
            .team(team)
            .into_iter()
            .filter_map(|ps| self.tick(ps, t).map(|(c, s)| (ps, c, s)))
            .collect();
        let mut out = Vec::new();
        for &(ps, c, a) in &pts {
            if c.lane == *site || c.lane == "AttackerSide" {
                continue;
            }
            let mate = pts
                .iter()
                .filter(|(q, _, _)| *q != ps)
                .map(|(_, _, b)| ((a.x - b.x).powi(2) + (a.y - b.y).powi(2) + (a.z - b.z).powi(2)).sqrt())
                .reduce(f64::min);
            if !mate.is_some_and(|m| m > LURK_CM) {
                continue;
            }
            let k = self.first_death(ps, None);
            let kills = self
                .kills()
                .filter(|x| x.killer == Some(ps) && x.t > *ex && !x.post_round)
                .count();
            out.push(json!({"who": self.inp.lab(ps), "t": t, "cell": c.cell,
                "died_pre_exec": k.is_some_and(|k| k.t < *ex), "kills": kills}));
        }
        json!(out)
    }

    // -- the 1 Hz samples by Life (fix 2, B1) --
    /// The time of 1 Hz tick k (`buy_end + k s`), only while it is at or before the round end (`tactic_samples`).
    fn tick_time(&self, k: i64) -> Option<i64> {
        let t = self.r.buy_end + 1000 * k;
        ((0..TICKS).contains(&k) && t <= self.r.end).then_some(t)
    }
    /// A player's 1 Hz sample: alive by Life at t and a movement sample at most 200 ms old, with its callout cell
    /// (`tactic_pos`, which uses the alive spans: a player killed just before t is still in it).
    fn tick(&self, ps: i64, t: i64) -> Option<(&Callout, &Sample)> {
        if !self.life.alive_ps(ps, t) {
            return None;
        }
        let s = self.pos(ps, t, TICK_LAG)?;
        Some((self.inp.cell_xy(s.x, s.y)?, s))
    }
    /// The formation at `buy_end + t_s` (`tactic_formations`): our measured players by Life per label lane,
    /// e.g. `("2-1-2", "A-Mid-B")`; None when none of us is measured or the tick is after the round end.
    fn formation(&self, team: &str, t_s: i64) -> Option<(String, String)> {
        let t = self.tick_time(t_s)?;
        let mut n: HashMap<&str, i64> = HashMap::new();
        let mut any = false;
        for ps in self.inp.team(team) {
            if let Some((c, _)) = self.tick(ps, t) {
                any = true;
                *n.entry(c.lane.as_str()).or_default() += 1;
            }
        }
        let lanes = self.inp.label_lanes();
        (any && !lanes.is_empty()).then(|| {
            (
                lanes.iter().map(|l| n.get(l).copied().unwrap_or(0).to_string()).collect::<Vec<_>>().join("-"),
                lanes.join("-"),
            )
        })
    }
    /// D: our setup 15 s after the barrier (`team_round_facts.def_at15` / `def_empty15`), by Life: each player alive at
    /// t15 counts in the lane of their latest 1 Hz sample in [t15 - 1 s, t15]; `at15` = count per site, `empty15` = sites
    /// with nobody and no active effect of our counted utility there at t15. Null / [] when t15 is after the end.
    fn setup15(&self, team: &str) -> (Value, Vec<String>) {
        let t15 = self.r.buy_end + 1000 * SETUP_S;
        if self.r.end < t15 {
            return (Value::Null, Vec::new());
        }
        let mut n: HashMap<&str, i64> = HashMap::new();
        for ps in self.inp.team(team) {
            if !self.life.alive_ps(ps, t15) {
                continue;
            }
            if let Some((c, _)) = self.tick(ps, t15).or_else(|| self.tick(ps, t15 - 1000)) {
                *n.entry(c.lane.as_str()).or_default() += 1;
            }
        }
        let mut at15 = serde_json::Map::new();
        let mut empty = Vec::new();
        for l in self.inp.site_lanes() {
            let people = n.get(l).copied().unwrap_or(0);
            at15.insert(l.to_owned(), json!(people));
            let held = self.inp.active.iter().any(|a| {
                a.rn == self.rn
                    && a.team == team
                    && a.lane.as_deref() == Some(l)
                    && a.t <= t15
                    && a.on <= t15
                    && t15 < a.off
            });
            if people == 0 && !held {
                empty.push(l.to_owned());
            }
        }
        (Value::Object(at15), empty)
    }
    /// Our early departures (`team_left_early`) by Life: a defender's run of 5+ consecutive 1 Hz samples in one site's
    /// defense cells followed by a run of 5+ in another site's, the runs' mean positions 25+ m apart (2D), leaving the
    /// opponents' execute site, arriving before their execute and not after the plant. `t` = the last second of the
    /// first run.
    fn left_early(&self, team: &str) -> Vec<Departure> {
        let Some((site, ex)) = self.exec(opp(team)) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for ps in self.inp.team(team) {
            // (lane, from k, to k, sum x, sum y, samples)
            let mut runs: Vec<(&str, i64, i64, f64, f64, f64)> = Vec::new();
            let mut open: HashMap<&str, usize> = HashMap::new();
            let mut k = 0;
            while let Some(t) = self.tick_time(k) {
                if let Some((c, s)) = self.tick(ps, t).filter(|(c, _)| {
                    matches!(c.lane.as_str(), "A" | "B" | "C") && c.zone == "defense"
                }) {
                    let lane = c.lane.as_str();
                    match open.get(lane).map(|&i| &mut runs[i]) {
                        Some(r) if r.2 == k - 1 => {
                            r.2 = k;
                            r.3 += s.x;
                            r.4 += s.y;
                            r.5 += 1.0;
                        }
                        _ => {
                            open.insert(lane, runs.len());
                            runs.push((lane, k, k, s.x, s.y, 1.0));
                        }
                    }
                }
                k += 1;
            }
            runs.retain(|r| r.2 - r.1 + 1 >= ROTATE_RUN);
            runs.sort_by_key(|r| r.1);
            for w in runs.windows(2) {
                let (a, b) = (&w[0], &w[1]);
                let (ax, ay, bx, by) = (a.3 / a.5, a.4 / a.5, b.3 / b.5, b.4 / b.5);
                let arrived = self.r.buy_end + 1000 * b.1;
                if a.0 != b.0
                    && (bx - ax).hypot(by - ay) >= ROTATE_CM
                    && a.0 == site
                    && arrived < *ex
                    && !self.r.plant.as_ref().is_some_and(|p| arrived > p.t)
                {
                    out.push(Departure {
                        t: self.r.buy_end + 1000 * a.2,
                        who: self.inp.lab(ps),
                        from: Some(a.0.to_owned()),
                        to: Some(b.0.to_owned()),
                    });
                }
            }
        }
        out.sort_by(|a, b| (a.t, &a.who).cmp(&(b.t, &b.who)));
        out
    }

    fn post_plant(&self, team: &str) -> Value {
        let Some(p) = self.r.plant.as_ref().filter(|_| self.r.attacker == team) else {
            return Value::Null;
        };
        let t = p.t + POST_PLANT_MS;
        if t > self.r.end {
            return Value::Null;
        }
        let alive = self.alive_team(team, t);
        let pts: Vec<&Sample> = alive.iter().filter_map(|&ps| self.pos(ps, t, POS_LAG)).collect();
        let near = pts.iter().filter(|q| (q.x - p.x).hypot(q.y - p.y) <= NEAR_CM).count();
        let mut spread = 0.0_f64;
        for (i, a) in pts.iter().enumerate() {
            for b in &pts[i + 1..] {
                spread = spread.max((a.x - b.x).hypot(a.y - b.y));
            }
        }
        json!({"site": p.site, "alive": alive.len(), "measured": pts.len(), "near": near, "spread_m": metres(spread)})
    }

    fn man_up(&self, team: &str) -> Value {
        let Some(first) = self.kills().next() else {
            return Value::Null;
        };
        if self.r.attacker != team || first.killer_team.as_deref() != Some(team) {
            return Value::Null;
        }
        let exec_s = self
            .exec(team)
            .filter(|e| e.1 >= first.t)
            .map(|e| tenths(e.1 - first.t));
        json!({"exec_s": exec_s, "planted": self.r.plant.is_some()})
    }

    // -- defense --
    fn deep(&self, team: &str) -> Value {
        let Some((_, ex)) = self.exec(opp(team)) else {
            return Value::Null;
        };
        let out: Vec<Value> = self
            .kills()
            .filter(|k| k.victim_team.as_deref() == Some(team) && k.t < *ex)
            .filter(|k| k.cell.as_deref().and_then(|c| self.inp.zone(c)) == Some("attack"))
            .map(|k| {
                json!({"who": self.inp.label(k.victim), "by": self.inp.label(k.killer), "t": k.t, "cell": k.cell,
                    "traded": k.traded, "opening": k.opening})
            })
            .collect();
        json!(out)
    }

    fn stack(&self, team: &str) -> Value {
        let ex = self.exec(opp(team)).map(|e| e.1);
        let mut ours = self.inp.team(team);
        ours.sort_by_key(|&ps| self.inp.lab(ps));
        let (mut evaluable, mut hits, mut seen) = (false, Vec::new(), BTreeSet::new());
        for d in STACK_T0 {
            let t0 = self.r.buy_end + d;
            if t0 + STACK_LEN > self.r.end || ex.is_some_and(|ex| t0 + STACK_LEN > ex - STACK_LEAD) {
                continue;
            }
            if self.alive_team(team, t0).len() >= 2 {
                evaluable = true;
            }
            for (i, &a) in ours.iter().enumerate() {
                for &b in &ours[i + 1..] {
                    if seen.contains(&(a, b)) {
                        continue;
                    }
                    let ok = (t0..=t0 + STACK_LEN).step_by(STACK_STEP as usize).all(|t| {
                        if !(self.life.alive_ps(a, t) && self.life.alive_ps(b, t)) {
                            return false;
                        }
                        let (Some(pa), Some(pb)) = (self.pos(a, t, POS_LAG), self.pos(b, t, POS_LAG)) else {
                            return false;
                        };
                        let dyaw = ((pa.yaw - pb.yaw + 180.0).rem_euclid(360.0) - 180.0).abs();
                        (pa.x - pb.x).hypot(pa.y - pb.y) <= STACK_CM
                            && dyaw <= STACK_DEG
                            && (pa.z - pb.z).abs() < STACK_DZ
                            && pa.sp <= STACK_SPEED
                            && pb.sp <= STACK_SPEED
                    });
                    if ok {
                        seen.insert((a, b));
                        hits.push(json!({"t": t0, "a": self.inp.lab(a), "b": self.inp.lab(b),
                            "cell": self.inp.cell_of(self.pos(a, t0, POS_LAG))}));
                    }
                }
            }
        }
        json!({"evaluable": evaluable, "hits": hits})
    }

    fn anchor(&self, team: &str) -> Value {
        let Some((site, ex)) = self.exec(opp(team)) else {
            return Value::Null;
        };
        let (ex, end) = (*ex, self.r.end);
        let cells = self.inp.site_cells(site);
        // fix 2, B3: measured in the site, measured outside it, or not measurable (no visible position within 1 s,
        // e.g. inside Iso's ultimate): only a measured position outside is "left"
        let at = |ps: i64, t: i64| match self.inp.cell_of(self.pos(ps, t, ANCHOR_LAG)) {
            Some(c) if cells.contains(&c) => Some(true),
            Some(_) => Some(false),
            None => None,
        };
        let inside = |ps: i64, t: i64| at(ps, t) == Some(true);
        let alive = self.alive_team(team, ex);
        let mut anchors: Vec<i64> = alive.iter().copied().filter(|&ps| inside(ps, ex)).collect();
        anchors.sort_by_key(|&ps| self.inp.lab(ps));
        let mut out = Vec::new();
        for &ps in &anchors {
            let (mut stop, mut how) = (end, "round_end");
            if let Some(d) = self
                .kills()
                .filter(|k| k.victim == Some(ps) && k.t > ex && !k.post_round && k.t <= end)
                .map(|k| k.t)
                .min()
            {
                // the first Life death after the execute: a kill death of the round (Life's death events)
                if d < stop {
                    (stop, how) = (d, "died");
                }
            }
            let mut k = 1;
            while ex + 1000 * k < stop {
                match at(ps, ex + 1000 * k) {
                    Some(true) => {}
                    Some(false) => {
                        (stop, how) = (ex + 1000 * k, "left");
                        break;
                    }
                    None => {
                        (stop, how) = (ex + 1000 * k, "unknown");
                        break;
                    }
                }
                k += 1;
            }
            let kills = self
                .kills()
                .filter(|x| x.killer == Some(ps) && ex <= x.t && x.t <= stop)
                .count();
            out.push(json!({"who": self.inp.lab(ps), "held_s": tenths(stop - ex), "how": how, "kills": kills}));
        }
        let mut mate: Option<(String, i64)> = None;
        for &ps in &alive {
            if anchors.contains(&ps) {
                continue;
            }
            let mut k = 1;
            while ex + 1000 * k <= end {
                let t = ex + 1000 * k;
                if self.life.alive_ps(ps, t) && inside(ps, t) {
                    let l = self.inp.lab(ps);
                    if mate.as_ref().is_none_or(|m| t < m.1 || (t == m.1 && l < m.0)) {
                        mate = Some((l, t));
                    }
                    break;
                }
                k += 1;
            }
        }
        json!({"site": site, "n": anchors.len(), "anchors": out,
            "mate": mate.map(|(who, t)| json!({"who": who, "s": tenths(t - ex)}))})
    }

    fn arrivals(&self, team: &str) -> Vec<(i64, String)> {
        self.inp
            .arrivals
            .get(&(self.rn, team.to_owned()))
            .map(|v| v.iter().filter(|(t, who)| self.alive_label(who, *t)).cloned().collect())
            .unwrap_or_default()
    }

    fn retake(&self, team: &str) -> Value {
        let arr = self.arrivals(team);
        let Some(p) = self.r.plant.as_ref().filter(|_| !arr.is_empty()) else {
            return Value::Null;
        };
        let mut vias = Vec::new();
        let mut seen = Vec::new();
        for (t, who) in &arr {
            let ps = self.inp.ps_of(who);
            vias.push(ps.and_then(|ps| self.via(ps, *t, &p.site, true)));
            seen.push(ps.and_then(|ps| self.seen4(ps, *t)));
        }
        let ways = vias
            .iter()
            .all(Option::is_some)
            .then(|| vias.iter().flatten().collect::<BTreeSet<_>>().len());
        json!({"n": arr.len(), "first_s": tenths(arr[0].0 - p.t), "who": arr.iter().map(|a| &a.1).collect::<Vec<_>>(),
            "via": vias, "seen4": seen, "ways": ways})
    }

    // -- both --
    fn first(&self, team: &str) -> Value {
        let Some(k) = self.kills().next() else {
            return Value::Null;
        };
        let mut mate: Option<f64> = None;
        if let (Some(v), Some(vt), Some(p)) = (k.victim, k.victim_team.as_deref(), k.victim_xyz) {
            for ps in self.alive_team(vt, k.t) {
                if ps == v {
                    continue;
                }
                if let Some(q) = self.pos(ps, k.t, POS_LAG) {
                    let d = ((q.x - p[0]).powi(2) + (q.y - p[1]).powi(2) + (q.z - p[2]).powi(2)).sqrt();
                    mate = Some(mate.map_or(d, |m: f64| m.min(d)));
                }
            }
        }
        json!({"t": k.t, "killer": self.inp.label(k.killer), "victim": self.inp.label(k.victim),
            "ours_died": k.victim_team.as_deref() == Some(team), "traded": k.traded, "mate_m": mate.map(metres),
            "cell": k.cell})
    }

    fn ult(&self, team: &str) -> Value {
        let us: Vec<&(i64, i64, Option<i64>)> = self
            .inp
            .ults
            .iter()
            .filter(|u| u.2 == Some(self.rn) && u.0 < self.r.end && self.inp.team_of(u.1) == Some(team))
            .collect();
        let post = us
            .iter()
            .filter(|u| self.r.plant.as_ref().is_some_and(|p| u.0 >= p.t))
            .count();
        json!({"n": us.len(), "post_plant": post, "who": us.iter().map(|u| self.inp.lab(u.1)).collect::<Vec<_>>()})
    }

    fn buy(&self, team: &str) -> Value {
        let get = |t: &str| {
            self.inp
                .rfacts
                .get(&(self.rn, t.to_owned()))
                .and_then(|f| f.buy.clone())
        };
        json!({"ours": get(team), "theirs": get(opp(team))})
    }

    fn timeline(&self, team: &str) -> Value {
        let r = self.r;
        let mut out: Vec<Value> = Vec::new();
        for k in self.kills().filter(|k| k.t <= r.end + KILLS_AFTER_END) {
            out.push(
                json!({"t": k.t, "k": "kill", "a": self.inp.label(k.killer), "b": self.inp.label(k.victim),
                "w": k.weapon, "cell": k.cell}),
            );
        }
        for u in self.inp.util.iter().filter(|u| u.rn == self.rn && u.team == team) {
            out.push(
                json!({"t": u.t, "k": "util", "a": self.inp.lab(u.ps), "kind": u.kind, "ult": u.ult, "cell": u.cell}),
            );
        }
        if let Some(p) = &r.plant {
            out.push(json!({"t": p.t, "k": "plant", "site": p.site, "ours": r.attacker == team}));
        }
        if let Some(d) = r.defuse {
            out.push(json!({"t": d, "k": "defuse", "ours": r.attacker != team}));
        }
        if let Some((site, _)) = self.exec(team) {
            for x in self.entrants(team) {
                out.push(json!({"t": x.t, "k": "entry", "a": x.player, "n": x.order, "site": site}));
            }
        }
        for (i, (t, who)) in self.arrivals(team).iter().enumerate() {
            out.push(json!({"t": t, "k": "arrival", "a": who, "n": i + 1}));
        }
        for x in self.left_early(team) {
            out.push(json!({"t": x.t, "k": "left", "a": x.who, "from": x.from, "to": x.to}));
        }
        if let Some((label, lanes)) = self.formation(team, SETUP_S) {
            out.push(json!({"t": r.buy_end + 1000 * SETUP_S, "k": "setup15", "label": label, "lanes": lanes}));
        }
        for x in &mut out {
            let t = x["t"].as_i64().unwrap_or_default();
            x["seek"] = json!(seekable(t, r.buy_end, r.end));
        }
        let mut keyed: Vec<(i64, String, String, Value)> = out
            .into_iter()
            .map(|x| {
                (
                    x["t"].as_i64().unwrap_or_default(),
                    x["k"].as_str().unwrap_or_default().to_owned(),
                    canonical(&x),
                    x,
                )
            })
            .collect();
        keyed.sort_by(|a, b| (a.0, &a.1, &a.2).cmp(&(b.0, &b.1, &b.2)));
        json!(keyed.into_iter().map(|k| k.3).collect::<Vec<_>>())
    }

    /// The registry's K9 clutch (Life): the first kill that leaves the victim's team with one player, per team.
    fn clutch(&self, team: &str) -> bool {
        let mut order: Vec<&Kill> = self.kills().filter(|k| !k.post_round && k.t <= self.r.end).collect();
        order.sort_by_key(|k| (k.t, k.id));
        let mut done: Vec<&str> = Vec::new();
        for k in order {
            let Some(vt) = k.victim_team.as_deref() else { continue };
            if done.contains(&vt) || self.alive_team(vt, k.t).len() != 1 {
                continue;
            }
            done.push(vt);
            if vt == team && !self.alive_team(opp(team), k.t).is_empty() {
                return true;
            }
        }
        false
    }

    fn row(&self, team: &str) -> Value {
        let attack = self.r.attacker == team;
        let mut x = json!({"r": self.rn + 1, "side": if attack { "attack" } else { "defense" }});
        if attack {
            let timing = self.timing(team);
            let (entry, why) = self.entry(team);
            x["util_order"] = self.util_order(team, &timing["entry_t"]);
            x["timing"] = timing;
            x["entry"] = entry;
            x["entry_none"] = why;
            x["coverage"] = self.coverage(team, &COVER_KINDS);
            x["spread30"] = self.spread30(team);
            x["decision"] = self.decision(team);
            x["lurk"] = self.lurk(team);
            x["post_plant"] = self.post_plant(team);
            x["man_up"] = self.man_up(team);
        } else {
            let f = self
                .inp
                .rfacts
                .get(&(self.rn, team.to_owned()))
                .cloned()
                .unwrap_or_default();
            x["def"] = json!({"opp_site": self.exec(opp(team)).map(|e| &e.0), "util": f.def_util});
            x["deep"] = self.deep(team);
            x["stack"] = self.stack(team);
            let (at15, empty15) = self.setup15(team);
            x["empty15"] = json!(empty15);
            x["at15"] = at15;
            x["anchor"] = self.anchor(team);
            x["retake"] = self.retake(team);
        }
        x["first"] = self.first(team);
        x["ult"] = self.ult(team);
        x["buy"] = self.buy(team);
        x["timeline"] = self.timeline(team);
        x
    }
}

/// One team's round: its row, whether the round was a clutch for it (K9), and its formation at 15 s.
pub type RoundOut = (Value, bool, i64, Option<String>);

/// The rows of one round for both teams: (team, row, clutch, formation at 15 s).
pub fn round_rows(inp: &Inputs, rn: i64, mv: &Moves, life: &Life) -> Vec<(String, Value, bool, Option<String>)> {
    let ctx = Ctx {
        inp,
        rn,
        r: &inp.rounds[&rn],
        mv,
        life,
    };
    ["Blue", "Red"]
        .iter()
        .map(|t| (t.to_string(), ctx.row(t), ctx.clutch(t), ctx.formation(t, SETUP_S).map(|f| f.0)))
        .collect()
}

/// The match row of one team from its round rows (with the round's clutch flags and 15 s formations).
pub fn match_row(inp: &Inputs, team: &str, rows: &[RoundOut]) -> Value {
    let mut tm: BTreeMap<&str, i64> = ["exec", "tight", "early", "dry", "self_only", "exec_only"]
        .iter()
        .map(|k| (*k, 0))
        .collect();
    let (mut deep_n, mut deep_tr, mut stack_r) = (0, 0, 0);
    for (x, _, _, _) in rows {
        if x["side"] == "attack" && x["timing"]["cls"] != "none" {
            *tm.get_mut("exec").unwrap() += 1;
            if let Some(c) = x["timing"]["cls"].as_str().and_then(|c| tm.get_mut(c)) {
                *c += 1;
            }
        }
        if x["side"] == "defense" {
            for d in x["deep"].as_array().into_iter().flatten() {
                deep_n += 1;
                deep_tr += i64::from(d["traded"] == true);
            }
            stack_r += i64::from(x["stack"]["hits"].as_array().is_some_and(|h| !h.is_empty()));
        }
    }
    let mut forms: BTreeMap<&str, i64> = BTreeMap::new();
    let mut seq: Vec<&str> = Vec::new();
    let mut best: (i64, Option<&str>) = (0, None);
    let mut run = 0;
    let mut n_def = 0;
    for (x, _, _, f15) in rows {
        if x["side"] != "defense" {
            continue;
        }
        n_def += 1;
        let Some(f) = f15 else {
            continue;
        };
        *forms.entry(f).or_default() += 1;
        run = if seq.last() == Some(&f.as_str()) { run + 1 } else { 1 };
        seq.push(f);
        if run > best.0 {
            best = (run, Some(f));
        }
    }
    let top = forms.iter().max_by(|a, b| a.1.cmp(b.1).then(b.0.cmp(a.0)));
    let clutch: Vec<&RoundOut> = rows.iter().filter(|r| r.1).collect();
    let won = clutch
        .iter()
        .filter(|r| inp.rounds[&r.2].winner.as_deref() == Some(team))
        .count();
    let counted: i64 = rows.iter().map(|r| r.0["ult"]["n"].as_i64().unwrap_or_default()).sum();
    let raw = inp.ults.iter().filter(|u| inp.team_of(u.1) == Some(team)).count() as i64;
    json!({"r": 0, "side": "match", "timing": tm, "deep": {"n": deep_n, "traded": deep_tr}, "stack_rounds": stack_r,
        "formations": {"n_def": n_def, "top": top.map(|t| t.0), "top_n": top.map_or(0, |t| *t.1),
            "run": best.0, "run_label": best.1},
        "clutch": {"n": clutch.len(), "won": won}, "ult": {"n": counted, "after_end": raw - counted}})
}

/// Every row of the match: (team, round, row), round 0 = match row, both teams. `moves(rn)` gives a round's movement.
pub fn all_rows(
    inp: &Inputs,
    mut moves: impl FnMut(i64) -> Result<Moves>,
    cancel: &CancelToken,
) -> Result<Vec<(String, i64, Value)>> {
    let mut per: BTreeMap<String, Vec<RoundOut>> = BTreeMap::new();
    for &rn in inp.rounds.keys() {
        cancel.check()?;
        let mv = moves(rn)?;
        let life = inp.life(rn);
        for (team, row, clutch, f15) in round_rows(inp, rn, &mv, &life) {
            per.entry(team).or_default().push((row, clutch, rn, f15));
        }
    }
    let mut out = Vec::new();
    for (team, rows) in per {
        out.push((team.clone(), 0, match_row(inp, &team, &rows)));
        for (row, _, rn, _) in rows {
            out.push((team.clone(), rn + 1, row));
        }
    }
    Ok(out)
}

// ---- loading (import connection, before compact) ---------------------------------------------------------------------
fn list<T>(con: &Connection, sql: &str, row: impl Fn(&duckdb::Row<'_>) -> duckdb::Result<T>) -> Result<Vec<T>> {
    let mut st = con.prepare(sql)?;
    let v = st.query_map([], |r| row(r))?.collect::<duckdb::Result<Vec<_>>>()?;
    Ok(v)
}

/// The level inputs of the import (all but movement).
pub fn load(con: &Connection) -> Result<Inputs> {
    let mut inp = Inputs {
        players: list(
            con,
            "SELECT player_state, team, agent_en FROM players ORDER BY player_state",
            |r| {
                let (team, agent): (String, String) = (r.get(1)?, r.get(2)?);
                Ok(Player {
                    ps: r.get(0)?,
                    label: format!("{team} {agent}"),
                    team,
                    agent,
                })
            },
        )?,
        ..Inputs::default()
    };
    let plants: HashMap<i64, Plant> = list(
        con,
        "SELECT round_number, plant_ms, plant_site, x, y FROM round_plants WHERE NOT after_round_end",
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                Plant {
                    t: r.get(1)?,
                    site: r.get(2)?,
                    x: r.get(3)?,
                    y: r.get(4)?,
                },
            ))
        },
    )?
    .into_iter()
    .collect();
    for (n, start, next, buy_end, end, attacker, winner, defuse) in list(
        con,
        "SELECT round_number, start_ms, next_start_ms, buy_end_ms, end_ms, attacker_team, winning_team, defuse_ms
         FROM rounds ORDER BY round_number",
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get::<_, String>(5)?,
                r.get(6)?,
                r.get(7)?,
            ))
        },
    )? {
        let plant = plants.get(&n).cloned();
        inp.rounds.insert(
            n,
            RoundIn {
                start,
                next_start: next,
                buy_end,
                end,
                attacker,
                winner,
                defuse,
                plant,
            },
        );
    }
    inp.callouts = list(
        con,
        "SELECT m.super_region, m.region_en, m.x, m.y, coalesce(z.zone, '') FROM map_callouts m
         LEFT JOIN callout_zones z USING (callout_id) ORDER BY m.callout_id",
        |r| {
            let (lane, region): (String, String) = (r.get(0)?, r.get(1)?);
            Ok(Callout {
                cell: format!("{lane}/{region}"),
                lane,
                x: r.get(2)?,
                y: r.get(3)?,
                zone: r.get(4)?,
            })
        },
    )?;
    inp.kills = list(
        con,
        "SELECT kill_id, round_number, time_ms, killer, killer_team, victim, victim_team, weapon_en, traded, opening,
                post_round, victim_x, victim_y, victim_z, cell
         FROM levels_kills ORDER BY time_ms, kill_id",
        |r| {
            let xyz: (Option<f64>, Option<f64>, Option<f64>) = (r.get(11)?, r.get(12)?, r.get(13)?);
            Ok(Kill {
                id: r.get(0)?,
                rn: r.get(1)?,
                t: r.get(2)?,
                killer: r.get(3)?,
                killer_team: r.get(4)?,
                victim: r.get(5)?,
                victim_team: r.get(6)?,
                weapon: r.get(7)?,
                traded: r.get(8)?,
                opening: r.get(9)?,
                post_round: r.get(10)?,
                victim_xyz: match xyz {
                    (Some(x), Some(y), Some(z)) => Some([x, y, z]),
                    _ => None,
                },
                cell: r.get(14)?,
            })
        },
    )?;
    inp.util = list(
        con,
        "SELECT u.round_number, u.time_ms, u.effect_ms, u.player_state, u.team, u.kind, u.ult, u.cell, u.lane,
                p.team || ' ' || p.agent_en AS label
         FROM levels_utility u JOIN players p USING (player_state)
         ORDER BY u.time_ms, label, u.kind",
        |r| {
            Ok(Util {
                rn: r.get(0)?,
                t: r.get(1)?,
                effect: r.get(2)?,
                ps: r.get(3)?,
                team: r.get(4)?,
                kind: r.get(5)?,
                ult: r.get(6)?,
                cell: r.get(7)?,
                lane: r.get(8)?,
            })
        },
    )?;
    for (rn, team, site, ex) in list(
        con,
        "SELECT round_number, team, site, exec_ms FROM team_exec_facts WHERE exec_ms IS NOT NULL AND site IS NOT NULL",
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
            ))
        },
    )? {
        inp.exec.insert((rn, team), (site, ex));
    }
    for (rn, team, e) in list(
        con,
        "SELECT round_number, team, entry_order, player, pre_in, entry_ms FROM team_entrants
         ORDER BY round_number, team, entry_order NULLS LAST, player",
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                Entrant {
                    order: r.get(2)?,
                    player: r.get(3)?,
                    pre_in: r.get(4)?,
                    t: r.get(5)?,
                },
            ))
        },
    )? {
        inp.entrants.entry((rn, team)).or_default().push(e);
    }
    for (rn, team, f) in list(
        con,
        "SELECT round_number, team, def_util, buy_label FROM team_round_facts",
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                RoundFacts {
                    def_util: r.get(2)?,
                    buy: r.get(3)?,
                },
            ))
        },
    )? {
        inp.rfacts.insert((rn, team), f);
    }
    for (rn, team, t, who) in list(
        con,
        "SELECT round_number, team, arrival_ms, player FROM team_retake_arrivals ORDER BY round_number, team, arrival_order",
        |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?)),
    )? {
        inp.arrivals.entry((rn, team)).or_default().push((t, who));
    }
    inp.active = list(
        con,
        "SELECT round_number, team, lane, time_ms, on_t, off_t FROM levels_active ORDER BY round_number, time_ms",
        |r| {
            Ok(Active {
                rn: r.get(0)?,
                team: r.get(1)?,
                lane: r.get(2)?,
                t: r.get(3)?,
                on: r.get(4)?,
                off: r.get(5)?,
            })
        },
    )?;
    inp.ults = list(
        con,
        "SELECT time_ms, player_state, round_number FROM player_ult_casts ORDER BY time_ms, player_state",
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    inp.spans = list(
        con,
        "SELECT player_state, alive_from, alive_until FROM player_alive_spans ORDER BY player_state, alive_from",
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(inp)
}

/// The movement of one round window [start, end + 3 s] (positions never leave this module). Read as Arrow batches
/// (one columnar fetch instead of a per-row read, PERF-1); the casts pin the column types, and a NULL fails like the
/// row reader did.
pub fn load_moves(con: &Connection, r: &RoundIn) -> Result<Moves> {
    use duckdb::arrow::array::{Array, Float64Array, Int64Array};
    let mut st = con.prepare(
        "SELECT player_state::BIGINT, time_ms::BIGINT, pos_x::DOUBLE, pos_y::DOUBLE, pos_z::DOUBLE, yaw::DOUBLE,
                speed_h::DOUBLE FROM player_movement
         WHERE time_ms >= ? AND time_ms <= ? ORDER BY player_state, time_ms",
    )?;
    let bad = || EngineError::new(ErrorKind::PipelineFailed, "player_movement column");
    let mut out = Moves::default();
    for b in st.query_arrow(params![r.start, r.end + KILLS_AFTER_END])? {
        if (0..7).any(|k| b.column(k).null_count() > 0) {
            return Err(bad());
        }
        let int = |k: usize| b.column(k).as_any().downcast_ref::<Int64Array>().ok_or_else(bad);
        let flt = |k: usize| b.column(k).as_any().downcast_ref::<Float64Array>().ok_or_else(bad);
        let (ps, t) = (int(0)?, int(1)?);
        let (x, y, z, yaw, sp) = (flt(2)?, flt(3)?, flt(4)?, flt(5)?, flt(6)?);
        for i in 0..b.num_rows() {
            out.0.entry(ps.value(i)).or_default().push(Sample {
                t: t.value(i),
                x: x.value(i),
                y: y.value(i),
                z: z.value(i),
                yaw: yaw.value(i),
                sp: sp.value(i),
            });
        }
    }
    Ok(out)
}

/// The levels step of one import, ready to run on its own connection to the import's database (PERF-1: the App
/// runs it next to the scenes and round replay steps, which write other tables). It reads the three levels inputs
/// and the fact tables, and writes only `team_levels`.
pub struct LevelsJob {
    con: Connection,
    validator: Validator,
}

impl LevelsJob {
    /// Compute, validate (R10a: a reject fails the import, nothing is stored) and write every `team_levels` row in
    /// one transaction. The connection is closed when this returns, before the caller compacts the analysis.
    pub fn run(self, cancel: &CancelToken) -> Result<()> {
        cancel.check()?;
        let con = &self.con;
        let guard = InterruptGuard::new(con, cancel);
        let result = (|| -> Result<()> {
            let inp = load(con)?;
            let rows = all_rows(&inp, |rn| load_moves(con, &inp.rounds[&rn]), cancel)?;
            store(con, &self.validator, rows)
        })();
        drop(guard);
        cancel.check()?;
        result
    }
}

// ---- storage ----------------------------------------------------------------------------------------------------------
/// One stored row as read back, version first.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredLevel {
    pub team: String,
    pub round: i64,
    pub v: Option<i64>,
    pub json: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum StoredLevels {
    Rows(Vec<StoredLevel>),
    /// No table, or a layout this build does not know.
    Missing,
}

fn write(con: &Connection, rows: &[(String, i64, String)]) -> Result<()> {
    con.execute_batch("BEGIN TRANSACTION")?;
    let result = (|| -> Result<()> {
        con.execute_batch("DELETE FROM team_levels")?;
        let mut insert = con.prepare("INSERT INTO team_levels VALUES (?, ?, ?, ?, ?)")?;
        for (team, round, json) in rows {
            insert.execute(params![LEVELS_V, team, round, json, RULES_V])?;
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

/// R10a: every row passes the whitelist before any is written; one reject fails the import and stores nothing.
fn store(con: &Connection, validator: &Validator, rows: Vec<(String, i64, Value)>) -> Result<()> {
    let mut out = Vec::with_capacity(rows.len());
    for (team, round, row) in rows {
        let json = canonical(&row);
        validator
            .row(&row, &json)
            .map_err(|e| EngineError::new(ErrorKind::PipelineFailed, format!("team_levels whitelist: {e}")))?;
        out.push((team, round, json));
    }
    write(con, &out)
}

fn read(con: &Connection, team: &str) -> Result<StoredLevels> {
    let n: i64 = con.query_row(
        "SELECT count(*) FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = 'team_levels'
         AND ((column_name = 'v' AND data_type = 'INTEGER') OR (column_name = 'team' AND data_type = 'VARCHAR')
              OR (column_name = 'round' AND data_type = 'INTEGER'))",
        [],
        |r| r.get(0),
    )?;
    if n != 3 {
        return Ok(StoredLevels::Missing);
    }
    let mut st =
        con.prepare("SELECT team, round::BIGINT, v::BIGINT FROM team_levels WHERE team = ? ORDER BY round, rowid")?;
    let keys: Vec<(String, i64, Option<i64>)> = st
        .query_map([team], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        .collect::<duckdb::Result<_>>()?;
    let mut out = Vec::new();
    for (team, round, v) in keys {
        let json = if v == Some(LEVELS_V) {
            con.query_row(
                "SELECT row_json FROM team_levels WHERE team = ? AND round = ? AND v = ? LIMIT 1",
                params![team, round, LEVELS_V],
                |r| r.get::<_, Option<String>>(0),
            )?
        } else {
            None
        };
        out.push(StoredLevel { team, round, v, json });
    }
    Ok(StoredLevels::Rows(out))
}

/// Whether this import's map has the tactics facts the levels read (`tactic_meta.supported`).
fn supported(con: &Connection) -> Result<bool> {
    let ok: Option<bool> = con
        .query_row(
            "SELECT bool_and(supported IS TRUE) AND count(*) = 1 FROM tactic_meta",
            [],
            |r| r.get(0),
        )
        .unwrap_or(Some(false));
    Ok(ok == Some(true))
}

/// What `build_levels` did for this import, kept in memory with the analysis: the read-back whitelist (R10b) needs
/// the map's cells and lanes after `compact()` has dropped `map_callouts` (names only, no positions).
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Built {
    /// `build_levels` has not run (an import path without the levels step).
    #[default]
    No,
    /// The map has no tactics facts; nothing was stored.
    Unsupported,
    Yes {
        cells: Vec<String>,
        lanes: Vec<String>,
        /// The map codename (the response's `map`, fix 2 B2).
        map: Option<String>,
    },
}

impl Analysis {
    /// The map's cells and lanes: from `map_callouts` while it exists (import), else what `build_levels` kept.
    fn levels_vocab(&self) -> (Vec<String>, Vec<String>) {
        let cells = list(
            &self.con,
            "SELECT super_region || '/' || region_en FROM map_callouts",
            |r| r.get::<_, String>(0),
        );
        let lanes = list(&self.con, "SELECT DISTINCT super_region FROM map_callouts", |r| {
            r.get::<_, String>(0)
        });
        match (cells, lanes, &self.levels_built) {
            (Ok(c), Ok(l), _) => (c, l),
            (_, _, Built::Yes { cells, lanes, .. }) => (cells.clone(), lanes.clone()),
            _ => (Vec::new(), Vec::new()),
        }
    }

    /// The import's map codename: from `match` while it exists (import), else what `build_levels` kept.
    pub fn levels_map(&self) -> Option<String> {
        self.con
            .query_row("SELECT map_codename FROM match", [], |r| r.get::<_, String>(0))
            .ok()
            .or_else(|| match &self.levels_built {
                Built::Yes { map, .. } => map.clone(),
                _ => None,
            })
    }

    /// Whether `build_levels` ran and found a supported map (`None`: it did not run).
    pub fn levels_supported(&self) -> Option<bool> {
        match self.levels_built {
            Built::No => None,
            Built::Unsupported => Some(false),
            Built::Yes { .. } => Some(true),
        }
    }

    /// The whitelist of this import: its agent labels, cells and lanes, and its accounts (in memory only).
    pub fn levels_validator(&self) -> Result<Validator> {
        let labels = list(&self.con, "SELECT team || ' ' || agent_en FROM players", |r| {
            r.get::<_, String>(0)
        })?;
        let (cells, lanes) = self.levels_vocab();
        let accounts: Vec<String> = self
            .identities
            .iter()
            .map(|p| p.account.local_settings_value().to_owned())
            .collect();
        Ok(Validator::new(SCHEMA, labels, cells, lanes, &accounts)?.with_map(self.levels_map()))
    }

    /// TD-2 at import: compute, validate (R10a: a reject fails the import, nothing is stored) and write every
    /// `team_levels` row in one transaction. An unsupported map stores nothing (the reader says so).
    pub fn build_levels(&mut self, cancel: &CancelToken) -> Result<()> {
        cancel.check()?;
        if let Some(job) = self.levels_prepare()? {
            job.run(cancel)?;
            self.levels_finish();
        }
        Ok(())
    }

    /// The first part of `build_levels`: the levels job on a second connection to this import's database, or None
    /// for an unsupported map (recorded as such; nothing to run). Run the job, then call `levels_finish`.
    pub fn levels_prepare(&mut self) -> Result<Option<LevelsJob>> {
        self.levels_built = Built::No;
        if !supported(&self.con)? {
            self.levels_built = Built::Unsupported;
            return Ok(None);
        }
        Ok(Some(LevelsJob {
            con: self.con.try_clone()?,
            validator: self.levels_validator()?,
        }))
    }

    /// The last part of `build_levels`, after the job returned Ok: record what the stored rows are built from.
    pub fn levels_finish(&mut self) {
        let (cells, lanes) = self.levels_vocab();
        let map = self.levels_map();
        self.levels_built = Built::Yes { cells, lanes, map };
    }

    /// The stored level rows of one team, version first (R10b: the reader validates them again).
    pub fn levels_rows(&self, team: &str) -> Result<StoredLevels> {
        read(&self.con, team)
    }

    /// The bytes `team_levels` stores for this import (row JSON + team + 12 B per row).
    pub fn levels_bytes(&self) -> Result<i64> {
        Ok(self.con.query_row(
            "SELECT coalesce(sum(strlen(row_json) + strlen(team)) + 12 * count(*), 0)::BIGINT FROM team_levels",
            [],
            |r| r.get(0),
        )?)
    }
}
