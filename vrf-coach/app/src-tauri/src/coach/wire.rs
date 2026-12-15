//! Contract 2.1 provider request bodies and local price estimates. Only 2.1 is ever sent (TEAM_ASSESSMENT 5.8): a saved
//! 2.0 report is opened and exported, never generated or repaired again.
use super::{dto::Request, items, string, validate::Failure, CONTRACT, OUTPUT_SCHEMA};
use crate::llm::{err, hash, price, Config, Detail, Effort, Provider, Result};
use serde::Serialize;
use serde_json::{json, Value};
use std::sync::LazyLock;

static SETTINGS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../llm/providers.json")).expect("provider settings")
});

/// The output schema as it is sent: the file's text without whitespace, so its keys keep the file's order. A parsed
/// `Value` sorts object keys (`serde_json` without `preserve_order`), and Anthropic and OpenAI structured outputs write
/// the keys in schema order: a sorted schema had the model write `issues` before `language` and `summary` last, and
/// `confidence` / `evidence` before `principle`, against the prompts and their example (AI2-7d).
static WIRE_SCHEMA: LazyLock<String> = LazyLock::new(|| {
    let mut out = String::with_capacity(OUTPUT_SCHEMA.len());
    let (mut in_string, mut escaped) = (false, false);
    for ch in OUTPUT_SCHEMA.chars() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false
            } else if ch == '\\' {
                escaped = true
            } else if ch == '"' {
                in_string = false
            }
        } else if ch == '"' {
            in_string = true;
            out.push(ch)
        } else if !ch.is_ascii_whitespace() {
            out.push(ch)
        }
    }
    let parsed: Value = serde_json::from_str(&out).expect("coach wire schema JSON");
    assert_eq!(
        parsed,
        serde_json::from_str::<Value>(OUTPUT_SCHEMA).unwrap(),
        "coach wire schema"
    );
    out
});

/// DeepSeek has no thinking-effort level (it only turns thinking on or off): a config that names one is refused.
pub fn config_ok(c: &Config) -> bool {
    !(c.provider == Provider::Deepseek && c.effort.is_some())
        && matches!(c.language.as_str(), "en" | "zh-CN")
        && !c.model.is_empty()
        && c.model.len() <= 128
        && c.model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._:/".contains(&b))
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Cost {
    pub typical_usd: f64,
    pub envelope_usd: f64,
}

#[derive(Clone, Debug, Serialize)]
pub struct Body {
    pub body: String,
    pub hash: String,
    pub bytes: usize,
    pub cost: Option<Cost>,
    pub price_checked_on: &'static str,
    pub prompt_hash: String,
    pub schema_hash: String,
    pub max_output_tokens: usize,
    pub summary: Summary,
}

#[derive(Clone, Debug, Serialize)]
pub struct Summary {
    pub language: String,
    pub provider: Provider,
    pub model: String,
    pub matches: Vec<SummaryMatch>,
    pub principles: usize,
    pub repair: bool,
    /// The effort level the body sends (the chosen one, else `coach_effort`); null for DeepSeek.
    pub effort: Option<Effort>,
    /// The chosen detail level; null when none was chosen (today's prompt, as "default").
    pub detail: Option<Detail>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SummaryMatch {
    pub alias: String,
    pub map: String,
    pub rounds: usize,
    pub focus: Option<String>,
}

/// Only the models llm/providers.json prices get an estimate. The typical output follows the detail level (TD-A:
/// a guess until TA-7 measures it); the envelope stays the output limit.
pub fn cost(config: &Config, bytes: usize) -> Option<Cost> {
    let cfg = config.provider.config();
    let model = &config.model;
    let priced = cfg["model"] == *model
        || items(&cfg["also_priced"])
            .iter()
            .any(|v| v == model.as_str());
    priced.then(|| Cost {
        typical_usd: price(&cfg, bytes as f64 / 3.5, typical_output(config.detail)),
        envelope_usd: price(&cfg, (bytes + 2048) as f64, max_output()),
    })
}

pub fn typical_output(detail: Option<Detail>) -> usize {
    SETTINGS["coach_typical_output_tokens"][detail.unwrap_or(Detail::Default).id()]
        .as_u64()
        .expect("coach typical output tokens") as usize
}

/// The fixed paragraph a detail level adds after the system prompt; none for "default" (today's prompt).
pub fn detail_paragraph(detail: Option<Detail>, language: &str) -> Option<&'static str> {
    Some(match (detail?, language) {
        (Detail::Default, _) => return None,
        (Detail::Simple, "en") => include_str!("../../../../llm/coach/prompts/detail.simple.en.md"),
        (Detail::Simple, _) => include_str!("../../../../llm/coach/prompts/detail.simple.zh-CN.md"),
        (Detail::Detailed, "en") => include_str!("../../../../llm/coach/prompts/detail.detailed.en.md"),
        (Detail::Detailed, _) => include_str!("../../../../llm/coach/prompts/detail.detailed.zh-CN.md"),
    })
}

fn max_output() -> usize {
    SETTINGS["coach_max_output_tokens"]
        .as_u64()
        .expect("coach output token limit") as usize
}

pub fn expected_bytes(c: &Config) -> usize {
    let p = &SETTINGS["providers"][c.provider.id()]["coach_progress"];
    let model = p["models"].get(&c.model).unwrap_or(&p["default"]);
    let count = |k| model[k].as_u64().expect("coach progress estimate") as usize;
    count("text_bytes") + count("reasoning_bytes")
}

pub fn body(c: &Config, input: &Request, repair: Option<&Failure>) -> Result<Body> {
    if !config_ok(c) || input.data["language"] != c.language || input.data["contract"] != CONTRACT {
        return Err(err("model_config"));
    }
    let (system, instruction) = if c.language == "en" {
        (
            include_str!("../../../../llm/coach/prompts/system.en.md"),
            include_str!("../../../../llm/coach/prompts/repair.en.md"),
        )
    } else {
        (
            include_str!("../../../../llm/coach/prompts/system.zh-CN.md"),
            include_str!("../../../../llm/coach/prompts/repair.zh-CN.md"),
        )
    };
    let mut system = system.to_owned();
    if let Some(paragraph) = detail_paragraph(c.detail, &c.language) {
        system.push_str("\n\n");
        system.push_str(paragraph.trim_end());
    }
    if let Some(f) = repair {
        use std::fmt::Write;
        let path = if f.path.is_empty() { "/" } else { &f.path };
        write!(
            &mut system,
            "\n\n{}",
            instruction
                .replace("{{code}}", f.code)
                .replace("{{path}}", path)
        )
        .unwrap();
    }
    let cfg = c.provider.config();
    // the chosen thinking effort, else the provider's coach default (TA-6 phase 2)
    let effort = match c.effort {
        Some(e) => json!(e.id()),
        None => cfg["coach_effort"].clone(),
    };
    let schema: Value = serde_json::from_str(OUTPUT_SCHEMA).expect("coach output schema JSON");
    let data = json!({"role":"user","content":input.compact});
    let limit = max_output();
    let value = match c.provider {
        Provider::Anthropic => json!({
            "model":c.model,"system":system,"messages":[data],"max_tokens":limit,"stream":true,
            "output_config":{"effort":effort,"format":{"type":"json_schema","schema":schema}}
        }),
        Provider::Openai => json!({
            "model":c.model,"instructions":system,"input":[data],"max_output_tokens":limit,"stream":true,"store":false,
            "reasoning":{"effort":effort},
            "text":{"format":{"type":"json_schema","name":"demo_coach_team_report","strict":true,"schema":schema}}
        }),
        Provider::Deepseek => {
            system.push_str(&format!("\nRequired JSON schema: {}", *WIRE_SCHEMA));
            json!({
                "model":c.model,"messages":[{"role":"system","content":system},data],"max_tokens":limit,"stream":true,
                "thinking":{"type":cfg["coach_thinking"]},"stream_options":{"include_usage":true},
                "response_format":{"type":"json_object"}
            })
        }
    };
    let user = match c.provider {
        Provider::Anthropic => &value["messages"][0],
        Provider::Openai => &value["input"][0],
        Provider::Deepseek => &value["messages"][1],
    };
    let outgoing: Value =
        serde_json::from_str(string(&user["content"])).map_err(|_| err("model_config"))?;
    let matches = items(&outgoing["matches"])
        .iter()
        .map(|m| SummaryMatch {
            alias: string(&m["match"]).into(),
            map: string(&m["map"]).into(),
            rounds: items(&m["rounds"]).len(),
            focus: m["focus"]["player"].as_str().map(str::to_owned),
        })
        .collect();
    let summary = Summary {
        model: string(&value["model"]).into(),
        provider: c.provider.clone(),
        language: string(&outgoing["language"]).into(),
        principles: items(&outgoing["catalog"]).len(),
        matches,
        repair: repair.is_some(),
        effort: match c.provider {
            Provider::Deepseek => None,
            _ => serde_json::from_value(effort).ok(),
        },
        detail: c.detail,
    };
    // Put the schema back in file order (WIRE_SCHEMA): the same JSON value with its keys reordered.
    let sorted = schema.to_string();
    let mut body = value.to_string();
    if c.provider != Provider::Deepseek {
        debug_assert_eq!(body.matches(&sorted).count(), 1);
        body = body.replacen(&sorted, &WIRE_SCHEMA, 1);
    }
    let bytes = body.len();
    Ok(Body {
        hash: hash(&body),
        bytes,
        cost: cost(c, bytes),
        price_checked_on: string(&SETTINGS["checked_on"]),
        prompt_hash: hash(&system),
        schema_hash: hash(&WIRE_SCHEMA),
        max_output_tokens: limit,
        summary,
        body,
    })
}
