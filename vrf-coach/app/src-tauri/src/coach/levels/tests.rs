//! TD-2 phases 3-4: the `tactics_levels` reader. Synthetic R1 cases run in `rust-test`; the real-match cases (the
//! 13 imports with the levels step, Sol's counter-examples, read states and injections after `compact()`, S3, the
//! preview dump) are ignored and need the local exports.
use super::{pick_rounds, pistols, read, Picks};
use crate::coach::{items, round_replay, round_replay::reader::Mark, scenes, Team};
use demo_coach_engine::{Analysis, CancelToken};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::PathBuf};

fn mark(r: i64, side: &str, bad: usize, sim: bool, won: bool) -> Mark {
    Mark { r, side: side.to_owned(), played: true, won, bad, sim }
}

/// Regulation sides: 1-12 attack, 13-24 defense, then alternating overtime.
fn side(r: i64) -> &'static str {
    match r {
        1..=12 => "attack",
        13..=24 => "defense",
        _ if r % 2 == 1 => "attack",
        _ => "defense",
    }
}

fn rounds_of(p: &Picks) -> Vec<i64> {
    p.rounds.iter().map(|x| x.0).collect()
}

fn why(p: &Picks, r: i64) -> Vec<&'static str> {
    p.rounds.iter().find(|x| x.0 == r).map(|x| x.1.clone()).unwrap_or_default()
}

/// R1: a full cap of bad rounds on both sides still takes both pistols; the lowest-ranked non-pistols go (the rank
/// is global, not per side: R17 then R16). Without the pistol step the picks are 2-5 and 14-17 (no pistol).
#[test]
fn r1_pistols_first_with_a_full_cap() {
    let ms: Vec<Mark> = (1..=24)
        .map(|r| {
            let bad = if (2..=9).contains(&r) || (14..=21).contains(&r) { 3 } else { 0 };
            mark(r, side(r), bad, false, bad == 0)
        })
        .collect();
    let p = pick_rounds(&ms);
    assert_eq!(p.cap, 8);
    assert_eq!(rounds_of(&p), [1, 2, 3, 4, 5, 13, 14, 15]);
    assert_eq!((why(&p, 1), why(&p, 13)), (vec!["pistol"], vec!["pistol"]));
    assert!(!p.one_side);
}

/// R1: a match that ends in the first half has one pistol, and its picks are all on one side (reported).
#[test]
fn r1_only_the_first_half_played() {
    let ms: Vec<Mark> = (1..=10).map(|r| mark(r, "attack", if r == 5 || r == 6 { 2 } else { 0 }, false, true)).collect();
    assert_eq!(pistols(&ms), [1].into());
    let p = pick_rounds(&ms);
    assert_eq!(p.cap, 4);
    assert_eq!(rounds_of(&p), [1, 5, 6]);
    assert!(p.one_side);
}

/// R1: overtime rounds are never pistols, even where the side changes again.
#[test]
fn r1_overtime_rounds_are_never_pistols() {
    let ms: Vec<Mark> = (1..=26).map(|r| mark(r, side(r), 0, false, r % 2 == 0)).collect();
    assert_eq!(pistols(&ms), [1, 13].into());
    let p = pick_rounds(&ms);
    assert!(rounds_of(&p).contains(&1) && rounds_of(&p).contains(&13));
    assert!(!rounds_of(&p).contains(&25));
}

/// R1: both pistols with no bad principle and no simulation are picked for being pistols; the rest is a fill.
#[test]
fn r1_both_pistols_with_zero_bad() {
    let ms: Vec<Mark> = (1..=13).map(|r| mark(r, side(r), 0, false, r != 7)).collect();
    let p = pick_rounds(&ms);
    assert_eq!(p.rounds, vec![(1, vec!["pistol"]), (7, vec!["fill"]), (13, vec!["pistol"])]);
}

/// R1: a broken round-1 row is still round 1 (not played, so not picked); round 2 does not become a pistol.
#[test]
fn r1_a_broken_round_one_is_still_round_one() {
    let mut ms: Vec<Mark> = (1..=24).map(|r| mark(r, side(r), 0, false, true)).collect();
    ms[0].played = false;
    assert_eq!(pistols(&ms), [1, 13].into());
    let p = pick_rounds(&ms);
    assert!(!rounds_of(&p).contains(&1) && rounds_of(&p).contains(&13));
    assert_eq!(why(&p, 2), ["fill"], "round 2 may be a fill, never a pistol");
}

// ---- real matches (ignored) -----------------------------------------------------------------------------------------
/// An import as the app does it (service.rs): scenes, round replay, the levels step, then the exports go, compact.
pub(crate) fn imported(id: &str) -> Analysis {
    let mut a = scenes::tests::analysis(id);
    let cancel = CancelToken::default();
    let (_, timeline) = scenes::build_with_timeline(&mut a, &cancel).unwrap();
    round_replay::build(&mut a, timeline.as_ref(), &cancel).unwrap();
    a.build_levels(&cancel).unwrap();
    a.discard_export().unwrap();
    a.compact().unwrap();
    a
}

fn golden(name: &str) -> Value {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../tests/golden/team_levels/{name}.json"));
    serde_json::from_slice(&fs::read(p).expect("TD-2 goldens")).unwrap()
}

fn picked(resp: &Value) -> Vec<i64> {
    items(&resp["picks"]["rounds"]).iter().map(|x| x["r"].as_i64().unwrap()).collect()
}

/// Numbers compare after rounding to 0.1 (the goldens' rule), everything else exactly.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.as_f64().unwrap() * 10.0).round() == (y.as_f64().unwrap() * 10.0).round(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same(x, y)),
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w)))
        }
        _ => a == b,
    }
}

/// Phase 4: the reader on the 13 imports: `ok`, no invalid row, every row and the match row equal the independent
/// generator's goldens, the picks equal `picks.json` (R1, total 162), and Sol's three pistol counter-examples hold.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn thirteen_matches_read_back_and_pick() {
    let picks_gold = golden("picks");
    let (mut total, mut one_side) = (0, Vec::new());
    let mut got: BTreeMap<String, Value> = BTreeMap::new();
    for id in scenes::tests::ids() {
        let mid = &id[..8];
        let gold = golden(mid);
        let a = imported(&id);
        for team in [Team::Blue, Team::Red] {
            let name = team.name();
            let resp = read(&a, team).unwrap();
            assert_eq!(resp["read"], "ok", "{mid} {name}");
            assert_eq!(resp["invalid"], json!([]), "{mid} {name}");
            let want = gold["teams"][name].as_array().unwrap();
            assert!(same(&resp["match"], &want[0]), "{mid} {name}: match row");
            assert_eq!(items(&resp["rounds"]).len(), want.len() - 1, "{mid} {name}: rows");
            for (x, w) in items(&resp["rounds"]).iter().zip(&want[1..]) {
                assert!(same(x, w), "{mid} {name} R{}", w["r"]);
            }
            assert_eq!(resp["picks"], picks_gold[mid][name], "{mid} {name}: picks");
            total += items(&resp["picks"]["rounds"]).len();
            if resp["picks"]["one_side"] == true {
                one_side.push(format!("{mid} {name}"));
            }
            got.insert(format!("{mid} {name}"), resp);
        }
    }
    println!("TD2 picks {total}, one-side team-matches {one_side:?}");
    assert_eq!(total, 162);
    // Sol's counter-examples (TD-1-review R1): every pistol is picked, total per team unchanged at the cap
    let p = |k: &str| picked(&got[k]);
    let bb = p("bb7cd1af Blue");
    assert!(bb.contains(&1) && bb.contains(&13) && !bb.contains(&25) && !bb.contains(&27) && bb.len() == 8, "{bb:?}");
    let bf = p("bfd96ba4 Red");
    assert!(bf.contains(&1) && !bf.contains(&8) && bf.len() == 5, "{bf:?}");
    let f9 = p("f951cd7b Red");
    assert!(f9.contains(&1) && f9.contains(&13) && !f9.contains(&17) && !f9.contains(&20) && f9.len() == 7, "{f9:?}");
}

/// An 8-character letters-only (a-f) piece of one of this match's identities, else a synthetic one. In memory only.
fn letters_only(a: &Analysis) -> String {
    a.identities
        .iter()
        .map(|p| p.account.local_settings_value().to_lowercase().replace('-', ""))
        .find_map(|s| {
            (0..s.len().saturating_sub(7))
                .map(|i| s[i..i + 8].to_owned())
                .find(|w| w.bytes().all(|b| (b'a'..=b'f').contains(&b)))
        })
        .unwrap_or_else(|| ["f", "e", "d", "c", "b", "a", "f", "e"].concat())
}

fn exec(a: &Analysis, sql: &str) {
    a.connection().execute_batch(sql).unwrap();
}

/// R10b and the read states on real rows after `compact()`: an injected coordinate key, a planted position list, an
/// account piece (plain and JSON-escaped), a new field in `buy`, a coordinate alias and a duplicated row each make
/// that round `invalid` (never carried); another version reads `old_version`; no rows / no table read `missing`.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn read_back_rejects_injections_and_reports_states() {
    let id = scenes::tests::ids().into_iter().find(|x| x.starts_with("56562afd")).unwrap();
    let a = imported(&id);
    let clean = read(&a, Team::Blue).unwrap();
    assert_eq!((&clean["read"], &clean["invalid"]), (&json!("ok"), &json!([])));
    let account = a.identities[0].account.local_settings_value().replace('-', "");
    let piece = &account[4..12];
    let escaped: String = piece.chars().map(|c| format!("\\u{:04x}", c as u32)).collect();
    // (what, round, text put in front of the row's `"buy":`)
    let cases: Vec<(&str, i64, String)> = vec![
        ("coordinate key", 3, r#""pos_x":1234.5,"#.into()),
        ("planted position list", 4, r#""path":[[1.0,2.0],[3.0,4.0]],"#.into()),
        ("object with numeric members", 5, r#""at":{"a":1.5,"b":2.5},"#.into()),
        ("coordinate alias", 6, r#""uv":"A","#.into()),
        ("account piece", 7, format!(r#""note":"{piece}","#)),
        ("escaped account piece", 8, format!(r#""note":"{escaped}","#)),
    ];
    let raw = |r: i64| -> String {
        a.connection()
            .query_row(&format!("SELECT row_json FROM team_levels WHERE team = 'Blue' AND round = {r}"), [], |x| x.get(0))
            .unwrap()
    };
    for (what, r, put) in &cases {
        let before = raw(*r);
        exec(&a, &format!(
            "UPDATE team_levels SET row_json = replace(row_json, '\"buy\":', '{put}\"buy\":') WHERE team = 'Blue' AND round = {r}"
        ));
        assert_ne!(raw(*r), before, "{what}: injected");
    }
    // a new field inside an input object (the prototype's `buy` pass-through) on round 2
    let before = raw(2);
    exec(&a, r#"UPDATE team_levels SET row_json = replace(row_json, '"buy":{', '"buy":{"loadout":"full",') WHERE team = 'Blue' AND round = 2"#);
    assert_ne!(raw(2), before, "buy field injected");
    exec(&a, "INSERT INTO team_levels SELECT * FROM team_levels WHERE team = 'Blue' AND round = 9");
    // fix 2 (B2, Sol): a well-formed cell the map does not have (round 10), a letters-only account-like piece of
    // this match's own identities in a weapon (round 11; synthetic when no identity has one; in memory only)
    let letters = letters_only(&a);
    for (r, key, value) in [(10, "cell", "A/Imaginary Lane".to_owned()), (11, "w", letters.clone())] {
        let mut row: Value = serde_json::from_str(&raw(r)).unwrap();
        let kill = row["timeline"].as_array_mut().unwrap().iter_mut().find(|t| t["k"] == "kill").unwrap();
        kill[key] = json!(value);
        let text = serde_json::to_string(&row).unwrap().replace('\'', "''");
        exec(&a, &format!("UPDATE team_levels SET row_json = '{text}' WHERE team = 'Blue' AND round = {r}"));
    }
    let resp = read(&a, Team::Blue).unwrap();
    let bad: Vec<i64> = items(&resp["invalid"]).iter().map(|x| x["r"].as_i64().unwrap()).collect();
    assert_eq!(bad, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11], "every injected round is invalid");
    let carried: Vec<i64> = items(&resp["rounds"]).iter().map(|x| x["r"].as_i64().unwrap()).collect();
    assert!(carried.iter().all(|r| !bad.contains(r)));
    let text = serde_json::to_string(&resp).unwrap();
    assert!(!text.contains("pos_x") && !text.contains("loadout") && !text.contains(piece));
    assert!(!text.contains("Imaginary") && !text.contains(&letters));
    assert_eq!(read(&a, Team::Red).unwrap()["invalid"], json!([]), "the other team is untouched");
    exec(&a, "UPDATE team_levels SET v = 0 WHERE team = 'Red' AND round = 2");
    assert_eq!(read(&a, Team::Red).unwrap(), json!({"version": 1, "read": "old_version", "team": "Red"}));
    exec(&a, "DELETE FROM team_levels WHERE team = 'Red'");
    assert_eq!(read(&a, Team::Red).unwrap(), json!({"version": 1, "read": "missing", "team": "Red", "reason": "no_rows"}));
    exec(&a, "DROP TABLE team_levels");
    assert_eq!(read(&a, Team::Blue).unwrap(), json!({"version": 1, "read": "missing", "team": "Blue", "reason": "no_table"}));
}

/// S3: the level is never an input. Three independent imports of one match, one per `tacticsDetail` value saved in
/// the public settings, store byte-identical rows and give byte-identical `tactics_levels` responses for both teams.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn s3_level_invariance() {
    let id = scenes::tests::ids().into_iter().find(|x| x.starts_with("bfd96ba4")).unwrap();
    let mut seen: Option<(String, String)> = None;
    for level in ["simple", "default", "detailed"] {
        // the setting exists only in the settings file; neither the import nor the reader takes it
        let settings = json!({"tacticsDetail": level});
        assert_eq!(settings["tacticsDetail"], level);
        let a = imported(&id);
        let mut st = a
            .connection()
            .prepare("SELECT team || ':' || round || ':' || row_json FROM team_levels ORDER BY team, round")
            .unwrap();
        let stored: Vec<String> = st.query_map([], |x| x.get(0)).unwrap().map(Result::unwrap).collect();
        let resp = [Team::Blue, Team::Red].map(|t| serde_json::to_string(&read(&a, t).unwrap()).unwrap()).join("\n");
        let now = (stored.join("\n"), resp);
        if let Some(prev) = &seen {
            assert!(prev.0 == now.0, "{level}: stored rows differ");
            assert!(prev.1 == now.1, "{level}: responses differ");
        }
        seen = Some(now);
    }
}

/// TD-2 (test only, ignored): the `tactics_levels` responses the browser preview reads, written through the client's
/// whitelist schema (the engine validator, `read` already checked the whole response; checked again here before
/// writing) to `$VRF_COACH_TD2_QA` (default `~/.vrf-coach/qa/TD-2/dump`) as `<mid8>/<team>.levels.json`. No
/// coordinates; still never committed (local match data).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dump_levels_for_the_preview() {
    let out = std::env::var_os("VRF_COACH_TD2_QA")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TD-2/dump"));
    let mut n = 0;
    for id in scenes::tests::ids() {
        let a = imported(&id);
        let validator = a.levels_validator().unwrap();
        let dir = out.join(&id[..8]);
        fs::create_dir_all(&dir).unwrap();
        for team in [Team::Red, Team::Blue] {
            let resp = read(&a, team).unwrap();
            let raw = serde_json::to_string(&resp).unwrap();
            validator.response(&resp, &raw).expect("dump through the whitelist");
            assert_eq!(resp["map"].as_str(), a.levels_map().as_deref());
            // fix 2 (B2, Sol): the preview writer's check rejects a cell the map does not have and a letters-only
            // account-like piece in a weapon (never written)
            let letters = letters_only(&a);
            if let Some((i, j)) = items(&resp["rounds"]).iter().enumerate().find_map(|(i, x)| {
                items(&x["timeline"]).iter().position(|t| t["k"] == "kill").map(|j| (i, j))
            }) {
                for (key, value) in [("cell", "A/Imaginary Lane".to_owned()), ("w", letters)] {
                    let mut bad = resp.clone();
                    bad["rounds"][i]["timeline"][j][key] = json!(value);
                    let raw = serde_json::to_string(&bad).unwrap();
                    assert!(validator.response(&bad, &raw).is_err(), "preview: {key} injection rejected");
                }
            }
            fs::write(dir.join(format!("{}.levels.json", team.name())), raw).unwrap();
            n += 1;
        }
    }
    println!("TD2 dump {n} files in {}", out.display());
    assert_eq!(n, 26);
}
