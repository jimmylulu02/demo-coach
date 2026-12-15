//! One (team, round) `team_round_replay` row, projection v3 (docs/ROUND_REPLAY.md C.0). Reference:
//! research/ai2/round_replay_proto.py `build_round_row`, `summary_rejected`.
use super::choice::{self, TeamInputs};
use super::moments::{self, Mom};
use super::view::{truthy, View};
use demo_coach_engine::timeline::{Class, EventKind, RoundTimeline, PROJ_V};
use serde_json::{json, Map, Value};

/// What the survey and the tests read besides the row.
pub(super) struct Built {
    pub row: Value,
    /// (principle, state, cue, why) of each view, best first.
    pub views: Vec<(String, &'static str, Option<&'static str>, Option<String>)>,
    /// Capped moment kinds of the default view.
    pub capped_kinds: Vec<&'static str>,
    pub rejected: usize,
    /// The view's own check rows (PP, C, SC, KM, M4, S17).
    pub checks: Vec<(&'static str, Class, bool)>,
    /// (id, kind, t) of the default view's selected moments.
    pub shown: Vec<(String, &'static str, i64)>,
}

pub(super) fn build(team: &'static str, tl: &RoundTimeline, dto: &Value, bad: &[String], inputs: &TeamInputs<'_>, assessed: bool) -> Built {
    let r = tl.round;
    let mut v = View::new(team, tl, dto);
    let general = moments::general(&v);
    let cands = choice::candidates(&mut v, bad, inputs);
    let mut union: Vec<Mom> = Vec::new();
    let mut rejected = 0;
    let mut per_view = Vec::new();
    let mut capped_main: Option<Vec<&'static str>> = None;
    for c in &cands {
        let mut scene = Vec::new();
        if let (Some(choice::Built::Scene(b)), Some(sc)) = (c.b, c.sc) {
            let (s, n) = moments::scene(&v, b, sc.kind);
            scene = s;
            rejected += n;
        }
        if let Some((_, eid)) = &c.rotate {
            scene = choice::rotate_departure(&v, eid)
                .map(|e| vec![moments::of_event(e, "left_early", moments::facts(&e.f))])
                .unwrap_or_default();
        }
        let anchor = c.anchor.clone();
        if let Some(a) = anchor.as_deref() {
            if !general.iter().chain(scene.iter()).any(|m| m.id == a) {
                if let Some(e) = v.ev(a).filter(|_| v.claim(a)) {
                    let kind = match e.kind {
                        EventKind::Kill if c.scene_kind == Some("trade") => Some("death_trade"),
                        EventKind::Kill => Some("death"),
                        EventKind::Arrival => Some("arrival"),
                        EventKind::Entry => Some("entry"),
                        EventKind::LeftEarly => Some("left_early"),
                        _ => None,
                    };
                    if let Some(kind) = kind {
                        let mut f = moments::arrival_facts(&v, kind, moments::facts(&e.f));
                        if kind == "entry" {
                            f.insert("ours".into(), json!(e.f.team.as_deref() == Some(team)));
                        }
                        scene.push(moments::of_event(e, kind, f));
                    }
                }
            }
        }
        let sel = moments::select(&general, &scene, anchor.as_deref());
        if capped_main.is_none() {
            capped_main = Some(sel.capped.iter().map(|i| sel.get(i).kind).collect());
        }
        for i in &sel.ids {
            if !union.iter().any(|m| &m.id == i) {
                union.push(sel.get(i).clone());
            }
        }
        per_view.push(sel);
    }
    let sel0 = moments::select(&general, &[], None);
    for i in &sel0.ids {
        if !union.iter().any(|m| &m.id == i) {
            union.push(sel0.get(i).clone());
        }
    }
    let mut order = union;
    order.sort_by(|a, b| a.sort_key().cmp(&b.sort_key()));
    let index = |id: &str| order.iter().position(|m| m.id == id).expect("moment in the union");
    let sorted = |ids: &mut dyn Iterator<Item = usize>| {
        let mut x: Vec<usize> = ids.collect();
        x.sort_unstable();
        x
    };
    let mut views = Vec::new();
    for (c, sel) in cands.iter().zip(&per_view) {
        let scene_ids: Vec<&String> = sel.ids.iter().filter(|i| sel.get(i).scene).collect();
        let links: Map<String, Value> = sel
            .ids
            .iter()
            .filter_map(|i| {
                let m = sel.get(i);
                m.link.as_ref().filter(|l| truthy(l) && m.scene).map(|l| (index(i).to_string(), l.clone()))
            })
            .collect();
        let mut sv = choice::stored_view(
            c,
            &v,
            sorted(&mut sel.ids.iter().map(|i| index(i))),
            sorted(&mut scene_ids.iter().map(|i| index(i))),
            links,
        );
        if c.p == "retake_together" {
            let rf = tl.retake.iter().find(|x| x.team == team);
            // fix F1: first_alone comes from the arrivals: kept only while every arrival claim holds
            let alone = rf.and_then(|x| x.first_alone);
            let alone_ok = v.arrivals_ok() && (alone != Some(true) || v.claim("arrival:1"));
            sv["rt"] = json!({
                "util_before": rf.and_then(|x| x.util_before),
                "first_alone": alone.filter(|_| alone_ok),
                "anchors": rf.map_or(0, |x| x.anchors),
            });
        }
        views.push(sv);
    }
    let state = if !cands.is_empty() {
        "ok"
    } else if assessed {
        "nothing"
    } else {
        "not_assessed"
    };
    let reg_rows: Vec<_> = tl.registry.events.iter().flat_map(|e| e.rows.iter()).collect();
    let mut fail: Vec<&str> = v
        .chk
        .iter()
        .filter(|(_, class, ok)| *class != Class::AV && !ok)
        .map(|(code, _, _)| *code)
        .chain(reg_rows.iter().filter(|x| x.class != Class::AV && !x.ok).map(|x| x.code))
        .collect();
    fail.sort_unstable();
    fail.dedup();
    let plant = tl.plant.filter(|p| *p < tl.end);
    let mut row = json!({
        "v": PROJ_V, "team": team, "r": r, "state": state,
        "clk": [tl.buy_end, plant, tl.end],
        "moments": order.iter().map(Mom::store).collect::<Vec<_>>(),
        "sel": sorted(&mut sel0.ids.iter().map(|i| index(i))),
        "views": views,
        "chk": {"n": v.chk.len() + reg_rows.len(), "fail": fail},
    });
    // ruling 10 (gap 9): the summary reads the DTO execute and plant only if their event is valid in this view
    let rej: Vec<&str> = ["exec", "plant"]
        .into_iter()
        .filter(|k| truthy(&dto[*k]) && !v.claim(&format!("{k}:{r}")))
        .collect();
    if !rej.is_empty() {
        row["rej"] = json!(rej);
    }
    let shown = per_view
        .first()
        .map_or(&sel0.ids, |s| &s.ids)
        .iter()
        .map(|i| {
            let m = &order[index(i)];
            (m.id.clone(), m.kind, m.t)
        })
        .collect();
    Built {
        checks: v.chk.clone(),
        shown,
        row,
        views: cands.iter().map(|c| (c.p.clone(), c.state, c.cue, c.why.clone())).collect(),
        capped_kinds: if cands.is_empty() {
            sel0.capped.iter().map(|i| sel0.get(i).kind).collect()
        } else {
            capped_main.unwrap_or_default()
        },
        rejected,
    }
}
