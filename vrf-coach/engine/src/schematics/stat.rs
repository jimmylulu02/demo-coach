//! Static scenes: the elements of both layers and the checks T/R/E, ROLL and S1-S9 (3.3). A failed hard check drops
//! the scene; a failed soft check only removes one correction or one optional element.
use super::{
    data::{
        Data, ExecFacts, Frame, KillEvent, Moves, ReplayKill, RetakeFacts, Round, Utility,
        FRAME_TOL_M, FRESH_MS, P,
    },
    EntryFact, KillFact, Kind, RoundFacts,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeSet;

// The same values as research/ai2/schematics.py.
pub const TRADE_WINDOW_MS: i64 = 3000;
const GHOST_BEHIND_MS: i64 = 1500; // trade spot: the victim's own position 1.5 s before dying
const MOVE_MIN_M: f64 = 2.0; // the victim moved this much in those 1.5 s
const SPACING_MARGIN_M: f64 = 2.0; // the nearest teammate was this much farther than the spot
pub const SPIKE_S: f64 = 45.0;
pub const DEFUSE_S: f64 = 7.0;
pub const RUN_M_S: f64 = 5.4; // rifle run speed, only for the straight-line estimate
pub const DOORSTEP_MS: i64 = 1000; // waiting spot: own position 1 s before arrival ...
const DOORSTEP_MAX_BACK_MS: i64 = 2000; // ... or up to 2 s earlier when that one is already on site
pub const MIN_SPARE_S: f64 = 3.0;
const EXEC_KILL_WINDOW_MS: i64 = 5000;
pub const UTIL_WINDOW_MS: [i64; 2] = [-8000, 10000];
/// exec.kinds; retake.util_before also counts traps.
pub const UTIL_KINDS: [&str; 6] = ["smoke", "flash", "stun", "molly", "recon", "wall"];

/// One check row as it is stored.
pub struct Row {
    pub code: &'static str,
    pub target: Value,
    pub class: &'static str,
    pub ok: bool,
    pub hard: bool,
}

#[derive(Default)]
pub struct Checks(pub Vec<Row>);

impl Checks {
    pub fn add(
        &mut self,
        code: &'static str,
        target: Value,
        class: &'static str,
        ok: bool,
        hard: bool,
    ) -> bool {
        self.0.push(Row {
            code,
            target,
            class,
            ok,
            hard,
        });
        ok
    }
    pub fn ok(&self) -> bool {
        self.0.iter().all(|r| r.ok || !r.hard)
    }
    /// [code, target, class, result, hard]: no text, no positions. AV rows are unavailable, never a pass.
    pub fn stored(&self) -> Vec<Value> {
        self.0
            .iter()
            .map(|r| {
                let result = match (r.class, r.ok) {
                    ("AV", _) => "unavailable",
                    (_, true) => "pass",
                    (_, false) => "fail",
                };
                json!([r.code, r.target, r.class, result, r.hard])
            })
            .collect()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Who {
    Killer,
    Victim,
}

#[derive(Clone)]
pub enum Engine {
    Anchor { plant_ms: i64 },
    Arrival { at: i64 },
    Entry { entry_ms: i64, lane: String },
}

/// A frame and the condition that makes it relevant.
#[derive(Clone, Default)]
pub struct FrameSource {
    pub ps: i64,
    pub t: i64,
    at: Option<i64>,
    after: Option<i64>,
    before: Option<i64>,
    lane: Option<String>,
    defense: bool,
    off_site: Option<String>,
    engine: Option<Engine>,
}

#[derive(Clone)]
pub enum Source {
    Frame(FrameSource),
    Kill {
        id: Option<i64>,
        t: i64,
        killer: Option<i64>,
        victim: Option<i64>,
        who: Who,
    },
    Spike {
        site: String,
    },
    Util {
        seq: i64,
        site: String,
        window: [i64; 2],
    },
}

pub struct El {
    pub typ: &'static str,
    pub layer: &'static str,
    role: &'static str,
    pub uv: Option<P>,
    r_m: Option<f64>,
    label: Option<(&'static str, Value)>,
    req: bool,
    pub src: Option<Source>,
    actor: Option<String>,
}

impl El {
    fn trail(role: &'static str) -> Self {
        Self {
            typ: "trail",
            layer: "actual",
            role,
            uv: None,
            r_m: None,
            label: None,
            req: false,
            src: None,
            actor: None,
        }
    }
    fn actual(typ: &'static str, role: &'static str, uv: P, src: Source) -> Self {
        Self {
            typ,
            layer: "actual",
            role,
            uv: Some(uv),
            r_m: None,
            label: None,
            req: false,
            src: Some(src),
            actor: None,
        }
    }
    fn fix(typ: &'static str, uv: P, src: Source, label: &'static str, arg: Value) -> Self {
        Self {
            typ,
            layer: "fix",
            role: "fix",
            uv: Some(uv),
            r_m: None,
            label: Some((label, arg)),
            req: true,
            src: Some(src),
            actor: None,
        }
    }
    fn label(mut self, kind: &'static str, arg: Value) -> Self {
        self.label = Some((kind, arg));
        self
    }
    fn required(mut self, actor: &str) -> Self {
        self.req = true;
        self.actor = Some(actor.to_owned());
        self
    }
    /// The per-element source check.
    fn code(&self) -> &'static str {
        match self.src.as_ref() {
            Some(Source::Frame(_)) if self.typ == "star" => "S7",
            Some(Source::Frame(_)) if self.typ == "ghost" => "S5",
            Some(Source::Frame(f)) => match f.engine {
                Some(Engine::Arrival { .. }) => "S3",
                Some(Engine::Anchor { .. }) => "S4",
                Some(Engine::Entry { .. }) => "S7",
                None => "S1",
            },
            Some(Source::Kill { .. }) if self.typ == "ring" => "S9",
            Some(Source::Kill { .. }) | None => "S2",
            Some(Source::Spike { .. }) => "S6",
            Some(Source::Util { .. }) => "S8",
        }
    }
    fn stored(&self) -> Value {
        json!({
            "type": self.typ, "layer": self.layer, "role": self.role,
            "uv": self.uv.map(|uv| uv.map(|x| decimals(x, 5))), "r_m": self.r_m,
            "label": self.label.as_ref().map(|(kind, arg)| json!([kind, arg])),
            "req": self.req, "label_req": self.req, "actor": self.actor
        })
    }
}

/// Correctly rounded decimals, as Python's round().
pub fn decimals(x: f64, places: usize) -> f64 {
    format!("{x:.places$}").parse().unwrap_or(x)
}

pub enum Outcome {
    NotApplicable,
    Dropped,
    Drawn,
}

/// A retaker: the arrival and the waiting spot, when it has one.
pub struct Retaker {
    pub ps: i64,
    pub label: String,
    pub t: i64,
    pub at: Frame,
    pub wait: Option<(i64, P)>,
}

/// What the script needs again.
#[derive(Default)]
pub struct Extra {
    pub near: i64,
    pub kill: i64,
    pub rows: Vec<Retaker>,
    pub anchors: Vec<i64>,
    pub entrant: i64,
    pub entrant_frame: i64,
    pub related: Option<i64>,
}

pub struct Scene {
    pub kind: Kind,
    pub checks: Checks,
    pub elements: Vec<El>,
    pub near: Vec<usize>,
    pub subject: Value,
    pub anchor_ms: i64,
    pub replay_fact: &'static str,
    pub coverage: Vec<(&'static str, bool)>,
    /// Every step ran; a hard check may still have failed.
    complete: bool,
    pub extra: Extra,
}

impl Scene {
    /// A scene with no elements: the frame of a rotate hold (TA-2b), which has no static scene.
    pub(crate) fn blank() -> Self {
        Self::new(Kind::Exec, "")
    }
    fn new(kind: Kind, replay_fact: &'static str) -> Self {
        Self {
            kind,
            replay_fact,
            checks: Checks::default(),
            elements: Vec::new(),
            near: Vec::new(),
            subject: Value::Null,
            anchor_ms: 0,
            coverage: Vec::new(),
            complete: false,
            extra: Extra::default(),
        }
    }
    pub fn outcome(&self) -> Outcome {
        if self.checks.ok() && self.complete {
            Outcome::Drawn
        } else if self.checks.0.first().is_some_and(|c| !c.ok) {
            Outcome::NotApplicable
        } else {
            Outcome::Dropped
        }
    }
    pub fn covers(&self, name: &str) -> bool {
        self.coverage.iter().any(|(k, v)| *k == name && *v)
    }
    pub fn mode(&self) -> &'static str {
        if ["ghost", "wait", "ring"].iter().any(|k| self.covers(k)) {
            "position"
        } else if self.coverage.iter().any(|(_, v)| *v) {
            "timing"
        } else {
            "actual"
        }
    }
    pub fn coverage_json(&self) -> Value {
        Value::Object(
            self.coverage
                .iter()
                .map(|(k, v)| ((*k).to_owned(), json!(v)))
                .collect::<Map<_, _>>(),
        )
    }
    pub fn elements_json(&self) -> Value {
        self.elements
            .iter()
            .map(El::stored)
            .collect::<Vec<_>>()
            .into()
    }
    pub fn index(&self, typ: &str) -> Option<usize> {
        self.elements.iter().position(|e| e.typ == typ)
    }
    fn pp(&mut self, code: &'static str, ok: bool) -> bool {
        self.checks.add(code, Value::Null, "PP", ok, true)
    }
    fn sv(&mut self, code: &'static str, ok: bool) -> bool {
        self.checks.add(code, Value::Null, "SV", ok, true)
    }
    fn soft(&mut self, code: &'static str, class: &'static str, ok: bool) -> bool {
        self.checks.add(code, Value::Null, class, ok, false)
    }
    /// Every named player is drawn as a required element.
    fn roll_call(&mut self, named: &BTreeSet<&str>) {
        let ok = named.iter().all(|n| {
            self.elements.iter().any(|e| {
                e.req && matches!(e.typ, "marker" | "death") && e.actor.as_deref() == Some(n)
            })
        });
        self.checks.add("ROLL", Value::Null, "INV", ok, true);
    }
    fn set_near(&mut self, points: &[P]) {
        self.near = points
            .iter()
            .filter_map(|p| self.elements.iter().position(|e| e.uv == Some(*p)))
            .collect();
    }
}

/// Round countdown m:ss, rounded up.
pub fn clock(ms: i64, buy_end: i64) -> String {
    let s = (100_000 - (ms - buy_end) + 999).div_euclid(1000).max(0);
    format!("{}:{:02}", s / 60, s % 60)
}

/// The one displayed round time (TD-2 R8; the TypeScript twin is `app/src/round-clock.ts` `roundTime`): the countdown
/// before the round's plant, `+N.N` seconds from the plant on.
pub fn round_time(ms: i64, buy_end: i64, plant: Option<i64>) -> String {
    match plant {
        Some(p) if ms >= p => format!("+{}", tenths(ms - p)),
        _ => clock(ms, buy_end),
    }
}

/// "N.N" seconds, half away from zero.
pub fn tenths(ms: i64) -> String {
    let t = (ms.abs() + 50) / 100;
    format!("{}{}.{}", if ms < 0 { "-" } else { "" }, t / 10, t % 10)
}

/// One candidate: the data of its round and the facts of its team.
pub struct Context<'a> {
    pub data: &'a Data,
    pub moves: &'a Moves,
    pub round: &'a Round,
    pub team: &'a str,
    pub facts: &'a RoundFacts,
    pub r: i64,
}

impl Context<'_> {
    pub fn scene(&self, kind: Kind) -> Scene {
        match kind {
            Kind::Trade => self.trade(),
            Kind::Retake => self.retake(),
            Kind::Exec => self.exec(),
        }
    }

    pub fn ours(&self, ps: i64) -> bool {
        self.data.player(ps).is_some_and(|p| p.team == self.team)
    }
    pub fn ours_opt(&self, ps: Option<i64>) -> bool {
        ps.is_some_and(|ps| self.ours(ps))
    }
    pub fn label(&self, ps: i64) -> &str {
        self.data.player(ps).map_or("", |p| &p.label)
    }
    pub fn label_opt(&self, ps: Option<i64>) -> Option<&str> {
        ps.and_then(|ps| self.data.player(ps))
            .map(|p| p.label.as_str())
    }
    /// The DTO form of an event time: '+N.N' from the plant on, else the round clock.
    pub fn dto_time(&self, ms: i64) -> String {
        round_time(ms, self.round.buy_end, self.round.tactic_plant)
    }
    pub fn exec_facts(&self) -> Option<&ExecFacts> {
        self.round.exec.iter().find(|f| f.team == self.team)
    }
    pub fn retake_facts(&self) -> Option<&RetakeFacts> {
        self.round.retake.iter().find(|f| f.team == self.team)
    }
    /// (player, arrival_ms) in arrival order.
    pub fn arrivals(&self) -> Vec<(&str, i64)> {
        self.round
            .arrivals
            .iter()
            .filter(|a| a.team == self.team)
            .map(|a| (a.player.as_str(), a.t))
            .collect()
    }
    pub fn dto_kills(&self, t: i64, killer: Option<i64>, victim: Option<i64>) -> Vec<&KillFact> {
        let (t, killer, victim) = (
            self.dto_time(t),
            self.label_opt(killer),
            self.label_opt(victim),
        );
        self.facts
            .kills
            .iter()
            .filter(|k| {
                k.t == t && k.killer.as_deref() == killer && Some(k.victim.as_str()) == victim
            })
            .collect()
    }
    pub fn on_site(&self, uv: P, site: &str) -> bool {
        self.data.zone(uv) == (Some(site), Some("defense"))
    }
    /// The waiting-spot rule: own frame 1 s before `t_arr`, stepping back up to 2 s more; alive, fresh, strictly before
    /// the arrival and outside the lane's defense zone.
    pub fn doorstep(&self, ps: i64, t_arr: i64, site: &str) -> Option<(i64, P)> {
        (0..=DOORSTEP_MAX_BACK_MS / 200)
            .map(|i| t_arr - DOORSTEP_MS - 200 * i)
            .find_map(|t| {
                self.round
                    .fresh(ps, t)
                    .filter(|(ft, p)| *ft < t_arr && !self.on_site(*p, site))
            })
    }
    fn counted(&self, u: &Utility, kind: Kind) -> bool {
        UTIL_KINDS.contains(&u.kind.as_str()) || (kind == Kind::Retake && u.kind == "trap")
    }

    fn trade(&self) -> Scene {
        let mut sc = Scene::new(Kind::Trade, "round.deaths_traded");
        let (rd, data) = (self.round, self.data);
        let untraded: Vec<&KillEvent> = rd
            .kill_events
            .iter()
            .filter(|k| {
                k.victim_team.as_deref() == Some(self.team)
                    && !k.post_round
                    && !k.traded
                    && k.killer.is_some()
                    && k.killer != k.victim
            })
            .collect();
        if !sc.pp("T1", self.facts.side == "attack" && !untraded.is_empty()) {
            return sc;
        }
        let k = untraded[0];
        sc.subject = json!({"kill_id": k.id});
        let t_d = k.t;
        let dto: Vec<_> = self
            .dto_kills(t_d, k.killer, k.victim)
            .into_iter()
            .filter(|x| x.traded_3s == Some(false))
            .collect();
        sc.pp("T2", dto.len() == 1);
        let same = rd.kills_like(t_d, k.killer, k.victim);
        let positions = match same.as_slice() {
            [one] => one.killer_uv.zip(one.victim_uv),
            _ => None,
        };
        sc.sv("T3", positions.is_some());
        let (Some((kpos, vpos)), Some(killer), Some(victim)) = (positions, k.killer, k.victim)
        else {
            return sc;
        };
        sc.sv(
            "T4",
            !rd.replay_kills.iter().any(|x| {
                x.victim == Some(killer)
                    && t_d < x.t
                    && x.t <= t_d + TRADE_WINDOW_MS
                    && self.ours_opt(x.killer)
            }),
        );
        let last = rd.before(victim, t_d);
        sc.sv(
            "T5",
            last.is_some_and(|(f, p)| t_d - f.t <= FRESH_MS && data.meters(p, vpos) <= FRAME_TOL_M),
        );
        let mates: Vec<(i64, i64, P)> = data
            .players
            .iter()
            .filter(|p| p.team == self.team && p.ps != victim)
            .filter_map(|p| rd.fresh(p.ps, t_d).map(|(t, uv)| (p.ps, t, uv)))
            .collect();
        let mut near: Option<(f64, (i64, i64, P))> = None;
        for m in &mates {
            let d = data.meters(m.2, vpos);
            if near.is_none_or(|(best, _)| d < best) {
                near = Some((d, *m));
            }
        }
        let fact_m = k.nearest_teammate_m;
        let dto_m = dto.first().and_then(|x| x.mate_m);
        let agrees = near.is_some_and(|(d, _)| {
            fact_m.is_some_and(|f| {
                (d - f).abs() <= FRAME_TOL_M && dto_m == Some((f + 0.5).floor() as i64)
            })
        });
        sc.sv("T6", agrees);
        let Some((near_m, (near, near_t, near_uv))) = near.filter(|_| agrees) else {
            return sc;
        };
        // the trade spot, checked on its own
        let ghost = rd.fresh(victim, t_d - GHOST_BEHIND_MS);
        let path: Vec<P> = rd
            .frames_in(victim, t_d - GHOST_BEHIND_MS, t_d)
            .iter()
            .filter_map(|f| f.uv)
            .collect();
        let walk: f64 = path.windows(2).map(|w| data.meters(w[0], w[1])).sum();
        let ghost_ok = sc.soft("T7", "INV", ghost.is_some() && walk >= MOVE_MIN_M);
        let spacing = sc.soft(
            "T8",
            "INV",
            ghost_ok
                && ghost.is_some_and(|(_, g)| near_m > data.meters(g, vpos) + SPACING_MARGIN_M),
        );
        sc.coverage = vec![("ghost", spacing)];
        sc.anchor_ms = t_d;
        sc.extra.near = near;
        sc.extra.kill = k.id;
        for _ in mates.iter().filter(|m| m.0 != near) {
            sc.elements.push(El::trail("path"));
        }
        sc.elements.push(El::trail("us"));
        let frame = |ps, t| {
            Source::Frame(FrameSource {
                ps,
                t,
                at: Some(t_d),
                ..FrameSource::default()
            })
        };
        for &(ps, t, uv) in mates.iter().filter(|m| m.0 != near) {
            sc.elements.push(
                El::actual("marker", "us", uv, frame(ps, t))
                    .label("agent", json!({"who": self.label(ps)})),
            );
        }
        sc.elements.push(
            El::actual("marker", "us", near_uv, frame(near, near_t))
                .label("near", json!({"who": self.label(near), "m": dto_m}))
                .required(self.label(near)),
        );
        let kill = |who| Source::Kill {
            id: Some(k.id),
            t: t_d,
            killer: Some(killer),
            victim: Some(victim),
            who,
        };
        sc.elements.push(
            El::actual("death", "us", vpos, kill(Who::Victim))
                .label("victim", json!({"who": self.label(victim)}))
                .required(self.label(victim)),
        );
        sc.elements.push(
            El::actual("marker", "them", kpos, kill(Who::Killer))
                .label("killer", json!({"who": self.label(killer)}))
                .required(self.label(killer)),
        );
        if let Some((t, uv)) = ghost.filter(|_| spacing) {
            let src = FrameSource {
                ps: victim,
                t,
                at: Some(t_d - GHOST_BEHIND_MS),
                ..FrameSource::default()
            };
            sc.elements.push(El::fix(
                "ghost",
                uv,
                Source::Frame(src),
                "ghost",
                Value::Null,
            ));
        }
        if !self.verify(&mut sc) {
            return sc;
        }
        sc.set_near(&[vpos, kpos, near_uv]);
        sc.roll_call(&BTreeSet::from([
            self.label(victim),
            self.label(killer),
            self.label(near),
        ]));
        sc.complete = true;
        sc
    }

    fn retake(&self) -> Scene {
        let mut sc = Scene::new(Kind::Retake, "retake.arrivals");
        let (rd, data) = (self.round, self.data);
        let ours = self
            .facts
            .retake
            .as_ref()
            .filter(|rt| rt.ours && rt.arrivals.len() >= 2);
        sc.pp("R1", ours.is_some());
        let Some(rt) = ours else { return sc };
        let plant = self.facts.plant.as_ref();
        let (Some(fact), Some(plant_ms), Some(site), Some(spike)) = (
            self.retake_facts(),
            rd.tactic_plant,
            plant.and_then(|p| p.site.as_deref()),
            rd.plant_uv,
        ) else {
            sc.pp("R2", false); // the request has a retake, the import tables have no plant for it
            return sc;
        };
        sc.pp(
            "R2",
            fact.plant_ms == Some(plant_ms)
                && Some(clock(plant_ms, rd.buy_end)) == plant.and_then(|p| p.clock.clone()),
        );
        let eng = self.arrivals();
        let same = eng.len() == rt.arrivals.len()
            && eng.iter().zip(&rt.arrivals).all(|((who, t), a)| {
                data.by_label(who).is_some()
                    && *who == a.who
                    && format!("+{}", tenths(t - plant_ms)) == a.t
            });
        sc.pp("R3", same);
        let mut rows = Vec::new();
        let mut on_site = true;
        for (who, t) in eng.iter().take(rt.arrivals.len()) {
            let at = data
                .by_label(who)
                .and_then(|p| rd.after(p.ps, *t).map(|(f, uv)| (p, f, uv)));
            on_site &= at.as_ref().is_some_and(|(_, f, uv)| {
                f.alive && f.t - t <= FRESH_MS && self.on_site(*uv, site)
            });
            if let Some((p, f, _)) = at {
                rows.push(Retaker {
                    ps: p.ps,
                    label: p.label.clone(),
                    t: *t,
                    at: f,
                    wait: None,
                });
            }
        }
        sc.sv("R4", on_site);
        let anchors: Vec<Option<i64>> = fact
            .anchor_players
            .iter()
            .map(|a| data.by_label(a).map(|p| p.ps))
            .collect();
        let mut have: Vec<&str> = anchors.iter().flatten().map(|ps| self.label(*ps)).collect();
        let mut want: Vec<&str> = rt.anchor_players.iter().map(String::as_str).collect();
        have.sort_unstable();
        want.sort_unstable();
        sc.pp(
            "R5",
            have == want && Some(anchors.len() as i64) == rt.anchors,
        );
        if !sc.checks.ok() {
            return sc;
        }
        for x in &mut rows {
            x.wait = self.doorstep(x.ps, x.t, site);
        }
        let waits = sc.soft("R6", "INV", rows.iter().all(|x| x.wait.is_some()));
        let budget = self.budget(&rows, plant_ms, spike);
        let budget_ok = sc.soft(
            "R7",
            "INV",
            waits && budget.spare.is_some_and(|s| s >= MIN_SPARE_S),
        );
        sc.coverage = vec![("wait", budget_ok)];
        sc.anchor_ms = if budget_ok { budget.go_ms } else { rows[0].t };
        sc.subject = json!({
            "arrivals": rows.iter().map(|x| x.label.as_str()).collect::<Vec<_>>(), "plant_round": self.r
        });
        let deaths: Vec<&ReplayKill> = rd
            .replay_kills
            .iter()
            .filter(|k| k.t >= plant_ms && self.ours_opt(k.victim) && k.victim_uv.is_some())
            .collect();
        let kill_src = |k: &ReplayKill| Source::Kill {
            id: self.kill_id(k),
            t: k.t,
            killer: k.killer,
            victim: k.victim,
            who: Who::Victim,
        };
        let mut placed = Vec::new();
        let mut named = BTreeSet::new();
        for &a in anchors.iter().flatten() {
            let Some((t, uv)) = rd.fresh(a, plant_ms) else {
                continue;
            };
            placed.push(a);
            named.insert(self.label(a));
            let src = FrameSource {
                ps: a,
                t,
                at: Some(plant_ms),
                lane: Some(site.to_owned()),
                engine: Some(Engine::Anchor { plant_ms }),
                ..FrameSource::default()
            };
            sc.elements.push(
                El::actual("marker", "us", uv, Source::Frame(src))
                    .label("anchor", json!({"who": self.label(a), "site": site}))
                    .required(self.label(a)),
            );
            if let Some(k) = deaths.iter().find(|k| k.victim == Some(a)) {
                sc.elements.push(
                    El::actual("death", "us", k.victim_uv.unwrap_or_default(), kill_src(k))
                        .label(
                            "dead",
                            json!({"who": self.label(a), "clock": self.dto_time(k.t)}),
                        )
                        .required(self.label(a)),
                );
            }
        }
        sc.elements.push({
            let mut e = El::actual(
                "spike",
                "them",
                spike,
                Source::Spike {
                    site: site.to_owned(),
                },
            )
            .label("spike", Value::Null);
            e.req = true;
            e
        });
        let mut near = vec![spike];
        for (x, a) in rows.iter().zip(&rt.arrivals) {
            sc.elements.push(El::trail("us"));
            let Some(uv) = x.at.uv else { continue };
            near.push(uv);
            named.insert(x.label.as_str());
            let src = FrameSource {
                ps: x.ps,
                t: x.at.t,
                after: Some(x.t),
                lane: Some(site.to_owned()),
                defense: true,
                engine: Some(Engine::Arrival { at: x.t }),
                ..FrameSource::default()
            };
            sc.elements.push(
                El::actual("marker", "us", uv, Source::Frame(src))
                    .label("arr", json!({"who": x.label, "t": a.t}))
                    .required(&x.label),
            );
            if let Some((t, uv)) = x.wait.filter(|_| budget_ok) {
                let src = FrameSource {
                    ps: x.ps,
                    t,
                    before: Some(x.t),
                    off_site: Some(site.to_owned()),
                    ..FrameSource::default()
                };
                sc.elements.push(El::fix(
                    "ghost",
                    uv,
                    Source::Frame(src),
                    "wait",
                    json!({"who": x.label}),
                ));
            }
        }
        for k in &deaths {
            let Some((victim, uv)) = k.victim.zip(k.victim_uv) else {
                continue;
            };
            if !placed.contains(&victim) && !rows.iter().any(|x| x.ps == victim) {
                sc.elements.push(El::actual("death", "us", uv, kill_src(k)));
            }
        }
        if self.verify(&mut sc) {
            sc.set_near(&near);
            sc.roll_call(&named);
            sc.complete = true;
        }
        sc.extra.rows = rows;
        sc.extra.anchors = anchors.into_iter().flatten().collect();
        sc
    }

    fn exec(&self) -> Scene {
        let mut sc = Scene::new(Kind::Exec, "exec.kinds");
        let (rd, data) = (self.round, self.data);
        let ex = self.facts.exec.as_ref().filter(|e| e.ours);
        let missing = self.missing();
        let entry = ex
            .and_then(|e| e.entry.as_ref())
            .and_then(|e| Some((e.who.as_deref()?, e)));
        sc.pp("E1", entry.is_some() && !missing.is_empty());
        let (Some(ex), Some((who, entry)), false) = (ex, entry, missing.is_empty()) else {
            return sc;
        };
        let times = self
            .exec_facts()
            .and_then(|f| Some((f, f.exec_ms?, f.entry_ms?)));
        let (Some((fact, t_exec, t_entry)), Some(site)) = (times, ex.site.as_deref()) else {
            sc.pp("E2", false); // the request has an execute, the import tables have no times for it
            return sc;
        };
        let has_clock = |t, c: &Option<String>| Some(clock(t, rd.buy_end)) == *c;
        sc.pp("E2", has_clock(t_exec, &ex.clock));
        let ent = fact.entry_first.as_deref().and_then(|l| data.by_label(l));
        let EntryFact {
            clock: entry_clock, ..
        } = entry;
        sc.pp(
            "E3",
            ent.is_some_and(|p| p.label == who) && has_clock(t_entry, entry_clock),
        );
        let window = [t_exec + UTIL_WINDOW_MS[0], t_exec + UTIL_WINDOW_MS[1]];
        let used: Vec<&Utility> = rd
            .utility
            .iter()
            .filter(|u| {
                (window[0]..=window[1]).contains(&u.t)
                    && self.ours(u.ps)
                    && u.lane.as_deref() == Some(site)
                    && self.counted(u, Kind::Exec)
            })
            .collect();
        let seen: BTreeSet<&str> = used.iter().map(|u| u.kind.as_str()).collect();
        let kinds: BTreeSet<&str> = ex.kinds.iter().flatten().map(String::as_str).collect();
        sc.pp("E4", seen == kinds);
        // of the two frames around the entry, the one nearest the engine's own entry sample
        let mut ent_f: Option<(f64, i64, P, bool)> = None;
        if let Some(p) = ent {
            let sample = self.moves.at(p.ps, t_entry).map(|xy| data.to_uv(xy));
            let before = rd.fresh(p.ps, t_entry).map(|(t, uv)| (t, uv, false));
            let after = rd
                .after(p.ps, t_entry)
                .filter(|(f, _)| f.alive)
                .map(|(f, uv)| (f.t, uv, true));
            for (t, uv, later) in before.into_iter().chain(after) {
                let d = sample.map_or(0.0, |s| data.meters(uv, s));
                if (t - t_entry).abs() <= FRESH_MS && ent_f.is_none_or(|(best, ..)| d < best) {
                    ent_f = Some((d, t, uv, later));
                }
            }
        }
        sc.checks
            .add("E5", Value::Null, "INV", ent_f.is_some(), true);
        let (Some(p), Some((_, ent_t, ent_uv, later)), true) = (ent, ent_f, sc.checks.ok()) else {
            return sc;
        };
        let ent = p.ps;
        // the first relevant enemy kill, on kill_events and replay_kills independently
        let related = rd
            .kill_events
            .iter()
            .filter(|k| {
                k.victim_team.as_deref() == Some(self.team)
                    && k.killer.is_some()
                    && k.killer_team.as_deref() != Some(self.team)
                    && !k.post_round
                    && k.t < rd.end
                    && (t_entry..=t_entry + EXEC_KILL_WINDOW_MS).contains(&k.t)
            })
            .find_map(
                |k| match rd.kills_like(k.t, k.killer, k.victim).as_slice() {
                    [one] => {
                        let (kpos, vpos) = one.killer_uv.zip(one.victim_uv)?;
                        (k.victim == Some(ent) || data.zone(vpos).0 == Some(site))
                            .then_some((k, kpos, vpos))
                    }
                    _ => None,
                },
            );
        sc.soft("E6", "SV", related.is_some());
        let radius = related
            .filter(|_| missing.contains(&"smoke"))
            .and_then(|_| self.smoke_radius());
        let flash = missing.contains(&"flash");
        sc.coverage = vec![("ring", radius.is_some()), ("star", flash), ("band", true)];
        sc.anchor_ms = t_entry;
        sc.subject = json!({"exec_round": self.r, "kill_id": related.map(|(k, ..)| k.id)});
        sc.extra.entrant = ent;
        sc.extra.entrant_frame = ent_t;
        sc.extra.related = related.map(|(k, ..)| k.id);
        for q in data.players.iter().filter(|q| q.ps != ent) {
            let Some((t, uv)) = rd.fresh(q.ps, t_entry) else {
                continue;
            };
            let src = Source::Frame(FrameSource {
                ps: q.ps,
                t,
                at: Some(t_entry),
                ..FrameSource::default()
            });
            sc.elements.push(if q.team == self.team {
                El::actual("marker", "us", uv, src).label("agent", json!({"who": q.label}))
            } else {
                El::actual("marker", "them", uv, src)
            });
        }
        for u in &used {
            let Some(uv) = u.uv else { continue };
            let src = Source::Util {
                seq: u.seq,
                site: site.to_owned(),
                window,
            };
            sc.elements
                .push(El::actual("util", "util", uv, src).label("kind", json!(u.kind)));
        }
        sc.elements.push(El::trail("us"));
        let mut src = FrameSource {
            ps: ent,
            t: ent_t,
            ..FrameSource::default()
        };
        *(if later { &mut src.after } else { &mut src.at }) = Some(t_entry);
        let star = src.clone();
        src.engine = Some(Engine::Entry {
            entry_ms: t_entry,
            lane: site.to_owned(),
        });
        sc.elements.push(
            El::actual("marker", "us", ent_uv, Source::Frame(src))
                .label("entrant", json!({"who": p.label}))
                .required(&p.label),
        );
        if flash {
            sc.elements.push(El::fix(
                "star",
                ent_uv,
                Source::Frame(star),
                "star",
                Value::Null,
            ));
        }
        let mut near = vec![ent_uv];
        if let Some((k, kpos, vpos)) = related {
            let kill = |who| Source::Kill {
                id: Some(k.id),
                t: k.t,
                killer: k.killer,
                victim: k.victim,
                who,
            };
            let (killer, victim) = (
                self.label_opt(k.killer).unwrap_or(""),
                self.label_opt(k.victim).unwrap_or(""),
            );
            near.push(kpos);
            sc.elements.push(
                El::actual("marker", "them", kpos, kill(Who::Killer))
                    .label("killer", json!({"who": killer}))
                    .required(killer),
            );
            sc.elements.push(
                El::actual("death", "us", vpos, kill(Who::Victim))
                    .label("dead", json!({"who": victim}))
                    .required(victim),
            );
            if let Some(r_m) = radius {
                let mut ring = El::fix("ring", kpos, kill(Who::Killer), "ring", Value::Null);
                ring.r_m = Some(r_m);
                sc.elements.push(ring);
            }
        }
        if self.verify(&mut sc) {
            sc.set_near(&near);
            sc.roll_call(&BTreeSet::from([p.label.as_str()]));
            sc.complete = true;
        }
        sc
    }

    /// smoke, flash (flash or stun): what our execute lacked.
    pub fn missing(&self) -> Vec<&'static str> {
        let kinds = self
            .facts
            .exec
            .as_ref()
            .and_then(|e| e.kinds.as_deref())
            .unwrap_or_default();
        let has = |k: &str| kinds.iter().any(|x| x == k);
        let mut out = Vec::new();
        if !has("smoke") {
            out.push("smoke");
        }
        if !has("flash") && !has("stun") {
            out.push("flash");
        }
        out
    }

    /// Drawing radius of the reference ring: our recorded smokes, else the reference radii of our smokers.
    fn smoke_radius(&self) -> Option<f64> {
        let class = |agent: &str| self.data.smokes.iter().rev().find(|(a, _)| a == agent);
        let smokers: Vec<_> = self
            .data
            .players
            .iter()
            .filter(|p| p.team == self.team)
            .filter_map(|p| class(&p.agent))
            .collect();
        if smokers.is_empty() {
            return None;
        }
        let own: Vec<f64> = self
            .data
            .smoke_radii
            .iter()
            .filter(|(ps, _)| self.ours(*ps))
            .map(|(_, r)| *r)
            .collect();
        median(own).or_else(|| {
            median(
                smokers
                    .iter()
                    .filter_map(|(_, r)| r.filter(|r| *r > 0.0))
                    .collect(),
            )
        })
    }

    pub fn kill_id(&self, k: &ReplayKill) -> Option<i64> {
        self.round
            .kill_events
            .iter()
            .rev()
            .find(|e| e.t == k.t && e.killer == k.killer && e.victim == k.victim)
            .map(|e| e.id)
    }

    /// The straight-line time budget, when every retaker has a waiting spot.
    pub fn budget(&self, rows: &[Retaker], plant_ms: i64, spike: P) -> Budget {
        let go_ms = rows.iter().map(|x| x.t).max().unwrap_or(plant_ms) - DOORSTEP_MS;
        let waits: Option<Vec<P>> = rows.iter().map(|x| x.wait.map(|w| w.1)).collect();
        let transit = waits.filter(|w| !w.is_empty()).map(|w| {
            w.into_iter()
                .map(|uv| self.data.meters(uv, spike))
                .fold(f64::NEG_INFINITY, f64::max)
                / RUN_M_S
        });
        let go_s = (go_ms - plant_ms) as f64 / 1000.0;
        Budget {
            go_ms,
            transit,
            spare: transit.map(|t| SPIKE_S - (go_s + t + DEFUSE_S)),
        }
    }

    /// Re-check every drawn element against its source. A required element that fails drops the scene (hard); an
    /// optional one is not drawn (soft), and its row has no target.
    fn verify(&self, sc: &mut Scene) -> bool {
        let mut kept = Vec::new();
        for e in std::mem::take(&mut sc.elements) {
            let Some(uv) = e.uv else {
                kept.push(e);
                continue;
            };
            let ok = self.check_source(&e, uv);
            let target = if ok || e.req {
                json!(kept.len())
            } else {
                Value::Null
            };
            sc.checks.add(e.code(), target, "SV", ok, e.req);
            if ok || e.req {
                kept.push(e);
            }
        }
        sc.elements = kept;
        sc.checks.ok()
    }

    fn check_source(&self, e: &El, uv: P) -> bool {
        match &e.src {
            Some(Source::Frame(s)) => {
                self.check_frame(s, uv) && self.moves.witness(self.data, s.ps, s.t, uv)
            }
            // the kill_events comparison is a consistency check: both tables copy the same movement row. The movement
            // witness is the independent part (fix round F4).
            Some(Source::Kill {
                id,
                t,
                killer,
                victim,
                who,
            }) => {
                let ps = match who {
                    Who::Killer => *killer,
                    Who::Victim => *victim,
                };
                self.check_kill(*id, *t, *killer, *victim, *who, uv)
                    && ps.is_some_and(|ps| self.moves.witness(self.data, ps, *t, uv))
            }
            Some(Source::Spike { site }) => self.check_spike(site, uv),
            Some(Source::Util { seq, site, window }) => self.check_util(*seq, site, *window, uv),
            None => false,
        }
    }

    fn check_frame(&self, s: &FrameSource, uv: P) -> bool {
        let (rd, data) = (self.round, self.data);
        if rd.frame_at(s.ps, s.t).and_then(Frame::seen) != Some(uv) {
            return false;
        }
        let within = |d: i64| (0..=FRESH_MS).contains(&d);
        if s.at.is_some_and(|at| !within(at - s.t))
            || s.after.is_some_and(|after| !within(s.t - after))
            || s.before.is_some_and(|before| s.t >= before)
        {
            return false;
        }
        let (lane, zone) = data.zone(uv);
        if s.lane.as_deref().is_some_and(|want| lane != Some(want))
            || (s.defense && zone != Some("defense"))
            || s.off_site
                .as_deref()
                .is_some_and(|site| lane == Some(site) && zone == Some("defense"))
        {
            return false;
        }
        match &s.engine {
            None => true,
            // the engine's anchor sample: tactic_pos at or before the plant
            Some(Engine::Anchor { plant_ms }) => rd
                .tactic_pos
                .iter()
                .rfind(|p| p.ps == s.ps && p.t <= *plant_ms)
                .is_some_and(|p| plant_ms - p.t <= 1000 && p.lane == s.lane),
            // the engine's arrival sample: tactic_pos at the arrival time
            Some(Engine::Arrival { at }) => rd
                .tactic_pos
                .iter()
                .find(|p| p.ps == s.ps && p.t == *at)
                .is_some_and(|p| {
                    p.lane == s.lane
                        && p.zone.as_deref() == Some("defense")
                        && p.xy
                            .is_some_and(|xy| data.meters(data.to_uv(xy), uv) <= FRAME_TOL_M)
                }),
            // the engine's entry sample: movement (or the 1 s sample) at entry_ms. The drawn frame may sit just
            // outside the zone boundary, so the lane and zone test applies to the sample.
            Some(Engine::Entry { entry_ms, lane }) => self
                .moves
                .at(s.ps, *entry_ms)
                .or_else(|| {
                    rd.tactic_pos
                        .iter()
                        .find(|p| p.ps == s.ps && p.t == *entry_ms)
                        .and_then(|p| p.xy)
                })
                .is_some_and(|xy| {
                    let sample = data.to_uv(xy);
                    data.zone(sample) == (Some(lane.as_str()), Some("defense"))
                        && data.meters(sample, uv) <= FRAME_TOL_M
                }),
        }
    }

    fn check_kill(
        &self,
        id: Option<i64>,
        t: i64,
        killer: Option<i64>,
        victim: Option<i64>,
        who: Who,
        uv: P,
    ) -> bool {
        let (rd, data) = (self.round, self.data);
        let same = rd.kills_like(t, killer, victim);
        let [row] = same.as_slice() else { return false };
        let (drawn, ps) = match who {
            Who::Killer => (row.killer_uv, killer),
            Who::Victim => (row.victim_uv, victim),
        };
        let event = id
            .and_then(|id| rd.kill_event(id))
            .filter(|e| e.t == t && e.killer == killer && e.victim == victim);
        let (Some(event), Some(ps)) = (event.filter(|_| drawn == Some(uv)), ps) else {
            return false;
        };
        let xy = match who {
            Who::Killer => event.killer_xy,
            Who::Victim => event.victim_xy,
        };
        xy.is_some_and(|xy| data.meters(data.to_uv(xy), uv) <= FRAME_TOL_M)
            && rd
                .before(ps, t)
                .is_some_and(|(f, p)| t - f.t <= FRESH_MS && data.meters(p, uv) <= FRAME_TOL_M)
    }

    fn check_spike(&self, site: &str, uv: P) -> bool {
        let (rd, data) = (self.round, self.data);
        let (Some(plant), [event]) = (rd.plant_ms, rd.plants.as_slice()) else {
            return false;
        };
        rd.plant_uv == Some(uv)
            && (event.t - plant).abs() <= 50
            && event.site.as_deref() == Some(site)
            && data.spike_planted.iter().filter(|t| **t == plant).count() == 1
            && event
                .xy
                .is_some_and(|xy| data.meters(data.to_uv(xy), uv) <= 0.05)
            && data.zone(uv).0 == Some(site)
    }

    fn check_util(&self, seq: i64, site: &str, window: [i64; 2], uv: P) -> bool {
        let same: Vec<_> = self.round.utility.iter().filter(|u| u.seq == seq).collect();
        let [u] = same.as_slice() else { return false };
        u.uv == Some(uv)
            && self.ours(u.ps)
            && self.counted(u, Kind::Exec)
            && u.lane.as_deref() == Some(site)
            && (window[0]..=window[1]).contains(&u.t)
            && u.t < self.round.end
            && self.data.util_witnessed(self.round, u)
    }

    /// What the copy needs (ruling 7): the window, the lane, our counted effects recorded there before the round end
    /// and the engine's own flags (null: unknown). Only a witnessed effect is source-verified.
    pub fn inputs(&self, kind: Kind) -> Value {
        let (window, site, flags) = match kind {
            Kind::Trade => return Value::Null,
            Kind::Retake => {
                let (Some(f), Some((_, first))) =
                    (self.retake_facts(), self.arrivals().first().copied())
                else {
                    return Value::Null;
                };
                let flags = [
                    ("util_before", f.util_before),
                    ("first_alone", f.first_alone),
                ];
                ([f.plant_ms, Some(first)], f.site.as_deref(), flags)
            }
            Kind::Exec => {
                let Some(f) = self.exec_facts() else {
                    return Value::Null;
                };
                let has = |k: &str| f.kinds.as_ref().map(|kinds| kinds.iter().any(|x| x == k));
                let flash = has("flash").zip(has("stun")).map(|(a, b)| a || b);
                let flags = [("smoke", has("smoke")), ("flash", flash)];
                (
                    UTIL_WINDOW_MS.map(|d| f.exec_ms.map(|t| t + d)),
                    f.site.as_deref(),
                    flags,
                )
            }
        };
        let effects: Vec<Value> = self
            .round
            .utility
            .iter()
            .filter(|u| {
                window[0].is_some_and(|t| t <= u.t)
                    && window[1].is_some_and(|t| u.t <= t)
                    && u.t < self.round.end
                    && self.ours(u.ps)
                    && site.is_some()
                    && u.lane.as_deref() == site
                    && self.counted(u, kind)
            })
            .map(|u| {
                json!({"util_seq": u.seq, "t": u.t, "kind": u.kind, "actor": self.label(u.ps),
                       "witnessed": self.data.util_witnessed(self.round, u)})
            })
            .collect();
        let reason = effects.is_empty().then_some("no_counted_effect_recorded");
        let mut out = json!({"window": window, "site": site, "effects": effects, "reason": reason});
        for (name, flag) in flags {
            out[name] = json!(flag);
        }
        out
    }
}

pub struct Budget {
    pub go_ms: i64,
    pub transit: Option<f64>,
    pub spare: Option<f64>,
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    values.sort_by(f64::total_cmp);
    let n = values.len();
    match n {
        0 => None,
        _ if n % 2 == 1 => Some(values[n / 2]),
        _ => Some((values[n / 2 - 1] + values[n / 2]) / 2.0),
    }
}
