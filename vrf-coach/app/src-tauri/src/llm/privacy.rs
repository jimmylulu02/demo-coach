//! Strict JSON and privacy checks shared by coach requests, reports, and exports.
use super::{err, Result};
use serde::{
    de::{self, MapAccess, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use serde_json::Value;

pub const MAX_INPUT: usize = 768 * 1024;
pub const MAX_OUTPUT: usize = 128 * 1024;
struct Strict(Value);
impl<'de> Deserialize<'de> for Strict {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Strict;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("strict JSON")
            }
            fn visit_map<M: MapAccess<'de>>(
                self,
                mut m: M,
            ) -> std::result::Result<Strict, M::Error> {
                let mut out = serde_json::Map::new();
                while let Some((k, v)) = m.next_entry::<String, Strict>()? {
                    if out.insert(k, v.0).is_some() {
                        return Err(de::Error::custom("duplicate_key"));
                    }
                }
                Ok(Strict(Value::Object(out)))
            }
            fn visit_seq<S: SeqAccess<'de>>(
                self,
                mut s: S,
            ) -> std::result::Result<Strict, S::Error> {
                let mut a = vec![];
                while let Some(v) = s.next_element::<Strict>()? {
                    a.push(v.0)
                }
                Ok(Strict(a.into()))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> std::result::Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_string<E: de::Error>(self, v: String) -> std::result::Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> std::result::Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> std::result::Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> std::result::Result<Strict, E> {
                Ok(Strict(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> std::result::Result<Strict, E> {
                serde_json::Number::from_f64(v)
                    .map(|n| Strict(n.into()))
                    .ok_or_else(|| de::Error::custom("nonfinite"))
            }
            fn visit_unit<E: de::Error>(self) -> std::result::Result<Strict, E> {
                Ok(Strict(Value::Null))
            }
        }
        d.deserialize_any(V)
    }
}
pub fn parse(raw: &str) -> Result<Value> {
    serde_json::from_str::<Strict>(raw)
        .map(|v| v.0)
        .map_err(|_| err("invalid_output"))
}
pub fn privacy(raw: &str, ids: &[String], secrets: &[String]) -> Result<()> {
    let lower = raw.to_lowercase();
    if regex::Regex::new(r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        .unwrap()
        .is_match(raw)
    {
        return Err(err("privacy"));
    }
    let fragments: std::collections::HashSet<Vec<u8>> = ids
        .iter()
        .flat_map(|id| [id.to_lowercase(), id.to_lowercase().replace('-', "")])
        .flat_map(|form| {
            form.as_bytes()
                .windows(8)
                .map(|w| w.to_vec())
                .collect::<Vec<_>>()
        })
        .collect();
    if lower.as_bytes().windows(8).any(|w| fragments.contains(w)) {
        return Err(err("privacy"));
    }
    if secrets.iter().any(|s| !s.is_empty() && raw.contains(s)) {
        return Err(err("privacy"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_json_and_privacy() {
        for raw in [
            "{\"x\":1,\"x\":2}",
            "{\"x\":NaN}",
            "{\"x\":Infinity}",
            "```json\n{}\n```",
            "{} {}",
            "{\"x\":{\"a\":1,\"a\":2}}",
        ] {
            assert!(parse(raw).is_err())
        }
        let id = "01234567-89ab-cdef-0123-456789abcdef".to_string();
        for form in [id.clone(), id.replace('-', "")] {
            for w in form.as_bytes().windows(8) {
                assert!(privacy(std::str::from_utf8(w).unwrap(), &[id.clone()], &[]).is_err())
            }
        }
        assert!(privacy("canary-secret", &[], &["canary-secret".into()]).is_err());
    }
}
