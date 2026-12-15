//! TA-4 phase 2: the `team_assessment` answer on the 13 local matches. The ignored test imports each match the way
//! the App does (schematics, round replay rows, compact) and writes the answers to
//! `$VRF_COACH_HOME/qa/TA-4/phase2/app_input/`; `app/tests/assessment-parity.test.ts` builds the cards from them with
//! the App's builder and compares them with the Python reference (`app/tests/assessment_proto.py --reference`).
use super::{answer, Pick};
use crate::coach::{round_replay::tests::imported, scenes::tests::ids, Team};
use demo_coach_engine::{timeline::canonical, Analysis};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::PathBuf, time::Instant};

fn qa() -> PathBuf {
    let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").expect("set VRF_COACH_HOME"));
    home.join("qa/TA-4/phase2/app_input")
}

/// The recorder (`is_me` of the golden report): team and player state, as the App's local account would give.
fn recorder(id: &str, a: &Analysis) -> (Team, i64) {
    let golden: Value = serde_json::from_slice(
        &fs::read(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(format!("../../tests/golden/{id}.json"))).unwrap(),
    )
    .unwrap();
    let key = golden["players"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["is_me"] == true)
        .unwrap()["key"]
        .as_str()
        .unwrap()
        .to_owned();
    let p = a.report.scoreboard.players.iter().find(|p| p["key"] == key.as_str()).unwrap();
    let team = if p["team"] == "Blue" { Team::Blue } else { Team::Red };
    (team, p["player_state"].as_i64().unwrap())
}

fn sets() -> Vec<(String, Vec<String>)> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/ta4_merged_sets.json");
    let v: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    let list = |x: &Value| x.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect::<Vec<_>>();
    let mut out = Vec::new();
    for name in ["pair", "three", "five"] {
        out.push((name.to_owned(), list(&v["phase1"][name])));
    }
    for (i, s) in v["seeded"].as_array().unwrap().iter().enumerate() {
        out.push((format!("seed{:02}", i + 1), list(s)));
    }
    out
}

#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dump_answers_for_parity() {
    let dir = qa();
    fs::create_dir_all(dir.join("single")).unwrap();
    fs::create_dir_all(dir.join("merged")).unwrap();
    let mut analyses = BTreeMap::new();
    for id in ids() {
        let a = imported(&id);
        analyses.insert(id, a);
    }
    let mut times = Vec::new();
    for (id, a) in &analyses {
        let (_, state) = recorder(id, a);
        let started = Instant::now();
        let out = answer(&[Pick { id, analysis: a, team: Team::Red, focus: Some(state) }], &[], true).unwrap();
        times.push((id.clone(), started.elapsed().as_millis()));
        fs::write(dir.join(format!("single/{id}.json")), canonical(&out)).unwrap();
    }
    for (name, set) in sets() {
        let picks: Vec<_> = set
            .iter()
            .map(|id| {
                let a = &analyses[id];
                let (team, state) = recorder(id, a);
                Pick { id, analysis: a, team, focus: Some(state) }
            })
            .collect();
        let started = Instant::now();
        let out = answer(&picks, &[], false).unwrap();
        times.push((name.clone(), started.elapsed().as_millis()));
        // the request layer orders the matches; the set lists them newest first too
        let aliases: Vec<_> = out["views"][0]["aliases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a[1].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(aliases, set, "{name}: M1… order");
        fs::write(dir.join(format!("merged/{name}.json")), canonical(&out)).unwrap();
    }
    let log = times.iter().map(|(k, ms)| format!("{k} {ms} ms")).collect::<Vec<_>>().join("\n");
    fs::write(dir.join("../app_input_times.log"), log + "\n").unwrap();
}

/// Unsupported / duplicate statuses and the merged pick rules, without local data.
#[test]
fn selection_rules() {
    use crate::{coach::Pick as Sel, service::Service};
    let service = Service::default();
    let none: Vec<Sel> = Vec::new();
    assert_eq!(service.team_assessment(&none, None).unwrap_err(), "llm_error.coach_selection");
    let merged_without_team = vec![
        Sel { match_id: "a".into(), anchor_team: Some(Team::Red) },
        Sel { match_id: "b".into(), anchor_team: None },
    ];
    assert_eq!(service.team_assessment(&merged_without_team, None).unwrap_err(), "llm_error.coach_selection");
    let six: Vec<Sel> = (0..6).map(|i| Sel { match_id: format!("m{i}"), anchor_team: Some(Team::Blue) }).collect();
    assert_eq!(service.team_assessment(&six, None).unwrap_err(), "llm_error.coach_selection");
    let unknown = vec![Sel { match_id: "nope".into(), anchor_team: None }];
    assert_eq!(service.team_assessment(&unknown, None).unwrap_err(), "llm_error.coach_selection");
    // TA-4 fix 1: the page passes its session key of the ★ me player; a key this session never gave out is refused.
    assert_eq!(service.team_assessment(&unknown, Some("player-99")).unwrap_err(), "llm_error.coach_selection");
    assert_eq!(service.team_assessment(&unknown, Some("not-a-key")).unwrap_err(), "llm_error.coach_selection");
}

/// TA-4 fix 1 (Sol suggestion): `Service::team_assessment` on really registered matches, with the ★ me player passed
/// as the page's session key. The focus follows that key, not the settings file: me on the picked team (focus), on
/// the other team (no focus), absent from a match (no focus), and no key at all. Each answer must equal the direct
/// `answer` with the focus the rule gives; the focus must change the answer (or the comparison would prove nothing).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn service_focus_follows_the_passed_key() {
    use crate::{coach::Pick as Sel, service::Service};
    let list = ids();
    // The registry keys a match by its full match ID; `ids()` are the short golden names.
    let mid = |x: &Analysis| x.report.scoreboard.match_info["match_id"].as_str().unwrap().to_owned();
    let a = imported(&list[0]);
    let (a_team, a_state) = recorder(&list[0], &a);
    let a_id = mid(&a);
    let me = a.account_for(a_state).unwrap().clone();
    // B: another match the same account played (for "other team"); C: a match a player of A did not play ("absent").
    let mut b = None;
    let mut c = None;
    for id in &list[1..] {
        if b.is_some() && c.is_some() {
            break;
        }
        let x = imported(id);
        if b.is_none() && x.identities.iter().any(|p| p.account == me) {
            b = Some((mid(&x), x));
        } else if c.is_none() {
            c = Some((mid(&x), x));
        }
    }
    let (b_id, b) = b.expect("a second match of the recorder");
    let (c_id, c) = c.expect("a third match");
    let state_in = |x: &Analysis, acct: &demo_coach_engine::AccountKey| {
        x.identities.iter().find(|p| &p.account == acct).map(|p| p.player_state)
    };
    let team_of = |x: &Analysis, state: i64| {
        let p = x.report.scoreboard.players.iter().find(|p| p["player_state"] == state).unwrap();
        if p["team"] == "Blue" { Team::Blue } else { Team::Red }
    };
    let other = |t: Team| if t == Team::Red { Team::Blue } else { Team::Red };
    let b_state = state_in(&b, &me).unwrap();
    let b_team = team_of(&b, b_state);
    // A player of A who is not in C.
    let absent = a
        .identities
        .iter()
        .find(|p| state_in(&c, &p.account).is_none())
        .expect("a player of A who did not play C");
    let absent_team = team_of(&a, absent.player_state);
    let accounts = |xs: &[&Analysis]| {
        xs.iter()
            .flat_map(|x| x.identities.iter().map(|p| p.account.local_settings_value().to_owned()))
            .collect::<Vec<_>>()
    };
    let acc_ab = accounts(&[&a, &b]);
    let acc_ac = accounts(&[&a, &c]);
    // The expected answers, before the analyses move into the service.
    let one = |focus| answer(&[Pick { id: &a_id, analysis: &a, team: Team::Red, focus }], &accounts(&[&a]), true).unwrap();
    let single_me = one(Some(a_state));
    let single_none = one(None);
    assert_ne!(single_me, single_none, "the focus must change the single-match answer");
    let merged = |picks: &[Pick<'_>], acc: &[String]| answer(picks, acc, false).unwrap();
    // me on the picked team in A and on the other team in B: focus in A only.
    let on_off = merged(
        &[
            Pick { id: &a_id, analysis: &a, team: a_team, focus: Some(a_state) },
            Pick { id: &b_id, analysis: &b, team: other(b_team), focus: None },
        ],
        &acc_ab,
    );
    let on_off_none = merged(
        &[
            Pick { id: &a_id, analysis: &a, team: a_team, focus: None },
            Pick { id: &b_id, analysis: &b, team: other(b_team), focus: None },
        ],
        &acc_ab,
    );
    assert_ne!(on_off, on_off_none, "the focus must change the merged answer");
    // me on the picked team in both.
    let on_on = merged(
        &[
            Pick { id: &a_id, analysis: &a, team: a_team, focus: Some(a_state) },
            Pick { id: &b_id, analysis: &b, team: b_team, focus: Some(b_state) },
        ],
        &acc_ab,
    );
    // another player of A as me, absent from C: focus in A only.
    let absent_in_c = merged(
        &[
            Pick { id: &a_id, analysis: &a, team: absent_team, focus: Some(absent.player_state) },
            Pick { id: &c_id, analysis: &c, team: Team::Blue, focus: None },
        ],
        &acc_ac,
    );
    let absent_account = absent.account.clone();

    let service = Service::default();
    for (x, id) in [(a, &a_id), (b, &b_id), (c, &c_id)] {
        assert_eq!(&service.insert_for_test(x), id);
    }
    let key_me = service.opaque(&me);
    let key_absent = service.opaque(&absent_account);
    let sel = |xs: &[(&str, Option<Team>)]| {
        xs.iter().map(|(m, t)| Sel { match_id: (*m).to_owned(), anchor_team: *t }).collect::<Vec<_>>()
    };
    let single = sel(&[(a_id.as_str(), None)]);
    assert_eq!(service.team_assessment(&single, Some(&key_me)).unwrap(), single_me, "single, me");
    assert_eq!(service.team_assessment(&single, None).unwrap(), single_none, "single, no key");
    assert_eq!(
        service.team_assessment(&sel(&[(a_id.as_str(), Some(a_team)), (b_id.as_str(), Some(other(b_team)))]), Some(&key_me)).unwrap(),
        on_off,
        "merged, me on the other team in B"
    );
    assert_eq!(
        service.team_assessment(&sel(&[(a_id.as_str(), Some(a_team)), (b_id.as_str(), Some(b_team))]), Some(&key_me)).unwrap(),
        on_on,
        "merged, me on the picked team in both"
    );
    assert_eq!(
        service.team_assessment(&sel(&[(a_id.as_str(), Some(absent_team)), (c_id.as_str(), Some(Team::Blue))]), Some(&key_absent)).unwrap(),
        absent_in_c,
        "merged, me absent from C"
    );
}

/// TA-4 phase 3: the export's stored schematics. An unknown match is "not found"; without a table the answer is the
/// re-import state.
#[test]
fn team_schematics_unknown_match() {
    use crate::service::Service;
    let service = Service::default();
    assert_eq!(service.team_schematics("nope", Team::Red).unwrap_err(), "error.not_found");
}

/// TA-4 phase 3: the `team_schematics` answer of the 13 local matches, both teams, written to
/// `$VRF_COACH_HOME/qa/TA-4/phase3/schematics/` (outside OneDrive: it holds map coordinates) for the export parity
/// and D5 tests (`app/tests/schematic-parity.test.ts`, `app/tests/schematic.browser.js`). Each answer has exactly the
/// stored drawn rows of its team, only the static fields, and no account of the match anywhere.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dump_schematics_for_export() {
    use demo_coach_engine::schematics::Schematics;
    let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").expect("set VRF_COACH_HOME"));
    let dir = home.join("qa/TA-4/phase3/schematics");
    fs::create_dir_all(&dir).unwrap();
    let mut log = Vec::new();
    for id in ids() {
        let a = imported(&id);
        let Ok(Schematics::Rows(stored)) = a.schematics() else { panic!("{id}: no stored schematics") };
        for team in [Team::Red, Team::Blue] {
            let started = Instant::now();
            let out = super::schematics(&a, team);
            let ms = started.elapsed().as_millis();
            assert_eq!(out["state"], "ok", "{id}");
            assert!(out["x_multiplier"].as_f64().is_some(), "{id}: calibration");
            let rows = out["rows"].as_array().unwrap();
            let want = stored.iter().filter(|s| s.drawn() && s.team == team.name()).count();
            assert_eq!(rows.len(), want, "{id} {}", team.name());
            for r in rows {
                let keys: Vec<_> = r.as_object().unwrap().keys().cloned().collect();
                assert_eq!(keys, ["coverage", "elements", "kind", "mode", "near", "principle", "round"], "{id}");
            }
            let text = canonical(&out);
            for p in &a.identities {
                let acct = p.account.local_settings_value().to_lowercase();
                let bare = acct.replace('-', "");
                assert!(!text.to_lowercase().contains(&acct) && !text.to_lowercase().contains(&bare), "{id}: account");
                assert!(!text.to_lowercase().contains(&bare[..8]), "{id}: account prefix");
            }
            log.push(format!("{id} {} rows {} {ms} ms", team.name(), rows.len()));
            fs::write(dir.join(format!("{id}.{}.json", team.name())), text).unwrap();
        }
    }
    fs::write(dir.join("../schematics_times.log"), log.join("\n") + "\n").unwrap();
}

/// TA-4 fix 2 (Review 2, block 2): the export's `team_schematics` answer holds only the requested keys
/// (`"<lead round>:<principle>"`); every other row, a team's other rounds and other principles alike, stays native.
#[test]
fn team_schematics_answers_only_the_requested_keys() {
    let row = |round: i64, principle: &str| json!({"round": round, "principle": principle, "elements": [{"uv": [0.4, 0.5]}]});
    let answer = json!({"state": "ok", "map": "Ascent", "x_multiplier": 7e-5, "rows": [
        row(9, "entry_trade_spacing"), row(13, "entry_trade_spacing"), row(13, "exec_smoke_and_flash"), row(14, "entry_trade_spacing")
    ]});
    let got = super::requested(answer.clone(), &["13:entry_trade_spacing".into(), "20:entry_trade_spacing".into()]);
    assert_eq!(got["rows"], json!([row(13, "entry_trade_spacing")]));
    for k in ["state", "map", "x_multiplier"] {
        assert_eq!(got[k], answer[k], "{k}");
    }
    assert_eq!(super::requested(answer.clone(), &[])["rows"], json!([]), "no keys, no rows");
    let old = json!({"state": "old", "map": "Ascent", "x_multiplier": null, "rows": []});
    assert_eq!(super::requested(old.clone(), &["13:entry_trade_spacing".into()]), old);
}

/// TA-4 fix 2 on the 13 local matches (run after `app/tests/export-schematics.test.ts`, which writes the export
/// documents to `qa/TA-4/phase3/export/` and the page's requests to `qa/TA-4/fix2/requests.json`):
/// - block 1: every real schematic export (13 matches x zh / en x light / dark x fix / actual, and the 8 galleries of
///   all 370 stored pictures) passes the native export `scan` with the match's real accounts, its id and the local
///   cache paths as the App passes them;
/// - block 2: for each team the answer to the page's request holds exactly the keys the export draws (23 in all of 370
///   stored rows); every unrequested row is absent.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS and the export test's documents; run explicitly with --ignored"]
fn fix2_export_scan_and_requested_rows() {
    use std::collections::BTreeSet;
    let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").expect("set VRF_COACH_HOME"));
    let requests: Value =
        serde_json::from_slice(&fs::read(home.join("qa/TA-4/fix2/requests.json")).expect("run the app tests first")).unwrap();
    let docs = home.join("qa/TA-4/phase3/export");
    let mut paths = vec![home.to_string_lossy().into_owned()];
    if let Some(r) = std::env::var_os("VRF_COACH_REPLAYS") {
        paths.push(r.to_string_lossy().into_owned());
    }
    let ai = crate::llm::Llm::default();
    let key = |r: &Value| format!("{}:{}", r["round"], r["principle"].as_str().unwrap());
    let (mut full_rows, mut got_rows, mut absent, mut scanned) = (0, 0, 0, 0);
    let (mut all_accounts, mut log) = (Vec::new(), Vec::new());
    for id in ids() {
        let a = imported(&id);
        let accounts: Vec<String> = a.identities.iter().map(|p| p.account.local_settings_value().to_owned()).collect();
        for team in [Team::Red, Team::Blue] {
            let full = super::schematics(&a, team);
            let req = &requests[&id][team.name()];
            let list = |v: &Value| v.as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_owned()).collect::<Vec<_>>();
            let (keys, drawn) = (list(&req["request"]), list(&req["drawn"]));
            let got = super::requested(full.clone(), &keys);
            let got_keys: Vec<String> = got["rows"].as_array().unwrap().iter().map(key).collect();
            assert_eq!(
                got_keys.iter().cloned().collect::<BTreeSet<_>>(),
                drawn.iter().cloned().collect::<BTreeSet<_>>(),
                "{id} {}: answer keys = drawn keys",
                team.name()
            );
            assert_eq!(got_keys.len(), drawn.len(), "{id} {}: one row per key", team.name());
            for k in ["state", "map", "x_multiplier"] {
                assert_eq!(got[k], full[k]);
            }
            for r in full["rows"].as_array().unwrap() {
                if !keys.contains(&key(r)) {
                    assert!(!got_keys.contains(&key(r)), "{id}: unrequested {} present", key(r));
                    absent += 1;
                }
            }
            full_rows += full["rows"].as_array().unwrap().len();
            got_rows += got_keys.len();
            log.push(format!("{id} {} stored {} requested {} answered {}", team.name(), full["rows"].as_array().unwrap().len(), keys.len(), got_keys.len()));
        }
        let mut n = 0;
        for f in fs::read_dir(&docs).unwrap() {
            let f = f.unwrap().path();
            let name = f.file_name().unwrap().to_string_lossy().into_owned();
            if !(name.starts_with(&id) && name.ends_with(".html")) {
                continue;
            }
            let html = fs::read_to_string(&f).unwrap();
            assert!(html.contains("<svg xmlns=\"http://www.w3.org/2000/svg\"") || !html.contains("<svg"), "{name}");
            assert_eq!(crate::report_export::scan(&html, &accounts, &[id.clone()], &paths, &ai), Ok(()), "{name} refused");
            n += 1;
        }
        assert_eq!(n, 8, "{id}: 8 export documents");
        scanned += n;
        all_accounts.extend(accounts);
    }
    let all_ids = ids();
    for lang in ["zh-CN", "en"] {
        for theme in ["light", "dark"] {
            for state in ["fix", "actual"] {
                let name = format!("gallery.{lang}.{theme}.{state}.html");
                let html = fs::read_to_string(docs.join(&name)).unwrap();
                assert_eq!(crate::report_export::scan(&html, &all_accounts, &all_ids, &paths, &ai), Ok(()), "{name} refused");
                scanned += 1;
            }
        }
    }
    log.push(format!("stored {full_rows} answered {got_rows} unrequested absent {absent}; documents scanned ok {scanned}"));
    fs::write(home.join("qa/TA-4/fix2/rust_fix2.log"), log.join("\n") + "\n").unwrap();
    assert_eq!(full_rows, 370);
    assert_eq!(got_rows, 23);
    assert_eq!(absent, 370 - got_rows);
    assert_eq!(scanned, 13 * 8 + 8);
}
