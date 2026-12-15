use super::{
    dto::{self, Source, Team},
    order::Ordered,
    tests21::python_compact,
};
use demo_coach_engine::{analyze, Analysis, CancelToken, CliExporter, Options};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashMap, path::PathBuf};

type Selection = (&'static str, Team, Option<&'static str>);
const ONE: &[Selection] = &[("bb7cd1af", Team::Blue, Some("Blue Phoenix"))];
const THREE: &[Selection] = &[
    ("e79d7399", Team::Blue, None),
    ("56562afd", Team::Blue, Some("Blue Phoenix")),
    ("1c6279a5", Team::Red, Some("Red Clove")),
];
/// Rounds the builder's guard empties (`exec` null with a plant): the committed 2.1 inputs are built with it.
const GUARDED: &[(&str, i64)] = &[("1c6279a5", 3), ("9cf73d54", 12)];

/// Contract 2.1 (TA-5 phase 3, ruling 1): the Rust builder rebuilds the two 2.1 examples and the ten 2.1 eval inputs
/// from the local replays byte for byte, with no in-memory patch (the 2.0 comparison and its `GUARDED` patch are
/// retired). Each replay anchor of a fact agrees with `has_moment`; the guard holds on the engine data.
#[test]
#[ignore = "requires local replay exports in VRF_COACH_EXPORTS; run explicitly with --ignored"]
fn dto_matches_examples_and_eval_inputs() {
    let home = std::env::var_os("VRF_COACH_EXPORTS").expect("set VRF_COACH_EXPORTS");
    let exports = PathBuf::from(home);
    let evals: &[(&str, &[Selection])] = &[
        ("01-lotus-zh", ONE),
        (
            "02-single-en",
            &[("b4bb658f", Team::Blue, Some("Blue Sage"))],
        ),
        ("03-nofocus-zh", &[("9cf73d54", Team::Blue, None)]),
        ("04-afk-zh", &[("1c6279a5", Team::Red, Some("Red Clove"))]),
        ("05-comp-en", &[("1a35fead", Team::Red, Some("Red KAY/O"))]),
        ("06-three-en", THREE),
        (
            "07-three-zh",
            &[
                ("ddbfe841", Team::Red, Some("Red Omen")),
                ("4a1fad2d", Team::Blue, Some("Blue Sova")),
                ("bfd96ba4", Team::Blue, Some("Blue Sova")),
            ],
        ),
        (
            "08-five-zh",
            &[
                ("e79d7399", Team::Blue, Some("Blue Phoenix")),
                ("bb7cd1af", Team::Blue, Some("Blue Phoenix")),
                ("1ec8306c", Team::Red, Some("Red Cypher")),
                ("03a473ff", Team::Red, Some("Red Sage")),
                ("9cf73d54", Team::Blue, Some("Blue Clove")),
            ],
        ),
        ("09-zero-en", &[("bfd96ba4", Team::Blue, Some("Blue Sova"))]),
        (
            "10-pooled-zh",
            &[
                ("9cf73d54", Team::Blue, Some("Blue Clove")),
                ("1c6279a5", Team::Red, Some("Red Clove")),
            ],
        ),
    ];
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../llm/coach");
    let mut loaded = HashMap::<&str, Analysis>::new();
    let sidecar = CliExporter {
        vrfkit: std::env::var_os("VRFKIT_BIN").unwrap().into(),
    };
    let fixtures = [
        ("examples-2.1/bb7cd1af.zh-CN.input.json".into(), ONE),
        ("examples-2.1/three.en.input.json".into(), THREE),
    ]
    .into_iter()
    .chain(
        evals
            .iter()
            .map(|(id, matches)| (format!("eval-2.1/inputs/{id}.input.json"), *matches)),
    );
    let mut rebuilt = 0;
    for (file, selected) in fixtures {
        for &(id, _, _) in selected {
            loaded.entry(id).or_insert_with(|| {
                let mut analysis = analyze(
                    &exports.join(id),
                    &sidecar,
                    &Options::default(),
                    &|_| {},
                    &CancelToken::default(),
                )
                .unwrap_or_else(|e| panic!("import {id}: {:?}", e.kind));
                analysis.compact().expect("compact analysis");
                analysis
            });
        }
        let expected = std::fs::read_to_string(root.join(&file)).expect("fixture bytes");
        let template: Value = serde_json::from_str(&expected).expect("fixture JSON");
        let mut accounts = Vec::new();
        // Reverse picker input so the test also checks newest-first alias assignment.
        let mut sources: Vec<_> = selected
            .iter()
            .rev()
            .map(|&(id, anchor, label)| {
                let analysis = &loaded[id];
                accounts.extend(
                    analysis
                        .identities
                        .iter()
                        .map(|p| p.account.local_settings_value().to_owned()),
                );
                let report = &analysis.report;
                let focus = label.map(|label| {
                    report
                        .scoreboard
                        .players
                        .iter()
                        .find(|p| p["key"] == label)
                        .and_then(|p| p["player_state"].as_i64())
                        .expect("focus player")
                });
                Source {
                    report,
                    anchor,
                    focus,
                }
            })
            .collect();
        let request = dto::build(
            &mut sources,
            template["language"].as_str().unwrap(),
            &accounts,
        )
        .unwrap_or_else(|e| panic!("build {file}: {e:?}"));
        assert_eq!(request.data["contract"], super::CONTRACT);
        assert_same(&request.data, &template, "");
        let pretty = pretty_bytes(&request.data);
        let diff = pretty
            .iter()
            .zip(expected.bytes())
            .position(|(a, b)| *a != b);
        assert!(
            diff.is_none() && pretty.len() == expected.len(),
            "{file} bytes: first mismatch {diff:?}, size {} != {}",
            pretty.len(),
            expected.len()
        );
        assert!(
            request.compact == python_compact(&expected),
            "{file} compact bytes differ"
        );
        rebuilt += 1;
        for (m, source) in super::items(&request.data["matches"]).iter().zip(sources) {
            for r in super::items(&m["rounds"]) {
                let round = r["r"].as_i64().unwrap();
                for p in super::items(&request.data["catalog"]) {
                    for f in super::items(&p["facts"]) {
                        let key = f["key"].as_str().unwrap();
                        assert_eq!(
                            dto::replay_ms(source.report, source.anchor, round, key).is_some(),
                            super::facts::has_moment(r, key),
                            "{file} replay anchor {} R{round} {key}",
                            m["match"],
                        );
                    }
                }
            }
        }
    }
    assert_eq!(rebuilt, 12, "two 2.1 examples and ten 2.1 eval inputs");

    // Verify both views and both languages on the original engine data.
    for &(replay, round) in GUARDED {
        let report = &loaded[replay].report;
        for anchor in [Team::Blue, Team::Red] {
            for language in ["zh-CN", "en"] {
                let request = dto::build(
                    &mut [Source {
                        report,
                        anchor,
                        focus: None,
                    }],
                    language,
                    &[],
                )
                .expect("guarded DTO");
                let r = super::items(&request.data["matches"][0]["rounds"])
                    .iter()
                    .find(|r| r["r"] == round)
                    .unwrap();
                assert!(
                    r["exec"].is_null(),
                    "{replay} {anchor:?} {language} R{round}"
                );
                assert!(
                    !r["plant"].is_null(),
                    "{replay} {anchor:?} {language} R{round}"
                );
                assert!(dto::replay_ms(report, anchor, round, "entry.dry").is_none());
                assert!(dto::replay_ms(report, anchor, round, "plant.post_util").is_some());
            }
        }
    }
}

pub(super) fn pretty_bytes(request: &Value) -> Vec<u8> {
    let mut pretty = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b" ");
    Ordered(request)
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut pretty,
            formatter,
        ))
        .unwrap();
    pretty.push(b'\n');
    pretty
}

fn assert_same(actual: &Value, expected: &Value, path: &str) {
    if actual == expected {
        return;
    }
    if let (Some(a), Some(b)) = (actual.as_object(), expected.as_object()) {
        assert_eq!(
            a.keys().collect::<Vec<_>>(),
            b.keys().collect::<Vec<_>>(),
            "field set {path}"
        );
        for (key, value) in b {
            assert_same(&a[key], value, &format!("{path}/{key}"));
        }
    } else if let (Some(a), Some(b)) = (actual.as_array(), expected.as_array()) {
        assert_eq!(a.len(), b.len(), "array length {path}");
        for (i, (a, b)) in a.iter().zip(b).enumerate() {
            assert_same(a, b, &format!("{path}/{i}"));
        }
    } else {
        assert_eq!(actual, expected, "mismatch at {path}");
    }
}

// Frozen contract 2.0 (saved 2.0 reports): its 51 vectors and their two example requests.
const VECTORS: &str = include_str!("../../../../llm/coach/vectors/contract-2.0.json");
const THREE_EN: &str = include_str!("../../../../llm/coach/examples/three.en.input.json");
const ONE_ZH: &str = include_str!("../../../../llm/coach/examples/bb7cd1af.zh-CN.input.json");
// Contract 2.1: what every new request, body and saved report uses.
const VECTORS_21: &str = include_str!("../../../../llm/coach/vectors/contract-2.1.json");
const THREE_EN_21: &str = include_str!("../../../../llm/coach/examples-2.1/three.en.input.json");
const ONE_ZH_21: &str =
    include_str!("../../../../llm/coach/examples-2.1/bb7cd1af.zh-CN.input.json");
const SAVED_2_0: &str = include_str!("../../tests/fixtures/coach-2.0-saved.json");

/// The one-match 2.1 example request and the 2.1 `valid_zh` output (transport tests).
pub(super) fn zh_report() -> (Value, String) {
    let vectors: Value = serde_json::from_str(VECTORS_21).unwrap();
    let input = serde_json::from_str(ONE_ZH_21).unwrap();
    (input, vectors["outputs"]["valid_zh"].to_string())
}

pub(super) fn patch(doc: &mut Value, ops: &Value) {
    for op in super::items(ops) {
        let location = op["path"].as_str().unwrap();
        let (path, last) = location.rsplit_once('/').unwrap();
        let target = doc.pointer_mut(path).unwrap();
        let key = last.replace("~1", "/").replace("~0", "~");
        let action = op["op"].as_str().unwrap();
        if let Some(a) = target.as_array_mut() {
            let i = if key == "-" {
                a.len()
            } else {
                key.parse::<usize>().unwrap()
            };
            match action {
                "add" => a.insert(i, op["value"].clone()),
                "replace" => a[i] = op["value"].clone(),
                "remove" => {
                    a.remove(i);
                }
                _ => panic!("bad patch action"),
            }
        } else {
            let obj = target.as_object_mut().unwrap();
            if action == "remove" {
                obj.remove(&key);
            } else {
                obj.insert(key, op["value"].clone());
            }
        }
    }
}

#[test]
fn all_contract_vectors() {
    use serde_json::json;
    let vectors: Value = serde_json::from_str(VECTORS).unwrap();
    let requests: HashMap<&str, Value> = [
        ("one", serde_json::from_str(ONE_ZH).unwrap()),
        ("three", serde_json::from_str(THREE_EN).unwrap()),
    ]
    .into();
    let saved = super::items(&vectors["vectors"]);
    assert_eq!(saved.len(), 51);
    for v in saved {
        let mut request = requests[v["request"].as_str().unwrap()].clone();
        if v["request_patch"].is_array() {
            patch(&mut request, &v["request_patch"]);
            request["aggregates"] = super::facts::aggregates(&request).into();
        }
        let output = if let Some(raw) = v["output_text"].as_str() {
            raw.to_owned()
        } else {
            let mut out = vectors["outputs"][v["output"].as_str().unwrap()].clone();
            patch(&mut out, &v["patch"]);
            out.to_string()
        };
        let accounts = super::items(&v["identities"])
            .iter()
            .map(|id| id.as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        let result = super::validate::response(&request, &output, output.len(), &accounts, &[]);
        let result = match result {
            Ok(ok) => {
                json!({"verdict":"valid","repairs":ok.repairs.iter().map(|r| &r["code"]).collect::<Vec<_>>()})
            }
            Err(fail) => json!({"verdict":"invalid","code":fail.code}),
        };
        assert_eq!(v["expected"], result, "vector {}", v["name"]);
    }
}

/// The three-match 2.1 example request.
pub(super) fn en_request() -> dto::Request {
    dto::from_value(serde_json::from_str(THREE_EN_21).unwrap(), &[]).unwrap()
}

/// The 2.1 `valid_en` output for `en_request`.
pub(super) fn en_response() -> Value {
    let vectors: Value = serde_json::from_str(VECTORS_21).unwrap();
    vectors["outputs"]["valid_en"].clone()
}

pub(super) fn config(provider: crate::llm::Provider) -> crate::llm::Config {
    crate::llm::Config {
        model: provider.config()["model"].as_str().unwrap().into(),
        provider,
        language: "en".into(),
        effort: None,
        detail: None,
    }
}

/// The expected body text: the snapshot `Value` serialized, with the output schema in the file's key order (the file
/// has no whitespace inside its strings, so dropping all whitespace keeps every key and value).
fn with_file_order(expected: &Value, schema: &Value) -> String {
    let wire: String = super::OUTPUT_SCHEMA.split_ascii_whitespace().collect();
    expected.to_string().replacen(&schema.to_string(), &wire, 1)
}

/// The DeepSeek system prompt with the schema text in the file's key order.
fn deepseek_system(prompt: &str) -> String {
    let wire: String = super::OUTPUT_SCHEMA.split_ascii_whitespace().collect();
    format!("{prompt}\nRequired JSON schema: {wire}")
}

#[test]
fn provider_body_snapshots_and_price_tiers() {
    use super::wire;
    use crate::llm::{self, Provider};
    use serde_json::json;
    let request = en_request();
    let schema: Value = serde_json::from_str(super::OUTPUT_SCHEMA).unwrap();
    let cfg = Provider::Openai.config();
    let price = |tokens| llm::price(&cfg, tokens, 32768);
    assert!((price(272_000.0) - 0.87168).abs() < 1e-9);
    assert!((price(272_001.0) - 1.579524).abs() < 1e-9);
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let c = config(provider.clone());
        let body = wire::body(&c, &request, None).unwrap();
        let prompt = include_str!("../../../../llm/coach/prompts/system.en.md");
        let data = json!({"role":"user","content":request.compact});
        let expected = match provider {
            Provider::Anthropic => json!({
                "model":c.model,"max_tokens":32768,"stream":true,"system":prompt,"messages":[data],
                "output_config":{"effort":"medium","format":{"type":"json_schema","schema":schema}}
            }),
            Provider::Openai => json!({
                "model":c.model,"max_output_tokens":32768,"stream":true,"store":false,"reasoning":{"effort":"medium"},
                "instructions":prompt,"input":[data],
                "text":{"format":{"type":"json_schema","name":"demo_coach_team_report","strict":true,"schema":schema}}
            }),
            Provider::Deepseek => json!({
                "model":c.model,"max_tokens":32768,"stream":true,"stream_options":{"include_usage":true},
                "messages":[{"role":"system","content":deepseek_system(&prompt)},data],
                "thinking":{"type":"enabled"},"response_format":{"type":"json_object"}
            }),
        };
        assert!(
            body.body == with_file_order(&expected, &schema),
            "{} request body differs",
            provider.id()
        );
        assert_eq!(body.bytes, body.body.len());
        assert_eq!(body.hash, llm::hash(&body.body));
        assert_eq!(body.summary.matches.len(), 3);
        assert_eq!(body.summary.matches[0].alias, "M1");
        assert_eq!(request.data["contract"], "2.1");
        assert!(!body.body.contains("`consistency`"));
        // A 2.1-only code (TEAM_ASSESSMENT 5.4 step 9) and its path.
        let failure = super::validate::Failure::new("consistency", "/issues");
        let repair = wire::body(&c, &request, Some(&failure)).unwrap();
        assert_ne!(repair.hash, body.hash);
        assert!(
            repair.body.contains("`consistency`") && repair.body.contains("`/issues`"),
            "{} repair body",
            provider.id()
        );
        assert!(repair.summary.repair);
        assert!(repair.cost.unwrap().envelope_usd > body.cost.unwrap().envelope_usd);
    }
}

/// Object keys of a JSON text in the order they are written (string-aware scan: a string followed by `:` is a key).
fn keys_in_order(text: &str) -> Vec<String> {
    let (mut keys, mut chars) = (Vec::new(), text.char_indices().peekable());
    while let Some((i, ch)) = chars.next() {
        if ch != '"' {
            continue;
        }
        let mut escaped = false;
        let mut end = i;
        for (j, c) in chars.by_ref() {
            if escaped {
                escaped = false
            } else if c == '\\' {
                escaped = true
            } else if c == '"' {
                end = j;
                break;
            }
        }
        while chars.peek().is_some_and(|(_, c)| c.is_whitespace()) {
            chars.next();
        }
        if chars.peek().is_some_and(|(_, c)| *c == ':') {
            keys.push(text[i + 1..end].to_owned());
        }
    }
    keys
}

/// The balanced JSON object that starts at `start` (string-aware).
fn object_at(text: &str, start: usize) -> &str {
    let (mut depth, mut in_string, mut escaped) = (0, false, false);
    for (i, c) in text[start..].char_indices() {
        if in_string {
            if escaped {
                escaped = false
            } else if c == '\\' {
                escaped = true
            } else if c == '"' {
                in_string = false
            }
            continue;
        }
        match c {
            '"' => in_string = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return &text[start..start + i + 1];
                }
            }
            _ => (),
        }
    }
    panic!("unbalanced object")
}

/// The output schema goes out with the keys in the file's order, which is the order the prompts and their example
/// write the report in (`contract, language, summary, issues, strengths, next_match`; `principle, title, observed,
/// ...`). Anthropic and OpenAI structured outputs write keys in schema order, so a sorted schema made the model write
/// `issues` first and `summary` last, and `confidence` / `evidence` before `principle` (AI2-7d). DeepSeek reads the
/// schema as text in the system prompt and gets the same order.
#[test]
fn output_schema_is_sent_in_file_order() {
    use super::wire;
    use crate::llm::Provider;
    let request = en_request();
    let file: Value = serde_json::from_str(super::OUTPUT_SCHEMA).unwrap();
    let file_keys = keys_in_order(super::OUTPUT_SCHEMA);
    let head = ["type", "properties", "contract", "type", "enum", "language", "type", "enum"];
    assert_eq!(file_keys[..8], head);
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let body = wire::body(&config(provider.clone()), &request, None).unwrap();
        let sent: Value = serde_json::from_str(&body.body).unwrap();
        let prompt;
        let text = match provider {
            Provider::Deepseek => {
                prompt = sent["messages"][0]["content"].as_str().unwrap().to_owned();
                let at = prompt.find("Required JSON schema: ").unwrap() + "Required JSON schema: ".len();
                object_at(&prompt, at)
            }
            _ => object_at(&body.body, body.body.find(r#""schema":{"#).unwrap() + r#""schema":"#.len()),
        };
        assert_eq!(serde_json::from_str::<Value>(text).unwrap(), file, "{}", provider.id());
        assert_eq!(keys_in_order(text), file_keys, "{} schema key order", provider.id());
        assert_eq!(body.schema_hash, crate::llm::hash(text), "{}", provider.id());
    }
}

#[test]
fn privacy_blocks_request_and_normalized_response() {
    let ids = vec!["affacebb-cafe-dead-beef-aaaaabcdefaa".into()];
    let request = en_request();
    let mut input = request.data.clone();
    input["matches"][2]["map"] = "affacebb".into();
    assert_eq!(
        dto::from_value(input, &ids).err(),
        Some(dto::InputError::Privacy)
    );
    let mut out = en_response();
    out["summary"] = "An affacebb appears here.".into();
    let raw = out.to_string();
    let result = super::validate::response(&request.data, &raw, raw.len(), &ids, &[]);
    assert_eq!(result.unwrap_err().code, "privacy");
    let result = super::validate::response(&request.data, "bad", 32 * 1024 * 1024 + 1, &[], &[]);
    assert_eq!(result.unwrap_err().code, "too_large");
}

fn replays(hashes: &[u32], team: Team) -> Vec<super::store::Replay> {
    hashes
        .iter()
        .map(|i| super::store::Replay {
            replay_hash: format!("{i:064x}"),
            anchor_team: team,
        })
        .collect()
}

/// A 2.1 report saved through the normal path (no network): body, validation, `Saved::new`.
fn saved_21(
    request: &dto::Request,
    output: Value,
    language: &str,
    provider: crate::llm::Provider,
    replays: Vec<super::store::Replay>,
) -> super::store::Saved {
    let c = crate::llm::Config {
        language: language.into(),
        ..config(provider)
    };
    let body = super::wire::body(&c, request, None).unwrap();
    let normalized = super::validate::validate(&request.data, output, &[], &[]).unwrap();
    assert!(normalized.repairs.is_empty());
    super::store::Saved::new(
        c,
        replays,
        &body,
        crate::llm::hash(&request.compact),
        normalized,
        serde_json::json!({}),
    )
}

fn zh_request_21() -> dto::Request {
    dto::from_value(serde_json::from_str(ONE_ZH_21).unwrap(), &[]).unwrap()
}

fn zh_output_21() -> Value {
    serde_json::from_str::<Value>(VECTORS_21).unwrap()["outputs"]["valid_zh"].clone()
}

/// Write a saved file under the id its own fields give (contract, catalog, language, replays): as `Store::save` would.
fn write_saved(root: &std::path::Path, saved: &Value) -> String {
    let replays: Vec<super::store::Replay> =
        serde_json::from_value(saved["replays"].clone()).unwrap();
    let id = super::store::key(
        saved["contract"].as_str().unwrap(),
        saved["config"]["language"].as_str().unwrap(),
        saved["catalog_version"].as_str().unwrap(),
        &replays,
    )
    .unwrap();
    std::fs::create_dir_all(root).unwrap();
    std::fs::write(root.join(format!("{id}.json")), saved.to_string()).unwrap();
    id
}

#[test]
fn stored_key_limit_reanalysis_and_privacy() {
    use super::store::{self, Loaded, Store};
    use crate::llm::Provider;
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path().to_owned(), true).unwrap();
    let request = en_request();
    let replays = replays(&[1, 2, 3], Team::Blue);
    let catalog = request.data["catalog_version"].as_str().unwrap().to_owned();
    let mut reordered = replays.clone();
    reordered.reverse();
    let id = store::key("2.1", "en", &catalog, &replays).unwrap();
    assert_eq!(store::key("2.1", "en", &catalog, &reordered).unwrap(), id);
    // The key hashes the file's own contract: a 2.0 and a 2.1 report over the same matches are two files.
    assert_ne!(store::key("2.0", "en", &catalog, &replays).unwrap(), id);
    reordered[0].anchor_team = Team::Red;
    assert_ne!(store::key("2.1", "en", &catalog, &reordered).unwrap(), id);
    let saved = saved_21(&request, en_response(), "en", Provider::Openai, replays);
    assert_eq!(saved.contract(), "2.1");
    let mut private = saved.clone();
    private.config.model = "privateaffacebb".into();
    assert_eq!(
        store
            .save(
                &private,
                &["affacebb-cafe-dead-beef-aaaaabcdefaa".into()],
                &[]
            )
            .unwrap_err(),
        "llm_error.privacy"
    );
    assert!(root.path().read_dir().unwrap().next().is_none());
    let mut older = saved.clone();
    for i in 10..210 {
        older.replays[0].replay_hash = format!("{i:064x}");
        store.save(&older, &[], &[]).unwrap();
    }
    store.save(&saved, &[], &[]).unwrap();
    assert_eq!(store.list().unwrap().len(), 200);
    let Loaded::Ready(opened, old_input) = store.load(&id, |_| vec![], &[]).unwrap() else {
        panic!("saved report couldn't reopen")
    };
    assert_eq!(old_input, request.data);
    assert_eq!(opened.contract(), "2.1");
    assert_eq!(opened.strength_replays, saved.strength_replays);
    assert_eq!(
        opened.strength_replays.len(),
        opened.report["strengths"].as_array().unwrap().len()
    );
    // 2.1 re-analysis compares the whole request.
    assert!(!opened.reanalysed(&old_input, Some(&request)));
    let mut changed = request.data.clone();
    changed["matches"][0]["rounds"][0]["won"] =
        Value::Bool(changed["matches"][0]["rounds"][0]["won"] != true);
    changed["aggregates"] = super::facts::aggregates(&changed).into();
    let changed = dto::from_value(changed, &[]).unwrap();
    assert!(opened.reanalysed(&old_input, Some(&changed)));
    assert!(!opened.reanalysed(&old_input, None));
    std::fs::write(root.path().join(format!("{id}.json")), "{}").unwrap();
    assert!(matches!(
        store.load(&id, |_| vec![], &[]).unwrap(),
        Loaded::Invalid
    ));
    assert!(matches!(
        store.load(&id, |_| vec![], &[]).unwrap(),
        Loaded::Missing
    ));
    store.delete(&id).unwrap();
}

/// TEAM_ASSESSMENT 5.8: a 2.1 report with an older catalog is deleted on open; a 2.0 report with an older catalog is
/// kept and opens; a file of any other contract is deleted.
#[test]
fn stored_contract_dispatch() {
    use super::store::{Loaded, Store};
    use crate::llm::Provider;
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path().to_owned(), true).unwrap();
    // A 2.1 report whose request and file both carry an older catalog (otherwise valid).
    let mut data = zh_request_21().data;
    data["catalog_version"] = "2026-11-18.2".into();
    let old = dto::from_value(data, &[]).unwrap();
    let saved = saved_21(
        &old,
        zh_output_21(),
        "zh-CN",
        Provider::Anthropic,
        replays(&[7], Team::Blue),
    );
    let mut file = serde_json::to_value(&saved).unwrap();
    file["catalog_version"] = "2026-11-18.2".into();
    let stale = write_saved(root.path(), &file);
    assert!(matches!(
        store.load(&stale, |_| vec![], &[]).unwrap(),
        Loaded::Invalid
    ));
    assert!(
        !root.path().join(format!("{stale}.json")).exists(),
        "a 2.1 file with an older catalog is deleted"
    );
    // The same file with the current catalog opens.
    let current = saved_21(
        &zh_request_21(),
        zh_output_21(),
        "zh-CN",
        Provider::Anthropic,
        replays(&[7], Team::Blue),
    );
    assert!(store.save(&current, &[], &[]).unwrap());
    let fresh = write_saved(root.path(), &serde_json::to_value(&current).unwrap());
    assert!(matches!(
        store.load(&fresh, |_| vec![], &[]).unwrap(),
        Loaded::Ready(..)
    ));
    // The 2.0 fixture: an older catalog than the live one, kept and opened (twice: never deleted).
    let fixture: Value = serde_json::from_str(SAVED_2_0).unwrap();
    assert_ne!(
        fixture["catalog_version"],
        zh_request_21().data["catalog_version"]
    );
    let kept = write_saved(root.path(), &fixture);
    for _ in 0..2 {
        let Loaded::Ready(saved, input) = store.load(&kept, |_| vec![], &[]).unwrap() else {
            panic!("the 2.0 fixture does not open")
        };
        assert_eq!(saved.contract(), "2.0");
        assert_eq!(input["contract"], "2.0");
        assert!(saved.strength_replays.is_empty());
        assert_eq!(saved.report, fixture["report"]);
    }
    // The fixture and the fresh 2.1 report are both listed, each with its contract and stored replays.
    let rows = store.list().unwrap();
    assert_eq!(rows.len(), 2);
    for row in &rows {
        let contract = if row["id"] == kept { "2.0" } else { "2.1" };
        assert_eq!(row["contract"], contract);
        assert!(row["replays"].as_array().is_some_and(|r| r.len() == 1));
    }
    // Any other contract is deleted, even when its key and request agree with it.
    let mut other = fixture.clone();
    other["contract"] = "1.9".into();
    let gone = write_saved(root.path(), &other);
    assert!(matches!(
        store.load(&gone, |_| vec![], &[]).unwrap(),
        Loaded::Invalid
    ));
    assert!(!root.path().join(format!("{gone}.json")).exists());
    // A 2.0 file whose report the frozen 2.0 validator rejects is deleted like any invalid file.
    let mut broken = fixture.clone();
    broken["report"]["issues"][0]["principle"] = "no_such_principle".into();
    let bad = write_saved(root.path(), &broken);
    assert_eq!(bad, kept);
    assert!(matches!(
        store.load(&bad, |_| vec![], &[]).unwrap(),
        Loaded::Invalid
    ));
}

/// 5.8 selection and carry-over (b): a ticked set opens its 2.1 report if there is one, else its newest 2.0 report;
/// every listed row carries `match_ids` (stored order, replays not imported left out) and `contract`.
#[test]
fn saved_list_selection_and_match_ids() {
    use super::store::{Replay, Store};
    use crate::coach_commands::saved_rows;
    use crate::llm::Provider;
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path().to_owned(), true).unwrap();
    // Two 2.1 reports over overlapping matches (hashes 3, 1 and 1, 2), and the 2.0 fixture (hash 1, Blue, zh-CN).
    let en = en_request();
    let a = saved_21(
        &en,
        en_response(),
        "en",
        Provider::Openai,
        replays(&[3, 1, 9], Team::Blue),
    );
    let b = saved_21(
        &en,
        en_response(),
        "en",
        Provider::Openai,
        replays(&[1, 2, 8], Team::Red),
    );
    store.save(&a, &[], &[]).unwrap();
    store.save(&b, &[], &[]).unwrap();
    let fixture: Value = serde_json::from_str(SAVED_2_0).unwrap();
    let kept = write_saved(root.path(), &fixture);
    // The registry: hashes 1, 2 and 3 imported (2 twice: the lowest id wins, as in `coach_saved_context`).
    let registry = |replays: &[Replay]| -> Vec<String> {
        replays
            .iter()
            .filter_map(|r| match r.replay_hash.trim_start_matches('0') {
                "1" => Some("match-one".to_owned()),
                "2" => Some("match-two".to_owned()),
                "3" => Some("match-three".to_owned()),
                _ => None,
            })
            .collect()
    };
    let one = zh_request_21();
    let input = |replays: Vec<Replay>| super::Input {
        request: zh_request_21(),
        accounts: vec![],
        replays,
        aliases: Default::default(),
    };
    let ids =
        |rows: &[Value], selected: Option<&super::Input>| -> Vec<(String, Value, Value, Value)> {
            saved_rows(rows.to_vec(), selected, registry)
                .into_iter()
                .map(|r| {
                    (
                        r["id"].as_str().unwrap().to_owned(),
                        r["match_ids"].clone(),
                        r["matches_selection"].clone(),
                        r["contract"].clone(),
                    )
                })
                .collect()
        };
    let rows = store.list().unwrap();
    assert_eq!(rows.len(), 3);
    let a_id = super::store::key(
        "2.1",
        "en",
        en.data["catalog_version"].as_str().unwrap(),
        &a.replays,
    )
    .unwrap();
    let b_id = super::store::key(
        "2.1",
        "en",
        en.data["catalog_version"].as_str().unwrap(),
        &b.replays,
    )
    .unwrap();
    let listed = ids(&rows, None);
    let row = |id: &str| listed.iter().find(|r| r.0 == id).unwrap().clone();
    assert_eq!(
        row(&a_id).1,
        serde_json::json!(["match-three", "match-one"])
    );
    assert_eq!(row(&b_id).1, serde_json::json!(["match-one", "match-two"]));
    assert_eq!(row(&kept).1, serde_json::json!(["match-one"]));
    assert_eq!(row(&a_id).3, "2.1");
    assert_eq!(row(&kept).3, "2.0");
    assert!(listed.iter().all(|r| r.2 == false));
    // Stable: the same answer twice, and the rows keep the list order.
    assert_eq!(ids(&rows, None), listed);
    // The fixture's set (hash 1, Blue, zh-CN) has no 2.1 report: its 2.0 report is the one that opens.
    let ticked = input(replays(&[1], Team::Blue));
    let chosen: Vec<_> = ids(&rows, Some(&ticked))
        .into_iter()
        .filter(|r| r.2 == true)
        .map(|r| r.0)
        .collect();
    assert_eq!(chosen, vec![kept.clone()]);
    // Another anchor team or language is another set.
    assert!(ids(&rows, Some(&input(replays(&[1], Team::Red))))
        .iter()
        .all(|r| r.2 == false));
    // Once the set has a 2.1 report, that one opens and the 2.0 report stays listed.
    let newer = saved_21(
        &one,
        zh_output_21(),
        "zh-CN",
        Provider::Anthropic,
        replays(&[1], Team::Blue),
    );
    store.save(&newer, &[], &[]).unwrap();
    let rows = store.list().unwrap();
    assert_eq!(rows.len(), 4);
    let chosen: Vec<_> = ids(&rows, Some(&ticked))
        .into_iter()
        .filter(|r| r.2 == true)
        .map(|r| r.0)
        .collect();
    assert_eq!(chosen, vec![ticked.saved_id().unwrap()]);
    assert!(rows.iter().any(|r| r["id"] == kept));
}

/// Opens the committed 2.0 fixture through `coach_saved_open`'s own steps with no registry match (the replay is not
/// imported): it opens from its stored request (aliases only, nothing re-analysed), keeps its frozen 2.0 report, and
/// its export passes the export scan of `coach_export`.
#[test]
fn saved_2_0_fixture_opens_and_exports_without_the_replay() {
    use super::store::{Loaded, Store};
    use crate::service::Service;
    let root = tempfile::tempdir().unwrap();
    let store = Store::new(root.path().join("ai-coach-reports"), true).unwrap();
    let fixture: Value = serde_json::from_str(SAVED_2_0).unwrap();
    let id = write_saved(&root.path().join("ai-coach-reports"), &fixture);
    let service = Service::default();
    let Loaded::Ready(saved, input) = store
        .load(&id, |replays| service.coach_saved_context(replays).1, &[])
        .unwrap()
    else {
        panic!("the 2.0 fixture does not open without its replay")
    };
    let opened = crate::coach_commands::opened(&service, None, &id, &saved, input);
    assert_eq!(opened["status"], "ready");
    assert_eq!(opened["reanalysed"], false);
    let result = &opened["result"];
    assert_eq!(result["contract"], "2.0");
    assert_eq!(result["aliases"], serde_json::json!({}));
    assert_eq!(result["strength_replays"], serde_json::json!([]));
    assert_eq!(result["report"], fixture["report"]);
    assert_eq!(result["input"]["matches"][0]["match"], "M1");
    export_scan(&service, result, root.path());
    assert!(root
        .path()
        .join(format!("ai-coach-reports/{id}.json"))
        .exists());
}

/// The coach export's data gate (`report_export::coach_export`): the scope of `coach_export_context` for the stored
/// replay hashes, then `scan` over a page that shows the report and its aliases. A page with a stored replay hash in it
/// is refused (the scope is real).
fn export_scan(service: &crate::service::Service, result: &Value, cache: &std::path::Path) {
    let hashes: Vec<String> = result["replay_hashes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|h| h.as_str().unwrap().to_owned())
        .collect();
    let (accounts, ids, paths) = service.coach_export_context(&hashes, cache).unwrap();
    let escape = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut html = String::from("<!doctype html><html><body>");
    for m in result["input"]["matches"].as_array().unwrap() {
        html += &format!(
            "<h2>{} {}</h2>",
            escape(m["match"].as_str().unwrap()),
            escape(m["map"].as_str().unwrap())
        );
    }
    html += &format!(
        "<p>{}</p>",
        escape(result["report"]["summary"].as_str().unwrap())
    );
    for issue in result["report"]["issues"].as_array().unwrap() {
        html += &format!("<section>{}</section>", escape(&issue.to_string()));
    }
    html += "</body></html>";
    let ai = crate::llm::Llm::default();
    assert_eq!(
        crate::report_export::scan(&html, &accounts, &ids, &paths, &ai),
        Ok(())
    );
    let leak = format!("{html}<p>{}</p>", hashes[0]);
    assert!(crate::report_export::scan(&leak, &accounts, &ids, &paths, &ai).is_err());
}

/// The same with the original replay imported through the App's import path (`Service::run`): the hash is rewritten
/// in memory to the local replay's content hash (ruling 4; the committed file keeps its synthetic hash), the report
/// opens with the match resolved, is not re-analysed (01 is not a guarded case), a patched fact is, and the export
/// passes with the replay's accounts in scope.
#[test]
#[ignore = "imports the local replay bb7cd1af (VRF_COACH_HOME, VRF_COACH_REPLAYS, VRFKIT_BIN); run with --ignored"]
fn saved_2_0_fixture_opens_and_exports_with_the_replay() {
    use super::store::{Loaded, Store};
    use crate::service::{Job, Service};
    let home = PathBuf::from(std::env::var_os("VRF_COACH_HOME").expect("VRF_COACH_HOME"));
    let replays = PathBuf::from(std::env::var_os("VRF_COACH_REPLAYS").expect("VRF_COACH_REPLAYS"));
    let tool = PathBuf::from(std::env::var_os("VRFKIT_BIN").expect("VRFKIT_BIN"));
    let file = std::fs::read_dir(&replays)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.extension().is_some_and(|x| x == "vrf")
                && p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("bb7cd1af")
        })
        .expect("the bb7cd1af replay");
    let temporary = tempfile::tempdir_in(&home).unwrap();
    let cache = temporary.path().join("cache");
    let service = Service::default();
    let events = std::sync::Mutex::new(Vec::new());
    service.run(
        Job {
            path: file.clone(),
            id: "bb7cd1af".into(),
            cancel: service.register("bb7cd1af").unwrap(),
            cache: cache.clone(),
            keep: false,
        },
        &tool,
        |e| events.lock().unwrap().push(e),
    );
    let events = events.into_inner().unwrap();
    let done = events.last().unwrap();
    assert_eq!(done.status, "done", "{:?}", done.error);
    let fixture_dto = done.fixture.as_ref().unwrap();
    let match_id = fixture_dto["id"].as_str().unwrap().to_owned();
    let me = fixture_dto["players"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["key"] == "Blue Phoenix")
        .and_then(|p| service.identity(p["account"].as_str()?))
        .expect("the focus player of eval case 01");
    let content = super::files::hash_replay(&file).unwrap();
    let mut fixture: Value = serde_json::from_str(SAVED_2_0).unwrap();
    fixture["replays"][0]["replay_hash"] = content.clone().into();
    let dir = temporary.path().join("ai-coach-reports");
    let store = Store::new(dir.clone(), true).unwrap();
    let id = write_saved(&dir, &fixture);
    let Loaded::Ready(saved, input) = store
        .load(&id, |replays| service.coach_saved_context(replays).1, &[])
        .unwrap()
    else {
        panic!("the 2.0 fixture does not open with its replay")
    };
    let opened = crate::coach_commands::opened(&service, Some(&me), &id, &saved, input.clone());
    assert_eq!(opened["status"], "ready");
    assert_eq!(
        opened["reanalysed"], false,
        "the 01 matches equal a fresh build's"
    );
    let result = &opened["result"];
    assert_eq!(result["contract"], "2.0");
    assert_eq!(result["aliases"], serde_json::json!({"M1": match_id}));
    // A patched fact in the stored matches reads as re-analysed.
    let picks = service.coach_saved_context(&saved.replays).0;
    let current = service
        .coach_input_with_anchor(&picks, Some(&me), "zh-CN", true)
        .unwrap();
    assert_eq!(current.request.data["contract"], "2.1");
    let mut patched = input.clone();
    let won = &mut patched["matches"][0]["rounds"][0]["won"];
    *won = Value::Bool(*won != true);
    assert!(saved.reanalysed(&patched, Some(&current.request)));
    assert!(!saved.reanalysed(&input, Some(&current.request)));
    // The saved list resolves the stored hash to the imported match.
    let rows = crate::coach_commands::saved_rows(store.list().unwrap(), Some(&current), |r| {
        service
            .coach_saved_context(r)
            .0
            .into_iter()
            .map(|p| p.match_id)
            .collect()
    });
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["match_ids"], serde_json::json!([match_id]));
    assert_eq!(
        rows[0]["matches_selection"], true,
        "no 2.1 report: the 2.0 one opens"
    );
    export_scan(&service, result, &cache);
    let (accounts, _, _) = service.coach_export_context(&[content], &cache).unwrap();
    assert_eq!(
        accounts.len(),
        10,
        "the replay's ten accounts are in the export scope"
    );
}

/// TA-6 phase 2 / TD-A: the "+" panel's thinking effort and the detail level reach the body of each provider; the
/// default (none chosen) is the body of before, so the contract 2.1 references and vectors still describe it.
#[test]
fn chosen_effort_and_detail_reach_each_provider_body() {
    use super::wire;
    use crate::llm::{Detail, Effort, Provider};
    use serde_json::json;
    let request = en_request();
    let schema: Value = serde_json::from_str(super::OUTPUT_SCHEMA).unwrap();
    let base = include_str!("../../../../llm/coach/prompts/system.en.md");
    let paragraph = include_str!("../../../../llm/coach/prompts/detail.detailed.en.md").trim_end();
    let prompt = format!("{base}\n\n{paragraph}");
    let data = json!({"role":"user","content":request.compact});
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let plain = wire::body(&config(provider.clone()), &request, None).unwrap();
        let c = crate::llm::Config {
            effort: (provider != Provider::Deepseek).then_some(Effort::High),
            detail: Some(Detail::Detailed),
            ..config(provider.clone())
        };
        let body = wire::body(&c, &request, None).unwrap();
        let expected = match provider {
            Provider::Anthropic => json!({
                "model":c.model,"max_tokens":32768,"stream":true,"system":prompt,"messages":[data],
                "output_config":{"effort":"high","format":{"type":"json_schema","schema":schema}}
            }),
            Provider::Openai => json!({
                "model":c.model,"max_output_tokens":32768,"stream":true,"store":false,"reasoning":{"effort":"high"},
                "instructions":prompt,"input":[data],
                "text":{"format":{"type":"json_schema","name":"demo_coach_team_report","strict":true,"schema":schema}}
            }),
            Provider::Deepseek => json!({
                "model":c.model,"max_tokens":32768,"stream":true,"stream_options":{"include_usage":true},
                "messages":[{"role":"system","content":deepseek_system(&prompt)},data],
                "thinking":{"type":"enabled"},"response_format":{"type":"json_object"}
            }),
        };
        assert!(body.body == with_file_order(&expected, &schema), "{} request body differs", provider.id());
        // the approval hash and the prompt hash both cover the choice
        assert_ne!(body.hash, plain.hash);
        assert_ne!(body.prompt_hash, plain.prompt_hash);
        assert_eq!(body.summary.detail, Some(Detail::Detailed));
        assert_eq!(plain.summary.detail, None);
        let (chosen, default) = match provider {
            Provider::Deepseek => (None, None),
            _ => (Some(Effort::High), Some(Effort::Medium)),
        };
        assert_eq!((body.summary.effort, plain.summary.effort), (chosen, default));
        // "default" is today's prompt, byte for byte
        let same = crate::llm::Config {
            detail: Some(Detail::Default),
            ..config(provider.clone())
        };
        assert_eq!(wire::body(&same, &request, None).unwrap().body, plain.body);
        // a repair keeps the paragraph and adds the instruction after it
        let failure = super::validate::Failure::new("consistency", "/issues");
        let repair = wire::body(&c, &request, Some(&failure)).unwrap();
        let system = match provider {
            Provider::Anthropic => serde_json::from_str::<Value>(&repair.body).unwrap()["system"].clone(),
            Provider::Openai => serde_json::from_str::<Value>(&repair.body).unwrap()["instructions"].clone(),
            Provider::Deepseek => {
                serde_json::from_str::<Value>(&repair.body).unwrap()["messages"][0]["content"].clone()
            }
        };
        let system = system.as_str().unwrap();
        assert!(system.find(paragraph).unwrap() < system.find("`consistency`").unwrap());
    }
}

#[test]
fn deepseek_refuses_an_effort_level_and_the_others_take_each() {
    use super::wire;
    use crate::llm::{err, Effort, Provider};
    let request = en_request();
    let c = crate::llm::Config {
        effort: Some(Effort::Low),
        ..config(Provider::Deepseek)
    };
    assert_eq!(wire::body(&c, &request, None).err(), Some(err("model_config")));
    for provider in [Provider::Anthropic, Provider::Openai] {
        for effort in [Effort::Low, Effort::Medium, Effort::High] {
            let c = crate::llm::Config {
                effort: Some(effort),
                ..config(provider.clone())
            };
            let body = wire::body(&c, &request, None).unwrap();
            assert!(body.body.contains(&format!("\"effort\":\"{}\"", effort.id())));
            assert_eq!(body.summary.effort, Some(effort));
        }
    }
}

/// TD-A: each level's paragraph stays small (the one-match request had about 1.6 KB left under the 72,000 B stop line
/// of TEAM_ASSESSMENT 5.10), and the zh one-match example body grows by exactly the paragraph.
#[test]
fn detail_paragraphs_are_small_and_add_only_themselves() {
    use super::wire;
    use crate::llm::{Detail, Provider};
    let request = zh_request_21();
    for language in ["en", "zh-CN"] {
        for detail in [Detail::Simple, Detail::Detailed] {
            let p = wire::detail_paragraph(Some(detail), language).unwrap();
            assert!(p.len() <= 600, "{language} {} paragraph is {} B", detail.id(), p.len());
            assert!(!p.contains("道具"));
        }
        assert_eq!(wire::detail_paragraph(Some(Detail::Default), language), None);
        assert_eq!(wire::detail_paragraph(None, language), None);
    }
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let plain = crate::llm::Config {
            language: "zh-CN".into(),
            ..config(provider.clone())
        };
        let before = wire::body(&plain, &request, None).unwrap();
        for detail in [Detail::Simple, Detail::Detailed] {
            let c = crate::llm::Config {
                detail: Some(detail),
                ..plain.clone()
            };
            let after = wire::body(&c, &request, None).unwrap();
            let p = wire::detail_paragraph(Some(detail), "zh-CN").unwrap().trim_end();
            // JSON escapes the two line breaks before the paragraph and its own line breaks
            let added = serde_json::to_string(&format!("\n\n{p}")).unwrap().len() - 2;
            assert_eq!(after.bytes, before.bytes + added, "{} {}", provider.id(), detail.id());
        }
    }
}

#[test]
fn typical_cost_follows_the_detail_level_and_the_envelope_does_not() {
    use super::wire;
    use crate::llm::{Detail, Provider};
    let cost = |detail| {
        let c = crate::llm::Config {
            detail,
            ..config(Provider::Anthropic)
        };
        wire::cost(&c, 70_000).unwrap()
    };
    let (simple, none, default, detailed) = (
        cost(Some(Detail::Simple)),
        cost(None),
        cost(Some(Detail::Default)),
        cost(Some(Detail::Detailed)),
    );
    assert_eq!(none, default);
    assert!(simple.typical_usd < default.typical_usd && default.typical_usd < detailed.typical_usd);
    assert_eq!(simple.envelope_usd, detailed.envelope_usd);
    assert_eq!(wire::typical_output(None), 9_000);
    // an unpriced model has no estimate at any level
    let opus = crate::llm::Config {
        model: "claude-opus-5-5".into(),
        detail: Some(Detail::Detailed),
        ..config(Provider::Anthropic)
    };
    assert!(wire::cost(&opus, 70_000).is_none());
}

/// AI2-7c: the progress estimate for the measured Anthropic model comes from the 2026-12-12 paid run (valid reports
/// 3,598-5,277 text bytes; with `display` omitted the thinking phase streams no bytes, so reasoning counts 0). A model
/// name that is not listed keeps the provider default.
#[test]
fn coach_progress_uses_the_measured_model_entry() {
    use super::wire::expected_bytes;
    use crate::llm::Provider;
    let mut c = config(Provider::Anthropic);
    assert_eq!(c.model, "claude-sonnet-5-5");
    assert_eq!(expected_bytes(&c), 6_000);
    c.model = "claude-not-measured".into();
    assert_eq!(expected_bytes(&c), 30_000);
}

/// Saved reports and settings from before TA-6 phase 2 have no `effort` / `detail`: they read as none and write back
/// without the fields; unknown fields and unknown levels are still refused.
#[test]
fn config_without_effort_and_detail_reads_and_writes_as_before() {
    use crate::llm::{Config, Detail, Effort};
    let old = r#"{"provider":"anthropic","model":"claude-sonnet-5-5","language":"en"}"#;
    let c: Config = serde_json::from_str(old).unwrap();
    assert_eq!((c.effort, c.detail), (None, None));
    assert_eq!(serde_json::to_string(&c).unwrap(), old);
    let new = r#"{"provider":"openai","model":"gpt-6.1-sol","language":"zh-CN","effort":"high","detail":"detailed"}"#;
    let c: Config = serde_json::from_str(new).unwrap();
    assert_eq!((c.effort, c.detail), (Some(Effort::High), Some(Detail::Detailed)));
    assert_eq!(serde_json::to_string(&c).unwrap(), new);
    for bad in [
        r#"{"provider":"openai","model":"m","language":"en","effort":"extreme"}"#,
        r#"{"provider":"openai","model":"m","language":"en","detail":"long"}"#,
        r#"{"provider":"openai","model":"m","language":"en","verbosity":"high"}"#,
    ] {
        assert!(serde_json::from_str::<Config>(bad).is_err(), "{bad}");
    }
}

/// The settings' connection test is a deliberately cheap request: the report's effort and detail never change it.
#[test]
fn connection_test_ignores_the_report_choices() {
    use crate::llm::{wire::connection_body, Detail, Effort, Provider};
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let plain = config(provider.clone());
        let chosen = crate::llm::Config {
            effort: (provider != Provider::Deepseek).then_some(Effort::High),
            detail: Some(Detail::Detailed),
            ..plain.clone()
        };
        assert_eq!(connection_body(&chosen), connection_body(&plain), "{}", provider.id());
    }
    assert!(connection_body(&config(Provider::Openai)).contains(r#""reasoning":{"effort":"low"}"#));
    assert!(connection_body(&config(Provider::Deepseek)).contains(r#""thinking":{"type":"disabled"}"#));
}
