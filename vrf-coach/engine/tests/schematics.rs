//! TA-2a on the 13 local matches: the stored rows against the committed goldens, the tampered sources and the
//! lifecycle of the table. Without local replay exports (a clean checkout, CI) each test prints one "skipped" line
//! and returns (P6-1a); with them, any other missing local input is a failure, never skipped.
use demo_coach_engine::{
    analyze,
    schematics::{compute, SceneInput, SceneSummary, Schematic, Schematics},
    Analysis, CancelToken, CliExporter, ErrorKind, Options,
};
use duckdb::Connection;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

/// The directory `var` names when it holds at least one entry that `keep` accepts; otherwise one "skipped" line
/// straight to stderr (past the test harness's output capture) and `None`. A clean checkout or CI without local
/// replays skips these tests; on a machine with them nothing is skipped and every assertion runs (anything else
/// missing still fails).
fn local(var: &str, keep: impl Fn(&Path) -> bool, test: &str) -> Option<PathBuf> {
    let dir = std::env::var_os(var).map(PathBuf::from);
    if has_local(var, dir.as_deref(), keep) {
        return dir;
    }
    use std::io::Write as _;
    let _ = writeln!(std::io::stderr(), "skipped: needs local replays ({var}): {test}");
    None
}
/// Whether `dir` (the folder `var` names) holds an entry `keep` accepts. `false` for zero input: `var` unset, the
/// folder missing, or nothing in it that `keep` accepts (the test skips). Local data that is there but cannot be read
/// fails instead (P6-1a review suggestion 6): a path that is not a folder, no permission, an entry that cannot be read.
fn has_local(var: &str, dir: Option<&Path>, keep: impl Fn(&Path) -> bool) -> bool {
    let Some(dir) = dir else { return false };
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return false,
        Err(e) => panic!("{var} is set but cannot be read as a folder: {e}"),
    };
    for entry in entries {
        let entry = entry.unwrap_or_else(|e| panic!("{var}: an entry cannot be read: {e}"));
        if keep(&entry.path()) {
            return true;
        }
    }
    false
}
/// Zero input skips; unreadable local input fails (`has_local`).
#[test]
fn unreadable_local_input_fails_instead_of_skipping() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let vrf = |p: &Path| p.extension().is_some_and(|x| x == "vrf");
    assert!(!has_local("V", None, vrf), "unset: zero input");
    assert!(!has_local("V", Some(&root.join("no-such-folder")), vrf), "missing: zero input");
    assert!(!has_local("V", Some(&root.join("src")), vrf), "nothing in it: zero input");
    assert!(has_local("V", Some(root), |p| p.ends_with("Cargo.toml")));
    let file = root.join("Cargo.toml");
    let failed = std::panic::catch_unwind(|| has_local("V", Some(&file), vrf));
    assert!(failed.is_err(), "a path that is not a folder must fail, not skip");
}
/// Whether this machine has the local replay exports these tests read; prints the "skipped" line when not.
fn exports_present(test: &str) -> bool {
    local("VRF_COACH_EXPORTS", Path::is_dir, test).is_some()
}
fn golden() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/team_schematics")
}
fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).expect("required fixture missing")).unwrap()
}
fn matches() -> Vec<String> {
    let mut ids: Vec<_> = fs::read_dir(golden().join("inputs"))
        .unwrap()
        .map(|e| {
            e.unwrap()
                .path()
                .file_stem()
                .unwrap()
                .to_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    ids.sort();
    assert_eq!(ids.len(), 13);
    ids
}
fn input(id: &str) -> SceneInput {
    serde_json::from_value(read(&golden().join(format!("inputs/{id}.json")))).unwrap()
}
fn analysis(id: &str) -> Analysis {
    let exports =
        PathBuf::from(std::env::var_os("VRF_COACH_EXPORTS").expect("source scripts/env.sh"));
    analyze(
        &exports.join(id),
        &CliExporter {
            vrfkit: "unused-tool".into(),
        },
        &Options::default(),
        &|_| {},
        &CancelToken::default(),
    )
    .unwrap()
}
fn built(id: &str) -> (Analysis, SceneSummary) {
    let mut a = analysis(id);
    let summary = a
        .build_schematics(&input(id), &CancelToken::default())
        .unwrap();
    (a, summary)
}
fn stored(a: &Analysis) -> Vec<Schematic> {
    match a.schematics().unwrap() {
        Schematics::Rows(rows) => rows,
        Schematics::OldData => panic!("old data"),
    }
}
/// SHA-256 over the sorted compact JSON (serde_json keeps object keys sorted in this crate).
fn digest(con: &Connection, value: &Value) -> String {
    con.query_row("SELECT sha256(?)", [value.to_string()], |r| r.get(0))
        .unwrap()
}
fn text(value: &Option<String>) -> Value {
    json!(value)
}
/// The committed form of one row (team_schematics.py golden_row).
fn golden_row(con: &Connection, r: &Schematic) -> Value {
    let failed: BTreeSet<_> = r
        .checks
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c[3] == "fail")
        .map(|c| c[0].as_str().unwrap())
        .collect();
    let hash = |v: &Value| digest(con, v);
    json!({
        "status": r.status, "team": r.team, "round": r.round, "principle": r.principle, "kind": text(&r.kind),
        "mode": text(&r.mode), "coverage": r.coverage, "replay_fact": text(&r.replay_fact), "anchor_ms": r.anchor_ms,
        "script_reason": text(&r.script_reason), "sim_unavailable": r.script["sim_unavailable"], "failed": failed,
        "sha256": {"elements": hash(&r.elements), "near": hash(&r.near), "script": hash(&r.script),
                   "checks": hash(&r.checks), "inputs": hash(&r.inputs), "subject": hash(&r.subject)}
    })
}

#[test]
fn thirteen_matches_equal_the_reference() {
    if !exports_present("thirteen_matches_equal_the_reference") {
        return;
    }
    let dump = std::env::var_os("VRF_COACH_TA2A_DUMP").map(PathBuf::from);
    let mut count: BTreeMap<String, usize> = BTreeMap::new();
    for id in matches() {
        let want = read(&golden().join(format!("{id}.json")));
        let (mut a, summary) = built(&id);
        let rows = stored(&a);
        let got: Vec<_> = rows.iter().map(|r| golden_row(a.connection(), r)).collect();
        assert_eq!(
            got.len(),
            want["rows"].as_array().unwrap().len(),
            "{id} rows"
        );
        for (got, want) in got.iter().zip(want["rows"].as_array().unwrap()) {
            assert_eq!(got, want, "{id}");
        }
        assert_eq!(
            json!(summary.not_applicable),
            want["not_applicable"],
            "{id}"
        );
        assert_eq!(summary.drawn + summary.dropped, rows.len());
        for r in &rows {
            assert_eq!(json!(r.schema_version), want["schema_version"]);
            assert_eq!(json!(r.rules_version), want["rules_version"]);
            tally(&mut count, r);
        }
        for (kind, n) in &summary.not_applicable {
            *count.entry(format!("not applicable {kind}")).or_default() += n;
        }
        // readable after compaction, and equal
        a.discard_export().unwrap();
        a.compact().unwrap();
        assert_eq!(stored(&a), rows, "{id} after compaction");
        // and without any replay data: the static image needs nothing but `elements`
        let replay: Vec<String> = a
            .connection()
            .prepare("SELECT table_name FROM duckdb_tables() WHERE table_name LIKE 'replay%'")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert!(replay.len() >= 8);
        for table in replay {
            a.connection()
                .execute_batch(&format!("DROP TABLE {table}"))
                .unwrap();
        }
        assert_eq!(stored(&a), rows, "{id} without replay tables");
        if let Some(dir) = &dump {
            fs::create_dir_all(dir).unwrap();
            let data = json!({"rows": stored(&a), "not_applicable": summary.not_applicable});
            fs::write(dir.join(format!("{id}.json")), data.to_string()).unwrap();
        }
    }
    let mut expected: Vec<(&str, usize)> = CENSUS.to_vec();
    expected.sort_unstable();
    let count: Vec<_> = count.iter().map(|(k, n)| (k.as_str(), *n)).collect();
    assert_eq!(count, expected);
}

/// Fix round F1: S11 of the timing-only execute starts at max(D, buy_end). Before D the simulation is the replay.
/// - `f951cd7b` Blue R20: Clove dies and revives herself after the simulation start but before D. That is the replay,
///   so the simulation stays (the review's case; "from the simulation start" would have dropped it).
/// - Three scenes whose D lies before buy_end, where nobody has a frame yet, keep their simulation too.
#[test]
fn timing_track_starts_at_the_divergence_or_buy_end() {
    if !exports_present("timing_track_starts_at_the_divergence_or_buy_end") {
        return;
    }
    let scene = |a: &Analysis, team: &str, round: i64| {
        let rows = stored(a);
        let row = rows
            .into_iter()
            .find(|r| r.team == team && r.round == round && r.kind.as_deref() == Some("exec"))
            .unwrap();
        let sim = row.script["sim"].clone();
        assert!(
            sim.is_object(),
            "{team} R{round}: {}",
            row.script["sim_unavailable"]
        );
        assert_eq!(row.script["checks"]["S11"], true, "{team} R{round}");
        assert!(sim["edits"].as_array().unwrap().is_empty(), "timing only");
        let buy_end: i64 = a
            .connection()
            .query_row(
                "SELECT buy_end_ms FROM replay_rounds WHERE round_number = ?",
                [round - 1],
                |r| r.get(0),
            )
            .unwrap();
        (sim, buy_end)
    };
    let (a, _) = built("f951cd7b");
    let (sim, _) = scene(&a, "Blue", 20);
    let (t0, diverge) = (
        sim["t0"].as_i64().unwrap(),
        sim["diverge"].as_i64().unwrap(),
    );
    assert_eq!(diverge, 1_850_301);
    let deaths: Vec<i64> = a
        .connection()
        .prepare(
            "SELECT t FROM replay_kills WHERE round_number = 19 AND victim =
                (SELECT player_state FROM players WHERE team = 'Blue' AND agent_en = 'Clove')",
        )
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert!(
        deaths.iter().any(|t| (t0..diverge).contains(t)),
        "Clove's death lies between the simulation start and D: {deaths:?}"
    );
    for (id, scenes) in [
        ("1c6279a5", &[("Blue", 13)][..]),
        ("4a1fad2d", &[("Red", 7), ("Red", 10)][..]),
    ] {
        let (a, _) = built(id);
        for &(team, round) in scenes {
            let (sim, buy_end) = scene(&a, team, round);
            assert!(
                sim["diverge"].as_i64().unwrap() < buy_end,
                "{id} {team} R{round}: D before buy_end"
            );
        }
    }
}

/// §3.5, §3.9, §3.11 and the check rows, counted from the engine's own rows.
const CENSUS: &[(&str, usize)] = &[
    ("drawn", 370),
    ("dropped", 3),
    ("dropped entry_trade_spacing T3", 1),
    ("dropped entry_trade_spacing T5", 2),
    ("not applicable retake", 37),
    ("not applicable exec", 1),
    ("mode trade position", 111),
    ("mode trade actual", 98),
    ("mode retake position", 21),
    ("mode retake actual", 2),
    ("mode exec position", 15),
    ("mode exec timing", 123),
    ("coverage ghost", 111),
    ("coverage wait", 21),
    ("coverage ring", 15),
    ("coverage star", 102),
    ("coverage band", 138),
    ("sim trade sim", 7),
    ("sim trade hold_before_window", 4),
    ("sim trade spot_not_on_track", 100),
    ("sim trade no_correction", 98),
    ("sim retake sim", 21),
    ("sim retake no_correction", 2),
    ("sim exec hold", 15),
    ("sim exec timing", 123),
    ("moments actual trade", 435),
    ("moments actual retake", 182),
    ("moments actual exec", 480),
    ("moments sim trade", 14),
    ("moments sim retake", 95),
    ("moments sim exec", 348),
    ("moments with f trade", 14),
    ("moments with f retake", 44),
    ("S10-S16 SV pass", 837),
    ("S10-S16 PP pass", 178),
    ("S10-S16 INV pass", 485),
    ("S10-S16 AV unavailable", 154),
    ("AV util", 40),
    ("AV kill", 112),
    ("AV death", 2),
    // source checks by element (§3.5): the drawn scenes, then the two dropped trades that got that far, which make
    // them 422/422 (nearest teammate and killer), 209/211 (death) and 594/594 (other teammates)
    ("source trade death", 209),
    ("source trade ghost", 111),
    ("source trade marker required", 418),
    ("source trade marker optional", 588),
    ("dropped S1 required pass", 2),
    ("dropped S1 optional pass", 6),
    ("dropped S2 required pass", 2),
    ("dropped S2 required fail", 2),
    ("source retake death required", 17),
    ("source retake death optional", 6),
    ("source retake ghost", 52),
    ("source retake marker required", 82),
    ("source retake spike", 23),
    ("source exec death", 26),
    ("source exec marker required", 164),
    ("source exec marker optional", 1085),
    ("source exec ring", 15),
    ("source exec star", 102),
    ("source exec util", 224),
    // inputs
    ("inputs retake empty", 23),
    ("inputs retake util_before false", 23),
    ("inputs retake first_alone false", 23),
    ("inputs exec empty", 31),
    ("inputs exec populated", 107),
    ("inputs exec effects witnessed", 224),
    ("inputs exec smoke true", 45),
    ("inputs exec smoke false", 93),
    ("inputs exec flash true", 36),
    ("inputs exec flash false", 102),
];

fn tally(count: &mut BTreeMap<String, usize>, r: &Schematic) {
    let mut add = |key: String, n: usize| {
        if n > 0 {
            *count.entry(key).or_default() += n;
        }
    };
    add(r.status.clone(), 1);
    let checks = r.checks.as_array().unwrap();
    for c in checks {
        assert_eq!(
            c[2] == "AV",
            c[3] == "unavailable",
            "every row has a class and a result"
        );
        assert!(["SV", "PP", "INV", "AV"].contains(&c[2].as_str().unwrap()));
        assert!(["pass", "fail", "unavailable"].contains(&c[3].as_str().unwrap()));
    }
    if !r.drawn() {
        let first = checks
            .iter()
            .find(|c| c[3] == "fail" && c[4] == true)
            .unwrap();
        add(
            format!("dropped {} {}", r.principle, first[0].as_str().unwrap()),
            1,
        );
        for c in checks
            .iter()
            .filter(|c| ["S1", "S2"].contains(&c[0].as_str().unwrap()))
        {
            let req = if c[4] == true { "required" } else { "optional" };
            add(
                format!(
                    "dropped {} {req} {}",
                    c[0].as_str().unwrap(),
                    c[3].as_str().unwrap()
                ),
                1,
            );
        }
        return;
    }
    let kind = r.kind.as_deref().unwrap();
    add(format!("mode {kind} {}", r.mode.as_deref().unwrap()), 1);
    for (name, on) in r.coverage.as_object().unwrap() {
        add(format!("coverage {name}"), usize::from(on == true));
    }
    let sim = &r.script["sim"];
    let state = match r.script["sim_unavailable"].as_str() {
        Some(code) => code,
        None if kind == "exec" && sim["edits"][0].is_null() => "timing",
        None if kind == "exec" => "hold",
        None => "sim",
    };
    add(format!("sim {kind} {state}"), 1);
    for (name, view) in [("actual", &r.script["actual"]), ("sim", sim)] {
        let moments = view["moments"].as_array().map_or(&[][..], Vec::as_slice);
        add(format!("moments {name} {kind}"), moments.len());
        let f = moments.iter().filter(|m| m.get("f").is_some()).count();
        add(format!("moments with f {kind}"), f);
    }
    let elements = r.elements.as_array().unwrap();
    for c in checks {
        let code = c[0].as_str().unwrap();
        let n: i64 = code
            .strip_prefix('S')
            .and_then(|n| n.parse().ok())
            .unwrap_or(0);
        if n >= 10 {
            let (class, result) = (c[2].as_str().unwrap(), c[3].as_str().unwrap());
            add(format!("S10-S16 {class} {result}"), 1);
            if class == "AV" {
                add(format!("AV {}", c[1].as_str().unwrap()), 1);
            }
        } else if n > 0 {
            assert_eq!(c[3], "pass", "{} R{} {code}", r.team, r.round);
            let e = &elements[c[1].as_u64().unwrap() as usize];
            let typ = e["type"].as_str().unwrap();
            let both = typ == "marker" || (typ == "death" && kind == "retake");
            let req = match (both, e["req"] == true) {
                (false, _) => "",
                (true, true) => " required",
                (true, false) => " optional",
            };
            add(format!("source {kind} {typ}{req}"), 1);
        } else if c[4] == true {
            assert_eq!(c[3], "pass", "{} R{} {code}", r.team, r.round);
        }
    }
    let inputs = &r.inputs;
    if kind == "trade" {
        assert!(inputs.is_null());
        return;
    }
    let effects = inputs["effects"].as_array().unwrap();
    let state = if effects.is_empty() {
        "empty"
    } else {
        "populated"
    };
    add(format!("inputs {kind} {state}"), 1);
    assert_eq!(
        inputs["reason"] == "no_counted_effect_recorded",
        effects.is_empty()
    );
    add(
        format!("inputs {kind} effects witnessed"),
        effects.iter().filter(|e| e["witnessed"] == true).count(),
    );
    let seen: BTreeSet<_> = effects
        .iter()
        .map(|e| e["kind"].as_str().unwrap())
        .collect();
    for name in ["util_before", "first_alone", "smoke", "flash"] {
        if let Some(flag) = inputs.get(name).and_then(Value::as_bool) {
            add(format!("inputs {kind} {name} {flag}"), 1);
            // ruling 7: the copied flag and the witnessed effects agree
            let listed = match name {
                "util_before" => !seen.is_empty(),
                "smoke" => seen.contains("smoke"),
                "flash" => seen.contains("flash") || seen.contains("stun"),
                _ => continue,
            };
            assert_eq!(flag, listed, "{} R{} {name}", r.team, r.round);
        }
    }
}

/// One tampered source per case, from team_schematics_mutations.py: the row must be the reference's, and the outcome is
/// judged here again. The SQL has no coordinates; every case is rolled back.
#[test]
fn tampered_sources_are_caught() {
    if !exports_present("tampered_sources_are_caught") {
        return;
    }
    let spec = read(&golden().join("mutations.json"));
    let cases = spec["cases"].as_array().unwrap();
    let mut by_replay: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
    for case in cases {
        by_replay
            .entry(case["replay"].as_str().unwrap())
            .or_default()
            .push(case);
    }
    assert!(cases.len() > 800, "{}", cases.len());
    let mut kinds = BTreeSet::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        kinds.insert(name.split(':').next().unwrap());
    }
    for code in [
        "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10", "S11", "S13", "S14",
    ] {
        assert!(
            kinds.iter().any(|k| k.split(' ').any(|w| w == code)),
            "{code}"
        );
    }
    let queue = std::sync::Mutex::new(by_replay.into_iter().collect::<Vec<_>>());
    let wrong = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| loop {
                let Some((id, cases)) = queue.lock().unwrap().pop() else {
                    return;
                };
                let (a, _) = built(id);
                let base = stored(&a);
                for case in cases {
                    if let Some(why) = tampered(a.connection(), &spec, &input(id), &base, case) {
                        wrong
                            .lock()
                            .unwrap()
                            .push(format!("{id} {} {}: {why}", case["scene"], case["name"]));
                    }
                }
                assert_eq!(stored(&a), base, "{id}: every case is rolled back");
            });
        }
    });
    let wrong = wrong.into_inner().unwrap();
    assert!(
        wrong.is_empty(),
        "{} of {}: {:#?}",
        wrong.len(),
        cases.len(),
        &wrong[..wrong.len().min(20)]
    );
}

/// F2b on 03a473ff, a supported map with 35 rows: when the import's own tables lose the map's metadata, the scene
/// step fails and stores nothing; it is never read as an unsupported map. The same import without the fault stores the
/// 35 rows.
#[test]
fn lost_map_metadata_fails_the_step() {
    if !exports_present("lost_map_metadata_fails_the_step") {
        return;
    }
    let id = "03a473ff";
    let mut a = analysis(id);
    for sql in [
        "DELETE FROM tactic_meta",
        "ALTER TABLE tactic_meta DROP COLUMN supported",
        "UPDATE tactic_meta SET supported = false",
        "DELETE FROM replay_transform",
        "DELETE FROM replay_meta",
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
        let result = a.build_schematics(&input(id), &CancelToken::default());
        a.connection().execute_batch("ROLLBACK").unwrap();
        assert_eq!(result.unwrap_err().kind, ErrorKind::InvalidInput, "{sql}");
        assert!(stored(&a).is_empty(), "{sql}");
    }
    let summary = a
        .build_schematics(&input(id), &CancelToken::default())
        .unwrap();
    assert_eq!((stored(&a).len(), summary.skipped), (35, None));
}

fn fill(template: &Value, args: &Value) -> String {
    let mut sql = template.as_str().unwrap().to_owned();
    for (key, value) in args.as_object().unwrap() {
        let text = value
            .as_str()
            .map_or_else(|| value.to_string(), str::to_owned);
        sql = sql.replace(&format!("{{{key}}}"), &text);
    }
    assert!(!sql.contains('{'), "{sql}");
    sql
}

/// None when the engine stores the reference's row and the tampered source did not survive.
fn tampered(
    con: &Connection,
    spec: &Value,
    input: &SceneInput,
    base: &[Schematic],
    case: &Value,
) -> Option<String> {
    let [team, kind, round] = case["scene"].as_array().unwrap().as_slice() else {
        unreachable!()
    };
    let round = round.as_i64().unwrap();
    let mut one = input.clone();
    one.teams.retain(|t| t.team == team.as_str().unwrap());
    let t = &mut one.teams[0];
    t.candidates
        .retain(|c| c.kind.name() == kind.as_str().unwrap() && c.round == round);
    t.rounds.retain(|r| r.round == round);
    assert_eq!((t.candidates.len(), t.rounds.len()), (1, 1));
    let principle = t.candidates[0].principle.clone();
    let before = base
        .iter()
        .find(|r| r.team == *team.as_str().unwrap() && r.principle == principle && r.round == round)
        .unwrap();

    // the drawn position, read after the ops, or before them when an op clears it (fix round 2, F1b)
    let probe = || -> Option<[f64; 2]> {
        case["probe"].as_array().map(|probe| {
            con.query_row(
                &fill(&spec["probes"][probe[0].as_str().unwrap()], &probe[1]),
                [],
                |r| Ok([r.get(0)?, r.get(1)?]),
            )
            .unwrap()
        })
    };
    let first = case["probe_first"] == true;
    con.execute_batch("BEGIN TRANSACTION").unwrap();
    let early = if first { probe() } else { None };
    for op in case["ops"].as_array().unwrap() {
        let changed = con
            .execute(&fill(&spec["ops"][op[0].as_str().unwrap()], &op[1]), [])
            .unwrap();
        assert!(changed > 0, "{case}");
    }
    let uv = if first { early } else { probe() };
    let result = compute(con, &one, &CancelToken::default());
    con.execute_batch("ROLLBACK").unwrap();
    let (rows, _) = result.unwrap();
    let [row] = rows.as_slice() else {
        return Some("no row".into());
    };
    let value = serde_json::to_value(row).unwrap();
    if digest(con, &value) != case["sha256"].as_str().unwrap() {
        return Some("not the reference's row".into());
    }

    let want = &case["want"];
    if let Some(element) = want["element"].as_array() {
        if !row.drawn() {
            return None;
        }
        let at = |r: &Schematic| {
            let uv = uv.unwrap();
            let hit = |e: &&Value| {
                e["type"] == element[0]
                    && e["layer"] == element[1]
                    && (0..2).all(|i| {
                        e["uv"][i]
                            .as_f64()
                            .is_some_and(|x| (x - uv[i]).abs() <= 6e-6)
                    })
            };
            r.elements.as_array().unwrap().iter().filter(hit).count()
        };
        let gone = if want["drawn"] == true {
            at(row) == 0
        } else {
            at(row) < at(before)
        };
        return (!gone).then(|| "tampered row still drawn".into());
    }
    let before = serde_json::to_value(before).unwrap();
    let changed = want["same"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|f| f.as_str().unwrap())
        .find(|f| value[f] != before[f]);
    if let Some(codes) = want["sim"].as_array() {
        let script = &row.script;
        if !row.drawn() || script.is_null() || row.elements.is_null() {
            return Some("the static image or the actual view is lost".into());
        }
        if let Some(field) = changed {
            return Some(format!("{field} changed"));
        }
        if script["sim"].is_null() {
            let ok = codes.contains(&script["sim_unavailable"]);
            return (!ok).then(|| script["sim_unavailable"].to_string());
        }
        let edits = script["sim"]["edits"].as_array().unwrap();
        let other = want["hold"].is_array()
            && edits
                .iter()
                .all(|e| json!([e["actor"], e["hold"]]) != want["hold"]);
        return (!other).then(|| "the simulation uses the tampered row".into());
    }
    for (field, expected) in want["row"].as_object().unwrap() {
        if &value[field] != expected {
            return Some(format!("{field} is {}", value[field]));
        }
    }
    if let Some(field) = changed {
        return Some(format!("{field} changed"));
    }
    for (code, result) in want["checks"].as_object().into_iter().flatten() {
        let found: Vec<_> = row
            .checks
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| {
                // a moment kind, a player label or an element index (S1-S9)
                let name = c[0].as_str().unwrap();
                let target = match &c[1] {
                    Value::String(s) => s.clone(),
                    Value::Number(n) => n.to_string(),
                    _ => String::new(),
                };
                code == name || *code == format!("{name} {target}")
            })
            .collect();
        if found.is_empty() || found.iter().any(|c| c[3] != *result) {
            return Some(format!("{code}: {found:?}"));
        }
    }
    None
}
