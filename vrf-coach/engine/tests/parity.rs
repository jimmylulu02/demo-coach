//! Full local acceptance suite. Without local replays (a clean checkout, CI) each test prints one "skipped" line
//! and returns (P6-1a); with them, any other missing local input is a failure, never skipped.
use demo_coach_engine::{
    analyze, export::export, AccountKey, Analysis, CancelToken, CliExporter, Combined, ErrorKind,
    Options,
};
use duckdb::Connection;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

fn rows(con: &Connection, query: &str) -> Vec<Value> {
    con.prepare(&format!("SELECT to_json(r)::VARCHAR FROM ({query}) r"))
        .unwrap()
        .query_map([], |r| {
            Ok(serde_json::from_str::<Value>(&r.get::<_, String>(0)?).unwrap())
        })
        .unwrap()
        .collect::<std::result::Result<Vec<_>, _>>()
        .unwrap()
}
fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).expect("required fixture missing")).unwrap()
}
fn rounded(mut value: Value, places: usize) -> Value {
    fn go(v: &mut Value, places: usize) {
        match v {
            Value::Number(n) if n.is_f64() => {
                *v = json!(format!("{:.*}", places, n.as_f64().unwrap())
                    .parse::<f64>()
                    .unwrap())
            }
            Value::Array(a) => a.iter_mut().for_each(|v| go(v, places)),
            Value::Object(m) => m.values_mut().for_each(|v| go(v, places)),
            _ => (),
        }
    }
    go(&mut value, places);
    value
}
/// Numeric JSON types may differ (DuckDB writes decimal 0.0 as 0); values must be exact.
fn exact(a: &Value, b: &Value, path: &str) {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => assert_eq!(x.as_f64(), y.as_f64(), "{path}"),
        (Value::Array(x), Value::Array(y)) => {
            assert_eq!(x.len(), y.len(), "{path}: length");
            for (i, (x, y)) in x.iter().zip(y).enumerate() {
                exact(x, y, &format!("{path}[{i}]"));
            }
        }
        (Value::Object(x), Value::Object(y)) => {
            assert_eq!(
                x.keys().collect::<Vec<_>>(),
                y.keys().collect::<Vec<_>>(),
                "{path}: keys"
            );
            for (k, x) in x {
                exact(x, &y[k], &format!("{path}.{k}"));
            }
        }
        _ => assert_eq!(a, b, "{path}"),
    }
}
fn sorted(values: &Value) -> Value {
    let mut v = values.as_array().unwrap().clone();
    // Canonicalize numeric types before sorting JSON event arrays.
    fn normalize(v: &mut Value) {
        match v {
            Value::Number(n) => *v = json!(n.as_f64().unwrap()),
            Value::Array(a) => a.iter_mut().for_each(normalize),
            Value::Object(m) => m.values_mut().for_each(normalize),
            _ => (),
        }
    }
    v.iter_mut().for_each(normalize);
    v.sort_by_key(|v| serde_json::to_string(v).unwrap());
    v.into()
}
fn ranking_projection(value: Value) -> Value {
    let mut v = rounded(value, 2);
    for p in v["players"].as_object_mut().unwrap().values_mut() {
        for r in p["ranked"].as_array_mut().unwrap() {
            for k in ["min_n", "better", "trend"] {
                r.as_object_mut().unwrap().remove(k);
            }
        }
    }
    v
}
fn team_facts(analysis: &Analysis, expected: &Value, replay: &str) {
    let report = &analysis.report;
    for (table, projected) in [
        ("team_exec_facts", &report.team_exec_facts),
        ("team_entrants", &report.team_entrants),
        ("team_round_facts", &report.team_round_facts),
        ("team_left_early", &report.team_left_early),
        ("team_retake_facts", &report.team_retake_facts),
        ("team_retake_arrivals", &report.team_retake_arrivals),
        ("team_comp", &report.team_comp),
    ] {
        let actual = rows(
            analysis.connection(),
            &format!("SELECT * REPLACE (left(match_id::VARCHAR, 8) AS match_id) FROM {table} ORDER BY ALL"),
        );
        exact(
            &rounded(json!(actual), 1),
            &expected[table],
            &format!("{replay}.{table}"),
        );
        let mut projected = json!(projected);
        for row in projected.as_array_mut().unwrap() {
            let id = row["match_id"].as_str().unwrap();
            assert_eq!(
                id,
                report.scoreboard.match_info["match_id"].as_str().unwrap()
            );
            row["match_id"] = json!(replay);
        }
        exact(
            &rounded(projected, 1),
            &expected[table],
            &format!("{replay}.report.{table}"),
        );
    }
}
fn phase1(analysis: &Analysis, expected: &Value, replay: &str) {
    let mut actual = serde_json::to_value(&analysis.report.scoreboard).unwrap();
    actual["match"].as_object_mut().unwrap().remove("match_id");
    for p in actual["players"].as_array_mut().unwrap() {
        p.as_object_mut().unwrap().remove("player_state");
    }
    let mut expected = expected.clone();
    // X2 and X3 are Python-only comparisons against vrfkit's derived helper tables.
    expected["checks"]["summary"]["ok"] =
        json!(expected["checks"]["summary"]["ok"].as_u64().unwrap() - 2);
    exact(&actual, &expected, &format!("{replay}.phase1"));
}
fn detectors(analysis: &Analysis, expected: &Value, replay: &str) {
    let labels: BTreeMap<i64, String> = analysis
        .report
        .scoreboard
        .players
        .iter()
        .map(|p| {
            (
                p["player_state"].as_i64().unwrap(),
                p["key"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    let label = |v: &Value| {
        v.as_i64()
            .and_then(|id| labels.get(&id))
            .map(|s| json!(s))
            .unwrap_or(Value::Null)
    };
    let mut metrics = json!({});
    for row in &analysis.report.detector_compare {
        let player = label(&row["player_state"]).as_str().unwrap().to_owned();
        let metric = row["metric_id"].as_str().unwrap();
        if metrics.get(&player).is_none() {
            metrics[&player] = json!({});
        }
        metrics[&player][metric] = rounded(
            json!({"value":row["value"],"n":row["n"],"reportable":row["reportable"],"peer_median":row["peer_median"],"rank":row["rank_in_match"]}),
            1,
        );
    }
    exact(&metrics, &expected["metrics"], &format!("{replay}.metrics"));
    let events: Vec<Value> = analysis
        .report
        .detector_events
        .iter()
        .map(|r| {
            rounded(
                json!([
                    r["group_id"],
                    r["event_type"],
                    label(&r["player_state"]),
                    r["round_number"],
                    r["time_ms"],
                    label(&r["other_player"]),
                    r["problem"],
                    r["value"]
                ]),
                1,
            )
        })
        .collect();
    exact(
        &sorted(&events.into()),
        &sorted(&expected["events"]),
        &format!("{replay}.detector_events"),
    );
}
fn player_facts(analysis: &Analysis, expected: &Value, replay: &str) {
    let report = serde_json::to_value(&analysis.report).unwrap();
    let labels: BTreeMap<_, _> = analysis
        .report
        .scoreboard
        .players
        .iter()
        .map(|p| (p["player_state"].as_i64().unwrap(), p["key"].clone()))
        .collect();
    for (table, reference) in expected["tables"].as_object().unwrap() {
        let values: Vec<Value> = report[table]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                json!(reference["columns"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| {
                        let key = c.as_str().unwrap();
                        if key == "player_state" {
                            labels[&row[key].as_i64().unwrap()].clone()
                        } else {
                            row[key].clone()
                        }
                    })
                    .collect::<Vec<_>>())
            })
            .collect();
        exact(
            &sorted(&rounded(json!(values), 4)),
            &sorted(&rounded(reference["rows"].clone(), 4)),
            &format!("{replay}.{table}"),
        );
    }
}
fn tactics(analysis: &Analysis, expected: &Value, replay: &str) {
    let con = analysis.connection();
    let labels: BTreeMap<i64, Value> = analysis
        .report
        .scoreboard
        .players
        .iter()
        .map(|p| (p["player_state"].as_i64().unwrap(), p["key"].clone()))
        .collect();
    let label = |v: &Value| {
        v.as_i64()
            .and_then(|n| labels.get(&n))
            .cloned()
            .unwrap_or(Value::Null)
    };
    let collect = |data: &[BTreeMap<String, Value>], columns: &Value, rename: bool| -> Value {
        data.iter()
            .map(|r| {
                Value::Array(
                    columns
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|c| {
                            let c = c.as_str().unwrap();
                            let k = if rename {
                                match c {
                                    "type" => "event_type",
                                    "round" => "round_number",
                                    "order" => "item_order",
                                    _ => c,
                                }
                            } else {
                                c
                            };
                            if k == "player" {
                                label(&r["player_state"])
                            } else if k == "ref"
                                && (r.get("event_type") == Some(&json!("kill"))
                                    || r.get("item") == Some(&json!("opening")))
                            {
                                label(&json!(r[k].as_str().and_then(|s| s.parse::<i64>().ok())))
                            } else {
                                r.get(k).cloned().unwrap_or(Value::Null)
                            }
                        })
                        .collect(),
                )
            })
            .collect()
    };
    let mut actual = json!({
        "map": analysis.report.scoreboard.match_info["map_codename"],
        "callouts": analysis.report.tactic_meta[0]["n_callouts"],
        "zones": rows(con, "SELECT lane || ' ' || region_en AS key, zone FROM callout_zones ORDER BY 1").into_iter().map(|r| (r["key"].as_str().unwrap().to_owned(),r["zone"].clone())).collect::<serde_json::Map<_,_>>(),
        "round_columns":expected["round_columns"], "rounds": rounded(collect(&analysis.report.round_tactics,&expected["round_columns"],false),1),
        "item_columns":expected["item_columns"], "setup_items":collect(&analysis.report.round_setup_items,&expected["item_columns"],true),
        "pattern_columns":expected["pattern_columns"], "patterns":collect(&analysis.report.tactic_patterns,&expected["pattern_columns"],false),
        "event_columns":expected["event_columns"], "events":rounded(collect(&analysis.report.tactic_events,&expected["event_columns"],true),1)
    });
    let mut expected = expected.clone();
    expected.as_object_mut().unwrap().remove("source");
    expected.as_object_mut().unwrap().remove("replay");
    // Keep comparison explicitly keyed by the reference's documented columns.
    exact(&actual, &expected, &format!("{replay}.tactics"));
    actual.take();
}
fn export_parity(con: &Connection, fresh: &Path, reference: &Path) {
    let mut a = read(&fresh.join("manifest.json"));
    let mut b = read(&reference.join("manifest.json"));
    for k in ["source_file", "elapsed_ms"] {
        a.as_object_mut().unwrap().remove(k);
        b.as_object_mut().unwrap().remove(k);
    }
    exact(&a, &b, "manifest");
    for name in [
        "actors",
        "events",
        "fields",
        "movement",
        "net_guids",
        "partials",
    ] {
        let fingerprint = |dir: &Path| {
            let file = dir
                .join(format!("{name}.parquet"))
                .to_string_lossy()
                .replace('\'', "''");
            rows(con,&format!("SELECT count(*) AS n, bit_xor(hash(t))::VARCHAR AS xor_hash, sum(hash(t)::HUGEINT)::VARCHAR AS sum_hash FROM read_parquet('{file}') t"))
        };
        exact(
            &json!(fingerprint(fresh)),
            &json!(fingerprint(reference)),
            name,
        );
        let schema = |dir: &Path| {
            let file = dir
                .join(format!("{name}.parquet"))
                .to_string_lossy()
                .replace('\'', "''");
            rows(con, &format!("SELECT name, type, repetition_type, converted_type, logical_type FROM parquet_schema('{file}')"))
        };
        exact(
            &json!(schema(fresh)),
            &json!(schema(reference)),
            &format!("{name}.schema"),
        );
    }
}
fn privacy(analysis: &Analysis, json: &str) {
    let ids = rows(analysis.connection(), "SELECT subject FROM players");
    let content = json.to_lowercase();
    for id in ids {
        let value = id["subject"].as_str().unwrap().to_lowercase();
        for form in [value.clone(), value.replace('-', "")] {
            assert!(
                !(0..form.len() - 7).any(|i| content.contains(&form[i..i + 8])),
                "private account fragment found"
            );
        }
    }
}
fn replay_parity(analysis: &Analysis, expected: &Value, replay: &str) {
    let con = analysis.connection();
    for (table, reference) in expected["tables"].as_object().unwrap() {
        let mut stmt = con.prepare(&format!("DESCRIBE {table}")).unwrap();
        let desc: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        let floats: Vec<_> = desc
            .iter()
            .filter(|(_, t)| t == "FLOAT" || t == "DOUBLE")
            .map(|(c, _)| format!("round({c},4) AS {c}"))
            .collect();
        let projection = if floats.is_empty() {
            "*".to_owned()
        } else {
            format!("* REPLACE ({})", floats.join(","))
        };
        let query = format!("SELECT {projection} FROM {table}");
        let (count, hash): (i64, String) = con
            .query_row(
                &format!(
                    "SELECT count(*),md5(coalesce(string_agg(h,'' ORDER BY h),'')) FROM \
             (SELECT md5(to_json(r)::VARCHAR) AS h FROM ({query}) r)"
                ),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        let per_round: Vec<_> = if table == "replay_meta" {
            Vec::new()
        } else {
            rows(
                con,
                &format!(
                    "SELECT round_number AS n,count(*) AS c FROM {table} GROUP BY 1 ORDER BY 1"
                ),
            )
            .into_iter()
            .map(|r| json!([r["n"], r["c"]]))
            .collect()
        };
        let actual = json!({"columns":desc.iter().map(|(c,_)|c).collect::<Vec<_>>(),
                            "count":count,"hash":hash,"per_round":per_round});
        exact(&actual, reference, &format!("{replay}.{table}"));
        if let Some(full) = expected.get("full_rounds") {
            if table != "replay_meta" {
                for (n, round) in full.as_object().unwrap() {
                    let n: i64 = n.parse().unwrap();
                    let data: Vec<_> = rows(
                        con,
                        &format!("SELECT * FROM ({query}) WHERE round_number={n} ORDER BY ALL"),
                    )
                    .into_iter()
                    .map(|r| Value::Array(desc.iter().map(|(c, _)| r[c].clone()).collect()))
                    .collect();
                    exact(
                        &json!(data),
                        &round[table],
                        &format!("{replay}.round{n}.{table}"),
                    );
                }
            }
        }
    }
    assert_eq!(
        analysis.replay_round(-1).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    assert_eq!(
        analysis.replay_round(999).unwrap_err().kind,
        ErrorKind::InvalidInput
    );
    let mut largest = (0, 0);
    for row in rows(
        con,
        "SELECT round_number FROM replay_rounds ORDER BY round_number",
    ) {
        let n = row["round_number"].as_i64().unwrap();
        let payload = analysis.replay_round(n).unwrap();
        assert_eq!(payload.round["round_number"], n);
        assert_eq!(payload.players.len(), 10);
        for collection in [
            &payload.frames,
            &payload.utility,
            &payload.utility_active,
            &payload.utility_points,
            &payload.kills,
            &payload.shots,
        ] {
            assert!(collection.iter().all(|r| r["round_number"] == n));
        }
        let bytes = serde_json::to_vec(&payload).unwrap();
        let _: demo_coach_engine::RoundReplay = serde_json::from_slice(&bytes).unwrap();
        privacy(analysis, std::str::from_utf8(&bytes).unwrap());
        if bytes.len() > largest.1 {
            largest = (n, bytes.len());
        }
    }
    eprintln!(
        "REPLAY {replay} sql={:.3}s largest_round={} compact_json_bytes={}",
        analysis.timings.replay_seconds, largest.0, largest.1
    );
}
fn check_design_fields(analysis: &Analysis) {
    for (label, player) in &analysis.report.ranking.players {
        for r in &player.ranked {
            let metric = r.columns["primary_metric"].as_str().unwrap();
            let ps = analysis
                .report
                .scoreboard
                .players
                .iter()
                .find(|p| p["key"] == *label)
                .unwrap()["player_state"]
                .clone();
            let source = analysis
                .report
                .detector_compare
                .iter()
                .find(|d| d["player_state"] == ps && d["metric_id"] == metric)
                .unwrap();
            assert_eq!(r.min_n, source["min_n"].as_i64().unwrap());
            assert_eq!(r.better, source["better"].as_str().unwrap());
        }
    }
}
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
fn is_vrf(p: &Path) -> bool {
    p.extension().is_some_and(|e| e == "vrf")
}

#[test]
fn thirteen_replays_export_golden_and_directory_parity() {
    let Some(replays) = local("VRF_COACH_REPLAYS", is_vrf, "thirteen_replays_export_golden_and_directory_parity")
    else {
        return;
    };
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let golden = root.join("tests/golden");
    let exports = PathBuf::from(
        std::env::var_os("VRF_COACH_EXPORTS").expect("source scripts/env.sh before tests"),
    );
    let tool = PathBuf::from(std::env::var_os("VRFKIT_BIN").expect("VRFKIT_BIN required"));
    assert!(tool.is_file(), "pinned vrfkit missing");
    let me =
        std::env::var("VRF_COACH_ME").expect("local selection required for combined_me golden");
    let options = Options {
        selected: Some(AccountKey::from_local(me)),
        keep: false,
        threads: None,
    };
    let exporter = CliExporter { vrfkit: tool };
    let mut files: Vec<_> = fs::read_dir(&golden)
        .unwrap()
        .map(|p| p.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect();
    files.sort();
    assert_eq!(files.len(), 13);
    let replay_files: Vec<_> = fs::read_dir(&replays)
        .expect("replays missing")
        .map(|p| p.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "vrf"))
        .collect();
    let cancel = CancelToken::default();
    let mut combined = Combined::new().unwrap();
    let mut combined_dirs = Combined::new().unwrap();
    let mut per_match = Vec::new();
    let mut coach_bytes = 0;
    for file in files {
        let replay = file.file_stem().unwrap().to_str().unwrap();
        let input = replay_files
            .iter()
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with(replay))
            .expect("required replay missing");
        let reference = exports.join(replay);
        assert!(
            reference.join("manifest.json").is_file(),
            "required reference export missing"
        );
        let mut stages = Vec::new();
        let state = std::cell::RefCell::new(&mut stages);
        let a = analyze(
            input,
            &exporter,
            &options,
            &|s| state.borrow_mut().push(s),
            &cancel,
        )
        .expect("replay analysis failed");
        assert_eq!(
            stages,
            vec![
                demo_coach_engine::Stage::Exporting,
                demo_coach_engine::Stage::Analyzing,
                demo_coach_engine::Stage::Ranking,
                demo_coach_engine::Stage::Done
            ]
        );
        // Get the private input path from the view only for local export parity.
        let sql: String = a
            .connection()
            .query_row(
                "SELECT sql FROM duckdb_views() WHERE view_name = 'movement'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let start = sql.find("read_parquet('").unwrap() + "read_parquet('".len();
        let path = sql[start..].split("')").next().unwrap().replace("''", "'");
        let fresh = Path::new(&path).parent().unwrap().to_path_buf();
        export_parity(a.connection(), &fresh, &reference);
        phase1(&a, &read(&file), replay);
        detectors(
            &a,
            &read(&golden.join("detectors").join(format!("{replay}.json"))),
            replay,
        );
        player_facts(
            &a,
            &read(&golden.join("player_facts").join(format!("{replay}.json"))),
            replay,
        );
        team_facts(
            &a,
            &read(&golden.join("team_facts").join(format!("{replay}.json"))),
            replay,
        );
        let report = &a.report;
        let (kills, trades): (i64, i64) = a
            .connection()
            .query_row(
                "SELECT sum(deaths)::BIGINT, sum(deaths_traded_3s)::BIGINT FROM team_round_facts",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            (report.coach_kills.len() + report.coach_falls.len()) as i64,
            kills,
            "{replay} coach deaths"
        );
        assert_eq!(
            report.coach_kills.iter().filter(|k| k.traded).count() as i64,
            trades,
            "{replay} coach traded deaths"
        );
        coach_bytes += serde_json::to_vec(&report.coach_kills).unwrap().len()
            + serde_json::to_vec(&report.coach_economy).unwrap().len()
            + serde_json::to_vec(&report.coach_rounds).unwrap().len();
        tactics(
            &a,
            &read(&golden.join("tactics").join(format!("{replay}.json"))),
            replay,
        );
        replay_parity(
            &a,
            &read(&golden.join("replay").join(format!("{replay}.json"))),
            replay,
        );
        exact(
            &ranking_projection(serde_json::to_value(&a.report.ranking).unwrap()),
            &read(&golden.join("ranking").join(format!("{replay}.json"))),
            &format!("{replay}.ranking"),
        );
        check_design_fields(&a);
        privacy(&a, &serde_json::to_string(&a.report).unwrap());
        combined.append(&a).unwrap();
        assert_eq!(
            combined.append(&a).unwrap_err().kind,
            ErrorKind::DuplicateMatch
        );
        let b = analyze(
            &reference,
            &CliExporter {
                vrfkit: PathBuf::from("missing-tool"),
            },
            &options,
            &|_| {},
            &cancel,
        )
        .unwrap();
        exact(
            &serde_json::to_value(&a.report).unwrap(),
            &serde_json::to_value(&b.report).unwrap(),
            &format!("{replay}.directory"),
        );
        combined_dirs.append(&b).unwrap();
        for n in [0, 1] {
            exact(
                &serde_json::to_value(a.replay_round(n).unwrap()).unwrap(),
                &serde_json::to_value(b.replay_round(n).unwrap()).unwrap(),
                &format!("{replay}.directory_round{n}"),
            );
        }
        per_match.push((
            a.report.scoreboard.match_info["match_id"].clone(),
            a.report.scoreboard.players.clone(),
            a.report.detector_compare.clone(),
        ));
        eprintln!("TIMING {replay} export={:.3}s pipeline={:.3}s ranking={:.3}s directory_pipeline={:.3}s",a.timings.export_seconds,a.timings.pipeline_seconds,a.timings.ranking_seconds,b.timings.pipeline_seconds);
        let before = serde_json::to_value(a.replay_round(0).unwrap()).unwrap();
        // Simulate the app releasing owned Parquet without depending on its
        // separate cache-management API. Replay reads must use materialized tables.
        fs::remove_dir_all(&fresh).unwrap();
        exact(
            &serde_json::to_value(a.replay_round(0).unwrap()).unwrap(),
            &before,
            &format!("{replay}.round_after_discard"),
        );
        drop(a);
        assert!(!fresh.exists(), "job export not cleaned");
    }
    eprintln!("coach report collections: {coach_bytes} bytes across 13 matches");
    let report = combined.report(options.selected.as_ref(), &cancel).unwrap();
    exact(
        &serde_json::to_value(&report).unwrap(),
        &serde_json::to_value(
            combined_dirs
                .report(options.selected.as_ref(), &cancel)
                .unwrap(),
        )
        .unwrap(),
        "combined directory",
    );
    exact(
        &ranking_projection(serde_json::to_value(&report).unwrap()),
        &read(&golden.join("ranking/combined_me.json")),
        "combined golden",
    );
    for r in &report.players["me"].ranked {
        let ids: HashSet<_> = r.columns["match_ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let trend = r.trend.as_ref().unwrap();
        assert_eq!(trend.len(), ids.len());
        for t in trend {
            assert!(ids.contains(t.match_id.as_str()));
            let (_, players, metrics) = per_match
                .iter()
                .find(|(id, _, _)| *id == t.match_id)
                .unwrap();
            let ps = players.iter().find(|p| p["is_me"] == true).unwrap()["player_state"].clone();
            let d = metrics
                .iter()
                .find(|d| d["player_state"] == ps && d["metric_id"] == r.columns["primary_metric"])
                .unwrap();
            exact(
                &json!({"value":t.value,"peer":t.peer,"n":t.n}),
                &rounded(
                    json!({"value":d["value"],"peer":d["peer_median"],"n":d["n"]}),
                    2,
                ),
                "trend source",
            );
        }
    }
    eprintln!("PARITY: 13 exports, 13 phase-1, 13 detector, 13 ranking, 13 tactics, 13 replay, combined_me, 13 directory inputs; no skips");
}

#[test]
fn compacted_analyses_preserve_replays_and_combined_golden() {
    let Some(exports) = local("VRF_COACH_EXPORTS", Path::is_dir, "compacted_analyses_preserve_replays_and_combined_golden")
    else {
        return;
    };
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let golden = root.join("tests/golden/ranking");
    let me =
        AccountKey::from_local(std::env::var("VRF_COACH_ME").expect("local selection required"));
    let cancel = CancelToken::default();
    let mut files: Vec<_> = fs::read_dir(&golden)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| {
            p.extension().is_some_and(|e| e == "json") && p.file_stem().unwrap() != "combined_me"
        })
        .collect();
    files.sort();
    assert_eq!(files.len(), 13);
    let mut analyses = Vec::new();
    for file in files {
        let replay = file.file_stem().unwrap().to_str().unwrap();
        let mut analysis = analyze(
            &exports.join(replay),
            &CliExporter {
                vrfkit: "unused-tool".into(),
            },
            &Options::default(),
            &|_| {},
            &cancel,
        )
        .unwrap();
        let before = if ["bb7cd1af", "e79d7399"].contains(&replay) {
            rows(
                analysis.connection(),
                "SELECT round_number FROM replay_rounds ORDER BY round_number",
            )
            .iter()
            .map(|r| {
                let n = r["round_number"].as_i64().unwrap();
                (
                    n,
                    serde_json::to_value(analysis.replay_round(n).unwrap()).unwrap(),
                )
            })
            .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        let report = serde_json::to_value(&analysis.report).unwrap();
        analysis.discard_export().unwrap();
        analysis.compact().unwrap();
        // Compaction is repeatable and never changes materialized results.
        analysis.compact().unwrap();
        exact(
            &serde_json::to_value(&analysis.report).unwrap(),
            &report,
            "compacted report",
        );
        for (n, expected) in before {
            exact(
                &serde_json::to_value(analysis.replay_round(n).unwrap()).unwrap(),
                &expected,
                &format!("{replay}.compacted_round{n}"),
            );
        }
        assert_eq!(
            analysis
                .connection()
                .query_row("SELECT current_setting('threads')::BIGINT", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert!(analysis
            .connection()
            .prepare("SELECT * FROM player_movement")
            .is_err());
        analyses.push(analysis);
    }
    let mut combined = Combined::new().unwrap();
    for analysis in &analyses {
        combined.append(analysis).unwrap();
    }
    exact(
        &ranking_projection(
            serde_json::to_value(combined.report(Some(&me), &cancel).unwrap()).unwrap(),
        ),
        &read(&golden.join("combined_me.json")),
        "combined compacted golden",
    );
}

#[test]
fn export_errors_and_cancellation_cleanup() {
    let Some(replays) = local("VRF_COACH_REPLAYS", is_vrf, "export_errors_and_cancellation_cleanup") else {
        return;
    };
    let cache = PathBuf::from(std::env::var_os("VRF_COACH_HOME").expect("source env.sh"));
    let job = tempfile::Builder::new()
        .prefix("engine-errors-")
        .tempdir_in(cache)
        .unwrap();
    let tool = PathBuf::from(std::env::var_os("VRFKIT_BIN").expect("pinned tool required"));
    assert!(tool.is_file());
    let out = job.path().join("out");
    let cancel = CancelToken::default();
    assert_eq!(
        export(&tool, &job.path().join("missing"), &out, &|_| {}, &cancel)
            .unwrap_err()
            .kind,
        ErrorKind::NotFound
    );
    let replay = fs::read_dir(replays)
        .unwrap()
        .map(|p| p.unwrap().path())
        .find(|p| p.extension().is_some_and(|e| e == "vrf"))
        .unwrap();
    assert_eq!(
        export(
            &job.path().join("missing-tool"),
            &replay,
            &out,
            &|_| {},
            &cancel
        )
        .unwrap_err()
        .kind,
        ErrorKind::ToolMissing
    );
    let truncated = job.path().join("truncated.vrf");
    fs::write(&truncated, &fs::read(&replay).unwrap()[..128]).unwrap();
    assert_eq!(
        export(&tool, &truncated, &out, &|_| {}, &cancel)
            .unwrap_err()
            .kind,
        ErrorKind::Corrupt
    );
    fs::remove_file(&truncated).unwrap();
    let token = cancel.clone();
    let worker = thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        token.cancel();
    });
    assert_eq!(
        export(&tool, &replay, &out, &|_| {}, &cancel)
            .unwrap_err()
            .kind,
        ErrorKind::Cancelled
    );
    worker.join().unwrap();
    assert_eq!(
        fs::read_dir(job.path()).unwrap().count(),
        0,
        "cancel/failure left export or sibling staging"
    );
}
