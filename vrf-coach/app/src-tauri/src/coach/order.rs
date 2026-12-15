//! Stable wire order, including nested objects. The report engine's `Value` uses sorted keys.
//!
//! Every object has a fixed field order below, matched by its set of keys. The one exception is the fact-key maps of
//! a 2.1 `verdicts` row (`not_done`, `done`): their keys follow the principle's catalog fact order, read from the
//! request's own catalog (`reference.verdict_rows`).
use serde::ser::{Error, Serialize, SerializeMap, SerializeSeq, Serializer};
use serde_json::{Map, Value};

const REQUEST_2_1: &str =
    "contract language catalog_version matches catalog aggregates assessment verdicts";
const VERDICT_ROW: &str = "principle scope not_done done";

const FIELD_ORDERS: &[&str] = &[
    REQUEST_2_1,
    "contract language catalog_version matches catalog aggregates",
    "match map queue rounds_played score first_side_us overtime flags players focus rounds",
    "us them",
    "player name role",
    "player facts economy",
    "key side n of_n",
    "rounds solo_buy solo_save",
    "r side won result afk buy desync exec plant def retake deaths kills",
    "team site class clock fake_site kinds util_players entrants entry",
    "who clock",
    "who role clock support_s support_last_s support_kinds support_by dry self_only flash_for self_flash second_s mate_m died_s traded_3s traded_5s kill",
    "team at15 empty15 on_site util left_early",
    "A B C",
    "us us_traded_3s them them_traded_3s",
    "t killer victim traded_3s place mate_m",
    "team site clock post_util",
    "team alive anchors anchor_players arrivals util_before first_alone defused",
    "who t",
    "who from to left arrived attackers_seen att_util_there",
    "id topic short text solo_queue_note scope sides roles confidence source_kinds facts thresholds min_evidence",
    "key polarity when only_if",
    "any",
    "all",
    "op value",
    "id value unit kind fact",
    "unit n",
    "key op",
    "key op value",
    "field op value",
    "op",
    "principle scope of not_done done not_done_won done_won keys counts focus",
    "key of not_done done",
    "name value",
    "scope issues strengths thin na",
];

pub struct Ordered<'a>(pub &'a Value);

impl Serialize for Ordered<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(fields) => {
                let order = FIELD_ORDERS
                    .iter()
                    .find(|keys| {
                        keys.split_ascii_whitespace().count() == fields.len()
                            && keys
                                .split_ascii_whitespace()
                                .all(|key| fields.contains_key(key))
                    })
                    .ok_or_else(|| S::Error::custom("unknown coach input object"))?;
                let mut map = serializer.serialize_map(Some(fields.len()))?;
                for key in order.split_ascii_whitespace() {
                    if *order == REQUEST_2_1 && key == "verdicts" {
                        map.serialize_entry(key, &Verdicts(&fields[key], &fields["catalog"]))?;
                    } else {
                        map.serialize_entry(key, &Ordered(&fields[key]))?;
                    }
                }
                map.end()
            }
            Value::Array(values) => {
                let mut seq = serializer.serialize_seq(Some(values.len()))?;
                for value in values {
                    seq.serialize_element(&Ordered(value))?;
                }
                seq.end()
            }
            value => value.serialize(serializer),
        }
    }
}

/// A 2.1 `verdicts` array with the request's catalog: each row in `VERDICT_ROW` order (empty sides are absent), each
/// fact-key map in the row principle's catalog fact order.
struct Verdicts<'a>(&'a Value, &'a Value);

impl Serialize for Verdicts<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let rows = self
            .0
            .as_array()
            .ok_or_else(|| S::Error::custom("coach verdicts are not an array"))?;
        let mut seq = serializer.serialize_seq(Some(rows.len()))?;
        for row in rows {
            let fields = row
                .as_object()
                .filter(|f| {
                    f.keys()
                        .all(|k| VERDICT_ROW.split_ascii_whitespace().any(|o| o == k))
                        && f.contains_key("principle")
                        && f.contains_key("scope")
                })
                .ok_or_else(|| S::Error::custom("unknown coach verdicts row"))?;
            let facts: Vec<&str> = super::items(self.1)
                .iter()
                .find(|p| p["id"] == fields["principle"])
                .map(|p| {
                    super::items(&p["facts"])
                        .iter()
                        .filter_map(|f| f["key"].as_str())
                        .collect()
                })
                .unwrap_or_default();
            seq.serialize_element(&VerdictRow(fields, &facts))?;
        }
        seq.end()
    }
}

struct VerdictRow<'a>(&'a Map<String, Value>, &'a [&'a str]);

impl Serialize for VerdictRow<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for key in VERDICT_ROW.split_ascii_whitespace() {
            match (key, self.0.get(key)) {
                (_, None) => {}
                ("not_done" | "done", Some(Value::Object(rounds))) => {
                    map.serialize_entry(key, &FactMap(rounds, self.1))?
                }
                ("not_done" | "done", Some(_)) => {
                    return Err(S::Error::custom("coach verdicts side is not an object"))
                }
                (_, Some(value)) => map.serialize_entry(key, &Ordered(value))?,
            }
        }
        map.end()
    }
}

/// Fact key -> rounds, keys in catalog fact order; a key outside the principle's facts is an error.
struct FactMap<'a>(&'a Map<String, Value>, &'a [&'a str]);

impl Serialize for FactMap<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        if self.0.keys().any(|k| !self.1.contains(&k.as_str())) {
            return Err(S::Error::custom(
                "coach verdicts fact outside the principle",
            ));
        }
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        let mut seen = Vec::new();
        for key in self.1 {
            if let Some(rounds) = self.0.get(*key).filter(|_| !seen.contains(key)) {
                seen.push(*key);
                map.serialize_entry(key, &Ordered(rounds))?;
            }
        }
        map.end()
    }
}
