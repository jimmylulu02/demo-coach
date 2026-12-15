//! TA-2b rows on the 13 local matches against the Python reference (committed goldens and the local QA dumps).
use crate::coach::{items, scenes};
use demo_coach_engine::{timeline::canonical, CancelToken};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::{Path, PathBuf}};

fn golden_dir() -> PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/golden/team_round_replay")
}

fn qa_dir() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TA-2b/phase1/app_rows")
}

fn sha(v: &Value) -> String {
    format!("{:x}", Sha256::digest(canonical(v).as_bytes()))
}

#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn rows_match_the_reference() {
    fs::create_dir_all(qa_dir()).unwrap();
    let mut bad = Vec::new();
    let mut n = 0;
    for id in scenes::tests::ids() {
        let mut a = scenes::tests::analysis(&id);
        let (_, timeline) = scenes::build_with_timeline(&mut a, &CancelToken::default()).unwrap();
        let teams = super::all_rows(&a.report, timeline.as_ref()).unwrap();
        let golden: Value = serde_json::from_slice(&fs::read(golden_dir().join(format!("{id}.json"))).unwrap()).unwrap();
        let mut dump = serde_json::Map::new();
        for t in &teams {
            let want = items(&golden["teams"][t.team]["rows"]);
            assert_eq!(want.len(), t.rows.len(), "{id} {}", t.team);
            for (row, w) in t.rows.iter().zip(want) {
                n += 1;
                if Value::from(sha(&row.row)) != w["row"] {
                    bad.push(format!("{id} {} R{}", t.team, row.r));
                }
            }
            dump.insert(t.team.into(), json!(t.rows.iter().map(|x| &x.row).collect::<Vec<_>>()));
        }
        fs::write(qa_dir().join(format!("{id}.json")), canonical(&Value::Object(dump))).unwrap();
    }
    assert!(bad.is_empty(), "{} of {n} rows differ: {:?}", bad.len(), &bad[..bad.len().min(40)]);
}

/// Acceptance items 1-4 and 7, counted from the app's rows (not from the reference).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn counts_equal_the_acceptance_numbers() {
    use std::collections::BTreeMap;
    let mut log = Vec::new();
    let mut default: BTreeMap<String, usize> = BTreeMap::new();
    let mut all: BTreeMap<String, usize> = BTreeMap::new();
    let mut whys: BTreeMap<String, usize> = BTreeMap::new();
    let mut reads: BTreeMap<String, usize> = BTreeMap::new();
    let mut per_view: BTreeMap<usize, usize> = BTreeMap::new();
    let mut capped: BTreeMap<&str, usize> = BTreeMap::new();
    let mut reg: BTreeMap<(String, &str, bool), usize> = BTreeMap::new();
    let mut view: BTreeMap<(String, &str, bool), usize> = BTreeMap::new();
    let mut gate = 0;
    let mut asym = 0;
    let mut rejected = 0;
    let mut k11 = Vec::new();
    let mut kinds: BTreeMap<&str, usize> = BTreeMap::new();
    let mut capped_views = 0;
    for id in scenes::tests::ids() {
        let mut a = scenes::tests::analysis(&id);
        let (_, timeline) = scenes::build_with_timeline(&mut a, &CancelToken::default()).unwrap();
        let timeline = timeline.unwrap();
        let teams = super::all_rows(&a.report, Some(&timeline)).unwrap();
        let mut shown: BTreeMap<(i64, &str), BTreeMap<String, i64>> = BTreeMap::new();
        for t in &teams {
            for x in &t.rows {
                let state = x.views.first().map_or("none", |v| v.1);
                *default.entry(state.into()).or_default() += 1;
                *reads.entry(x.row["state"].as_str().unwrap().into()).or_default() += 1;
                if x.views.is_empty() && !x.bad.is_empty() {
                    gate += 1;
                }
                for (_, st, cue, why) in &x.views {
                    *all.entry(format!("{st}/{}", cue.unwrap_or("-"))).or_default() += 1;
                    if let Some(w) = why {
                        *whys.entry(w.clone()).or_default() += 1;
                    }
                }
                *per_view.entry(x.shown.len()).or_default() += 1;
                rejected += x.rejected;
                for k in &x.capped_kinds {
                    *capped.entry(k).or_default() += 1;
                }
                capped_views += usize::from(!x.capped_kinds.is_empty());
                for (_, k, _) in &x.shown {
                    *kinds.entry(k).or_default() += 1;
                }
                let tl = timeline.round(x.r).unwrap();
                for row in tl.registry.events.iter().flat_map(|e| &e.rows) {
                    *reg.entry((row.code.into(), row.class.name(), row.ok)).or_default() += 1;
                    if row.code == "K11" && !row.ok {
                        k11.push(format!("{id} {} R{}", t.team, x.r));
                    }
                }
                for (code, class, ok) in &x.checks {
                    *view.entry(((*code).into(), class.name(), *ok)).or_default() += 1;
                }
                shown.entry((x.r, t.team)).or_default().extend(x.shown.iter().map(|(i, _, t)| (i.clone(), *t)));
            }
        }
        // shared identity: first blood, plant and end keep one key and one time in both views
        let rounds: std::collections::BTreeSet<i64> = shown.keys().map(|k| k.0).collect();
        for r in rounds {
            let (Some(red), Some(blue)) = (shown.get(&(r, "Red")), shown.get(&(r, "Blue"))) else { continue };
            for (i, t) in red {
                if blue.get(i).is_some_and(|u| u != t) {
                    asym += 1;
                }
            }
            for pre in ["end:", "plant:"] {
                let a: Vec<_> = red.keys().filter(|i| i.starts_with(pre)).collect();
                let b: Vec<_> = blue.keys().filter(|i| i.starts_with(pre)).collect();
                asym += usize::from(a != b);
            }
        }
    }
    let sum = |m: &BTreeMap<(String, &str, bool), usize>, class: &str, ok: bool| -> usize {
        m.iter().filter(|((_, c, o), _)| *c == class && *o == ok).map(|(_, n)| n).sum()
    };
    let counts: Vec<usize> = per_view.iter().flat_map(|(k, n)| std::iter::repeat_n(*k, *n)).collect();
    let median = counts[counts.len() / 2];
    log.push(format!("default views: {default:?}"));
    log.push(format!("read states: {reads:?}"));
    log.push(format!("all views: {all:?}"));
    log.push(format!("reason codes: {whys:?}"));
    log.push(format!("moments per default view: {per_view:?} (median {median})"));
    log.push(format!("capped by kind: {capped:?} (total {} in {capped_views} views)", capped.values().sum::<usize>()));
    log.push(format!("moment kinds shown: {kinds:?}"));
    log.push(format!("registry rows per view: {reg:?}"));
    log.push(format!("view rows: {view:?}"));
    log.push(format!("K11 failures: {k11:?}"));
    log.push(format!("shared identity mismatches: {asym}; bad rounds shown as nothing: {gate}"));
    log.push(format!("scene moments rejected by the registry: {rejected}"));
    fs::create_dir_all(qa_dir()).unwrap();
    fs::write(qa_dir().join("../app_counts.log"), log.join("\n") + "\n").unwrap();
    let get = |m: &BTreeMap<String, usize>, k: &str| m.get(k).copied().unwrap_or(0);
    assert_eq!(
        [get(&default, "sim"), get(&default, "cue"), get(&default, "text"), get(&default, "none")],
        [30, 190, 109, 173]
    );
    assert_eq!([get(&reads, "ok"), get(&reads, "nothing"), get(&reads, "not_assessed")], [329, 161, 12]);
    assert_eq!(
        [get(&all, "sim/-"), get(&all, "cue/ghost"), get(&all, "cue/timing"), get(&all, "cue/timing_generic"), get(&all, "text/-")],
        [30, 46, 123, 320, 227]
    );
    assert_eq!(
        [
            get(&whys, "not_on_track"),
            get(&whys, "no_correction"),
            get(&whys, "no_correction:late"),
            get(&whys, "no_correction:short"),
            get(&whys, "no_util_change"),
            get(&whys, "no_time_change"),
            get(&whys, "hold_before_window"),
        ],
        [45, 42, 1, 1, 10, 2, 1]
    );
    assert_eq!(whys.len(), 7, "{whys:?}");
    assert_eq!(per_view.keys().min(), Some(&2));
    assert_eq!(per_view.keys().max(), Some(&8));
    assert_eq!(median, 6);
    let want_capped = [
        ("trade_kill", 57), ("untraded", 56), ("exec", 27), ("setup15", 24), ("util", 20), ("death", 16),
        ("arrival", 14), ("left_early", 12), ("entry", 5), ("anchor_death", 3), ("arrival_n", 3),
    ];
    assert_eq!(capped, want_capped.into_iter().collect::<BTreeMap<_, _>>());
    // LIFE-3i: a span that starts exactly 3,000 ms after a death is not a revive (docs/ROUND_REPLAY.md A.2, A.3)
    assert_eq!([capped.values().sum::<usize>(), capped_views], [237, 135]);
    assert_eq!([kinds.get("clutch").copied().unwrap_or(0), kinds.get("util").copied().unwrap_or(0)], [360, 118]);
    assert_eq!([sum(&reg, "SV", true), sum(&reg, "SV", false)], [16_338, 2]);
    assert_eq!([sum(&reg, "PP", true), sum(&reg, "PP", false)], [7_856, 4]);
    let rget = |code: &str, class: &str, ok: bool| reg.get(&(code.into(), class, ok)).copied().unwrap_or(0);
    assert_eq!([rget("K9", "SV", true), rget("K9", "SV", false)], [608, 0]);
    assert_eq!([rget("K9", "PP", true), rget("K9", "PP", false)], [604, 4]);
    assert_eq!([sum(&view, "PP", true), sum(&view, "PP", false)], [4_464, 8]);
    let vget = |code: &str, class: &str, ok: bool| view.get(&(code.into(), class, ok)).copied().unwrap_or(0);
    assert_eq!([vget("K2", "PP", false), vget("K3", "PP", false)], [4, 4]);
    assert_eq!([vget("S17", "SV", true), vget("S17", "SV", false)], [30, 12]);
    assert_eq!([vget("C", "INV", true), vget("C", "INV", false)], [489, 0]);
    assert_eq!([vget("KM", "INV", true), vget("M4", "INV", true)], [17, 42]);
    assert_eq!(rejected, 0, "the reference survey rejects no scene moment");
    assert_eq!(k11.len(), 2, "{k11:?}");
    assert!(k11.iter().all(|x| x.starts_with("f951cd7b") && x.ends_with("R11")), "{k11:?}");
    assert_eq!(asym, 0);
    assert_eq!(gate, 0, "bad rounds shown as nothing to change");
}

fn qa_golden(id: &str) -> Value {
    let p = PathBuf::from(std::env::var_os("HOME").unwrap()).join(format!(".vrf-coach/qa/TA-2b/golden/{id}.json"));
    serde_json::from_slice(&fs::read(p).expect("local QA dump from round_replay_proto.py --survey")).unwrap()
}

/// An import as the app keeps it: rows written, exports gone, compacted.
pub(crate) fn imported(id: &str) -> demo_coach_engine::Analysis {
    let mut a = scenes::tests::analysis(id);
    let cancel = CancelToken::default();
    let (_, timeline) = scenes::build_with_timeline(&mut a, &cancel).unwrap();
    super::build(&mut a, timeline.as_ref(), &cancel).unwrap();
    a.discard_export().unwrap();
    a.compact().unwrap();
    a
}

fn first_diff(a: &Value, b: &Value, path: &str) -> Option<String> {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            for k in x.keys().chain(y.keys()) {
                if let Some(d) = first_diff(&x.get(k).cloned().unwrap_or(Value::Null), &y.get(k).cloned().unwrap_or(Value::Null), &format!("{path}.{k}")) {
                    return Some(d);
                }
            }
            (x.len() != y.len()).then(|| format!("{path}: keys {:?} vs {:?}", x.keys().collect::<Vec<_>>(), y.keys().collect::<Vec<_>>()))
        }
        (Value::Array(x), Value::Array(y)) if x.len() == y.len() => {
            x.iter().zip(y).enumerate().find_map(|(i, (p, q))| first_diff(p, q, &format!("{path}[{i}]")))
        }
        _ => (a != b).then(|| format!("{path}: {} vs {}", canonical(a).chars().take(200).collect::<String>(), canonical(b).chars().take(200).collect::<String>())),
    }
}

/// Acceptance 10: the Rust reader's response equals the reference assembler's language-free response (13 matches x
/// both teams x every candidate, with and without the replay tracks), as values and as committed digests.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn reader_matches_the_reference() {
    use crate::coach::Team;
    let mut diffs = Vec::new();
    let (mut rounds, mut views) = (0, 0);
    for id in scenes::tests::ids() {
        let a = imported(&id);
        let qa = qa_golden(&id);
        let golden: Value = serde_json::from_slice(&fs::read(golden_dir().join(format!("{id}.json"))).unwrap()).unwrap();
        for team in [Team::Red, Team::Blue] {
            let name = team.name();
            let (resp, issues) = super::reader::assemble(&a, team, true).unwrap();
            assert!(issues.is_empty(), "{id} {name} {issues:?}");
            let (nt, _) = super::reader::assemble(&a, team, false).unwrap();
            for (got, want, what) in [(&resp, &qa["data"][name], "data"), (&nt, &qa["data_nt"][name], "data_nt")] {
                if let Some(d) = first_diff(got, want, "") {
                    diffs.push(format!("{id} {name} {what} {d}"));
                }
            }
            let mut head = resp.clone();
            head.as_object_mut().unwrap().remove("rounds");
            if Value::from(sha(&head)) != golden["teams"][name]["head"] {
                diffs.push(format!("{id} {name} head digest"));
            }
            for (rr, g) in items(&resp["rounds"]).iter().zip(items(&golden["teams"][name]["rows"])) {
                rounds += 1;
                views += items(&rr["views"]).iter().filter(|v| !v["p"].is_null()).count();
                if Value::from(sha(rr)) != g["resp"] {
                    diffs.push(format!("{id} {name} R{} resp digest", rr["r"]));
                }
            }
        }
    }
    fs::write(qa_dir().join("../app_reader.log"), format!("rounds {rounds} candidate views {views} diffs {}\n{}\n", diffs.len(), diffs.join("\n"))).unwrap();
    assert!(diffs.is_empty(), "{} differences: {:?}", diffs.len(), &diffs[..diffs.len().min(20)]);
    assert_eq!((rounds, views), (502, 746));
}

// ---- read states, broken rows, carried tests and rulings 7, 9, 10 on real rows ---------------------------------
use super::reader::{assemble, read};
use super::TeamCtx;
use crate::coach::Team;
use demo_coach_engine::{
    schematics::Kind,
    timeline::{CheckRow, Class, Tamper, RULES_V},
    Analysis,
};

fn rounds(resp: &Value) -> &[Value] {
    items(&resp["rounds"])
}

fn exec(a: &Analysis, sql: &str) {
    a.connection().execute_batch(sql).unwrap_or_else(|e| panic!("{sql}: {e}"));
}

fn stored_json(a: &Analysis, team: &str, r: i64) -> String {
    a.connection()
        .query_row(&format!("SELECT row_json FROM team_round_replay WHERE team = '{team}' AND round = {r}"), [], |x| x.get(0))
        .unwrap()
}

fn set_json(a: &Analysis, team: &str, r: i64, json: &str) {
    let json = json.replace('\'', "''");
    exec(a, &format!("UPDATE team_round_replay SET row_json = '{json}' WHERE team = '{team}' AND round = {r}"));
}

/// Acceptance 11 and the synthetic H1 read states / C1 on real response shapes, in the A.7 order: missing (no table,
/// no rows, duplicate agent, a requested round that does not exist), old version (a genuine v2 row, and a v2 row with
/// every other field malformed), unsupported map, not assessed, nothing to change, ok. Ruling 4 and carried test 2:
/// a row whose moment `kind` has the wrong JSON type reads as missing / broken_row for that round only.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn read_states_from_real_rows() {
    let mut a = imported("1c6279a5");
    let red = read(&a, Team::Red, None).unwrap();
    assert_eq!(red["read"], "ok");
    let mut seen = std::collections::BTreeSet::new();
    for x in rounds(&red) {
        let st = x["read"].as_str().unwrap();
        seen.insert(st.to_owned());
        let views = items(&x["views"]);
        match st {
            "ok" => assert!(!views.is_empty() && views.iter().all(|v| !v["p"].is_null() && v["read"] == "ok")),
            "nothing" | "not_assessed" => {
                assert_eq!(views.len(), 1);
                assert_eq!((views[0]["read"].as_str(), views[0]["st"].as_str()), (Some(st), Some("none")));
            }
            other => panic!("round state {other}"),
        }
    }
    assert_eq!(seen.into_iter().collect::<Vec<_>>(), ["not_assessed", "nothing", "ok"]);
    // a requested round: that round only; one that does not exist never falls back to R1
    let one = read(&a, Team::Red, Some(3)).unwrap();
    assert_eq!((one["read"].as_str(), rounds(&one).len(), &rounds(&one)[0]["r"]), (Some("ok"), 1, &json!(3)));
    for r in [0, 99] {
        assert_eq!(
            read(&a, Team::Red, Some(r)).unwrap(),
            json!({"v": 3, "read": "missing", "team": "Red", "rounds": [], "reason": "no_round"})
        );
    }
    // ruling 4 / carried test 2: a moment kind of the wrong JSON type, in a round with moments
    let target = rounds(&red).iter().find(|x| x["read"] == "ok").unwrap()["r"].as_i64().unwrap();
    let original = stored_json(&a, "Red", target);
    for bad in [json!([]), json!({"kind": "exec"})] {
        let mut row: Value = serde_json::from_str(&original).unwrap();
        row["moments"][0]["k"] = bad.clone();
        set_json(&a, "Red", target, &canonical(&row));
        let got = read(&a, Team::Red, None).unwrap();
        assert_eq!(got["read"], "ok", "{bad}");
        for (x, y) in rounds(&got).iter().zip(rounds(&red)) {
            if x["r"] == target {
                assert_eq!((x["read"].as_str(), x["reason"].as_str()), (Some("missing"), Some("broken_row")));
                assert!(items(&x["views"]).is_empty() && x.get("moments").is_none(), "the moment reaches nothing");
                assert_eq!((&x["side"], &x["won"], &x["score"]), (&y["side"], &y["won"], &y["score"]));
            } else {
                assert_eq!(x, y, "other rounds read normally");
            }
        }
        assert_eq!(read(&a, Team::Blue, None).unwrap()["read"], "ok");
    }
    set_json(&a, "Red", target, &original);
    assert_eq!(read(&a, Team::Red, None).unwrap(), red);
    // C1: the version is read first: a genuine v2 row, then a v2 row with every other field malformed
    for sql in [
        format!("UPDATE team_round_replay SET v = 2, rules_version = 'round-replay/7' WHERE team = 'Red' AND round = {target}"),
        format!("UPDATE team_round_replay SET v = 2, row_json = '{{not json', rules_version = NULL WHERE team = 'Red' AND round = {target}"),
    ] {
        exec(&a, &sql);
        assert_eq!(read(&a, Team::Red, None).unwrap(), json!({"v": 3, "read": "old_version", "team": "Red", "rounds": []}));
        assert_eq!(read(&a, Team::Red, Some(target)).unwrap()["read"], "old_version");
        assert_eq!(read(&a, Team::Blue, None).unwrap()["read"], "ok");
    }
    exec(&a, &format!("UPDATE team_round_replay SET v = 3, rules_version = '{RULES_V}' WHERE team = 'Red' AND round = {target}"));
    set_json(&a, "Red", target, &original);
    assert_eq!(read(&a, Team::Red, None).unwrap(), red);
    // unsupported map: the shipped reference does not know the map, or the import has no transform
    let map = a.report.scoreboard.match_info["map_codename"].clone();
    a.report.scoreboard.match_info["map_codename"] = json!("NotAMap");
    assert_eq!(read(&a, Team::Red, None).unwrap(), json!({"v": 3, "read": "unsupported_map", "team": "Red", "rounds": []}));
    a.report.scoreboard.match_info["map_codename"] = map;
    exec(&a, "CREATE TEMP TABLE keep AS SELECT * FROM replay_transform; DELETE FROM replay_transform");
    assert_eq!(read(&a, Team::Red, None).unwrap()["read"], "unsupported_map");
    exec(&a, "INSERT INTO replay_transform SELECT * FROM keep; DROP TABLE keep");
    // ruling 8: two players of one team on the same agent read as missing / duplicate_agent
    let reds: Vec<usize> = (0..a.report.scoreboard.players.len()).filter(|&i| a.report.scoreboard.players[i]["team"] == "Red").collect();
    let agent = a.report.scoreboard.players[reds[1]]["agent_en"].clone();
    a.report.scoreboard.players[reds[1]]["agent_en"] = a.report.scoreboard.players[reds[0]]["agent_en"].clone();
    assert_eq!(
        read(&a, Team::Red, None).unwrap(),
        json!({"v": 3, "read": "missing", "team": "Red", "rounds": [], "reason": "duplicate_agent"})
    );
    a.report.scoreboard.players[reds[1]]["agent_en"] = agent;
    assert_eq!(read(&a, Team::Red, None).unwrap(), red);
    // no rows, then no table
    exec(&a, "DELETE FROM team_round_replay WHERE team = 'Red'");
    assert_eq!(read(&a, Team::Red, None).unwrap()["reason"], "no_rows");
    assert_eq!(read(&a, Team::Blue, None).unwrap()["read"], "ok");
    exec(&a, "DROP TABLE team_round_replay");
    assert_eq!(
        read(&a, Team::Blue, None).unwrap(),
        json!({"v": 3, "read": "missing", "team": "Blue", "rounds": [], "reason": "no_table"})
    );
}

/// Every enemy marker of a response, as (team, round, principle, player state, marker).
fn markers(team: &str, resp: &Value) -> Vec<(String, i64, String, String, Value)> {
    let mut out = Vec::new();
    for x in rounds(resp) {
        for v in items(&x["views"]) {
            if let Some(en) = v["sim"]["enemies"].as_object() {
                for (ps, m) in en {
                    out.push((team.to_owned(), x["r"].as_i64().unwrap(), v["p"].as_str().unwrap_or_default().to_owned(), ps.clone(), m.clone()));
                }
            }
        }
    }
    out
}

/// Carried test 1 (TA-2a re-check 2): a retained frame with only half a position is no position. On 03a473ff one
/// frame keeps its alive flag and loses only `v`, then (the control) only `u`: the page reads, the marker that used
/// the frame is gone or moves to another whole sample, and no payload carries half a coordinate.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn a_half_position_frame_is_no_position() {
    let a = imported("03a473ff");
    let all: Vec<_> = [Team::Red, Team::Blue]
        .into_iter()
        .flat_map(|t| markers(t.name(), &read(&a, t, None).unwrap()))
        .collect();
    assert!(all.iter().all(|m| m.4[0].is_f64() && m.4[1].is_f64()));
    let (team, r, p, ps, m) = all.iter().find(|m| m.4[3] == "frame").expect("a frame marker").clone();
    let t = m[2].as_i64().unwrap();
    let team_e = if team == "Red" { Team::Red } else { Team::Blue };
    let at = format!("round_number = {} AND player_state = {ps} AND t = {t}", r - 1);
    let (u, v): (f64, f64) = a
        .connection()
        .query_row(&format!("SELECT u::DOUBLE, v::DOUBLE FROM replay_frames WHERE {at} AND alive"), [], |x| Ok((x.get(0)?, x.get(1)?)))
        .unwrap();
    for (col, keep) in [("v", v), ("u", u)] {
        exec(&a, &format!("UPDATE replay_frames SET {col} = NULL WHERE {at}"));
        let (resp, issues) = assemble(&a, team_e, true).unwrap();
        assert_eq!(resp["read"], "ok", "{col}");
        assert!(issues.is_empty(), "{issues:?}");
        let after = markers(&team, &resp);
        assert!(after.iter().all(|m| m.4[0].is_f64() && m.4[1].is_f64()), "half a coordinate in a payload");
        let same = after.iter().find(|x| x.1 == r && x.2 == p && x.3 == ps);
        assert!(same.is_none_or(|x| x.4[2] != json!(t)), "the half sample is not a position ({col})");
        exec(&a, &format!("UPDATE replay_frames SET {col} = {keep} WHERE {at}"));
    }
    assert_eq!(markers(&team, &read(&a, team_e, None).unwrap()), all.iter().filter(|x| x.0 == team).cloned().collect::<Vec<_>>());
}

/// Ruling 7: the killer marker is looked up by (t, killer, victim) and drawn only from exactly one row. At import S14
/// never draws a killer from a duplicated replay kill, and a marker whose lookup is not exactly one row fails KM and
/// the execute simulation falls back; at read time a duplicated retained row draws no marker (an issue, no guess).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn the_kill_marker_needs_exactly_one_row() {
    let mut a = scenes::tests::analysis("03a473ff");
    let input = scenes::input(&a.report).unwrap();
    let cancel = CancelToken::default();
    let (_, tl) = scenes::build_with_timeline(&mut a, &cancel).unwrap();
    let tl = tl.unwrap();
    let ctx = TeamCtx::new(&a.report, Team::Blue).unwrap().unwrap();
    let dto = ctx.dto(13).unwrap();
    let base = ctx.row(&tl, dto).unwrap();
    let view = |row: &super::RowOut| row.views.iter().find(|x| x.0 == "exec_smoke_and_flash").map(|x| (x.1, x.3.clone()));
    assert_eq!(view(&base), Some(("sim", None)));
    assert!(base.checks.contains(&("KM", Class::INV, true)));
    let sc = tl.scene("Blue", Kind::Exec, 13).unwrap();
    assert_eq!(sc.kill_marker_rows, Some(1));
    let sim = sc.built.as_ref().unwrap().sim.as_ref().unwrap();
    let k = tl.round(13).unwrap().kills.iter().find(|k| Some(k.id) == sim.enemy_kill).unwrap();
    let players = a.round_replay_players().unwrap();
    let ps = |l: &Option<String>| players.iter().find(|p| Some(&p.label) == l.as_ref()).unwrap().ps;
    let (killer, victim) = (ps(&k.killer), ps(&k.victim));
    // engine half: S14 never draws a killer from a duplicated kill; the scene's kill marker moves off that kill
    let tl2 = a.timeline_tampered(&input, 13, &[Tamper::DuplicateReplayKill { t: k.t, killer, victim }], &cancel).unwrap().unwrap();
    let b2 = tl2.scene("Blue", Kind::Exec, 13).unwrap().built.as_ref().unwrap();
    assert!(b2.marks.iter().all(|m| !(m.at == "kill" && m.t == k.t && m.ps == killer)), "no marker from a duplicated kill");
    assert_ne!(b2.sim.as_ref().unwrap().enemy_kill, Some(k.id));
    // Tauri half (the ruling 7 guard): a kill marker whose (t, killer, victim) lookup is not exactly one row fails KM
    // and the simulation falls back
    for rows in [0, 2] {
        let mut tl3 = tl.clone();
        let se = tl3.scenes.iter_mut().find(|s| s.team == "Blue" && s.kind == Kind::Exec && s.round == 13).unwrap();
        se.kill_marker_rows = Some(rows);
        let row3 = ctx.row(&tl3, dto).unwrap();
        assert_eq!(view(&row3), Some(("cue", Some("kill_marker".into()))), "{rows} rows: falls back to the timing cue");
        assert!(row3.checks.contains(&("KM", Class::INV, false)));
        assert!(items(&row3.row["chk"]["fail"]).contains(&json!("KM")));
    }
    // read time: the stored row names the marker; a second retained row of the same kill draws nothing
    super::build(&mut a, Some(&tl), &cancel).unwrap();
    a.discard_export().unwrap();
    a.compact().unwrap();
    let kill_marker = |resp: &Value| {
        markers("Blue", resp).into_iter().find(|m| m.1 == 13 && m.2 == "exec_smoke_and_flash" && m.3 == killer.to_string())
    };
    let (resp, issues) = assemble(&a, Team::Blue, true).unwrap();
    assert!(issues.is_empty());
    assert_eq!(kill_marker(&resp).unwrap().4[3], "kill");
    exec(&a, &format!("INSERT INTO replay_kills SELECT * FROM replay_kills WHERE round_number = 12 AND t = {} AND killer = {killer} AND victim = {victim}", k.t));
    let (resp, issues) = assemble(&a, Team::Blue, true).unwrap();
    assert_eq!(issues, ["kr 2"]);
    assert!(kill_marker(&resp).is_none());
}

/// Ruling 9: a trade unit whose TA-2a scene row is gone fails that view's check only (SC INV, why no_scene); the view
/// falls back by the existing rules and the rest of the match still has its rows. Ruling 10 (gap 5): the ghost cue's
/// own C row is written whether or not the cue is offered, so a mutation can fail it.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn a_missing_scene_and_a_failed_ghost_check_fall_back() {
    let (mut sc_done, mut c_done) = (false, false);
    for id in scenes::tests::ids() {
        let mut a = scenes::tests::analysis(&id);
        let (_, tl) = scenes::build_with_timeline(&mut a, &CancelToken::default()).unwrap();
        let tl = tl.unwrap();
        for anchor in [Team::Red, Team::Blue] {
            let ctx = TeamCtx::new(&a.report, anchor).unwrap().unwrap();
            for dto in ctx.rounds() {
                let row = ctx.row(&tl, dto).unwrap();
                let Some((st, cue)) = row.views.iter().find(|x| x.0 == "entry_trade_spacing").map(|x| (x.1, x.2)) else {
                    continue;
                };
                if !sc_done && (st == "sim" || cue == Some("ghost")) {
                    let mut tl2 = tl.clone();
                    let n = tl2.scenes.len();
                    tl2.scenes.retain(|s| !(s.team == ctx.team && s.kind == Kind::Trade && s.round == row.r));
                    assert_eq!(tl2.scenes.len(), n - 1);
                    let all = ctx.rounds().into_iter().map(|d| ctx.row(&tl2, d)).collect::<Result<Vec<_>, _>>().unwrap();
                    let row2 = all.iter().find(|x| x.r == row.r).unwrap();
                    let v2 = row2.views.iter().find(|x| x.0 == "entry_trade_spacing").unwrap();
                    assert_eq!(v2.3.as_deref(), Some("no_scene"), "{id} {} R{}", ctx.team, row.r);
                    assert_ne!(v2.1, "sim");
                    assert!(row2.checks.contains(&("SC", Class::INV, false)));
                    assert!(items(&row2.row["chk"]["fail"]).contains(&json!("SC")));
                    for (x, y) in all.iter().zip(ctx.rounds()) {
                        if x.r != row.r {
                            assert_eq!(x.row, ctx.row(&tl, y).unwrap().row, "other rounds unchanged");
                        }
                    }
                    sc_done = true;
                }
                if !c_done && cue == Some("ghost") {
                    assert!(row.checks.contains(&("C", Class::INV, true)));
                    let kid = tl.scene(ctx.team, Kind::Trade, row.r).unwrap().subject_kill.unwrap();
                    let mut tl2 = tl.clone();
                    let rt = tl2.rounds.iter_mut().find(|x| x.round == row.r).unwrap();
                    let e = rt.registry.events.iter_mut().find(|e| e.id == format!("untraded:{kid}")).unwrap();
                    e.rows.push(CheckRow { code: "K5", class: Class::SV, ok: false });
                    let row2 = ctx.row(&tl2, dto).unwrap();
                    let v2 = row2.views.iter().find(|x| x.0 == "entry_trade_spacing").unwrap();
                    assert_ne!(v2.2, Some("ghost"));
                    assert!(row2.checks.contains(&("C", Class::INV, false)), "the C row fails");
                    assert!(items(&row2.row["chk"]["fail"]).contains(&json!("C")));
                    c_done = true;
                }
            }
        }
        if sc_done && c_done {
            break;
        }
    }
    assert!(sc_done && c_done);
}

/// Acceptance 10's mutation (A.6): with the TA-2a draw data gone from the old path the reader no longer matches the
/// reference. Acceptance 13: no account (full, de-hyphenated, 8-character prefix / suffix) and no position in the
/// stored rows of the 13 matches.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn reader_mutation_and_privacy() {
    let a = imported("03a473ff");
    let qa = qa_golden("03a473ff");
    let (resp, _) = assemble(&a, Team::Blue, true).unwrap();
    assert!(first_diff(&resp, &qa["data"]["Blue"], "").is_none());
    exec(&a, "DELETE FROM team_schematics");
    let (resp, _) = assemble(&a, Team::Blue, true).unwrap();
    let diff = first_diff(&resp, &qa["data"]["Blue"], "").expect("the mutation must fail the parity check");
    fs::write(qa_dir().join("../app_reader_mutation.log"), format!("after DELETE FROM team_schematics: {diff}\n")).unwrap();
    let mut floats = 0;
    for id in scenes::tests::ids() {
        let a = imported(&id);
        let mut table = String::new();
        for team in ["Red", "Blue"] {
            let demo_coach_engine::timeline::StoredRows::Rows(rows) = a.round_replay_rows(team).unwrap() else { panic!("table") };
            for x in rows {
                let row: Value = serde_json::from_str(x.json.as_deref().unwrap()).unwrap();
                no_position(&row, None, &mut floats);
                table.push_str(x.json.as_deref().unwrap());
            }
        }
        let table = table.to_lowercase();
        assert_eq!(a.identities.len(), 10);
        for player in &a.identities {
            let id = player.account.local_settings_value().to_lowercase();
            let plain = id.replace('-', "");
            for form in [&id[..], &plain, &plain[..8], &plain[plain.len() - 8..]] {
                assert!(!table.contains(form), "account in the table");
            }
        }
    }
    assert!(floats > 0);
}

/// No position key, and no number with the precision of a map position, anywhere in a stored row. The only keys
/// called `v` are versions: the row's (3) and a rotate script's own (1).
fn no_position(v: &Value, parent: Option<&str>, floats: &mut usize) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                assert!(!["u", "x", "y", "uv", "xy", "pos"].contains(&k.as_str()), "position key {k}");
                if k == "v" {
                    let version = match parent {
                        None => x == &json!(3),
                        Some("script") => x == &json!(1),
                        Some(_) => false,
                    };
                    assert!(version, "only versions are called v ({parent:?}: {x})");
                }
                no_position(x, Some(k), floats);
            }
        }
        Value::Array(a) => a.iter().for_each(|x| no_position(x, Some("[]"), floats)),
        Value::Number(n) if n.is_f64() => {
            *floats += 1;
            let s = n.to_string();
            let decimals = s.split_once('.').map_or(0, |(_, d)| d.len());
            assert!(decimals <= 3, "a number with a position's precision: {s}");
        }
        _ => {}
    }
}

/// H2 (carried from AI2-9b-recheck): zero witnesses are AV or failed, never a pass. Every drawn retake scene of the 13
/// matches whose actual moments hold no death has no S13 death SV row, only an unavailable AV row (the two retake
/// scenes that passed S13's death SV with nothing to check); the same for arrivals.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn h2_zero_witnesses_never_pass() {
    let (mut drawn, mut no_death, mut no_arrival, mut no_script) = (0, 0, 0, 0);
    for id in scenes::tests::ids() {
        let mut a = scenes::tests::analysis(&id);
        scenes::build_with_timeline(&mut a, &CancelToken::default()).unwrap();
        let mut st = a
            .connection()
            .prepare("SELECT team, round, script, checks FROM team_schematics WHERE status = 'drawn' AND kind = 'retake' ORDER BY team, round")
            .unwrap();
        let rows: Vec<(String, i64, Option<String>, String)> = st
            .query_map([], |x| Ok((x.get(0)?, x.get(1)?, x.get(2)?, x.get(3)?)))
            .unwrap()
            .map(Result::unwrap)
            .collect();
        for (team, r, script, checks) in rows {
            drawn += 1;
            let checks: Value = serde_json::from_str(&checks).unwrap();
            let s13 = |target: &str| -> Vec<(String, String)> {
                items(&checks)
                    .iter()
                    .filter(|c| c[0] == "S13" && c[1] == target)
                    .map(|c| (c[2].as_str().unwrap().to_owned(), c[3].as_str().unwrap().to_owned()))
                    .collect()
            };
            let script: Value = script.as_deref().map_or(Value::Null, |s| serde_json::from_str(s).unwrap());
            if script.is_null() {
                no_script += 1;
                continue;
            }
            let count = |kinds: &[&str]| {
                items(&script["actual"]["moments"]).iter().filter(|m| kinds.iter().any(|k| m["kind"] == *k)).count()
            };
            let at = format!("{id} {team} R{r}");
            if count(&["death", "anchor_death"]) == 0 {
                no_death += 1;
                assert_eq!(s13("death"), [("AV".to_owned(), "unavailable".to_owned())], "{at}");
            }
            if count(&["arrival"]) == 0 {
                no_arrival += 1;
                assert!(s13("arrival").iter().all(|(class, result)| class != "SV" || result != "pass"), "{at}");
            }
        }
    }
    let log = format!(
        "drawn retake scenes: {drawn}; with a script: {}; no death in the actual moments: {no_death} (S13 death AV, \
         never a pass); no arrival: {no_arrival} (no passing arrival SV)\n",
        drawn - no_script
    );
    fs::write(qa_dir().join("../app_h2.log"), &log).unwrap();
    assert!(no_death > 0, "the case the carried test is about");
}

/// L1 measurement (the AI2-1 paired method; not an assertion): imports the 13 local replays the way `Service::run`
/// does, two at a time, with `RR_MEASURE` = `none` (no TA-2a, no round replay), `scenes` (TA-2a only) or `replay`
/// (both), and prints per match the DuckDB bytes after compaction, the import and step times, the stored bytes of
/// both tables, and the process RSS with all 13 held. Run each mode in its own process, alternating.
#[test]
#[ignore = "measurement; needs VRF_COACH_REPLAYS, VRFKIT_BIN and RR_MEASURE"]
/// `RR_MEASURE`: none / scenes / replay (the app before TD-2) / levels (the app's import with the TD-2 step).
fn measure_import() {
    use demo_coach_engine::{analyze, CliExporter, Options};
    use std::{collections::BTreeMap, process::Command, sync::Mutex, time::Instant};
    let mode = std::env::var("RR_MEASURE").unwrap();
    assert!(["none", "scenes", "replay", "levels"].contains(&mode.as_str()));
    let goldens = crate::coach::scenes::tests::ids();
    let files = crate::coach::scenes::tests::golden_replay_files(
        Path::new(&std::env::var("VRF_COACH_REPLAYS").unwrap()),
        &goldens,
    );
    assert_eq!(files.len(), 13);
    let tool = PathBuf::from(std::env::var("VRFKIT_BIN").unwrap());
    let queue = Mutex::new(files.into_iter().rev().collect::<Vec<_>>());
    let done = Mutex::new(BTreeMap::new());
    std::thread::scope(|s| {
        for _ in 0..2 {
            s.spawn(|| loop {
                let Some(file) = queue.lock().unwrap().pop() else { return };
                let id = file.file_name().unwrap().to_str().unwrap()[..8].to_owned();
                let cancel = CancelToken::default();
                let t = Instant::now();
                let mut a =
                    analyze(&file, &CliExporter { vrfkit: tool.clone() }, &Options::default(), &|_| {}, &cancel).unwrap();
                let (mut scenes_s, mut replay_s, mut levels_s) = (0.0, 0.0, 0.0);
                if mode != "none" {
                    let t = Instant::now();
                    let (_, tl) = scenes::build_with_timeline(&mut a, &cancel).unwrap();
                    scenes_s = t.elapsed().as_secs_f64();
                    if mode == "replay" || mode == "levels" {
                        let t = Instant::now();
                        super::build(&mut a, tl.as_ref(), &cancel).unwrap();
                        replay_s = t.elapsed().as_secs_f64();
                    }
                    if mode == "levels" {
                        let t = Instant::now();
                        a.build_levels(&cancel).unwrap();
                        levels_s = t.elapsed().as_secs_f64();
                    }
                }
                a.discard_export().unwrap();
                a.compact().unwrap();
                let total = t.elapsed().as_secs_f64();
                done.lock().unwrap().insert(id, (a, total, scenes_s, replay_s, levels_s));
            });
        }
    });
    let done = done.into_inner().unwrap();
    std::thread::sleep(std::time::Duration::from_secs(2));
    let pid = std::process::id().to_string();
    let run = |c: &str, args: &[&str]| String::from_utf8_lossy(&Command::new(c).args(args).output().unwrap().stdout).into_owned();
    let heap = run("heap", &["-s", "-z", &pid]);
    let heap = heap.lines().find(|l| l.contains("All zones")).unwrap_or("").trim().to_owned();
    println!("MODE {mode} RSS {} FOOT {} HEAP {heap}", run("ps", &["-o", "rss=", "-p", &pid]).trim(),
        run("footprint", &[&pid]).lines().find(|l| l.contains("Footprint")).unwrap_or("").trim());
    let one = |a: &demo_coach_engine::Analysis, sql: &str| -> i64 {
        a.connection().query_row(sql, [], |x| x.get::<_, Option<i64>>(0)).unwrap_or(None).unwrap_or(0)
    };
    for (id, (a, total, scenes_s, replay_s, levels_s)) in &done {
        let memory = one(a, "SELECT sum(memory_usage_bytes)::BIGINT FROM duckdb_memory()");
        let (ts, rr, rr_rows) = if mode == "none" {
            (0, 0, 0)
        } else {
            let (ts, rr) = a.stored_json_bytes().unwrap();
            if mode == "replay" || mode == "levels" {
                (ts, rr,
                 one(a, "SELECT count(*)::BIGINT FROM team_round_replay"))
            } else {
                (ts, 0, 0)
            }
        };
        let lv = if mode == "levels" { a.levels_bytes().unwrap() } else { 0 };
        println!("MATCH {id} duckdb {memory} import {total:.3} scenes {scenes_s:.3} replay {replay_s:.3} levels {levels_s:.3} ts_bytes {ts} rr_bytes {rr} rr_rows {rr_rows} lv_bytes {lv}");
    }
}

/// L2 and M3 (carried): the stored rows of the 13 matches hold no field outside what C.0 lists (the moment manifest,
/// the per-principle text facts, `rt`, `rotate`, `cd`, `sm`, the script), and every claimed absence carries what the
/// copy must name: the site or lane, the window's anchor and the recorded counted effects (empty and populated windows,
/// utility flags true / false / unknown). The only "utility" reason code, `no_util_change`, needs a false flag.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn l2_m3_stored_fields() {
    use std::collections::BTreeMap;
    let keys = |v: &Value| -> Vec<String> { v.as_object().map(|m| m.keys().cloned().collect()).unwrap_or_default() };
    let within = |v: &Value, allowed: &[&str], at: &str| {
        for k in keys(v) {
            assert!(allowed.contains(&k.as_str()), "{at}: field {k} is not in C.0");
        }
    };
    let text_facts = |p: &str| -> &'static [&'static str] {
        match p {
            "entry_trade_spacing" => &["d", "trader", "gain_m", "back_s"],
            "exec_chain_tight" => &["support_last_s"],
            "retake_together" => &["alive", "arrivals", "first_alone", "util_before"],
            "econ_buy_together" => &["buy"],
            "def_setup_cover" => &["lanes"],
            "entry_not_dry" => &["site"],
            _ => &[],
        }
    };
    let mut n: BTreeMap<String, usize> = BTreeMap::new();
    let mut count = |what: String| *n.entry(what).or_default() += 1;
    for id in scenes::tests::ids() {
        let a = imported(&id);
        for team in ["Red", "Blue"] {
            let demo_coach_engine::timeline::StoredRows::Rows(rows) = a.round_replay_rows(team).unwrap() else { panic!("table") };
            for x in rows {
                let row: Value = serde_json::from_str(x.json.as_deref().unwrap()).unwrap();
                let at = format!("{id} {team} R{}", row["r"]);
                within(&row, &["chk", "clk", "moments", "r", "sel", "state", "team", "v", "views"], &at);
                within(&row["chk"], &["fail", "n"], &at);
                for m in items(&row["moments"]) {
                    let k = m["k"].as_str().unwrap();
                    within(m, &["a", "c", "f", "id", "k", "sp", "t"], &at);
                    within(&m["f"], super::moments::manifest(k), &format!("{at} {k}"));
                    let f = &m["f"];
                    match k {
                        "exec" => {
                            assert!(f["site"].is_string() && f["kinds"].is_array(), "{at} exec");
                            count(format!("M3 exec window kinds {}", if items(&f["kinds"]).is_empty() { "empty" } else { "populated" }));
                        }
                        "entry" if f.get("dry").is_some() => {
                            assert!(f["site"].is_string(), "{at} entry");
                            assert_eq!(f.get("merged").is_some(), f.get("kinds").is_some(), "{at} entry kinds");
                            count(format!("M3 entry dry {}", f["dry"]));
                        }
                        "left_early" => {
                            assert!(f["util"].is_boolean() && f["to"].is_string() && f["seen"].is_i64(), "{at} left_early");
                            count(format!("M3 left_early util {}", f["util"]));
                        }
                        "arrival" => {
                            assert!(f["site"].is_string() && f["util_before"].is_boolean(), "{at} arrival");
                            count(format!("M3 arrival util_before {}", f["util_before"]));
                        }
                        "setup15" => assert!(!items(&f["lanes"]).is_empty(), "{at} setup15"),
                        "first_blood" | "untraded" if f.get("mate_m").is_some() => count("M3 verified mate distance".into()),
                        _ => {}
                    }
                }
                for v in items(&row["views"]) {
                    let p = v["p"].as_str().unwrap();
                    let at = format!("{at} {p}");
                    within(v, &["anchor", "cd", "cue", "f", "links", "p", "rotate", "rt", "scene", "script", "sel", "sm", "src", "st", "why"], &at);
                    within(&v["f"], text_facts(p), &at);
                    within(&v["cd"], &["band", "clamped", "el", "entrant", "entry", "missing", "ring", "star", "star_to", "t", "to"], &at);
                    within(&v["rt"], &["anchors", "first_alone", "util_before"], &at);
                    within(&v["rotate"], &["arr", "exec", "from", "left", "seen", "site", "to", "who"], &at);
                    within(&v["sm"], &["et", "kr", "sn", "obj", "ov"], &at);
                    within(&v["sm"]["obj"], &["plant", "plant_t"], &at);
                    within(&v["script"], &["actual", "checks", "sim", "sim_unavailable", "v"], &at);
                    for sm in items(&v["script"]["sim"]["moments"]) {
                        within(&sm["f"], &["from", "site"], &at);
                    }
                    if !items(&v["cd"]["missing"]).is_empty() {
                        assert!(v["cd"]["band"].is_array() && v["cd"]["entry"].is_i64(), "{at}: a missing effect names its window");
                        count("M3 cue missing effects with their window".into());
                    }
                    if p == "retake_together" {
                        let flag = v["f"]["util_before"].clone();
                        assert!(flag.is_boolean() || flag.is_null(), "{at}");
                        count(format!("M3 retake util_before {flag}"));
                        if v["why"] == "no_util_change" {
                            assert_eq!((flag, v["rt"]["util_before"].clone()), (json!(false), json!(false)), "{at}");
                        }
                    }
                    if v["why"] == "no_util_change" {
                        assert_eq!(p, "retake_together", "{at}");
                        count("M3 no_util_change with a false utility flag".into());
                    }
                }
            }
        }
    }
    let log: String = n.iter().map(|(k, v)| format!("{k}: {v}\n")).collect();
    fs::write(qa_dir().join("../app_l2_m3.log"), &log).unwrap();
    assert_eq!(n.get("M3 no_util_change with a false utility flag"), Some(&10));
    for both in ["M3 exec window kinds", "M3 arrival util_before", "M3 left_early util"] {
        assert!(n.keys().filter(|k| k.starts_with(both)).count() >= 2, "{both}: both sides seen");
    }
}

// ---- TA-2b fix round 1: Sol's review findings F1-F5 (research/ai2/TA-2b-review.md) on real rows ----------------
fn fix1_dir() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TA-2b/fix1")
}

/// One view of one round of a team response.
fn view_of(resp: &Value, r: i64, p: &str) -> Value {
    rounds(resp)
        .iter()
        .find(|x| x["r"] == r)
        .and_then(|x| items(&x["views"]).iter().find(|v| v["p"] == p))
        .cloned()
        .unwrap_or_else(|| panic!("R{r} {p}"))
}

/// The number of enemy markers in every simulation payload of a response.
fn any_enemy(resp: &Value) -> usize {
    rounds(resp)
        .iter()
        .flat_map(|x| items(&x["views"]))
        .filter_map(|v| v["sim"]["enemies"].as_object())
        .map(|m| m.len())
        .sum()
}

/// F1: every retake fact taken from the arrivals (the people, the times, the order, first_alone) is stored only
/// while its `arrival:n` claim (with the plant) holds in this view. On 4a1fad2d Blue R10 the first arriver's frames in
/// [t - 1 s, t + 1.2 s] are dropped: K8 SV fails on arrival:1, the retake simulation goes, the TA-1 candidate stays
/// as text with fewer facts. The same with the second arriver: arrival:1 still holds but its facts that need the
/// second arrival (first_alone, the death, the second time) and the list go.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn retake_facts_need_their_arrival_claims() {
    let a = scenes::tests::analysis("4a1fad2d");
    let input = scenes::input(&a.report).unwrap();
    let cancel = CancelToken::default();
    let ctx = TeamCtx::new(&a.report, Team::Blue).unwrap().unwrap();
    let dto = ctx.dto(10).unwrap();
    let p = "retake_together";
    let view = |row: &Value| items(&row["views"]).iter().find(|v| v["p"] == p).cloned();
    let base_tl = a.timeline_tampered(&input, 10, &[], &cancel).unwrap().unwrap();
    let base = ctx.row(&base_tl, dto).unwrap();
    let bv = view(&base.row).unwrap();
    assert_eq!(bv["st"], "sim");
    let players = a.round_replay_players().unwrap();
    let reg0 = &base_tl.round(10).unwrap().registry;
    let mut log = Vec::new();
    for n in [1, 2] {
        let e = reg0.get(&format!("arrival:{n}")).unwrap_or_else(|| panic!("arrival:{n}"));
        let who = e.actors[0].clone();
        let ps = players.iter().find(|x| x.label == who).unwrap().ps;
        let tl = a
            .timeline_tampered(&input, 10, &[Tamper::DropFramesIn { ps, t0: e.t - 1000, t1: e.t + 1200 }], &cancel)
            .unwrap()
            .unwrap();
        let reg = &tl.round(10).unwrap().registry;
        assert!(!reg.ok(&format!("arrival:{n}")) && (n == 1 || reg.ok("arrival:1")), "K8 SV fails on arrival:{n} only");
        let out = ctx.row(&tl, dto).unwrap();
        let vw = view(&out.row).expect("the TA-1 candidate stays");
        let (f, rt) = (&vw["f"], &vw["rt"]);
        let named = canonical(f).contains(&format!("\"{who}\""));
        let m1 = items(&out.row["moments"]).iter().find(|m| m["k"] == "arrival").cloned();
        let m1f = m1.as_ref().map(|m| canonical(&m["f"]));
        let line = format!(
            "F1 4a1fad2d Blue R10 arrival:{n} rejected: state {} why {} f {} (names the arriver {named}) rt.first_alone {} arrival moment f {}",
            vw["st"], vw["why"], canonical(f), rt["first_alone"], m1f.as_deref().unwrap_or("-")
        );
        println!("{line}");
        log.push(line);
        if n == 1 {
            assert_eq!(vw["st"], "text", "the simulation goes, the candidate stays as text");
        }
        assert!(f.get("arrivals").is_none() && f.get("first_alone").is_none() && !named, "{f}");
        assert!(f["alive"].is_i64() && f.get("util_before").is_some(), "the facts not from the arrivals stay: {f}");
        assert!(rt["first_alone"].is_null(), "rt.first_alone {}", rt["first_alone"]);
        for m in items(&out.row["moments"]).iter().filter(|m| m["k"] == "arrival") {
            for k in ["first_alone", "died", "second"] {
                assert!(m["f"].get(k).is_none(), "arrival moment {k}: {}", m["f"]);
            }
        }
    }
    fs::create_dir_all(fix1_dir()).unwrap();
    fs::write(fix1_dir().join("f1.log"), log.join("\n") + "\n").unwrap();
}

/// F2 (ruling 7 end to end): the reader counts replay_kills rows on the identity triple (t, killer, victim) before
/// it looks at positions. Not exactly one row, or one row without the killer's position: no killer marker and the
/// view takes its static fallback (`fb`, no `sim`). On 03a473ff Blue R13 (execute simulation) after import and
/// compaction: a full second row, a second row without `killer_v`, and the only row without `killer_u`.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn a_kill_marker_lookup_counts_the_identity_triple_first() {
    let a = imported("03a473ff");
    let (team, r, p) = (Team::Blue, 13, "exec_smoke_and_flash");
    let good = read(&a, team, Some(r)).unwrap();
    let base = view_of(&good, r, p);
    assert_eq!((base["st"].as_str(), base["static"].is_object(), base.get("fb")), (Some("sim"), true, None));
    let kr = base["sm"]["kr"].as_array().unwrap().clone();
    let killer = a.round_replay_players().unwrap().into_iter().find(|x| kr[0] == x.label).unwrap().ps;
    let t = kr[1].as_i64().unwrap();
    let has_kr = |v: &Value| v["sim"]["enemies"][killer.to_string()][3] == "kill";
    assert!(has_kr(&base));
    let kt = format!("round_number = {} AND t = {t} AND killer = {killer}", r - 1);
    let last = format!("rowid = (SELECT max(rowid) FROM replay_kills WHERE {kt})");
    let ku: f64 = a.connection().query_row(&format!("SELECT killer_u::DOUBLE FROM replay_kills WHERE {kt}"), [], |x| x.get(0)).unwrap();
    let mut log = Vec::new();
    for case in ["duplicate row", "duplicate row without killer_v", "only row without killer_u"] {
        match case {
            "duplicate row" => exec(&a, &format!("INSERT INTO replay_kills SELECT * FROM replay_kills WHERE {kt}")),
            "duplicate row without killer_v" => {
                exec(&a, &format!("INSERT INTO replay_kills SELECT * FROM replay_kills WHERE {kt}"));
                exec(&a, &format!("UPDATE replay_kills SET killer_v = NULL WHERE {last}"));
            }
            _ => exec(&a, &format!("UPDATE replay_kills SET killer_u = NULL WHERE {kt}")),
        }
        let got = read(&a, team, Some(r)).unwrap();
        let (round, v) = (&rounds(&got)[0], view_of(&got, r, p));
        let line = format!(
            "F2 03a473ff Blue R13 {case}: round read {} tracks {}, view st {} fb {} sim {} killer marker {} static {}",
            round["read"], round["tracks"], v["st"], v["fb"], if v["sim"].is_null() { "none" } else { "drawn" }, has_kr(&v), v["static"].is_object()
        );
        println!("{line}");
        log.push(line);
        assert_eq!((got["read"].as_str(), round["read"].as_str(), round["tracks"].as_bool()), (Some("ok"), Some("ok"), Some(true)));
        assert_eq!(v["fb"], "kill_marker", "{case}: the candidate takes its fallback");
        assert!(v["sim"].is_null() && !has_kr(&v), "{case}: no killer marker, no simulation");
        assert_eq!(v["static"], base["static"], "{case}: the static fallback is the scene's");
        for (x, y) in items(&round["views"]).iter().zip(items(&rounds(&good)[0]["views"])) {
            if x["p"] != p {
                assert_eq!(x, y, "{case}: another view of the round is unchanged");
            }
        }
        match case {
            "only row without killer_u" => exec(&a, &format!("UPDATE replay_kills SET killer_u = {ku} WHERE {kt}")),
            _ => exec(&a, &format!("DELETE FROM replay_kills WHERE {last}")),
        }
    }
    assert_eq!(read(&a, team, Some(r)).unwrap(), good, "restored");
    fs::create_dir_all(fix1_dir()).unwrap();
    fs::write(fix1_dir().join("f2.log"), log.join("\n") + "\n").unwrap();
}

/// F3: missing replay tracks give the static fallback with a reason, never an error, through the production read
/// path (`read`). On 03a473ff Blue: every replay frame of round 13 deleted (round index and kills kept), then the
/// frame table dropped. The views of a round without tracks are the reference's no-tracks views (static elements
/// unchanged, no opponent marker).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn missing_tracks_give_the_static_fallback() {
    let id = "03a473ff";
    let a = imported(id);
    let team = Team::Blue;
    let good = read(&a, team, None).unwrap();
    let nt = qa_golden(id)["data_nt"]["Blue"].clone();
    let mut log = Vec::new();
    for case in ["round 13 has no frames", "no frame table"] {
        match case {
            "round 13 has no frames" => exec(&a, "DELETE FROM replay_frames WHERE round_number = 12"),
            _ => exec(&a, "DROP TABLE replay_frames"),
        }
        let got = read(&a, team, None);
        let line = match &got {
            Ok(got) => {
                let r13 = rounds(got).iter().find(|x| x["r"] == 13).unwrap();
                let sims = items(&r13["views"]).iter().filter(|v| v["st"] == "sim").count();
                let statics = items(&r13["views"]).iter().filter(|v| v["static"].is_object()).count();
                format!(
                    "F3 03a473ff Blue {case}: read {}, R13 tracks {} reason {}, views {} (sim {sims}, static {statics}), opponent markers in the response {}",
                    got["read"], r13["tracks"], r13["tracks_why"], items(&r13["views"]).len(), any_enemy(got)
                )
            }
            Err(e) => format!("F3 03a473ff Blue {case}: reader error {e:?}"),
        };
        println!("{line}");
        log.push(line);
        let got = got.expect("never an error");
        assert_eq!(got["read"], "ok");
        let want_why = if case == "no frame table" { "no_table" } else { "no_frames" };
        for (x, y) in rounds(&got).iter().zip(rounds(&good)) {
            if case == "no frame table" || x["r"] == 13 {
                assert_eq!((x["tracks"].as_bool(), x["tracks_why"].as_str()), (Some(false), Some(want_why)), "R{}", x["r"]);
                let ntr = items(&nt["rounds"]).iter().find(|z| z["r"] == x["r"]).unwrap();
                assert_eq!(x["views"], ntr["views"], "R{}: the reference's no-tracks views", x["r"]);
                for (vx, vy) in items(&x["views"]).iter().zip(items(&y["views"])) {
                    assert_eq!(vx["static"], vy["static"], "R{} static unchanged", x["r"]);
                }
            } else {
                assert_eq!(x, y, "R{}: another round is unchanged", x["r"]);
            }
        }
        if case == "no frame table" {
            assert_eq!(any_enemy(&got), 0, "no opponent marker without tracks");
        } else {
            let r13 = rounds(&got).iter().find(|x| x["r"] == 13).unwrap();
            assert!(items(&r13["views"]).iter().all(|v| v["sim"]["enemies"].as_object().is_none_or(|m| m.is_empty())));
        }
    }
    fs::create_dir_all(fix1_dir()).unwrap();
    fs::write(fix1_dir().join("f3.log"), log.join("\n") + "\n").unwrap();
}

/// F4: before the reader returns a simulation, every kept frame the script plays for an edited player (the hold
/// frame through the frame at `until`) is alive with both coordinates; otherwise the view takes its static fallback
/// (`fb`, no `sim`). On 03a473ff Blue R13 (execute simulation): `v`, then `u`, cleared at the hold frame; `v` at a
/// frame between hold and until; `v` at the until frame.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn a_simulation_needs_whole_kept_frames() {
    let a = imported("03a473ff");
    let (team, r, p) = (Team::Blue, 13, "exec_smoke_and_flash");
    let good = read(&a, team, Some(r)).unwrap();
    let base = view_of(&good, r, p);
    assert_eq!(base["st"], "sim");
    let (actor, edit) = base["sim"]["edits"].as_object().unwrap().iter().next().map(|(k, v)| (k.clone(), v.clone())).unwrap();
    let (hold, until) = (edit["hold"].as_i64().unwrap(), edit["until"].as_i64().unwrap());
    let at = |t: i64| format!("round_number = {} AND player_state = {actor} AND t = {t}", r - 1);
    let mid: Option<i64> = a
        .connection()
        .query_row(
            &format!("SELECT min(t) FROM replay_frames WHERE round_number = {} AND player_state = {actor} AND t > {hold} AND t < {until}", r - 1),
            [],
            |x| x.get(0),
        )
        .unwrap();
    let mut cases = vec![("v", hold, "hold"), ("u", hold, "hold")];
    if let Some(m) = mid {
        cases.push(("v", m, "between hold and until"));
    }
    if until != hold {
        cases.push(("v", until, "until"));
    }
    let mut log = Vec::new();
    for (col, t, what) in cases {
        let keep: f64 = a
            .connection()
            .query_row(&format!("SELECT {col}::DOUBLE FROM replay_frames WHERE {} AND alive", at(t)), [], |x| x.get(0))
            .unwrap();
        exec(&a, &format!("UPDATE replay_frames SET {col} = NULL WHERE {}", at(t)));
        let got = read(&a, team, Some(r)).unwrap();
        let v = view_of(&got, r, p);
        let line = format!(
            "F4 03a473ff Blue R13 {col} cleared at the {what} frame: round read {}, view st {} fb {} sim {} static {}",
            rounds(&got)[0]["read"], v["st"], v["fb"], if v["sim"].is_null() { "none" } else if v["sim"] == base["sim"] { "identical" } else { "changed" }, v["static"].is_object()
        );
        println!("{line}");
        log.push(line);
        assert_eq!(rounds(&got)[0]["read"], "ok");
        assert_eq!(v["fb"], "no_position", "{col} at {what}: the candidate takes its fallback");
        assert!(v["sim"].is_null(), "{col} at {what}: no simulation from half a frame");
        assert_eq!(v["static"], base["static"]);
        exec(&a, &format!("UPDATE replay_frames SET {col} = {keep} WHERE {}", at(t)));
    }
    assert_eq!(read(&a, team, Some(r)).unwrap(), good, "restored");
    fs::create_dir_all(fix1_dir()).unwrap();
    fs::write(fix1_dir().join("f4.log"), log.join("\n") + "\n").unwrap();
}

/// F5 (ruling 4): the reader type-checks the nested fields it reads, by moment kind and by view: a moment's facts
/// against its kind's manifest, a view's text facts against its principle, `rt`, `rotate` and the rotate script. A
/// wrong type reads as missing / broken_row for that round only. On 03a473ff (both teams): Sol's case (an execute
/// or entry moment's `f.site` = []) and one case per other field family.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn nested_fields_of_the_wrong_type_are_a_broken_row() {
    let a = imported("03a473ff");
    type Pick = fn(&Value) -> Option<Box<dyn Fn(&mut Value)>>;
    fn moment(row: &Value, want: impl Fn(&Value) -> bool) -> Option<usize> {
        items(&row["moments"]).iter().position(want)
    }
    fn view(row: &Value, want: impl Fn(&Value) -> bool) -> Option<usize> {
        items(&row["views"]).iter().position(want)
    }
    let cases: Vec<(&str, Pick)> = vec![
        ("exec/entry moment f.site = []", |row| {
            let i = moment(row, |m| (m["k"] == "exec" || m["k"] == "entry") && m["f"]["site"].is_string())?;
            Some(Box::new(move |row: &mut Value| row["moments"][i]["f"]["site"] = json!([])))
        }),
        ("exec moment f.kinds = \"smoke\"", |row| {
            let i = moment(row, |m| m["k"] == "exec" && m["f"]["kinds"].is_array())?;
            Some(Box::new(move |row: &mut Value| row["moments"][i]["f"]["kinds"] = json!("smoke")))
        }),
        ("first_blood moment f.ours = 1", |row| {
            let i = moment(row, |m| m["k"] == "first_blood" && m["f"]["ours"].is_boolean())?;
            Some(Box::new(move |row: &mut Value| row["moments"][i]["f"]["ours"] = json!(1)))
        }),
        ("moment f with a field outside its manifest", |row| {
            let i = moment(row, |m| m["f"].is_object())?;
            Some(Box::new(move |row: &mut Value| row["moments"][i]["f"]["extra"] = json!(1)))
        }),
        ("view text fact of the wrong type", |row| {
            let i = view(row, |v| v["f"].as_object().is_some_and(|f| !f.is_empty()))?;
            Some(Box::new(move |row: &mut Value| {
                let k = row["views"][i]["f"].as_object().unwrap().keys().next().unwrap().clone();
                row["views"][i]["f"][k] = json!([[]]);
            }))
        }),
        ("rt.anchors = \"2\"", |row| {
            let i = view(row, |v| v["rt"].is_object())?;
            Some(Box::new(move |row: &mut Value| row["views"][i]["rt"]["anchors"] = json!("2")))
        }),
        ("rotate.left = \"1:23\"", |row| {
            let i = view(row, |v| v["rotate"].is_object())?;
            Some(Box::new(move |row: &mut Value| row["views"][i]["rotate"]["left"] = json!("1:23")))
        }),
        ("rotate script sim.edits[0].hold = []", |row| {
            let i = view(row, |v| v["src"] == "rotate")?;
            Some(Box::new(move |row: &mut Value| row["views"][i]["script"]["sim"]["edits"][0]["hold"] = json!([])))
        }),
        ("rotate script sim.t1 = \"x\"", |row| {
            let i = view(row, |v| v["src"] == "rotate")?;
            Some(Box::new(move |row: &mut Value| row["views"][i]["script"]["sim"]["t1"] = json!("x")))
        }),
    ];
    let mut log = Vec::new();
    for (what, pick) in cases {
        let mut done = false;
        'teams: for (team, name) in [(Team::Blue, "Blue"), (Team::Red, "Red")] {
            let good = read(&a, team, None).unwrap();
            let rs: Vec<i64> = rounds(&good).iter().filter(|x| x["read"] == "ok").filter_map(|x| x["r"].as_i64()).collect();
            // Sol's round first
            let order: Vec<i64> = rs.iter().copied().filter(|r| *r == 13).chain(rs.iter().copied().filter(|r| *r != 13)).collect();
            for r in order {
                let original = stored_json(&a, name, r);
                let mut row: Value = serde_json::from_str(&original).unwrap();
                let Some(change) = pick(&row) else { continue };
                change(&mut row);
                set_json(&a, name, r, &canonical(&row));
                let got = read(&a, team, None).unwrap();
                let x = rounds(&got).iter().find(|x| x["r"] == r).unwrap();
                let leaked = canonical(x).contains("\"site\":[]");
                let line = format!("F5 03a473ff {name} R{r} {what}: team read {}, round read {} reason {}, the bad value reaches the page {leaked}", got["read"], x["read"], x["reason"]);
                println!("{line}");
                log.push(line);
                assert_eq!(got["read"], "ok", "{what}");
                assert_eq!((x["read"].as_str(), x["reason"].as_str()), (Some("missing"), Some("broken_row")), "{what}");
                assert!(items(&x["views"]).is_empty(), "{what}");
                for (y, z) in rounds(&got).iter().zip(rounds(&good)) {
                    if y["r"] != r {
                        assert_eq!(y, z, "{what}: R{} unchanged", y["r"]);
                    }
                }
                set_json(&a, name, r, &original);
                assert_eq!(read(&a, team, None).unwrap(), good, "{what}: restored");
                done = true;
                break 'teams;
            }
        }
        assert!(done, "{what}: no row to change");
    }
    fs::create_dir_all(fix1_dir()).unwrap();
    fs::write(fix1_dir().join("f5.log"), log.join("\n") + "\n").unwrap();
}


/// Checkpoint A: the JSON each of the 13 local imports stores in `team_schematics` plus `team_round_replay` adds up
/// to at most 262,144 bytes. Per-match numbers are printed (BUDGET lines).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn stored_json_fits_the_256_kib_budget() {
    use demo_coach_engine::timeline::BUDGET_BYTES;
    let mut over = Vec::new();
    let mut totals = Vec::new();
    for id in scenes::tests::ids() {
        let a = imported(&id);
        let (ts, rr) = a.stored_json_bytes().unwrap();
        let rows: i64 = a.connection().query_row("SELECT count(*) FROM team_round_replay", [], |x| x.get(0)).unwrap();
        println!("BUDGET {id} team_schematics {ts} team_round_replay {rr} total {} of {BUDGET_BYTES} ({rows} rows)", ts + rr);
        assert!(ts > 0 && rr > 0 && rows > 0, "{id}: nothing stored");
        totals.push(ts + rr);
        if ts + rr > BUDGET_BYTES {
            over.push(format!("{id} {}", ts + rr));
        }
    }
    totals.sort_unstable();
    println!("BUDGET 13 matches: min {} median {} max {}", totals[0], totals[totals.len() / 2], totals[totals.len() - 1]);
    assert!(over.is_empty(), "over 256 KiB: {over:?}");
}

/// TA-4b (test only, ignored): the anonymous command outputs the dual replay page reads in the browser preview —
/// `round_replay` for both teams, `replay_round` for every round, the map outline — written outside OneDrive to
/// `$VRF_COACH_TA4B_QA` (default `~/.vrf-coach/qa/TA-4b/dump`). They hold minimap coordinates: never commit them.
/// Also pins the round mapping (response `r` and link `r` are 1-based, `replay_round` takes `r - 1`) and the 14
/// could_group facts of carry-over (a) on the real responses.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dump_for_the_dual_replay_page() {
    use std::collections::{BTreeMap, BTreeSet};
    let out = std::env::var_os("VRF_COACH_TA4B_QA").map(PathBuf::from).unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TA-4b/dump")
    });
    fs::create_dir_all(&out).unwrap();
    let mut outlines: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
    let (mut could_group, mut rounds_n, mut mapped) = (0, 0, 0);
    for id in scenes::tests::ids() {
        let a = imported(&id);
        let dir = out.join(&id[..8]);
        fs::create_dir_all(&dir).unwrap();
        let map = a.report.scoreboard.match_info["map_codename"].as_str().unwrap_or_default().to_owned();
        let mut seen = BTreeSet::new();
        for team in [Team::Red, Team::Blue] {
            let resp = read(&a, team, None).unwrap();
            assert_eq!(resp["read"], "ok", "{id} {}", team.name());
            for rr in rounds(&resp) {
                for vw in items(&rr["views"]) {
                    for m in items(&vw["rm"]) {
                        if m["kind"] == "could_group" && m["slot"] == "budget" && m.get("f").is_some() {
                            could_group += 1;
                        }
                    }
                }
                seen.insert(rr["r"].as_i64().unwrap());
            }
            fs::write(dir.join(format!("{}.json", team.name())), serde_json::to_vec(&resp).unwrap()).unwrap();
        }
        for r in seen {
            let rd = a.replay_round(r - 1).unwrap();
            let v = serde_json::to_value(&rd).unwrap();
            rounds_n += 1;
            // the replay round the page draws for link / response round r is replay_rounds.round_number = r - 1
            if v["round"]["round_number"] == json!(r - 1) {
                mapped += 1;
            }
            fs::write(dir.join(format!("r{r}.json")), serde_json::to_vec(&v).unwrap()).unwrap();
        }
        let mut stmt = a
            .connection()
            .prepare("SELECT DISTINCT cast(floor(u * 256) AS BIGINT) + 256 * cast(floor(v * 256) AS BIGINT) FROM replay_frames WHERE alive AND u >= 0 AND u < 1 AND v >= 0 AND v < 1")
            .unwrap();
        let cells = stmt.query_map([], |x| x.get::<_, i64>(0)).unwrap();
        outlines.entry(map).or_default().extend(cells.map(Result::unwrap));
    }
    for (map, cells) in &outlines {
        fs::write(out.join(format!("outline-{map}.json")), serde_json::to_vec(&cells.iter().collect::<Vec<_>>()).unwrap()).unwrap();
    }
    println!("TA4B dump {} rounds, mapped {mapped}, could_group facts {could_group}", rounds_n);
    assert_eq!(mapped, rounds_n, "replay_round(r - 1) is round r");
    assert_eq!(could_group, 14, "carry-over (a): the 14 could_group budget moments carry their facts");
}
