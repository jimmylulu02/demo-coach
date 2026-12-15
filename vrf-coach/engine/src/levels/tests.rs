//! TD-2 synthetic fixtures (docs/TACTICS_LEVELS.md; handoff R1-R10, S2). Each test has the shape of a counter-example
//! and fails without the rule it pins (the reverts are recorded in PROGRESS.md). Every row a fixture builds must also
//! pass the whitelist. R1 (pistol picks) and the TypeScript half of R8 belong to the reader (phase 3).
use super::*;
use crate::schematics::stat;

const AGENTS: [(&str, &str); 10] = [
    ("Blue", "Clove"),
    ("Blue", "Sage"),
    ("Blue", "Phoenix"),
    ("Blue", "Cypher"),
    ("Blue", "Brimstone"),
    ("Red", "Jett"),
    ("Red", "Omen"),
    ("Red", "KAY/O"),
    ("Red", "Killjoy"),
    ("Red", "Sova"),
];
const ACCOUNT: &str = "abcdefab-cdef-4bcd-8fab-cdefabcdefab";
const BUY_END: i64 = 30_000;
const END: i64 = 130_000;

fn label(ps: i64) -> String {
    let (team, agent) = AGENTS[(ps - 1) as usize];
    format!("{team} {agent}")
}

fn team_of(ps: i64) -> String {
    AGENTS[(ps - 1) as usize].0.to_owned()
}

fn key(team: &str) -> Key {
    (0, team.to_owned())
}

fn callout(cell: &str, x: f64, y: f64, zone: &str) -> Callout {
    Callout {
        cell: cell.into(),
        lane: cell.split('/').next().unwrap().into(),
        x,
        y,
        zone: zone.into(),
    }
}

/// One round (0), Blue attacks; A site = A/Site + A/Back; outside: A/Link, A/Main; B and Mid far away.
fn base() -> Inputs {
    let mut inp = Inputs {
        players: (1..=10)
            .map(|ps| Player {
                ps,
                team: team_of(ps),
                agent: AGENTS[(ps - 1) as usize].1.into(),
                label: label(ps),
            })
            .collect(),
        callouts: vec![
            callout("A/Site", 0.0, 0.0, "defense"),
            callout("A/Back", 0.0, -1500.0, "defense"),
            callout("A/Link", 0.0, 2500.0, "neutral"),
            callout("A/Main", 2500.0, 0.0, "attack"),
            callout("B/Site", 10_000.0, 0.0, "defense"),
            callout("B/Main", 12_500.0, 0.0, "attack"),
            callout("Mid/Top", 5000.0, 5000.0, "neutral"),
        ],
        spans: (1..=10).map(|ps| (ps, 0, 140_000)).collect(),
        ..Inputs::default()
    };
    inp.rounds.insert(
        0,
        RoundIn {
            start: 0,
            next_start: Some(140_000),
            buy_end: BUY_END,
            end: END,
            attacker: "Blue".into(),
            winner: Some("Blue".into()),
            defuse: None,
            plant: None,
        },
    );
    inp
}

fn plant(inp: &mut Inputs, t: i64) {
    inp.rounds.get_mut(&0).unwrap().plant = Some(Plant {
        t,
        site: "A".into(),
        x: 0.0,
        y: 0.0,
    });
}

fn exec(inp: &mut Inputs, team: &str, t: i64) {
    inp.exec.insert(key(team), ("A".into(), t));
}

fn entrant(order: Option<i64>, ps: i64, t: i64, pre_in: bool) -> Entrant {
    Entrant {
        order,
        player: label(ps),
        pre_in,
        t: Some(t),
    }
}

fn util(ps: i64, t: i64, effect: i64, kind: &str, cell: &str) -> Util {
    Util {
        rn: 0,
        t,
        effect,
        ps,
        team: team_of(ps),
        kind: kind.into(),
        ult: false,
        cell: Some(cell.into()),
        lane: Some(cell.split('/').next().unwrap().into()),
    }
}

fn kill(id: i64, t: i64, killer: i64, victim: i64) -> Kill {
    Kill {
        id,
        rn: 0,
        t,
        killer: Some(killer),
        killer_team: Some(team_of(killer)),
        victim: Some(victim),
        victim_team: Some(team_of(victim)),
        weapon: Some("Vandal".into()),
        traded: false,
        opening: id == 1,
        post_round: false,
        victim_xyz: None,
        cell: None,
    }
}

fn sample(t: i64, x: f64, y: f64) -> Sample {
    Sample {
        t,
        x,
        y,
        z: 0.0,
        yaw: 0.0,
        sp: 0.0,
    }
}

fn moves(list: Vec<(i64, Vec<Sample>)>) -> Moves {
    Moves(list.into_iter().collect())
}

fn validator(inp: &Inputs) -> Validator {
    let cells: Vec<String> = inp.callouts.iter().map(|c| c.cell.clone()).collect();
    let lanes: Vec<String> = inp.callouts.iter().map(|c| c.lane.clone()).collect();
    let labels: Vec<String> = (1..=10).map(label).collect();
    Validator::new(SCHEMA, labels, cells, lanes, &[ACCOUNT.to_owned()]).unwrap()
}

/// Both teams' rows of round 0; every row must pass the whitelist.
fn rows(inp: &Inputs, mv: &Moves) -> HashMap<String, Value> {
    let life = inp.life(0);
    let v = validator(inp);
    round_rows(inp, 0, mv, &life)
        .into_iter()
        .map(|(team, row, _, _)| {
            v.row(&row, &canonical(&row)).unwrap_or_else(|e| panic!("{team}: {e}"));
            (team, row)
        })
        .collect()
}

// ---- R2 ----------------------------------------------------------------------------------------------------------
/// R2: smoke before / after the first entry by each smoke's effect start against the entry time.
#[test]
fn r2_smoke_before_after_by_effect_time() {
    let case = |smokes: Vec<Util>| {
        let mut inp = base();
        exec(&mut inp, "Blue", 60_000);
        inp.entrants
            .insert(key("Blue"), vec![entrant(Some(1), 1, 62_000, false)]);
        inp.util = smokes;
        let t = rows(&inp, &Moves::default())["Blue"]["timing"].clone();
        (t["smoke_before"].clone(), t["smoke_after"].clone(), t["cls"].clone())
    };
    // the entrant's own early smoke: the window has a smoke, the support list has none (03a473ff Red R2 shape)
    assert_eq!(
        case(vec![util(1, 59_000, 59_000, "smoke", "A/Site")]),
        (json!(true), json!(false), json!("self_only"))
    );
    // a teammate's early smoke
    assert_eq!(
        case(vec![util(2, 59_300, 59_300, "smoke", "A/Site")]),
        (json!(true), json!(false), json!("tight"))
    );
    // a truly late smoke
    assert_eq!(
        case(vec![util(2, 64_000, 64_000, "smoke", "A/Site")]),
        (json!(false), json!(true), json!("dry"))
    );
    // cast before the entry, effect after it: after
    assert_eq!(
        case(vec![util(2, 61_000, 63_000, "smoke", "A/Site")]),
        (json!(false), json!(true), json!("tight"))
    );
    // smokes both before and after
    assert_eq!(
        case(vec![
            util(2, 59_300, 59_300, "smoke", "A/Site"),
            util(3, 64_000, 64_000, "smoke", "A/Back")
        ]),
        (json!(true), json!(true), json!("tight"))
    );
}

// ---- R3 ----------------------------------------------------------------------------------------------------------
/// R3: only entries before the plant; pre_in players counted apart; execute or every entry after the plant -> null.
#[test]
fn r3_post_plant_reentries_are_not_entrants() {
    let case = |plant_t: i64| {
        let mut inp = base();
        exec(&mut inp, "Blue", 60_000);
        plant(&mut inp, plant_t);
        inp.entrants.insert(
            key("Blue"),
            vec![
                Entrant {
                    order: None,
                    player: label(4),
                    pre_in: true,
                    t: Some(55_000),
                },
                entrant(Some(1), 1, 62_000, false),
                entrant(Some(2), 2, 75_000, false),
            ],
        );
        let r = rows(&inp, &Moves::default())["Blue"].clone();
        (r["entry"].clone(), r["entry_none"].clone())
    };
    let (entry, none) = case(70_000);
    assert_eq!(none, Value::Null);
    let who: Vec<&str> = entry["order"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x["who"].as_str().unwrap())
        .collect();
    assert_eq!(who, ["Blue Clove"], "the re-entry after the plant is not an entrant");
    assert_eq!(
        (entry["pre_in"].clone(), entry["second_s"].clone()),
        (json!(1), Value::Null)
    );
    // the plant before the group execute (1c6279a5 Red R3 shape)
    assert_eq!(case(50_000), (Value::Null, json!("after_plant")));
    // the execute before the plant, every entry after it
    assert_eq!(case(61_000), (Value::Null, json!("after_plant")));
}

// ---- R4 ----------------------------------------------------------------------------------------------------------
/// R4: coverage counts smoke / flash / molly / stun only; recon stays in the execute kinds.
#[test]
fn r4_coverage_without_recon_or_walls() {
    let mut inp = base();
    exec(&mut inp, "Blue", 60_000);
    inp.util = vec![
        util(1, 58_000, 58_000, "recon", "A/Site"),
        util(2, 58_500, 58_500, "wall", "A/Site"),
        util(3, 59_000, 59_000, "smoke", "A/Back"),
    ];
    let r = rows(&inp, &Moves::default())["Blue"].clone();
    assert_eq!(
        r["coverage"],
        json!({"site": "A", "cells": ["A/Back", "A/Site"], "smoke": ["A/Back"], "other": [], "none": ["A/Site"]}),
        "1a35fead Blue R14 shape: a cell with only recon is not covered"
    );
    assert_eq!(r["timing"]["kinds"], json!(["recon", "smoke", "wall"]));
}

// ---- R5 ----------------------------------------------------------------------------------------------------------
fn stack_case(kills: Vec<Kill>, sp: impl Fn(i64, i64) -> f64) -> Value {
    let mut inp = base();
    exec(&mut inp, "Blue", 90_000);
    inp.kills = kills;
    let track = |ps: i64, x: f64, yaw: f64| {
        (
            ps,
            (440..=600)
                .map(|i| Sample {
                    t: i * 100,
                    x,
                    y: 0.0,
                    z: 0.0,
                    yaw,
                    sp: sp(ps, i * 100),
                })
                .collect(),
        )
    };
    let mv = moves(vec![track(6, 0.0, 10.0), track(7, 100.0, 30.0)]);
    rows(&inp, &mv)["Red"]["stack"].clone()
}

/// R5: D3 holds only when every condition holds on the same 10 Hz ticks, both players alive by Life.
#[test]
fn r5_stack_on_the_same_samples() {
    let hit = json!({"evaluable": true, "hits": [{"t": 45_000, "a": "Red Jett", "b": "Red Omen", "cell": "A/Site"}]});
    assert_eq!(stack_case(vec![], |_, _| 0.0), hit);
    // alternating movers, one tick with both slow (56562afd Blue R4 shape): no hit
    let alternate = |ps: i64, t: i64| {
        if t == 45_500 || (t / 100 + ps) % 2 == 0 {
            0.0
        } else {
            200.0
        }
    };
    assert_eq!(stack_case(vec![], alternate), json!({"evaluable": true, "hits": []}));
    // Omen dies inside the first window; the corpse keeps its samples: no hit in any window
    assert_eq!(
        stack_case(vec![kill(1, 46_000, 1, 7)], |_, _| 0.0),
        json!({"evaluable": true, "hits": []})
    );
}

// ---- R6 ----------------------------------------------------------------------------------------------------------
fn entry_case(sage: Vec<Sample>) -> Value {
    let mut inp = base();
    exec(&mut inp, "Blue", 60_000);
    inp.entrants.insert(
        key("Blue"),
        vec![entrant(Some(1), 1, 62_000, false), entrant(Some(2), 2, 63_000, false)],
    );
    let mv = moves(vec![
        (1, vec![sample(61_800, 0.0, 1900.0), sample(62_000, 0.0, 0.0)]),
        (2, sage),
    ]);
    rows(&inp, &mv)["Blue"]["entry"].clone()
}

/// R6: the entrance is the outside cell of the last sample before the first in-site sample (<= 500 ms).
#[test]
fn r6_entrances_from_the_path_before_arrival() {
    let via = |e: &Value| {
        (
            e["order"][0]["via"].clone(),
            e["order"][1]["via"].clone(),
            e["ways"].clone(),
        )
    };
    // two lanes in
    let e = entry_case(vec![sample(62_800, 2400.0, 0.0), sample(63_000, 0.0, -1400.0)]);
    assert_eq!(via(&e), (json!("A/Link"), json!("A/Main"), json!(2)));
    // the same way in, different cells inside the site: one entrance
    let e = entry_case(vec![sample(62_800, 0.0, 2000.0), sample(63_000, 0.0, -1400.0)]);
    assert_eq!(via(&e), (json!("A/Link"), json!("A/Link"), json!(1)));
    // a gap over 500 ms, or no movement: unknown entrance, count null
    let e = entry_case(vec![sample(62_400, 0.0, 2000.0), sample(63_000, 0.0, -1400.0)]);
    assert_eq!(via(&e), (json!("A/Link"), Value::Null, Value::Null));
    let e = entry_case(vec![]);
    assert_eq!(via(&e), (json!("A/Link"), Value::Null, Value::Null));

    // the retake: both come through A/Link into different site cells (1c6279a5 Blue R3 shape): one entrance
    let mut inp = base();
    plant(&mut inp, 70_000);
    inp.arrivals
        .insert(key("Red"), vec![(90_000, label(6)), (91_000, label(7))]);
    let mv = moves(vec![
        (
            6,
            vec![
                sample(86_000, 5000.0, 5000.0),
                sample(89_300, 0.0, 1900.0),
                sample(89_400, 0.0, 0.0),
                sample(90_000, 0.0, 0.0),
            ],
        ),
        (
            7,
            vec![
                sample(90_300, 0.0, 2000.0),
                sample(90_400, 0.0, -1400.0),
                sample(91_000, 0.0, -1400.0),
            ],
        ),
    ]);
    let r = rows(&inp, &mv)["Red"]["retake"].clone();
    assert_eq!(
        r,
        json!({"n": 2, "first_s": 20.0, "who": ["Red Jett", "Red Omen"], "via": ["A/Link", "A/Link"],
            "seen4": ["Mid/Top", null], "ways": 1})
    );
}

// ---- R7 ----------------------------------------------------------------------------------------------------------
/// R7: alive at plant + 10 s by Life (self-revive, Sage revive, Phoenix return, suicide), measured apart.
#[test]
fn r7_post_plant_alive_by_life() {
    let mut inp = base();
    plant(&mut inp, 60_000);
    // Clove: killed, self-revives 547 ms before the sample (03a473ff Blue R20 shape)
    // Sage: alive, no position at the sample; her ultimate revives Brimstone
    // Phoenix: killed, returns under his own ultimate; Cypher: suicide (no kill row, the span ends)
    inp.kills = vec![kill(1, 64_000, 6, 5), kill(2, 65_000, 6, 1), kill(3, 66_000, 6, 3)];
    inp.ults = vec![(58_000, 3, Some(0)), (65_500, 2, Some(0))];
    inp.spans = vec![
        (1, 0, 65_000),
        (1, 69_453, 140_000),
        (2, 0, 140_000),
        (3, 0, 66_000),
        (3, 69_000, 140_000),
    ];
    inp.spans.extend([(4, 0, 66_000), (5, 0, 64_000), (5, 67_000, 140_000)]);
    inp.spans.extend((6..=10).map(|ps| (ps, 0, 140_000)));
    let mv = moves(vec![
        (1, vec![sample(70_000, 100.0, 0.0)]),
        (3, vec![sample(70_000, 500.0, 0.0)]),
        (4, vec![sample(70_000, 200.0, 0.0)]),
        (5, vec![sample(70_000, 3000.0, 0.0)]),
    ]);
    assert_eq!(
        rows(&inp, &mv)["Blue"]["post_plant"],
        json!({"site": "A", "alive": 4, "measured": 3, "near": 2, "spread_m": 29.0})
    );
}

// ---- R8 ----------------------------------------------------------------------------------------------------------
/// R8: stored times are ms; the one clock (`stat::clock` / `stat::tenths`, the timeline's `dto_time`) formats them.
#[test]
fn r8_one_clock() {
    for ms in [-2450, -50, 0, 49, 50, 149, 150, 2449, 2450, 2550, 2950, 9999, 100_049] {
        assert_eq!(format!("{:.1}", tenths(ms)), stat::tenths(ms), "{ms}");
    }
    let mut inp = base();
    exec(&mut inp, "Blue", BUY_END + 600);
    inp.entrants
        .insert(key("Blue"), vec![entrant(Some(1), 1, BUY_END + 3050, false)]);
    inp.util = vec![util(2, BUY_END + 600, BUY_END + 600, "flash", "A/Site")];
    let t = rows(&inp, &Moves::default())["Blue"]["timing"].clone();
    // the execute 0.600 s after the barrier reads 1:40 (03a473ff Red R8 shape), from the stored ms
    assert_eq!(t["exec_t"], json!(BUY_END + 600));
    assert_eq!(stat::clock(t["exec_t"].as_i64().unwrap(), BUY_END), "1:40");
    // 2.450 s: half away from zero (2.5), as `stat::tenths`
    assert_eq!(t["last_s"], json!(2.5));
}

// ---- R9 ----------------------------------------------------------------------------------------------------------
/// R9: a time point seeks only inside [buy_end, end + 1.5 s], both ends included.
#[test]
fn r9_seek_inside_the_replay_window() {
    assert!(!seekable(BUY_END - 1, BUY_END, END));
    assert!(seekable(BUY_END, BUY_END, END));
    assert!(seekable(END + 1500, BUY_END, END));
    assert!(!seekable(END + 1501, BUY_END, END));
    let mut inp = base();
    inp.util = vec![
        util(1, 25_000, 25_000, "smoke", "A/Site"),
        util(2, END + 2000, END + 2000, "stun", "A/Site"),
    ];
    inp.kills = vec![
        kill(1, END + 1500, 1, 6),
        kill(2, END + 1501, 2, 7),
        kill(3, END + 3001, 3, 8),
    ];
    let tl = rows(&inp, &Moves::default())["Blue"]["timeline"].clone();
    let got: Vec<(i64, &str, bool)> = tl
        .as_array()
        .unwrap()
        .iter()
        .map(|x| {
            (
                x["t"].as_i64().unwrap(),
                x["k"].as_str().unwrap(),
                x["seek"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        got,
        [
            (25_000, "util", false),
            (END + 1500, "kill", true),
            (END + 1501, "kill", false),
            (END + 2000, "util", false)
        ],
        "utility before the barrier and rows after end + 1.5 s keep their time, seek false (03a473ff Blue R8 shape)"
    );
}

// ---- R10 ---------------------------------------------------------------------------------------------------------
fn valid_rows() -> (Validator, Value, Value) {
    let mut inp = base();
    exec(&mut inp, "Blue", 60_000);
    inp.entrants
        .insert(key("Blue"), vec![entrant(Some(1), 1, 62_000, false)]);
    inp.kills = vec![kill(1, 61_000, 1, 6)];
    let r = rows(&inp, &Moves::default());
    (validator(&inp), r["Blue"].clone(), r["Red"].clone())
}

fn rejected(v: &Validator, row: &Value) -> String {
    let raw = serde_json::to_string(row).unwrap();
    v.row(row, &raw).expect_err("must be rejected").0
}

/// R10: the whitelist rejects every pass-through: a coordinate key, a new input field, an escaped account piece,
/// a nested position list, a coordinate alias.
#[test]
fn r10_whitelist_rejects_pass_through() {
    let (v, attack, defense) = valid_rows();
    let with = |row: &Value, f: &dyn Fn(&mut Value)| {
        let mut x = row.clone();
        f(&mut x);
        x
    };
    assert!(rejected(&v, &with(&attack, &|x| x["timing"]["x"] = json!(1200.5))).contains("coordinate alias key"));
    assert!(rejected(&v, &with(&attack, &|x| x["buy"]["price"] = json!(3900))).ends_with("$.buy: keys"));
    assert!(rejected(
        &v,
        &with(&defense, &|x| x["first"]["victim_pos"] = json!([[1.0, 2.0, 3.0]]))
    )
    .contains("numeric array"));
    assert!(rejected(
        &v,
        &with(
            &attack,
            &|x| x["lurk"] = json!([{"who": "Blue Clove", "t": 1, "cell": [[1, 2]],
        "died_pre_exec": false, "kills": 0}])
        )
    )
    .contains("numeric array"));
    for alias in ["pos_from", "plant_u", "spike_y", "uv"] {
        assert!(
            rejected(&v, &with(&attack, &|x| x["post_plant"] = json!({(alias): "A"}))).contains("coordinate alias key"),
            "{alias}"
        );
    }
    // an account piece in an allowed string, plain and JSON-escaped (fix 2: every 8+ hex run is screened first; the
    // byte scan with the match's own identities stays behind it)
    let piece = with(&defense, &|x| x["timeline"][0]["w"] = json!("Abcdefab"));
    assert!(rejected(&v, &piece).ends_with("account-like string"));
    let raw = serde_json::to_string(&piece)
        .unwrap()
        .replace("Abcdefab", "\\u0041bcdefab");
    assert!(v.row(&piece, &raw).unwrap_err().0.ends_with("account-like string"));
    assert_eq!(v.scan(r#"{"w":"abcdefab"}"#).unwrap_err().0, "$: account marker");
    assert!(v.scan(r#"{"w":"abcdefa"}"#).is_ok());
    // unknown labels / cells and wrong types
    assert!(rejected(&v, &with(&attack, &|x| x["first"]["killer"] = json!("Blue Reyna"))).contains("not a label"));
    assert!(rejected(&v, &with(&attack, &|x| x["first"]["cell"] = json!("A/Heaven"))).contains("not a cell"));
    assert!(rejected(&v, &with(&attack, &|x| x["first"]["t"] = json!(61_000.5))).contains("not a ms"));
}

/// R10a: one rejected row stores nothing (the previous rows stay); a clean set replaces them in one transaction.
#[test]
fn r10a_reject_stores_nothing() {
    let con = Connection::open_in_memory().unwrap();
    con.execute_batch(
        include_str!("../../../pipeline/sql/85_team_levels.sql")
            .split("CREATE OR REPLACE TABLE levels_utility")
            .next()
            .unwrap(),
    )
    .unwrap();
    con.execute_batch("INSERT INTO team_levels VALUES (1, 'Blue', 9, '{}', 'team-levels/1')")
        .unwrap();
    let (v, attack, defense) = valid_rows();
    let mut bad = attack.clone();
    bad["timing"]["pos_x"] = json!(1);
    let count = || {
        con.query_row("SELECT count(*), max(round) FROM team_levels", [], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .unwrap()
    };
    let err = store(
        &con,
        &v,
        vec![("Blue".into(), 1, attack.clone()), ("Red".into(), 1, bad)],
    )
    .unwrap_err();
    assert_eq!(err.kind, ErrorKind::PipelineFailed);
    assert_eq!(count(), (1, 9));
    store(&con, &v, vec![("Blue".into(), 1, attack), ("Red".into(), 1, defense)]).unwrap();
    assert_eq!(count(), (2, 1));
}

// ---- S2 ----------------------------------------------------------------------------------------------------------
/// S2: ultimates count while t < end; post_plant = t >= plant; the match row reconciles with the raw count.
#[test]
fn s2_ultimate_window() {
    let mut inp = base();
    plant(&mut inp, 60_000);
    inp.ults = vec![
        (55_000, 1, Some(0)),
        (60_000, 2, Some(0)),
        (END, 3, Some(0)),
        (END + 4000, 4, Some(0)),
        (150_000, 5, None),
    ];
    let all = all_rows(&inp, |_| Ok(Moves::default()), &CancelToken::default()).unwrap();
    let get = |team: &str, round: i64| all.iter().find(|x| x.0 == team && x.1 == round).unwrap().2.clone();
    assert_eq!(
        get("Blue", 1)["ult"],
        json!({"n": 2, "post_plant": 1, "who": ["Blue Clove", "Blue Sage"]})
    );
    assert_eq!(get("Blue", 0)["ult"], json!({"n": 2, "after_end": 3}));
    assert_eq!(get("Red", 0)["ult"], json!({"n": 0, "after_end": 0}));
}

/// A cancel stops the build before any row exists.
#[test]
fn cancel_stops_the_build() {
    let cancel = CancelToken::default();
    cancel.cancel();
    let err = all_rows(&base(), |_| Ok(Moves::default()), &cancel).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
}

/// R10b (phase 3): the reader's whole response has its own closed definition (`response`): the read states, the rows
/// by their side, `invalid` as objects (a list of numbers is a numeric array), a nullable match row, closed picks.
#[test]
fn r10_reader_response_schema() {
    let (v, attack, defense) = valid_rows();
    let ok = json!({
        "version": 1, "read": "ok", "team": "Blue", "match": null, "rounds": [attack, defense],
        "invalid": [{"r": 0}], "picks": {"cap": 4, "one_side": false, "rounds": [{"r": 1, "why": ["pistol", "bad"]}]},
        "map": "Ascent",
    });
    let check = |x: &Value| v.response(x, &serde_json::to_string(x).unwrap()).map_err(|e| e.0);
    check(&ok).unwrap();
    for state in [
        json!({"version": 1, "read": "missing", "team": "Red", "reason": "no_rows"}),
        json!({"version": 1, "read": "old_version", "team": "Red"}),
        json!({"version": 1, "read": "unsupported_map", "team": "Blue"}),
    ] {
        check(&state).unwrap();
    }
    let with = |f: &dyn Fn(&mut Value)| {
        let mut x = ok.clone();
        f(&mut x);
        check(&x).unwrap_err()
    };
    assert!(with(&|x| x["invalid"] = json!([3])).contains("numeric array"));
    assert!(with(&|x| x["v"] = json!(1)).contains("coordinate alias key"));
    assert!(with(&|x| x["picks"]["rounds"][0]["why"] = json!(["lucky"])).contains("not a enum"));
    assert!(with(&|x| x["picks"]["rounds"][0]["xy"] = json!("A")).contains("coordinate alias key"));
    assert!(with(&|x| x["picks"]["note"] = json!("A")).ends_with("$.picks: keys"));
    assert!(with(&|x| x["rounds"][0]["side"] = json!("match")).contains("tag"));
    assert!(with(&|x| x["rounds"][1]["coverage"] = json!(null)).ends_with("keys"));
    assert!(with(&|x| x["match"] = json!({"side": "match"})).contains("keys"));
    assert!(with(&|x| x["team"] = json!("Green")).contains("not a enum"));
    assert!(with(&|x| x["rounds"][0]["timeline"] = json!([{"t": 1, "k": "kill", "seek": true, "a": null, "b": null,
        "w": "Abcdefab", "cell": null}]))
    .ends_with("account-like string"));
    // fix 2 (B2): the response names the import's map, one of vocab.json's
    assert!(with(&|x| x["map"] = json!("Nowhere")).ends_with("not a map"));
    assert!(with(&|x| x.as_object_mut().unwrap().remove("map").map(drop).unwrap_or(())).ends_with("keys"));
    // a nullable reference only where the schema says so: `first` (its definition) and `match` (the ref node)
    assert!(with(&|x| x["rounds"][0]["ult"] = json!(null)).ends_with("ult: null"));
}

/// Ruling 2026-12-05 (`f951cd7b` Blue R12): the frozen `team_retake_arrivals` / `team_entrants` use `pf_alive`, so a
/// 1 Hz sample 27 ms after a death can still count as "got there". Arrivals and entries are filtered by Life at their
/// sample and the arrivals renumbered. Without the filter Red's retake lists the dead Jett first and Blue's first
/// entrant is the dead Sage.
#[test]
fn arrivals_and_entries_need_life() {
    let mut inp = base();
    exec(&mut inp, "Blue", 55_000);
    plant(&mut inp, 90_000);
    // Sage killed 27 ms before her entry sample, Jett 27 ms before his arrival sample; both spans still run (pf_alive)
    inp.kills = vec![kill(1, 56_973, 6, 2), kill(2, 94_973, 1, 6)];
    inp.entrants.insert(
        key("Blue"),
        vec![entrant(Some(1), 2, 57_000, false), entrant(Some(2), 1, 57_500, false)],
    );
    inp.arrivals.insert(key("Red"), vec![(95_000, label(6)), (96_000, label(7))]);
    let r = rows(&inp, &Moves::default());
    let red = &r["Red"];
    assert_eq!(red["retake"]["who"], json!(["Red Omen"]));
    assert_eq!(red["retake"]["n"], json!(1));
    assert_eq!(red["retake"]["first_s"], json!(6.0));
    let arr: Vec<&Value> = red["timeline"].as_array().unwrap().iter().filter(|t| t["k"] == "arrival").collect();
    assert_eq!((arr.len(), &arr[0]["a"], &arr[0]["n"]), (1, &json!("Red Omen"), &json!(1)));
    let blue = &r["Blue"];
    assert_eq!(blue["timing"]["entrant"], json!("Blue Clove"));
    let order: Vec<&Value> = blue["entry"]["order"].as_array().unwrap().iter().map(|x| &x["who"]).collect();
    assert_eq!(order, [&json!("Blue Clove")]);
    let ent: Vec<&Value> = blue["timeline"].as_array().unwrap().iter().filter(|t| t["k"] == "entry").map(|t| &t["a"]).collect();
    assert_eq!(ent, [&json!("Blue Clove")]);
}

// ---- fix 2 (Sol xhigh review, TD-2-review.md) ---------------------------------------------------------------------
fn stay(ps: i64, from: i64, to: i64, x: f64, y: f64) -> (i64, Vec<Sample>) {
    (ps, (from..=to).step_by(1000).map(|t| sample(t, x, y)).collect())
}

fn merge(list: Vec<(i64, Vec<Sample>)>) -> Moves {
    let mut m: HashMap<i64, Vec<Sample>> = HashMap::new();
    for (ps, v) in list {
        m.entry(ps).or_default().extend(v);
    }
    for v in m.values_mut() {
        v.sort_by_key(|s| s.t);
    }
    Moves(m)
}

/// B1: the formations count only players Life calls alive at the sample. Clove is killed 1 ms before the 30 s sample
/// and Sova 50 ms before the 15 s one; both alive spans still run (the frozen `tactic_formations` counted them,
/// `1a35fead` Red R7 shape). A, Mid, B on this map (no C): Blue 15 s `4-1-0`, 30 s `3-1-0`; Red 15 s `0-0-4`.
#[test]
fn b1_formations_by_life() {
    let mut inp = base();
    inp.kills = vec![kill(1, 44_950, 1, 10), kill(2, 59_999, 6, 1)];
    let mut mv = Vec::new();
    for ps in 1..=4 {
        mv.push(stay(ps, 44_000, 61_000, 2500.0, 0.0));
    }
    mv.push(stay(5, 44_000, 61_000, 5000.0, 5000.0));
    for ps in 6..=10 {
        mv.push(stay(ps, 44_000, 61_000, 10_000.0, 0.0));
    }
    let mv = merge(mv);
    let r = rows(&inp, &mv);
    assert_eq!(r["Blue"]["spread30"], json!({"label": "3-1-0", "lanes": "A-Mid-B"}));
    let setup = |team: &str| -> Value {
        r[team]["timeline"].as_array().unwrap().iter().find(|t| t["k"] == "setup15").cloned().unwrap()
    };
    assert_eq!((setup("Blue")["label"].clone(), setup("Blue")["t"].clone()), (json!("4-1-0"), json!(45_000)));
    assert_eq!(setup("Red")["label"], json!("0-0-4"));
    let all = all_rows(&inp, |_| Ok(mv.clone()), &CancelToken::default()).unwrap();
    let m = &all.iter().find(|x| x.0 == "Red" && x.1 == 0).unwrap().2;
    assert_eq!(
        m["formations"],
        json!({"n_def": 1, "top": "0-0-4", "top_n": 1, "run": 1, "run_label": "0-0-4"})
    );
}

/// B1: the 15 s setup (`at15` / `empty15`) by Life. Sova, alone at A, is killed 10 ms before t15 (span still running):
/// A has nobody and is empty unless our utility holds it. KAY/O's last sample is 1.5 s old (not counted); Killjoy's
/// 15 s sample is missing, the 14 s one counts.
#[test]
fn b1_setup15_by_life() {
    let mut inp = base();
    inp.kills = vec![kill(1, 44_990, 1, 10)];
    let mv = merge(vec![
        stay(6, 44_000, 45_000, 10_000.0, 0.0),
        stay(7, 44_000, 45_000, 10_000.0, 0.0),
        (8, vec![sample(43_500, 10_000.0, 0.0)]),
        (9, vec![sample(44_000, 10_000.0, 0.0)]),
        stay(10, 44_000, 45_000, 0.0, 0.0),
    ]);
    let red = rows(&inp, &mv)["Red"].clone();
    assert_eq!((&red["at15"], &red["empty15"]), (&json!({"A": 0, "B": 3}), &json!(["A"])));
    inp.active = vec![Active {
        rn: 0,
        team: "Red".into(),
        lane: Some("A".into()),
        t: 40_000,
        on: 41_000,
        off: 50_000,
    }];
    let red = rows(&inp, &mv)["Red"].clone();
    assert_eq!((&red["at15"], &red["empty15"]), (&json!({"A": 0, "B": 3}), &json!([])));
}

/// B1: lurks and early departures by Life. Clove (killed at 65 s, span still running) stood 15 m from Brimstone at
/// the execute sample: only Brimstone is alone (a lurk). Jett (killed at 34.999 s, span still running) and Omen walk
/// the same A -> B path before the execute: only Omen left early.
#[test]
fn b1_lurk_and_departures_by_life() {
    let mut inp = base();
    exec(&mut inp, "Blue", 70_000);
    inp.kills = vec![kill(1, 34_999, 1, 6), kill(2, 65_000, 7, 1), kill(3, 80_000, 5, 8)];
    let mut mv = vec![stay(1, 70_000, 70_000, 11_000.0, 0.0), stay(5, 70_000, 70_000, 12_500.0, 0.0)];
    for ps in 2..=4 {
        mv.push(stay(ps, 70_000, 70_000, 2500.0, 0.0));
    }
    for ps in [6, 7] {
        mv.push(stay(ps, 30_000, 39_000, 0.0, 0.0));
        mv.push(stay(ps, 42_000, 50_000, 10_000.0, 0.0));
    }
    let r = rows(&inp, &merge(mv));
    assert_eq!(
        r["Blue"]["lurk"],
        json!([{"who": "Blue Brimstone", "t": 70_000, "cell": "B/Main", "died_pre_exec": false, "kills": 1}])
    );
    let left: Vec<&Value> = r["Red"]["timeline"].as_array().unwrap().iter().filter(|t| t["k"] == "left").collect();
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(
        (&left[0]["a"], &left[0]["t"], &left[0]["from"], &left[0]["to"]),
        (&json!("Red Omen"), &json!(39_000), &json!("A"), &json!("B"))
    );
}

/// B3: an anchor whose position cannot be measured (no visible sample within 1 s, e.g. inside Iso's ultimate) is not
/// "left": the hold ends as `unknown` at that tick (`f951cd7b` Blue R11 shape). A measured position outside is `left`.
#[test]
fn b3_unmeasured_is_not_left() {
    let mut inp = base();
    exec(&mut inp, "Blue", 60_000);
    inp.kills = vec![kill(1, 70_000, 1, 6)];
    let mv = merge(vec![
        (6, vec![sample(60_000, 0.0, 0.0), sample(61_000, 0.0, 0.0), sample(67_000, 0.0, 0.0)]),
        (7, vec![sample(60_000, 0.0, 0.0), sample(61_000, 0.0, 0.0), sample(62_000, 0.0, 2500.0)]),
    ]);
    let red = rows(&inp, &mv)["Red"].clone();
    assert_eq!(
        red["anchor"]["anchors"],
        json!([
            {"who": "Red Jett", "held_s": 3.0, "how": "unknown", "kills": 0},
            {"who": "Red Omen", "held_s": 2.0, "how": "left", "kills": 0}
        ])
    );
}

/// B4: a legal round can hold more than 5 deep deaths (revives): six defender deaths in an attack cell before the
/// execute (Jett and Omen die twice after a revive) are all kept, the row passes the whitelist and the match row agrees.
#[test]
fn b4_more_than_five_deep_deaths() {
    let mut inp = base();
    exec(&mut inp, "Blue", 80_000);
    inp.kills = [6, 7, 8, 9, 6, 7]
        .iter()
        .enumerate()
        .map(|(i, &v)| Kill {
            cell: Some("A/Main".into()),
            victim_xyz: Some([2500.0, 0.0, 0.0]),
            ..kill(i as i64 + 1, 40_000 + 1500 * i as i64, 1, v)
        })
        .collect();
    inp.spans = vec![(6, 0, 40_000), (6, 43_000, 140_000), (7, 0, 41_500), (7, 44_000, 140_000)];
    inp.spans.extend([1, 2, 3, 4, 5, 8, 9, 10].map(|ps| (ps, 0, 140_000)));
    let r = rows(&inp, &Moves::default());
    assert_eq!(r["Red"]["deep"].as_array().unwrap().len(), 6);
    let all = all_rows(&inp, |_| Ok(Moves::default()), &CancelToken::default()).unwrap();
    let v = validator(&inp);
    for (_, _, row) in &all {
        v.row(row, &canonical(row)).unwrap();
    }
    assert_eq!(all.iter().find(|x| x.0 == "Red" && x.1 == 0).unwrap().2["deep"], json!({"n": 6, "traded": 0}));
}

/// B2: the native whitelist's closed lists: a well-formed cell the map does not have, a letters-only account-like
/// piece and an unknown weapon in `w`, an unknown lane in a formation; the response's `map` must be the import's.
#[test]
fn b2_native_closed_lists() {
    let (v, attack, defense) = valid_rows();
    let letters: String = ["f", "e", "d", "c", "b", "a", "f", "e"].concat();
    let kill_row = |f: &dyn Fn(&mut Value)| {
        let mut x = defense.clone();
        let i = x["timeline"].as_array().unwrap().iter().position(|t| t["k"] == "kill").unwrap();
        f(&mut x["timeline"][i]);
        rejected(&v, &x)
    };
    assert!(kill_row(&|t| t["cell"] = json!("A/Imaginary Lane")).ends_with("not a cell"));
    assert!(kill_row(&|t| t["w"] = json!(letters)).ends_with("account-like string"));
    assert!(kill_row(&|t| t["w"] = json!("Laser Cannon")).ends_with("not a weapon"));
    let mut x = attack.clone();
    x["spread30"] = json!({"label": "1-1", "lanes": "A-Imaginary"});
    assert!(rejected(&v, &x).ends_with("not a lanes"));
    let v = validator(&base()).with_map(Some("Ascent".into()));
    let resp = |map: &str| json!({"version": 1, "read": "ok", "team": "Blue", "map": map, "match": null, "rounds": [],
        "invalid": [], "picks": null});
    let check = |x: &Value| v.response(x, &serde_json::to_string(x).unwrap());
    check(&resp("Ascent")).unwrap();
    assert!(check(&resp("Bonsai")).unwrap_err().0.ends_with("not a map"));
}

/// B2: `vocab.json` equals what `pipeline/ref` says (TD2_WRITE_VOCAB=1 rewrites it), and no closed name, schema
/// enum value or schema key holds an 8+ hex run (the account screen never rejects a real value).
#[test]
fn vocab_matches_the_reference_csvs() {
    let refdir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../pipeline/ref");
    let con = Connection::open_in_memory().unwrap();
    let names = |sql: String| -> Vec<String> {
        let mut st = con.prepare(&sql).unwrap();
        st.query_map([], |r| r.get::<_, String>(0)).unwrap().map(|x| x.unwrap()).collect()
    };
    let csv = |f: &str| format!("read_csv('{}', header = true, all_varchar = true)", refdir.join(f).display());
    let maps = names(format!("SELECT DISTINCT map_codename FROM {} ORDER BY 1", csv("map_callouts.csv")));
    let mut want = serde_json::Map::new();
    for m in &maps {
        let q = |col: &str| {
            names(format!(
                "SELECT DISTINCT {col} FROM {} WHERE map_codename = '{m}' ORDER BY 1",
                csv("map_callouts.csv")
            ))
        };
        want.insert(m.clone(), json!({"cells": q("super_region || '/' || region_en"), "lanes": q("super_region")}));
    }
    let got: Value = serde_json::from_str(VOCAB).unwrap();
    let mut fresh = got.clone();
    fresh["agents"] = json!(names(format!("SELECT DISTINCT name_en FROM {} ORDER BY 1", csv("agents.csv"))));
    fresh["weapons"] = json!(names(format!("SELECT DISTINCT name_en FROM {} ORDER BY 1", csv("weapons.csv"))));
    fresh["maps"] = Value::Object(want);
    if std::env::var_os("TD2_WRITE_VOCAB").is_some() {
        let text = serde_json::to_string_pretty(&fresh).unwrap();
        std::fs::write(std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/levels/vocab.json"), text + "\n")
            .unwrap();
    }
    assert_eq!(got, fresh, "vocab.json differs from pipeline/ref (TD2_WRITE_VOCAB=1 rewrites it)");
    let mut all: Vec<String> = Vec::new();
    for k in ["agents", "weapons"] {
        all.extend(got[k].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_owned()));
    }
    all.extend(got["maps"].as_object().unwrap().keys().cloned());
    for m in got["maps"].as_object().unwrap().values() {
        for k in ["cells", "lanes"] {
            all.extend(m[k].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_owned()));
        }
    }
    fn walk(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::String(s) => out.extend(s.trim_start_matches("enum?:").trim_start_matches("enum:").split('|').map(str::to_owned)),
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            Value::Object(m) => m.iter().for_each(|(k, x)| {
                if k != "_doc" {
                    out.push(k.clone());
                    walk(x, out);
                }
            }),
            _ => {}
        }
    }
    walk(&serde_json::from_str(SCHEMA).unwrap(), &mut all);
    let hits: Vec<&String> = all.iter().filter(|s| account_like(s)).collect();
    assert!(hits.is_empty(), "{hits:?}");
    assert!(all.len() > 300);
}

/// Fix 2 (B1) faithfulness, on the 13 local exports (ignored): with Life built from the alive spans alone (no kill
/// deaths, i.e. the frozen tables' `pf_alive`), the recomputed formations, 15 s setup, lurks and early departures equal
/// the frozen `tactic_formations`, `team_round_facts`, `tactic_lurks` and `team_left_early` exactly; with Life they
/// differ only where Life and the spans disagree. Prints both counts.
#[test]
#[ignore = "local exports required: cargo test --lib levels::tests::frozen -- --ignored"]
fn frozen_setup_tables_without_life() {
    let dir = std::path::PathBuf::from(std::env::var_os("VRF_COACH_EXPORTS").expect("source scripts/env.sh"));
    let gold = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/team_levels");
    let mut mids: Vec<String> = std::fs::read_dir(&gold)
        .unwrap()
        .filter_map(|e| e.ok()?.path().file_stem()?.to_str().map(str::to_owned))
        .filter(|m| m != "picks")
        .collect();
    mids.sort();
    let (mut spans_diff, mut life_diff, mut checked) = (Vec::new(), Vec::new(), 0);
    for mid in &mids {
        let a = crate::analyze(
            &dir.join(mid),
            &crate::CliExporter { vrfkit: "unused-tool".into() },
            &crate::Options::default(),
            &|_| {},
            &CancelToken::default(),
        )
        .unwrap();
        let con = a.connection();
        let q = |sql: &str| -> Vec<Vec<Option<String>>> {
            let mut st = con.prepare(sql).unwrap();
            let n = sql.split(" FROM ").next().unwrap().matches(", ").count() + 1;
            let rows = st
                .query_map([], |r| (0..n).map(|i| r.get::<_, Option<String>>(i)).collect::<duckdb::Result<Vec<_>>>())
                .unwrap();
            rows.map(|x| x.unwrap()).collect()
        };
        let mut frozen: BTreeSet<String> = BTreeSet::new();
        for r in q("SELECT round_number::VARCHAR, team, t_s::VARCHAR, label, label_lanes FROM tactic_formations
                    WHERE t_s IN (15, 30) AND label IS NOT NULL") {
            frozen.insert(format!("form {} {} {} {} {}", r[0].as_deref().unwrap(), r[1].as_deref().unwrap(),
                r[2].as_deref().unwrap(), r[3].as_deref().unwrap(), r[4].as_deref().unwrap_or("")));
        }
        for r in q("SELECT round_number::VARCHAR, team, to_json(def_at15)::VARCHAR, to_json(def_empty15)::VARCHAR
                    FROM team_round_facts WHERE side = 'defense' AND def_at15 IS NOT NULL") {
            let at: Value = serde_json::from_str(r[2].as_deref().unwrap()).unwrap();
            let em: Value = serde_json::from_str(r[3].as_deref().unwrap_or("[]")).unwrap();
            frozen.insert(format!("at15 {} {} {} {}", r[0].as_deref().unwrap(), r[1].as_deref().unwrap(), canonical(&at), canonical(&em)));
        }
        for r in q("SELECT l.round_number::VARCHAR, p.team || ' ' || p.agent_en, l.t_ms::VARCHAR, l.lane || '/' || l.region_en
                    FROM tactic_lurks l JOIN players p USING (player_state)") {
            frozen.insert(format!("lurk {} {} {} {}", r[0].as_deref().unwrap(), r[1].as_deref().unwrap(), r[2].as_deref().unwrap(), r[3].as_deref().unwrap()));
        }
        for r in q("SELECT round_number::VARCHAR, team, left_ms::VARCHAR, defender, from_lane, to_lane FROM team_left_early") {
            frozen.insert(format!("left {} {} {} {} {} {}", r[0].as_deref().unwrap(), r[1].as_deref().unwrap(),
                r[2].as_deref().unwrap(), r[3].as_deref().unwrap(), r[4].as_deref().unwrap(), r[5].as_deref().unwrap()));
        }
        let mut inp = load(con).unwrap();
        let mut by_spans: BTreeSet<String> = BTreeSet::new();
        let mut by_life: BTreeSet<String> = BTreeSet::new();
        let rns: Vec<i64> = inp.rounds.keys().copied().collect();
        for rn in rns {
            let mv = load_moves(con, &inp.rounds[&rn]).unwrap();
            let kills = std::mem::take(&mut inp.kills);
            let spans_life = inp.life(rn);
            inp.kills = kills;
            let life = inp.life(rn);
            for (lf, out) in [(&spans_life, &mut by_spans), (&life, &mut by_life)] {
                let ctx = Ctx { inp: &inp, rn, r: &inp.rounds[&rn], mv: &mv, life: lf };
                for team in ["Blue", "Red"] {
                    for t_s in [15, 30] {
                        if let Some((l, ls)) = ctx.formation(team, t_s) {
                            out.insert(format!("form {rn} {team} {t_s} {l} {ls}"));
                        }
                    }
                    if ctx.r.attacker != team {
                        let (at, em) = ctx.setup15(team);
                        if !at.is_null() {
                            out.insert(format!("at15 {rn} {team} {} {}", canonical(&at), canonical(&json!(em))));
                        }
                        for d in ctx.left_early(team) {
                            out.insert(format!("left {rn} {team} {} {} {} {}", d.t, d.who, d.from.unwrap(), d.to.unwrap()));
                        }
                    } else {
                        for l in ctx.lurk(team).as_array().unwrap() {
                            out.insert(format!("lurk {rn} {} {} {}", l["who"].as_str().unwrap(), l["t"], l["cell"].as_str().unwrap()));
                        }
                    }
                }
            }
        }
        checked += frozen.len();
        for d in frozen.symmetric_difference(&by_spans) {
            spans_diff.push(format!("{mid} {} {d}", if frozen.contains(d) { "frozen-only" } else { "ours-only" }));
        }
        for d in frozen.symmetric_difference(&by_life) {
            life_diff.push(format!("{mid} {} {d}", if frozen.contains(d) { "frozen" } else { "life" }));
        }
    }
    for d in &life_diff {
        println!("LIFE-CHANGE {d}");
    }
    for d in &spans_diff {
        println!("SPANS-DIFF {d}");
    }
    println!("frozen facts {checked}; spans-alive differences {}; Life changes {}", spans_diff.len(), life_diff.len());
    assert!(spans_diff.is_empty(), "the recomputation must equal the frozen tables when Life = the alive spans");
}
