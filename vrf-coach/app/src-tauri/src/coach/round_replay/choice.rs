//! The right pane: one view per TA-1 bad unit of the round, best first, with M4 / S17 validation and the cue and
//! text fallbacks (docs/ROUND_REPLAY.md B.1-B.4, H2-H4). Reference: research/ai2/round_replay_proto.py `candidates`,
//! `sim_ok`, `s17`, `timing_cue`, `text_facts`, `build_rotate`, `sim_meta`, `stored_view`.
use super::super::{items, string};
use super::view::{truthy, View};
use demo_coach_engine::{
    schematics::Kind,
    timeline::{
        decimals, Class, EventKind, Evidence, ExecLane, RotateBuilt, RotateStage, SceneEvidence, SceneOutcome,
        SimFacts, Timeline, COUNTED,
    },
};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

const RETAKE_MIN_DELAY_MS: i64 = 1000;
const RETAKE_TOGETHER_MS: i64 = 1000;
const TRADE_GAIN_M: f64 = 2.0;
const SIM_SPAN_MAX_MS: i64 = 60_000;
const CHAIN_WINDOW_MS: i64 = 3000;
const CUE_TAIL_MS: i64 = 6000;

#[derive(Clone, Copy)]
pub(super) enum Built<'a> {
    Scene(&'a Evidence),
    Rotate(&'a RotateBuilt),
}

impl<'a> Built<'a> {
    pub fn evidence(self) -> &'a Evidence {
        match self {
            Self::Scene(e) => e,
            Self::Rotate(r) => &r.evidence,
        }
    }
}

pub(super) struct Cand<'a> {
    pub p: String,
    pub state: &'static str,
    pub cue: Option<&'static str>,
    pub cuedata: Option<Map<String, Value>>,
    pub why: Option<String>,
    pub anchor: Option<String>,
    pub f: Map<String, Value>,
    pub scene_kind: Option<&'static str>,
    /// The TA-2a scene, only when it was built (drawn).
    pub sc: Option<&'a SceneEvidence>,
    pub b: Option<Built<'a>>,
    /// The rotate hold's facts (who, from, to, left, arr, seen, exec, site) and its departure event.
    pub rotate: Option<(Map<String, Value>, String)>,
    pub rank: (u8, u8, usize),
}

/// What the pane choice reads about one team (assessment, catalog, TA-2a units).
pub(super) struct TeamInputs<'a> {
    pub timeline: &'a Timeline,
    /// principle -> (verdict, place) of the M1 assessment.
    pub items: &'a [(String, Value)],
    pub catalog: &'a [String],
    /// (kind, round) of the team's TA-2a candidates.
    pub ta2a: &'a BTreeSet<(&'static str, i64)>,
}

pub(super) fn validate_script(sim: &SimFacts, buy_end: i64, end: i64, alive: &[bool]) -> bool {
    let d = sim.diverge;
    if !(buy_end <= d && d < end) {
        return false;
    }
    if sim.t0 > d || sim.t1 < d || sim.t1 - d > SIM_SPAN_MAX_MS {
        return false;
    }
    sim.edits.iter().enumerate().all(|(i, e)| {
        d <= e.hold && e.hold <= e.until && e.go.is_none_or(|g| g >= e.hold) && alive.get(i).copied().unwrap_or(false)
    })
}

/// S17 result: (ok, fail code, trade gain).
type S17 = (bool, &'static str, Option<f64>);

/// A simulation is offered only if every S10-S16 row passed, its claim and prerequisites are valid in this view, the
/// kill marker resolves (ruling 7), the script passes M4 and the time map changes the failed TA-1 fact (S17).
fn sim_ok(
    v: &mut View<'_>,
    ev: &Evidence,
    km: Option<usize>,
    alive: &[bool],
    anchors: &[Option<String>],
    s17: impl FnOnce(&View<'_>) -> S17,
) -> Result<Option<f64>, String> {
    if !ev.checks_ok {
        return Err("check_failed".into());
    }
    if anchors.is_empty() || !v.claim_ok(anchors) {
        return Err("anchor_rejected".into());
    }
    if let Some(km) = km {
        v.check("KM", Class::INV, km == 1);
        if km != 1 {
            return Err("kill_marker".into());
        }
    }
    let Some(sim) = ev.sim.as_ref() else {
        return Err("script_invalid".into());
    };
    let ok = validate_script(sim, v.tl.buy_end, v.tl.end, alive);
    v.check("M4", Class::INV, ok);
    if !ok {
        return Err("script_invalid".into());
    }
    let (ok, code, gain) = s17(v);
    v.check("S17", Class::SV, ok);
    if !ok {
        return Err(if code.is_empty() { "no_time_change" } else { code }.into());
    }
    Ok(gain)
}

#[cfg(test)]
thread_local! {
    /// Fixture control only (C2): the round-7 S17 rule, where the replay stream alone was enough.
    pub(super) static STREAM_ONLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn stream_only() -> bool {
    #[cfg(test)]
    return STREAM_ONLY.with(|x| x.get());
    #[cfg(not(test))]
    false
}

fn corrected_arrival(e: &demo_coach_engine::timeline::EditFacts) -> i64 {
    e.go.unwrap_or(e.hold) + (e.until - e.hold)
}

pub(super) fn s17_retake(v: &View<'_>, sim: &SimFacts) -> S17 {
    let Some(first) = sim.edits.iter().min_by_key(|e| e.until) else {
        return (false, "no_time_change", None);
    };
    let delay = first.go.map_or(0, |g| g - first.hold);
    if delay < RETAKE_MIN_DELAY_MS {
        return (false, "no_time_change", None);
    }
    let rf = v.tl.retake.iter().find(|x| x.team == v.team);
    let failed_alone = rf.is_some_and(|x| x.first_alone == Some(true));
    let failed_util = rf.is_some_and(|x| x.util_before == Some(false));
    if failed_util {
        let tl = v.tl;
        let site = rf.and_then(|x| x.site.as_deref());
        let first_arr = sim.edits.iter().map(corrected_arrival).min().unwrap_or_default();
        let qual = tl.plant.is_some_and(|plant| {
            tl.util.iter().any(|u| {
                u.team.as_deref() == Some(v.team)
                    && u.lane.as_deref() == site
                    && COUNTED.contains(&u.kind.as_str())
                    && plant <= u.t
                    && u.t <= first_arr
                    && u.t < tl.end
                    && v.claim(&format!("util:{}", u.seq))
                    && (u.witnessed || stream_only())
            })
        });
        return if qual { (true, "", None) } else { (false, "no_util_change", None) };
    }
    if failed_alone {
        let mut arr: Vec<i64> = sim.edits.iter().map(corrected_arrival).collect();
        arr.sort_unstable();
        if arr.len() < 2 || arr[1] - arr[0] > RETAKE_TOGETHER_MS {
            return (false, "no_time_change", None);
        }
        return (true, "", None);
    }
    (false, "no_time_change", None)
}

fn s17_exec(sim: &SimFacts, ring: bool) -> S17 {
    let delay = sim.edits.first().and_then(|e| e.go.map(|g| g - e.hold)).unwrap_or(0);
    let ok = delay > 0 && ring;
    (ok, if ok { "" } else { "no_time_change" }, None)
}

fn s17_trade(sc: &SceneEvidence) -> S17 {
    let Some((Some(z), actual)) = sc.trade.map(|t| (t.held_m, t.actual_m)) else {
        return (false, "no_time_change", None);
    };
    let Some(actual) = actual else {
        return (false, "no_time_change", None);
    };
    let ok = z <= actual - TRADE_GAIN_M;
    (ok, if ok { "" } else { "no_time_change" }, Some(actual - z))
}

fn s17_rotate(rb: &RotateBuilt, from: Option<&str>) -> S17 {
    let lane_ok = |ln: &Option<String>| ln.as_deref().is_some_and(|l| !l.is_empty() && Some(l) != from);
    let ok = match &rb.at_exec {
        ExecLane::Frame(ln) | ExecLane::Death(ln) => lane_ok(ln),
        ExecLane::AliveUnknown | ExecLane::DeathUnknown => false,
    };
    (ok, if ok { "" } else { "no_time_change" }, None)
}

/// A timing cue validated on its own via `claim_ok`: entry + exec are valid in this view, the entrant is drawable at
/// the entry (star only then), and the band is clamped to the live round.
fn timing_cue(v: &mut View<'_>, pid: &str, missing: Option<&[&str]>, star_to: Option<i64>) -> Option<Map<String, Value>> {
    let r = v.r();
    let en = v.ev(&format!("entry:{r}"))?;
    if !v.claim(&en.id) {
        return None;
    }
    let e = en.t;
    let flash = pid == "entry_flash_timing";
    let (lo, hi) = if flash { (e - 2000, e + 1000) } else { (e - CHAIN_WINDOW_MS, e) };
    let band = [lo.max(v.tl.buy_end), hi.min(v.tl.end)];
    let star = v.tl.entry_drawable && (flash || missing.is_some_and(|m| m.contains(&"flash")));
    v.check("C", Class::INV, band[0] < band[1]);
    let mut out = Map::new();
    out.insert("band".into(), json!(band));
    out.insert("clamped".into(), json!(band != [lo, hi]));
    out.insert("entrant".into(), json!(en.actors.first()));
    out.insert("entry".into(), json!(e));
    out.insert("star".into(), json!(star));
    out.insert("anchor".into(), json!(en.id));
    if let (true, Some(to)) = (star, star_to) {
        out.insert("star_to".into(), json!(to));
    }
    (band[0] < band[1]).then_some(out)
}

/// Language-independent facts a text pane needs, from the coach DTO round. A fact taken from the DTO execute is
/// stored only if the registry execute (and entry) is valid in this view (ruling 10, gap 9); one taken from the
/// retake arrivals only if every arrival claim is (fix F1).
fn text_facts(pid: &str, v: &View<'_>) -> Map<String, Value> {
    let (dto, r) = (v.dto, v.r());
    let mut f = Map::new();
    let or_empty = |x: &Value| if truthy(x) { x.clone() } else { json!({}) };
    match pid {
        "econ_buy_together" => {
            f.insert("buy".into(), dto["buy"]["us"].clone());
        }
        "def_setup_cover" => {
            let d = or_empty(&dto["def"]);
            let lanes = if truthy(&d["empty15"]) { d["empty15"].clone() } else { json!([]) };
            f.insert("lanes".into(), lanes);
        }
        "retake_together" => {
            // fix F1: the people, the times, the order and first_alone come from the arrivals: stored only while every
            // arrival claim holds in this view (fewer facts otherwise; the candidate stays)
            let rt = or_empty(&dto["retake"]);
            let alive = rt.get("alive").cloned().unwrap_or(json!(0));
            f.insert("alive".into(), alive);
            f.insert("util_before".into(), rt.get("util_before").cloned().unwrap_or(Value::Null));
            if v.arrivals_ok() {
                let arrivals: Vec<Value> = items(&rt["arrivals"])
                    .iter()
                    .map(|a| json!([v.eng_label(string(&a["who"])), a["t"]]))
                    .collect();
                f.insert("arrivals".into(), json!(arrivals));
                let alone = truthy(&rt["first_alone"]);
                if !alone || v.claim("arrival:1") {
                    f.insert("first_alone".into(), json!(alone));
                }
            }
        }
        "exec_chain_tight" => {
            let ok = v.claim(&format!("entry:{r}"));
            let x = or_empty(&dto["exec"]);
            let en = or_empty(&x["entry"]);
            let val = if ok { en.get("support_last_s").cloned().unwrap_or(Value::Null) } else { Value::Null };
            f.insert("support_last_s".into(), val);
        }
        "entry_not_dry" => {
            let ok = v.claim(&format!("exec:{r}"));
            let x = or_empty(&dto["exec"]);
            let val = if ok { x.get("site").cloned().unwrap_or(Value::Null) } else { Value::Null };
            f.insert("site".into(), val);
        }
        _ => {}
    }
    f
}

/// H3: the departure hold as one conditional example: the first flagged departure that passes every eligibility
/// check and the final M4 / S17 gate.
pub(super) fn rotate<'a>(v: &mut View<'a>) -> Result<(&'a RotateBuilt, Map<String, Value>, String), String> {
    let r = v.r();
    let tl = v.tl;
    let Some(ex) = v.ev(&format!("exec:{r}")).filter(|e| v.claim(&e.id)) else {
        return Err("rotate:no_guarded_exec".into());
    };
    if ex.f.team.as_deref() == Some(v.team) {
        return Err("rotate:not_defending".into());
    }
    let mut notes: Vec<String> = Vec::new();
    for at in &tl.rotate {
        let Some(e) = v.ev(&at.event) else { continue };
        if !v.claim(&e.id) {
            notes.push("departure_rejected".into());
            continue;
        }
        let rb = match &at.stage {
            RotateStage::Built(rb) => rb.as_ref(),
            other => {
                notes.push(other.note().unwrap_or("no_frame").into());
                continue;
            }
        };
        let from = e.f.from.clone();
        let res = sim_ok(
            v,
            &rb.evidence,
            rb.evidence.marks.iter().any(|m| m.at == "kill").then_some(0),
            &[rb.alive_at_hold],
            &[Some(e.id.clone()), Some(ex.id.clone())],
            |_| s17_rotate(rb, from.as_deref()),
        );
        if let Err(why) = res {
            notes.push(why);
            continue;
        }
        let mut info = Map::new();
        info.insert("who".into(), json!(e.actors.first()));
        info.insert("from".into(), json!(e.f.from));
        info.insert("to".into(), json!(e.f.to));
        info.insert("left".into(), json!(e.t));
        info.insert("arr".into(), json!(e.f.arr));
        info.insert("seen".into(), json!(e.f.seen));
        info.insert("exec".into(), json!(ex.t));
        info.insert("site".into(), json!(ex.f.site));
        return Ok((rb, info, e.id.clone()));
    }
    Err(format!("rotate:{}", notes.first().map_or("no_candidate", String::as_str)))
}

fn state_rank(s: &str) -> u8 {
    match s {
        "sim" => 0,
        "cue" => 1,
        _ => 2,
    }
}

fn place_rank(p: &Value) -> u8 {
    match p.as_str() {
        Some("card") => 0,
        Some("list") | Some("list_hidden") => 1,
        Some("trend") => 2,
        _ => 3,
    }
}

fn kind_name(kind: Kind) -> &'static str {
    kind.name()
}

/// One view per TA-1 bad unit of the round, best first: (state, placement, catalog order).
pub(super) fn candidates<'a>(v: &mut View<'a>, bad: &[String], team: &TeamInputs<'a>) -> Vec<Cand<'a>> {
    let r = v.r();
    let mut out = Vec::new();
    let mut seen_kinds: Vec<&'static str> = Vec::new();
    let mut scene = |v: &mut View<'a>, kind: Kind| -> (Option<&'a SceneEvidence>, &'static str) {
        let name = kind_name(kind);
        let se = team.timeline.scenes.iter().find(|s| s.team == v.team && s.kind == kind && s.round == r);
        let first = !seen_kinds.contains(&name);
        seen_kinds.push(name);
        if !team.ta2a.contains(&(name, r)) || se.is_none() {
            // ruling 9: a unit with no TA-2a scene fails this view's check only (INV) and falls back
            if first {
                v.check("SC", Class::INV, false);
            }
            return (None, "no_scene");
        }
        let se = se.unwrap();
        let oc = match se.outcome {
            SceneOutcome::Drawn => "drawn",
            SceneOutcome::Dropped => "dropped",
            SceneOutcome::NotApplicable => "not_applicable",
        };
        (Some(se), oc)
    };
    for pid in bad {
        let mut c = Cand {
            p: pid.clone(),
            state: "text",
            cue: None,
            cuedata: None,
            why: None,
            anchor: None,
            f: text_facts(pid, v),
            scene_kind: None,
            sc: None,
            b: None,
            rotate: None,
            rank: (0, 0, 0),
        };
        match pid.as_str() {
            "retake_together" => {
                let (se, oc) = scene(v, Kind::Retake);
                let b = se.and_then(|s| s.built.as_ref());
                c.sc = se.filter(|_| b.is_some());
                c.b = b.map(Built::Scene);
                c.scene_kind = Some("retake");
                if let Some((b, sim)) = b.and_then(|b| b.sim.as_ref().map(|s| (b, s))) {
                    let se = se.unwrap();
                    let anchors: Vec<Option<String>> =
                        (1..=sim.edits.len()).map(|i| Some(format!("arrival:{i}"))).collect();
                    match sim_ok(v, b, se.kill_marker_rows, &se.alive_at_hold, &anchors, |v| s17_retake(v, sim)) {
                        Ok(_) => {
                            c.state = "sim";
                            c.anchor = Some("arrival:1".into());
                        }
                        Err(why) => c.why = Some(why),
                    }
                } else if let Some(code) = b.and_then(|b| b.unavailable) {
                    c.why = Some(if code == "no_correction" {
                        format!("no_correction:{}", b.unwrap().vars.status.unwrap_or("None"))
                    } else {
                        code.to_owned()
                    });
                } else if oc == "dropped" {
                    c.why = Some("scene_dropped".into());
                } else if oc == "no_scene" {
                    c.why = Some("no_scene".into());
                }
                if c.state == "text" && v.ev("arrival:1").is_some() && v.claim("arrival:1") {
                    c.anchor = Some("arrival:1".into());
                }
            }
            "exec_smoke_and_flash" => {
                let (se, oc) = scene(v, Kind::Exec);
                let b = se.and_then(|s| s.built.as_ref());
                c.sc = se.filter(|_| b.is_some());
                c.b = b.map(Built::Scene);
                c.scene_kind = Some("exec");
                let mut missing: Option<Vec<&str>> = None;
                if b.is_some() {
                    let kinds: Vec<&str> = items(&v.dto["exec"]["kinds"]).iter().map(string).collect();
                    let mut m = Vec::new();
                    if !kinds.contains(&"smoke") {
                        m.push("smoke");
                    }
                    if !(kinds.contains(&"flash") || kinds.contains(&"stun")) {
                        m.push("flash");
                    }
                    missing = Some(m);
                }
                if let Some((b, sim)) = b.and_then(|b| b.sim.as_ref().filter(|s| !s.edits.is_empty()).map(|s| (b, s))) {
                    let se = se.unwrap();
                    let mut anchors = vec![Some(format!("entry:{r}"))];
                    if let Some(k) = sim.enemy_kill {
                        anchors.push(Some(format!("kill:{k}")));
                    }
                    let ring = se.ring;
                    match sim_ok(v, b, se.kill_marker_rows, &se.alive_at_hold, &anchors, |_| s17_exec(sim, ring)) {
                        Ok(_) => {
                            c.state = "sim";
                            c.anchor = Some(format!("entry:{r}"));
                        }
                        Err(why) => c.why = Some(why),
                    }
                }
                if c.state != "sim" {
                    if let Some(sim) = b.and_then(|b| b.sim.as_ref()) {
                        if let Some(mut cue) = timing_cue(v, pid, missing.as_deref(), Some(sim.t1)) {
                            cue.insert("missing".into(), json!(missing));
                            cue.insert("ring".into(), json!(se.is_some_and(|s| s.ring)));
                            c.state = "cue";
                            c.cue = Some("timing");
                            c.anchor = cue.get("anchor").and_then(Value::as_str).map(str::to_owned);
                            c.cuedata = Some(cue);
                        }
                    }
                }
                if oc == "no_scene" {
                    c.why = Some("no_scene".into());
                }
            }
            "entry_trade_spacing" => {
                let (se, oc) = scene(v, Kind::Trade);
                let b = se.and_then(|s| s.built.as_ref());
                c.sc = se.filter(|_| b.is_some());
                c.b = b.map(Built::Scene);
                c.scene_kind = Some("trade");
                let kid = b.and(se).and_then(|s| s.subject_kill);
                let anchor = kid.map(|k| format!("kill:{k}"));
                let claim = kid.map(|k| format!("untraded:{k}"));
                if let Some((b, se)) = b.filter(|b| b.sim.is_some()).zip(se) {
                    match sim_ok(v, b, se.kill_marker_rows, &se.alive_at_hold, &[claim.clone()], |_| s17_trade(se)) {
                        Ok(gain) => {
                            c.state = "sim";
                            c.anchor = anchor.clone();
                            c.f.insert("gain_m".into(), json!(decimals(gain.unwrap_or(0.0), 1)));
                        }
                        Err(why) => c.why = Some(why),
                    }
                } else if let Some((code, b)) = b.and_then(|b| b.unavailable.map(|u| (u, b))) {
                    c.why = Some(if code == "spot_not_on_track" { "not_on_track".into() } else { code.to_owned() });
                    if let Some(d) = b.vars.d {
                        c.f.insert("d".into(), json!(d));
                    }
                    if let Some(s) = b.vars.back_s {
                        c.f.insert("back_s".into(), json!(s));
                    }
                    if matches!(code, "spot_not_on_track" | "hold_before_window" | "track_gap") {
                        c.f.insert("trader".into(), json!(se.and_then(|s| s.trader.clone())));
                    }
                }
                if c.state != "sim" && b.is_some() {
                    let se = se.unwrap();
                    let mut ok = false;
                    if let (Some(ghost), Some(anchor), Some(claim)) = (se.ghost, &anchor, &claim) {
                        // ruling 10 (gap 5): the ghost cue's own check, written whether or not the cue is offered
                        let k = v.ev(anchor);
                        let to = k.map(|k| (k.t + CUE_TAIL_MS).min(v.tl.end + 1500));
                        ok = k.is_some() && v.claim(claim) && se.subject_kill == kid && k.unwrap().t < to.unwrap();
                        v.check("C", Class::INV, ok);
                        if ok {
                            let mut cd = Map::new();
                            cd.insert("el".into(), json!(ghost));
                            cd.insert("t".into(), json!(k.unwrap().t));
                            cd.insert("to".into(), json!(to));
                            c.state = "cue";
                            c.cue = Some("ghost");
                            c.cuedata = Some(cd);
                            c.anchor = Some(anchor.clone());
                        }
                    }
                    if !ok && c.why.is_none() {
                        c.why = Some("no_ghost".into());
                    }
                }
                if oc == "no_scene" {
                    c.why = Some("no_scene".into());
                }
            }
            "def_rotate_on_signals" => match rotate(v) {
                Ok((rb, info, eid)) => {
                    c.state = "sim";
                    c.b = Some(Built::Rotate(rb));
                    c.rotate = Some((info, eid.clone()));
                    c.anchor = Some(eid);
                    c.scene_kind = Some("rotate");
                }
                Err(why) => c.why = Some(why),
            },
            "entry_not_dry" | "exec_chain_tight" | "entry_flash_timing" => {
                let ours = v
                    .ev(&format!("exec:{r}"))
                    .is_some_and(|ex| ex.f.team.as_deref() == Some(v.team));
                if ours {
                    if let Some(cue) = timing_cue(v, pid, None, None) {
                        c.state = "cue";
                        c.cue = Some("timing_generic");
                        c.anchor = cue.get("anchor").and_then(Value::as_str).map(str::to_owned);
                        c.cuedata = Some(cue);
                    }
                }
            }
            _ => {}
        }
        let it = team.items.iter().find(|(p, _)| p == pid).map(|(_, it)| it);
        let place = match it {
            Some(it) if it["verdict"] == "bad" => place_rank(&it["place"]),
            _ => 4,
        };
        let cat = team.catalog.iter().position(|p| p == pid).unwrap_or(99);
        c.rank = (state_rank(c.state), place, cat);
        out.push(c);
    }
    out.sort_by_key(|c| c.rank);
    out
}

/// H1 / H4 coordinate-free simulation metadata stored in the row, so rendering never needs the builder.
fn sim_meta(ev: &Evidence, v: &View<'_>, scene_kind: Option<&str>) -> Value {
    let sim = ev.sim.as_ref();
    let d = sim.map_or(0, |s| s.diverge);
    let plant = v.tl.plant.filter(|p| *p < v.tl.end);
    let obj_plant = plant.map(|p| {
        if p < d {
            json!("before")
        } else if scene_kind == Some("retake") {
            json!("ref")
        } else {
            Value::Null
        }
    });
    let mut kill_ref = None;
    let mut snaps = Vec::new();
    for m in &ev.marks {
        match m.at {
            "kill" => kill_ref = Some(json!([m.label, m.t])),
            "snap" => snaps.push(json!([m.label, m.t])),
            _ => {}
        }
    }
    let ov: BTreeSet<&str> = ev.overlays.iter().copied().collect();
    let mut meta = Map::new();
    meta.insert("et".into(), json!(sim.map(|s| s.enemies_at)));
    meta.insert("ov".into(), json!(ov.into_iter().collect::<Vec<_>>()));
    meta.insert("obj".into(), json!({"plant": obj_plant.unwrap_or(Value::Null), "plant_t": plant}));
    if let Some(kr) = kill_ref {
        meta.insert("kr".into(), kr);
    }
    if !snaps.is_empty() {
        meta.insert("sn".into(), json!(snaps));
    }
    Value::Object(meta)
}

const CD_KEYS: [&str; 11] = ["band", "clamped", "entrant", "entry", "star", "star_to", "missing", "ring", "el", "t", "to"];

pub(super) fn stored_view(
    c: &Cand<'_>,
    v: &View<'_>,
    sel: Vec<usize>,
    scene_idx: Vec<usize>,
    links: Map<String, Value>,
) -> Value {
    let mut sv = Map::new();
    sv.insert("p".into(), json!(c.p));
    sv.insert("st".into(), json!(c.state));
    sv.insert("sel".into(), json!(sel));
    if !scene_idx.is_empty() {
        sv.insert("scene".into(), json!(scene_idx));
    }
    if let Some(cue) = c.cue {
        sv.insert("cue".into(), json!(cue));
        let cd = c.cuedata.as_ref().map_or_else(Map::new, |cd| {
            cd.iter()
                .filter(|(k, val)| CD_KEYS.contains(&k.as_str()) && !val.is_null() && **val != Value::Bool(false))
                .map(|(k, val)| (k.clone(), val.clone()))
                .collect()
        });
        sv.insert("cd".into(), Value::Object(cd));
    }
    if let Some(why) = c.why.as_ref().filter(|w| !w.is_empty()) {
        sv.insert("why".into(), json!(why));
    }
    if let Some(anchor) = c.anchor.as_ref().filter(|a| !a.is_empty()) {
        sv.insert("anchor".into(), json!(anchor));
    }
    if !c.f.is_empty() {
        sv.insert("f".into(), Value::Object(c.f.clone()));
    }
    if let (Some(b), "sim") = (c.b, c.state) {
        sv.insert("sm".into(), sim_meta(b.evidence(), v, c.scene_kind));
    }
    if let (Some((info, _)), Some(Built::Rotate(rb))) = (&c.rotate, c.b) {
        sv.insert("src".into(), json!("rotate"));
        sv.insert("script".into(), rb.script.clone());
        sv.insert("rotate".into(), Value::Object(info.clone()));
    } else if c.scene_kind.is_some() && c.sc.is_some() {
        sv.insert("src".into(), json!("team_schematics"));
    }
    if !links.is_empty() {
        sv.insert("links".into(), Value::Object(links));
    }
    Value::Object(sv)
}

/// The rotate departure as the view's only scene moment (when the departure and the execute are valid here).
pub(super) fn rotate_departure<'a>(v: &View<'a>, eid: &str) -> Option<&'a demo_coach_engine::timeline::Event> {
    let r = v.r();
    let e = v.ev(eid)?;
    (e.kind == EventKind::LeftEarly && v.claim_ok(&[Some(eid.to_owned()), Some(format!("exec:{r}"))])).then_some(e)
}
