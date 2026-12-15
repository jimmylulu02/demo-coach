//! TD-2 (docs/TACTICS_LEVELS.md): the engine's stored level facts against the independent generator's goldens
//! (research/tactics/td2_expect.py -> tests/golden/team_levels), on the 13 local exports. Local inputs are required;
//! missing ones fail, never skip. `TD2_ONLY=<mid8>` limits the run to one match while debugging.
use demo_coach_engine::{analyze, levels, Analysis, CancelToken, CliExporter, Options};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, time::Instant};

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/team_levels")
}

fn exports() -> PathBuf {
    PathBuf::from(std::env::var_os("VRF_COACH_EXPORTS").expect("source scripts/env.sh before tests"))
}

/// Numbers compare after rounding to 0.1; everything else exactly. Returns the first difference.
fn diff(a: &Value, b: &Value, path: &str) -> Option<String> {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
            ((x * 10.0).round() != (y * 10.0).round()).then(|| format!("{path}: {x} vs {y}"))
        }
        (Value::Array(x), Value::Array(y)) => {
            if x.len() != y.len() {
                return Some(format!("{path}: length {} vs {}", x.len(), y.len()));
            }
            x.iter()
                .zip(y)
                .enumerate()
                .find_map(|(i, (x, y))| diff(x, y, &format!("{path}[{i}]")))
        }
        (Value::Object(x), Value::Object(y)) => {
            if x.keys().collect::<Vec<_>>() != y.keys().collect::<Vec<_>>() {
                return Some(format!(
                    "{path}: keys {:?} vs {:?}",
                    x.keys().collect::<Vec<_>>(),
                    y.keys().collect::<Vec<_>>()
                ));
            }
            x.iter().find_map(|(k, v)| diff(v, &y[k], &format!("{path}.{k}")))
        }
        _ => (a != b).then(|| format!("{path}: {a} vs {b}")),
    }
}

fn stored(a: &Analysis, team: &str) -> Vec<(i64, Value)> {
    match a.levels_rows(team).unwrap() {
        levels::StoredLevels::Rows(rows) => rows
            .into_iter()
            .map(|r| {
                assert_eq!(r.v, Some(levels::LEVELS_V));
                (r.round, serde_json::from_str(r.json.as_deref().unwrap()).unwrap())
            })
            .collect(),
        levels::StoredLevels::Missing => panic!("team_levels missing"),
    }
}

pub fn mids() -> Vec<String> {
    let only = std::env::var("TD2_ONLY").ok();
    let mut v: Vec<String> = fs::read_dir(golden_dir())
        .expect("goldens missing")
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json") && p.file_stem().unwrap() != "picks")
        .map(|p| p.file_stem().unwrap().to_string_lossy().into_owned())
        .filter(|m| only.as_ref().is_none_or(|o| o == m))
        .collect();
    v.sort();
    v
}

pub fn import(mid: &str) -> (Analysis, f64) {
    let cancel = CancelToken::default();
    let mut a = analyze(
        &exports().join(mid),
        &CliExporter {
            vrfkit: "unused-tool".into(),
        },
        &Options::default(),
        &|_| {},
        &cancel,
    )
    .expect("analysis failed");
    let t = Instant::now();
    a.build_levels(&cancel).expect("build_levels failed");
    (a, t.elapsed().as_secs_f64())
}

/// Phase 4 / R1-R10 real-match parity: every stored row equals the generator's golden; the rows survive
/// `compact()` unchanged and pass the whitelist again when read back (R10b).
#[test]
#[ignore = "local exports required: cargo test --test levels -- --ignored"]
fn thirteen_matches_equal_the_independent_generator() {
    let ms = mids();
    assert!(!ms.is_empty());
    if std::env::var("TD2_ONLY").is_err() {
        assert_eq!(ms.len(), 13);
    }
    let mut failures = Vec::new();
    let mut bytes = Vec::new();
    for mid in &ms {
        let golden: Value =
            serde_json::from_slice(&fs::read(golden_dir().join(format!("{mid}.json"))).unwrap()).unwrap();
        let (mut a, secs) = import(mid);
        let mut before = Vec::new();
        for team in ["Blue", "Red"] {
            let got = stored(&a, team);
            let want = golden["teams"][team].as_array().unwrap();
            assert_eq!(got.len(), want.len(), "{mid} {team}: rows");
            for ((round, row), w) in got.iter().zip(want) {
                assert_eq!(Some(*round), w["r"].as_i64(), "{mid} {team}: round order");
                if let Some(d) = diff(row, w, &format!("{mid} {team} R{round}")) {
                    failures.push(d);
                }
            }
            before.push(got);
        }
        let b = a.levels_bytes().unwrap();
        bytes.push(b);
        println!("{mid}: build {secs:.2} s, stored {b} B");
        let validator = a.levels_validator().unwrap();
        a.discard_export().unwrap();
        a.compact().unwrap();
        for (i, team) in ["Blue", "Red"].iter().enumerate() {
            let after = stored(&a, team);
            assert_eq!(after, before[i], "{mid} {team}: rows changed by compact()");
            for (_, row) in &after {
                validator
                    .row(row, &serde_json::to_string(row).unwrap())
                    .expect("R10b: read-back row rejected");
            }
        }
    }
    bytes.sort_unstable();
    println!(
        "stored bytes per match: median {}, max {}",
        bytes[bytes.len() / 2],
        bytes.last().unwrap()
    );
    if !failures.is_empty() {
        for f in failures.iter().take(40) {
            println!("DIFF {f}");
        }
        panic!("{} differences against the independent generator", failures.len());
    }
}

/// The real-match counter-examples of R2-R9 and the S2 totals (handoff "Tests"), on the engine's stored rows.
#[test]
#[ignore = "local exports required: cargo test --test levels -- --ignored"]
fn counter_examples_on_real_matches() {
    let mut cache: std::collections::HashMap<String, Analysis> = Default::default();
    let mut row = |mid: &str, team: &str, r: i64| -> Value {
        let a = cache.entry(mid.to_owned()).or_insert_with(|| import(mid).0);
        stored(a, team).into_iter().find(|x| x.0 == r).unwrap().1
    };
    // R2 03a473ff Red R2: both smokes start 2.736 s before Clove's entry
    let x = row("03a473ff", "Red", 2);
    assert_eq!(
        (&x["timing"]["smoke_before"], &x["timing"]["smoke_after"]),
        (&json!(true), &json!(false))
    );
    // R3 1c6279a5 Red R3: the plant comes before the group execute -> no "only Reyna went in"
    let x = row("1c6279a5", "Red", 3);
    assert_eq!((&x["entry"], &x["entry_none"]), (&Value::Null, &json!("after_plant")));
    // R4 1a35fead Blue R14: B Main has only recon -> not covered
    let x = row("1a35fead", "Blue", 14);
    assert!(x["coverage"]["none"].as_array().unwrap().contains(&json!("B/Main")));
    assert_eq!(x["coverage"]["other"], json!([]));
    // R5 56562afd Blue R4: the two alternate moving -> no stack
    assert_eq!(
        row("56562afd", "Blue", 4)["stack"],
        json!({"evaluable": true, "hits": []})
    );
    // R6 1c6279a5 Blue R3: both retakers come from defender spawn -> one entrance
    let x = row("1c6279a5", "Blue", 3);
    assert_eq!((&x["retake"]["n"], &x["retake"]["ways"]), (&json!(2), &json!(1)));
    // R7 03a473ff Blue R20: Clove self-revived 0.547 s before plant + 10 s -> 3 alive
    assert_eq!(row("03a473ff", "Blue", 20)["post_plant"]["alive"], json!(3));
    // R8 03a473ff Red R8: the execute 0.600 s after the barrier is stored as ms (the clock reads 1:40)
    let x = row("03a473ff", "Red", 8);
    let setup = x["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["k"] == "setup15")
        .unwrap()["t"]
        .as_i64()
        .unwrap();
    assert_eq!(x["timing"]["exec_t"].as_i64().unwrap() - (setup - 15_000), 600);
    // R9 03a473ff Blue R8: the Sage stun 4.203 s after the round end keeps its time, seek false
    let x = row("03a473ff", "Blue", 8);
    assert!(x["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|t| t["kind"] == "stun" && t["seek"] == false));
    // S2: counted + after the end = raw (303 + 9 = 312)
    let mut total = (0, 0);
    for mid in mids() {
        for team in ["Blue", "Red"] {
            let m = row(&mid, team, 0);
            total.0 += m["ult"]["n"].as_i64().unwrap();
            total.1 += m["ult"]["after_end"].as_i64().unwrap();
        }
    }
    assert_eq!(total, (303, 9));
}

/// Phase 4 (brief contradiction 6): the frozen tables keep their `pf_alive` (inside a `player_alive_spans` span, no
/// revive rule); the level facts use Life. Count the rows of `team_entrants` (with an entry time) and
/// `team_retake_arrivals` whose player Life calls dead at that time, over the 13 matches. Report only, no threshold.
#[test]
#[ignore = "local exports required: cargo test --test levels -- --ignored"]
fn life_vs_pf_alive_disagreements() {
    let (mut entries, mut entries_dead, mut arrivals, mut arrivals_dead) = (0, 0, 0, 0);
    let mut seen = Vec::new();
    for mid in mids() {
        let a = import(&mid).0;
        let inp = levels::load(a.connection()).unwrap();
        let ps = |label: &str| inp.players.iter().find(|p| p.label == label).map(|p| p.ps);
        for &rn in inp.rounds.keys() {
            let life = inp.life(rn);
            for ((r, team), list) in &inp.entrants {
                if *r != rn {
                    continue;
                }
                for e in list {
                    let (Some(t), Some(p)) = (e.t, ps(&e.player)) else { continue };
                    entries += 1;
                    if !life.alive_ps(p, t) {
                        entries_dead += 1;
                        seen.push(format!("{mid} {team} R{} entry{} {}", rn + 1, if e.pre_in { " (pre_in)" } else { "" }, e.player));
                    }
                }
            }
            for ((r, team), list) in &inp.arrivals {
                if *r != rn {
                    continue;
                }
                for (t, who) in list {
                    let Some(p) = ps(who) else { continue };
                    arrivals += 1;
                    if !life.alive_ps(p, *t) {
                        arrivals_dead += 1;
                        seen.push(format!("{mid} {team} R{} arrival {who}", rn + 1));
                    }
                }
            }
        }
    }
    for s in &seen {
        println!("LIFE-DEAD {s}");
    }
    println!(
        "LIFE vs pf_alive: entrants {entries_dead} / {entries} dead by Life, retake arrivals {arrivals_dead} / {arrivals}"
    );
    assert!(entries > 0 && arrivals > 0);
}

/// Fix round 2 (Sol xhigh review, TD-2-review.md): the real-match regressions of B1 (formations by Life), B3 (an
/// unmeasurable position is not "left the site") and B4 (a legal round with more than 5 deep deaths imports).
#[test]
#[ignore = "local exports required: cargo test --test levels -- --ignored"]
fn fix2_counter_examples_on_real_matches() {
    let row = |a: &Analysis, team: &str, r: i64| -> Value { stored(a, team).into_iter().find(|x| x.0 == r).unwrap().1 };
    let mut bad = Vec::new();
    // B1 1a35fead Red R7: Neon is killed 1 ms before the 30 s sample (still inside the alive span's tail) -> 3-0
    let a = import("1a35fead").0;
    let got = row(&a, "Red", 7)["spread30"]["label"].clone();
    if got != json!("3-0") {
        bad.push(format!("B1 1a35fead Red R7 spread30 {got}, want 3-0"));
    }
    drop(a);
    // B1 b4bb658f Red R11: Phoenix is killed 32 ms before the 30 s sample -> 4-0
    let a = import("b4bb658f").0;
    let got = row(&a, "Red", 11)["spread30"]["label"].clone();
    if got != json!("4-0") {
        bad.push(format!("B1 b4bb658f Red R11 spread30 {got}, want 4-0"));
    }
    drop(a);
    // B3 f951cd7b Blue R11: Brimstone at C has no visible position while Red's Iso ultimate runs -> not "left"
    let a = import("f951cd7b").0;
    let x = row(&a, "Blue", 11);
    let brim = x["anchor"]["anchors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["who"] == "Blue Brimstone")
        .cloned()
        .expect("B3: Brimstone anchors C");
    if (&brim["how"], &brim["held_s"]) != (&json!("unknown"), &json!(5.0)) {
        bad.push(format!("B3 f951cd7b Blue R11 Brimstone how {} held_s {}, want unknown 5.0", brim["how"], brim["held_s"]));
    }
    assert!(bad.is_empty(), "{bad:#?}");
}

/// B4 (Sol): a round with six deep deaths (two defenders die twice after revives; a fifth defender stays alive) is
/// legal: the import succeeds, the defense row keeps all six and the match row's deep count agrees with the rows.
/// The six kills go into the import's own `levels_kills` input before the levels step, as Sol reproduced it.
#[test]
#[ignore = "local exports required: cargo test --test levels -- --ignored"]
fn b4_six_deep_deaths_import() {
    let cancel = CancelToken::default();
    let mut a = analyze(
        &exports().join("56562afd"),
        &CliExporter { vrfkit: "unused-tool".into() },
        &Options::default(),
        &|_| {},
        &cancel,
    )
    .expect("analysis failed");
    let con = a.connection();
    // the first round with an execute; the defenders are the other team
    let (rn, att, exec_ms, buy_end): (i64, String, i64, i64) = con
        .query_row(
            "SELECT e.round_number, e.team, e.exec_ms, r.buy_end_ms FROM team_exec_facts e JOIN rounds r USING (round_number)
             WHERE e.exec_ms IS NOT NULL AND e.exec_ms - r.buy_end_ms >= 12000 ORDER BY e.round_number LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .unwrap();
    let def = if att == "Blue" { "Red" } else { "Blue" };
    let ps = |team: &str| -> Vec<i64> {
        let mut st = con.prepare("SELECT player_state FROM players WHERE team = ? ORDER BY player_state").unwrap();
        st.query_map([team], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
    };
    let (defenders, attackers) = (ps(def), ps(&att));
    let (cell, x, y): (String, f64, f64) = con
        .query_row(
            "SELECT c.super_region || '/' || c.region_en, c.x, c.y FROM map_callouts c JOIN callout_zones z USING (callout_id)
             WHERE z.zone = 'attack' ORDER BY c.callout_id LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    let victims = [defenders[0], defenders[1], defenders[2], defenders[3], defenders[0], defenders[1]];
    let times: Vec<i64> = (0..6).map(|i| buy_end + 2000 + i * 1500).collect();
    assert!(times[5] < exec_ms);
    for (i, (v, t)) in victims.iter().zip(&times).enumerate() {
        con.execute_batch(&format!(
            "INSERT INTO levels_kills VALUES ({id}, {rn}, {t}, {k}, '{att}', {v}, '{def}', 'Vandal', false, false, false,
             {x}, {y}, 0.0, '{cell}')",
            id = 9_000_000 + i as i64,
            k = attackers[0],
        ))
        .unwrap();
    }
    a.build_levels(&cancel).expect("B4: a legal round with six deep deaths must import");
    let rows = stored(&a, def);
    let deep: Vec<i64> = rows
        .iter()
        .find(|x| x.0 == rn + 1)
        .unwrap()
        .1["deep"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["t"].as_i64().unwrap())
        .collect();
    for t in &times {
        assert!(deep.contains(t), "B4: deep death at {t} kept");
    }
    assert!(deep.len() >= 6);
    let total: usize = rows[1..].iter().map(|x| x.1["deep"].as_array().map_or(0, Vec::len)).sum();
    assert_eq!(rows[0].1["deep"]["n"], json!(total), "B4: match row agrees with the rows");
}
