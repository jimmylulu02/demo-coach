//! Team tactics coach. Generation speaks contract 2.1 (TEAM_ASSESSMENT part 5); contract 2.0 stays frozen for saved
//! 2.0 reports (5.8). DTO construction never includes local replay identifiers.
pub(crate) mod assessment;
mod digits;
mod digits21;
pub(crate) mod dto;
mod facts;
pub(crate) mod files;
pub(crate) mod levels;
pub(crate) mod local;
mod order;
pub(crate) mod round_replay;
pub(crate) mod scenes;
pub(crate) mod validate;
mod validate21;

use serde_json::Value;
use std::sync::LazyLock;

/// The contract every new request, body and saved report uses.
pub const CONTRACT: &str = "2.1";
/// Frozen: saved reports written before contract 2.1 (TEAM_ASSESSMENT 5.8).
pub const CONTRACT_2_0: &str = "2.0";

const INPUT_SCHEMA: &str = include_str!("../../../../llm/coach/input.schema.json");
const OUTPUT_SCHEMA: &str = include_str!("../../../../llm/coach/output.schema.json");
const INPUT_SCHEMA_2_0: &str = include_str!("../../../../llm/coach/v2.0/input.schema.json");
const OUTPUT_SCHEMA_2_0: &str = include_str!("../../../../llm/coach/v2.0/output.schema.json");

fn compile(text: &str) -> jsonschema::Validator {
    let schema = serde_json::from_str(text).expect("coach schema JSON");
    jsonschema::draft202012::new(&schema).expect("coach schema")
}

static INPUT: LazyLock<jsonschema::Validator> = LazyLock::new(|| compile(INPUT_SCHEMA));
static INPUT_2_0: LazyLock<jsonschema::Validator> = LazyLock::new(|| compile(INPUT_SCHEMA_2_0));
static OUTPUT: LazyLock<jsonschema::Validator> = LazyLock::new(|| compile(OUTPUT_SCHEMA));
static OUTPUT_2_0: LazyLock<jsonschema::Validator> = LazyLock::new(|| compile(OUTPUT_SCHEMA_2_0));

/// A request is checked against the schema of its own contract; any other contract is invalid.
fn input_valid(data: &Value) -> bool {
    match data["contract"].as_str() {
        Some(CONTRACT) => INPUT.is_valid(data),
        Some(CONTRACT_2_0) => INPUT_2_0.is_valid(data),
        _ => false,
    }
}

fn items(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn string(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests21;

pub mod flow;
pub mod store;
pub(crate) mod transport;
pub(crate) mod wire;
pub use dto::{build, InputError, Source, Team};
pub use flow::{Input, Pick};

impl InputError {
    pub fn key(self) -> String {
        crate::llm::err(match self {
            Self::Selection => "coach_selection",
            Self::UnsupportedMap => "coach_unsupported_map",
            Self::DuplicateAgent => "coach_duplicate_agent",
            Self::Data => "coach_data",
            Self::InputLimit => "input_limit",
            Self::Privacy => "privacy",
        })
    }
}
