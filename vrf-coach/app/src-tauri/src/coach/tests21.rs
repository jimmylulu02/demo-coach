//! Contract 2.1 in Rust against the committed files and the Python reference (TA-5 phase 3).
//!
//! - `contract_21_vectors`: every vector of `vectors/contract-2.1.json` gives its `expected` result (or the result of
//!   its `same_as` vector), read from the committed file at run time.
//! - `python_rust_parity`: runs `check_vectors.py --json` on the repository (`VRF_COACH_REPO`, set by
//!   `scripts/env.sh` and by `app/scripts/ci.mjs`), proves both sides read the same bytes (SHA-256), and diffs the full result of every vector of
//!   both files (2.0: verdict and code, or the whole repair records; 2.1: verdict and code, or the canonical repair
//!   records and the selected replays) and of the ten 2.1 reference answers.
//! - `references_valid_in_rust`, `requests_match_reference` (aggregates, assessment, verdicts and the compact wire
//!   bytes of every committed 2.1 request), `normalized_reports_revalidate_unchanged` (what `store.rs` relies on).
use super::{dto, facts, items, order::Ordered, validate, validate21};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

fn coach_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../llm/coach")
}

fn read(rel: &str) -> String {
    std::fs::read_to_string(coach_dir().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

fn json_file(rel: &str) -> Value {
    serde_json::from_str(&read(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
}

/// Aggregates, assessment and verdicts rebuilt from the request's own matches and catalog (`check_vectors.rebuild_21`).
pub(super) fn rebuild_21(req: &mut Value) {
    req["aggregates"] = facts::aggregates(req).into();
    req["assessment"] = dto::assessment_rows(req).expect("assessment rows").into();
    req["verdicts"] = validate21::verdict_rows(req).into();
}

fn identities(v: &Value) -> Vec<String> {
    items(&v["identities"])
        .iter()
        .map(|id| id.as_str().unwrap().to_owned())
        .collect()
}

/// `check_vectors.result_21`: the verdict and code, or the canonical repair records and the selected replays (issue
/// replays and the locally derived strength replays, sorted by their Python `json.dumps`).
pub(super) fn result_21(req: &Value, raw: &str, accounts: &[String]) -> Value {
    match validate::response(req, raw, raw.len(), accounts, &[]) {
        Err(f) => json!({"verdict":"invalid","code":f.code}),
        Ok(ok) => {
            let mut replays: Vec<Value> = items(&ok.report["issues"])
                .iter()
                .map(|x| {
                    let r = &x["replay"];
                    json!(["issue", x["principle"], r["match"], r["round"], r["fact"]])
                })
                .collect();
            for (s, r) in items(&ok.report["strengths"])
                .iter()
                .zip(&ok.strength_replays)
            {
                replays.push(json!([
                    "strength",
                    s["principle"],
                    r["match"],
                    r["round"],
                    r["fact"]
                ]));
            }
            assert_eq!(
                items(&ok.report["strengths"]).len(),
                ok.strength_replays.len()
            );
            replays.sort_by_key(validate21::py_dumps);
            json!({"verdict":"valid","repairs":ok.repairs,"replays":replays})
        }
    }
}

/// The 2.0 result with the whole repair records (the committed 2.0 vectors name only the codes).
fn result_20(req: &Value, raw: &str, accounts: &[String]) -> Value {
    match validate::response(req, raw, raw.len(), accounts, &[]) {
        Err(f) => json!({"verdict":"invalid","code":f.code}),
        Ok(ok) => {
            assert!(ok.strength_replays.is_empty());
            json!({"verdict":"valid","repairs":ok.repairs})
        }
    }
}

fn output_text(spec: &Value, v: &Value) -> String {
    if let Some(raw) = v["output_text"].as_str() {
        return raw.to_owned();
    }
    let mut out = spec["outputs"][v["output"].as_str().unwrap()].clone();
    super::tests::patch(&mut out, &v["patch"]);
    out.to_string()
}

struct Spec {
    spec: Value,
    requests: BTreeMap<String, Value>,
}

impl Spec {
    fn load(rel: &str) -> Self {
        let spec = json_file(rel);
        let requests = spec["requests"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, path)| (name.clone(), json_file(path.as_str().unwrap())))
            .collect();
        Self { spec, requests }
    }

    fn vectors(&self) -> &[Value] {
        items(&self.spec["vectors"])
    }

    /// `check_vectors.run_vector_21`.
    fn run_21(&self, v: &Value) -> Value {
        let mut req = self.requests[v["request"].as_str().unwrap()].clone();
        if v["request_patch"].is_array() {
            super::tests::patch(&mut req, &v["request_patch"]);
            rebuild_21(&mut req);
        }
        if v["request_patch_raw"].is_array() {
            super::tests::patch(&mut req, &v["request_patch_raw"]);
        }
        result_21(&req, &output_text(&self.spec, v), &identities(v))
    }

    /// `check_vectors.run_vector` with the whole repair records.
    fn run_20(&self, v: &Value) -> Value {
        let mut req = self.requests[v["request"].as_str().unwrap()].clone();
        if v["request_patch"].is_array() {
            super::tests::patch(&mut req, &v["request_patch"]);
            req["aggregates"] = facts::aggregates(&req).into();
        }
        result_20(&req, &output_text(&self.spec, v), &identities(v))
    }
}

/// `check_vectors.as_expected`.
fn as_expected(got: &Value, want: &Value) -> bool {
    let keys: &[&str] = if want["verdict"] == "invalid" {
        &["verdict", "code"]
    } else if want.get("replays").is_some() {
        &["verdict", "repairs", "replays"]
    } else {
        &["verdict", "repairs"]
    };
    want.as_object().unwrap().len() == keys.len()
        && keys.iter().all(|k| got.get(*k) == want.get(*k))
}

#[test]
fn contract_21_vectors() {
    let spec = Spec::load("vectors/contract-2.1.json");
    let mut results = BTreeMap::<String, Value>::new();
    let mut failed = Vec::new();
    for v in spec.vectors() {
        let name = v["name"].as_str().unwrap();
        let got = spec.run_21(v);
        let ok = match v["same_as"].as_str() {
            Some(other) => results.get(other) == Some(&got),
            None => as_expected(&got, &v["expected"]),
        };
        if !ok {
            failed.push(format!("{name}: got {got}"));
        }
        results.insert(name.to_owned(), got);
    }
    assert!(
        spec.vectors().len() >= 161,
        "2.1 vectors {}",
        spec.vectors().len()
    );
    assert!(
        failed.is_empty(),
        "{} of {} 2.1 vectors failed:\n{}",
        failed.len(),
        spec.vectors().len(),
        failed.join("\n")
    );
}

/// AI2-7f: 6 `observed` lines and 10 en title words are valid in 2.1, 7 lines and 11 words fail with `length`, and
/// every 2.1 prompt states the same line limit (the prompt keeps asking for at most 8 title words).
#[test]
fn ai2_7f_limit_boundaries() {
    let spec = Spec::load("vectors/contract-2.1.json");
    let by_name: BTreeMap<&str, &Value> = spec
        .vectors()
        .iter()
        .map(|v| (v["name"].as_str().unwrap(), v))
        .collect();
    for (name, verdict) in [
        ("valid_observed_six_lines", "valid"),
        ("length_observed_lines", "invalid"),
        ("valid_title_ten_words", "valid"),
        ("length_title_eleven_words", "invalid"),
        ("valid_strength_title_ten_words", "valid"),
        ("length_strength_title_eleven_words", "invalid"),
    ] {
        let v = by_name.get(name).unwrap_or_else(|| panic!("missing vector {name}"));
        let got = spec.run_21(v);
        assert_eq!(got["verdict"], verdict, "{name}: {got}");
        if verdict == "invalid" {
            assert_eq!(got["code"], "length", "{name}: {got}");
        }
    }
    assert_eq!(validate21::OBSERVED_MAX_LINES, 6);
    let n = validate21::OBSERVED_MAX_LINES;
    for (file, phrase, old) in [
        ("prompts/system.zh-CN.md", format!("最多 {n} 行"), "最多 5 行"),
        ("prompts/repair.zh-CN.md", format!("最多 {n} 行"), "最多 5 行"),
        ("prompts/system.en.md", format!("at most {n} lines"), "at most 5 lines"),
        ("prompts/repair.en.md", format!("at most {n} lines"), "at most 5 lines"),
    ] {
        let body = read(file);
        assert!(body.contains(&phrase), "{file} misses {phrase}");
        assert!(!body.contains(old), "{file} still says {old}");
    }
    assert!(read("prompts/system.en.md").contains("`title` (≤8 words)"));
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// The ten 2.1 eval cases: (id, request, reference answer).
fn references() -> Vec<(String, Value, Value)> {
    items(&json_file("eval-2.1/cases.json")["cases"])
        .iter()
        .map(|c| {
            let rel = |key: &str| format!("eval-2.1/{}", c[key].as_str().unwrap());
            (
                c["id"].as_str().unwrap().to_owned(),
                json_file(&rel("input")),
                json_file(&rel("reference")),
            )
        })
        .collect()
}

#[test]
fn python_rust_parity() {
    let repo = std::env::var_os("VRF_COACH_REPO")
        .map(PathBuf::from)
        .expect("set VRF_COACH_REPO (source vrf-coach/scripts/env.sh; ci.mjs sets it): the parity test runs the Python reference");
    let script = repo.join("vrf-coach/llm/coach/check_vectors.py");
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join("parity-py.json");
    // VRF_COACH_PYTHON (CI sets it), else the environment's venv, else the platform's usual command.
    let python = std::env::var_os("VRF_COACH_PYTHON")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("VRF_COACH_VENV")
                .map(|venv| Path::new(&venv).join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python3" }))
                .filter(|p| p.exists())
        })
        .unwrap_or_else(|| (if cfg!(windows) { "python" } else { "python3" }).into());
    let run = std::process::Command::new(&python)
        .arg(&script)
        .arg("--json")
        .arg(&out)
        .output()
        .expect("run the Python reference");
    assert!(
        run.status.success(),
        "check_vectors.py --json failed: {}",
        String::from_utf8_lossy(&run.stderr)
    );
    let py: Value = serde_json::from_slice(&std::fs::read(&out).unwrap()).unwrap();
    // Same bytes on both sides: every file Python read, hashed here from the files the Rust side reads.
    let files = py["sha256"].as_object().unwrap();
    assert!(files.len() >= 20, "Python read {} files", files.len());
    for (rel, digest) in files {
        let here = std::fs::read(coach_dir().join(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"));
        assert_eq!(
            &sha256(&here),
            digest,
            "{rel} differs between the Rust and the Python side"
        );
    }
    let mut diffs = Vec::new();
    let mut counts = BTreeMap::new();
    let mut compare = |label: &str, name: &str, rust: Value, python: &Value| {
        *counts.entry(label.to_owned()).or_insert(0) += 1;
        if &rust != python {
            diffs.push(format!(
                "{label} {name}:\n  rust   {rust}\n  python {python}"
            ));
        }
    };
    let spec20 = Spec::load("vectors/contract-2.0.json");
    for v in spec20.vectors() {
        let name = v["name"].as_str().unwrap();
        compare("2.0", name, spec20.run_20(v), &py["2.0"][name]);
    }
    let spec21 = Spec::load("vectors/contract-2.1.json");
    for v in spec21.vectors() {
        let name = v["name"].as_str().unwrap();
        compare("2.1", name, spec21.run_21(v), &py["2.1"][name]);
    }
    for (id, req, reference) in references() {
        compare(
            "references",
            &id,
            result_21(&req, &reference.to_string(), &[]),
            &py["references"][&id],
        );
    }
    let expected: BTreeMap<String, usize> = ["2.0", "2.1", "references"]
        .iter()
        .map(|k| (k.to_string(), py[*k].as_object().unwrap().len()))
        .collect();
    assert_eq!(counts, expected, "every Python result compared");
    println!("parity: {counts:?}, {} differences", diffs.len());
    assert!(
        diffs.is_empty(),
        "{} Python / Rust differences:\n{}",
        diffs.len(),
        diffs.join("\n")
    );
}

#[test]
fn references_valid_in_rust() {
    let cases = references();
    assert_eq!(cases.len(), 10);
    for (id, req, reference) in cases {
        let got = result_21(&req, &reference.to_string(), &[]);
        assert_eq!(got["verdict"], "valid", "{id}: {got}");
        assert_eq!(got["repairs"], json!([]), "{id}: {got}");
    }
}

/// Every committed 2.1 request (examples and eval inputs): aggregates, assessment and verdicts equal the ones Rust
/// rebuilds from its matches and catalog (`verdicts_match_reference`), the request passes `from_value`, and its
/// compact wire form is byte for byte the Python one (`json.dumps(.., ensure_ascii=False, separators=(',', ':'))`).
#[test]
fn requests_match_reference() {
    let mut files: Vec<String> = [
        "examples-2.1/bb7cd1af.zh-CN.input.json",
        "examples-2.1/three.en.input.json",
    ]
    .map(String::from)
    .to_vec();
    files.extend(
        items(&json_file("eval-2.1/cases.json")["cases"])
            .iter()
            .map(|c| format!("eval-2.1/{}", c["input"].as_str().unwrap())),
    );
    assert_eq!(files.len(), 12);
    for rel in files {
        let text = read(&rel);
        let committed: Value = serde_json::from_str(&text).unwrap();
        let mut rebuilt = committed.clone();
        rebuild_21(&mut rebuilt);
        for key in ["aggregates", "assessment", "verdicts"] {
            assert_eq!(
                rebuilt[key], committed[key],
                "{rel}: {key} differs from the Python reference"
            );
        }
        let request = dto::from_value(committed, &[]).unwrap_or_else(|e| panic!("{rel}: {e:?}"));
        assert_eq!(request.data["contract"], super::CONTRACT);
        assert_eq!(
            request.compact,
            python_compact(&text),
            "{rel}: compact wire bytes"
        );
        let pretty = super::tests::pretty_bytes(&request.data);
        assert!(pretty == text.as_bytes(), "{rel}: pretty bytes");
    }
}

/// Python's compact separators applied to a pretty file: whitespace outside strings removed.
pub(super) fn python_compact(pretty: &str) -> String {
    let mut compact = String::with_capacity(pretty.len());
    let (mut in_string, mut escaped) = (false, false);
    for ch in pretty.chars() {
        if in_string || !ch.is_ascii_whitespace() {
            compact.push(ch);
        }
        if escaped {
            escaped = false;
        } else if in_string && ch == '\\' {
            escaped = true;
        } else if ch == '"' {
            in_string = !in_string;
        }
    }
    compact
}

/// A normalized 2.1 report checks again with no repair, the same report and the same strength replays: `store.rs`
/// re-validates every saved report on open and deletes one that does not.
#[test]
fn normalized_reports_revalidate_unchanged() {
    let spec = Spec::load("vectors/contract-2.1.json");
    let mut checked = 0;
    let mut cases: Vec<(String, Value, String, Vec<String>)> = Vec::new();
    for v in spec.vectors() {
        if v["request_patch"].is_array() || v["request_patch_raw"].is_array() {
            continue;
        }
        let req = spec.requests[v["request"].as_str().unwrap()].clone();
        cases.push((
            v["name"].as_str().unwrap().into(),
            req,
            output_text(&spec.spec, v),
            identities(v),
        ));
    }
    for (id, req, reference) in references() {
        cases.push((id, req, reference.to_string(), vec![]));
    }
    for (name, req, raw, ids) in cases {
        let Ok(first) = validate::response(&req, &raw, raw.len(), &ids, &[]) else {
            continue;
        };
        let again = validate::validate(&req, first.report.clone(), &ids, &[])
            .unwrap_or_else(|f| panic!("{name}: normalized report fails {f:?}"));
        assert!(
            again.repairs.is_empty(),
            "{name}: repairs on the normalized report {:?}",
            again.repairs
        );
        assert_eq!(again.report, first.report, "{name}");
        assert_eq!(again.strength_replays, first.strength_replays, "{name}");
        checked += 1;
    }
    assert!(checked >= 60, "checked {checked}");
}

/// The fact-key maps of `verdicts` follow the catalog fact order, not the sorted order of the engine's `Value`: the
/// committed three-match example has such a row (so `requests_match_reference` covers it), and a fact key outside
/// the principle's facts is not serialized at all.
#[test]
fn verdicts_keep_catalog_fact_order() {
    let req = json_file("examples-2.1/three.en.input.json");
    let unsorted = items(&req["verdicts"]).iter().any(|row| {
        let facts: Vec<&str> = items(&req["catalog"])
            .iter()
            .find(|p| p["id"] == row["principle"])
            .map(|p| {
                items(&p["facts"])
                    .iter()
                    .map(|f| f["key"].as_str().unwrap())
                    .collect()
            })
            .unwrap();
        ["not_done", "done"].iter().any(|side| {
            row[*side].as_object().is_some_and(|m| {
                let sorted: Vec<&str> = m.keys().map(String::as_str).collect();
                let mut catalog: Vec<&str> = Vec::new();
                for k in facts.iter().copied().filter(|k| m.contains_key(*k)) {
                    if !catalog.contains(&k) {
                        catalog.push(k);
                    }
                }
                sorted != catalog
            })
        })
    });
    assert!(
        unsorted,
        "no verdicts row whose catalog fact order differs from the sorted order"
    );
    let mut bad = req.clone();
    bad["verdicts"][0]["not_done"] = json!({"no.such_fact":[1]});
    assert!(serde_json::to_string(&Ordered(&bad)).is_err());
}

/// `validate21::non_integer` (the 2.1 integer policy at step 2) fails every number that is not an i64. That is only
/// the integer policy while the 2.1 output schema has no `number` slot: a new one has to change the walk first.
#[test]
fn output_schema_has_no_number_slot() {
    fn types<'a>(v: &'a Value, out: &mut Vec<&'a str>) {
        match v {
            Value::Object(o) => {
                for (k, x) in o {
                    match (k.as_str(), x) {
                        ("type", Value::String(t)) => out.push(t),
                        ("type", Value::Array(a)) => out.extend(a.iter().filter_map(Value::as_str)),
                        _ => types(x, out),
                    }
                }
            }
            Value::Array(a) => a.iter().for_each(|x| types(x, out)),
            _ => {}
        }
    }
    let schema = json_file("output.schema.json");
    let mut seen = Vec::new();
    types(&schema, &mut seen);
    assert!(seen.contains(&"integer"), "{seen:?}");
    assert!(!seen.contains(&"number"), "{seen:?}");
}

/// TA-6 F: the 7.7 replay times the AI report preview opens, from the function the native `coach_replay_moment`
/// uses (`dto::replay_ms`). For every (replay, anchor team) of the preview fixture
/// (`app/src/fixtures/coach-preview-2.1.json`: the ten 2.1 references and the two 2.0 legacy samples) and every round
/// of that match, every fact key of the cases' catalogs: `"<Team>:<r>:<fact>"` -> engine ms or null. Written to
/// `<dump>/<mid8>/coach-moments.json` beside the TA-4b dumps (`$VRF_COACH_TA4B_QA`, default
/// `~/.vrf-coach/qa/TA-4b/dump`), outside the repository. Times only, no coordinates.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dump_coach_preview_moments() {
    use super::{scenes, Team};
    use std::collections::{BTreeMap, BTreeSet};
    let out = std::env::var_os("VRF_COACH_TA4B_QA")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(std::env::var_os("HOME").unwrap()).join(".vrf-coach/qa/TA-4b/dump")
        });
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../src/fixtures/coach-preview-2.1.json"),
        )
        .expect("preview fixture"),
    )
    .unwrap();
    // (replay prefix) -> team -> rounds played; and the union of the cases' fact keys
    let mut wanted: BTreeMap<String, BTreeMap<String, i64>> = BTreeMap::new();
    let mut keys = BTreeSet::new();
    for (id, case) in fixture["cases"].as_object().unwrap() {
        let input = match id.strip_prefix("legacy-") {
            Some(old) => json_file(&format!("eval/inputs/{old}.input.json")),
            None => json_file(&format!("eval-2.1/inputs/{id}.input.json")),
        };
        for p in items(&input["catalog"]) {
            for f in items(&p["facts"]) {
                keys.insert(f["key"].as_str().unwrap().to_owned());
            }
        }
        for m in items(&input["matches"]) {
            let alias = m["match"].as_str().unwrap();
            let replay = case["aliases"][alias].as_str().unwrap().to_owned();
            let team = case["anchor_teams"][alias].as_str().unwrap().to_owned();
            wanted
                .entry(replay)
                .or_default()
                .insert(team, m["rounds_played"].as_i64().unwrap());
        }
    }
    let (mut some, mut none) = (0, 0);
    for (replay, teams) in &wanted {
        let a = scenes::tests::analysis(replay);
        let mut moments = BTreeMap::new();
        for (team, rounds) in teams {
            let anchor = if team == "Red" { Team::Red } else { Team::Blue };
            for r in 1..=*rounds {
                for key in &keys {
                    let ms = dto::replay_ms(&a.report, anchor, r, key);
                    if ms.is_some() {
                        some += 1;
                    } else {
                        none += 1;
                    }
                    moments.insert(format!("{team}:{r}:{key}"), json!(ms));
                }
            }
        }
        let dir = out.join(&replay[..8]);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("coach-moments.json"),
            serde_json::to_vec(&moments).unwrap(),
        )
        .unwrap();
    }
    println!(
        "TA6 coach moments: {} matches, {some} times, {none} null",
        wanted.len()
    );
    assert_eq!(wanted.len(), 12, "the twelve replays of the preview cases");
}
