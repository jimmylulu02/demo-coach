//! Contract 2.1 digit rule (LLM_DESIGN 7.8 with "2.1 paired references"; TEAM_ASSESSMENT 5.4 step 9 base, 5.5).
//!
//! A port of `llm/coach/reference.py` `digit_violations`, `paired_references`, `pair_violations`, `collect`,
//! `allowed_for_item`, `tuple_allowed`, `evidence_allowed` and `violations_21`, kept apart from the frozen 2.0 module
//! (`digits.rs`) so that 2.0 reports keep exactly the rule they were validated under. The patterns are the Python ones;
//! the `regex` crate has no look-around, so each look-around is checked on the candidate and a rejected candidate
//! restarts the search one character later, which is what Python's `finditer` does. `parity_with_python` in
//! `tests21.rs` runs both implementations on every vector and diffs the results.
use super::{facts, items, string, validate::nfkc};
use regex::{Captures, Regex};
use serde_json::Value;
use std::{collections::BTreeSet, ops::Range, sync::LazyLock};

/// Python's `\s` (str patterns) also matches the information separators U+001C..U+001F.
macro_rules! ws {
    () => {
        r"[\s\x1c-\x1f]"
    };
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("coach 2.1 digit pattern")
}

// Look-arounds of the Python patterns are checked in code: MATCH_REF / MATCH_TOKEN alternative 1 has
// (?<![A-Za-z0-9]) before M; CLOCK has (?<![\d.]) before and (?!\d) after.
static MATCH_REF: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        r"M(\d+)|\b[Mm]atch(?:es)?",
        ws!(),
        r"+(\d+)|第",
        ws!(),
        r"*(\d+)",
        ws!(),
        r"*场"
    ))
});
static MATCH_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        r"M(\d+)|\b[Mm]atch(?:es)?",
        ws!(),
        r"+(\d+)|第",
        ws!(),
        r"*(\d+)",
        ws!(),
        r"*场(?:比赛)?"
    ))
});
static ROUND_ZH: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        r"第",
        ws!(),
        r"*((?:\d+",
        ws!(),
        r"*(?:[、，,和与及]",
        ws!(),
        r"*)?)+?)",
        ws!(),
        r"*(?:回合|局)"
    ))
});
static ROUND_EN: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        r"\b(?:R|[Rr]ounds?",
        ws!(),
        r"+)((?:\d+(?:",
        ws!(),
        r"*(?:,|and|&)",
        ws!(),
        r"*)?)+)"
    ))
});
static PAIR_JOIN: LazyLock<Regex> = LazyLock::new(|| {
    re(concat!(
        ws!(),
        r"*(?:的|比赛的|'s|\x{2019}s|,|，|:|：)?",
        ws!(),
        r"*"
    ))
});
static PAIR_REVERSE_JOIN: LazyLock<Regex> =
    LazyLock::new(|| re(concat!(ws!(), r"+(?:of|in)", ws!(), r"+")));
static POST: LazyLock<Regex> = LazyLock::new(|| re(r"\+(\d+(?:\.\d+)?)"));
static CLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"(\d{1,2}):(\d{2})"));
static NUMBER: LazyLock<Regex> =
    LazyLock::new(|| re(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?"));
static DIGITS: LazyLock<Regex> = LazyLock::new(|| re(r"\d+"));
static CLOCK_STR: LazyLock<Regex> = LazyLock::new(|| re(r"^\d{1,2}:\d{2}$"));
static POST_STR: LazyLock<Regex> = LazyLock::new(|| re(r"^\+\d+\.\d$"));
static LITERAL_MATCH: LazyLock<Regex> = LazyLock::new(|| re(r"^M(\d+)$"));
static ND: LazyLock<Regex> = LazyLock::new(|| re(r"^\p{Nd}$"));

/// Python's `Decimal(str).normalize()` as a comparable string: Unicode digits as ASCII, no grouping commas, no leading
/// zeros, no trailing fractional zeros.
pub(super) fn dec(text: &str) -> String {
    let ascii = ascii_digits(&text.replace(',', ""));
    let (whole, frac) = ascii.split_once('.').unwrap_or((&ascii, ""));
    let negative = whole.starts_with('-');
    let whole = whole.trim_start_matches('-').trim_start_matches('0');
    let frac = frac.trim_end_matches('0');
    let mut out = if whole.is_empty() {
        "0".to_owned()
    } else {
        whole.to_owned()
    };
    if !frac.is_empty() {
        out.push('.');
        out.push_str(frac);
    }
    if negative && out != "0" {
        out.insert(0, '-');
    }
    out
}

fn ascii_digits(text: &str) -> String {
    let is_digit = |c: char| ND.is_match(c.encode_utf8(&mut [0; 4]));
    text.chars()
        .map(|c| {
            if c.is_ascii() || !is_digit(c) {
                return c;
            }
            // Decimal digit sets are contiguous runs of ten.
            let mut first = c as u32;
            while char::from_u32(first - 1).is_some_and(is_digit) {
                first -= 1;
            }
            char::from(b'0' + ((c as u32 - first) % 10) as u8)
        })
        .collect()
}

/// `norm_clock`: the minutes as an integer, the seconds as written.
fn norm_clock(text: &str) -> String {
    let (m, s) = text.split_once(':').unwrap_or((text, ""));
    format!("{}:{s}", dec(m))
}

fn first_group<'h>(c: &Captures<'h>) -> &'h str {
    (1..c.len())
        .find_map(|i| c.get(i))
        .map_or("", |m| m.as_str())
}

/// `(?<![A-Za-z0-9])` in front of alternative 1 (`M\d+`) of MATCH_REF / MATCH_TOKEN.
fn match_lookbehind(text: &str, c: &Captures<'_>) -> bool {
    c.get(1).is_none()
        || !text[..c.get(0).unwrap().start()]
            .chars()
            .next_back()
            .is_some_and(|ch| ch.is_ascii_alphanumeric())
}

/// `finditer` with a look-around check: a rejected candidate restarts the search one character after its start.
fn find_all<'h>(
    rx: &Regex,
    text: &'h str,
    accept: impl Fn(&str, &Captures<'h>) -> bool,
) -> Vec<Captures<'h>> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos <= text.len() {
        let Some(c) = rx.captures_at(text, pos) else {
            break;
        };
        let whole = c.get(0).unwrap();
        if accept(text, &c) {
            pos = if whole.end() > whole.start() {
                whole.end()
            } else {
                next_char(text, whole.end())
            };
            out.push(c);
        } else {
            pos = next_char(text, whole.start());
        }
    }
    out
}

fn next_char(text: &str, at: usize) -> usize {
    at + text[at..].chars().next().map_or(1, char::len_utf8)
}

/// `rx.match(text, pos)`: a match that starts exactly at `pos`.
fn match_at<'h>(rx: &Regex, text: &'h str, pos: usize) -> Option<Captures<'h>> {
    rx.captures_at(text, pos)
        .filter(|c| c.get(0).unwrap().start() == pos)
}

/// Masks byte ranges with as many spaces (offsets stay valid; the later passes never look at whitespace width).
fn masked(text: &str, spans: &[Range<usize>]) -> String {
    let mut bytes = text.as_bytes().to_vec();
    for span in spans {
        bytes[span.clone()].fill(b' ');
    }
    String::from_utf8(bytes).expect("masked spans lie on character boundaries")
}

#[derive(Default, Clone)]
pub(super) struct Allowed {
    nums: BTreeSet<String>,
    clocks: BTreeSet<String>,
    posts: BTreeSet<String>,
    rounds: BTreeSet<String>,
    matches: BTreeSet<String>,
}

/// (match alias as written in the tuple, round number) of the tuples an item may pair-cite.
pub(super) type Pairs = BTreeSet<(String, String)>;

impl Allowed {
    pub(super) fn merge(&mut self, other: &Self) {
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

    pub(super) fn add_match(&mut self, alias: &str) {
        if let Some(n) = alias.strip_prefix('M') {
            self.matches.insert(dec(n));
        }
    }

    /// `collect`: numbers, and strings shaped like a clock (`m:ss`) or a post-plant time (`+N.N`).
    pub(super) fn collect(&mut self, value: &Value) {
        match value {
            Value::Number(n) => {
                self.nums.insert(dec(&n.to_string()));
            }
            Value::String(s) => {
                if CLOCK_STR.is_match(s) {
                    self.clocks.insert(norm_clock(s));
                } else if POST_STR.is_match(s) {
                    let v = dec(&s[1..]);
                    self.posts.insert(v.clone());
                    self.nums.insert(v);
                }
            }
            Value::Array(a) => a.iter().for_each(|v| self.collect(v)),
            Value::Object(o) => o.values().for_each(|v| self.collect(v)),
            _ => {}
        }
    }

    fn focus(&mut self, m: &Value) {
        for f in items(&m["focus"]["facts"]) {
            self.collect(&f["n"]);
            self.collect(&f["of_n"]);
        }
    }

    /// `allowed_for_item(req, principle_id, [])`: the principle's aggregate rows and its catalog thresholds.
    pub(super) fn principle(input: &Value, pid: &str) -> Self {
        let mut a = Self::default();
        for row in items(&input["aggregates"])
            .iter()
            .filter(|row| row["principle"] == pid)
        {
            for k in ["of", "not_done", "done", "not_done_won", "done_won", "keys"] {
                a.collect(&row[k]);
            }
            for c in items(&row["counts"]) {
                a.collect(&c["value"]);
            }
            for c in items(&row["focus"]) {
                a.collect(&c["value"]);
            }
        }
        for p in items(&input["catalog"]).iter().filter(|p| p["id"] == pid) {
            for t in items(&p["thresholds"]) {
                a.collect(&t["value"]);
            }
        }
        a
    }

    /// The 7.8 violation tokens of one text (`digit_violations`), in Python's token spelling.
    pub(super) fn violations(&self, text: &str) -> Vec<String> {
        let t = nfkc(text).into_owned();
        let mut bad = Vec::new();
        let mut spans = Vec::new();
        for c in find_all(&MATCH_REF, &t, match_lookbehind) {
            let n = first_group(&c);
            if !self.matches.contains(&dec(n)) {
                bad.push(format!("match {n}"));
            }
            spans.push(c.get(0).unwrap().range());
        }
        for rx in [&*ROUND_ZH, &*ROUND_EN] {
            for c in find_all(rx, &t, |_, _| true) {
                let group = c.get(1).unwrap();
                for n in DIGITS.find_iter(group.as_str()) {
                    if !self.rounds.contains(&dec(n.as_str())) {
                        bad.push(format!("round {}", n.as_str()));
                    }
                }
                spans.push(group.range());
            }
        }
        let t = masked(&t, &spans);
        for c in find_all(&POST, &t, |_, _| true) {
            if !self.posts.contains(&dec(&c[1])) {
                bad.push(format!("+{}", &c[1]));
            }
            spans.push(c.get(0).unwrap().range());
        }
        let t = masked(&t, &spans);
        let clock_ok = |s: &str, c: &Captures<'_>| {
            let whole = c.get(0).unwrap();
            !s[..whole.start()]
                .chars()
                .next_back()
                .is_some_and(|ch| ch == '.' || ND.is_match(ch.encode_utf8(&mut [0; 4])))
                && !s[whole.end()..]
                    .chars()
                    .next()
                    .is_some_and(|ch| ND.is_match(ch.encode_utf8(&mut [0; 4])))
        };
        for c in find_all(&CLOCK, &t, clock_ok) {
            if !self.clocks.contains(&norm_clock(&c[0])) {
                bad.push(c[0].to_owned());
            }
            spans.push(c.get(0).unwrap().range());
        }
        let t = masked(&t, &spans);
        for m in NUMBER.find_iter(&t) {
            if !self.nums.contains(&dec(m.as_str())) {
                bad.push(m.as_str().to_owned());
            }
        }
        bad
    }
}

fn round_token_at(t: &str, pos: usize) -> Option<Vec<String>> {
    [&*ROUND_ZH, &*ROUND_EN].into_iter().find_map(|rx| {
        match_at(rx, t, pos).map(|c| {
            DIGITS
                .find_iter(c.get(1).unwrap().as_str())
                .map(|n| dec(n.as_str()))
                .collect()
        })
    })
}

/// Pass 0 (`paired_references`): every (match number, round number) the text pairs, in text order.
pub(super) fn paired_references(text: &str) -> Vec<(String, String)> {
    let t = nfkc(text).into_owned();
    let mut out = Vec::new();
    for c in find_all(&MATCH_TOKEN, &t, match_lookbehind) {
        let m = dec(first_group(&c));
        let join =
            match_at(&PAIR_JOIN, &t, c.get(0).unwrap().end()).expect("the joiner can be empty");
        for r in round_token_at(&t, join.get(0).unwrap().end()).unwrap_or_default() {
            out.push((m.clone(), r));
        }
    }
    for rx in [&*ROUND_ZH, &*ROUND_EN] {
        for rt in find_all(rx, &t, |_, _| true) {
            let Some(join) = match_at(&PAIR_REVERSE_JOIN, &t, rt.get(0).unwrap().end()) else {
                continue;
            };
            let Some(mt) = match_at(&MATCH_TOKEN, &t, join.get(0).unwrap().end())
                .filter(|mt| match_lookbehind(&t, mt))
            else {
                continue;
            };
            let m = dec(first_group(&mt));
            for n in DIGITS.find_iter(rt.get(1).unwrap().as_str()) {
                out.push((m.clone(), dec(n.as_str())));
            }
        }
    }
    out
}

/// `pair_violations`: `pair M<m> R<r>` for each pair that is not one retained tuple's (match, round).
pub(super) fn pair_violations(text: &str, pairs: &Pairs) -> Vec<String> {
    paired_references(text)
        .into_iter()
        .filter(|(m, r)| !pairs.contains(&(format!("M{m}"), r.clone())))
        .map(|(m, r)| format!("pair M{m} R{r}"))
        .collect()
}

/// How far an unknown tuple resolves (TEAM_ASSESSMENT 5.4 table); None for a known tuple.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Unknown {
    Match,
    Shape,
    Round,
    Fact,
}

pub(super) fn find_match<'a>(input: &'a Value, alias: &Value) -> Option<&'a Value> {
    items(&input["matches"])
        .iter()
        .find(|m| m["match"] == *alias)
}

/// `find_round`: an integer round number of that match (Python rejects anything but an int).
pub(super) fn find_round<'a>(m: &'a Value, number: &Value) -> Option<&'a Value> {
    let n = number
        .as_i64()
        .filter(|_| number.is_i64() || number.is_u64())?;
    items(&m["rounds"]).iter().find(|r| r["r"] == n)
}

pub(super) fn unknown_subtype(input: &Value, p: &Value, ev: &Value) -> Option<Unknown> {
    let Some(m) = find_match(input, &ev["match"]) else {
        return Some(Unknown::Match);
    };
    if facts::match_unit(p) != ev["round"].is_null() {
        return Some(Unknown::Shape);
    }
    let r = if ev["round"].is_null() {
        None
    } else {
        match find_round(m, &ev["round"]) {
            Some(r) => Some(r),
            None => return Some(Unknown::Round),
        }
    };
    if facts::verdict(p, m, r, string(&ev["fact"])).is_none() {
        return Some(Unknown::Fact);
    }
    None
}

/// `tuple_allowed`: what one tuple lets a retained sentence cite, as far as it resolves in the request.
fn tuple_allowed(input: &Value, p: &Value, ev: &Value, a: &mut Allowed, pairs: &mut Pairs) {
    let sub = unknown_subtype(input, p, ev);
    if let Some(c) = LITERAL_MATCH.captures(string(&ev["match"])) {
        a.matches.insert(dec(&c[1]));
    }
    let m = if sub == Some(Unknown::Match) {
        None
    } else {
        find_match(input, &ev["match"])
    };
    if let Some(m) = m {
        a.focus(m);
    }
    let round = &ev["round"];
    if !(round.is_i64() || round.is_u64()) {
        return;
    }
    let number = dec(&round.to_string());
    a.rounds.insert(number.clone());
    a.nums.insert(number.clone());
    if sub != Some(Unknown::Shape) {
        pairs.insert((string(&ev["match"]).to_owned(), number));
    }
    if matches!(sub, None | Some(Unknown::Shape) | Some(Unknown::Fact)) {
        if let Some(r) = m.and_then(|m| find_round(m, round)) {
            a.collect(r);
        }
    }
}

/// `evidence_allowed`: the principle's own part plus every tuple's.
pub(super) fn evidence_allowed(input: &Value, p: &Value, evidence: &[Value]) -> (Allowed, Pairs) {
    let mut a = Allowed::principle(input, string(&p["id"]));
    let mut pairs = Pairs::new();
    for ev in evidence {
        tuple_allowed(input, p, ev, &mut a, &mut pairs);
    }
    (a, pairs)
}

/// (field name, occurrence of that name, token).
pub(super) type Violations = BTreeSet<(String, usize, String)>;

/// `violations_21`: every (field occurrence, token) failing the 7.8 digit rule or pass 0.
pub(super) fn violations(
    fields: &[(&'static str, String)],
    a: &Allowed,
    pairs: &Pairs,
) -> Violations {
    let mut out = Violations::new();
    let mut seen = std::collections::BTreeMap::<&str, usize>::new();
    for (name, text) in fields {
        let occurrence = seen.entry(name).or_default();
        for token in a
            .violations(text)
            .into_iter()
            .chain(pair_violations(text, pairs))
        {
            out.insert(((*name).to_owned(), *occurrence, token));
        }
        *occurrence += 1;
    }
    out
}

pub(super) fn item_violations(
    input: &Value,
    p: &Value,
    fields: &[(&'static str, String)],
    evidence: &[Value],
) -> Violations {
    let (a, pairs) = evidence_allowed(input, p, evidence);
    violations(fields, &a, &pairs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(text: &str) -> Vec<(i64, i64)> {
        paired_references(text)
            .into_iter()
            .map(|(m, r)| (m.parse().unwrap(), r.parse().unwrap()))
            .collect()
    }

    /// The same table as tests/test_coach_contract21.py `test_paired_references_grammar`.
    #[test]
    fn paired_references_grammar() {
        let cases: &[(&str, &[(i64, i64)])] = &[
            ("M1 第 13 回合", &[(1, 13)]),
            ("M1第13回合", &[(1, 13)]),
            ("M1 的第 13 回合", &[(1, 13)]),
            ("第 1 场第 13 回合", &[(1, 13)]),
            ("第 1 场比赛的第 13 回合", &[(1, 13)]),
            ("M1：第 13 回合", &[(1, 13)]),
            ("M1 第 13、14 回合", &[(1, 13), (1, 14)]),
            ("M2 R13", &[(2, 13)]),
            ("Match 2 round 13", &[(2, 13)]),
            ("Match 2, round 13", &[(2, 13)]),
            ("round 13 of Match 2", &[(2, 13)]),
            ("R13 in M2", &[(2, 13)]),
            ("Match 2's round 13", &[(2, 13)]),
            ("Match 2 rounds 13 and 14", &[(2, 13), (2, 14)]),
            ("Ｍ２ Ｒ１３", &[(2, 13)]),
            ("Match 3\u{2019}s round 13", &[(3, 13)]),
            ("M1\u{2019}s 第 13 回合", &[(1, 13)]),
            ("第 13 回合", &[]),
            ("R13", &[]),
            ("M2", &[]),
            ("M2 then R13", &[]),
            ("M2 和第 13 回合", &[]),
            ("R13 and R14 of Match 2", &[(2, 14)]),
            ("AM2 R13", &[]),
        ];
        for (text, want) in cases {
            assert_eq!(pairs(text), *want, "{text}");
        }
    }

    #[test]
    fn digit_tokens_follow_the_python_spelling() {
        let mut a = Allowed::default();
        a.collect(&serde_json::json!({"r": 3, "t": "+2.5", "c": "1:05", "x": 1.50}));
        a.add_match("M1");
        a.rounds.insert("3".into());
        assert!(a
            .violations("M1 第 3 回合 +2.5 1:05 用了 1.5 秒")
            .is_empty());
        assert_eq!(
            a.violations("M2 第 4 回合 +2.6 1:06 7 秒 12:345"),
            ["match 2", "round 4", "+2.6", "1:06", "7", "12", "345"]
        );
        // (?<![A-Za-z0-9]) keeps "AM2" from being a match token; a Han character in front does not.
        assert_eq!(a.violations("AM2"), ["2"]);
        assert_eq!(a.violations("在M2"), ["match 2"]);
    }
}
