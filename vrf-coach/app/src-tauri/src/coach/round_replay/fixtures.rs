//! The 112 real-data fixtures of docs/ROUND_REPLAY.md G.2 (acceptance items 5, 6, 8 and the carried H2 / H3 / H4) on
//! the app side. Each changed input goes through the engine end to end (`Analysis::timeline_tampered`: Life, the
//! registry, every TA-2a build, the rotate holds) and then through this module's pane choice and row, so a check is
//! judged on the finally selected view. The lines and their order are the reference's (`RealFixtures` in
//! research/ai2/round_replay_proto.py, run by `--survey`); the log goes to ~/.vrf-coach/qa/TA-2b/phase1/.
use super::choice::{self, Built, Cand, STREAM_ONLY};
use super::view::View;
use super::{moments, RowOut, TeamCtx};
use crate::coach::{items, scenes, Team};
use demo_coach_engine::{
    schematics::{Kind, SceneInput},
    timeline::{
        clock, other_team, tenths, CheckRow, Class, EventKind, ReaderPlayer, RoundTimeline, SimFacts, Tamper,
        Timeline, COUNTED,
    },
    Analysis, CancelToken,
};
use serde_json::{json, Value};
use std::collections::BTreeSet;

const STEP_MS: i64 = 200;

fn py(b: bool) -> &'static str {
    if b {
        "True"
    } else {
        "False"
    }
}

fn opt(x: Option<&str>) -> String {
    x.map_or_else(|| "None".to_owned(), str::to_owned)
}

/// A raw movement row for `to` at `at + 1` placed at `from`'s replay frame of `src` (the latest alive sample with a
/// position at most one step old): the witness a copied hold frame needs (S10). Round is one-based.
fn movement_witness(to: i64, from: i64, src: i64, at: i64, r: i64) -> String {
    format!(
        "INSERT INTO player_movement
         SELECT pm.* REPLACE ({at} + 1 AS time_ms, {to} AS player_state,
                (f.v - k.y_scalar_add) / k.y_multiplier AS pos_x, (f.u - k.x_scalar_add) / k.x_multiplier AS pos_y)
         FROM (SELECT * FROM player_movement WHERE player_state = {from} AND time_ms <= {src} ORDER BY time_ms DESC LIMIT 1) pm
         CROSS JOIN (SELECT u, v FROM replay_frames WHERE round_number = {round} AND player_state = {from} AND t <= {src}
                     AND t > {src} - {STEP_MS} AND u IS NOT NULL AND v IS NOT NULL AND alive ORDER BY t DESC LIMIT 1) f
         CROSS JOIN replay_transform k",
        round = r - 1
    )
}

struct Match {
    mid: String,
    a: Analysis,
    input: SceneInput,
    tl: Timeline,
    players: Vec<ReaderPlayer>,
}

impl Match {
    fn ps(&self, label: &str) -> Option<i64> {
        self.players.iter().find(|p| p.label == label).map(|p| p.ps)
    }
    fn label(&self, ps: i64) -> String {
        self.players.iter().find(|p| p.ps == ps).map_or_else(String::new, |p| p.label.clone())
    }
    /// Player states of a team, in player-state order.
    fn team(&self, team: &str) -> Vec<i64> {
        let mut ps: Vec<i64> = self.players.iter().filter(|p| p.team == team).map(|p| p.ps).collect();
        ps.sort_unstable();
        ps
    }
    fn tampered(&self, r: i64, changes: &[Tamper]) -> Timeline {
        self.a
            .timeline_tampered(&self.input, r, changes, &CancelToken::default())
            .unwrap_or_else(|e| panic!("{} R{r} {changes:?}: {e:?}", self.mid))
            .expect("supported map")
    }
}

/// One (match, team, round) with its unchanged row and candidates.
struct Key<'a> {
    m: &'a Match,
    ctx: &'a TeamCtx,
    r: i64,
    dto: &'a Value,
    row: &'a RowOut,
}

impl<'a> Key<'a> {
    fn team(&self) -> &'static str {
        self.ctx.team
    }
    fn tl(&self) -> &'a RoundTimeline {
        self.m.tl.round(self.r).expect("round")
    }
    fn head(&self) -> String {
        format!("{} {} R{}", self.m.mid, self.team(), self.r)
    }
    fn is(&self, mid: &str, team: &str, r: i64) -> bool {
        self.m.mid == mid && self.team() == team && self.r == r
    }
    /// The view's candidates on a timeline, with the view that judged them.
    fn cands<'t>(&self, tl: &'t Timeline, dto: &'t Value) -> (View<'t>, Vec<Cand<'t>>)
    where
        'a: 't,
    {
        let rt = tl.round(self.r).expect("round");
        let mut v = View::new(self.team(), rt, dto);
        let bad = self.ctx.bad(self.r);
        let inputs = self.ctx.inputs(tl);
        let cands = choice::candidates(&mut v, &bad, &inputs);
        (v, cands)
    }
    /// A principle's (state, why) in the row built from a timeline and DTO.
    fn state_of(&self, tl: &Timeline, dto: &Value, p: &str) -> (Option<&'static str>, Option<String>) {
        let row = self.ctx.row(tl, dto).unwrap();
        row.views
            .iter()
            .find(|x| x.0 == p)
            .map_or((None, None), |x| (Some(x.1), x.3.clone()))
    }
}

fn moment_ids(row: &Value) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut ids = BTreeSet::new();
    let mut comp = BTreeSet::new();
    for m in items(&row["moments"]) {
        ids.insert(m["id"].as_str().unwrap_or_default().to_owned());
        for c in items(&m["c"]) {
            comp.insert(c[1].as_str().unwrap_or_default().to_owned());
        }
    }
    (ids, comp)
}

/// H2: a moment that states the death `kid` was not traded (first blood with `un`, the untraded death, the trade
/// scene's death and its +3 s mark). Both K5 mutations assert this is gone, not an empty list.
fn untraded_claimed(row: &Value, kid: i64) -> bool {
    let id = format!("kill:{kid}");
    items(&row["moments"]).iter().any(|m| {
        let (k, mid) = (m["k"].as_str().unwrap_or_default(), m["id"].as_str().unwrap_or_default());
        (mid == id && (k == "untraded" || k == "death_trade" || (k == "first_blood" && m["f"]["un"] == true)))
            || mid == format!("{id}+3s")
    })
}

#[derive(Default)]
struct Fixtures {
    rows: Vec<(bool, String)>,
    done: BTreeSet<&'static str>,
    kept_sim: usize,
    tactical_text: usize,
    stream_text: usize,
}

enum Absent {
    Ids(Vec<String>),
    Untraded(i64),
}

impl Fixtures {
    fn f(&mut self, ok: bool, line: String) {
        self.rows.push((ok, line));
    }

    /// H2: one change through the full final selected view: the claim is rejected, it is absent from the final
    /// moments and their components, and a bad round never turns into "nothing to change".
    fn run(&mut self, k: &Key<'_>, name: &str, eid: &str, changes: Vec<Tamper>, dto_mut: Option<&dyn Fn(&mut Value)>, absent: Absent) -> bool {
        let base = &k.tl().registry;
        if base.get(eid).is_none() || !base.ok(eid) {
            return false;
        }
        let tl2 = if changes.is_empty() { k.m.tl.clone() } else { k.m.tampered(k.r, &changes) };
        let mut dto2 = k.dto.clone();
        if let Some(f) = dto_mut {
            f(&mut dto2);
        }
        let row2 = k.ctx.row(&tl2, &dto2).unwrap();
        let (mids, comp) = moment_ids(&row2.row);
        let rejected = !View::new(k.team(), tl2.round(k.r).unwrap(), &dto2).claim(eid);
        let absent = match absent {
            Absent::Ids(ids) => ids.iter().all(|i| !mids.contains(i) && !comp.contains(i)),
            Absent::Untraded(kid) => !untraded_claimed(&row2.row, kid),
        };
        let gate = row2.bad.is_empty() || (row2.row["state"] != "none" && !items(&row2.row["views"]).is_empty());
        self.f(
            rejected && absent && gate,
            format!("H2 {} {name}: {eid} rejected={}, absent={}, gate={}", k.head(), py(rejected), py(absent), py(gate)),
        );
        true
    }

    fn key(&mut self, k: &Key<'_>) {
        let row = &k.row.row;
        let head = k.head();
        let view = |p: &str| k.row.views.iter().find(|x| x.0 == p);
        if k.is("f951cd7b", "Red", 11) || k.is("f951cd7b", "Blue", 11) {
            let fail: Vec<String> = items(&row["chk"]["fail"]).iter().map(|x| format!("'{}'", x.as_str().unwrap())).collect();
            self.f(
                fail.iter().any(|x| x == "'K11'"),
                format!("H1 {head}: registry K11 failure stored in row['chk']['fail'] ([{}])", fail.join(", ")),
            );
        }
        let m2 = [("03a473ff", "Blue", 22, 2), ("9cf73d54", "Red", 8, 1), ("9cf73d54", "Blue", 8, 1), ("bfd96ba4", "Red", 8, 1), ("bfd96ba4", "Blue", 8, 1)];
        if let Some(&(_, _, _, want)) = m2.iter().find(|x| k.is(x.0, x.1, x.2)) {
            let rms = items(&row["moments"]);
            let views = items(&row["views"]);
            let sel: Vec<usize> = items(if views.is_empty() { &row["sel"] } else { &views[0]["sel"] })
                .iter()
                .filter_map(|x| x.as_u64().map(|x| x as usize))
                .collect();
            let n = |m: &Value| m["f"]["n_opp"].as_i64().unwrap_or(-1);
            let all: Vec<String> = rms.iter().filter(|m| m["k"] == "clutch").map(|m| format!("(1, {})", n(m))).collect();
            let shown: Vec<String> = rms
                .iter()
                .enumerate()
                .filter(|(i, m)| m["k"] == "clutch" && sel.contains(i))
                .map(|(_, m)| format!("(1, {})", n(m)))
                .collect();
            let ok = rms.iter().any(|m| m["k"] == "clutch" && n(m) == want);
            self.f(ok, format!("M2 {head}: clutch moment 1v{want} present (got [{}]; shown [{}])", all.join(", "), shown.join(", ")));
        }
        let retake = view("retake_together");
        let st = retake.map(|x| x.1);
        let why = retake.and_then(|x| x.3.as_deref());
        if k.is("4a1fad2d", "Blue", 9) || k.is("b4bb658f", "Blue", 10) {
            self.f(
                retake.is_some() && st != Some("sim") && why == Some("no_time_change"),
                format!("H4 {head}: no-op retake is not a simulation ({}, {}); bad unit kept {}", opt(st), opt(why), py(retake.is_some())),
            );
        }
        if k.is("03a473ff", "Red", 14) || k.is("03a473ff", "Blue", 9) || k.is("1a35fead", "Red", 13) {
            self.f(
                st == Some("text") && why == Some("no_util_change"),
                format!("H4 {head}: retake with missing util and 0 qualifying effects falls back to text ({}, {}); bad unit kept", opt(st), opt(why)),
            );
        }
        if k.is("4a1fad2d", "Blue", 10) {
            self.f(st == Some("sim"), format!("H4 {head}: retake with verified qualifying defender effect stays sim ({})", opt(st)));
        }
        if k.is("03a473ff", "Blue", 13) {
            let vw = items(&row["views"]).iter().find(|x| x["p"] == "exec_smoke_and_flash");
            let sm = vw.map(|x| &x["sm"]);
            let d = sm.and_then(|sm| Some(sm["kr"][1].as_i64()? - sm["et"].as_i64()?));
            self.f(
                d == Some(2503),
                format!("H4 03a473ff Blue R13: killer marker keeps kill-time source timestamp (+{} ms after entry)", d.map_or("?".into(), |d| d.to_string())),
            );
            // H2: only the DTO execute clock changes; the execute simulation and the exec / entry moments go
            let mut dto2 = k.dto.clone();
            dto2["exec"]["clock"] = json!("9:99");
            let row2 = k.ctx.row(&k.m.tl, &dto2).unwrap();
            let vw2 = items(&row2.row["views"]).iter().find(|x| x["p"] == "exec_smoke_and_flash").cloned();
            let (mids, _) = moment_ids(&row2.row);
            let st2 = vw2.as_ref().and_then(|x| x["st"].as_str());
            self.f(
                st2 == Some("text") && !mids.contains(&format!("exec:{}", k.r)) && !mids.contains(&format!("entry:{}", k.r)),
                format!("H2 03a473ff Blue R13 DTO execute clock mutated: exec sim removed ({}), exec/entry absent from final view, bad unit kept", opt(st2)),
            );
        }
        let rotate_keys = [("03a473ff", "Red", 24), ("bb7cd1af", "Red", 30), ("e79d7399", "Blue", 5)];
        if rotate_keys.iter().any(|x| k.is(x.0, x.1, x.2)) {
            self.rotate(k);
        }
        let mutate = [("03a473ff", "Red", 4), ("1a35fead", "Red", 13), ("03a473ff", "Blue", 13), ("03a473ff", "Red", 24)];
        if mutate.iter().any(|x| k.is(x.0, x.1, x.2)) {
            self.mutations(k);
        }
        self.c2(k);
        self.matrix(k);
        if k.is("4a1fad2d", "Blue", 10) {
            self.scene(k);
        }
    }

    fn rotate(&mut self, k: &Key<'_>) {
        let head = k.head();
        let (v, cands) = k.cands(&k.m.tl, k.dto);
        let c = cands.iter().find(|c| c.p == "def_rotate_on_signals");
        self.f(
            c.is_some(),
            format!("H3 {head}: rotation candidate kept ({}, {})", opt(c.map(|c| c.state)), opt(c.and_then(|c| c.why.as_deref()))),
        );
        let Some(c) = c.filter(|c| c.state == "sim") else { return };
        let (Some(Built::Rotate(rb)), Some((info, eid))) = (c.b, c.rotate.as_ref()) else {
            panic!("{head}: a simulated rotation has its build")
        };
        let sim = rb.evidence.sim.as_ref().expect("rotate sim");
        self.f(sim.enemies_at == sim.diverge, format!("H3 {head}: enemy markers anchored at the fork"));
        let who = info["who"].as_str().unwrap().to_owned();
        let left = info["left"].as_i64().unwrap();
        let tl2 = k.m.tampered(k.r, &[Tamper::DepartureSeen { defender: who.clone(), left, seen: 2 }]);
        let r2 = &tl2.round(k.r).unwrap().registry;
        let anchor = c.anchor.as_deref().unwrap_or(eid);
        self.f(
            r2.get(anchor).is_some_and(|e| e.f.seen == Some(2)) && !r2.ok(anchor),
            format!("H3 {head}: mutating attackers_seen to 2 rejects the departure (recount disagrees) and makes it ineligible"),
        );
        if !k.is("03a473ff", "Red", 24) {
            return;
        }
        // H3: no position at the execute for a defender still alive fails S17 and falls back to text
        let dps = k.m.ps(&who).unwrap();
        let t_ex = info["exec"].as_i64().unwrap();
        let tl3 = k.m.tampered(k.r, &[Tamper::DropFramesIn { ps: dps, t0: t_ex - STEP_MS, t1: t_ex }]);
        let (st3, why3) = k.state_of(&tl3, k.dto, "def_rotate_on_signals");
        self.f(
            st3 == Some("text"),
            format!("H3 03a473ff Red R24 unknown location at execute: S17 rejects alive defender without frame ({}, {})", opt(st3), opt(why3.as_deref())),
        );
        // H3 (review 1 F6): an earlier departure of another defender, its frames copied from the real one and its hold
        // frame witnessed by a raw movement row, passes every eligibility check and reaches the final gate, where S17
        // fails (alive, no position at the execute): S17 [fail, pass] selects the real departure. With the real
        // defender's frames at the execute gone too, S17 is [fail, fail] and the view is text.
        let f_other = k.m.team(k.team()).into_iter().find(|ps| *ps != dps).unwrap();
        let arrived = info["arr"].as_i64().unwrap();
        let (lm0, am0) = (left - 2000, arrived - 2000);
        let from = info["from"].as_str().map(str::to_owned);
        let to = info["to"].as_str().map(str::to_owned);
        let changes = vec![
            Tamper::CopyFrames { from: dps, to: f_other, at: vec![(left, lm0), (arrived, am0)] },
            Tamper::WholeRoundSpan { ps: f_other },
            Tamper::DropKillsOf { victim: f_other },
            Tamper::AddDeparture {
                team: k.team().into(),
                defender: k.m.label(f_other),
                from: from.clone(),
                to: to.clone(),
                left: lm0,
                arrived: am0,
                seen: 0,
            },
        ];
        let mut dto4 = k.dto.clone();
        let who4 = v.dto_label(&k.m.label(f_other)).unwrap();
        dto4["def"]["left_early"].as_array_mut().unwrap().push(json!({
            "who": who4, "left": clock(lm0, k.tl().buy_end), "from": from, "to": to, "attackers_seen": 0,
        }));
        let con = k.m.a.connection();
        let witness = format!("player_state = {f_other} AND time_ms = {}", lm0 + 1);
        con.execute_batch(&movement_witness(f_other, dps, left, lm0, k.r)).unwrap();
        let (mut seqs, mut picked, mut both_st) = (Vec::new(), None, None);
        for both_fail in [false, true] {
            let mut ch = changes.clone();
            if both_fail {
                ch.push(Tamper::DropFramesIn { ps: dps, t0: t_ex - STEP_MS, t1: t_ex });
            }
            let tl4 = k.m.tampered(k.r, &ch);
            let mut v4 = View::new(k.team(), tl4.round(k.r).unwrap(), &dto4);
            let res = choice::rotate(&mut v4);
            seqs.push(v4.chk.iter().filter(|c| c.0 == "S17").map(|c| c.2).collect::<Vec<bool>>());
            if both_fail {
                both_st = k.state_of(&tl4, &dto4, "def_rotate_on_signals").0;
            } else {
                picked = res.ok().and_then(|(_, info, _)| info["who"].as_str().map(str::to_owned));
            }
        }
        con.execute_batch(&format!("DELETE FROM player_movement WHERE {witness}")).unwrap();
        let pyl = |x: &[bool]| format!("[{}]", x.iter().map(|b| py(*b)).collect::<Vec<_>>().join(", "));
        self.f(
            seqs == [vec![false, true], vec![false, false]] && picked.as_deref() == Some(who.as_str()) && both_st == Some("text"),
            format!(
                "H3 candidate loop: S17 {} -> second departure ({}) selected; both fail {} -> {}",
                pyl(&seqs[0]),
                opt(picked.as_deref()),
                pyl(&seqs[1]),
                opt(both_st)
            ),
        );
    }

    fn mutations(&mut self, k: &Key<'_>) {
        let r = k.r;
        let tl = k.tl();
        let base = &tl.registry;
        let ids = |x: &[String]| Absent::Ids(x.to_vec());
        let att = tl.attacker.clone().unwrap_or_default();
        if let Some(first) = base.first {
            let k0 = tl.kills.iter().find(|x| x.id == first).unwrap();
            let (killer, victim) = (k.m.ps(k0.killer.as_deref().unwrap()).unwrap(), k.m.ps(k0.victim.as_deref().unwrap()).unwrap());
            let kill = format!("kill:{first}");
            self.run(k, "K1w independent side (damage RPC removed)", &kill, vec![Tamper::DropLethal { damager: killer, victim }], None, ids(&[kill.clone()]));
            self.run(k, "K1w engine side (kill time +500 ms)", &kill, vec![Tamper::KillTime { id: first, t: k0.t + 500 }], None, ids(&[kill.clone()]));
            let mut elig: Vec<_> = base.events.iter().filter(|e| e.kind == EventKind::Kill).filter_map(|e| e.f.kid).filter(|x| *x != first).collect();
            elig.sort_by_key(|x| tl.kills.iter().find(|y| y.id == *x).map(|y| (y.t, y.id)));
            let other = elig.first().copied().unwrap();
            self.run(k, "K1 engine side (another kill moved first)", &format!("fb:{r}"), vec![Tamper::KillTime { id: other, t: k0.t - 3000 }], None, ids(&[]));
        }
        let (exec, entry, plant) = (format!("exec:{r}"), format!("entry:{r}"), format!("plant:{r}"));
        if base.get(&exec).is_some() {
            self.run(k, "K2 engine side (site changed)", &exec, vec![Tamper::ExecSiteOther { team: att.clone() }], None, ids(&[exec.clone(), entry.clone()]));
            self.run(k, "K2 independent side (attacker frames removed)", &exec, vec![Tamper::ClearFrames { ps: k.m.team(&att) }], None, ids(&[exec.clone(), entry.clone()]));
        }
        if let Some(en) = base.get(&entry) {
            let ps = k.m.ps(&en.actors[0]).unwrap();
            self.run(k, "K3 engine side (entry_ms shifted +10 s)", &entry, vec![Tamper::EntryShift { team: att.clone(), ms: 10_000 }], None, ids(&[entry.clone()]));
            self.run(k, "K3 independent side (entrant frames removed)", &entry, vec![Tamper::ClearFrames { ps: vec![ps] }], None, ids(&[entry.clone()]));
        }
        if base.get(&plant).is_some() {
            self.run(k, "K4 engine side (site enum changed)", &plant, vec![Tamper::PlantSiteOther], None, ids(&[plant.clone()]));
            self.run(k, "K4 independent side (replay plant 200 ms later)", &plant, vec![Tamper::PlantShift { ms: 200 }], None, ids(&[plant.clone()]));
        }
        let defuse = format!("defuse:{r}");
        if let Some(d) = base.get(&defuse) {
            let t = d.t;
            self.run(k, "K10 independent side (duplicate spikeDefused)", &defuse, vec![Tamper::AddSpike { name: "spikeDefused".into(), t: t - 5 }], None, ids(&[defuse.clone()]));
            self.run(k, "K10 engine side (defuse 500 ms early)", &defuse, vec![Tamper::DefuseShift { ms: -500 }], None, ids(&[defuse.clone()]));
        }
        let end = format!("end:{r}");
        self.run(k, "K11 engine side (result changed)", &end, vec![Tamper::ResultFlip], None, ids(&[end.clone()]));
        self.run(k, "K11 independent side (result RPC 5 s off)", &end, vec![Tamper::ResultShift { ms: 5000 }], None, ids(&[end.clone()]));
        if let Some(e) = base.events.iter().find(|e| e.kind == EventKind::Clutch) {
            let all: Vec<i64> = k.m.players.iter().map(|p| p.ps).collect();
            let kid = e.f.kid.unwrap();
            self.run(k, "K9 engine side (count +1)", &e.id, vec![Tamper::KillMatesAlive { id: kid, delta: 1 }], None, ids(&[e.id.clone()]));
            self.run(k, "K9 independent side (a frame alive flag flipped)", &e.id, vec![Tamper::FlipFrameAfter { t: e.t, within: STEP_MS + 20 }], None, ids(&[e.id.clone()]));
            self.run(k, "K9 independent side (all frames removed -> 0 witnesses must fail)", &e.id, vec![Tamper::ClearFrames { ps: all }], None, ids(&[e.id.clone()]));
        }
        if let Some(e) = base.events.iter().find(|e| e.kind == EventKind::Arrival) {
            let ps = k.m.ps(&e.actors[0]).unwrap();
            self.run(k, "K8 independent side (arrival frames removed)", &e.id, vec![Tamper::ClearFrames { ps: vec![ps] }], None, ids(&[e.id.clone()]));
            self.run(
                k,
                "K8 engine side (arrival is an anchor)",
                &e.id,
                vec![Tamper::Anchors { team: other_team(&att).into(), players: vec![e.actors[0].clone()] }],
                None,
                ids(&[e.id.clone()]),
            );
        }
        if let Some(e) = base.events.iter().find(|e| e.kind == EventKind::LeftEarly) {
            let seen = e.f.seen.unwrap_or(0);
            self.run(
                k,
                "K7 engine side (attackers_seen +1)",
                &e.id,
                vec![Tamper::DepartureSeen { defender: e.actors[0].clone(), left: e.t, seen: seen + 1 }],
                None,
                ids(&[e.id.clone()]),
            );
            let change = if seen != 0 {
                Tamper::ClearTacticPos
            } else {
                let ap = k.m.team(&att).into_iter().find(|ps| tl.life.alive_ps(*ps, e.t)).unwrap();
                Tamper::AddTacticPos { t: e.t, ps: ap, lane: e.f.to.clone().unwrap() }
            };
            self.run(k, "K7 independent side (tactical samples changed)", &e.id, vec![change], None, ids(&[e.id.clone()]));
        }
        if base.get(&exec).is_some() && super::view::truthy(&k.dto["exec"]) {
            let clock = |d: &mut Value| d["exec"]["clock"] = json!("9:99");
            self.run(k, "PP DTO side (execute clock changed)", &exec, Vec::new(), Some(&clock), ids(&[exec.clone(), entry.clone()]));
        }
    }

    /// The retake's counted effects in the plant lane between the plant and the simulated first arrival: the stream
    /// records with a valid claim, and those a tactical record witnesses (C2).
    fn effects(v: &View<'_>, sim: &SimFacts) -> (Vec<i64>, Vec<i64>, i64, Option<String>) {
        let tl = v.tl;
        let site = tl.retake.iter().find(|x| x.team == v.team).and_then(|x| x.site.clone());
        let first_arr = sim.edits.iter().map(|e| e.go.unwrap_or(e.hold) + (e.until - e.hold)).min().unwrap_or_default();
        let stream: Vec<_> = tl
            .util
            .iter()
            .filter(|u| {
                u.team.as_deref() == Some(v.team)
                    && u.lane == site
                    && COUNTED.contains(&u.kind.as_str())
                    && tl.plant.is_some_and(|p| p <= u.t && u.t <= first_arr)
                    && u.t < tl.end
                    && v.claim(&format!("util:{}", u.seq))
            })
            .collect();
        let qual = stream.iter().filter(|u| u.witnessed).map(|u| u.seq).collect();
        (stream.iter().map(|u| u.seq).collect(), qual, first_arr, site)
    }

    fn c2(&mut self, k: &Key<'_>) {
        let head = k.head();
        let tl = k.tl();
        let (v, cands) = k.cands(&k.m.tl, k.dto);
        let Some(c) = cands.iter().find(|c| c.p == "retake_together") else { return };
        let Some(Built::Scene(b)) = c.b else { return };
        let Some(sim) = b.sim.as_ref() else { return };
        if tl.retake.iter().find(|x| x.team == k.team()).and_then(|x| x.util_before) != Some(false) {
            return;
        }
        let (stream, qual, first_arr, site) = Self::effects(&v, sim);
        if c.state == "sim" {
            self.kept_sim += 1;
            let t = k.state_of(&k.m.tampered(k.r, &[Tamper::DropUtilityWitness { seqs: qual.clone() }]), k.dto, "retake_together");
            let s = k.state_of(&k.m.tampered(k.r, &[Tamper::DropUtility { seqs: qual.clone() }]), k.dto, "retake_together");
            let text = |x: &(Option<&str>, Option<String>)| x.0 == Some("text") && x.1.as_deref() == Some("no_util_change");
            self.tactical_text += usize::from(t.0 == Some("text"));
            self.stream_text += usize::from(s.0 == Some("text"));
            self.f(
                text(&t) && text(&s),
                format!(
                    "C2 {head}: kept retake simulation ({} witnessed effect(s), {} in the stream); tactical record removed -> {}/{}; stream record removed -> {}/{}",
                    qual.len(),
                    stream.len(),
                    opt(t.0),
                    opt(t.1.as_deref()),
                    opt(s.0),
                    opt(s.1.as_deref())
                ),
            );
        }
        if k.is("03a473ff", "Red", 14) {
            self.f(
                c.state == "text" && c.why.as_deref() == Some("no_util_change"),
                format!("C2 {head} unmodified: text / no_util_change ({}, {})", c.state, opt(c.why.as_deref())),
            );
            let seq = tl.util.iter().map(|u| u.seq).max().unwrap_or(0) + 1;
            let ps = k.m.team(k.team())[0];
            let plant = tl.plant.unwrap();
            let t_ins = plant + (first_arr - plant) / 2;
            let site = site.unwrap();
            let insert = [Tamper::AddUtility { seq, t: t_ins, ps, kind: "flash".into(), lane: site.clone() }];
            let tl2 = k.m.tampered(k.r, &insert);
            let (st, why) = k.state_of(&tl2, k.dto, "retake_together");
            self.f(
                st == Some("text") && why.as_deref() == Some("no_util_change"),
                format!(
                    "C2 {head}: one in-window flash inserted into the replay stream only (+{} s, lane {site}) -> {}/{} (stays text: no tactical record)",
                    tenths(t_ins - plant),
                    opt(st),
                    opt(why.as_deref())
                ),
            );
            STREAM_ONLY.with(|x| x.set(true));
            let (st0, why0) = k.state_of(&tl2, k.dto, "retake_together");
            STREAM_ONLY.with(|x| x.set(false));
            self.f(
                st0 == Some("sim"),
                format!("C2 control: under the round-7 rule (stream alone) the same insertion would simulate ({}, {})", opt(st0), opt(why0.as_deref())),
            );
        }
    }

    /// K5, K6 and K12 two-sided, through the final selected view, on the first round of the cohort that has them.
    fn matrix(&mut self, k: &Key<'_>) {
        let tl = k.tl();
        let base = &tl.registry;
        let v = View::new(k.team(), tl, k.dto);
        let mut elig: Vec<_> = tl.kills.iter().filter(|x| base.get(&format!("kill:{}", x.id)).is_some()).collect();
        elig.sort_by_key(|x| (x.t, x.id));
        if !self.done.contains("K5") {
            let un = elig.iter().find(|x| {
                let id = format!("untraded:{}", x.id);
                x.victim_team.as_deref() == Some(k.team())
                    && base.get(&id).is_some_and(|e| e.f.untraded == Some(true))
                    && v.claim(&id)
            });
            if let Some(x) = un {
                let id = format!("untraded:{}", x.id);
                self.run(k, "K5 engine side (traded flag flipped)", &id, vec![Tamper::KillTraded { id: x.id, traded: true }], None, Absent::Untraded(x.id));
                let victim = k.m.ps(x.victim.as_deref().unwrap()).unwrap();
                let killer = k.m.ps(x.killer.as_deref().unwrap()).unwrap();
                if let Some(mate) = k.m.team(k.team()).into_iter().find(|ps| *ps != victim) {
                    self.run(
                        k,
                        "K5 independent side (trading damage RPC added)",
                        &id,
                        vec![Tamper::AddLethal { t: x.t + 1000, damager: mate, victim: killer }],
                        None,
                        Absent::Untraded(x.id),
                    );
                    self.done.insert("K5");
                }
            }
        }
        if !self.done.contains("K6") {
            let tr = elig.iter().find(|x| {
                let id = format!("trade:{}", x.id);
                x.killer_team.as_deref() == Some(k.team())
                    && base.get(&id).is_some_and(|e| e.f.avenged.is_some())
                    && v.claim(&id)
            });
            if let Some(x) = tr {
                let id = format!("trade:{}", x.id);
                let aid = base.get(&id).unwrap().f.avenged.unwrap();
                let ak = tl.kills.iter().find(|y| y.id == aid).unwrap();
                let absent = || Absent::Ids(if base.first != Some(x.id) { vec![format!("kill:{}", x.id)] } else { Vec::new() });
                self.run(k, "K6 engine side (trade_kill flag flipped)", &id, vec![Tamper::KillTradeKill { id: x.id, trade_kill: false }], None, absent());
                let (dm, vi) = (k.m.ps(ak.killer.as_deref().unwrap()).unwrap(), k.m.ps(ak.victim.as_deref().unwrap()).unwrap());
                self.run(k, "K6 independent side (avenged death RPC removed)", &id, vec![Tamper::DropLethal { damager: dm, victim: vi }], None, absent());
                self.done.insert("K6");
            }
        }
        if !self.done.contains("K12") {
            if let Some(e) = base.events.iter().find(|e| e.kind == EventKind::Setup15 && v.claim(&e.id)) {
                let dfn = other_team(tl.attacker.as_deref().unwrap_or_default());
                self.run(
                    k,
                    "K12 engine side (def_empty15 changed)",
                    &e.id,
                    vec![Tamper::Empty15 { team: dfn.into(), lanes: Some(vec!["Z".into()]) }],
                    None,
                    Absent::Ids(vec![e.id.clone()]),
                );
                self.run(
                    k,
                    "K12 independent side (defender frames removed)",
                    &e.id,
                    vec![Tamper::ClearFrames { ps: k.m.team(dfn) }],
                    None,
                    Absent::Ids(vec![e.id.clone()]),
                );
                self.done.insert("K12");
            }
        }
    }

    /// H2: a registry row forced to fail on arrival:1 keeps it out of the retake scene's moments, and the simulation
    /// anchored on it falls back.
    fn scene(&mut self, k: &Key<'_>) {
        let (v0, c0) = k.cands(&k.m.tl, k.dto);
        let Some(Built::Scene(b0)) = c0.iter().find(|c| c.p == "retake_together" && c.state == "sim").and_then(|c| c.b) else {
            return;
        };
        let (scene0, n0) = moments::scene(&v0, b0, Kind::Retake);
        let mut tl2 = k.m.tl.clone();
        let rt = tl2.rounds.iter_mut().find(|x| x.round == k.r).unwrap();
        let e = rt.registry.events.iter_mut().find(|e| e.id == "arrival:1").unwrap();
        e.rows.push(CheckRow { code: "K8", class: Class::SV, ok: false });
        let (v, cands) = k.cands(&tl2, k.dto);
        let c = cands.iter().find(|c| c.p == "retake_together").unwrap();
        let Some(Built::Scene(b)) = c.b else { panic!("retake build") };
        let (scene, n) = moments::scene(&v, b, Kind::Retake);
        self.f(
            scene0.iter().any(|m| m.id == "arrival:1") && scene.iter().all(|m| m.id != "arrival:1") && n == n0 + 1,
            "H2 a rejected registry event cannot come back through a scene".into(),
        );
        self.f(
            c.state != "sim" && c.why.as_deref() == Some("anchor_rejected"),
            "H2 a rejected anchor turns the simulation into a fallback".into(),
        );
    }
}

fn qa() -> std::path::PathBuf {
    std::path::PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TA-2b/phase1")
}

/// The 112 real-data fixtures, in the reference's order: (match id order, Red then Blue, round order).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn real_data_fixtures() {
    let mut fx = Fixtures::default();
    for id in scenes::tests::ids() {
        let mut a = scenes::tests::analysis(&id);
        let input = scenes::input(&a.report).unwrap();
        let (_, tl) = scenes::build_with_timeline(&mut a, &CancelToken::default()).unwrap();
        let players = a.round_replay_players().unwrap();
        let m = Match { mid: id[..8].to_owned(), a, input, tl: tl.unwrap(), players };
        for anchor in [Team::Red, Team::Blue] {
            let ctx = TeamCtx::new(&m.a.report, anchor).unwrap().unwrap();
            for dto in ctx.rounds() {
                let row = ctx.row(&m.tl, dto).unwrap();
                fx.key(&Key { m: &m, ctx: &ctx, r: row.r, dto, row: &row });
            }
        }
    }
    let ok = fx.rows.iter().filter(|x| x.0).count();
    let mut log: Vec<String> = fx.rows.iter().map(|(ok, l)| format!("   {}   {l}", if *ok { "ok  " } else { "FAIL" })).collect();
    log.push(format!(
        "C2 retakes: kept simulations {}, text after the tactical record is removed {}, text after the stream record is removed {}",
        fx.kept_sim, fx.tactical_text, fx.stream_text
    ));
    log.push(format!("real-data fixtures: {ok} ok, {} failed", fx.rows.len() - ok));
    std::fs::create_dir_all(qa()).unwrap();
    std::fs::write(qa().join("app_fixtures.log"), log.join("\n") + "\n").unwrap();
    let failed: Vec<_> = fx.rows.iter().filter(|x| !x.0).map(|x| &x.1).collect();
    assert!(failed.is_empty(), "{failed:#?}");
    assert_eq!(fx.rows.len(), 112);
    assert_eq!([fx.kept_sim, fx.tactical_text, fx.stream_text], [9, 9, 9]);
}
