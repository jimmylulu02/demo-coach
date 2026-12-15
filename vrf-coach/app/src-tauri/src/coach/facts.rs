//! Fact resolution, catalog conditions and pooled aggregates (§7.3–7.5).
use super::{items, string};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    None,
    Context,
    NotDone,
    Done,
}

pub fn match_round<'a>(
    input: &'a Value,
    evidence: &Value,
) -> Option<(&'a Value, Option<&'a Value>)> {
    let m = items(&input["matches"])
        .iter()
        .find(|m| m["match"] == evidence["match"])?;
    let r = &evidence["round"];
    if r.is_null() {
        Some((m, None))
    } else {
        let nr = r.as_i64()?;
        items(&m["rounds"])
            .iter()
            .find(|r| r["r"] == nr)
            .map(|r| (m, Some(r)))
    }
}

pub fn match_unit(p: &Value) -> bool {
    p["min_evidence"]["unit"] == "matches"
}

fn entries<'a>(p: &'a Value, key: &'a str) -> impl Iterator<Item = &'a Value> {
    items(&p["facts"]).iter().filter(move |f| f["key"] == key)
}

pub fn has_fact(p: &Value, key: &str) -> bool {
    entries(p, key).next().is_some()
}

/// Returns (owned by us, resolved value).
fn resolve(m: &Value, round: Option<&Value>, key: &str) -> Option<(bool, Value)> {
    if let Some(team) = key
        .strip_prefix("comp.")
        .filter(|s| matches!(*s, "us" | "them"))
    {
        return round.is_none().then(|| {
            let players = items(&m["players"])
                .iter()
                .filter(|p| on_team(&p["player"], team));
            (team == "us", players.cloned().collect::<Vec<_>>().into())
        });
    }
    let r = round?;
    let attacking = r["side"] == "attack";
    let (us, value) = match key.split_once('.') {
        Some(("exec", field)) => (attacking, r["exec"][field].clone()),
        Some(("entry", field)) => (
            attacking,
            r["exec"]["entry"][if field == "first" { "who" } else { field }].clone(),
        ),
        Some(("plant", field)) => (attacking, r["plant"][field].clone()),
        Some(("def", field)) => (!attacking, r["def"][field].clone()),
        Some(("retake", field)) => (!attacking, r["retake"][field].clone()),
        _ => (
            true,
            match key {
                "entrants" => return Some((attacking, r["exec"]["entrants"].clone())),
                "buy.label" => r["buy"]["us"].clone(),
                "economy.desync" => r["desync"]["us"].clone(),
                "round.deaths_traded" if r["deaths"]["us"] != 0 => r["deaths"].clone(),
                "round.deaths_traded" => Value::Null,
                "death_context.nearest_teammate_m" => {
                    let values: Vec<_> = deaths(r)
                        .map(|k| &k["mate_m"])
                        .filter(|v| !v.is_null())
                        .cloned()
                        .collect();
                    if values.is_empty() {
                        Value::Null
                    } else {
                        values.into()
                    }
                }
                _ => return None,
            },
        ),
    };
    Some((us, value))
}

fn same(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => a == b,
        _ => a == b,
    }
}

fn contains(array: &Value, value: &Value) -> bool {
    items(array).iter().any(|v| same(v, value))
}

fn scalar_condition(op: &str) -> bool {
    matches!(op, "present" | "eq" | "in" | "lt" | "le" | "gt" | "ge")
}

fn per_element(cond: &Value) -> bool {
    for group in ["all", "any"] {
        if let Some(children) = cond[group].as_array() {
            return children.iter().all(per_element);
        }
    }
    cond.get("field").is_some() && scalar_condition(string(&cond["op"]))
}

fn evaluate(cond: &Value, value: &Value, m: &Value, round: Option<&Value>) -> bool {
    if let Some(children) = cond["all"].as_array() {
        return children.iter().all(|c| evaluate(c, value, m, round));
    }
    if let Some(children) = cond["any"].as_array() {
        return children.iter().any(|c| evaluate(c, value, m, round));
    }
    let op = string(&cond["op"]);
    let rhs = &cond["value"];
    let field = cond["field"].as_str();
    if op == "lt_field" {
        return field.zip(rhs.as_str()).is_some_and(|(a, b)| {
            value[a]
                .as_f64()
                .zip(value[b].as_f64())
                .is_some_and(|(a, b)| a < b)
        });
    }
    let projected;
    let lhs = match (field, value) {
        (Some(field), Value::Object(_)) => &value[field],
        (Some(field), Value::Array(list)) if !scalar_condition(op) => {
            projected = Value::Array(list.iter().map(|v| v[field].clone()).collect());
            &projected
        }
        (Some(_), _) => return false,
        (None, _) => value,
    };
    if lhs.is_null() {
        return false;
    }
    match op {
        "present" => !lhs.as_array().is_some_and(Vec::is_empty),
        "empty" => {
            lhs.as_array().is_some_and(Vec::is_empty)
                || lhs.as_object().is_some_and(|m| m.is_empty())
        }
        "eq" => same(lhs, rhs),
        "in" => contains(rhs, lhs),
        "contains" => lhs.is_array() && contains(lhs, rhs),
        "lacks" => lhs.is_array() && !contains(lhs, rhs),
        "contains_any" => lhs.is_array() && items(rhs).iter().any(|v| contains(lhs, v)),
        "lacks_all" => lhs.is_array() && !items(rhs).iter().any(|v| contains(lhs, v)),
        "contains_value_of" => {
            resolve(m, round, string(rhs)).is_some_and(|(_, v)| !v.is_null() && contains(lhs, &v))
        }
        _ => lhs
            .as_f64()
            .zip(rhs.as_f64())
            .is_some_and(|(a, b)| match op {
                "lt" => a < b,
                "le" => a <= b,
                "gt" => a > b,
                "ge" => a >= b,
                _ => false,
            }),
    }
}

fn gates(f: &Value, m: &Value, r: Option<&Value>) -> bool {
    items(&f["only_if"])
        .iter()
        .all(|c| resolve(m, r, string(&c["key"])).is_some_and(|(_, v)| evaluate(c, &v, m, r)))
}

pub fn verdict(p: &Value, m: &Value, r: Option<&Value>, key: &str) -> Option<Verdict> {
    if match_unit(p) != r.is_none() || !has_fact(p, key) {
        return None;
    }
    let (ours, v) = resolve(m, r, key)?;
    if v.is_null() {
        return Some(Verdict::None);
    }
    if !ours {
        return Some(Verdict::Context);
    }
    if let Some(r) = r {
        if !contains(&p["sides"], &r["side"]) {
            return Some(Verdict::None);
        }
        if r["afk"]["us"] == true {
            return Some(Verdict::Context);
        }
    }
    for (name, verdict) in [("not_done", Verdict::NotDone), ("done", Verdict::Done)] {
        for f in entries(p, key).filter(|f| f["polarity"] == name) {
            let cond = &f["when"];
            let holds = if v.is_array() && per_element(cond) {
                items(&v).iter().any(|e| evaluate(cond, e, m, r))
            } else {
                evaluate(cond, &v, m, r)
            };
            if holds && gates(f, m, r) {
                return Some(verdict);
            }
        }
    }
    if entries(p, key).any(|f| f["polarity"] == "context") {
        Some(Verdict::Context)
    } else {
        Some(Verdict::None)
    }
}

pub fn judgeable(p: &Value, m: &Value, r: Option<&Value>, key: &str) -> bool {
    let Some(f) = entries(p, key).find(|f| f["polarity"] != "context") else {
        return false;
    };
    r.is_none_or(|r| contains(&p["sides"], &r["side"]) && r["afk"]["us"] == false)
        && resolve(m, r, key).is_some_and(|(ours, value)| ours && !value.is_null())
        && gates(f, m, r)
}

fn on_team(player: &Value, team: &str) -> bool {
    string(player)
        .split_once(':')
        .is_some_and(|(s, _)| s == team)
}

fn deaths(r: &Value) -> impl Iterator<Item = &Value> {
    items(&r["kills"])
        .iter()
        .filter(|k| on_team(&k["victim"], "us"))
}

pub fn has_moment(r: &Value, key: &str) -> bool {
    let entry = &r["exec"]["entry"];
    let defense = &r["def"];
    let retake = &r["retake"];
    match key {
        "entry.died_s" | "entry.traded_3s" | "entry.traded_5s" => !entry["died_s"].is_null(),
        "entrants" => !r["exec"].is_null(),
        "def.at15" | "def.empty15" => !defense["at15"].is_null(),
        "def.on_site" | "def.util" => !defense.is_null() && !r["exec"].is_null(),
        "def.left_early" => !items(&defense["left_early"]).is_empty(),
        "retake.arrivals" | "retake.util_before" | "retake.first_alone" => {
            !items(&retake["arrivals"]).is_empty()
        }
        "retake.alive" | "retake.anchors" | "retake.defused" => !retake.is_null(),
        "round.deaths_traded" => deaths(r).any(|k| k["traded_3s"] == false),
        "death_context.nearest_teammate_m" => deaths(r).any(|k| !k["mate_m"].is_null()),
        "buy.label" | "economy.desync" => true,
        key if key.starts_with("exec.") => !r["exec"].is_null(),
        key if key.starts_with("entry.") => !entry.is_null(),
        key if key.starts_with("plant.") => !r["plant"].is_null(),
        _ => false,
    }
}

pub fn aggregates(input: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    let matches = items(&input["matches"]);
    for p in items(&input["catalog"]) {
        for m in matches {
            out.push(aggregate(p, std::slice::from_ref(m), string(&m["match"])));
        }
        if matches.len() >= 2 {
            out.push(aggregate(p, matches, "all"));
        }
    }
    out
}

#[derive(Default)]
struct Counter {
    of: usize,
    not_done: usize,
    done: usize,
    not_done_won: usize,
    done_won: usize,
}

impl Counter {
    fn add(&mut self, v: Verdict, won: bool) {
        self.of += 1;
        if v == Verdict::NotDone {
            self.not_done += 1;
            self.not_done_won += usize::from(won);
        }
        if v == Verdict::Done {
            self.done += 1;
            self.done_won += usize::from(won);
        }
    }
}

fn aggregate(p: &Value, matches: &[Value], scope: &str) -> Value {
    let mut keys = Vec::new();
    for f in items(&p["facts"])
        .iter()
        .filter(|f| f["polarity"] != "context")
    {
        let key = string(&f["key"]);
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    let mut total = Counter::default();
    let mut by_key: Vec<_> = keys.iter().map(|_| Counter::default()).collect();
    let mut rounds = Vec::new();
    let mut afk = 0;
    for m in matches {
        let board = m["score"]["us"].as_i64() > m["score"]["them"].as_i64();
        let units: Vec<_> = if match_unit(p) {
            vec![None]
        } else {
            items(&m["rounds"]).iter().map(Some).collect()
        };
        for r in units {
            let won = r.map_or(board, |r| r["won"] == true);
            let mut judgement = None;
            for (key, counter) in keys.iter().zip(&mut by_key) {
                if judgeable(p, m, r, key) {
                    let v = verdict(p, m, r, key).unwrap_or(Verdict::None);
                    counter.add(v, won);
                    judgement = Some(match (judgement, v) {
                        (Some(Verdict::NotDone), _) | (_, Verdict::NotDone) => Verdict::NotDone,
                        (Some(Verdict::Done), _) | (_, Verdict::Done) => Verdict::Done,
                        _ => Verdict::None,
                    });
                }
            }
            if let Some(v) = judgement {
                total.add(v, won);
            }
            if let Some(r) = r.filter(|r| contains(&p["sides"], &r["side"])) {
                if r["afk"]["us"] == true {
                    afk += 1;
                } else {
                    rounds.push(Sample { m, r, judgement });
                }
            }
        }
    }
    let done = |key: Option<&str>| {
        items(&p["facts"])
            .iter()
            .any(|f| f["polarity"] == "done" && key.is_none_or(|key| f["key"] == key))
    };
    let by_key: Vec<_> = keys
        .into_iter()
        .zip(by_key)
        .map(|(key, c)| {
            json!({
                "key":key,"of":c.of,"not_done":c.not_done,"done":done(Some(key)).then_some(c.done)
            })
        })
        .collect();
    let (mut counts, focus) = extra(string(&p["id"]), matches, &rounds);
    counts.push(json!({"name":"afk_excluded","value":(!match_unit(p)).then_some(afk)}));
    json!({"principle":p["id"],"scope":scope,"of":total.of,"not_done":total.not_done,
        "done":done(None).then_some(total.done),"not_done_won":total.not_done_won,
        "done_won":done(None).then_some(total.done_won),"keys":by_key,"counts":counts,"focus":focus})
}

struct Sample<'a> {
    m: &'a Value,
    r: &'a Value,
    judgement: Option<Verdict>,
}

impl Sample<'_> {
    fn entry(&self) -> &Value {
        &self.r["exec"]["entry"]
    }
    fn me(&self) -> &Value {
        &self.m["focus"]["player"]
    }
    fn first(&self) -> bool {
        !self.me().is_null() && self.entry()["who"] == *self.me()
    }
    fn support(&self) -> bool {
        contains(&self.entry()["support_by"], self.me())
    }
    fn retake(&self) -> &Value {
        &self.r["retake"]
    }
    fn arrivals(&self) -> &[Value] {
        items(&self.retake()["arrivals"])
    }
}

fn median(values: impl Iterator<Item = f64>) -> Value {
    let mut vals: Vec<_> = values.map(|v| (v * 10.0).round() as i64).collect();
    if vals.is_empty() {
        return Value::Null;
    }
    vals.sort_unstable();
    let hi = vals.len() / 2;
    let lo = (vals.len() - 1) / 2;
    let sum = vals[hi] + vals[lo];
    json!(((sum.abs() + 1) / 2 * sum.signum()) as f64 / 10.0)
}

fn named(name: &str, value: impl serde::Serialize) -> Value {
    json!({"name":name,"value":value})
}

fn extra(pid: &str, matches: &[Value], rounds: &[Sample<'_>]) -> (Vec<Value>, Option<Vec<Value>>) {
    let mut counts = Vec::new();
    let mut focus = Vec::new();
    let fields = |name, n| named(name, n);
    let judged = || rounds.iter().filter(|s| s.judgement.is_some());
    let entries = || rounds.iter().filter(|s| !s.entry().is_null());
    let retakes = || rounds.iter().filter(|s| !s.arrivals().is_empty());
    let freqs = |field| rounds.iter().filter(|s| s.r["buy"]["us"] == field).count();
    let second = || {
        named(
            "second_s_median",
            median(entries().filter_map(|s| s.entry()["second_s"].as_f64())),
        )
    };
    match pid {
        "exec_smoke_and_flash" => {
            let kind = |s: &Sample<'_>, kind: &str| contains(&s.r["exec"]["kinds"], &json!(kind));
            counts.push(fields(
                "no_smoke",
                judged().filter(|s| !kind(s, "smoke")).count(),
            ));
            counts.push(fields(
                "no_flash_or_stun",
                judged()
                    .filter(|s| !kind(s, "stun") && !kind(s, "flash"))
                    .count(),
            ));
            counts.push(named(
                "util_players_median",
                median(judged().filter_map(|s| s.r["exec"]["util_players"].as_f64())),
            ));
            focus.push(fields(
                "first_entry",
                entries().filter(|s| s.first()).count(),
            ));
            focus.push(fields(
                "in_support_by",
                entries().filter(|s| s.support()).count(),
            ));
        }
        "entry_not_dry" | "exec_chain_tight" | "entry_flash_timing" => {
            let med = |field| median(judged().filter_map(|s| s.entry()[field].as_f64()));
            match pid {
                "entry_not_dry" => {
                    counts.push(fields(
                        "self_only",
                        judged().filter(|s| s.entry()["self_only"] == true).count(),
                    ));
                    counts.push(named("support_s_median", med("support_s")));
                }
                "exec_chain_tight" => {
                    counts.push(named("support_last_s_median", med("support_last_s")));
                    counts.push(second());
                }
                _ => counts.push(fields(
                    "self_flash",
                    judged().filter(|s| s.entry()["self_flash"] == true).count(),
                )),
            }
            focus.push(fields(
                "first_entry",
                judged().filter(|s| s.first()).count(),
            ));
            focus.push(fields(
                "first_entry_not_done",
                judged()
                    .filter(|s| s.first() && s.judgement == Some(Verdict::NotDone))
                    .count(),
            ));
            if pid != "entry_flash_timing" {
                focus.push(fields(
                    "in_support_by",
                    judged().filter(|s| s.support()).count(),
                ));
            }
        }
        "entry_trade_spacing" => {
            let died = || entries().filter(|s| !s.entry()["died_s"].is_null());
            let round_sum = |key| {
                rounds
                    .iter()
                    .map(|s| s.r["deaths"][key].as_u64().unwrap_or(0))
                    .sum::<u64>()
            };
            let focus_deaths = |traded: bool| {
                rounds
                    .iter()
                    .map(|s| {
                        deaths(s.r)
                            .filter(|k| {
                                k["victim"] == *s.me() && (!traded || k["traded_3s"] == true)
                            })
                            .count()
                    })
                    .sum()
            };
            counts.push(fields("entry_died", died().count()));
            counts.push(fields(
                "entry_traded_3s",
                died().filter(|s| s.entry()["traded_3s"] == true).count(),
            ));
            counts.push(fields(
                "entry_traded_5s",
                died().filter(|s| s.entry()["traded_5s"] == true).count(),
            ));
            counts.push(named("deaths", round_sum("us")));
            counts.push(named("deaths_traded_3s", round_sum("us_traded_3s")));
            counts.push(named(
                "mate_m_median",
                median(
                    rounds
                        .iter()
                        .flat_map(|s| deaths(s.r))
                        .filter_map(|k| k["mate_m"].as_f64()),
                ),
            ));
            counts.push(second());
            focus.push(fields(
                "first_entry",
                entries().filter(|s| s.first()).count(),
            ));
            focus.push(fields(
                "first_entry_died",
                died().filter(|s| s.first()).count(),
            ));
            focus.push(fields(
                "first_entry_traded_3s",
                entries()
                    .filter(|s| s.first() && s.entry()["traded_3s"] == true)
                    .count(),
            ));
            focus.push(fields("deaths", focus_deaths(false)));
            focus.push(fields("deaths_traded_3s", focus_deaths(true)));
        }
        "def_setup_cover" => {
            counts.push(fields("def_rounds", rounds.len()));
            counts.push(fields(
                "empty15_rounds",
                rounds
                    .iter()
                    .filter(|s| !items(&s.r["def"]["empty15"]).is_empty())
                    .count(),
            ));
        }
        "def_rotate_on_signals" => {
            let departures = || {
                rounds
                    .iter()
                    .flat_map(|s| items(&s.r["def"]["left_early"]).iter().map(move |d| (s, d)))
            };
            let bad = |d: &Value| {
                d["attackers_seen"].as_u64().is_some_and(|n| n <= 1) && d["att_util_there"] == false
            };
            counts.push(fields("events", departures().count()));
            counts.push(fields(
                "events_not_done",
                departures().filter(|(_, d)| bad(d)).count(),
            ));
            focus.push(fields(
                "left_early",
                departures().filter(|(s, d)| d["who"] == *s.me()).count(),
            ));
            focus.push(fields(
                "left_early_not_done",
                departures()
                    .filter(|(s, d)| d["who"] == *s.me() && bad(d))
                    .count(),
            ));
        }
        "retake_together" => {
            counts.push(fields(
                "plants_against",
                rounds.iter().filter(|s| !s.r["plant"].is_null()).count(),
            ));
            counts.push(fields(
                "defused",
                rounds
                    .iter()
                    .filter(|s| s.retake()["defused"] == true)
                    .count(),
            ));
            counts.push(named(
                "gap_s_median",
                median(retakes().filter_map(|s| {
                    let t = |i| {
                        string(
                            &s.arrivals()
                                .get(i)
                                .map(|p: &Value| &p["t"])
                                .unwrap_or(&Value::Null),
                        )
                        .parse::<f64>()
                        .ok()
                    };
                    Some(t(1)? - t(0)?)
                })),
            ));
            focus.push(fields(
                "arrived",
                retakes()
                    .filter(|s| s.arrivals().iter().any(|a| a["who"] == *s.me()))
                    .count(),
            ));
            focus.push(fields(
                "first_arrival",
                retakes()
                    .filter(|s| s.arrivals()[0]["who"] == *s.me())
                    .count(),
            ));
            focus.push(fields(
                "first_arrival_alone",
                retakes()
                    .filter(|s| {
                        s.arrivals()[0]["who"] == *s.me() && s.retake()["first_alone"] == true
                    })
                    .count(),
            ));
            focus.push(fields(
                "anchor",
                rounds
                    .iter()
                    .filter(|s| contains(&s.retake()["anchor_players"], s.me()))
                    .count(),
            ));
        }
        "econ_buy_together" => {
            for buy in ["full", "partial", "eco", "split", "pistol", "overtime"] {
                counts.push(fields(buy, freqs(buy)));
            }
            let sum = |key| {
                matches
                    .iter()
                    .filter_map(|m| m["focus"]["economy"][key].as_u64())
                    .sum::<u64>()
            };
            focus.push(named("desync", sum("solo_buy") + sum("solo_save")));
            for key in ["solo_buy", "solo_save", "rounds"] {
                focus.push(named(key, sum(key)));
            }
        }
        "comp_has_controller" => {
            let players = || matches.iter().flat_map(|m| items(&m["players"]));
            for (team, role, name) in [
                ("us", "controller", "us_controller"),
                ("us", "initiator", "us_initiator"),
                ("us", "duelist", "us_duelist"),
                ("us", "sentinel", "us_sentinel"),
                ("them", "controller", "them_controller"),
            ] {
                counts.push(fields(
                    name,
                    players()
                        .filter(|p| on_team(&p["player"], team) && p["role"] == role)
                        .count(),
                ));
            }
        }
        _ => {}
    }
    (
        counts,
        matches
            .iter()
            .any(|m| !m["focus"].is_null())
            .then_some(focus),
    )
}
