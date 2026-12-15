//! R10: the per-field whitelist of the level facts (docs/TACTICS_LEVELS.md 6), applied when writing at import, when
//! reading back after `compact()`, and (TypeScript twin) on the client. Closed objects, typed leaves, closed enums,
//! bounded lists; coordinate alias keys and numeric arrays are rejected anywhere; then a byte scan of the serialized
//! row for the match's account markers (built in memory, never written).
use crate::{EngineError, ErrorKind, Result};
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::OnceLock;

/// The closed name lists (`vocab.json`, generated from `pipeline/ref`): agents, weapons, each map's cells and lanes.
pub const VOCAB: &str = include_str!("vocab.json");

/// Parsed `vocab.json`.
#[derive(Debug, Default)]
pub struct Vocab {
    pub agents: HashSet<String>,
    pub weapons: HashSet<String>,
    /// map codename -> (cells, lanes)
    pub maps: HashMap<String, (HashSet<String>, HashSet<String>)>,
}

/// The shared vocabulary (parsed once).
pub fn vocab() -> &'static Vocab {
    static V: OnceLock<Vocab> = OnceLock::new();
    V.get_or_init(|| {
        let v: Value = serde_json::from_str(VOCAB).expect("levels vocab.json");
        let set = |x: &Value| -> HashSet<String> {
            x.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
        };
        Vocab {
            agents: set(&v["agents"]),
            weapons: set(&v["weapons"]),
            maps: v["maps"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(k, m)| (k.clone(), (set(&m["cells"]), set(&m["lanes"]))))
                .collect(),
        }
    })
}

/// A string that could carry an account piece: a UUID or any run of 8+ hex characters (letters-only runs too, fix 2
/// B2). No closed name (vocab.json, schema enums) has such a run (tested), so this never rejects a real value.
pub fn account_like(s: &str) -> bool {
    let mut run = 0;
    for c in s.chars() {
        run = if c.is_ascii_hexdigit() { run + 1 } else { 0 };
        if run >= 8 {
            return true;
        }
    }
    false
}

/// Why a row was rejected (a JSON path and a reason; never the rejected value).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reject(pub String);

impl fmt::Display for Reject {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

pub struct Validator {
    schema: Value,
    labels: HashSet<String>,
    cells: HashSet<String>,
    lanes: HashSet<String>,
    markers: Vec<String>,
    /// The import's map codename: the response's `map` must name it (when known).
    map: Option<String>,
    form: Regex,
    lane_list: Regex,
    weapon: Regex,
}

fn reject<T>(path: &str, why: &str) -> std::result::Result<T, Reject> {
    Err(Reject(format!("{path}: {why}")))
}

fn is_number(v: &Value) -> bool {
    v.is_number()
}

impl Validator {
    pub fn new(
        schema: &str,
        labels: impl IntoIterator<Item = String>,
        cells: impl IntoIterator<Item = String>,
        lanes: impl IntoIterator<Item = String>,
        accounts: &[String],
    ) -> Result<Self> {
        let schema: Value = serde_json::from_str(schema)
            .map_err(|e| EngineError::new(ErrorKind::InvalidInput, format!("levels schema: {e}")))?;
        let mut markers = HashSet::new();
        for a in accounts.iter().filter(|a| !a.is_empty()) {
            let low = a.to_lowercase();
            for form in [low.clone(), low.replace('-', "")] {
                for w in form.as_bytes().windows(8) {
                    markers.insert(String::from_utf8_lossy(w).into_owned());
                }
                markers.insert(form);
            }
        }
        let re = |s: &str| Regex::new(s).expect("static regex");
        Ok(Self {
            schema,
            labels: labels.into_iter().collect(),
            cells: cells.into_iter().collect(),
            lanes: lanes.into_iter().collect(),
            markers: markers.into_iter().collect(),
            map: None,
            form: re(r"^[0-5](-[0-5]){1,3}$"),
            lane_list: re(r"^[A-Za-z]+(-[A-Za-z]+){1,3}$"),
            weapon: re(r"^[A-Za-z][A-Za-z ]{0,23}$"),
        })
    }

    /// The import's map (the response's `map` must equal it).
    pub fn with_map(mut self, map: Option<String>) -> Self {
        self.map = map;
        self
    }

    fn alias(&self, key: &str) -> bool {
        let strs = |k: &str| {
            self.schema[k]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
        };
        strs("alias_keys").any(|a| a == key)
            || strs("alias_prefix").any(|p| key.starts_with(p))
            || strs("alias_suffix").any(|s| key.ends_with(s))
    }

    fn precheck(&self, v: &Value, path: &str) -> std::result::Result<(), Reject> {
        match v {
            Value::Object(m) => {
                for (k, x) in m {
                    if self.alias(k) {
                        return reject(&format!("{path}.{k}"), "coordinate alias key");
                    }
                    if account_like(k) {
                        return reject(&format!("{path}.{k}"), "account-like key");
                    }
                    self.precheck(x, &format!("{path}.{k}"))?;
                }
            }
            Value::Array(a) => {
                if a.iter().any(is_number) {
                    return reject(path, "numeric array");
                }
                for (i, x) in a.iter().enumerate() {
                    self.precheck(x, &format!("{path}[{i}]"))?;
                }
            }
            Value::String(s) if account_like(s) => return reject(path, "account-like string"),
            _ => {}
        }
        Ok(())
    }

    fn leaf(&self, ty: &str, v: &Value, path: &str) -> std::result::Result<(), Reject> {
        let (ty, nullable) = if let Some(rest) = ty.strip_prefix("enum?:") {
            (format!("enum:{rest}"), true)
        } else if let Some(t) = ty.strip_suffix('?') {
            (t.to_owned(), true)
        } else {
            (ty.to_owned(), false)
        };
        if v.is_null() {
            return if nullable { Ok(()) } else { reject(path, "null") };
        }
        let s = v.as_str();
        let int = |lo: i64, hi: i64| v.as_i64().is_some_and(|n| (lo..=hi).contains(&n)) && !v.is_f64();
        let ok = if let Some(list) = ty.strip_prefix("enum:") {
            s.is_some_and(|s| list.split('|').any(|e| e == s))
        } else {
            match ty.as_str() {
                "label" => s.is_some_and(|s| self.labels.contains(s)),
                "cell" => s.is_some_and(|s| self.cells.contains(s)),
                "lane" => s.is_some_and(|s| self.lanes.contains(s)),
                "map" => s.is_some_and(|s| vocab().maps.contains_key(s) && self.map.as_deref().is_none_or(|m| m == s)),
                "site" => matches!(s, Some("A" | "B" | "C")),
                "ms" => int(0, 100_000_000),
                "n" => int(0, 9999),
                "s" | "m" => v
                    .as_f64()
                    .is_some_and(|x| (-1000.0..=1000.0).contains(&x) && ((x * 10.0).round() - x * 10.0).abs() < 1e-6),
                "bool" => v.is_boolean(),
                "form" => s.is_some_and(|s| self.form.is_match(s)),
                "lanes" => s.is_some_and(|s| self.lane_list.is_match(s) && s.split('-').all(|l| self.lanes.contains(l))),
                "weapon" => s.is_some_and(|s| self.weapon.is_match(s) && vocab().weapons.contains(s)),
                _ => return reject(path, "unknown schema type"),
            }
        };
        if ok {
            Ok(())
        } else {
            reject(path, &format!("not a {ty}"))
        }
    }

    fn node(&self, n: &Value, v: &Value, path: &str) -> std::result::Result<(), Reject> {
        if let Some(t) = n.as_str() {
            return self.leaf(t, v, path);
        }
        // a reference first: its definition says whether null is allowed (`first` is null in a round with no kill)
        if let Some(r) = n["ref"].as_str() {
            if v.is_null() && n["null"] == true {
                return Ok(());
            }
            return self.node(&self.schema["defs"][r], v, path);
        }
        if v.is_null() {
            return if n["null"] == true {
                Ok(())
            } else {
                reject(path, "null")
            };
        }
        if let Some(fields) = n["obj"].as_object() {
            let Some(m) = v.as_object() else {
                return reject(path, "not an object");
            };
            if m.len() != fields.len() || m.keys().any(|k| !fields.contains_key(k)) {
                return reject(path, "keys");
            }
            for (k, sub) in fields {
                self.node(sub, &m[k], &format!("{path}.{k}"))?;
            }
            return Ok(());
        }
        if n.get("list").is_some() {
            let Some(a) = v.as_array() else {
                return reject(path, "not a list");
            };
            if a.len() as u64 > n["max"].as_u64().unwrap_or(0) {
                return reject(path, "list too long");
            }
            for (i, x) in a.iter().enumerate() {
                self.node(&n["list"], x, &format!("{path}[{i}]"))?;
            }
            return Ok(());
        }
        if let Some(key_ty) = n["map"].as_str() {
            let Some(m) = v.as_object() else {
                return reject(path, "not a map");
            };
            for (k, x) in m {
                self.leaf(key_ty, &Value::String(k.clone()), &format!("{path}<key>"))?;
                self.node(&n["of"], x, &format!("{path}.{k}"))?;
            }
            return Ok(());
        }
        if let Some(tag) = n["tag"].as_str() {
            let variant = v.get(tag).and_then(Value::as_str).and_then(|t| n["variants"].get(t));
            let Some(variant) = variant else {
                return reject(path, "tag");
            };
            return self.node(variant, v, path);
        }
        reject(path, "bad schema node")
    }

    /// The account byte scan of a serialized row (also JSON `\uXXXX` escapes).
    pub fn scan(&self, raw: &str) -> std::result::Result<(), Reject> {
        let low = raw.to_lowercase();
        let decoded = unescape(&low).to_lowercase();
        for text in [&low, &decoded] {
            if self.markers.iter().any(|m| text.contains(m.as_str())) {
                return reject("$", "account marker");
            }
        }
        Ok(())
    }

    /// Check one row (stored row, match row or a row of the reader response) and its serialized form.
    pub fn row(&self, v: &Value, raw: &str) -> std::result::Result<(), Reject> {
        self.precheck(v, "$")?;
        let def = match v.get("side").and_then(Value::as_str) {
            Some("attack") => "attack_row",
            Some("defense") => "defense_row",
            Some("match") => "match_row",
            _ => return reject("$.side", "unknown side"),
        };
        self.node(&self.schema["defs"][def], v, "$")?;
        self.scan(raw)
    }

    /// Check the reader's whole response (`tactics_levels`, R10b) and its serialized form.
    pub fn response(&self, v: &Value, raw: &str) -> std::result::Result<(), Reject> {
        self.precheck(v, "$")?;
        self.node(&self.schema["defs"]["response"], v, "$")?;
        self.scan(raw)
    }
}

/// Decode `\uXXXX` escapes (the scan must see an account piece however it was encoded).
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 6 <= b.len() && b[i + 1] == b'u' {
            if let Some(c) = std::str::from_utf8(&b[i + 2..i + 6])
                .ok()
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .and_then(char::from_u32)
            {
                out.push(c);
                i += 6;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap_or('\0');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }
    out
}
