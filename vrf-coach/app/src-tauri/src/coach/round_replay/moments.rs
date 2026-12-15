//! Moments of one view: the general moments every view shares, the scene moments mapped to registry ids, the M1
//! selection and the stored form (docs/ROUND_REPLAY.md C.0, M1, M3). Reference: research/ai2/round_replay_proto.py
//! `general_moments`, `scene_moments`, `select`, `store_moment`.
use super::view::{dto_result_key, truthy, View};
use demo_coach_engine::{
    schematics::Kind,
    timeline::{other_team, Event, EventKind, Evidence, Facts},
};
use serde_json::{json, Map, Value};

const MERGE_EXEC_MS: i64 = 1500;
const MATE_TOL_M: f64 = 2.7;
const TRADE_WINDOW_MS: i64 = 3000;
pub(super) const CAP: usize = 6;
pub(super) const CAP_HARD: usize = 8;

const KIND_ORDER: [&str; 18] = [
    "end", "first_blood", "exec", "entry", "plant", "clutch", "untraded", "trade_kill", "left_early", "arrival",
    "setup15", "death_trade", "death", "anchor_death", "kill_exec", "arrival_n", "util", "untraded3",
];

/// The stored fields each moment template reads (M3 / H1). Nothing else is stored.
pub(super) fn manifest(kind: &str) -> &'static [&'static str] {
    match kind {
        "first_blood" => &["ours", "un", "mate_m"],
        "exec" => &["site", "kinds", "ours"],
        "entry" => &["site", "kinds", "ours", "merged", "dry", "died_s", "traded", "kill_off"],
        "plant" => &["site", "ours", "a_us", "a_them"],
        "untraded" => &["mate_m"],
        "left_early" => &["from", "to", "seen", "util", "arr"],
        "setup15" => &["lanes"],
        "arrival" => &["site", "util_before", "first_alone", "died", "second"],
        "clutch" => &["ours", "n_opp"],
        "end" => &["res", "won", "term", "by_us"],
        "kill_exec" => &["entrant", "ref_t"],
        "util" => &["kind", "site", "ref_t"],
        "death_trade" => &["near"],
        _ => &[],
    }
}

pub(super) fn korder(kind: &str) -> usize {
    KIND_ORDER.iter().position(|k| *k == kind).unwrap_or(99)
}

/// M1 priority x10 (lower first).
fn prio(kind: &str) -> u32 {
    match kind {
        "clutch" => 40,
        "entry" => 50,
        "exec" => 55,
        "untraded" | "trade_kill" => 60,
        "arrival" | "left_early" | "setup15" => 70,
        _ => 90,
    }
}

fn scene_prio(kind: &str) -> u32 {
    match kind {
        "arrival_n" => 65,
        "death" | "anchor_death" | "kill_exec" | "death_trade" => 66,
        "untraded3" => 67,
        "util" => 68,
        _ => 70,
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Mom {
    pub id: String,
    pub kind: &'static str,
    pub t: i64,
    /// Components (event kind, registry id, t).
    pub c: Vec<(String, String, i64)>,
    pub a: Vec<String>,
    pub f: Map<String, Value>,
    pub spike: bool,
    pub link: Option<Value>,
    pub scene: bool,
    pub scene_only: bool,
}

impl Mom {
    pub(super) fn new(id: &str, kind: &'static str, t: i64, c: Vec<(&str, &str, i64)>, a: Vec<String>, f: Map<String, Value>) -> Self {
        Self {
            id: id.to_owned(),
            kind,
            t,
            c: c.into_iter().map(|(k, i, t)| (k.to_owned(), i.to_owned(), t)).collect(),
            a,
            f,
            spike: false,
            link: None,
            scene: false,
            scene_only: false,
        }
    }

    fn spike(mut self, spike: bool) -> Self {
        self.spike = spike;
        self
    }

    pub fn sort_key(&self) -> (i64, usize, &str) {
        (self.t, korder(self.kind), &self.id)
    }

    /// The compact stored form: `c` only when it is not just (id, t); `f` only the manifest fields; `sp` only when
    /// true.
    pub fn store(&self) -> Value {
        let mut x = Map::new();
        x.insert("id".into(), json!(self.id));
        x.insert("k".into(), json!(self.kind));
        x.insert("t".into(), json!(self.t));
        if !(self.c.len() == 1 && self.c[0].1 == self.id && self.c[0].2 == self.t) {
            x.insert("c".into(), json!(self.c.iter().map(|(k, i, t)| json!([k, i, t])).collect::<Vec<_>>()));
        }
        if !self.a.is_empty() {
            x.insert("a".into(), json!(self.a));
        }
        let f: Map<_, _> = manifest(self.kind)
            .iter()
            .filter_map(|k| self.f.get(*k).filter(|v| !v.is_null()).map(|v| ((*k).to_owned(), v.clone())))
            .collect();
        if !f.is_empty() {
            x.insert("f".into(), Value::Object(f));
        }
        if self.spike {
            x.insert("sp".into(), json!(1));
        }
        Value::Object(x)
    }
}

/// An event's facts under the reference's names (absent fields left out).
pub(super) fn facts(f: &Facts) -> Map<String, Value> {
    let mut m = Map::new();
    let mut put = |k: &str, v: Value| {
        if !v.is_null() {
            m.insert(k.to_owned(), v);
        }
    };
    put("kid", json!(f.kid));
    put("drawable", json!(f.drawable));
    put("untraded", json!(f.untraded));
    put("avenged", json!(f.avenged));
    put("site", json!(f.site));
    put("kinds", json!(f.kinds));
    put("team", json!(f.team));
    put("dry", json!(f.dry));
    put("died_s", json!(f.died_s));
    put("traded", json!(f.traded));
    put("kill_off", json!(f.kill_off));
    put("support_last_s", json!(f.support_last_s));
    if let Some(alive) = &f.alive {
        put("alive", Value::Object(alive.iter().map(|(t, n)| (t.clone(), json!(n))).collect()));
    }
    put("res", json!(f.res));
    put("winner", json!(f.winner));
    put("term", json!(f.term));
    put("term_t", json!(f.term_t));
    put("n_opp", json!(f.n_opp));
    put("n", json!(f.n));
    put("util_before", json!(f.util_before));
    put("first_alone", json!(f.first_alone));
    put("died", json!(f.died));
    put("second", json!(f.second));
    put("from", json!(f.from));
    put("to", json!(f.to));
    put("seen", json!(f.seen));
    put("util", json!(f.util));
    put("arr", json!(f.arr));
    put("lanes", json!(f.lanes));
    put("kind", json!(f.kind));
    put("lane", json!(f.lane));
    m
}

/// Fix F1: an arrival moment keeps the facts derived from the arrivals (first_alone, the death, the second arrival)
/// only while every arrival claim holds in this view (`View::arrivals_ok`).
pub(super) fn arrival_facts(v: &View<'_>, kind: &str, mut f: Map<String, Value>) -> Map<String, Value> {
    if kind == "arrival" && !v.arrivals_ok() {
        for k in ["first_alone", "died", "second"] {
            f.remove(k);
        }
    }
    f
}

fn with(mut m: Map<String, Value>, extra: Value) -> Map<String, Value> {
    if let Value::Object(e) = extra {
        for (k, v) in e {
            m.insert(k, v);
        }
    }
    m
}

fn obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

/// K5: the DTO nearest-teammate distance against the replay frames at the death; None when it cannot be confirmed.
fn mate_verified(v: &View<'_>, kid: i64) -> Value {
    let Some(k) = v.kill(kid) else { return Value::Null };
    let Some(row) = v.dto_kill(k) else { return Value::Null };
    let (Some(mate), Some(frames)) = (row["mate_m"].as_f64(), k.mate_frames_m) else {
        return Value::Null;
    };
    if (frames - mate).abs() <= MATE_TOL_M {
        row["mate_m"].clone()
    } else {
        Value::Null
    }
}

fn label_of(k: Option<&String>) -> String {
    k.cloned().unwrap_or_default()
}

pub(super) fn general(v: &View<'_>) -> Vec<Mom> {
    let (tl, dto, team) = (v.tl, v.dto, v.team);
    let reg = v.reg();
    let r = tl.round;
    let mut out = Vec::new();
    let mut elig: Vec<_> = reg
        .events
        .iter()
        .filter(|e| e.kind == EventKind::Kill)
        .filter_map(|e| e.f.kid.and_then(|kid| v.kill(kid)))
        .collect();
    elig.sort_by_key(|k| (k.t, k.id));
    let untraded = |kid: i64| v.ev(&format!("untraded:{kid}")).is_some_and(|e| e.f.untraded == Some(true));
    let mut first_un = elig
        .iter()
        .copied()
        .find(|k| k.victim_team.as_deref() == Some(team) && untraded(k.id));
    if first_un.is_some_and(|k| !v.claim(&format!("untraded:{}", k.id))) {
        first_un = None;
    }
    if let Some(first) = reg.first.filter(|_| v.claim(&format!("fb:{r}"))) {
        if let Some(k) = v.kill(first) {
            let mut f = obj(json!({"ours": k.killer_team.as_deref() == Some(team)}));
            if first_un.is_some_and(|u| u.id == k.id) {
                f.insert("un".into(), json!(true));
                f.insert("mate_m".into(), mate_verified(v, k.id));
                first_un = None;
            }
            let id = format!("kill:{first}");
            out.push(Mom::new(
                &id,
                "first_blood",
                k.t,
                vec![("kill", &id, k.t)],
                vec![label_of(k.killer.as_ref()), label_of(k.victim.as_ref())],
                f,
            ));
        }
    }
    let (ex, en) = (v.ev(&format!("exec:{r}")), v.ev(&format!("entry:{r}")));
    let ok_ex = ex.is_some_and(|e| v.claim(&e.id));
    let ok_en = en.is_some_and(|e| v.claim(&e.id));
    let ours = |e: &Event| json!(e.f.team.as_deref() == Some(team));
    if let (true, true, Some(ex), Some(en)) = (ok_ex, ok_en, ex, en) {
        if (en.t - ex.t).abs() <= MERGE_EXEC_MS {
            out.push(Mom::new(
                &en.id,
                "entry",
                en.t,
                vec![("exec", &ex.id, ex.t), ("entry", &en.id, en.t)],
                en.actors.clone(),
                with(facts(&en.f), json!({"kinds": ex.f.kinds, "merged": true, "ours": ours(ex)})),
            ));
        } else {
            push_exec_entry(&mut out, Some(ex), Some(en), ours);
        }
    } else {
        push_exec_entry(&mut out, ex.filter(|_| ok_ex), en.filter(|_| ok_en), ours);
    }
    let plant_id = format!("plant:{r}");
    if let Some(e) = v.ev(&plant_id).filter(|_| v.claim(&plant_id)) {
        let alive = |t: &str| {
            e.f.alive
                .iter()
                .flatten()
                .find(|(x, _)| x == t)
                .map_or(0, |(_, n)| *n)
        };
        out.push(
            Mom::new(
                &e.id,
                "plant",
                e.t,
                vec![("plant", &e.id, e.t)],
                Vec::new(),
                obj(json!({"site": e.f.site, "ours": ours(e), "a_us": alive(team), "a_them": alive(other_team(team))})),
            )
            .spike(true),
        );
    }
    if let Some(k) = first_un {
        let id = format!("kill:{}", k.id);
        out.push(Mom::new(
            &id,
            "untraded",
            k.t,
            vec![("kill", &id, k.t)],
            vec![label_of(k.victim.as_ref()), label_of(k.killer.as_ref())],
            obj(json!({"mate_m": mate_verified(v, k.id)})),
        ));
    }
    let tk = elig.iter().copied().find(|k| {
        k.killer_team.as_deref() == Some(team)
            && v.ev(&format!("trade:{}", k.id)).is_some_and(|e| e.f.avenged.is_some())
    });
    if let Some(tk) = tk {
        let aid = v.ev(&format!("trade:{}", tk.id)).and_then(|e| e.f.avenged).unwrap();
        if let (Some(a), true) = (v.kill(aid), v.claim(&format!("trade:{}", tk.id))) {
            let id = format!("kill:{}", tk.id);
            let aid_s = format!("kill:{aid}");
            out.push(Mom::new(
                &id,
                "trade_kill",
                tk.t,
                vec![("kill", &id, tk.t), ("avenged", &aid_s, a.t)],
                vec![label_of(tk.killer.as_ref()), label_of(tk.victim.as_ref()), label_of(a.victim.as_ref())],
                Map::new(),
            ));
        }
    }
    let d = dto.get("def").filter(|x| truthy(x));
    if d.is_some_and(|d| d["team"] == "us") {
        let mut left: Vec<_> = reg.events.iter().filter(|e| e.kind == EventKind::LeftEarly).collect();
        left.sort_by(|a, b| (a.t, &a.actors[0]).cmp(&(b.t, &b.actors[0])));
        for e in left {
            if v.claim(&e.id) {
                out.push(Mom::new(&e.id, "left_early", e.t, vec![("left", &e.id, e.t)], e.actors.clone(), facts(&e.f)));
            }
        }
        for e in reg.events.iter().filter(|e| e.kind == EventKind::Setup15) {
            if v.claim(&e.id) {
                out.push(Mom::new(&e.id, "setup15", e.t, vec![("setup15", &e.id, e.t)], Vec::new(), facts(&e.f)));
            }
        }
    }
    let rt = dto.get("retake").filter(|x| truthy(x));
    if rt.is_some_and(|rt| rt["team"] == "us") {
        if let Some(e) = v.ev("arrival:1").filter(|_| v.claim("arrival:1")) {
            let f = arrival_facts(v, "arrival", facts(&e.f));
            out.push(Mom::new("arrival:1", "arrival", e.t, vec![("arrival", "arrival:1", e.t)], e.actors.clone(), f));
        }
    }
    let mut clutches: Vec<_> = reg.events.iter().filter(|e| e.kind == EventKind::Clutch).collect();
    clutches.sort_by_key(|e| e.t);
    for e in clutches {
        let vt = e.f.team.as_deref();
        if vt != Some(team) && tl.winner.as_deref() != vt {
            continue; // the enemy's last player matters only when they win the round (a clutch against us)
        }
        if v.claim(&e.id) {
            let kill = format!("kill:{}", e.f.kid.map_or_else(|| "None".to_owned(), |k| k.to_string()));
            out.push(Mom::new(
                &e.id,
                "clutch",
                e.t,
                vec![("clutch", &e.id, e.t), ("kill", &kill, e.t)],
                e.actors.clone(),
                obj(json!({"ours": vt == Some(team), "n_opp": e.f.n_opp})),
            ));
        }
    }
    let end_id = format!("end:{r}");
    if let Some(e) = v.ev(&end_id).filter(|_| v.claim(&end_id)) {
        let mut comps = vec![("end".to_owned(), e.id.clone(), e.t)];
        let mut t = e.t;
        let mut f = obj(json!({"res": dto_result_key(dto), "won": truthy(&dto["won"])}));
        let term = e.f.term.as_deref().filter(|t| !t.is_empty());
        if let Some(term) = term {
            let tid = format!("{term}:{r}");
            if v.claim(&tid) {
                let term_t = e.f.term_t.unwrap_or_default();
                comps.insert(0, (term.to_owned(), tid, term_t));
                t = term_t;
                f.insert("term".into(), json!(term));
                f.insert("by_us".into(), json!((term == "defuse") == (tl.attacker.as_deref() != Some(team))));
            }
        }
        let mut m = Mom::new(&e.id, "end", t, Vec::new(), Vec::new(), f).spike(term.is_some());
        m.c = comps;
        out.push(m);
    }
    out
}

fn push_exec_entry(out: &mut Vec<Mom>, ex: Option<&Event>, en: Option<&Event>, ours: impl Fn(&Event) -> Value) {
    if let Some(ex) = ex {
        out.push(Mom::new(
            &ex.id,
            "exec",
            ex.t,
            vec![("exec", &ex.id, ex.t)],
            Vec::new(),
            with(facts(&ex.f), json!({"ours": ours(ex)})),
        ));
    }
    if let Some(en) = en {
        out.push(Mom::new(
            &en.id,
            "entry",
            en.t,
            vec![("entry", &en.id, en.t)],
            en.actors.clone(),
            with(facts(&en.f), json!({"ours": ours(en)})),
        ));
    }
}

/// The scene's observed moments mapped to registry ids and gated by `claim_ok` (H2). Returns the moments and the
/// number of rejected ones.
pub(super) fn scene(v: &View<'_>, b: &Evidence, kind: Kind) -> (Vec<Mom>, usize) {
    let r = v.r();
    let mut out = Vec::new();
    let mut rejected = 0;
    let entry = v.ev(&format!("entry:{r}"));
    for m in b.actual.iter().filter(|m| m.slot == "observed") {
        let mut f = Map::new();
        let (eid, primary, mk, need): (String, String, &'static str, Vec<String>);
        if let Some(kid) = m.kill {
            let ks = kid.map_or_else(|| "None".to_owned(), |k| k.to_string());
            primary = format!("kill:{ks}");
            if m.kind == "untraded" {
                eid = format!("{primary}+3s");
                need = vec![format!("untraded:{ks}")];
                mk = "untraded3";
            } else if kind == Kind::Trade {
                eid = primary.clone();
                mk = "death_trade";
                need = vec![format!("untraded:{ks}")];
                f.insert("near".into(), json!(m.actors.get(2)));
            } else {
                eid = primary.clone();
                mk = match m.kind {
                    "anchor_death" => "anchor_death",
                    "kill" => "kill_exec",
                    _ => "death",
                };
                if mk == "kill_exec" {
                    need = vec![primary.clone(), format!("entry:{r}")];
                    f.insert(
                        "entrant".into(),
                        json!(entry.is_some_and(|en| en.actors.first() == m.actors.first() && !en.actors.is_empty())),
                    );
                    f.insert("ref_t".into(), json!(entry.map(|e| e.t)));
                } else if kind == Kind::Retake {
                    need = vec![primary.clone(), format!("plant:{r}")];
                } else {
                    need = vec![primary.clone()];
                }
            }
        } else if m.kind == "exec" || m.kind == "entry" {
            primary = format!("{}:{r}", m.kind);
            eid = primary.clone();
            mk = if m.kind == "exec" { "exec" } else { "entry" };
            need = vec![eid.clone()];
        } else if m.kind == "plant" {
            primary = format!("plant:{r}");
            eid = primary.clone();
            mk = "plant";
            need = vec![eid.clone()];
        } else if m.kind == "arrival" {
            let n = m.arrival.unwrap_or_default();
            primary = format!("arrival:{n}");
            eid = primary.clone();
            mk = if n == 1 { "arrival" } else { "arrival_n" };
            need = vec![eid.clone()];
        } else if m.kind == "outcome" {
            primary = format!("end:{r}");
            eid = primary.clone();
            mk = "end";
            need = vec![eid.clone()];
        } else if m.kind == "util" {
            primary = format!("util:{}", m.util_seq.unwrap_or_default());
            eid = primary.clone();
            mk = "util";
            need = if kind == Kind::Exec { vec![eid.clone(), format!("entry:{r}")] } else { vec![eid.clone()] };
            f.insert(
                "site".into(),
                json!(v.ev(&format!("exec:{r}")).and_then(|e| e.f.site.clone())),
            );
            f.insert("ref_t".into(), json!(entry.map(|e| e.t)));
        } else {
            rejected += 1;
            continue;
        }
        let need: Vec<Option<&str>> = need.iter().map(|x| Some(x.as_str())).collect();
        let Some(e) = v.ev(&primary).filter(|_| v.claim_ok(&need)) else {
            rejected += 1;
            continue;
        };
        if mk == "exec" || mk == "entry" {
            f.insert("ours".into(), json!(e.f.team.as_deref() == Some(v.team)));
        }
        let t = e.t + if mk == "untraded3" { TRADE_WINDOW_MS } else { 0 };
        let actors = if mk == "untraded3" && !e.actors.is_empty() {
            vec![e.actors[0].clone()]
        } else if !e.actors.is_empty() {
            e.actors.clone()
        } else {
            m.actors.clone()
        };
        let f = arrival_facts(v, mk, with(facts(&e.f), Value::Object(f)));
        let mut mm = Mom::new(&eid, mk, t, vec![(e.kind.name(), &primary, e.t)], actors, f);
        mm.spike = mk == "plant" || mk == "end";
        mm.link = m.link.as_ref().map(|(a, b, n)| json!([a, b, n]));
        out.push(mm);
    }
    (out, rejected)
}

/// One stored moment of an event (the anchor fallback and the rotate departure).
pub(super) fn of_event(e: &Event, kind: &'static str, f: Map<String, Value>) -> Mom {
    Mom::new(&e.id, kind, e.t, vec![(e.kind.name(), &e.id, e.t)], e.actors.clone(), f)
}

pub(super) struct Selection {
    /// Ids in display order.
    pub ids: Vec<String>,
    pub capped: Vec<String>,
    /// The merged moments of this view, by id, in insertion order.
    pub by: Vec<Mom>,
}

impl Selection {
    pub fn get(&self, id: &str) -> &Mom {
        self.by.iter().find(|m| m.id == id).expect("selected moment")
    }
}

/// Union by event id, then cap. Reserved: the round end, first blood, the view's anchor, a verified plant. Then
/// general moments by (priority, t, kind, id) up to CAP; then the view's scene secondaries up to CAP_HARD.
pub(super) fn select(general: &[Mom], scene: &[Mom], anchor: Option<&str>) -> Selection {
    let mut by: Vec<Mom> = Vec::new();
    let mut comp: Vec<(String, String)> = Vec::new();
    let pos = |by: &[Mom], id: &str| by.iter().position(|m| m.id == id);
    for m in general {
        let mut g = m.clone();
        g.scene = false;
        match pos(&by, &m.id) {
            Some(i) => by[i] = g,
            None => by.push(g),
        }
        for (_, cid, _) in &m.c {
            if !comp.iter().any(|(k, _)| k == cid) {
                comp.push((cid.clone(), m.id.clone()));
            }
        }
    }
    let mut anchor = anchor.map(str::to_owned);
    for m in scene {
        let gid = if pos(&by, &m.id).is_some() {
            Some(m.id.clone())
        } else {
            comp.iter().find(|(k, _)| *k == m.id).map(|(_, g)| g.clone())
        };
        if anchor.as_deref() == Some(m.id.as_str()) {
            if let Some(g) = &gid {
                anchor = Some(g.clone());
            }
        }
        match gid.as_deref().and_then(|g| pos(&by, g)) {
            Some(i) => {
                let g = &mut by[i];
                g.scene = true;
                if g.link.as_ref().is_none_or(|l| !truthy(l)) {
                    g.link = m.link.clone();
                }
                g.spike = g.spike || m.spike;
            }
            None => {
                let mut s = m.clone();
                s.scene = true;
                s.scene_only = true;
                by.push(s);
            }
        }
    }
    let reserved: Vec<usize> = (0..by.len())
        .filter(|&i| {
            matches!(by[i].kind, "end" | "first_blood" | "plant") || anchor.as_deref() == Some(by[i].id.as_str())
        })
        .collect();
    let mut rest_g: Vec<usize> = (0..by.len()).filter(|i| !reserved.contains(i) && !by[*i].scene_only).collect();
    rest_g.sort_by(|&a, &b| {
        let k = |m: &Mom| (prio(m.kind), m.t, korder(m.kind), m.id.clone());
        k(&by[a]).cmp(&k(&by[b]))
    });
    let mut rest_s: Vec<usize> = (0..by.len()).filter(|i| !reserved.contains(i) && by[*i].scene_only).collect();
    rest_s.sort_by(|&a, &b| {
        let k = |m: &Mom| (scene_prio(m.kind), m.t, korder(m.kind), m.id.clone());
        k(&by[a]).cmp(&k(&by[b]))
    });
    let mut chosen = reserved;
    for i in rest_g {
        if chosen.len() < CAP {
            chosen.push(i);
        }
    }
    for i in rest_s {
        if chosen.len() < CAP_HARD {
            chosen.push(i);
        }
    }
    chosen.sort_by(|&a, &b| by[a].sort_key().cmp(&by[b].sort_key()));
    let capped = (0..by.len()).filter(|i| !chosen.contains(i)).map(|i| by[i].id.clone()).collect();
    Selection {
        ids: chosen.into_iter().map(|i| by[i].id.clone()).collect(),
        capped,
        by,
    }
}
