//! Contract 2.1 validation (TEAM_ASSESSMENT 5.3-5.7): steps 2-14 after the transport step, the repairs with card keys
//! in canonical order, and the locally derived strength replays. A port of `llm/coach/reference.py` `validate_21` and
//! its helpers; `tests21.rs` runs both on every vector and on the ten reference answers and diffs verdict, code,
//! repair records and selected replays.
use super::{
    digits21::{self, find_match, find_round, unknown_subtype, Allowed, Pairs},
    facts::{self, Verdict},
    items, string,
    validate::{nfkc, Failure, Validated},
    OUTPUT,
};
use crate::llm::privacy;
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

const LIMITS: [(&str, usize); 3] = [("issues", 3), ("strengths", 3), ("next_match", 3)];
const EVIDENCE_LIMIT: usize = 5;
const STEPS: (usize, usize) = (2, 4); // issue.steps: (minimum, keep the first)
const KEEP: (usize, usize) = (1, 2); // strength.keep
/// The "n of m" line plus one line per cited round (evidence <= 5); 2.0 keeps 5 (AI2-7e/7f).
pub(super) const OBSERVED_MAX_LINES: usize = 6;
const EVIDENCE_CODES: [&str; 4] = [
    "evidence_unknown",
    "evidence_polarity",
    "evidence_too_few",
    "evidence_context_only",
];

/// (zh characters, en words) per field (5.1).
fn text_limit(name: &str) -> (usize, usize) {
    match name {
        "summary" => (140, 60),
        // The prompt asks for <= 8 en words; the validator allows 2 words of slack (AI2-7e/7f).
        "issue.title" | "strength.title" => (16, 10),
        "issue.observed" => (320, 140),
        "issue.why" => (100, 45),
        "issue.steps" | "strength.keep" => (40, 18),
        "issue.fix_you" => (120, 55),
        "strength.observed" => (200, 90),
        "strength.why" | "strength.you" => (80, 35),
        "next_match.text" => (40, 20),
        _ => unreachable!("unknown 2.1 text field {name}"),
    }
}

/// reference.py HAN: CJK Extension A and the URO.
static HAN: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"[\x{3400}-\x{4DBF}\x{4E00}-\x{9FFF}]").expect("Han range")
});
static BREAK: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u{2028}\u{2029}]")
        .expect("line terminator pattern")
});

fn whitespace(c: char) -> bool {
    c.is_whitespace() || ('\u{001c}'..='\u{001f}').contains(&c)
}

fn text_len(text: &str, zh: bool) -> usize {
    let t = nfkc(text);
    if zh {
        t.chars().filter(|&c| !whitespace(c)).count()
    } else {
        t.split(whitespace).filter(|s| !s.is_empty()).count()
    }
}

type Fields = Vec<(&'static str, String)>;

/// `texts_21`: the text fields of an item, lists expanded, null person fields left out.
fn texts(kind: &str, item: &Value) -> Fields {
    let mut out: Fields = Vec::new();
    let mut push = |name: &'static str, v: &Value| {
        if let Some(s) = v.as_str() {
            out.push((name, s.to_owned()));
        }
    };
    match kind {
        "issue" => {
            push("issue.title", &item["title"]);
            push("issue.observed", &item["observed"]);
            push("issue.why", &item["why"]);
            for s in items(&item["steps"]) {
                push("issue.steps", s);
            }
            push("issue.fix_you", &item["fix_you"]);
        }
        "strength" => {
            push("strength.title", &item["title"]);
            push("strength.observed", &item["observed"]);
            push("strength.why", &item["why"]);
            for s in items(&item["keep"]) {
                push("strength.keep", s);
            }
            push("strength.you", &item["you"]);
        }
        _ => push("next_match.text", &item["text"]),
    }
    out
}

fn array(value: &mut Value) -> &mut Vec<Value> {
    value.as_array_mut().expect("validated coach array")
}

fn truncate(value: &mut Value, limit: usize) -> Option<usize> {
    let list = array(value);
    let excess = list.len().checked_sub(limit).filter(|n| *n != 0)?;
    list.truncate(limit);
    Some(excess)
}

fn principle<'a>(input: &'a Value, id: &Value) -> Option<&'a Value> {
    items(&input["catalog"]).iter().find(|p| p["id"] == *id)
}

/// The card key of an item: {kind, principle}, principle null when it is not in the catalog (5.4 repair rules).
fn card(input: &Value, kind: &str, item: &Value) -> Value {
    let id = &item["principle"];
    json!({"kind":kind,"principle":if principle(input, id).is_some() { id.clone() } else { Value::Null }})
}

fn has_focus(input: &Value) -> bool {
    items(&input["matches"])
        .iter()
        .any(|m| m["focus"].as_object().is_some_and(|f| !f.is_empty()))
}

/// 5.1: the `assessment` row of the selected scope (one match: M1; several: all); its issue and strength principles.
fn eligible(input: &Value) -> (BTreeSet<String>, BTreeSet<String>) {
    let scope = if items(&input["matches"]).len() > 1 {
        "all"
    } else {
        "M1"
    };
    let row = items(&input["assessment"])
        .iter()
        .find(|a| a["scope"] == scope);
    let ids = |key: &str| {
        row.map(|row| {
            items(&row[key])
                .iter()
                .map(|x| string(&x[0]).to_owned())
                .collect()
        })
        .unwrap_or_default()
    };
    (ids("issues"), ids("strengths"))
}

/// The 7.5 unit verdict of every round of one match (`assessment.unit_evidence`): rounds with at least one judgeable
/// key; not_done if any judged key is not_done, else done if any is done, else neither (None).
fn unit_verdicts(p: &Value, m: &Value) -> BTreeMap<Option<i64>, Option<Verdict>> {
    let keys = judged_keys(p);
    let rounds: Vec<Option<&Value>> = if facts::match_unit(p) {
        vec![None]
    } else {
        items(&m["rounds"]).iter().map(Some).collect()
    };
    let mut out = BTreeMap::new();
    for r in rounds {
        let votes: Vec<_> = keys
            .iter()
            .filter(|k| facts::judgeable(p, m, r, k))
            .map(|k| facts::verdict(p, m, r, k))
            .collect();
        if votes.is_empty() {
            continue;
        }
        let unit = if votes.contains(&Some(Verdict::NotDone)) {
            Some(Verdict::NotDone)
        } else if votes.contains(&Some(Verdict::Done)) {
            Some(Verdict::Done)
        } else {
            None
        };
        out.insert(r.and_then(|r| r["r"].as_i64()), unit);
    }
    out
}

/// `judged_keys`: the non-context fact keys of a principle, catalog order, no repeats.
pub(super) fn judged_keys(p: &Value) -> Vec<&str> {
    let mut keys = Vec::new();
    for f in items(&p["facts"]) {
        let key = string(&f["key"]);
        if f["polarity"] != "context" && !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

/// 5.2 `verdicts`: per principle (catalog order) and match, the judgeable rounds whose tuple is not_done, and those
/// whose tuple is done inside a 7.5 unit-done round, per judged key; rounds ascending; [null] for a match unit; empty
/// sides left out. The same reading as `reference.verdict_rows` (`verdicts_match_reference` in tests21.rs).
pub(super) fn verdict_rows(input: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for p in items(&input["catalog"]) {
        for m in items(&input["matches"]) {
            let units = unit_verdicts(p, m);
            let mut rounds: Vec<Option<&Value>> = if facts::match_unit(p) {
                vec![None]
            } else {
                items(&m["rounds"]).iter().map(Some).collect()
            };
            rounds.sort_by_key(|r| r.and_then(|r| r["r"].as_i64()));
            let (mut not_done, mut done) = (Map::new(), Map::new());
            for key in judged_keys(p) {
                for &r in &rounds {
                    if !facts::judgeable(p, m, r, key) {
                        continue;
                    }
                    let number = r.and_then(|r| r["r"].as_i64());
                    let side = match facts::verdict(p, m, r, key) {
                        Some(Verdict::NotDone) => &mut not_done,
                        Some(Verdict::Done) if units.get(&number) == Some(&Some(Verdict::Done)) => {
                            &mut done
                        }
                        _ => continue,
                    };
                    side.entry(key)
                        .or_insert_with(|| json!([]))
                        .as_array_mut()
                        .unwrap()
                        .push(json!(number));
                }
            }
            let mut row = json!({"principle":p["id"],"scope":m["match"]});
            if !not_done.is_empty() {
                row["not_done"] = Value::Object(not_done);
            }
            if !done.is_empty() {
                row["done"] = Value::Object(done);
            }
            out.push(row);
        }
    }
    out
}

/// 5.6 stable order: match number, round (null first), catalog fact order.
fn stable(p: &Value, evidence: &[Value]) -> Vec<Value> {
    let facts: Vec<_> = items(&p["facts"])
        .iter()
        .map(|f| string(&f["key"]))
        .collect();
    let mut out = evidence.to_vec();
    out.sort_by_key(|ev| {
        (
            string(&ev["match"])
                .get(1..)
                .and_then(|n| n.parse::<i64>().ok())
                .unwrap_or(i64::MAX),
            ev["round"].as_i64().unwrap_or(-1),
            facts
                .iter()
                .position(|k| *k == string(&ev["fact"]))
                .unwrap_or(usize::MAX),
        )
    });
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Class {
    Unknown,
    Bad,
    /// usable; the unit it counts for (None: a context tuple, which never counts)
    Ok,
}

type Unit = (String, Option<i64>);

/// `classify_21` (5.3): unknown / wrong polarity (incl. none) / usable with its unit.
fn classify(
    input: &Value,
    p: &Value,
    evidence: &[Value],
    want: Verdict,
) -> Vec<(Class, Option<Unit>)> {
    evidence
        .iter()
        .map(|ev| {
            if unknown_subtype(input, p, ev).is_some() {
                return (Class::Unknown, None);
            }
            let m = find_match(input, &ev["match"]).expect("known tuple");
            let r = if ev["round"].is_null() {
                None
            } else {
                find_round(m, &ev["round"])
            };
            let v = facts::verdict(p, m, r, string(&ev["fact"])).expect("known tuple");
            let round = ev["round"].as_i64();
            let unit = if facts::match_unit(p) {
                (string(&ev["match"]).to_owned(), None)
            } else {
                (string(&ev["match"]).to_owned(), round)
            };
            if v == want
                && (want == Verdict::NotDone
                    || unit_verdicts(p, m).get(&round) == Some(&Some(Verdict::Done)))
            {
                (Class::Ok, Some(unit))
            } else if v == Verdict::Context {
                (Class::Ok, None)
            } else {
                (Class::Bad, None)
            }
        })
        .collect()
}

fn item_violations(
    input: &Value,
    p: &Value,
    fields: &Fields,
    evidence: &[Value],
) -> digits21::Violations {
    digits21::item_violations(input, p, fields, evidence)
}

/// `evidence_phase`: step 9 (issues) / step 6 (strengths) for one item. Survivors and the repair record without its
/// card, or the code. Base V0 = the retained fields under every tuple (unknown ones as far as they resolve); V1 = under
/// the survivors only; anything new in V1 returns the original code instead of the repair.
fn evidence_phase(
    input: &Value,
    p: &Value,
    issue: bool,
    evidence: &[Value],
    fields: &Fields,
) -> Result<(Vec<Value>, Option<Value>), &'static str> {
    let want = if issue {
        Verdict::NotDone
    } else {
        Verdict::Done
    };
    let classes = classify(input, p, evidence, want);
    let survivors: Vec<Value> = evidence
        .iter()
        .zip(&classes)
        .filter(|(_, (c, _))| *c == Class::Ok)
        .map(|(ev, _)| ev.clone())
        .collect();
    let dropped: Vec<(&Value, Class)> = evidence
        .iter()
        .zip(&classes)
        .filter(|(_, (c, _))| *c != Class::Ok)
        .map(|(ev, (c, _))| (ev, *c))
        .collect();
    if !dropped.is_empty() {
        let v1 = item_violations(input, p, fields, &survivors);
        let v0 = item_violations(input, p, fields, evidence);
        if v1.difference(&v0).next().is_some() {
            return Err(if dropped.iter().any(|(_, c)| *c == Class::Unknown) {
                "evidence_unknown"
            } else {
                "evidence_polarity"
            });
        }
    }
    let units: BTreeSet<&Unit> = classes
        .iter()
        .filter(|(c, _)| *c == Class::Ok)
        .filter_map(|(_, u)| u.as_ref())
        .collect();
    let n = p["min_evidence"]["n"].as_u64().unwrap_or(1) as usize;
    let need = if issue { n } else { n.max(1) };
    if survivors.is_empty() {
        return Err("evidence_too_few");
    }
    if units.is_empty() {
        return Err("evidence_context_only");
    }
    if units.len() < need {
        return Err("evidence_too_few");
    }
    if dropped.is_empty() {
        return Ok((survivors, None));
    }
    let bad: Vec<Value> = dropped
        .iter()
        .filter(|(_, c)| *c == Class::Bad)
        .map(|(ev, _)| (*ev).clone())
        .collect();
    let refs: Vec<Value> = stable(p, &bad)
        .into_iter()
        .map(|ev| json!([ev["match"], ev["round"], ev["fact"]]))
        .collect();
    let unknown = dropped.iter().filter(|(_, c)| *c == Class::Unknown).count();
    Ok((
        survivors,
        Some(json!({"code":"evidence_dropped","unknown":unknown,"polarity":bad.len(),"refs":refs})),
    ))
}

/// 7.7 for a requested replay: a fact of the principle, one retained tuple's (match, round), a moment.
fn replay_valid(input: &Value, p: &Value, rp: &Value, evidence: &[Value]) -> bool {
    if !facts::has_fact(p, string(&rp["fact"])) {
        return false;
    }
    if facts::match_unit(p) {
        return rp["round"].is_null() && evidence.iter().any(|ev| ev["match"] == rp["match"]);
    }
    if rp["round"].is_null()
        || !evidence
            .iter()
            .any(|ev| ev["match"] == rp["match"] && ev["round"] == rp["round"])
    {
        return false;
    }
    find_match(input, &rp["match"])
        .and_then(|m| find_round(m, &rp["round"]))
        .is_some_and(|r| facts::has_moment(r, string(&rp["fact"])))
}

/// Step 10 fallback / strength replay: in stable order, the first tuple of the wanted polarity with a moment, then the
/// first context tuple with one. A match unit has no moment: an issue gets its first wanted (else context) tuple with
/// a null round, a strength gets none (5.7).
fn fallback_replay(input: &Value, p: &Value, evidence: &[Value], want: Verdict) -> Option<Value> {
    let match_unit = facts::match_unit(p);
    if match_unit && want == Verdict::Done {
        return None;
    }
    let tuples = stable(p, evidence);
    for polarity in [want, Verdict::Context] {
        for ev in &tuples {
            let m = find_match(input, &ev["match"])?;
            let r = if ev["round"].is_null() {
                None
            } else {
                find_round(m, &ev["round"])
            };
            if facts::verdict(p, m, r, string(&ev["fact"])) != Some(polarity) {
                continue;
            }
            if match_unit {
                return Some(json!({"match":ev["match"],"round":null,"fact":ev["fact"]}));
            }
            if r.is_some_and(|r| facts::has_moment(r, string(&ev["fact"]))) {
                return Some(json!({"match":ev["match"],"round":ev["round"],"fact":ev["fact"]}));
            }
        }
    }
    None
}

/// Python's `json.dumps(value, sort_keys=True, ensure_ascii=False)`: the canonical order of repair records (5.6).
pub(super) fn py_dumps(value: &Value) -> String {
    match value {
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(py_dumps).collect::<Vec<_>>().join(", ")
        ),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("{}: {}", Value::String(k.clone()), py_dumps(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        v => v.to_string(),
    }
}

/// The 2.1 integer policy at step 2 (`reference.wide_integer`): the JSON Schema validator accepts an integral float
/// (`0.0`, `15.0`) where the schema says integer, while every later lookup reads `as_i64`. The 2.1 output schema has no
/// `number` slot (a test pins that), so any number that is not an i64 is a schema failure before a lookup: a float
/// form, or an integer beyond i64. The path of the first one, in document order.
fn non_integer(value: &Value, path: &str) -> Option<String> {
    match value {
        Value::Number(n) if !n.is_i64() => Some(path.to_owned()),
        Value::Array(a) => a
            .iter()
            .enumerate()
            .find_map(|(i, v)| non_integer(v, &format!("{path}/{i}"))),
        Value::Object(o) => o
            .iter()
            .find_map(|(k, v)| non_integer(v, &format!("{path}/{k}"))),
        _ => None,
    }
}

fn fail(code: &'static str, path: impl Into<String>) -> Failure {
    Failure::new(code, path)
}

/// Steps 2-14 of TEAM_ASSESSMENT 5.4 for a parsed reply to a 2.1 request.
pub fn validate(
    input: &Value,
    output: Value,
    accounts: &[String],
    keys: &[String],
) -> Result<Validated, Failure> {
    // 2 structure and contract
    if let Some(e) = OUTPUT.iter_errors(&output).next() {
        return Err(fail("schema", e.instance_path.to_string()));
    }
    if let Some(path) = non_integer(&output, "") {
        return Err(fail("schema", path));
    }
    if output["contract"] != super::CONTRACT || input["contract"] != super::CONTRACT {
        return Err(fail("schema", "/contract"));
    }
    let mut out = output;
    let mut repairs: Vec<Value> = Vec::new();
    let zh = input["language"] == "zh-CN";
    let (bad, good) = eligible(input);
    // 3 keep the first N; no focus player anywhere -> fix_you / you null
    for (key, limit) in LIMITS {
        if let Some(n) = truncate(&mut out[key], limit) {
            repairs.push(json!({"code":format!("{key}_trimmed"),"dropped":n}));
        }
    }
    for (key, kind, list, keep) in [
        ("issues", "issue", "steps", STEPS.1),
        ("strengths", "strength", "keep", KEEP.1),
    ] {
        for item in array(&mut out[key]).iter_mut() {
            if let Some(n) = truncate(&mut item[list], keep) {
                repairs.push(json!({"code":format!("{list}_trimmed"),"item":card(input, kind, item),"dropped":n}));
            }
            if let Some(n) = truncate(&mut item["evidence"], EVIDENCE_LIMIT) {
                repairs.push(
                    json!({"code":"evidence_trimmed","item":card(input, kind, item),"dropped":n}),
                );
            }
        }
    }
    if !has_focus(input) {
        for (key, kind, field) in [
            ("issues", "issue", "fix_you"),
            ("strengths", "strength", "you"),
        ] {
            for item in array(&mut out[key]).iter_mut() {
                if !item[field].is_null() {
                    item[field] = Value::Null;
                    repairs.push(
                        json!({"code":format!("{field}_dropped"),"item":card(input, kind, item)}),
                    );
                }
            }
        }
    }
    // 4 language
    if out["language"] != input["language"] {
        return Err(fail("language", "/language"));
    }
    let mut all_texts: Vec<(String, &'static str, String)> = vec![(
        "/summary".into(),
        "summary",
        string(&out["summary"]).to_owned(),
    )];
    for (key, kind) in [
        ("issues", "issue"),
        ("strengths", "strength"),
        ("next_match", "next_match"),
    ] {
        for (i, item) in items(&out[key]).iter().enumerate() {
            for (name, text) in texts(kind, item) {
                let field = name.split_once('.').map_or(name, |(_, f)| f);
                all_texts.push((format!("/{key}/{i}/{field}"), name, text));
            }
        }
    }
    for (path, _, text) in &all_texts {
        if HAN.is_match(text) != zh {
            return Err(fail("language", path.clone()));
        }
    }
    // 5 length: list minimums, the issue / action minimum when E is non-empty, texts and line breaks
    for (key, list, min) in [("issues", "steps", STEPS.0), ("strengths", "keep", KEEP.0)] {
        if let Some(i) = items(&out[key])
            .iter()
            .position(|item| items(&item[list]).len() < min)
        {
            return Err(fail("length", format!("/{key}/{i}/{list}")));
        }
    }
    if !bad.is_empty() {
        for key in ["issues", "next_match"] {
            if items(&out[key]).is_empty() {
                return Err(fail("length", format!("/{key}")));
            }
        }
    }
    for (path, name, text) in &all_texts {
        let (zh_limit, en_limit) = text_limit(name);
        let limit = if zh { zh_limit } else { en_limit };
        let breaks = BREAK.find_iter(text).count();
        if text.chars().all(whitespace)
            || text_len(text, zh) > limit
            || (breaks > 0 && (*name != "issue.observed" || breaks >= OBSERVED_MAX_LINES))
        {
            return Err(fail("length", path.clone()));
        }
    }
    // 6 strengths: id, local eligibility, evidence phase (done), digits, first per principle; a failure drops it
    let mut kept: Vec<Value> = Vec::new();
    for mut s in std::mem::take(array(&mut out["strengths"])) {
        let checked = (|| {
            let p = principle(input, &s["principle"]).ok_or("unknown_id")?;
            if !good.contains(string(&s["principle"])) {
                return Err("strength_not_local");
            }
            let fields = texts("strength", &s);
            let (survivors, repair) =
                evidence_phase(input, p, false, items(&s["evidence"]), &fields)?;
            if !item_violations(input, p, &fields, &survivors).is_empty() {
                return Err("digits");
            }
            if kept.iter().any(|k| k["principle"] == s["principle"]) {
                return Err("duplicate_principle");
            }
            Ok((survivors, repair))
        })();
        match checked {
            Ok((survivors, repair)) => {
                s["evidence"] = survivors.into();
                if let Some(mut r) = repair {
                    r["item"] = card(input, "strength", &s);
                    repairs.push(r);
                }
                kept.push(s);
            }
            Err(code) => repairs.push(
                json!({"code":"strength_dropped","item":card(input, "strength", &s),"reason":code}),
            ),
        }
    }
    out["strengths"] = kept.into();
    // 7 ids over the whole report; confidence clamp
    let rank = |c: &Value| match c.as_str() {
        Some("low") => 0,
        Some("medium") => 1,
        _ => 2,
    };
    for (i, item) in array(&mut out["issues"]).iter_mut().enumerate() {
        let p = principle(input, &item["principle"])
            .ok_or_else(|| fail("unknown_id", format!("/issues/{i}/principle")))?;
        if rank(&item["confidence"]) > rank(&p["confidence"]) {
            item["confidence"] = p["confidence"].clone();
            repairs.push(json!({"code":"confidence_clamped","item":card(input, "issue", item)}));
        }
    }
    // 8 consistency: resolve every action to its issue object, drop non-local issues, then drop and remap actions
    let issues = std::mem::take(array(&mut out["issues"]));
    let links: Vec<(Value, Option<usize>)> = std::mem::take(array(&mut out["next_match"]))
        .into_iter()
        .map(|n| {
            let target = n["issue"]
                .as_i64()
                .and_then(|i| usize::try_from(i).ok())
                .filter(|i| *i < issues.len());
            (n, target)
        })
        .collect();
    let mut remap = BTreeMap::new();
    let mut local = Vec::new();
    for (i, item) in issues.iter().enumerate() {
        if bad.contains(string(&item["principle"])) {
            remap.insert(i, local.len());
            local.push(item.clone());
        } else {
            repairs.push(json!({"code":"issue_not_local","item":card(input, "issue", item)}));
        }
    }
    if !bad.is_empty() && local.is_empty() {
        return Err(fail("consistency", "/issues"));
    }
    let mut actions = Vec::new();
    for (mut n, target) in links {
        match target.and_then(|t| remap.get(&t)) {
            Some(&index) => {
                n["issue"] = json!(index);
                actions.push(n);
            }
            None => repairs.push(json!({
                "code":"next_match_dropped",
                "issue":target.map_or(Value::Null, |t| card(input, "issue", &issues[t])),
                "reason":if target.is_none() { "index_out_of_range" } else { "issue_not_local" }
            })),
        }
    }
    out["issues"] = local.into();
    out["next_match"] = actions.into();
    // 9 evidence phase over every issue; one code by priority, never by order
    let mut found: BTreeMap<&str, usize> = BTreeMap::new();
    let mut evidence_repairs = Vec::new();
    let next_match = items(&out["next_match"]).to_vec();
    for (i, item) in array(&mut out["issues"]).iter_mut().enumerate() {
        let p = principle(input, &item["principle"]).expect("step 7");
        let mut fields = texts("issue", item);
        for n in next_match.iter().filter(|n| n["issue"] == i) {
            fields.extend(texts("next_match", n));
        }
        match evidence_phase(input, p, true, items(&item["evidence"]), &fields) {
            Ok((survivors, repair)) => {
                item["evidence"] = survivors.into();
                if let Some(mut r) = repair {
                    r["item"] = card(input, "issue", item);
                    evidence_repairs.push(r);
                }
            }
            Err(code) => {
                found.entry(code).or_insert(i);
            }
        }
    }
    for code in EVIDENCE_CODES {
        if let Some(i) = found.get(code) {
            return Err(fail(code, format!("/issues/{i}/evidence")));
        }
    }
    repairs.extend(evidence_repairs);
    // 10 replay: a valid requested replay stays; otherwise the stable fallback; none -> fail
    for (i, item) in array(&mut out["issues"]).iter_mut().enumerate() {
        let p = principle(input, &item["principle"]).expect("step 7");
        let evidence = items(&item["evidence"]).to_vec();
        if replay_valid(input, p, &item["replay"], &evidence) {
            continue;
        }
        let fb = fallback_replay(input, p, &evidence, Verdict::NotDone)
            .ok_or_else(|| fail("replay", format!("/issues/{i}/replay")))?;
        repairs.push(
            json!({"code":"replay_replaced","item":card(input, "issue", item),
            "ref":[fb["match"], fb["round"], fb["fact"]]}),
        );
        item["replay"] = fb;
    }
    // 11 digits on every retained field; the summary over the union of the retained items (5.5)
    let mut summary = Allowed::default();
    let mut summary_pairs = Pairs::new();
    for (i, item) in items(&out["issues"]).iter().enumerate() {
        let p = principle(input, &item["principle"]).expect("step 7");
        let (a, pairs) = digits21::evidence_allowed(input, p, items(&item["evidence"]));
        summary.merge(&a);
        summary_pairs.extend(pairs.iter().cloned());
        if !digits21::violations(&texts("issue", item), &a, &pairs).is_empty() {
            return Err(fail("digits", format!("/issues/{i}")));
        }
        for (j, n) in items(&out["next_match"]).iter().enumerate() {
            if n["issue"] == i
                && !digits21::violations(&texts("next_match", n), &a, &pairs).is_empty()
            {
                return Err(fail("digits", format!("/next_match/{j}")));
            }
        }
    }
    for (i, s) in items(&out["strengths"]).iter().enumerate() {
        let p = principle(input, &s["principle"]).expect("step 6");
        let (a, pairs) = digits21::evidence_allowed(input, p, items(&s["evidence"]));
        summary.merge(&a);
        summary_pairs.extend(pairs.iter().cloned());
        if !digits21::violations(&texts("strength", s), &a, &pairs).is_empty() {
            return Err(fail("digits", format!("/strengths/{i}")));
        }
    }
    for m in items(&input["matches"]) {
        summary.add_match(string(&m["match"]));
        summary.collect(&json!([
            m["score"]["us"],
            m["score"]["them"],
            m["rounds_played"]
        ]));
    }
    let text = vec![("summary", string(&out["summary"]).to_owned())];
    if !digits21::violations(&text, &summary, &summary_pairs).is_empty() {
        return Err(fail("digits", "/summary"));
    }
    // 12 duplicates
    let mut seen = BTreeSet::new();
    for (i, item) in items(&out["issues"]).iter().enumerate() {
        if !seen.insert(string(&item["principle"])) {
            return Err(fail(
                "duplicate_principle",
                format!("/issues/{i}/principle"),
            ));
        }
    }
    // 13 actions
    if !bad.is_empty() && items(&out["next_match"]).is_empty() {
        return Err(fail("next_match", "/next_match"));
    }
    // strength replays (after 13, local, not output)
    let strength_replays = items(&out["strengths"])
        .iter()
        .map(|s| {
            let p = principle(input, &s["principle"]).expect("step 6");
            fallback_replay(input, p, items(&s["evidence"]), Verdict::Done).unwrap_or(Value::Null)
        })
        .collect();
    // 14 privacy: the normalized report and the repair records
    repairs.sort_by_cached_key(py_dumps);
    privacy::privacy(&json!([out, repairs]).to_string(), accounts, keys)
        .map_err(|_| fail("privacy", ""))?;
    Ok(Validated {
        report: out,
        repairs,
        strength_replays,
    })
}
