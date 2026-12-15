//! Animation scripts and the checks S10-S16 (3.9-3.13): key moments of the recorded round, and a simulation that only
//! re-times recorded tracks by holds. Nothing here holds a coordinate.
use super::{
    data::{Frame, P},
    stat::{
        clock, decimals, Checks, Context, El, Scene, Source, DEFUSE_S, DOORSTEP_MS, MIN_SPARE_S,
        TRADE_WINDOW_MS,
    },
    Kind,
};
use serde_json::{json, Map, Value};

const STEP_MS: i64 = 200; // replay frame step
const TRADE_LEAD_MS: i64 = 5000;
const TRADE_TAIL_MS: i64 = TRADE_WINDOW_MS + 500;
const RETAKE_LEAD_MS: i64 = 3000;
const RETAKE_AXIS_MS: i64 = 46_000;
const EXEC_AXIS_MS: [i64; 2] = [-10_000, 6000];
const SIM_LEAD_MS: i64 = 2000; // a simulation starts at least this long before it diverges
const SIM_TAIL_MS: i64 = 1500; // and freezes this long after its correction moment
const TRACK_TOL_M: f64 = 1.35; // 6.75 m/s x 200 ms: a point this close to a recorded frame is on that track
const EXEC_SMOKE_LEAD_MS: i64 = 2000; // corrected smoke 2 s before the corrected entry
const CHAIN_WINDOW_MS: i64 = 3000; // catalog chain_window_s
const GAP_TOL_MS: i64 = STEP_MS + 20;

/// 3.3: a failed row of these drops the simulation.
const CHECK_FAILED: [&str; 5] = ["S10", "S12", "S14", "S15", "S16"];

pub struct Built {
    pub checks: Checks,
    pub script: Value,
    pub script_reason: Option<&'static str>,
    /// What the round replay (TA-2b) reads of this build; never stored as such.
    pub evidence: Evidence,
}

/// The build as the round replay's pane choice reads it (TA-2b): the actual moments, the simulation's times and
/// edits, the fallback code with its numbers, the enemy markers and the overlay types. No coordinates.
#[derive(Clone, Debug, Default)]
pub struct Evidence {
    pub actual: Vec<Observed>,
    pub sim: Option<SimFacts>,
    pub unavailable: Option<&'static str>,
    pub vars: Vars,
    /// Every S10-S16 row of the build passed (AV rows included, as the reference's `all(ok for rows)`).
    pub checks_ok: bool,
    /// Enemy markers by player state: `kill`, `frame` or `snap` (rotate), at their own source time.
    pub marks: Vec<Mark>,
    /// The simulation overlay types (ghost, wait, ring, hold, star), in build order.
    pub overlays: Vec<&'static str>,
}

/// One moment of the actual script.
#[derive(Clone, Debug)]
pub struct Observed {
    pub t: i64,
    pub kind: &'static str,
    pub actors: Vec<String>,
    pub slot: &'static str,
    /// `ref.kill_id` when the moment names a kill (None inside: a death without a kill_events row).
    pub kill: Option<Option<i64>>,
    pub arrival: Option<i64>,
    pub util_seq: Option<i64>,
    /// A scene link (victim, nearest, metres): the trade death's distance line.
    pub link: Option<(String, String, Option<f64>)>,
}

#[derive(Clone, Debug)]
pub struct SimFacts {
    pub t0: i64,
    pub t1: i64,
    pub diverge: i64,
    pub enemies_at: i64,
    pub enemy_kill: Option<i64>,
    pub kills: Vec<i64>,
    pub edits: Vec<EditFacts>,
}

#[derive(Clone, Debug)]
pub struct EditFacts {
    pub ps: i64,
    pub actor: String,
    pub hold: i64,
    pub go: Option<i64>,
    pub until: i64,
}

/// The numbers a fallback reason names: the trader's closest approach `d` (metres, 1 decimal) and last time on the
/// spot `back_s` (seconds, 1 decimal); the retake budget status.
#[derive(Clone, Debug, Default)]
pub struct Vars {
    pub d: Option<f64>,
    pub back_s: Option<f64>,
    pub status: Option<&'static str>,
}

#[derive(Clone, Debug)]
pub struct Mark {
    pub ps: i64,
    /// The marked player's engine label.
    pub label: String,
    pub at: &'static str,
    pub t: i64,
}

#[derive(Clone)]
struct Moment {
    t: i64,
    kind: &'static str,
    actors: Vec<String>,
    slot: &'static str,
    refer: Option<Value>,
    f: Option<Value>,
    link: Option<(String, String, Option<f64>)>,
}

impl Moment {
    fn new(t: i64, kind: &'static str, actors: Vec<String>) -> Self {
        Self {
            t,
            kind,
            actors,
            slot: "observed",
            refer: None,
            f: None,
            link: None,
        }
    }
    fn observed(&self) -> Observed {
        let refer = self.refer.as_ref();
        let key = |k: &str| refer.and_then(|r| r.get(k));
        Observed {
            t: self.t,
            kind: self.kind,
            actors: self.actors.clone(),
            slot: self.slot,
            kill: key("kill_id").map(Value::as_i64),
            arrival: key("arrival").and_then(Value::as_i64),
            util_seq: key("util_seq").and_then(Value::as_i64),
            link: self.link.clone(),
        }
    }
    fn refer(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.refer = Some(json!({key: value.into()}));
        self
    }
    fn slot(mut self, slot: &'static str) -> Self {
        self.slot = slot;
        self
    }
    fn facts(mut self, f: Value) -> Self {
        self.f = Some(f);
        self
    }
    fn json(&self) -> Value {
        let mut out =
            json!({"t": self.t, "kind": self.kind, "actors": self.actors, "slot": self.slot});
        if let Some(refer) = &self.refer {
            out["ref"] = refer.clone();
        }
        if let Some(f) = &self.f {
            out["f"] = f.clone();
        }
        out
    }
}

fn moments(list: &[Moment]) -> Value {
    list.iter().map(Moment::json).collect::<Vec<_>>().into()
}

fn sorted(mut list: Vec<Moment>) -> Vec<Moment> {
    list.sort_by(|a, b| (a.t, a.kind).cmp(&(b.t, b.kind)));
    list
}

#[derive(Clone, Copy)]
struct Edit {
    ps: i64,
    hold: i64,
    go: Option<i64>,
    until: i64,
}

struct Sim {
    /// Set only by a rotate hold (TA-2b B.4): max(buy_end, hold - 2 s); else the actual start rule.
    t0: Option<i64>,
    t1: i64,
    diverge: i64,
    cast: Vec<(i64, Option<i64>)>,
    edits: Vec<Edit>,
    enemies_at: i64,
    enemy_kill: Option<i64>,
    kills: Vec<i64>,
    overlays: Vec<(usize, i64, i64)>,
    band: Option<[i64; 2]>,
    bars: Vec<Value>,
    moments: Vec<Moment>,
}

struct Builder<'a> {
    cx: &'a Context<'a>,
    sc: &'a Scene,
    checks: Checks,
    actual: (i64, i64, Vec<Moment>),
    sim: Option<Sim>,
    unavailable: Option<&'static str>,
    s11_witness_failed: bool,
    vars: Vars,
    marks: Vec<Mark>,
    overlays: Vec<&'static str>,
}

fn builder<'a>(cx: &'a Context<'a>, sc: &'a Scene) -> Builder<'a> {
    Builder {
        cx,
        sc,
        checks: Checks::default(),
        actual: (0, 0, Vec::new()),
        sim: None,
        unavailable: None,
        s11_witness_failed: false,
        vars: Vars::default(),
        marks: Vec::new(),
        overlays: Vec::new(),
    }
}

pub fn build(cx: &Context<'_>, sc: &Scene) -> Built {
    let mut b = builder(cx, sc);
    match sc.kind {
        Kind::Trade => b.trade(),
        Kind::Retake => b.retake(),
        Kind::Exec => b.exec(),
    }
    b.settle()
}

impl Builder<'_> {
    fn lab(&self, ps: i64) -> String {
        self.cx.label(ps).to_owned()
    }
    fn labs(&self, ps: &[Option<i64>]) -> Vec<String> {
        ps.iter().flatten().map(|ps| self.lab(*ps)).collect()
    }
    fn row(
        &mut self,
        code: &'static str,
        target: impl Into<Value>,
        class: &'static str,
        ok: bool,
    ) -> bool {
        self.checks.add(code, target.into(), class, ok, true)
    }

    /// 3.3, in this order: a failed S13 row empties the script; a failed S10, S12, S14, S15 or S16 row, or a missing
    /// movement witness in S11, drops the simulation; failed S11 rows alone mean a gap in the used track. The 3.11
    /// reasons come first. A drawn trade spot without a simulation overlays the actual view.
    fn settle(mut self) -> Built {
        let failed = |code: &str| {
            self.checks
                .0
                .iter()
                .any(|r| r.code == code && !r.ok && r.class != "AV")
        };
        let script_reason = failed("S13").then_some("moment_check_failed");
        if self.unavailable.is_none() {
            self.unavailable = if CHECK_FAILED.iter().any(|c| failed(c)) || self.s11_witness_failed
            {
                Some("check_failed")
            } else if failed("S11") {
                Some("track_gap")
            } else {
                None
            };
        }
        if self.unavailable.is_some() {
            self.sim = None;
        }
        let mut codes = Map::new();
        for r in self.checks.0.iter().filter(|r| r.class != "AV") {
            let ok = codes.get(r.code).and_then(Value::as_bool).unwrap_or(true) && r.ok;
            codes.insert(r.code.to_owned(), ok.into());
        }
        let (t0, t1, list) = &self.actual;
        let mut actual = json!({"t0": t0, "t1": t1, "moments": moments(list)});
        if let (Kind::Trade, Some(ghost), None) = (self.sc.kind, self.sc.index("ghost"), &self.sim)
        {
            actual["overlays"] = json!([{"el": ghost, "from": self.sc.anchor_ms, "to": t1}]);
        }
        let script = json!({
            "v": 1, "actual": actual, "sim": self.sim.as_ref().map(|s| self.sim_json(s)),
            "sim_unavailable": self.unavailable, "checks": codes
        });
        let evidence = self.evidence();
        Built {
            checks: self.checks,
            script: if script_reason.is_some() {
                Value::Null
            } else {
                script
            },
            script_reason,
            evidence,
        }
    }

    fn evidence(&self) -> Evidence {
        let mut marks = self.marks.clone();
        marks.sort_by_key(|m| m.ps);
        Evidence {
            actual: self.actual.2.iter().map(Moment::observed).collect(),
            sim: self.sim.as_ref().map(|s| SimFacts {
                t0: self.sim_t0(s),
                t1: s.t1,
                diverge: s.diverge,
                enemies_at: s.enemies_at,
                enemy_kill: s.enemy_kill,
                kills: s.kills.clone(),
                edits: s
                    .edits
                    .iter()
                    .map(|e| EditFacts {
                        ps: e.ps,
                        actor: self.lab(e.ps),
                        hold: e.hold,
                        go: e.go,
                        until: e.until,
                    })
                    .collect(),
            }),
            unavailable: self.unavailable,
            vars: self.vars.clone(),
            checks_ok: self.checks.0.iter().all(|r| r.ok),
            marks,
            overlays: self.overlays.clone(),
        }
    }

    /// The stored script of a build that `settle` does not see (a rotate hold): one flag per check code over the
    /// rows that checked something, no fallback reason.
    fn plain_script(&self) -> Value {
        let mut codes = Map::new();
        for r in self.checks.0.iter().filter(|r| r.class != "AV") {
            let ok = codes.get(r.code).and_then(Value::as_bool).unwrap_or(true) && r.ok;
            codes.insert(r.code.to_owned(), ok.into());
        }
        let (t0, t1, list) = &self.actual;
        json!({
            "v": 1, "actual": {"t0": t0, "t1": t1, "moments": moments(list)},
            "sim": self.sim.as_ref().map(|s| self.sim_json(s)), "sim_unavailable": Value::Null, "checks": codes
        })
    }

    /// 3.10: every simulation starts at the actual start or 2 s before the divergence, whichever is earlier.
    fn sim_start(&self, diverge: i64) -> i64 {
        self.actual.0.min(diverge - SIM_LEAD_MS)
    }
    fn sim_t0(&self, s: &Sim) -> i64 {
        s.t0.unwrap_or_else(|| self.sim_start(s.diverge))
    }

    fn sim_json(&self, s: &Sim) -> Value {
        let overlays: Vec<_> = s
            .overlays
            .iter()
            .map(|(el, from, to)| json!({"el": el, "from": from, "to": to}))
            .collect();
        let cast: Vec<_> = s
            .cast
            .iter()
            .map(|(ps, until)| json!({"actor": self.lab(*ps), "until": until}))
            .collect();
        let edits: Vec<_> = s
            .edits
            .iter()
            .map(|e| json!({"actor": self.lab(e.ps), "hold": e.hold, "go": e.go, "until": e.until}))
            .collect();
        json!({
            "t0": self.sim_t0(s), "t1": s.t1, "diverge": s.diverge, "cast": cast, "edits": edits,
            "freeze_ours_at": s.diverge, "enemies_at": s.enemies_at, "enemy_kill": s.enemy_kill, "kills": s.kills,
            "overlays": overlays, "timeline": {"band": s.band, "bars": s.bars}, "moments": moments(&s.moments)
        })
    }

    fn before(&self, diverge: i64) -> Vec<Moment> {
        self.actual
            .2
            .iter()
            .filter(|m| m.t < diverge)
            .cloned()
            .collect()
    }

    /// S10-S12 of one re-timed player: the hold point is their own frame, and the used track is continuous and alive.
    fn check_edit(&mut self, e: &Edit, extra: bool) -> bool {
        let (cx, rd) = (self.cx, self.cx.round);
        let who = self.lab(e.ps);
        let s10 = extra
            && rd
                .frame_at(e.ps, e.hold)
                .and_then(Frame::seen)
                .is_some_and(|uv| cx.moves.witness(cx.data, e.ps, e.hold, uv));
        self.row("S10", who.clone(), "SV", s10);
        let s11 = self.track(e.ps, e.hold, e.until);
        self.row("S11", who.clone(), "SV", s11);
        self.row("S12", who, "INV", e.go.is_none_or(|go| go >= e.hold));
        s10 && s11
    }

    /// S11 over the part of a track the simulation plays on its own, `start` to the frame at `end` (fix round F1): the
    /// first frame at most one step after `start` and the last at `end`, every frame alive with a position, no step
    /// longer than 220 ms, no death of the player in (start, end], and every frame with its movement witness. A missing
    /// witness is a failed check; anything else is a gap in the track.
    fn track(&mut self, ps: i64, start: i64, end: i64) -> bool {
        let rd = self.cx.round;
        let used = rd.frames_in(ps, start, end);
        let dead = rd
            .replay_kills
            .iter()
            .any(|k| k.victim == Some(ps) && start < k.t && k.t <= end);
        let continuous = used.first().is_some_and(|f| f.t - start <= STEP_MS)
            && used.last().is_some_and(|f| f.t == end)
            && used.iter().all(|f| f.seen().is_some())
            && !gaps(used)
            && !dead;
        self.track_witnessed(ps, used) && continuous
    }

    /// Every frame of a used track has its movement witness; a missing one is a failed check, not a gap.
    fn track_witnessed(&mut self, ps: i64, used: &[Frame]) -> bool {
        let cx = self.cx;
        let missing = used
            .iter()
            .filter(|f| {
                f.seen()
                    .is_some_and(|uv| !cx.moves.witness(cx.data, ps, f.t, uv))
            })
            .count();
        self.s11_witness_failed |= missing > 0;
        missing == 0
    }

    /// S14: enemy markers are exact recorded positions at their own source time, a frame at most 200 ms before `at`,
    /// or the killer's position of the scene's kill row. Each has its movement witness (the kill row's since fix
    /// round F4).
    fn enemy_marks(&mut self, at: i64, kill: Option<i64>) {
        let (cx, rd) = (self.cx, self.cx.round);
        let killer = kill.and_then(|id| rd.kill_event(id)).and_then(|e| {
            match rd.kills_like(e.t, e.killer, e.victim).as_slice() {
                [one] => Some((e.killer?, e.t, one.killer_uv?)),
                _ => None,
            }
        });
        let (mut marks, mut bad) = (0, 0);
        self.marks.clear();
        for p in cx.data.players.iter().filter(|p| p.team != cx.team) {
            if let Some((_, t, uv)) = killer.filter(|k| k.0 == p.ps) {
                let ok = cx.moves.witness(cx.data, p.ps, t, uv);
                *(if ok { &mut marks } else { &mut bad }) += 1;
                if ok {
                    self.marks.push(Mark { ps: p.ps, label: p.label.clone(), at: "kill", t });
                }
            } else if let Some((t, uv)) = rd.fresh(p.ps, at) {
                let ok = rd.frame_at(p.ps, t).and_then(Frame::seen) == Some(uv)
                    && cx.moves.witness(cx.data, p.ps, t, uv);
                *(if ok { &mut marks } else { &mut bad }) += 1;
                if ok {
                    self.marks.push(Mark { ps: p.ps, label: p.label.clone(), at: "frame", t });
                }
            }
        }
        self.row("S14", Value::Null, "SV", bad == 0 && marks > 0);
    }

    /// S15: no kill is shown after the divergence, except the scene's own kill with an unedited cast victim.
    /// S12: the divergence is not before the actual window.
    fn nothing_after(&mut self, diverge: i64, allowed: &[i64], cast: &[&str]) {
        let own = self.sc.subject["kill_id"].as_i64();
        let ok = allowed.iter().all(|id| {
            Some(*id) == own
                && self
                    .cx
                    .round
                    .kill_event(*id)
                    .and_then(|e| self.cx.label_opt(e.victim))
                    .is_some_and(|victim| cast.contains(&victim))
        });
        self.row("S15", Value::Null, "INV", ok);
        self.row("S12", Value::Null, "INV", diverge >= self.actual.0);
    }

    /// S16: every simulated position of a re-timed player lies on their own recorded polyline.
    fn own_track_sampling(&mut self) {
        let Some(sim) = self.sim.as_ref().filter(|s| !s.edits.is_empty()) else {
            return;
        };
        let rd = self.cx.round;
        let (mut worst, mut n, mut none_after) = (0.0_f64, 0, 0);
        for e in &sim.edits {
            let frames = rd.frames(e.ps);
            let deaths: Vec<i64> = rd
                .replay_kills
                .iter()
                .filter(|k| k.victim == Some(e.ps))
                .map(|k| k.t)
                .collect();
            let mut tau = self.sim_t0(sim);
            while tau <= sim.t1 {
                match interpolate(frames, track_time(e, tau), &deaths) {
                    Some(p) => {
                        worst = worst.max(polyline_distance(frames, p));
                        n += 1;
                    }
                    None if tau >= e.hold => none_after += 1,
                    None => (),
                }
                tau += 50;
            }
        }
        let target = match sim.edits.as_slice() {
            [one] => self.lab(one.ps).into(),
            _ => Value::Null,
        };
        let ok = n > 0 && worst * self.cx.data.metres_per_unit() <= 0.01 && none_after == 0;
        self.row("S16", target, "INV", ok);
    }

    fn trade(&mut self) {
        let (cx, sc, rd, data) = (self.cx, self.sc, self.cx.round, self.cx.data);
        let Some(ke) = rd.kill_event(sc.extra.kill) else {
            return;
        };
        let (Some(victim), Some(killer)) = (ke.victim, ke.killer) else {
            return;
        };
        let (t_d, near) = (ke.t, sc.extra.near);
        let (vl, kl, nl) = (self.lab(victim), self.lab(killer), self.lab(near));
        let (t0, t1) = (t_d - TRADE_LEAD_MS, t_d + TRADE_TAIL_MS);
        let mut mom = Vec::new();
        let entry = cx
            .exec_facts()
            .filter(|f| f.entry_first.as_deref() == Some(&vl))
            .and_then(|f| f.entry_ms);
        if let Some(entry) = entry.filter(|t| (t0..t_d).contains(t)) {
            let dto = cx
                .facts
                .exec
                .as_ref()
                .and_then(|e| e.entry.as_ref())
                .and_then(|e| e.clock.as_deref());
            let ok = dto == Some(clock(entry, rd.buy_end).as_str());
            self.row("S13", "entry", "PP", ok);
            mom.push(Moment::new(entry, "entry", vec![vl.clone()]).refer("exec_round", cx.r));
        }
        let ok = t_d == sc.anchor_ms
            && rd.kills_like(t_d, ke.killer, ke.victim).len() == 1
            && !cx.dto_kills(t_d, ke.killer, ke.victim).is_empty();
        self.row("S13", "death", "SV", ok);
        let mate = cx
            .dto_kills(t_d, ke.killer, ke.victim)
            .first()
            .and_then(|k| k.mate_m)
            .map(|m| m as f64);
        let mut death = Moment::new(t_d, "death", vec![vl.clone(), kl.clone(), nl.clone()])
            .refer("kill_id", ke.id);
        death.link = Some((vl.clone(), nl.clone(), mate));
        mom.push(death);
        mom.push(Moment::new(t_d + TRADE_WINDOW_MS, "untraded", vec![kl]).refer("kill_id", ke.id));
        self.actual = (t0, t1, mom);
        let Some((ghost, ghost_uv)) = sc
            .index("ghost")
            .and_then(|i| Some((i, sc.elements[i].uv?)))
        else {
            self.unavailable = Some("no_correction");
            return;
        };
        // the latest pass by the spot: the simulation equals the replay for as long as possible
        let pass = rd
            .frames(near)
            .iter()
            .filter(|f| f.t <= t_d)
            .filter_map(|f| f.seen().map(|uv| (f.t, uv)))
            .filter(|(_, uv)| data.meters(*uv, ghost_uv) <= TRACK_TOL_M)
            .next_back();
        let Some((t_g, uv)) = pass else {
            // the closest approach over every alive, sampled frame of the trader (the reason's number)
            self.vars.d = rd
                .frames(near)
                .iter()
                .filter_map(|f| f.seen())
                .map(|p| data.meters(p, ghost_uv))
                .min_by(f64::total_cmp)
                .map(|d| decimals(d, 1));
            self.unavailable = Some("spot_not_on_track");
            return;
        };
        if t_g < t0 {
            self.vars.back_s = Some(decimals((t_d - t_g) as f64 / 1000.0, 1));
            self.unavailable = Some("hold_before_window");
            return;
        }
        let edit = Edit {
            ps: near,
            hold: t_g,
            go: None,
            until: t_g,
        };
        if !self.check_edit(&edit, t_g < t_d) {
            return;
        }
        let vpos = sc
            .elements
            .iter()
            .find(|e| e.typ == "death")
            .and_then(|e| e.uv)
            .unwrap_or(uv);
        let mut list = self.before(t_g);
        list.push(
            Moment::new(t_g, "hold", vec![nl.clone()])
                .slot("fix")
                .facts(json!({"d_m": decimals(data.meters(uv, ghost_uv), 1)})),
        );
        list.push(
            Moment::new(t_d, "death", vec![vl.clone(), nl])
                .slot("fix")
                .refer("kill_id", ke.id)
                .facts(json!({"z_m": data.meters(uv, vpos).round_ties_even() as i64})),
        );
        let s1 = t_d + SIM_TAIL_MS;
        self.overlays.push("ghost");
        self.sim = Some(Sim {
            t0: None,
            t1: s1,
            diverge: t_g,
            cast: vec![(victim, None)],
            edits: vec![edit],
            enemies_at: t_d,
            enemy_kill: Some(ke.id),
            kills: vec![ke.id],
            overlays: vec![(ghost, self.sim_start(t_g), s1)],
            band: None,
            bars: Vec::new(),
            moments: list,
        });
        self.enemy_marks(t_d, Some(ke.id));
        self.nothing_after(t_g, &[ke.id], &[&vl]);
        self.own_track_sampling();
    }

    fn retake(&mut self) {
        let (cx, sc, rd) = (self.cx, self.sc, self.cx.round);
        let rows = &sc.extra.rows;
        let (Some(plant), Some(spike), Some(fact), Some(first)) = (
            rd.tactic_plant,
            rd.plant_uv,
            cx.retake_facts(),
            rows.first(),
        ) else {
            return;
        };
        let site = cx
            .facts
            .plant
            .as_ref()
            .and_then(|p| p.site.as_deref())
            .unwrap_or_default();
        let same = rows
            .iter()
            .map(|x| (x.label.as_str(), x.t))
            .collect::<Vec<_>>()
            == cx.arrivals();
        self.row("S13", "arrival", "PP", same);
        // an arrival is an observed fact: also the player's own frame, an input it was not derived from
        let seen = rows.iter().all(|x| {
            rd.after(x.ps, x.t)
                .is_some_and(|(f, uv)| f.alive && f.t - x.t <= STEP_MS && cx.on_site(uv, site))
        });
        self.row(
            "S13",
            "arrival",
            if rows.is_empty() { "AV" } else { "SV" },
            seen,
        );
        let t_out = rd.defuse.or(rd.explode).unwrap_or(rd.end);
        let t1 = t_out.min(plant + RETAKE_AXIS_MS) + 1000;
        let mut mom = Vec::new();
        let ok =
            fact.plant_ms == Some(plant) && rd.plant_ms.is_some_and(|t| (t - plant).abs() <= 50);
        self.row("S13", "plant", "SV", ok);
        mom.push(Moment::new(plant, "plant", Vec::new()).refer("plant_round", cx.r));
        let (mut deaths, mut matched) = (0, 0);
        for k in &rd.replay_kills {
            if !(plant..=t1).contains(&k.t) || !cx.ours_opt(k.victim) || k.victim_uv.is_none() {
                continue;
            }
            let id = cx.kill_id(k);
            deaths += 1;
            matched += usize::from(id.is_some());
            let anchor = k.victim.is_some_and(|v| sc.extra.anchors.contains(&v));
            mom.push(
                Moment::new(
                    k.t,
                    if anchor { "anchor_death" } else { "death" },
                    self.labs(&[k.victim, k.killer]),
                )
                .refer("kill_id", id),
            );
        }
        self.row(
            "S13",
            "death",
            if deaths == 0 { "AV" } else { "SV" },
            matched == deaths,
        );
        for (i, x) in rows.iter().enumerate() {
            mom.push(
                Moment::new(x.t, "arrival", vec![x.label.clone()]).refer("arrival", i as i64 + 1),
            );
        }
        let budget = cx.budget(rows, plant, spike);
        let everyone: Vec<String> = rows.iter().map(|x| x.label.clone()).collect();
        let mut last = first;
        for x in rows {
            if x.t > last.t {
                last = x;
            }
        }
        if let Some(spare) = budget.spare {
            let status = if spare >= MIN_SPARE_S {
                "ok"
            } else if spare > 0.0 {
                "short"
            } else {
                "late"
            };
            mom.push(
                Moment::new(budget.go_ms, "could_group", everyone.clone())
                    .slot("budget")
                    .refer("go", "last_arrival-1s")
                    .facts(json!({"status": status, "spare_ms": ms(spare), "last": last.label})),
            );
        }
        if t_out <= t1 {
            let result = match (cx.facts.result.as_deref(), cx.facts.won) {
                (Some(r @ ("detonate" | "defuse")), _) => r,
                (Some("elimination"), Some(true)) => "elim_won",
                (Some("elimination"), _) => "elim_lost",
                _ => "time",
            };
            mom.push(Moment::new(t_out, "outcome", Vec::new()).refer("result", result));
        }
        self.actual = (plant - RETAKE_LEAD_MS, t1, sorted(mom));
        let (true, Some(transit), Some(spare)) = (sc.covers("wait"), budget.transit, budget.spare)
        else {
            self.vars.status = Some(match budget.spare {
                None => "nosample",
                Some(s) if s >= MIN_SPARE_S => "ok",
                Some(s) if s > 0.0 => "short",
                Some(_) => "late",
            });
            self.unavailable = Some("no_correction");
            return;
        };
        let go_ms = budget.go_ms;
        let mut edits = Vec::new();
        let mut ok = true;
        for x in rows {
            let Some((wait, _)) = x.wait else { continue };
            let edit = Edit {
                ps: x.ps,
                hold: wait,
                go: Some(go_ms),
                until: x.at.t,
            };
            let drawn = sc.elements.iter().any(|e| ghost_at(e, x.ps, wait));
            ok &= self.check_edit(&edit, drawn && wait < x.t);
            edits.push((x, edit));
        }
        if !ok {
            return;
        }
        let mut held: Vec<_> = edits.iter().filter(|(_, e)| go_ms > e.hold).collect();
        held.sort_by_key(|(_, e)| e.hold);
        let diverge = held.first().map_or(go_ms, |(_, e)| e.hold);
        let latest = |at: fn(&super::stat::Retaker) -> i64| {
            edits
                .iter()
                .map(|(x, e)| go_ms + at(x) - e.hold)
                .max()
                .unwrap_or(go_ms)
        };
        let together = latest(|x| x.t);
        let s1 = latest(|x| x.at.t) + SIM_TAIL_MS;
        let mut list = self.before(diverge);
        for (x, e) in held {
            list.push(Moment::new(e.hold, "hold", vec![x.label.clone()]).slot("fix"));
        }
        list.push(Moment::new(go_ms, "go", everyone.clone()).slot("fix"));
        list.push(
            Moment::new(together, "together", everyone)
                .slot("budget")
                .facts(json!({"transit_ms": ms(transit), "spare_ms": ms(spare)})),
        );
        let s0 = self.sim_start(diverge);
        let there = go_ms + ms(transit);
        let overlays: Vec<_> = sc
            .elements
            .iter()
            .enumerate()
            .filter(|(_, e)| e.typ == "ghost")
            .map(|(i, _)| (i, s0, s1))
            .collect();
        self.overlays.extend(overlays.iter().map(|_| "wait"));
        self.sim = Some(Sim {
            t0: None,
            t1: s1,
            diverge,
            cast: Vec::new(),
            edits: edits.iter().map(|(_, e)| *e).collect(),
            enemies_at: diverge,
            enemy_kill: None,
            kills: Vec::new(),
            overlays,
            band: None,
            bars: vec![
                json!([go_ms, there, "transit"]),
                json!([there, go_ms + ms(transit + DEFUSE_S), "defuse"]),
            ],
            moments: sorted(list),
        });
        self.row(
            "S13",
            "go",
            "INV",
            go_ms == last.t - DOORSTEP_MS && together >= go_ms,
        );
        self.enemy_marks(diverge, None);
        self.nothing_after(diverge, &[], &[]);
        self.own_track_sampling();
    }

    fn exec(&mut self) {
        let (cx, sc, rd, data) = (self.cx, self.sc, self.cx.round, self.cx.data);
        let (Some(fact), Some(ex)) = (cx.exec_facts(), cx.facts.exec.as_ref()) else {
            return;
        };
        let (Some(t_exec), Some(t_entry), Some(site)) =
            (fact.exec_ms, fact.entry_ms, ex.site.as_deref())
        else {
            return;
        };
        let (ent, ent_t) = (sc.extra.entrant, sc.extra.entrant_frame);
        let who = self.lab(ent);
        let related = sc.extra.related.and_then(|id| rd.kill_event(id));
        let t0 = (t_entry + EXEC_AXIS_MS[0]).min(t_exec - 1000);
        let t1 = (t_entry + EXEC_AXIS_MS[1]).max(related.map_or(0, |k| k.t + 1000));
        let mut mom = Vec::new();
        let has_clock = |t, c: Option<&String>| Some(&clock(t, rd.buy_end)) == c;
        let ok = has_clock(t_exec, ex.clock.as_ref())
            && has_clock(t_entry, ex.entry.as_ref().and_then(|e| e.clock.as_ref()));
        self.row("S13", "exec", "PP", ok);
        mom.push(Moment::new(t_exec, "exec", vec![who.clone()]).refer("exec_round", cx.r));
        mom.push(Moment::new(t_entry, "entry", vec![who.clone()]).refer("exec_round", cx.r));
        let (mut drawn, mut witnessed) = (0, 0);
        for e in &sc.elements {
            let Some(Source::Util { seq, .. }) = &e.src else {
                continue;
            };
            let Some(u) = rd
                .utility
                .iter()
                .find(|u| u.seq == *seq)
                .filter(|u| (t0..=t1).contains(&u.t))
            else {
                continue;
            };
            drawn += 1;
            witnessed += usize::from(data.util_witnessed(rd, u));
            mom.push(Moment::new(u.t, "util", vec![self.lab(u.ps)]).refer("util_seq", u.seq));
        }
        if let Some(k) = related {
            mom.push(
                Moment::new(k.t, "kill", self.labs(&[k.victim, k.killer])).refer("kill_id", k.id),
            );
        }
        // an empty set has nothing to witness: unavailable, not a pass
        self.row(
            "S13",
            "util",
            if drawn == 0 { "AV" } else { "SV" },
            witnessed == drawn,
        );
        let ok = related.is_none_or(|k| rd.kills_like(k.t, k.killer, k.victim).len() == 1);
        self.row(
            "S13",
            "kill",
            if related.is_none() { "AV" } else { "SV" },
            ok,
        );
        self.actual = (t0, t1, sorted(mom));
        let star = sc.index("star");
        let ring = sc.index("ring");
        let hold = ring.and_then(|ring| Some((ring, cx.doorstep(ent, t_entry, site)?.0)));
        if let Some((ring, hold)) = hold {
            let lead = t_entry - hold;
            let go = hold.max(hold + EXEC_SMOKE_LEAD_MS - lead);
            let edit = Edit {
                ps: ent,
                hold,
                go: Some(go),
                until: ent_t,
            };
            // a doorstep hold that fails its checks has no simulation; only a scene without a doorstep frame is
            // timing only
            if !self.check_edit(&edit, hold < t_entry) {
                return;
            }
            let entry = go + lead;
            let s1 = entry.max(go + ent_t - hold) + SIM_TAIL_MS;
            let mut list = self.before(hold);
            list.push(Moment::new(hold, "smoke_hold", vec![who.clone()]).slot("fix"));
            list.push(Moment::new(entry, "entry", vec![who]).slot("fix"));
            let mut overlays = vec![(ring, hold, s1)];
            overlays.extend(star.map(|star| (star, entry, s1)));
            self.row(
                "S13",
                "smoke_hold",
                "INV",
                (1..=CHAIN_WINDOW_MS).contains(&(entry - hold)),
            );
            self.overlays.extend(["ring", "hold"]);
            self.overlays.extend(star.map(|_| "star"));
            self.sim = Some(Sim {
                t0: None,
                t1: s1,
                diverge: hold,
                cast: Vec::new(),
                edits: vec![edit],
                enemies_at: t_entry,
                enemy_kill: sc.extra.related,
                kills: Vec::new(),
                overlays,
                band: Some([entry - CHAIN_WINDOW_MS, entry]),
                bars: Vec::new(),
                moments: sorted(list),
            });
            self.enemy_marks(t_entry, sc.extra.related);
            self.nothing_after(hold, &[], &[]);
            self.own_track_sampling();
            return;
        }
        // timing only: nobody is re-timed; the band, the star and a cue carry the correction
        let diverge = t_entry - CHAIN_WINDOW_MS;
        let s1 = t_entry.max(ent_t) + SIM_TAIL_MS;
        let mut list = self.before(diverge);
        list.push(Moment::new(diverge, "band", Vec::new()).slot("fix"));
        list.push(Moment::new(t_entry, "entry", vec![who.clone()]).slot("fix"));
        self.overlays.extend(star.map(|_| "star"));
        self.sim = Some(Sim {
            t0: None,
            t1: s1,
            diverge,
            cast: vec![(ent, Some(ent_t))],
            edits: Vec::new(),
            enemies_at: t_entry,
            enemy_kill: sc.extra.related,
            kills: Vec::new(),
            overlays: star.map(|star| (star, t_entry, s1)).into_iter().collect(),
            band: Some([diverge, t_entry]),
            bars: Vec::new(),
            moments: sorted(list),
        });
        // before D the simulation is the replay, and before buy_end nobody has a frame
        let ok = self.track(ent, diverge.max(rd.buy_end), ent_t);
        self.row("S11", who, "SV", ok);
        self.enemy_marks(t_entry, sc.extra.related);
        self.nothing_after(diverge, &[], &[]);
    }
}

/// A rotate hold (TA-2b B.4, H3): the departing defender stays on their own departure frame until the guarded execute.
/// `None` when the hold fails S10/S11 (`track`). The snapshot markers are the alive attackers without a contemporary
/// sample: their latest alive, sampled frame at most 3 s before the hold.
#[allow(clippy::too_many_arguments)]
pub(crate) fn rotate(
    cx: &Context<'_>,
    sc: &Scene,
    ps: i64,
    hold: i64,
    left: i64,
    from: Option<&str>,
    t_ex: i64,
    site: Option<&str>,
    alive: &dyn Fn(i64, i64) -> bool,
) -> Option<(Evidence, Value)> {
    let rd = cx.round;
    let mut b = builder(cx, sc);
    b.actual = (rd.buy_end, rd.end, Vec::new());
    let edit = Edit {
        ps,
        hold,
        go: None,
        until: hold,
    };
    if !b.check_edit(&edit, true) {
        return None;
    }
    let lab = b.lab(ps);
    let t1 = t_ex + SIM_TAIL_MS;
    b.overlays.push("hold");
    b.sim = Some(Sim {
        t0: Some(rd.buy_end.max(hold - SIM_LEAD_MS)),
        t1,
        diverge: hold,
        cast: Vec::new(),
        edits: vec![edit],
        enemies_at: hold,
        enemy_kill: None,
        kills: Vec::new(),
        overlays: Vec::new(),
        band: None,
        bars: Vec::new(),
        moments: vec![
            Moment::new(hold, "hold", vec![lab.clone()])
                .slot("fix")
                .facts(json!({"from": from})),
            Moment::new(t_ex, "exec", vec![lab])
                .slot("fix")
                .facts(json!({"site": site, "from": from})),
        ],
    });
    b.row(
        "S13",
        Value::Null,
        "INV",
        hold <= left && left - hold <= STEP_MS && t_ex > hold,
    );
    b.enemy_marks(hold, None);
    for p in cx.data.players.iter().filter(|p| p.team != cx.team) {
        if b.marks.iter().any(|m| m.ps == p.ps) || !alive(p.ps, hold) {
            continue;
        }
        if let Some((f, _)) = rd.before(p.ps, hold).filter(|(f, _)| f.alive && hold - f.t <= 3000) {
            b.marks.push(Mark { ps: p.ps, label: p.label.clone(), at: "snap", t: f.t });
        }
    }
    b.nothing_after(hold, &[], &[]);
    b.own_track_sampling();
    Some((b.evidence(), b.plain_script()))
}

/// Is this the drawn waiting ring of one frame?
fn ghost_at(e: &El, ps: i64, t: i64) -> bool {
    e.typ == "ghost" && matches!(&e.src, Some(Source::Frame(f)) if f.ps == ps && f.t == t)
}

fn ms(seconds: f64) -> i64 {
    (seconds * 1000.0).round_ties_even() as i64
}

fn gaps(frames: &[Frame]) -> bool {
    frames.windows(2).any(|w| w[1].t - w[0].t > GAP_TOL_MS)
}

/// Engine track time shown at simulation time tau for a hold edit.
fn track_time(e: &Edit, tau: i64) -> i64 {
    let t = if tau < e.hold {
        tau
    } else {
        match e.go {
            Some(go) if tau >= go => e.hold + (tau - go),
            _ => e.hold,
        }
    };
    t.min(e.until)
}

/// positionAt of the replay model: the last sample at or before t, interpolated within one step, never across a gap,
/// a dead sample or the player's own death.
fn interpolate(frames: &[Frame], t: i64, deaths: &[i64]) -> Option<P> {
    let i = frames.partition_point(|f| f.t <= t).checked_sub(1)?;
    let p = &frames[i];
    let a = p.seen()?;
    if t - p.t > STEP_MS || deaths.iter().any(|d| p.t < *d && *d <= t) {
        return None;
    }
    let next = frames
        .get(i + 1)
        .filter(|q| q.t - p.t <= STEP_MS)
        .and_then(|q| q.seen().map(|uv| (q.t, uv)));
    Some(match next {
        Some((qt, b)) => {
            let w = (t - p.t) as f64 / (qt - p.t) as f64;
            [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w]
        }
        None => a,
    })
}

/// Distance (map units) from p to the player's recorded polyline: alive frames, segments within one step.
fn polyline_distance(frames: &[Frame], p: P) -> f64 {
    let mut best = f64::INFINITY;
    for w in frames.windows(2) {
        if let (Some(a), Some(b)) = (w[0].seen(), w[1].seen()) {
            if w[1].t - w[0].t <= STEP_MS {
                best = best.min(segment_distance(p, a, b));
            }
        }
    }
    for a in frames.iter().filter_map(Frame::seen) {
        best = best.min((p[0] - a[0]).hypot(p[1] - a[1]));
    }
    best
}

fn segment_distance(p: P, a: P, b: P) -> f64 {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let l = dx * dx + dy * dy;
    let w = if l == 0.0 {
        0.0
    } else {
        (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l).clamp(0.0, 1.0)
    };
    (p[0] - a[0] - w * dx).hypot(p[1] - a[1] - w * dy)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(t: i64, u: f64) -> Frame {
        Frame {
            t,
            uv: Some([u, 0.0]),
            alive: true,
        }
    }

    /// The synthetic trade, with one thing broken between the checks and the decision.
    fn broken(fault: impl Fn(&mut Builder<'_>)) -> Built {
        let (con, input) = crate::schematics::tests::synthetic();
        crate::schematics::tests::with_scene(&con, &input, |cx, sc| {
            let mut b = builder(cx, sc);
            b.trade();
            assert!(b.sim.is_some() && b.unavailable.is_none());
            fault(&mut b);
            b.settle()
        })
    }

    fn outcome(built: &Built) -> (bool, Option<&str>, Option<&str>) {
        let s = &built.script;
        (
            !s["sim"].is_null(),
            s["sim_unavailable"].as_str(),
            built.script_reason,
        )
    }

    /// 3.3 (ruling 3): what each failed animation check turns into.
    #[test]
    fn failed_checks_become_the_right_code() {
        assert_eq!(outcome(&broken(|_| ())), (true, None, None));
        let lost = (false, Some("check_failed"), None);
        // S15: a kill after the divergence that is not the scene's own, and one whose victim is re-timed
        for (kills, cast) in [
            (vec![7, 8], vec!["Blue A"]),
            (vec![8], vec!["Blue A"]),
            (vec![7], vec![]),
        ] {
            let built = broken(|b| b.nothing_after(7200, &kills, &cast));
            assert_eq!(outcome(&built), lost);
            assert_eq!(built.script["checks"]["S15"], false);
        }
        // S12: the divergence lies before the actual window
        let built = broken(|b| b.nothing_after(100, &[7], &["Blue A"]));
        assert_eq!(
            (outcome(&built), &built.script["checks"]["S12"]),
            (lost, &json!(false))
        );
        // S16: the simulation asks for a time the player has no recorded position at
        let built = broken(|b| {
            b.sim.as_mut().unwrap().edits[0] = Edit {
                ps: 2,
                hold: -500,
                go: None,
                until: -500,
            };
            b.own_track_sampling();
        });
        assert_eq!(
            (outcome(&built), &built.script["checks"]["S16"]),
            (lost, &json!(false))
        );
        for code in ["S10", "S14"] {
            let built = broken(|b| {
                b.row(code, Value::Null, "SV", false);
            });
            assert_eq!(outcome(&built), lost, "{code}");
        }
        // S11 alone is a gap in the track; without a movement witness, or next to another failure, a failed check
        let gap = |b: &mut Builder<'_>| {
            b.row("S11", "Blue B", "SV", false);
        };
        assert_eq!(outcome(&broken(gap)), (false, Some("track_gap"), None));
        let built = broken(|b| {
            gap(b);
            b.s11_witness_failed = true;
        });
        assert_eq!(outcome(&built), lost);
        let built = broken(|b| {
            gap(b);
            b.row("S16", Value::Null, "INV", false);
        });
        assert_eq!(outcome(&built), lost);
        // 3.11 reasons come before the checks; S13 empties the script whatever else failed
        let built = broken(|b| {
            b.unavailable = Some("hold_before_window");
            gap(b);
        });
        assert_eq!(outcome(&built), (false, Some("hold_before_window"), None));
        let built = broken(|b| {
            b.row("S13", "death", "SV", false);
            gap(b);
        });
        assert!(built.script.is_null());
        assert_eq!(built.script_reason, Some("moment_check_failed"));
        // a row with nothing to check is neither a pass nor a failure
        let built = broken(|b| {
            b.row("S13", "util", "AV", true);
            b.row("S14", Value::Null, "AV", false);
        });
        assert_eq!(outcome(&built), (true, None, None));
        assert!(built
            .checks
            .stored()
            .contains(&json!(["S13", "util", "AV", "unavailable", true])));
    }

    #[test]
    fn sampling_never_leaves_the_recorded_track() {
        let frames = [
            frame(0, 0.0),
            frame(200, 2.0),
            frame(400, 4.0),
            frame(1000, 9.0),
        ];
        let edit = Edit {
            ps: 1,
            hold: 200,
            go: Some(700),
            until: 400,
        };
        assert_eq!(track_time(&edit, 100), 100);
        assert_eq!(track_time(&edit, 650), 200);
        assert_eq!(track_time(&edit, 800), 300);
        assert_eq!(track_time(&edit, 5000), 400);
        assert_eq!(interpolate(&frames, 100, &[]), Some([1.0, 0.0]));
        assert_eq!(interpolate(&frames, 600, &[]), Some([4.0, 0.0]));
        assert_eq!(
            interpolate(&frames, 700, &[]),
            None,
            "a gap is never bridged"
        );
        assert_eq!(
            interpolate(&frames, 350, &[300]),
            None,
            "nothing after the player's own death"
        );
        assert_eq!(interpolate(&frames, -1, &[]), None);
        assert_eq!(polyline_distance(&frames, [3.0, 0.5]), 0.5);
        assert_eq!(
            polyline_distance(&frames, [6.5, 0.0]),
            2.5,
            "no segment across a gap"
        );
    }
}
