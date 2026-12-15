//! The synthetic fixtures of docs/ROUND_REPLAY.md G.2 that belong to the app (ruling 3): M1 (5), M4 (9; the Life
//! half of the two revive cases is `engine/src/timeline/tests.rs`), and the data half of the six render / proof
//! fixtures (three data properties, one per zh-CN / en pair). M2 (3) and the two write tests are the engine's; the H1
//! read states and C1 run on real rows in `tests.rs`; the 8 narration fixtures stay in the reference for TA-8.
use super::choice::{s17_retake, validate_script};
use super::moments::{self, Mom, CAP, CAP_HARD};
use super::reader::obj_state;
use super::view::View;
use demo_coach_engine::timeline::{
    clock, EditFacts, Event, EventKind, Facts, KillInfo, Life, Registry, RetakeInfo, RoundTimeline, SimFacts,
};
use serde_json::{json, Map, Value};

fn ev(id: &str, kind: EventKind, t: i64, actors: &[&str], f: Facts) -> Event {
    Event { id: id.into(), kind, t, actors: actors.iter().map(|x| (*x).to_owned()).collect(), f, rows: Vec::new() }
}

fn round(events: Vec<Event>, kills: Vec<KillInfo>) -> RoundTimeline {
    RoundTimeline {
        round: 1,
        buy_end: 0,
        end: 90_000,
        plant: None,
        attacker: Some("Red".into()),
        winner: Some("Red".into()),
        registry: Registry { events, first: None, missing: Vec::new() },
        kills,
        util: Vec::new(),
        retake: Vec::new(),
        entry_drawable: false,
        rotate: Vec::new(),
        life: Life::default(),
    }
}

fn end() -> Event {
    ev("end:1", EventKind::End, 90_000, &[], Facts { res: Some("elimination".into()), winner: Some("Red".into()), ..Facts::default() })
}

fn mom(id: &str, kind: &'static str, t: i64) -> Mom {
    Mom::new(id, kind, t, vec![(kind, id, t)], Vec::new(), Map::new())
}

/// M1: execute and entry merge into one moment at exactly 1.5 s apart and not at 1.501 s, through `general` itself
/// (the view's own PP rows run against a DTO that agrees).
#[test]
fn m1_execute_entry_merge_boundary() {
    for (gap, merged) in [(1500, true), (1501, false)] {
        let tl = round(
            vec![
                ev("exec:1", EventKind::Exec, 20_000, &[], Facts {
                    site: Some("A".into()),
                    kinds: Some(vec!["smoke".into()]),
                    team: Some("Red".into()),
                    ..Facts::default()
                }),
                ev("entry:1", EventKind::Entry, 20_000 + gap, &["Red Jett"], Facts {
                    site: Some("A".into()),
                    team: Some("Red".into()),
                    dry: Some(false),
                    ..Facts::default()
                }),
                end(),
            ],
            Vec::new(),
        );
        let dto = json!({
            "result": "elimination", "won": true, "kills": [],
            "exec": {"clock": clock(20_000, 0), "site": "A", "team": "us", "kinds": ["smoke"],
                     "entry": {"clock": clock(20_000 + gap, 0), "who": "us:Jett"}},
        });
        let v = View::new("Red", &tl, &dto);
        assert!(v.claim("exec:1") && v.claim("entry:1"), "the DTO agrees with the registry");
        let gms: Vec<_> = moments::general(&v).into_iter().filter(|m| m.kind == "exec" || m.kind == "entry").collect();
        if merged {
            assert_eq!(gms.len(), 1, "{gap}");
            assert_eq!((gms[0].kind, gms[0].c.len()), ("entry", 2));
        } else {
            assert_eq!(gms.len(), 2, "{gap}");
        }
    }
}

/// M1: two departures in the same millisecond keep two identities in (t, kind, id) order, whatever the input order.
#[test]
fn m1_same_ms_departures_keep_two_ids_in_a_stable_order() {
    let a = mom("left:Red Sova:5000", "left_early", 5000);
    let b = mom("left:Red Jett:5000", "left_early", 5000);
    let ids = moments::select(&[a.clone(), b.clone()], &[], None).ids;
    assert_eq!(ids, ["left:Red Jett:5000", "left:Red Sova:5000"]);
    assert_eq!(moments::select(&[b, a], &[], None).ids, ids);
}

/// M1: cap overflow keeps the reserved moments (end, first blood, plant, anchor), shows CAP_HARD, at most CAP
/// general ones, and caps the rest.
#[test]
fn m1_cap_overflow_keeps_the_reserved_moments() {
    let mut gen = vec![mom("end:1", "end", 90_000), mom("kill:1", "first_blood", 10_000), mom("plant:1", "plant", 50_000)];
    gen.extend((0..3).map(|i| mom(&format!("clutch:{i}"), "clutch", 20_000 + i)));
    gen.extend((0..4).map(|i| mom(&format!("left:X:{i}"), "left_early", 30_000 + i)));
    let mut sc: Vec<Mom> = (0..5)
        .map(|i| {
            let mut m = mom(&format!("util:{i}"), "util", 40_000 + i);
            m.scene = true;
            m
        })
        .collect();
    sc.push(mom("arrival:1", "arrival", 60_000));
    let sel = moments::select(&gen, &sc, Some("arrival:1"));
    for id in ["end:1", "kill:1", "plant:1", "arrival:1"] {
        assert!(sel.ids.iter().any(|x| x == id), "{id} reserved");
    }
    assert_eq!(sel.ids.len(), CAP_HARD);
    assert!(sel.ids.iter().filter(|i| !i.starts_with("util:")).count() <= CAP);
    assert_eq!(sel.capped.len(), gen.len() + sc.len() - CAP_HARD);
}

fn sim(t0: i64, t1: i64, d: i64, hold: i64, go: Option<i64>, until: i64) -> SimFacts {
    SimFacts {
        t0,
        t1,
        diverge: d,
        enemies_at: d,
        enemy_kill: None,
        kills: Vec::new(),
        edits: vec![EditFacts { ps: 1, actor: "Red Jett".into(), hold, go, until }],
    }
}

/// M4: the script bounds (buy_end 1 s, end 10 s), and the alive flag the engine computes with Life at the hold.
#[test]
fn m4_script_validation() {
    let base = sim(1000, 9000, 2000, 2000, None, 2000);
    let cases = [
        ("D = buy_end - 1", sim(1000, 9000, 999, 2000, None, 2000), false),
        ("D = end", sim(1000, 10_000, 10_000, 10_000, None, 10_000), false),
        ("D = end - 1", sim(9000, 9999, 9999, 9999, None, 9999), true),
        ("hold < D", sim(1000, 9000, 2000, 1999, None, 2500), false),
        ("until < hold", sim(1000, 9000, 2000, 2500, None, 2400), false),
        ("go < hold", sim(1000, 9000, 2000, 2500, Some(2400), 3000), false),
        ("go null = hold indefinitely", base.clone(), true),
    ];
    for (name, s, want) in cases {
        assert_eq!(validate_script(&s, 1000, 10_000, &[true]), want, "{name}");
    }
    // death before D then a revive: Life says alive at the hold; without the revive the actor cannot be edited
    assert!(validate_script(&base, 1000, 10_000, &[true]), "death before D then revive");
    assert!(!validate_script(&base, 1000, 10_000, &[false]), "death before D without a revive");
}

fn kill(id: i64, t: i64, mate_frames_m: Option<f64>) -> KillInfo {
    KillInfo {
        id,
        t,
        killer: Some("Blue Sova".into()),
        victim: Some("Red Jett".into()),
        killer_team: Some("Blue".into()),
        victim_team: Some("Red".into()),
        opening: false,
        dto_t: clock(t, 0),
        mate_frames_m,
    }
}

fn untraded_round(mate_frames_m: Option<f64>) -> RoundTimeline {
    round(
        vec![
            ev("kill:1", EventKind::Kill, 30_000, &["Blue Sova", "Red Jett"], Facts { kid: Some(1), ..Facts::default() }),
            ev("untraded:1", EventKind::Claim, 30_000, &[], Facts { untraded: Some(true), ..Facts::default() }),
            end(),
        ],
        vec![kill(1, 30_000, mate_frames_m)],
    )
}

fn untraded_dto(kills: Value) -> Value {
    json!({"result": "elimination", "won": true, "kills": kills})
}

/// Data half of "H1 render zh-CN / en: first blood without a DTO kill row uses the no-place variant". The response
/// never carries a place (the renderer looks the DTO row up by (t, killer, victim)); a death whose DTO kill row is
/// missing fails its PP row, so it reaches no moment at all rather than one with an invented place.
#[test]
fn data_half_a_death_without_a_dto_kill_row_has_no_place() {
    let tl = untraded_round(None);
    let row = json!({"killer": "them:Sova", "victim": "us:Jett", "t": clock(30_000, 0), "traded_3s": false, "mate_m": 3.0});
    let dto = untraded_dto(json!([row]));
    let v = View::new("Red", &tl, &dto);
    let with_row: Vec<Value> = moments::general(&v).iter().map(Mom::store).collect();
    let un = with_row.iter().find(|m| m["k"] == "untraded").expect("the untraded death");
    assert!(un.get("place").is_none() && un["f"].get("place").is_none());
    let dto = untraded_dto(json!([]));
    let v = View::new("Red", &tl, &dto);
    assert!(!v.claim("untraded:1"));
    assert!(moments::general(&v).iter().all(|m| m.kind != "untraded"));
}

/// Data half of "H1 render zh-CN / en: an unverified mate distance is dropped": the DTO distance is stored only when
/// the replay frames confirm it (within 2.7 m); otherwise the moment has no `mate_m`.
#[test]
fn data_half_an_unverified_mate_distance_is_not_stored() {
    let row = json!({"killer": "them:Sova", "victim": "us:Jett", "t": clock(30_000, 0), "traded_3s": false, "mate_m": 3.0});
    let dto = untraded_dto(json!([row]));
    for (frames, want) in [(Some(3.5), Some(json!(3.0))), (Some(9.0), None), (None, None)] {
        let tl = untraded_round(frames);
        let v = View::new("Red", &tl, &dto);
        let stored: Vec<Value> = moments::general(&v).iter().map(Mom::store).collect();
        let un = stored.iter().find(|m| m["k"] == "untraded").expect("the untraded death");
        assert_eq!(un["f"].get("mate_m").cloned(), want, "frames {frames:?}");
    }
}

/// Data half of "H4/H1 zh-CN / en: retained-only proof_rows renders dashed plant reference after D without draw": the
/// plant reference of a retake whose plant lies after the fork comes from the retained row alone (`clk`, `sm.et`).
#[test]
fn data_half_a_plant_after_the_fork_is_a_retained_reference() {
    assert_eq!(obj_state(&json!(50_000), &json!(49_000), Some("retake")), json!({"plant": "ref", "plant_t": 50_000}));
    assert_eq!(obj_state(&json!(48_000), &json!(49_000), Some("retake")), json!({"plant": "before", "plant_t": 48_000}));
    assert_eq!(obj_state(&json!(50_000), &json!(49_000), Some("trade")), json!({"plant": null, "plant_t": 50_000}));
    assert_eq!(obj_state(&Value::Null, &json!(49_000), Some("retake")), json!({"plant": null, "plant_t": null}));
}

/// H4 (ruling 5): a retake whose first defender went in alone, with utility already present, is a simulation only if
/// the corrected arrivals of the first two are at most 1 s apart; still 8 s apart is rejected.
#[test]
fn h4_a_lone_first_retake_needs_corrected_arrivals_within_a_second() {
    let mut tl = round(vec![end()], Vec::new());
    tl.retake = vec![RetakeInfo {
        team: "Red".into(),
        site: Some("A".into()),
        util_before: Some(true),
        first_alone: Some(true),
        anchors: 0,
        alive: Some(3),
    }];
    let dto = json!({"result": "elimination", "won": true, "kills": []});
    let v = View::new("Red", &tl, &dto);
    // the first defender waits 1.5 s and arrives at 53.5 s; the second's corrected arrival is `second`
    let retake = |second: i64| SimFacts {
        t0: 45_000,
        t1: 70_000,
        diverge: 50_000,
        enemies_at: 50_000,
        enemy_kill: None,
        kills: Vec::new(),
        edits: vec![
            EditFacts { ps: 1, actor: "Red Jett".into(), hold: 50_000, go: Some(51_500), until: 52_000 },
            EditFacts { ps: 2, actor: "Red Sova".into(), hold: 50_000, go: None, until: second },
        ],
    };
    for (second, ok) in [(61_500, false), (54_501, false), (54_500, true), (53_500, true)] {
        let (pass, code, _) = s17_retake(&v, &retake(second));
        assert_eq!(pass, ok, "corrected arrivals {} ms apart", second - 53_500);
        assert_eq!(code, if ok { "" } else { "no_time_change" });
    }
}
