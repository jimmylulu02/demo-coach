//! The event registry K1-K12 and U of one round (docs/ROUND_REPLAY.md A.1), one implementation shared by both teams.
//! Every SV row compares an engine row against an input it was not derived from (damage RPCs, replay frames, the
//! spike enum against geometry, the round-result RPC, raw tactical samples, active effects) and needs a witness;
//! nothing to check is AV, never a pass. The per-view PP rows against the coach DTO are the app's (`coach/round_replay`).
//! The reference is research/ai2/round_replay_proto.py `build_registry`.
use super::{life::Life, Class, CheckRow, Event, EventKind, Facts};
use crate::schematics::data::{Data, Frame, Round, P};

const WITNESS_MS: i64 = 100; // K1w: a kill's lethal damage RPC lies in [t, t + 100 ms]
const TRADE_WINDOW_MS: i64 = 3000;
const END_TOL_MS: i64 = 100; // K10: a terminal defuse / detonation lies in [end - 100 ms, end]
const GRACE_MS: i64 = 50; // the detector's alive grace: PP only
const STEP_MS: i64 = 200;
const SPIKE_MS: i64 = 45_000;
const EXEC_UTIL: [&str; 5] = ["smoke", "flash", "molly", "stun", "wall"];
/// pf_counted (81_player_facts.sql)
pub const COUNTED: [&str; 7] = ["smoke", "flash", "molly", "stun", "wall", "recon", "trap"];

#[derive(Clone, Debug, Default)]
pub struct Registry {
    pub events: Vec<Event>,
    /// The round's first eligible kill.
    pub first: Option<i64>,
    /// AV rows of absent events: (code, reason).
    pub missing: Vec<(&'static str, String)>,
}

impl Registry {
    pub fn get(&self, id: &str) -> Option<&Event> {
        self.events.iter().find(|e| e.id == id)
    }
    /// The event exists and none of its non-AV rows failed.
    pub fn ok(&self, id: &str) -> bool {
        self.get(id).is_some_and(Event::ok)
    }
    fn add(&mut self, id: String, kind: EventKind, t: i64, actors: Vec<String>, f: Facts) -> usize {
        self.events.push(Event {
            id,
            kind,
            t,
            actors,
            f,
            rows: Vec::new(),
        });
        self.events.len() - 1
    }
    fn chk(&mut self, i: usize, code: &'static str, class: Class, ok: bool) -> bool {
        self.events[i].rows.push(CheckRow { code, class, ok });
        ok
    }
}

pub fn other_team(team: &str) -> &'static str {
    if team == "Red" {
        "Blue"
    } else {
        "Red"
    }
}

/// The engine's round result as a key (result_key_engine).
pub fn result_key(result: Option<&str>) -> String {
    let s = result.unwrap_or_default().to_lowercase();
    if s.contains("defus") {
        "defuse".into()
    } else if s.contains("deton") || s.contains("explo") || s.contains("bomb") {
        "detonate".into()
    } else if s.contains("elim") {
        "elimination".into()
    } else if s.contains("time") {
        "time".into()
    } else if s.is_empty() {
        "unknown".into()
    } else {
        s
    }
}

/// The latest frame at or before t, alive, with a position, at most `max_age` old.
pub(crate) fn frame_at(rd: &Round, ps: i64, t: i64, max_age: i64) -> Option<(i64, P)> {
    rd.before(ps, t)
        .filter(|(f, _)| f.alive && t - f.t <= max_age)
        .map(|(f, uv)| (f.t, uv))
}

/// Alive, sampled frames with t0 <= t <= t1.
pub(crate) fn frames_in(rd: &Round, ps: i64, t0: i64, t1: i64) -> impl Iterator<Item = (i64, P)> + '_ {
    rd.frames_in(ps, t0, t1)
        .iter()
        .filter_map(|f| f.seen().map(|uv| (f.t, uv)))
}

fn in_zone(data: &Data, uv: P, lane: Option<&str>, zone: Option<&str>) -> bool {
    let (ln, zn) = data.zone(uv);
    ln == lane && (zone.is_none() || zn == zone)
}

pub(crate) struct Inputs<'a> {
    pub data: &'a Data,
    pub rd: &'a Round,
    pub life: &'a Life,
    pub r: i64,
}

impl Inputs<'_> {
    fn team_of(&self, ps: Option<i64>) -> Option<&str> {
        ps.and_then(|ps| self.data.player(ps)).map(|p| p.team.as_str())
    }
    fn eng(&self, ps: Option<i64>) -> String {
        ps.and_then(|ps| self.data.player(ps))
            .map_or_else(String::new, |p| p.label.clone())
    }
    fn by_eng(&self, label: &str) -> Option<i64> {
        self.data.by_label(label).map(|p| p.ps)
    }
}

pub(crate) fn build(x: &Inputs<'_>) -> Registry {
    let (data, rd, life, r) = (x.data, x.rd, x.life, x.r);
    let mut reg = Registry::default();
    let (end, buy) = (rd.end, rd.buy_end);
    let att = rd.attacker.as_deref();
    let dfn = att.map(other_team);
    let kills = &rd.kill_events; // ordered (time_ms, kill_id)
    let mut elig: Vec<_> = kills
        .iter()
        .filter(|k| !k.post_round && k.killer.is_some() && k.killer != k.victim && k.t <= end)
        .collect();
    elig.sort_by_key(|k| (k.t, k.id));
    // kills: witness (K1w), untraded recompute (K5), trade pair (K6)
    for k in &elig {
        let t = k.t;
        let e = reg.add(
            format!("kill:{}", k.id),
            EventKind::Kill,
            t,
            vec![x.eng(k.killer), x.eng(k.victim)],
            Facts {
                kid: Some(k.id),
                ..Facts::default()
            },
        );
        let w = rd
            .lethal
            .iter()
            .any(|w| w.victim == k.victim && w.damager == k.killer && t <= w.t && w.t <= t + WITNESS_MS);
        reg.chk(e, "K1w", Class::SV, w);
        let rk = rd.kills_like(t, k.killer, k.victim);
        reg.events[e].f.drawable =
            Some(rk.len() == 1 && rk[0].killer_uv.is_some() && rk[0].victim_uv.is_some());
        let vt = x.team_of(k.victim);
        let raw_trade = kills.iter().any(|y| {
            y.victim == k.killer
                && y.killer.is_some()
                && x.team_of(y.killer) == vt
                && t < y.t
                && y.t <= t + TRADE_WINDOW_MS
        });
        let rpc: Vec<i64> = rd
            .lethal
            .iter()
            .filter(|w| {
                w.victim == k.killer
                    && w.damager.is_some()
                    && x.team_of(w.damager) == vt
                    && t < w.t
                    && w.t <= t + TRADE_WINDOW_MS + WITNESS_MS
            })
            .map(|w| w.t)
            .collect();
        let strict = rpc.iter().any(|&w| w <= t + TRADE_WINDOW_MS);
        let u = reg.add(format!("untraded:{}", k.id), EventKind::Claim, t, Vec::new(), Facts::default());
        let rpc_any = !rpc.is_empty();
        reg.chk(
            u,
            "K5",
            Class::SV,
            raw_trade == k.traded && (!strict || raw_trade) && (!raw_trade || rpc_any),
        );
        reg.events[u].f.untraded = Some(!raw_trade);
        let killer_team = x.team_of(k.killer);
        let mut av: Vec<_> = elig
            .iter()
            .filter(|y| {
                y.killer == k.victim
                    && x.team_of(y.victim) == killer_team
                    && t - TRADE_WINDOW_MS <= y.t
                    && y.t < t
            })
            .collect();
        av.sort_by_key(|y| (y.t, y.id));
        let tr = reg.add(format!("trade:{}", k.id), EventKind::Claim, t, Vec::new(), Facts::default());
        reg.events[tr].f.avenged = av.last().map(|y| y.id);
        reg.chk(tr, "K6", Class::SV, !av.is_empty() == k.trade_kill);
        if let Some(a) = av.last() {
            let ok = rd.lethal.iter().any(|w| {
                w.victim == a.victim && w.damager == a.killer && a.t <= w.t && w.t <= a.t + WITNESS_MS
            });
            reg.chk(tr, "K6", Class::SV, ok);
        }
    }
    // K1 first kill
    if let Some(k) = elig.first() {
        reg.first = Some(k.id);
        let fb = reg.add(format!("fb:{r}"), EventKind::Claim, k.t, Vec::new(), Facts::default());
        let e0 = rd
            .lethal
            .iter()
            .filter(|w| {
                w.t <= end + WITNESS_MS
                    && x.team_of(w.damager).is_some()
                    && x.team_of(w.victim).is_some()
                    && x.team_of(w.damager) != x.team_of(w.victim)
            })
            .min_by_key(|w| (w.t, w.damager, w.victim));
        let ok = e0.is_some_and(|w| {
            w.victim == k.victim && w.damager == k.killer && k.t <= w.t && w.t <= k.t + WITNESS_MS
        });
        reg.chk(fb, "K1", Class::SV, ok);
    } else {
        reg.missing.push(("K1", "no eligible kill".into()));
    }
    // K2 / K3 execute and entry (attacking team)
    let ex = att.and_then(|a| rd.exec.iter().find(|f| f.team == a));
    if let (Some(ex), Some(att)) = (ex.filter(|e| e.exec_ms.is_some()), att) {
        let t = ex.exec_ms.unwrap_or_default();
        let site = ex.site.as_deref();
        let mut kinds = ex.kinds.clone().unwrap_or_default();
        kinds.sort();
        let e = reg.add(
            format!("exec:{r}"),
            EventKind::Exec,
            t,
            Vec::new(),
            Facts {
                site: ex.site.clone(),
                kinds: Some(kinds),
                team: Some(att.to_owned()),
                ..Facts::default()
            },
        );
        let alive_t = life.alive(att, t).len();
        let alive_late = life.alive(att, (t + 8000).min(end)).len();
        let need = 2.max(3.min(alive_late));
        let (mut in_site, mut near) = (0, false);
        for p in data.players.iter().filter(|p| p.team == att) {
            let mut seen = false;
            for (ft, uv) in frames_in(rd, p.ps, t - 1000, (t + 20_000).min(end)) {
                if life.alive_ps(p.ps, ft) && in_zone(data, uv, site, Some("defense")) {
                    seen = true;
                    near = near || ft <= t + 1200;
                }
            }
            in_site += usize::from(seen);
        }
        reg.chk(e, "K2", Class::SV, alive_t >= 2 && need >= 2 && in_site >= need);
        let util_t = rd.utility.iter().any(|u| {
            x.team_of(Some(u.ps)) == Some(att)
                && u.lane.as_deref() == site
                && EXEC_UTIL.contains(&u.kind.as_str())
                && t - 1000 <= u.t
                && u.t <= t + 1000
        });
        reg.chk(e, "K2", Class::SV, near || util_t);
        if let (Some(te), Some(ps)) = (
            ex.entry_ms,
            ex.entry_first.as_deref().and_then(|l| x.by_eng(l)),
        ) {
            let who = ex.entry_first.clone().unwrap_or_default();
            let kills_e: Vec<_> = elig
                .iter()
                .filter(|y| y.killer == Some(ps) && te - 2000 <= y.t && y.t <= te + 5000)
                .collect();
            let en = reg.add(
                format!("entry:{r}"),
                EventKind::Entry,
                te,
                vec![who.clone()],
                Facts {
                    site: ex.site.clone(),
                    team: Some(att.to_owned()),
                    dry: Some(ex.entry_dry.unwrap_or(false)),
                    died_s: ex.entry_died_s,
                    traded: ex.entry_traded_3s,
                    kill_off: kills_e.first().map(|y| y.t - te),
                    support_last_s: ex.entry_support_last_s,
                    ..Facts::default()
                },
            );
            let ok = te < end
                && frames_in(rd, ps, te - 1000, te + 1200).any(|(ft, uv)| {
                    in_zone(data, uv, site, Some("defense")) && life.alive_ps(ps, ft)
                });
            reg.chk(en, "K3", Class::SV, ok);
            let first: Vec<_> = rd
                .entrants
                .iter()
                .filter(|y| y.team == att && y.order == Some(1))
                .collect();
            let ok = first.len() == 1
                && first[0].player.as_deref() == Some(who.as_str())
                && first[0].t == Some(te);
            reg.chk(en, "K3", Class::PP, ok);
            if let Some(k0) = kills_e.first() {
                let ok = reg.ok(&format!("kill:{}", k0.id));
                reg.chk(en, "K3", Class::SV, ok);
            }
        }
    } else if att.is_some() {
        reg.missing.push(("K2", "no execute row".into()));
    }
    // K4 plant
    let p = rd.tactic_plant;
    if let Some(p) = p.filter(|p| *p < end) {
        let mut teams: Vec<&str> = data.players.iter().map(|q| q.team.as_str()).collect();
        teams.sort_unstable();
        teams.dedup();
        let e = reg.add(
            format!("plant:{r}"),
            EventKind::Plant,
            p,
            Vec::new(),
            Facts {
                site: rd.plant_site.clone(),
                alive: Some(
                    teams
                        .iter()
                        .map(|tm| ((*tm).to_owned(), life.alive(tm, p).len() as i64))
                        .collect(),
                ),
                team: att.map(str::to_owned),
                ..Facts::default()
            },
        );
        reg.chk(e, "K4", Class::SV, rd.plant_ms.is_some_and(|q| (q - p).abs() <= 50));
        let ok = rd
            .plant_uv
            .is_some_and(|uv| data.zone(uv).0 == rd.plant_site.as_deref());
        reg.chk(e, "K4", Class::SV, ok);
    }
    // K10 terminal events
    let n_def = rd.spike.iter().filter(|s| s.0 == "spikeDefused").count();
    let n_exp = rd.spike.iter().filter(|s| s.0 == "spikeExploded").count();
    if let Some(d) = rd.defuse {
        let e = reg.add(format!("defuse:{r}"), EventKind::Defuse, d, Vec::new(), Facts::default());
        reg.chk(e, "K10", Class::SV, n_def == 1);
        reg.chk(e, "K10", Class::SV, end - END_TOL_MS <= d && d <= end);
        reg.chk(e, "K10", Class::SV, p.is_some_and(|p| p < d));
    }
    if let Some(xp) = rd.explode {
        if xp > end + END_TOL_MS {
            reg.missing
                .push(("K10", format!("detonation {} ms after the round end: not terminal", xp - end)));
        } else {
            let e = reg.add(format!("explode:{r}"), EventKind::Explode, xp, Vec::new(), Facts::default());
            reg.chk(e, "K10", Class::SV, n_exp == 1);
            reg.chk(e, "K10", Class::SV, end - END_TOL_MS <= xp && xp <= end);
            reg.chk(e, "K10", Class::SV, p.is_some_and(|p| (xp - p - SPIKE_MS).abs() <= 300));
        }
    }
    // K11 round end
    let res = result_key(rd.result.as_deref());
    let winner = rd.winner.as_deref();
    let e = reg.add(
        format!("end:{r}"),
        EventKind::End,
        end,
        Vec::new(),
        Facts {
            res: Some(res.clone()),
            winner: rd.winner.clone(),
            ..Facts::default()
        },
    );
    let ok = match res.as_str() {
        "elimination" => {
            let loser = other_team(winner.unwrap_or_default());
            life.alive(loser, end).is_empty() && !life.alive(winner.unwrap_or_default(), end).is_empty()
        }
        "defuse" => reg.ok(&format!("defuse:{r}")) && winner != att,
        "detonate" => reg.ok(&format!("explode:{r}")) && winner == att,
        "time" => p.is_none_or(|p| p >= end) && end - buy >= 99_000 && winner != att,
        _ => false,
    };
    reg.chk(e, "K11", Class::SV, ok);
    reg.chk(e, "K11", Class::SV, rd.result_ms.is_some_and(|m| (m - end).abs() <= 1000));
    let term = match res.as_str() {
        "defuse" => Some("defuse"),
        "detonate" => Some("explode"),
        _ => None,
    };
    if let Some(term) = term {
        let id = format!("{term}:{r}");
        if reg.ok(&id) {
            let tt = reg.get(&id).map(|x| x.t);
            reg.events[e].f.term = Some(term.to_owned());
            reg.events[e].f.term_t = tt;
        }
    }
    // K9 clutch start (Life), first per team
    let mut done: Vec<String> = Vec::new();
    let mut order: Vec<_> = kills.iter().filter(|k| !k.post_round && k.t <= end).collect();
    order.sort_by_key(|k| (k.t, k.id));
    for k in order {
        let Some(vt) = x.team_of(k.victim) else { continue };
        let tk = k.t;
        if done.iter().any(|d| d == vt) {
            continue;
        }
        let left = life.alive(vt, tk);
        if left.len() != 1 {
            continue;
        }
        done.push(vt.to_owned());
        let kt = other_team(vt);
        let opp = life.alive(kt, tk);
        let e = reg.add(
            format!("clutch:{}", k.id),
            EventKind::Clutch,
            tk,
            vec![x.eng(Some(left[0]))],
            Facts {
                team: Some(vt.to_owned()),
                n_opp: Some(opp.len() as i64),
                kid: Some(k.id),
                ..Facts::default()
            },
        );
        let (mut bad, mut seen) = (0, 0);
        for q in &data.players {
            let f: Option<&Frame> = rd
                .frames(q.ps)
                .iter()
                .find(|f| tk < f.t && f.t <= tk + STEP_MS + 20);
            if let Some(f) = f {
                seen += 1;
                bad += usize::from(f.alive != life.alive_ps(q.ps, f.t));
            }
        }
        reg.chk(e, "K9", Class::SV, seen > 0 && bad == 0 && !opp.is_empty());
        if let (true, Some(vta), Some(kta)) = (
            k.killer.is_some() && k.killer != k.victim,
            k.victim_teammates_alive,
            k.killer_team_alive,
        ) {
            let grace = |tm: &str| {
                kills
                    .iter()
                    .filter(|y| {
                        y.victim != k.victim
                            && x.team_of(y.victim) == Some(tm)
                            && tk - GRACE_MS < y.t
                            && y.t <= tk
                    })
                    .count()
            };
            let ok = vta == (left.len() + grace(vt)) as i64 && kta == (opp.len() + grace(kt)) as i64;
            reg.chk(e, "K9", Class::PP, ok);
        } else {
            reg.chk(e, "K9", Class::AV, true);
        }
    }
    // K8 retake arrivals (defending team)
    let rt = dfn.and_then(|d| rd.retake.iter().find(|f| f.team == d));
    let arrs: Vec<_> = rd
        .arrivals
        .iter()
        .filter(|a| Some(a.team.as_str()) == dfn)
        .collect();
    if let (false, Some(rt), Some(p)) = (arrs.is_empty(), rt, p) {
        let site = rt.site.as_deref();
        for a in &arrs {
            let ps = x.by_eng(&a.player);
            let e = reg.add(
                format!("arrival:{}", a.order),
                EventKind::Arrival,
                a.t,
                vec![a.player.clone()],
                Facts {
                    n: Some(a.order),
                    site: rt.site.clone(),
                    ..Facts::default()
                },
            );
            let ok = ps.is_some_and(|ps| {
                a.t > p
                    && !rt.anchor_players.contains(&a.player)
                    && frames_in(rd, ps, a.t - 1000, a.t + 1200).any(|(ft, uv)| {
                        in_zone(data, uv, site, Some("defense")) && life.alive_ps(ps, ft) && ft > p
                    })
            });
            reg.chk(e, "K8", Class::SV, ok);
        }
        let first = x.by_eng(&arrs[0].player);
        let second = arrs.get(1).map(|a| a.t);
        let until = second.filter(|s| *s != 0).unwrap_or(end);
        let died = kills
            .iter()
            .find(|k| k.victim == first && arrs[0].t - 1000 <= k.t && k.t < until)
            .map(|k| k.t);
        if let Some(i) = reg.events.iter().position(|e| e.id == "arrival:1") {
            let f = &mut reg.events[i].f;
            f.util_before = rt.util_before;
            f.first_alone = rt.first_alone;
            f.died = died;
            f.second = second;
            reg.chk(i, "K8", Class::SV, rt.first_alone.unwrap_or(false) == died.is_some());
        }
    }
    // K7 departures (defending team), total order (left_ms, defender)
    let mut left: Vec<_> = rd
        .departures
        .iter()
        .filter(|d| Some(d.team.as_str()) == dfn)
        .collect();
    left.sort_by(|a, b| (a.left, &a.defender).cmp(&(b.left, &b.defender)));
    for d in left {
        let ps = x.by_eng(&d.defender);
        let e = reg.add(
            format!("left:{}:{}", d.defender, d.left),
            EventKind::LeftEarly,
            d.left,
            vec![d.defender.clone()],
            Facts {
                from: d.from.clone(),
                to: d.to.clone(),
                seen: d.seen,
                util: Some(d.util),
                arr: Some(d.arrived),
                ..Facts::default()
            },
        );
        let (fl, tl) = (d.from.as_deref(), d.to.as_deref());
        let ok = ps.is_some_and(|ps| {
            frame_at(rd, ps, d.left, 1000).is_some_and(|(_, uv)| in_zone(data, uv, fl, None))
                && frames_in(rd, ps, d.arrived - 1000, d.arrived + 1200)
                    .any(|(_, uv)| in_zone(data, uv, tl, None))
        });
        reg.chk(e, "K7", Class::SV, ok);
        let mut rec = 0;
        for ap in data.players.iter().filter(|q| Some(q.team.as_str()) == att) {
            let last = rd
                .tactic_pos
                .iter()
                .filter(|s| s.ps == ap.ps && s.t <= d.left)
                .next_back();
            if last.is_some_and(|s| {
                d.left - s.t <= 1000 && s.lane.as_deref() == tl && life.alive_ps(ap.ps, d.left)
            }) {
                rec += 1;
            }
        }
        reg.chk(e, "K7", Class::SV, d.seen == Some(rec));
        let u_rec = rd.utility.iter().any(|u| {
            att.is_some()
                && x.team_of(Some(u.ps)) == att
                && u.lane.as_deref() == tl
                && d.left - 10_000 <= u.t
                && u.t <= d.left
                && COUNTED.contains(&u.kind.as_str())
        });
        reg.chk(e, "K7", Class::SV, u_rec == d.util);
    }
    // K12 empty site at 15 s (defending team)
    let t15 = buy + 15_000;
    if let Some(dfn) = dfn {
        let lst = rd
            .empty15
            .iter()
            .find(|(t, _)| t == dfn)
            .and_then(|(_, l)| l.clone())
            .unwrap_or_default();
        let defenders: Vec<i64> = data
            .players
            .iter()
            .filter(|q| q.team == dfn)
            .map(|q| q.ps)
            .collect();
        if end < t15 {
            reg.missing.push(("K12", "round shorter than 15 s".into()));
        } else if lst.is_empty() {
            reg.missing.push(("K12", "no empty site at 15 s".into()));
        } else if !defenders.iter().any(|ps| life.alive_ps(*ps, t15)) {
            // TA-2b ruling 10 (gap 4): with no defender alive there is nobody to witness the setup
            reg.missing.push(("K12", "no defender alive at 15 s".into()));
        } else {
            let e = reg.add(
                format!("setup15:{dfn}"),
                EventKind::Setup15,
                t15,
                Vec::new(),
                Facts {
                    lanes: Some(lst.clone()),
                    ..Facts::default()
                },
            );
            let mut empty = Vec::new();
            for lane in data.lanes() {
                let occ = defenders.iter().any(|ps| {
                    life.alive_ps(*ps, t15)
                        && frame_at(rd, *ps, t15, 1000)
                            .is_some_and(|(_, uv)| in_zone(data, uv, Some(&lane), None))
                });
                let eff = rd.utility.iter().any(|u| {
                    x.team_of(Some(u.ps)) == Some(dfn)
                        && u.lane.as_deref() == Some(lane.as_str())
                        && COUNTED.contains(&u.kind.as_str())
                        && u.t <= t15
                        && rd
                            .active
                            .iter()
                            .any(|(s, a, b)| *s == u.seq && *a <= t15 && t15 < *b)
                });
                if !occ && !eff {
                    empty.push(lane);
                }
            }
            let witnesses = defenders
                .iter()
                .filter(|ps| life.alive_ps(**ps, t15) && frame_at(rd, **ps, t15, 1000).is_some())
                .count();
            let mut want = lst;
            want.sort();
            reg.chk(e, "K12", Class::SV, witnesses > 0 && empty == want);
        }
    }
    // utility events (scene moments)
    let mut post = 0;
    for u in &rd.utility {
        if u.t > end {
            post += 1;
            continue;
        }
        let known = data.player(u.ps).is_some();
        let e = reg.add(
            format!("util:{}", u.seq),
            EventKind::Util,
            u.t,
            if known { vec![x.eng(Some(u.ps))] } else { Vec::new() },
            Facts {
                kind: Some(u.kind.clone()),
                lane: u.lane.clone(),
                ..Facts::default()
            },
        );
        reg.chk(e, "U", Class::PP, known);
    }
    if post > 0 {
        reg.missing
            .push(("U", "utility after the round end (not a moment)".into()));
    }
    reg
}
