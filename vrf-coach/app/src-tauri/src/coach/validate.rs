//! Ordered validation of a complete response. Failures carry only local codes and paths.
//!
//! `response` and `validate` dispatch on the request's contract: 2.1 (`validate21.rs`, TEAM_ASSESSMENT 5.4) for every
//! new request, the frozen 2.0 validator below for saved 2.0 reports (5.8). The 2.0 code is unchanged since contract
//! 2.0 (only renamed to `validate_2_0` and pointed at the frozen schema in llm/coach/v2.0/).
use super::{
    facts::{self, Verdict},
    items, string,
    transport::MAX_TRANSPORT,
    CONTRACT, CONTRACT_2_0, OUTPUT_2_0 as OUTPUT,
};
use crate::llm::privacy;
use serde::Serialize;
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::LazyLock};
static NFKC: LazyLock<icu_normalizer::ComposingNormalizerBorrowed<'static>> =
    LazyLock::new(icu_normalizer::ComposingNormalizer::new_nfkc);
static HAN: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\p{Han}").expect("Han pattern"));
static BREAK: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"\r\n|[\r\n\x0b\x0c\x1c-\x1e\x85\u{2028}\u{2029}]")
        .expect("line terminator pattern")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    pub code: &'static str,
    pub path: String,
}

impl Failure {
    pub fn new(code: &'static str, path: impl Into<String>) -> Self {
        Self {
            code,
            path: path.into(),
        }
    }

    pub fn key(&self) -> String {
        format!("llm_error.invalid_output|{}", self.code)
    }
}

#[derive(Debug, Serialize)]
pub struct Validated {
    pub report: Value,
    pub repairs: Vec<Value>,
    /// Contract 2.1: per retained strength its locally derived replay ({match, round, fact}) or null (5.4, 5.7). Not
    /// model output. Always empty for 2.0.
    pub strength_replays: Vec<Value>,
}

pub fn response(
    input: &Value,
    raw: &str,
    transport: usize,
    accounts: &[String],
    keys: &[String],
) -> Result<Validated, Failure> {
    if transport > MAX_TRANSPORT || raw.len() > privacy::MAX_OUTPUT {
        return Err(Failure::new("too_large", ""));
    }
    let output = privacy::parse(raw)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| Failure::new("json", ""))?;
    validate(input, output, accounts, keys)
}

/// Steps after the transport step, by the request's contract; any other contract is a schema failure.
pub fn validate(
    input: &Value,
    out: Value,
    accounts: &[String],
    keys: &[String],
) -> Result<Validated, Failure> {
    match input["contract"].as_str() {
        Some(CONTRACT) => super::validate21::validate(input, out, accounts, keys),
        Some(CONTRACT_2_0) => validate_2_0(input, out, accounts, keys),
        _ => Err(Failure::new("schema", "/contract")),
    }
}

/// Contract 2.0, frozen (LLM_DESIGN 7.13): saved 2.0 reports only.
fn validate_2_0(
    input: &Value,
    mut out: Value,
    accounts: &[String],
    keys: &[String],
) -> Result<Validated, Failure> {
    if let Some(e) = OUTPUT.iter_errors(&out).next() {
        return Err(Failure::new("schema", e.instance_path.to_string()));
    }
    if out["contract"] != input["contract"] {
        return Err(Failure::new("schema", "/contract"));
    }
    let mut repairs = Vec::new();
    for (key, limit) in [("issues", 3), ("strengths", 2), ("next_match", 3)] {
        if let Some(n) = trim(&mut out[key], limit) {
            repairs.push(json!({"code":format!("{key}_trimmed"), "dropped":n}));
        }
    }
    for key in ["issues", "strengths"] {
        for (i, item) in array(&mut out[key]).iter_mut().enumerate() {
            if let Some(n) = trim(&mut item["evidence"], 5) {
                repairs.push(
                    json!({"code":"evidence_trimmed","item":format!("{key}[{i}]"),"dropped":n}),
                );
            }
        }
    }
    if !items(&input["matches"])
        .iter()
        .any(|m| !m["focus"].is_null())
    {
        for (i, item) in array(&mut out["issues"]).iter_mut().enumerate() {
            if !item["fix_you"].is_null() {
                item["fix_you"] = Value::Null;
                repairs.push(json!({"code":"fix_you_dropped","item":format!("issues[{i}]")}));
            }
        }
    }
    check_texts(input, &out)?;

    let principle = |i: &Value| {
        items(&input["catalog"])
            .iter()
            .find(|p| p["id"] == i["principle"])
    };
    let mut strengths = Vec::new();
    let mut seen = BTreeSet::new();
    for (i, s) in array(&mut out["strengths"]).drain(..).enumerate() {
        let check = (|| {
            let p = principle(&s).ok_or("unknown_id")?;
            let found = evidence(input, p, &s).ok_or("evidence_unknown")?;
            if !polarity(&found, Verdict::Done) {
                return Err("evidence_polarity");
            }
            minimum(p, &found, Verdict::Done)?;
            let allowed = super::digits::Allowed::for_item(input, p, &s);
            if !fields(&s, STRENGTH).all(|(_, text)| allowed.check(text)) {
                return Err("digits");
            }
            if !seen.insert(string(&p["id"])) {
                return Err("duplicate_principle");
            }
            Ok(())
        })();
        match check {
            Ok(()) => strengths.push(s),
            Err(code) => repairs.push(
                json!({"code":"strength_dropped","item":format!("strengths[{i}]"),"reason":code}),
            ),
        }
    }
    out["strengths"] = strengths.into();

    // Complete each step for every issue before proceeding to the next.
    let mut principles = Vec::new();
    for (i, item) in array(&mut out["issues"]).iter_mut().enumerate() {
        let p = principle(item)
            .ok_or_else(|| Failure::new("unknown_id", format!("/issues/{i}/principle")))?;
        if item["confidence"] == "medium" && p["confidence"] == "low" {
            item["confidence"] = p["confidence"].clone();
            repairs.push(json!({"code":"confidence_clamped","item":format!("issues[{i}]")}));
        }
        principles.push(p);
    }
    let issues = items(&out["issues"]);
    let mut checked = Vec::new();
    for (i, (item, p)) in issues.iter().zip(&principles).enumerate() {
        checked
            .push(evidence(input, p, item).ok_or_else(|| {
                Failure::new("evidence_unknown", format!("/issues/{i}/evidence"))
            })?);
    }
    for (i, found) in checked.iter().enumerate() {
        if !polarity(found, Verdict::NotDone) {
            return Err(Failure::new(
                "evidence_polarity",
                format!("/issues/{i}/evidence"),
            ));
        }
    }
    let mut context_only = None;
    for (i, (found, p)) in checked.iter().zip(&principles).enumerate() {
        if let Err(code) = minimum(p, found, Verdict::NotDone) {
            let failure = Failure::new(code, format!("/issues/{i}/evidence"));
            if code == "evidence_too_few" {
                return Err(failure);
            }
            context_only.get_or_insert(failure);
        }
    }
    if let Some(failure) = context_only {
        return Err(failure);
    }
    for (i, (item, p)) in issues.iter().zip(&principles).enumerate() {
        if !check_replay(input, p, item) {
            return Err(Failure::new("replay", format!("/issues/{i}/replay")));
        }
    }
    let mut allowed_issues = Vec::new();
    let mut combined = super::digits::Allowed::default();
    for (i, (item, p)) in issues.iter().zip(&principles).enumerate() {
        let a = super::digits::Allowed::for_item(input, p, item);
        for (field, text) in fields(item, ISSUE) {
            if !a.check(text) {
                return Err(Failure::new("digits", format!("/issues/{i}/{field}")));
            }
        }
        combined.merge(&a);
        allowed_issues.push(a);
    }
    combined.include_score(input);
    if !combined.check(string(&out["summary"])) {
        return Err(Failure::new("digits", "/summary"));
    }
    for (i, line) in items(&out["next_match"]).iter().enumerate() {
        if let Some(allowed) = index(line).and_then(|index| allowed_issues.get(index)) {
            if !allowed.check(string(&line["text"])) {
                return Err(Failure::new("digits", format!("/next_match/{i}/text")));
            }
        }
    }
    let mut seen = BTreeSet::new();
    for (i, p) in principles.iter().enumerate() {
        if !seen.insert(string(&p["id"])) {
            return Err(Failure::new(
                "duplicate_principle",
                format!("/issues/{i}/principle"),
            ));
        }
    }

    let count = issues.len();
    let mut next_match = Vec::new();
    for (i, line) in array(&mut out["next_match"]).drain(..).enumerate() {
        if index(&line).is_some_and(|index| index < count) {
            next_match.push(line);
        } else {
            repairs.push(json!({"code":"next_match_dropped","item":format!("next_match[{i}]")}));
        }
    }
    if next_match.is_empty() {
        return Err(Failure::new("next_match", "/next_match"));
    }
    out["next_match"] = next_match.into();
    privacy::privacy(&out.to_string(), accounts, keys).map_err(|_| Failure::new("privacy", ""))?;
    Ok(Validated {
        report: out,
        repairs,
        strength_replays: Vec::new(),
    })
}

fn index(line: &Value) -> Option<usize> {
    usize::try_from(line["issue"].as_i64()?).ok()
}

fn array(value: &mut Value) -> &mut Vec<Value> {
    value.as_array_mut().expect("validated coach array")
}

fn trim(value: &mut Value, limit: usize) -> Option<usize> {
    let list = array(value);
    let excess = list.len().checked_sub(limit).filter(|n| *n != 0)?;
    list.truncate(limit);
    Some(excess)
}

type Field = (&'static str, usize, usize);
const SUMMARY: &[Field] = &[("summary", 140, 60)];
const ISSUE: &[Field] = &[
    ("title", 16, 8),
    ("observed", 320, 140),
    ("fix_team", 160, 70),
    ("fix_you", 120, 55),
];
const STRENGTH: &[Field] = &[("title", 16, 8), ("text", 80, 35)];
const NEXT: &[Field] = &[("text", 40, 20)];

fn fields<'a>(
    item: &'a Value,
    definition: &'static [Field],
) -> impl Iterator<Item = (&'static str, &'a str)> {
    definition
        .iter()
        .filter_map(|&(k, _, _)| item[k].as_str().map(|text| (k, text)))
}

pub fn nfkc(s: &str) -> std::borrow::Cow<'_, str> {
    NFKC.normalize(s)
}

fn whitespace(c: char) -> bool {
    c.is_whitespace() || ('\u{001c}'..='\u{001f}').contains(&c)
}

fn check_texts(input: &Value, out: &Value) -> Result<(), Failure> {
    if out["language"] != input["language"] {
        return Err(Failure::new("language", "/language"));
    }
    let zh = input["language"] == "zh-CN";
    let mut texts = Vec::new();
    let mut append = |item: &Value, prefix: &str, definitions: &[Field]| {
        for &(field, zh_limit, en_limit) in definitions {
            if let Some(text) = item[field].as_str() {
                texts.push((
                    format!("{prefix}/{field}"),
                    field,
                    text.to_owned(),
                    if zh { zh_limit } else { en_limit },
                ));
            }
        }
    };
    append(out, "", SUMMARY);
    for (array, definition) in [
        ("issues", ISSUE),
        ("strengths", STRENGTH),
        ("next_match", NEXT),
    ] {
        for (i, item) in items(&out[array]).iter().enumerate() {
            append(item, &format!("/{array}/{i}"), definition);
        }
    }
    for (path, _, text, _) in &texts {
        if HAN.is_match(text) != zh {
            return Err(Failure::new("language", path));
        }
    }
    for key in ["issues", "next_match"] {
        if items(&out[key]).is_empty() {
            return Err(Failure::new("length", format!("/{key}")));
        }
    }
    for (path, field, text, limit) in texts {
        let normalized = nfkc(&text);
        let n = if zh {
            normalized.chars().filter(|&c| !whitespace(c)).count()
        } else {
            normalized
                .split(whitespace)
                .filter(|s| !s.is_empty())
                .count()
        };
        let max_breaks = if field == "observed" { 4 } else { 0 };
        if n == 0 || n > limit || BREAK.find_iter(&text).take(max_breaks + 1).count() > max_breaks {
            return Err(Failure::new("length", path));
        }
    }
    Ok(())
}

struct Evidence<'a> {
    match_id: &'a str,
    round: Option<i64>,
    verdict: Verdict,
}

fn evidence<'a>(input: &Value, principle: &Value, item: &'a Value) -> Option<Vec<Evidence<'a>>> {
    items(&item["evidence"])
        .iter()
        .map(|e| {
            let (m, r) = facts::match_round(input, e)?;
            let verdict = facts::verdict(principle, m, r, string(&e["fact"]))?;
            Some(Evidence {
                match_id: string(&e["match"]),
                round: e["round"].as_i64(),
                verdict,
            })
        })
        .collect()
}

fn polarity(found: &[Evidence<'_>], want: Verdict) -> bool {
    found
        .iter()
        .all(|e| e.verdict == want || e.verdict == Verdict::Context)
}

fn minimum(p: &Value, found: &[Evidence<'_>], want: Verdict) -> Result<(), &'static str> {
    let distinct: BTreeSet<_> = found
        .iter()
        .filter(|e| e.verdict == want)
        .map(|e| (e.match_id, e.round))
        .collect();
    let required = if want == Verdict::NotDone {
        p["min_evidence"]["n"].as_u64().unwrap_or(1)
    } else {
        1
    };
    if found.is_empty() {
        Err("evidence_too_few")
    } else if distinct.is_empty() {
        Err("evidence_context_only")
    } else if (distinct.len() as u64) < required {
        Err("evidence_too_few")
    } else {
        Ok(())
    }
}

fn check_replay(input: &Value, p: &Value, item: &Value) -> bool {
    let rp = &item["replay"];
    let key = string(&rp["fact"]);
    if !facts::has_fact(p, key)
        || !items(&item["evidence"])
            .iter()
            .any(|e| e["match"] == rp["match"] && e["round"] == rp["round"])
    {
        return false;
    }
    match facts::match_round(input, rp) {
        Some((_, None)) => facts::match_unit(p),
        Some((_, Some(r))) => !facts::match_unit(p) && facts::has_moment(r, key),
        None => false,
    }
}
