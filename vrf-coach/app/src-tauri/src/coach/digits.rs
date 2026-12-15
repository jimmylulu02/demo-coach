//! Citation-specific digit allowlists (§7.8). Mask specific references before generic numbers.
use super::{facts, items, string, validate::nfkc};
use regex::{Captures, Regex};
use serde_json::Value;
use std::{collections::BTreeSet, sync::LazyLock};

static MATCH: LazyLock<Regex> =
    LazyLock::new(|| re(r"M([0-9]+)|\b[Mm]atch(?:es)?\s+([0-9]+)|第\s*([0-9]+)\s*场"));
static ROUND_ZH: LazyLock<Regex> =
    LazyLock::new(|| re(r"第\s*([0-9]+(?:\s*[、，,和与及]\s*[0-9]+)*)\s*(?:回合|局)"));
static ROUND_EN: LazyLock<Regex> = LazyLock::new(|| {
    re(r"\b(?:R|[Rr]ounds?\s+)([0-9]+(?:\s*(?:,\s*(?:and\s+)?|and\s+|&\s*)[0-9]+)*)")
});
static POST: LazyLock<Regex> = LazyLock::new(|| re(r"\+([0-9]+(?:\.[0-9]+)?)"));
static CLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"([0-9]{1,2}):([0-9]{2})"));
static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| re(r"[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?"));
static INTEGER: LazyLock<Regex> = LazyLock::new(|| re(r"[0-9]+"));
static ND: LazyLock<Regex> = LazyLock::new(|| re(r"^\p{Nd}$"));

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("coach digit pattern")
}

#[derive(Default)]
pub struct Allowed {
    nums: BTreeSet<String>,
    clocks: BTreeSet<String>,
    posts: BTreeSet<String>,
    rounds: BTreeSet<String>,
    matches: BTreeSet<String>,
}

impl Allowed {
    pub fn for_item(input: &Value, principle: &Value, item: &Value) -> Self {
        let mut out = Self::default();
        for e in items(&item["evidence"]) {
            if let Some((m, r)) = facts::match_round(input, e) {
                if let Some(label) = string(&m["match"]).strip_prefix('M') {
                    out.matches.insert(decimal(label));
                }
                if let Some(r) = r {
                    out.rounds.insert(r["r"].to_string());
                    out.collect(r);
                }
                for f in items(&m["focus"]["facts"]) {
                    out.collect(&f["n"]);
                    out.collect(&f["of_n"]);
                }
            }
        }
        for t in items(&principle["thresholds"]) {
            out.collect(&t["value"]);
        }
        for a in items(&input["aggregates"])
            .iter()
            .filter(|a| a["principle"] == principle["id"])
        {
            for field in [
                "of",
                "not_done",
                "done",
                "not_done_won",
                "done_won",
                "keys",
                "counts",
                "focus",
            ] {
                out.collect(&a[field]);
            }
        }
        out
    }

    pub fn include_score(&mut self, input: &Value) {
        for m in items(&input["matches"]) {
            if let Some(n) = string(&m["match"]).strip_prefix('M') {
                self.matches.insert(decimal(n));
            }
            self.collect(&m["score"]);
            self.collect(&m["rounds_played"]);
        }
    }

    pub fn merge(&mut self, other: &Self) {
        for (lhs, rhs) in [
            (&mut self.nums, &other.nums),
            (&mut self.clocks, &other.clocks),
            (&mut self.posts, &other.posts),
            (&mut self.rounds, &other.rounds),
            (&mut self.matches, &other.matches),
        ] {
            lhs.extend(rhs.iter().cloned());
        }
    }

    fn collect(&mut self, value: &Value) {
        match value {
            Value::Number(v) => {
                self.nums.insert(decimal(&v.to_string()));
            }
            Value::String(v) => {
                if let Some(c) = CLOCK.captures(v).filter(|c| c[0].len() == v.len()) {
                    self.clocks.insert(format!("{}:{}", decimal(&c[1]), &c[2]));
                }
                if let Some(c) = POST.captures(v).filter(|c| c[0].len() == v.len()) {
                    let v = decimal(&c[1]);
                    self.nums.insert(v.clone());
                    self.posts.insert(v);
                }
            }
            Value::Array(a) => a.iter().for_each(|v| self.collect(v)),
            Value::Object(o) => o.values().for_each(|v| self.collect(v)),
            _ => {}
        }
    }

    pub fn check(&self, text: &str) -> bool {
        let mut t = ascii_digits(&nfkc(text));
        if !mask(&mut t, &MATCH, |c, s| {
            if c.get(1).is_some()
                && s[..c.get(0).unwrap().start()]
                    .chars()
                    .next_back()
                    .is_some_and(char::is_alphanumeric)
            {
                return None;
            }
            let number = (1..=3).find_map(|i| c.get(i)).unwrap();
            Some(self.matches.contains(&decimal(number.as_str())))
        }) {
            return false;
        }
        for re in [&*ROUND_ZH, &*ROUND_EN] {
            if !mask(&mut t, re, |c, _| {
                Some(
                    INTEGER
                        .find_iter(&c[1])
                        .all(|n| self.rounds.contains(&decimal(n.as_str()))),
                )
            }) {
                return false;
            }
        }
        if !mask(&mut t, &POST, |c, _| {
            Some(self.posts.contains(&decimal(&c[1])))
        }) {
            return false;
        }
        if !mask(&mut t, &CLOCK, |c, s| {
            let token = c.get(0).unwrap();
            if s[..token.start()]
                .bytes()
                .next_back()
                .is_some_and(|b| b.is_ascii_digit() || b == b'.')
                || s.as_bytes()
                    .get(token.end())
                    .is_some_and(u8::is_ascii_digit)
            {
                return None;
            }
            Some(
                self.clocks
                    .contains(&format!("{}:{}", decimal(&c[1]), &c[2])),
            )
        }) {
            return false;
        }
        NUMBER
            .find_iter(&t)
            .all(|m| self.nums.contains(&decimal(m.as_str())))
    }
}

fn mask(
    text: &mut String,
    re: &Regex,
    check: impl Fn(&Captures<'_>, &str) -> Option<bool>,
) -> bool {
    let mut spans = Vec::new();
    for c in re.captures_iter(text) {
        match check(&c, text) {
            Some(false) => return false,
            Some(true) => spans.push(c.get(0).unwrap().range()),
            None => {}
        }
    }
    for range in spans.into_iter().rev() {
        let blanks = " ".repeat(range.len());
        text.replace_range(range, &blanks);
    }
    true
}

fn decimal(text: &str) -> String {
    let stripped = text.replace(',', "");
    let (whole, frac) = stripped.split_once('.').unwrap_or((&stripped, ""));
    let frac = frac.trim_end_matches('0');
    let negative = whole.starts_with('-');
    let whole = whole.trim_start_matches('-').trim_start_matches('0');
    let mut normal = if whole.is_empty() {
        "0".to_owned()
    } else {
        whole.to_owned()
    };
    if !frac.is_empty() {
        normal.push('.');
        normal.push_str(frac);
    }
    if negative && normal != "0" {
        normal.insert(0, '-');
    }
    normal
}

fn ascii_digits(text: &str) -> String {
    let is_digit = |c: char| ND.is_match(c.encode_utf8(&mut [0; 4]));
    text.chars()
        .map(|c| {
            if c.is_ascii() || !is_digit(c) {
                return c;
            }
            // Decimal digit sets are contiguous runs of ten, occasionally adjacent to each other.
            let mut first = c as u32;
            while char::from_u32(first - 1).is_some_and(is_digit) {
                first -= 1;
            }
            char::from(b'0' + ((c as u32 - first) % 10) as u8)
        })
        .collect()
}
