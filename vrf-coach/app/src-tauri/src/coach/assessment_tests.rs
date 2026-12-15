use super::{assess, entry_after_plant, SchematicModes};
use crate::coach::{
    dto::{InputError, Result},
    facts, items,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

#[test]
fn committed_eval_inputs_match_python() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let expected: Value = serde_json::from_str(include_str!(
        "../../../../tests/golden/team_assessment_eval/checksums.json"
    ))
    .unwrap();
    let evals = expected.as_object().unwrap();
    assert_eq!(evals.len(), 10);
    for (name, scopes) in evals {
        let dir = match &name[..2] {
            "09" | "10" => "research/ai2/eval21",
            _ => "llm/coach/eval/inputs",
        };
        let raw = fs::read(root.join(dir).join(name)).unwrap();
        let request: Value = serde_json::from_slice(&raw).unwrap();
        for (scope, digest) in scopes.as_object().unwrap() {
            let result = assess(&request, scope, &SchematicModes::new())
                .unwrap_or_else(|err| panic!("{name} {scope}: {err:?}"));
            let mut canonical = serde_json::to_value(result).unwrap();
            canonical.sort_all_objects();
            let actual = format!(
                "{:x}",
                Sha256::digest(serde_json::to_vec(&canonical).unwrap())
            );
            assert_eq!(actual, digest.as_str().unwrap(), "{name} {scope}");
        }
    }
}

fn eval_request() -> Value {
    serde_json::from_str(include_str!(
        "../../../../llm/coach/eval/inputs/02-single-en.input.json"
    ))
    .unwrap()
}

fn assessed(request: &Value) -> Result<super::Assessment> {
    assess(request, "M1", &SchematicModes::new())
}

/// F2: the engine counts the judged units itself; another 7.5 `of` is a data error, also when nothing else moved.
#[test]
fn judged_units_must_equal_the_aggregate() {
    let request = eval_request();
    assert!(assessed(&request).is_ok());
    for i in 0..items(&request["aggregates"]).len() {
        let of = request["aggregates"][i]["of"].as_i64().unwrap();
        for changed in [of - 1, of + 1] {
            let mut request = request.clone();
            request["aggregates"][i]["of"] = changed.into();
            assert!(
                matches!(assessed(&request), Err(InputError::Data)),
                "{} {changed}",
                request["aggregates"][i]["principle"]
            );
        }
    }
}

/// F2: a collapse or an untraded-entry round outside the 7.5 not_done rounds. The shipped facts cannot produce one (both
/// are stricter than `round.deaths_traded` / `entry.traded_3s`), so the catalog copy in the request loses those verdicts.
#[test]
fn collapse_and_untraded_entry_rounds_must_be_not_done() {
    let mut base = eval_request();
    let facts = base["catalog"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|p| p["id"] == "entry_trade_spacing")
        .unwrap()["facts"]
        .as_array_mut()
        .unwrap();
    for fact in facts.iter_mut().filter(|f| f["polarity"] == "not_done") {
        fact["when"] = match fact["key"].as_str().unwrap() {
            // more trades than deaths never happens, and no entry is traded "never"
            "round.deaths_traded" => json!({"field":"us","op":"lt_field","value":"us_traded_3s"}),
            "entry.traded_3s" => json!({"op":"eq","value":"never"}),
            key => panic!("{key}"),
        };
    }
    let rounds = base["matches"][0]["rounds"].as_array_mut().unwrap();
    for round in rounds.iter_mut() {
        round["deaths"] = json!({"us":1,"us_traded_3s":0,"them":1,"them_traded_3s":0});
        if round["exec"]["team"] == "us" {
            round["exec"]["entry"]["died_s"] = Value::Null;
            round["exec"]["entry"]["traded_3s"] = Value::Null;
        }
    }
    let changed = |change: &dyn Fn(&mut Value)| {
        let mut request = base.clone();
        let round = request["matches"][0]["rounds"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|r| r["side"] == "attack" && r["afk"]["us"] == false && r["exec"]["team"] == "us")
            .expect("an attack round of ours with an execute");
        change(round);
        request["aggregates"] = facts::aggregates(&request).into();
        assessed(&request)
    };
    assert!(changed(&|_| {}).is_ok());
    assert!(changed(&|r| r["deaths"]["us"] = 2.into()).is_ok());
    assert!(matches!(
        changed(&|r| r["deaths"]["us"] = 3.into()),
        Err(InputError::Data)
    ));
    let died = |r: &mut Value| r["exec"]["entry"]["died_s"] = 1.0.into();
    assert!(changed(&|r| {
        died(r);
        r["exec"]["entry"]["traded_3s"] = true.into();
    })
    .is_ok());
    assert!(matches!(
        changed(&|r| {
            died(r);
            r["exec"]["entry"]["traded_3s"] = false.into();
        }),
        Err(InputError::Data)
    ));
}

#[test]
fn guard_uses_exact_milliseconds() {
    assert!(entry_after_plant(Some(1001), Some(1000)));
    assert!(!entry_after_plant(Some(1000), Some(1000)));
    assert!(!entry_after_plant(Some(999), Some(1000)));
    assert!(!entry_after_plant(None, Some(1000)));
    assert!(!entry_after_plant(Some(1001), None));
}

#[test]
#[ignore = "needs the locally prepared assessment parity requests"]
fn local_assessment_parity() {
    let path = std::env::var_os("VRF_COACH_TA_PARITY").expect("set VRF_COACH_TA_PARITY");
    let cases: Vec<Value> = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(cases.len(), 52 + 8 + 20);
    let mut count = 0;
    for case in &cases {
        for (scope, expected) in case["expected"].as_object().unwrap() {
            let label = &case["label"];
            let result = assess(&case["request"], scope, &SchematicModes::new())
                .unwrap_or_else(|err| panic!("{label} {scope}: {err:?}"));
            let actual = serde_json::to_value(result).unwrap();
            for (field, value) in expected.as_object().unwrap() {
                if field == "items" || field == "verdicts" {
                    let actual = actual[field].as_array().unwrap();
                    let expected = value.as_array().unwrap();
                    assert_eq!(actual.len(), expected.len(), "{label} {scope} {field}");
                    for (a, e) in actual.iter().zip(expected) {
                        assert_eq!(a, e, "{label} {scope} {field} {}", e["principle"]);
                    }
                } else {
                    assert_eq!(&actual[field], value, "{label} {scope} {field}");
                }
            }
            assert_eq!(&actual, expected, "{label} {scope}");
            count += 1;
        }
    }
    println!("{} requests, {count} scopes matched Python", cases.len());
}
