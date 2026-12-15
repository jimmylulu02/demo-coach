//! One (round, team) view: the PP rows against the coach DTO (docs/ROUND_REPLAY.md A.1) and the single validity gate
//! `claim_ok` over complete prerequisite keys (H2). Reference: research/ai2/round_replay_proto.py `View`, `parity`.
use super::super::{items, string};
use demo_coach_engine::timeline::{
    clock, other_team, tenths, Class, Event, EventKind, KillInfo, Registry, RoundTimeline,
};
use serde_json::Value;
use std::collections::BTreeMap;

pub(super) struct View<'a> {
    pub team: &'static str,
    pub tl: &'a RoundTimeline,
    pub dto: &'a Value,
    pp: BTreeMap<String, Vec<bool>>,
    /// The view's own check rows (PP, C, SC, KM, M4, S17), in the order they were made.
    pub chk: Vec<(&'static str, Class, bool)>,
}

impl<'a> View<'a> {
    pub fn new(team: &'static str, tl: &'a RoundTimeline, dto: &'a Value) -> Self {
        let mut v = Self {
            team,
            tl,
            dto,
            pp: BTreeMap::new(),
            chk: Vec::new(),
        };
        v.parity();
        v
    }

    pub fn reg(&self) -> &'a Registry {
        &self.tl.registry
    }

    pub fn ev(&self, id: &str) -> Option<&'a Event> {
        self.tl.registry.get(id)
    }

    pub fn r(&self) -> i64 {
        self.tl.round
    }

    pub fn kill(&self, id: i64) -> Option<&'a KillInfo> {
        self.tl.kills.iter().find(|k| k.id == id)
    }

    /// The coach DTO's form of an engine label: "us:Sage" for this view's team, else "them:Sage".
    pub fn dto_label(&self, eng: &str) -> Option<String> {
        let (team, agent) = eng.split_once(' ')?;
        Some(format!("{}:{agent}", if team == self.team { "us" } else { "them" }))
    }

    /// The engine label of a DTO label.
    pub fn eng_label(&self, label: &str) -> Option<String> {
        let (side, agent) = label.split_once(':')?;
        let team = if side == "us" { self.team } else { other_team(self.team) };
        Some(format!("{team} {agent}"))
    }

    pub fn check(&mut self, code: &'static str, class: Class, ok: bool) -> bool {
        self.chk.push((code, class, ok));
        ok
    }

    fn p(&mut self, eid: &str, code: &'static str, ok: bool) -> bool {
        self.pp.entry(eid.to_owned()).or_default().push(ok);
        self.check(code, Class::PP, ok)
    }

    fn ok(&self, ids: &[String]) -> bool {
        ids.iter().all(|e| {
            self.reg().ok(e) && self.pp.get(e).is_none_or(|rows| rows.iter().all(|&ok| ok))
        })
    }

    /// H2: complete prerequisite registry keys for a claim, moment or pane anchor.
    pub fn claim_keys(&self, eid: &str) -> Vec<String> {
        let r = self.r();
        let own = || vec![eid.to_owned()];
        if eid == format!("fb:{r}") {
            return match self.reg().first {
                Some(first) => vec![format!("kill:{first}"), eid.to_owned()],
                None => own(),
            };
        }
        if let Some(kid) = eid.strip_prefix("untraded:") {
            return vec![format!("kill:{kid}"), eid.to_owned()];
        }
        if let Some(kid) = eid.strip_prefix("trade:") {
            let mut keys = vec![format!("kill:{kid}"), eid.to_owned()];
            if let Some(av) = self.ev(eid).and_then(|e| e.f.avenged) {
                keys.push(format!("kill:{av}"));
            }
            return keys;
        }
        if eid == format!("entry:{r}") {
            return vec![eid.to_owned(), format!("exec:{r}")];
        }
        if eid.starts_with("arrival:") || eid == format!("defuse:{r}") || eid == format!("explode:{r}") {
            return vec![eid.to_owned(), format!("plant:{r}")];
        }
        if let Some(kid) = eid.strip_prefix("clutch:") {
            return vec![format!("kill:{kid}"), eid.to_owned()];
        }
        own()
    }

    /// The single validity gate shared by general moments, scene moments, pane selection and fallbacks (H2). A
    /// missing claim (None) is never valid.
    pub fn claim_ok<S: AsRef<str>>(&self, eids: &[Option<S>]) -> bool {
        let mut keys: Vec<String> = Vec::new();
        for eid in eids {
            let Some(eid) = eid else { return false };
            for k in self.claim_keys(eid.as_ref()) {
                if !keys.contains(&k) {
                    keys.push(k);
                }
            }
        }
        self.ok(&keys)
    }

    pub fn claim(&self, eid: &str) -> bool {
        self.claim_ok(&[Some(eid)])
    }

    /// TA-2b fix F1: every retake fact taken from the arrivals (who, when, the order, first_alone, the first arriver's
    /// death and the second arrival) holds in this view only if each arrival the DTO claims and each the registry has
    /// passes `claim` (K8 and the plant).
    pub fn arrivals_ok(&self) -> bool {
        let claimed = items(&self.dto["retake"]["arrivals"]).len();
        let mut ids: Vec<String> = (1..=claimed).map(|n| format!("arrival:{n}")).collect();
        for e in self.reg().events.iter().filter(|e| e.kind == EventKind::Arrival) {
            if !ids.contains(&e.id) {
                ids.push(e.id.clone());
            }
        }
        ids.iter().all(|id| self.claim(id))
    }

    /// The DTO kill row of a kill_events row: (killer, victim, t) must match exactly one row.
    pub fn dto_kill(&self, k: &KillInfo) -> Option<&'a Value> {
        let killer = self.dto_label(k.killer.as_deref()?)?;
        let victim = self.dto_label(k.victim.as_deref()?)?;
        let rows: Vec<_> = items(&self.dto["kills"])
            .iter()
            .filter(|x| x["killer"] == *killer && x["victim"] == *victim && x["t"] == *k.dto_t)
            .collect();
        match rows.as_slice() {
            [one] => Some(one),
            _ => None,
        }
    }

    fn parity(&mut self) {
        let (tl, dto, team) = (self.tl, self.dto, self.team);
        let (r, buy) = (tl.round, tl.buy_end);
        let reg = &tl.registry;
        if let Some(first) = reg.first {
            let ok = self.kill(first).is_some_and(|k| {
                let opening: Vec<_> = tl.kills.iter().filter(|x| x.opening).collect();
                self.dto_kill(k).is_some() && opening.len() == 1 && opening[0].id == first
            });
            self.p(&format!("fb:{r}"), "K1", ok);
        }
        for e in &reg.events {
            if e.kind != EventKind::Claim {
                continue;
            }
            if let Some(kid) = e.id.strip_prefix("untraded:").and_then(|x| x.parse::<i64>().ok()) {
                if let Some(k) = self.kill(kid).filter(|k| k.victim_team.as_deref() == Some(team)) {
                    let ok = self.dto_kill(k).is_some_and(|row| {
                        row["traded_3s"].as_bool() == Some(!e.f.untraded.unwrap_or(false))
                    });
                    self.p(&e.id, "K5", ok);
                }
            }
            if let (Some(kid), Some(av)) = (
                e.id.strip_prefix("trade:").and_then(|x| x.parse::<i64>().ok()),
                e.f.avenged,
            ) {
                if self.kill(kid).is_some_and(|k| k.killer_team.as_deref() == Some(team)) {
                    let ok = self
                        .kill(av)
                        .and_then(|a| self.dto_kill(a))
                        .is_some_and(|row| row["traded_3s"] == true);
                    self.p(&e.id, "K6", ok);
                }
            }
        }
        let dex = dto.get("exec").filter(|x| !x.is_null());
        let exec_id = format!("exec:{r}");
        if let Some(e) = reg.get(&exec_id) {
            let ok = dex.is_some_and(|d| {
                d["clock"] == *clock(e.t, buy)
                    && d["site"].as_str() == e.f.site.as_deref()
                    && (d["team"] == "us") == (e.f.team.as_deref() == Some(team))
            });
            self.p(&exec_id, "K2", ok);
        } else if dex.is_some_and(truthy) {
            self.p(&exec_id, "K2", false);
        }
        let entry_id = format!("entry:{r}");
        if let Some(e) = reg.get(&entry_id) {
            let en = dex.map(|d| &d["entry"]).filter(|x| !x.is_null());
            let ok = en.is_some_and(|en| {
                en["clock"] == *clock(e.t, buy)
                    && e.actors.first().and_then(|a| self.dto_label(a)).is_some_and(|l| en["who"] == *l)
            });
            self.p(&entry_id, "K3", ok);
        }
        let plant_id = format!("plant:{r}");
        let pl = dto.get("plant").filter(|x| !x.is_null());
        if let Some(e) = reg.get(&plant_id) {
            let ok = pl.is_some_and(|pl| {
                pl["clock"] == *clock(e.t, buy) && pl["site"].as_str() == e.f.site.as_deref()
            });
            self.p(&plant_id, "K4", ok);
        } else if pl.is_some_and(truthy) {
            self.p(&plant_id, "K4", false);
        }
        let rk = dto_result_key(dto);
        let rk = if rk.starts_with("elim_") { "elimination" } else { rk };
        let end_id = format!("end:{r}");
        let ok = (tl.winner.as_deref() == Some(team)) == truthy(&dto["won"])
            && reg.get(&end_id).and_then(|e| e.f.res.as_deref()) == Some(rk);
        self.p(&end_id, "K11", ok);
        for (term, want) in [("defuse", "defuse"), ("explode", "detonate")] {
            let id = format!("{term}:{r}");
            if reg.get(&id).is_some() {
                self.p(&id, "K10", dto["result"] == want);
            }
        }
        let rt = dto.get("retake").filter(|x| truthy(x));
        let mut arrs: Vec<_> = reg.events.iter().filter(|e| e.kind == EventKind::Arrival).collect();
        arrs.sort_by_key(|e| e.f.n);
        if let Some(rt) = rt.filter(|rt| rt["team"] == "us") {
            let claimed = items(&rt["arrivals"]);
            for (i, a) in claimed.iter().enumerate() {
                let id = format!("arrival:{}", i + 1);
                let Some(e) = reg.get(&id) else {
                    self.p(&id, "K8", false);
                    continue;
                };
                let ok = e.actors.first().and_then(|x| self.dto_label(x)).is_some_and(|l| a["who"] == *l)
                    && tl
                        .plant
                        .is_some_and(|p| a["t"] == *format!("+{}", tenths(e.t - p)));
                self.p(&id, "K8", ok);
            }
            for e in arrs.iter().skip(claimed.len()) {
                self.p(&e.id, "K8", false);
            }
        }
        let d = dto.get("def").filter(|x| truthy(x));
        let ours_def = d.is_some_and(|d| d["team"] == "us");
        for e in reg.events.iter().filter(|e| e.kind == EventKind::LeftEarly) {
            if !ours_def {
                continue;
            }
            let who = e.actors.first().and_then(|a| self.dto_label(a));
            let rows: Vec<_> = items(&d.unwrap()["left_early"])
                .iter()
                .filter(|x| {
                    who.as_deref().is_some_and(|w| x["who"] == *w)
                        && x["left"] == *clock(e.t, buy)
                        && x["from"].as_str() == e.f.from.as_deref()
                        && x["to"].as_str() == e.f.to.as_deref()
                })
                .collect();
            let ok = rows.len() == 1 && rows[0]["attackers_seen"].as_i64() == e.f.seen;
            self.p(&e.id, "K7", ok);
        }
        for e in reg.events.iter().filter(|e| e.kind == EventKind::Setup15) {
            if !ours_def {
                continue;
            }
            let lanes: Vec<&str> = items(&d.unwrap()["empty15"]).iter().map(string).collect();
            let want: Vec<&str> = e.f.lanes.iter().flatten().map(String::as_str).collect();
            self.p(&e.id, "K12", lanes == want);
        }
    }
}

/// Python truthiness of a JSON value.
pub(super) fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

/// The DTO round result as a moment key: detonate / defuse / elim_won / elim_lost / time.
pub(super) fn dto_result_key(dto: &Value) -> &'static str {
    match dto["result"].as_str() {
        Some("detonate") => "detonate",
        Some("defuse") => "defuse",
        Some("elimination") if truthy(&dto["won"]) => "elim_won",
        Some("elimination") => "elim_lost",
        _ => "time",
    }
}
