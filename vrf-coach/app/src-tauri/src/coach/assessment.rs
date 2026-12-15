//! Deterministic local team assessment. All cut-offs come from the shared rules.
use super::{dto::InputError, facts, items, string};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{cmp::Ordering, collections::BTreeMap, sync::LazyLock};

type Ratio = [i64; 2];
type Unit = (String, Option<i64>);

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../../llm/team_assessment.json"))
        .expect("embedded team assessment rules")
});

#[derive(Deserialize)]
struct Rules {
    version: String,
    min_of: i64,
    tier_a_excess: i64,
    universal_bad_rate: Ratio,
    card_cap: usize,
    fill_bad: usize,
    fill_good: usize,
    list_visible: usize,
    next_groups: NextGroups,
    labels: Labels,
    principles: BTreeMap<String, Rule>,
}

#[derive(Deserialize)]
struct NextGroups {
    groups: Vec<Vec<String>>,
    placement_order: Vec<Place>,
}

#[derive(Deserialize)]
struct Labels {
    bad_opportunities: String,
    good_opportunities: String,
    trade_collapse: String,
    cards_full: String,
    thin: String,
    na: String,
}

#[derive(Deserialize)]
struct Rule {
    unit: UnitKind,
    bad: Threshold,
    good: Option<Threshold>,
    placement: Place,
    collapse: Option<Collapse>,
    reference: Option<Reference>,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum UnitKind {
    Rounds,
    CollapseRounds,
    Matches,
}

#[derive(Deserialize)]
struct Threshold {
    min_n: i64,
    rate: Option<Ratio>,
}

#[derive(Deserialize)]
struct Collapse {
    min_deaths: i64,
    max_traded_3s: i64,
}

#[derive(Deserialize)]
struct Reference {
    bad: Option<Ratio>,
    good: Option<Ratio>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Place {
    Card,
    List,
    ListHidden,
    Trend,
}

impl Place {
    fn for_eligibility(self) -> Self {
        match self {
            Self::ListHidden => Self::List,
            place => place,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Verdict {
    Bad,
    Good,
    None,
    Thin,
    Na,
}

#[derive(Clone, Copy, Debug, PartialOrd, Ord, PartialEq, Eq, Serialize)]
enum Tier {
    A,
    B,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SchematicMode {
    #[default]
    Unavailable,
    Actual,
    Timing,
    Position,
}

/// (principle, match alias, round) -> the mode of its drawn schematic. Both entry points, this and
/// llm/coach/assessment.py, take it from the drawn rows of `team_schematics` (`scenes::modes`). Empty modes mean the
/// interim rule: the lead round is the earliest candidate.
pub type SchematicModes = BTreeMap<(String, String, i64), SchematicMode>;

/// The version of the rules this build was compiled with.
pub fn rules_version() -> &'static str {
    &RULES.version
}

/// The 7.5 not_done rounds of one principle in one match, ascending.
pub fn not_done_rounds(principle: &Value, m: &Value) -> Vec<i64> {
    let mut rounds: Vec<_> = items(&m["rounds"]).iter().map(Some).collect();
    rounds.sort_by_key(|round| round.and_then(|r| r["r"].as_i64()));
    let (_, units) = evidence_units(principle, m, &rounds);
    units.bad.into_iter().flatten().collect()
}

/// The rounds with a 7.5 unit of one round-unit principle in one match (some judged key is judgeable), ascending.
pub fn judged_rounds(principle: &Value, m: &Value) -> Vec<i64> {
    let mut rounds: Vec<_> = items(&m["rounds"]).iter().map(Some).collect();
    rounds.sort_by_key(|round| round.and_then(|r| r["r"].as_i64()));
    let (_, units) = evidence_units(principle, m, &rounds);
    units.judged.into_iter().flatten().collect()
}

#[derive(Debug, Serialize)]
pub struct Assessment {
    scope: String,
    rules_version: &'static str,
    issues: Vec<(String, Tier, Place)>,
    strengths: Vec<(String, Tier, Place)>,
    thin: Vec<String>,
    na: Vec<String>,
    items: Vec<Item>,
    verdicts: Vec<Evidence>,
}

#[derive(Debug, Serialize)]
struct Item {
    principle: String,
    of: i64,
    k: i64,
    n: i64,
    bad_units: Vec<Unit>,
    good_units: Vec<Unit>,
    untraded_entry: Vec<Unit>,
    detail: BTreeMap<&'static str, i64>,
    verdict: Verdict,
    tier: Option<Tier>,
    excess: Option<Ratio>,
    reference: Option<Ratio>,
    expected: Option<i64>,
    place: Option<Place>,
    label_key: Option<&'static str>,
    label_prefix_key: Option<&'static str>,
    lead_round: Option<Unit>,
    cited_rounds: Vec<Unit>,
    next: Option<String>,
}

struct WorkingItem {
    item: Item,
    rule: &'static Rule,
    universal: bool,
}

#[derive(Debug, Serialize)]
struct Evidence {
    principle: String,
    scope: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    not_done: BTreeMap<String, Vec<Option<i64>>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    done: BTreeMap<String, Vec<Option<i64>>>,
}

pub fn entry_after_plant(entry_ms: Option<i64>, plant_ms: Option<i64>) -> bool {
    entry_ms
        .zip(plant_ms)
        .is_some_and(|(entry, plant)| entry > plant)
}

fn ratio_cmp(a: Ratio, b: Ratio) -> Ordering {
    (i128::from(a[0]) * i128::from(b[1])).cmp(&(i128::from(b[0]) * i128::from(a[1])))
}

fn reduce([n, d]: Ratio) -> Ratio {
    let (mut a, mut b) = (n.abs(), d);
    while b != 0 {
        (a, b) = (b, a % b);
    }
    [n / a, d / a]
}

impl Threshold {
    fn holds(&self, n: i64, of: i64, k: i64) -> bool {
        match self.rate {
            None => n >= self.min_n * k,
            Some(rate) => n >= self.min_n && ratio_cmp([n, of], rate) != Ordering::Less,
        }
    }
}

/// The units of one match: every judged one (7.5 `of`), and of those the not_done and the done ones.
#[derive(Default)]
struct Units {
    judged: Vec<Option<i64>>,
    bad: Vec<Option<i64>>,
    good: Vec<Option<i64>>,
}

fn evidence_units(principle: &Value, m: &Value, rounds: &[Option<&Value>]) -> (Evidence, Units) {
    let mut keys = Vec::new();
    for fact in items(&principle["facts"]) {
        let key = string(&fact["key"]);
        if fact["polarity"] != "context" && !keys.contains(&key) {
            keys.push(key);
        }
    }
    let mut evidence = Evidence {
        principle: string(&principle["id"]).to_owned(),
        scope: string(&m["match"]).to_owned(),
        not_done: BTreeMap::new(),
        done: BTreeMap::new(),
    };
    let mut units = Units::default();
    for &round in rounds {
        let r = round.and_then(|r| r["r"].as_i64());
        if keys
            .iter()
            .any(|key| facts::judgeable(principle, m, round, key))
        {
            units.judged.push(r);
        }
        let votes: Vec<_> = keys
            .iter()
            .filter_map(|&key| {
                let vote = facts::verdict(principle, m, round, key)?;
                matches!(vote, facts::Verdict::NotDone | facts::Verdict::Done)
                    .then_some((key, vote))
            })
            .collect();
        // 7.5 combines votes per round. A done tuple in a mixed round is
        // still a 7.4 done vote, but cannot be cited as a strength.
        if votes
            .iter()
            .any(|(_, vote)| *vote == facts::Verdict::NotDone)
        {
            units.bad.push(r);
            for (key, vote) in votes {
                if vote == facts::Verdict::NotDone {
                    evidence.not_done.entry(key.to_owned()).or_default().push(r);
                }
            }
        } else if !votes.is_empty() {
            units.good.push(r);
            for (key, _) in votes {
                evidence.done.entry(key.to_owned()).or_default().push(r);
            }
        }
    }
    (evidence, units)
}

impl WorkingItem {
    fn new(pid: &str, rule: &'static Rule) -> Self {
        Self {
            rule,
            universal: rule
                .reference
                .as_ref()
                .and_then(|r| r.bad)
                .is_some_and(|rate| ratio_cmp(rate, RULES.universal_bad_rate) != Ordering::Less),
            item: Item {
                principle: pid.to_owned(),
                of: 0,
                k: 0,
                n: 0,
                bad_units: Vec::new(),
                good_units: Vec::new(),
                untraded_entry: Vec::new(),
                detail: BTreeMap::new(),
                verdict: Verdict::None,
                tier: None,
                excess: None,
                reference: None,
                expected: None,
                place: None,
                label_key: None,
                label_prefix_key: None,
                lead_round: None,
                cited_rounds: Vec::new(),
                next: None,
            },
        }
    }

    fn measure(&mut self, p: &Value, m: &Value, agg: &Value) -> Result<Evidence, InputError> {
        let mut rounds: Vec<_> = if self.rule.unit == UnitKind::Matches {
            vec![None]
        } else {
            items(&m["rounds"]).iter().map(Some).collect()
        };
        rounds.sort_by_key(|round| round.and_then(|r| r["r"].as_i64()));
        let (evidence, Units { judged, bad, good }) = evidence_units(p, m, &rounds);
        let of = agg["of"].as_i64().ok_or(InputError::Data)?;
        if of != judged.len() as i64
            || agg["not_done"].as_i64() != Some(bad.len() as i64)
            || agg["done"].as_i64().unwrap_or_default() != good.len() as i64
        {
            return Err(InputError::Data);
        }
        let item = &mut self.item;
        let alias = &evidence.scope;
        item.of += of;
        item.k += i64::from(of > 0);
        if self.rule.unit == UnitKind::Matches {
            *item.detail.entry("matches_lacking").or_default() += bad.len() as i64;
            *item.detail.entry("matches").or_default() += of;
        } else {
            *item.detail.entry("not_done_75").or_default() += bad.len() as i64;
            *item.detail.entry("done_75").or_default() += good.len() as i64;
        }
        if let Some(collapse) = &self.rule.collapse {
            let mut collapsed = 0;
            for round in rounds.into_iter().flatten() {
                let nr = round["r"].as_i64().ok_or(InputError::Data)?;
                if !judged.contains(&Some(nr)) {
                    continue;
                }
                let deaths = &round["deaths"];
                let collapse = deaths["us"]
                    .as_i64()
                    .is_some_and(|n| n >= collapse.min_deaths)
                    && deaths["us_traded_3s"]
                        .as_i64()
                        .is_some_and(|n| n <= collapse.max_traded_3s);
                let exec = &round["exec"];
                let entry = &exec["entry"];
                let untraded = exec["team"] == "us"
                    && !entry["died_s"].is_null()
                    && entry["traded_3s"] == false;
                // Both are inside the 7.5 not_done rounds; one outside them is a data error, never skipped.
                if (collapse || untraded) && !bad.contains(&Some(nr)) {
                    return Err(InputError::Data);
                }
                if collapse {
                    item.bad_units.push((alias.clone(), Some(nr)));
                    collapsed += 1;
                }
                if untraded {
                    item.untraded_entry.push((alias.clone(), Some(nr)));
                }
            }
            *item.detail.entry("collapse").or_default() += collapsed;
        } else {
            item.bad_units
                .extend(bad.into_iter().map(|r| (alias.clone(), r)));
            item.good_units
                .extend(good.into_iter().map(|r| (alias.clone(), r)));
        }
        let count_names: &[&str] = match item.principle.as_str() {
            "entry_trade_spacing" => &["deaths", "deaths_traded_3s"],
            "def_rotate_on_signals" => &["events", "events_not_done"],
            _ => &[],
        };
        for &name in count_names {
            if let Some(row) = items(&agg["counts"]).iter().find(|row| row["name"] == name) {
                *item.detail.entry(name).or_default() +=
                    row["value"].as_i64().ok_or(InputError::Data)?;
            }
        }
        Ok(evidence)
    }

    fn judge(&mut self) {
        let item = &mut self.item;
        let matches = self.rule.unit == UnitKind::Matches;
        let bad = item.bad_units.len() as i64;
        let good = item.good_units.len() as i64;
        if !matches && item.of < RULES.min_of {
            item.verdict = if item.of == 0 {
                Verdict::Na
            } else {
                Verdict::Thin
            };
            return;
        }
        let (polarity, n) = if self
            .rule
            .bad
            .holds(bad, item.of, if matches { 1 } else { item.k })
        {
            (Verdict::Bad, bad)
        } else if !matches
            && self
                .rule
                .good
                .as_ref()
                .is_some_and(|x| x.holds(good, item.of, item.k))
        {
            (Verdict::Good, good)
        } else {
            return;
        };
        let rate = self.rule.reference.as_ref().and_then(|r| {
            if polarity == Verdict::Bad {
                r.bad
            } else {
                r.good
            }
        });
        item.verdict = polarity;
        item.n = n;
        item.reference = rate;
        item.expected = rate.map(|[rn, rd]| (2 * rn * item.of + rd) / (2 * rd));
        item.excess = if matches {
            Some([n, 1])
        } else {
            rate.map(|[rn, rd]| reduce([n * rd - rn * item.of, rd]))
        };
        item.tier = Some(
            if matches
                || item.excess.is_none_or(|excess| {
                    ratio_cmp(excess, [RULES.tier_a_excess, 1]) != Ordering::Less
                })
            {
                Tier::A
            } else {
                Tier::B
            },
        );
    }

    fn label(&mut self, overflow: bool) {
        let item = &mut self.item;
        let labels = &RULES.labels;
        if overflow {
            item.label_prefix_key = Some(&labels.cards_full);
        }
        item.label_key = match (item.verdict, item.place) {
            (Verdict::Na, _) => Some(&labels.na),
            (Verdict::Thin, _) => Some(&labels.thin),
            (_, Some(place))
                if place != Place::Trend
                    && item.reference.is_some()
                    && (overflow
                        || (item.tier == Some(Tier::B)
                            && (item.verdict == Verdict::Bad || place == Place::Card))
                        || (item.verdict == Verdict::Bad && self.universal)) =>
            {
                Some(if self.rule.unit == UnitKind::CollapseRounds {
                    &labels.trade_collapse
                } else if item.verdict == Verdict::Bad {
                    &labels.bad_opportunities
                } else {
                    &labels.good_opportunities
                })
            }
            _ => None,
        };
    }
}

fn select_rounds(item: &mut Item, modes: &SchematicModes) {
    let candidates = if item.verdict == Verdict::Bad {
        &item.bad_units
    } else {
        &item.good_units
    };
    let Some((_, first_round)) = candidates.first() else {
        return;
    };
    if first_round.is_none() {
        item.cited_rounds = candidates.clone();
        return;
    }
    let mut lead = 0;
    if item.verdict == Verdict::Bad {
        let mut best = SchematicMode::Unavailable;
        for (i, (alias, r)) in candidates.iter().enumerate() {
            let mode = modes
                .get(&(item.principle.clone(), alias.clone(), r.unwrap()))
                .copied()
                .unwrap_or_default();
            if mode > best {
                (lead, best) = (i, mode);
            }
        }
    }
    item.lead_round = Some(candidates[lead].clone());
    let mut others: Vec<_> = (0..candidates.len()).filter(|&i| i != lead).collect();
    if others.len() > 2 {
        others = vec![others[others.len() / 2], *others.last().unwrap()];
    }
    others.push(lead);
    others.sort_unstable();
    item.cited_rounds = others.into_iter().map(|i| candidates[i].clone()).collect();
}

fn rank(a: &Item, b: &Item) -> Ordering {
    a.tier
        .cmp(&b.tier)
        .then_with(|| match (a.excess, b.excess) {
            (Some(a), Some(b)) => ratio_cmp(b, a),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        })
        .then_with(|| b.n.cmp(&a.n))
}

fn place(
    items: &mut [WorkingItem],
    polarity: Verdict,
    fill: usize,
    modes: &SchematicModes,
) -> Vec<usize> {
    let mut ranked: Vec<_> = (0..items.len())
        .filter(|&i| items[i].item.verdict == polarity)
        .collect();
    ranked.sort_by(|&a, &b| rank(&items[a].item, &items[b].item));
    let (trends, visible): (Vec<_>, Vec<_>) = ranked
        .into_iter()
        .partition(|&i| items[i].rule.placement == Place::Trend);
    let cardable = |item: &WorkingItem| polarity == Verdict::Good || !item.universal;
    let mut cards: Vec<_> = visible
        .iter()
        .copied()
        .filter(|&i| cardable(&items[i]) && items[i].item.tier == Some(Tier::A))
        .take(RULES.card_cap)
        .collect();
    cards.extend(
        visible
            .iter()
            .copied()
            .filter(|&i| cardable(&items[i]) && items[i].item.tier == Some(Tier::B))
            .take(fill.saturating_sub(cards.len())),
    );
    let rest: Vec<_> = visible.into_iter().filter(|i| !cards.contains(i)).collect();
    for &i in &cards {
        items[i].item.place = Some(Place::Card);
        items[i].label(false);
    }
    for (position, &i) in rest.iter().enumerate() {
        let overflow = cardable(&items[i]) && items[i].item.tier == Some(Tier::A);
        items[i].item.place = Some(if position < RULES.list_visible {
            Place::List
        } else {
            Place::ListHidden
        });
        items[i].label(overflow);
    }
    for &i in &trends {
        items[i].item.place = Some(Place::Trend);
    }
    let order: Vec<_> = cards.into_iter().chain(rest).chain(trends).collect();
    for &i in &order {
        select_rounds(&mut items[i].item, modes);
    }
    order
}

fn choose_next(items: &mut [WorkingItem], catalog: &[Value], bad: &[usize], good: &[usize]) {
    let group = |pid: &str| {
        RULES
            .next_groups
            .groups
            .iter()
            .position(|g| g.iter().any(|p| p == pid))
    };
    for &i in good {
        if items[i].item.place != Some(Place::Card) {
            continue;
        }
        let own_group = group(&items[i].item.principle);
        let sides = super::items(&catalog[i]["sides"]);
        let compare = |j: usize| {
            let other = &items[j].item;
            let same_group = own_group.is_some() && own_group == group(&other.principle);
            let same_side = super::items(&catalog[j]["sides"])
                .iter()
                .any(|side| sides.contains(side));
            let placement = other.place.unwrap().for_eligibility();
            let order = RULES
                .next_groups
                .placement_order
                .iter()
                .position(|p| *p == placement)
                .unwrap();
            (!same_group, !same_side, order)
        };
        if let Some(&chosen) = bad.iter().min_by(|&&a, &&b| {
            compare(a)
                .cmp(&compare(b))
                .then_with(|| rank(&items[a].item, &items[b].item))
                .then(a.cmp(&b))
        }) {
            items[i].item.next = Some(items[chosen].item.principle.clone());
        }
    }
}

/// `modes` picks the lead round of a bad item (`SchematicModes`); empty modes mean the interim rule, the earliest
/// candidate leads.
pub fn assess(
    request: &Value,
    scope: &str,
    modes: &SchematicModes,
) -> Result<Assessment, InputError> {
    let matches: Vec<_> = items(&request["matches"])
        .iter()
        .filter(|m| scope == "all" || m["match"] == scope)
        .collect();
    if matches.is_empty() {
        return Err(InputError::Selection);
    }
    let catalog = items(&request["catalog"]);
    let aggregates: BTreeMap<_, _> = items(&request["aggregates"])
        .iter()
        .map(|row| ((string(&row["principle"]), string(&row["scope"])), row))
        .collect();
    let mut working = Vec::new();
    let mut verdicts = Vec::new();
    for p in catalog {
        let pid = string(&p["id"]);
        let rule = RULES.principles.get(pid).ok_or(InputError::Data)?;
        let mut entry = WorkingItem::new(pid, rule);
        for m in &matches {
            let key = (pid, string(&m["match"]));
            verdicts.push(entry.measure(p, m, aggregates.get(&key).ok_or(InputError::Data)?)?);
        }
        if scope == "all" && matches.len() > 1 {
            let pooled = aggregates.get(&(pid, scope)).ok_or(InputError::Data)?;
            if pooled["of"] != entry.item.of
                || (rule.unit != UnitKind::CollapseRounds
                    && pooled["not_done"] != entry.item.bad_units.len())
            {
                return Err(InputError::Data);
            }
        }
        entry.judge();
        entry.label(false);
        working.push(entry);
    }
    let bad = place(&mut working, Verdict::Bad, RULES.fill_bad, modes);
    let good = place(&mut working, Verdict::Good, RULES.fill_good, modes);
    choose_next(&mut working, catalog, &bad, &good);
    let eligible = |order: &[usize]| {
        order
            .iter()
            .map(|&i| {
                let item = &working[i].item;
                (
                    item.principle.clone(),
                    item.tier.unwrap(),
                    item.place.unwrap().for_eligibility(),
                )
            })
            .collect()
    };
    let of_verdict = |verdict| {
        working
            .iter()
            .filter(|item| item.item.verdict == verdict)
            .map(|item| item.item.principle.clone())
            .collect()
    };
    Ok(Assessment {
        scope: scope.to_owned(),
        rules_version: &RULES.version,
        issues: eligible(&bad),
        strengths: eligible(&good),
        thin: of_verdict(Verdict::Thin),
        na: of_verdict(Verdict::Na),
        items: working.into_iter().map(|item| item.item).collect(),
        verdicts,
    })
}

#[cfg(test)]
#[path = "assessment_tests.rs"]
mod tests;
