//! TA-2a scene input, modes and the rows the app's import writes, on the 13 local matches.
use super::{input, input_with, modes, SceneInput};
use crate::coach::{
    assessment::{self, SchematicMode, SchematicModes},
    dto::{self, InputError, Source, Team},
    items,
};
use demo_coach_engine::{
    analyze,
    report::MatchReport,
    schematics::{Schematic, Schematics},
    Analysis, CancelToken, CliExporter, ErrorKind, Options,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

/// Lifecycle tests break the next scene step on their own thread; `Service::run` works on the calling thread.
pub(crate) type Fault = fn(&mut SceneInput, &CancelToken);
/// The same for the report the scene input is built from (F2).
pub(crate) type ReportFault = fn(&mut MatchReport);
/// The same for the report and the import tables together (F2b).
pub(crate) type AnalysisFault = fn(&mut Analysis);
thread_local! {
    pub(crate) static FAULT: Cell<Option<Fault>> = const { Cell::new(None) };
    pub(crate) static REPORT_FAULT: Cell<Option<ReportFault>> = const { Cell::new(None) };
    pub(crate) static ANALYSIS_FAULT: Cell<Option<AnalysisFault>> = const { Cell::new(None) };
}
pub(super) fn sabotage(mut input: SceneInput, cancel: &CancelToken) -> SceneInput {
    if let Some(fault) = FAULT.take() {
        fault(&mut input, cancel);
    }
    input
}
pub(super) fn sabotage_analysis(analysis: &mut Analysis) {
    if let Some(fault) = ANALYSIS_FAULT.take() {
        fault(analysis);
    }
    if let Some(fault) = REPORT_FAULT.take() {
        fault(&mut analysis.report);
    }
}

/// F2b, the re-check's cases on a supported map: the import lost the map's metadata, or holds another map's (re-check
/// 2). The report is read from the import tables, so a lost `tactic_meta` is gone from both.
pub(crate) const LOST_MAP_METADATA: [(&str, AnalysisFault); 7] = [
    ("tactic_meta row gone", |a| {
        a.report.tactic_meta.clear();
        a.connection()
            .execute_batch("DELETE FROM tactic_meta")
            .unwrap();
    }),
    ("tactic_meta.supported gone", |a| {
        for row in &mut a.report.tactic_meta {
            assert!(row.remove("supported").is_some());
        }
        a.connection()
            .execute_batch("ALTER TABLE tactic_meta DROP COLUMN supported")
            .unwrap();
    }),
    ("tactic_meta.supported false", |a| {
        for row in &mut a.report.tactic_meta {
            row.insert("supported".into(), Value::Bool(false));
        }
        a.connection()
            .execute_batch("UPDATE tactic_meta SET supported = false")
            .unwrap();
    }),
    ("replay_transform row gone", |a| {
        a.connection()
            .execute_batch("DELETE FROM replay_transform")
            .unwrap();
    }),
    ("replay_transform of another map", |a| {
        a.connection()
            .execute_batch("UPDATE replay_transform SET map_codename = 'Ascent'")
            .unwrap();
    }),
    ("replay_meta without a map", |a| {
        a.connection()
            .execute_batch("UPDATE replay_meta SET map = NULL")
            .unwrap();
    }),
    ("blank match map", |a| {
        a.report.scoreboard.match_info["map_codename"] = Value::from("");
        a.connection()
            .execute_batch("UPDATE match SET map_codename = ''")
            .unwrap();
    }),
];

/// F2: one `team_round_facts` row of the report is gone, the review's case. The request layer calls that `Data`.
pub(crate) fn lose_a_round_fact(report: &mut MatchReport) {
    assert!(!report.team_round_facts.is_empty());
    report.team_round_facts.remove(0);
}

pub(crate) fn rows(analysis: &Analysis) -> Vec<Schematic> {
    match analysis.schematics().unwrap() {
        Schematics::Rows(rows) => rows,
        Schematics::OldData => panic!("old data"),
    }
}

pub(crate) fn goldens() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/golden/team_schematics")
}
fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).expect("committed golden")).unwrap()
}
pub(crate) fn ids() -> Vec<String> {
    let mut ids: Vec<_> = fs::read_dir(goldens().join("inputs"))
        .unwrap()
        .map(|e| {
            let path = e.unwrap().path();
            path.file_stem().unwrap().to_str().unwrap().to_owned()
        })
        .collect();
    ids.sort();
    assert_eq!(ids.len(), 13);
    ids
}
/// The `.vrf` file of each golden id in `dir`, in id order (P6-0b-fix). The folder may hold other replays; every
/// `.vrf` entry must be a regular file (a directory named `*.vrf` fails), and the golden prefixes found must equal
/// `ids` exactly, one file each: a missing id, a duplicate or a replacement copy under another prefix all fail.
pub(crate) fn golden_replay_files(dir: &Path, ids: &[String]) -> Vec<PathBuf> {
    let mut found: std::collections::BTreeMap<String, Vec<PathBuf>> = std::collections::BTreeMap::new();
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if !path.extension().is_some_and(|x| x == "vrf") {
            continue;
        }
        assert!(path.is_file(), "not a replay file: {}", path.display());
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if let Some(id) = ids.iter().find(|id| name.starts_with(id.as_str())) {
            found.entry(id.clone()).or_default().push(path);
        }
    }
    let keys: Vec<&String> = found.keys().collect();
    assert_eq!(keys, ids.iter().collect::<Vec<_>>(), "golden replay prefixes");
    found
        .into_iter()
        .map(|(id, mut files)| {
            assert_eq!(files.len(), 1, "one replay file for {id}");
            files.pop().unwrap()
        })
        .collect()
}
fn digest(value: &Value) -> String {
    let mut value = value.clone();
    value.sort_all_objects();
    format!("{:x}", Sha256::digest(serde_json::to_vec(&value).unwrap()))
}

/// The rows against the committed goldens, which the engine test compares with the Python reference.
pub(crate) fn assert_golden(id: &str, rows: &[Schematic]) {
    let golden = read(&goldens().join(format!("{id}.json")));
    let expected = items(&golden["rows"]);
    assert_eq!(rows.len(), expected.len(), "{id}");
    for (row, e) in rows.iter().zip(expected) {
        let row = serde_json::to_value(row).unwrap();
        for key in ["team", "round", "principle", "status"] {
            assert_eq!(row[key], e[key], "{id} {key}");
        }
        for (key, sha) in e["sha256"].as_object().unwrap() {
            if row["status"] == "drawn" || key == "checks" {
                assert_eq!(
                    &Value::from(digest(&row[key])),
                    sha,
                    "{id} {} {} {key}",
                    row["team"],
                    row["round"]
                );
            }
        }
    }
}

pub(crate) fn analysis(id: &str) -> Analysis {
    let exports =
        PathBuf::from(std::env::var_os("VRF_COACH_EXPORTS").expect("set VRF_COACH_EXPORTS"));
    analyze(
        &exports.join(id),
        &CliExporter {
            vrfkit: "unused-tool".into(),
        },
        &Options::default(),
        &|_| {},
        &CancelToken::default(),
    )
    .unwrap_or_else(|e| panic!("import {id}: {:?}", e.kind))
}

/// No account in the table or its input, and no map position of the table in a request body.
fn assert_private(a: &Analysis, scenes: &SceneInput, stored: &[Schematic]) {
    let table = serde_json::to_string(&(scenes, stored))
        .unwrap()
        .to_lowercase();
    let mut accounts = Vec::new();
    for player in &a.identities {
        let id = player.account.local_settings_value().to_lowercase();
        let plain = id.replace('-', "");
        for form in [&id[..], &plain, &plain[..8], &plain[plain.len() - 8..]] {
            assert!(!table.contains(form), "account in the table");
        }
        accounts.push(id);
    }
    assert_eq!(accounts.len(), 10);
    let mut positions = BTreeSet::new();
    for row in stored {
        numbers(&row.elements, &mut positions);
        let mut rest = row.clone();
        rest.elements = Value::Null;
        let mut other = BTreeSet::new();
        numbers(&serde_json::to_value(&rest).unwrap(), &mut other);
        assert!(
            other.iter().all(|n| !positions.contains(n)),
            "a position outside elements"
        );
    }
    assert!(positions.len() > 100);
    for anchor in [Team::Blue, Team::Red] {
        let mut sources = [Source {
            report: &a.report,
            anchor,
            focus: None,
        }];
        let request = dto::build(&mut sources, "en", &accounts).unwrap_or_else(|e| panic!("{e:?}"));
        let mut sent = BTreeSet::new();
        numbers(&request.data, &mut sent);
        assert!(
            sent.iter().all(|n| !positions.contains(n)),
            "a position in a request"
        );
    }
}

/// Every number with more than three decimals: positions have five, nothing else in the table or a request does.
fn numbers(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Number(n) => {
            let text = n.to_string();
            if text
                .split_once('.')
                .is_some_and(|(_, decimals)| decimals.len() > 3)
            {
                out.insert(text);
            }
        }
        Value::Array(list) => list.iter().for_each(|v| numbers(v, out)),
        Value::Object(map) => map.values().for_each(|v| numbers(v, out)),
        _ => {}
    }
}

#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn scene_input_and_rows_match_the_goldens() {
    let mut totals = (0, 0, 0);
    for id in ids() {
        let mut a = analysis(&id);
        let scenes = input(&a.report).unwrap();
        let expected: SceneInput =
            serde_json::from_value(read(&goldens().join(format!("inputs/{id}.json")))).unwrap();
        assert_eq!(scenes, expected, "{id}");
        for language in ["en", "zh-CN"] {
            assert_eq!(
                input_with(&a.report, None, language).unwrap(),
                scenes,
                "{id} {language}"
            );
            for player in &a.report.scoreboard.players {
                let focus = player["player_state"].as_i64();
                assert!(focus.is_some());
                assert_eq!(
                    input_with(&a.report, focus, language).unwrap(),
                    scenes,
                    "{id} focus {language}"
                );
            }
        }
        let summary = super::build(&mut a, &CancelToken::default()).unwrap();
        a.compact().unwrap();
        let stored = rows(&a);
        assert_golden(&id, &stored);
        assert_private(&a, &scenes, &stored);
        totals.0 += summary.drawn;
        totals.1 += summary.dropped;
        totals.2 += summary.not_applicable.values().sum::<usize>();
    }
    assert_eq!(totals, (370, 3, 38));
}

/// F3: the modes of the stored rows decide the lead round; a dropped row gives none.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn lead_round_follows_the_stored_modes() {
    let mut a = analysis("03a473ff");
    super::build(&mut a, &CancelToken::default()).unwrap();
    a.compact().unwrap();
    let stored = rows(&a);
    let mut data = dto::request_data(
        &mut [Source {
            report: &a.report,
            anchor: Team::Blue,
            focus: None,
        }],
        "en",
    )
    .unwrap();
    data["aggregates"] = crate::coach::facts::aggregates(&data).into();
    let retake = |modes: &SchematicModes| {
        let result = serde_json::to_value(assessment::assess(&data, "M1", modes).unwrap()).unwrap();
        items(&result["items"])
            .iter()
            .find(|i| i["principle"] == "retake_together")
            .unwrap()
            .clone()
    };
    let blue = modes(&stored, Team::Blue, "M1");
    let r = |n: i64| serde_json::json!(["M1", n]);
    let item = retake(&blue);
    assert_eq!(item["lead_round"], r(9));
    assert_eq!(item["cited_rounds"], serde_json::json!([r(5), r(9), r(12)]));
    let item = retake(&SchematicModes::new());
    assert_eq!(item["lead_round"], r(5));
    assert_eq!(item["cited_rounds"], serde_json::json!([r(5), r(9), r(12)]));
    // The modes are exactly the drawn rows of that team, the ones the Python entry gets (tests/test_team_schematics.py).
    let golden = read(&goldens().join("03a473ff.json"));
    let expected: BTreeSet<_> = items(&golden["rows"])
        .iter()
        .filter(|row| row["team"] == "Blue" && row["status"] == "drawn")
        .map(|row| {
            (
                row["principle"].as_str().unwrap().to_owned(),
                row["round"].as_i64().unwrap(),
                row["mode"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    let actual: BTreeSet<_> = blue
        .iter()
        .map(|((p, alias, round), mode)| {
            assert_eq!(alias, "M1");
            let mode = match mode {
                SchematicMode::Position => "position",
                SchematicMode::Timing => "timing",
                SchematicMode::Actual => "actual",
                SchematicMode::Unavailable => panic!("drawn rows have a mode"),
            };
            (p.clone(), *round, mode.to_owned())
        })
        .collect();
    assert_eq!(actual, expected);

    let mut b = analysis("bfd96ba4");
    super::build(&mut b, &CancelToken::default()).unwrap();
    let stored = rows(&b);
    let dropped: Vec<_> = stored.iter().filter(|r| !r.drawn()).collect();
    assert_eq!(
        (dropped.len(), dropped[0].team.as_str(), dropped[0].round),
        (1, "Red", 5)
    );
    let key = (
        dropped[0].principle.clone(),
        "M1".to_owned(),
        dropped[0].round,
    );
    assert!(!modes(&stored, Team::Red, "M1").contains_key(&key));
}

/// F2: a match the request layer refuses by design has no candidates; the import goes on with an empty table and
/// the summary says why. One case per reason. An unsupported map is one the shipped reference does not have (F2b).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn refused_match_keeps_an_empty_table() {
    let unsupported: fn(&mut MatchReport) =
        |report| report.scoreboard.match_info["map_codename"] = Value::from("Nowhere");
    let duplicate: fn(&mut MatchReport) = |report| {
        let players = &mut report.scoreboard.players;
        let mate = (1..players.len())
            .find(|&i| players[i]["team"] == players[0]["team"])
            .unwrap();
        players[mate]["agent_en"] = players[0]["agent_en"].clone();
    };
    for (fault, error, reason) in [
        (unsupported, InputError::UnsupportedMap, "unsupported_map"),
        (duplicate, InputError::DuplicateAgent, "duplicate_agent"),
    ] {
        let mut a = analysis("03a473ff");
        fault(&mut a.report);
        assert_eq!(input(&a.report).unwrap_err(), error);
        let summary = super::build(&mut a, &CancelToken::default()).unwrap();
        assert_eq!(
            (summary.drawn, summary.dropped, summary.skipped),
            (0, 0, Some(reason))
        );
        assert!(rows(&a).is_empty());
    }
}

/// F2, the review's case: a broken fact on a supported replay fails the scene step with the existing analysis error
/// and writes nothing. The import of the service then fails (service.rs, `schematics_survive_every_import_outcome`).
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn broken_fact_on_a_supported_replay_fails() {
    let mut a = analysis("03a473ff");
    let mut broken: MatchReport =
        serde_json::from_value(serde_json::to_value(&a.report).unwrap()).unwrap();
    lose_a_round_fact(&mut broken);
    assert_eq!(input(&broken).unwrap_err(), InputError::Data);
    REPORT_FAULT.set(Some(lose_a_round_fact));
    let error = super::build(&mut a, &CancelToken::default()).unwrap_err();
    assert_eq!(error.kind, ErrorKind::PipelineFailed);
    assert!(rows(&a).is_empty());
}

/// F2b on 03a473ff (supported, 35 rows): "unsupported" comes from the shipped reference only. When the import lost the
/// map's metadata, the request layer calls it `Data` and the engine refuses its tables: the scene step fails with the
/// existing analysis error and writes nothing. The same import without the fault stores the 35 rows.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn lost_map_metadata_fails_the_scene_step() {
    let mut a = analysis("03a473ff");
    let copy = |r: &MatchReport| -> MatchReport {
        serde_json::from_value(serde_json::to_value(r).unwrap()).unwrap()
    };
    let saved = copy(&a.report);
    // the report alone: the request layer
    let report_faults: [fn(&mut MatchReport); 8] = [
        |r| r.tactic_meta.clear(),
        |r| {
            r.tactic_meta[0].remove("supported");
        },
        |r| {
            r.tactic_meta[0].insert("supported".into(), Value::Bool(false));
        },
        |r| r.tactic_meta.push(r.tactic_meta[0].clone()),
        |r| r.scoreboard.match_info["map_codename"] = Value::Null,
        // re-check 2: a blank map, and a tactic_meta row that names another map or none
        |r| r.scoreboard.match_info["map_codename"] = Value::from(""),
        |r| {
            r.tactic_meta[0].insert("map_codename".into(), Value::from("Ascent"));
        },
        |r| {
            r.tactic_meta[0].remove("map_codename");
        },
    ];
    for (i, fault) in report_faults.into_iter().enumerate() {
        let mut broken = copy(&saved);
        fault(&mut broken);
        assert_eq!(
            input(&broken).unwrap_err(),
            InputError::Data,
            "report fault {i}"
        );
        REPORT_FAULT.set(Some(fault));
        let error = super::build(&mut a, &CancelToken::default()).unwrap_err();
        assert_eq!(error.kind, ErrorKind::PipelineFailed, "report fault {i}");
        assert!(rows(&a).is_empty(), "report fault {i}");
        a.report = copy(&saved);
    }
    // the import tables alone: the engine
    for sql in [
        "DELETE FROM tactic_meta",
        "ALTER TABLE tactic_meta DROP COLUMN supported",
        "UPDATE tactic_meta SET supported = false",
        "DELETE FROM replay_transform",
        "DELETE FROM replay_meta",
        "UPDATE replay_meta SET supported = false",
        // re-check 2: every metadata row names the match's map, and the match has one
        "ALTER TABLE replay_transform DROP COLUMN map_codename",
        "UPDATE replay_transform SET map_codename = 'Ascent'",
        "UPDATE replay_meta SET map = NULL",
        "UPDATE tactic_meta SET map_codename = 'Ascent'",
        "UPDATE match SET map_codename = ''",
        "UPDATE match SET map_codename = NULL",
    ] {
        a.connection()
            .execute_batch(&format!("BEGIN TRANSACTION; {sql};"))
            .unwrap();
        let result = super::build(&mut a, &CancelToken::default());
        let stored = rows(&a);
        a.connection().execute_batch("ROLLBACK").unwrap();
        assert_eq!(result.unwrap_err().kind, ErrorKind::InvalidInput, "{sql}");
        assert!(stored.is_empty(), "{sql}");
    }
    // both, as an import that lost them would have them: the service test runs these through the import
    for (name, fault) in LOST_MAP_METADATA {
        a.connection().execute_batch("BEGIN TRANSACTION").unwrap();
        ANALYSIS_FAULT.set(Some(fault));
        let result = super::build(&mut a, &CancelToken::default());
        let stored = rows(&a);
        a.connection().execute_batch("ROLLBACK").unwrap();
        a.report = copy(&saved);
        assert!(result.is_err(), "{name}");
        assert!(stored.is_empty(), "{name}");
    }
    let summary = super::build(&mut a, &CancelToken::default()).unwrap();
    assert_eq!(
        (summary.drawn + summary.dropped, summary.skipped),
        (35, None)
    );
    assert_golden("03a473ff", &rows(&a));
}
/// P6-0b-fix: the golden replay set is exact. Synthetic folders: the 13 ids plus other replays pass; a missing id
/// with a second copy of another (still 13 files), or a directory named like a golden replay, fails.
#[test]
fn golden_replay_files_take_exactly_the_thirteen() {
    let ids = ids();
    let make = |names: &[String], dir_name: Option<&str>| {
        let dir = tempfile::tempdir().unwrap();
        for n in names {
            fs::write(dir.path().join(n), b"x").unwrap();
        }
        if let Some(d) = dir_name {
            fs::create_dir(dir.path().join(d)).unwrap();
        }
        dir
    };
    let mut names: Vec<String> = ids.iter().map(|id| format!("{id}-a.vrf")).collect();
    names.push("0cf74d93-other.vrf".into());
    names.push(format!("{}-notes.txt", ids[0]));
    let ok = make(&names, None);
    let files = golden_replay_files(ok.path(), &ids);
    assert_eq!(files.len(), 13);
    assert!(files.iter().zip(&ids).all(|(f, id)| f.file_name().unwrap().to_string_lossy().starts_with(id.as_str())));
    let fails = |dir: &tempfile::TempDir| {
        let (path, ids) = (dir.path().to_path_buf(), ids.clone());
        std::panic::catch_unwind(move || golden_replay_files(&path, &ids)).is_err()
    };
    let mut swapped: Vec<String> = ids[1..].iter().map(|id| format!("{id}-a.vrf")).collect();
    swapped.push(format!("{}-copy.vrf", ids[1]));
    assert!(fails(&make(&swapped, None)), "missing id, duplicate prefix");
    assert!(fails(&make(&names[1..13], Some(&format!("{}-a.vrf", ids[0])))), "directory posing as a replay");
    assert!(fails(&make(&names[1..13], None)), "missing id");
}
/// P6-0b-fix: a void death is in `team_round_facts.deaths` (as on the scoreboard) and in `coach_falls`, never in
/// `coach_kills`. The request accepts it and gives what it gave without it: falls are no fight, so the deaths it
/// lists for the trade and collapse rules stay the fight deaths. Without its `coach_falls` row the facts disagree
/// with the kills and the request fails, as before.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn a_void_death_is_counted_but_no_fight_in_the_request() {
    let a = analysis("03a473ff");
    let request = |r: &MatchReport| {
        dto::request_data(&mut [Source { report: r, anchor: Team::Blue, focus: None }], "en")
    };
    let before = request(&a.report).unwrap();
    let mut fell: MatchReport = serde_json::from_value(serde_json::to_value(&a.report).unwrap()).unwrap();
    let victim = fell.scoreboard.players.iter().find(|p| p["team"] == "Blue").unwrap()["player_state"]
        .as_i64()
        .unwrap();
    let facts = fell.team_round_facts.iter_mut().find(|f| f["round_number"] == 3 && f["team"] == "Blue").unwrap();
    let deaths = facts["deaths"].as_i64().unwrap();
    facts.insert("deaths".into(), Value::from(deaths + 1));
    assert_eq!(request(&fell).unwrap_err(), InputError::Data, "a death in no list");
    fell.coach_falls.push(demo_coach_engine::report::CoachFall { round_number: 3, victim });
    assert_eq!(request(&fell).unwrap(), before);
    assert_eq!(before["matches"][0]["rounds"][3]["deaths"]["us"], deaths);
}
