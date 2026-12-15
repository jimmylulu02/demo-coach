use super::{assessment, facts, input_valid, items, order::Ordered, string, validate21, CONTRACT};
use crate::llm::privacy;
use demo_coach_engine::report::{MatchReport, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const TACTICS: &str = include_str!("../../../../llm/tactics.json");

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum Team {
    Red,
    Blue,
}

impl Team {
    pub fn name(self) -> &'static str {
        match self {
            Self::Blue => "Blue",
            Self::Red => "Red",
        }
    }

    pub(super) fn other(self) -> Self {
        match self {
            Self::Blue => Self::Red,
            Self::Red => Self::Blue,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum InputError {
    Selection,
    UnsupportedMap,
    DuplicateAgent,
    Data,
    InputLimit,
    Privacy,
}

pub type Result<T> = std::result::Result<T, InputError>;

pub struct Source<'a> {
    pub report: &'a MatchReport,
    pub anchor: Team,
    pub focus: Option<i64>,
}

pub struct Request {
    pub data: Value,
    pub compact: String,
}

/// A contract 2.1 request (TEAM_ASSESSMENT 5.2): the guarded matches and catalog, then `aggregates`, `assessment` and
/// `verdicts`, all derived locally from them (`reference.with_21`).
pub fn build(sources: &mut [Source<'_>], language: &str, accounts: &[String]) -> Result<Request> {
    let mut data = request_data(sources, language)?;
    data["aggregates"] = facts::aggregates(&data).into();
    data["assessment"] = assessment_rows(&data)?.into();
    data["verdicts"] = validate21::verdict_rows(&data).into();
    from_value(data, accounts)
}

/// 5.2 `assessment`: one row per match alias, plus `all` for two or more matches, each the eligible issues and
/// strengths as [principle, tier, place] in display order and the thin / n/a principles (`reference.assessment_rows`,
/// interim lead rule: the rows do not carry a lead round).
pub(super) fn assessment_rows(data: &Value) -> Result<Vec<Value>> {
    let matches = items(&data["matches"]);
    let mut scopes: Vec<&str> = matches.iter().map(|m| string(&m["match"])).collect();
    if matches.len() > 1 {
        scopes.push("all");
    }
    scopes
        .into_iter()
        .map(|scope| {
            let a = assessment::assess(data, scope, &assessment::SchematicModes::new())?;
            let a = serde_json::to_value(a).map_err(|_| InputError::Data)?;
            Ok(json!({
                "scope": a["scope"], "issues": a["issues"], "strengths": a["strengths"],
                "thin": a["thin"], "na": a["na"]
            }))
        })
        .collect()
}

/// "Unsupported map" comes from what the app ships, never from what the import derived (TA-2a fix round 2, F2b): the
/// map has a minimap transform and callouts in the engine's reference, and a principle of the catalog applies to it.
/// For such a map the import's `tactic_meta` must agree (exactly one row, `supported = true`); anything else, and a
/// match without a map, is broken data, not an unsupported map.
fn supported(report: &MatchReport, catalog: &Value) -> Result<()> {
    let map = &report.scoreboard.match_info["map_codename"];
    // a missing or blank map is a broken report, not an unsupported map (re-check 2, F2b)
    let name = map
        .as_str()
        .filter(|name| !name.trim().is_empty())
        .ok_or(InputError::Data)?;
    let applies = items(&catalog["principles"]).iter().any(|p| {
        let maps = &p["applies"]["maps"];
        maps == "all" || items(maps).contains(map)
    });
    if !(applies && demo_coach_engine::schematics::reference_has_map(name)) {
        return Err(InputError::UnsupportedMap);
    }
    match report.tactic_meta.as_slice() {
        [row]
            if row.get("supported") == Some(&Value::Bool(true))
                && row.get("map_codename") == Some(map) =>
        {
            Ok(())
        }
        _ => Err(InputError::Data),
    }
}

/// The guarded request without its aggregates, assessment and verdicts: what the request, the scene step (`scenes`)
/// and the round rows (`round_replay`) read.
pub(super) fn request_data(sources: &mut [Source<'_>], language: &str) -> Result<Value> {
    if !(1..=5).contains(&sources.len()) {
        return Err(InputError::InputLimit);
    }
    let (principles, places) = match language {
        "en" => (
            include_str!("../../../../i18n/principles.en.json"),
            include_str!("../../../../i18n/tactics.en.json"),
        ),
        "zh-CN" => (
            include_str!("../../../../i18n/principles.zh-CN.json"),
            include_str!("../../../../i18n/tactics.zh-CN.json"),
        ),
        _ => return Err(InputError::Selection),
    };
    let places: Value = serde_json::from_str(places).expect("embedded tactics text");
    let principles: Value = serde_json::from_str(principles).expect("embedded principles text");
    let catalog: Value = serde_json::from_str(TACTICS).expect("embedded tactics catalog");
    let mut seen = BTreeSet::new();
    if sources
        .iter()
        .any(|s| !seen.insert(&s.report.scoreboard.replay))
    {
        return Err(InputError::Selection);
    }
    sources.sort_by(|a, b| {
        b.report
            .coach_started_at_us
            .cmp(&a.report.coach_started_at_us)
            .then_with(|| {
                string(&b.report.scoreboard.match_info["started_at"])
                    .cmp(string(&a.report.scoreboard.match_info["started_at"]))
            })
            .then_with(|| a.report.scoreboard.replay.cmp(&b.report.scoreboard.replay))
    });
    let matches = sources
        .iter()
        .enumerate()
        .map(|(i, source)| {
            supported(source.report, &catalog)?;
            MatchBuilder::new(source, &places)?.build(i + 1, language)
        })
        .collect::<Result<Vec<_>>>()?;
    let entries = items(&catalog["principles"]).iter().map(|p| {
        let t = &principles["principle"][string(&p["id"])];
        let mut kinds = Vec::new();
        for s in items(&p["sources"]) {
            if !kinds.contains(&&s["kind"]) {
                kinds.push(&s["kind"]);
            }
        }
        let facts = items(&p["facts"]).iter().map(|f| json!({
            "key": f["key"], "polarity": f["polarity"], "when": f["when"],
            "only_if": items(&f["only_if"])
        })).collect::<Vec<_>>();
        let thresholds = items(&p["thresholds"]).iter().map(|t| json!({
            "id":t["id"], "value":t["value"], "unit":t["unit"], "kind":t["kind"], "fact":t["fact"]
        })).collect::<Vec<_>>();
        json!({
            "id": p["id"], "topic": p["topic"], "short": t["short"], "text": t["text"],
            "solo_queue_note":t["solo_queue_note"], "scope":p["scope"], "sides":p["applies"]["sides"],
            "roles":p["applies"]["roles"], "confidence":p["confidence"], "source_kinds":kinds,
            "facts":facts, "thresholds":thresholds, "min_evidence":p["min_evidence"]
        })
    }).collect::<Vec<_>>();
    Ok(json!({
        "contract":CONTRACT,"language":language,"catalog_version":catalog["catalog_version"],
        "matches":matches,"catalog":entries,"aggregates":[]
    }))
}

/// A request checked against the schema of its own contract (2.1, or a saved 2.0 request), in wire order, within the
/// input limit and free of account identifiers.
pub fn from_value(data: Value, accounts: &[String]) -> Result<Request> {
    if !input_valid(&data) {
        return Err(InputError::Data);
    }
    let compact = serde_json::to_string(&Ordered(&data)).map_err(|_| InputError::Data)?;
    if compact.len() > privacy::MAX_INPUT {
        return Err(InputError::InputLimit);
    }
    privacy::privacy(&compact, accounts, &[]).map_err(|_| InputError::Privacy)?;
    Ok(Request { data, compact })
}

struct MatchBuilder<'a> {
    source: &'a Source<'a>,
    places: &'a Value,
    players: BTreeMap<i64, &'a Value>,
    aliases: BTreeMap<&'a str, String>,
}

impl<'a> MatchBuilder<'a> {
    fn new(source: &'a Source<'a>, places: &'a Value) -> Result<Self> {
        let mut players = BTreeMap::new();
        let mut aliases = BTreeMap::new();
        let mut seen = BTreeSet::new();
        for p in &source.report.scoreboard.players {
            let team = p["team"].as_str().ok_or(InputError::Data)?;
            let agent = p["agent_en"].as_str().ok_or(InputError::Data)?;
            if !seen.insert((team, agent)) {
                // The second player would be #2 by state, but team facts merge their labels.
                return Err(InputError::DuplicateAgent);
            }
            let state = p["player_state"].as_i64().ok_or(InputError::Data)?;
            players.insert(state, p);
            let key = p["key"].as_str().ok_or(InputError::Data)?;
            aliases.insert(
                key,
                format!(
                    "{}:{agent}",
                    if team == source.anchor.name() {
                        "us"
                    } else {
                        "them"
                    }
                ),
            );
        }
        Ok(Self {
            source,
            places,
            players,
            aliases,
        })
    }

    fn who(&self, value: &Value) -> Result<Value> {
        if value.is_null() {
            return Ok(Value::Null);
        }
        self.aliases
            .get(string(value))
            .map(|s| json!(s))
            .ok_or(InputError::Data)
    }

    fn who_list(&self, value: &Value) -> Result<Vec<Value>> {
        items(value).iter().map(|v| self.who(v)).collect()
    }

    fn state_name(&self, state: i64) -> Result<Value> {
        self.who(&self.players.get(&state).ok_or(InputError::Data)?["key"])
    }

    fn side(&self, team: Team) -> &'static str {
        if team == self.source.anchor {
            "us"
        } else {
            "them"
        }
    }

    fn place(&self, lane: &str, region: Option<&str>) -> Result<String> {
        let lane = self.places["lane"][lane].as_str().ok_or(InputError::Data)?;
        let template = match region {
            None => "place_lane",
            Some("Site") => "place_site",
            Some(_) => "place",
        };
        let mut place = string(&self.places[template]).replace("{{lane}}", lane);
        if let Some(region) = region.filter(|r| *r != "Site") {
            let map = string(&self.source.report.scoreboard.match_info["map_codename"]);
            let region = self.places["region_map"][map][region]
                .as_str()
                .or_else(|| self.places["region"][region].as_str())
                .ok_or(InputError::Data)?;
            place = place.replace("{{region}}", region);
        }
        Ok(place)
    }

    fn build(&self, index: usize, language: &str) -> Result<Value> {
        let report = self.source.report;
        let m = &report.scoreboard.match_info;
        let en = language == "en";
        let anchor = self.source.anchor;
        let mut players: Vec<_> = self.players.values().collect();
        players.sort_by_key(|p| (p["team"] != anchor.name(), string(&p["agent_en"])));
        let players = players
            .into_iter()
            .map(|p| {
                Ok(json!({
                    "player": self.who(&p["key"])?,
                    "name": p[if en {"agent_en"} else {"agent_zh"}],
                    "role": p["agent_role"]
                }))
            })
            .collect::<Result<Vec<_>>>()?;
        let rounds = (0..m["rounds_played"].as_i64().ok_or(InputError::Data)?)
            .map(|r| self.round(r))
            .collect::<Result<Vec<_>>>()?;
        let focus = self
            .source
            .focus
            .map(|state| self.focus(state))
            .transpose()?;
        let flags = ["afk_penalty", "kill_outlier"]
            .into_iter()
            .filter(|f| items(&m["flags"]).iter().any(|v| v == *f))
            .collect::<Vec<_>>();
        let (us, them) = if anchor == Team::Blue {
            ("blue_score", "red_score")
        } else {
            ("red_score", "blue_score")
        };
        Ok(json!({
            "match":format!("M{index}"),"map":m[if en {"map_en"} else {"map_zh"}],
            "queue":m["queue_inferred"],"rounds_played":m["rounds_played"],
            "score":{"us":m[us],"them":m[them]},
            "first_side_us":if m["first_attacker_team"] == anchor.name() {"attack"} else {"defense"},
            "overtime":m["overtime"],"flags":flags,"players":players,"focus":focus,"rounds":rounds
        }))
    }

    fn focus(&self, state: i64) -> Result<Value> {
        let player = self.state_name(state)?;
        if !string(&player).starts_with("us:") {
            return Err(InputError::Selection);
        }
        let report = self.source.report;
        let mut facts: Vec<_> = report
            .player_facts
            .iter()
            .filter(|r| r["player_state"] == state && r["reliable"] == true)
            .collect();
        facts.sort_by_key(|r| (string(&r["key"]), string(&r["side"])));
        let facts: Vec<_> = facts
            .into_iter()
            .map(|r| {
                json!({
                    "key":r["key"],"side":r["side"],"n":r["n"],"of_n":r["of_n"]
                })
            })
            .collect();
        let rows: Vec<_> = report
            .coach_economy
            .iter()
            .filter(|r| r.player_state == state)
            .collect();
        let count = |s| {
            rows.iter()
                .filter(|r| r.desync.as_deref() == Some(s))
                .count()
        };
        Ok(json!({"player":player,"facts":facts,"economy":{
            "rounds":rows.len(),"solo_buy":count("solo_buy"),"solo_save":count("solo_save")
        }}))
    }

    fn round(&self, nr: i64) -> Result<Value> {
        let report = self.source.report;
        let anchor = self.source.anchor;
        let other = anchor.other();
        let us = row(&report.team_round_facts, nr, anchor).ok_or(InputError::Data)?;
        let them = row(&report.team_round_facts, nr, other).ok_or(InputError::Data)?;
        let attack = if us["side"] == "attack" {
            anchor
        } else {
            other
        };
        let defend = attack.other();
        let barrier = report
            .coach_rounds
            .iter()
            .find(|r| r.round_number == nr)
            .and_then(|r| r.buy_end_ms)
            .ok_or(InputError::Data)?;
        let db_round = rows(&report.round_tactics, nr, attack)
            .next()
            .ok_or(InputError::Data)?;
        let plant_ms = if db_round["plant_clock"].is_null() {
            None
        } else {
            db_round["plant_ms"].as_i64()
        };
        let attack_facts = if attack == anchor { us } else { them };
        let defense_facts = if defend == anchor { us } else { them };
        let execute_row = row(&report.team_exec_facts, nr, attack);
        let exec = execute_row
            .filter(|exec| {
                !assessment::entry_after_plant(
                    exec["entry_ms"].as_i64(),
                    db_round["plant_ms"].as_i64(),
                )
            })
            .map(|exec| self.execute(nr, attack, barrier, exec))
            .transpose()?;
        let plant = plant_ms.map(|_| {
            json!({"team": self.side(attack), "site": db_round["plant_site"],
            "clock":db_round["plant_clock"], "post_util":attack_facts["plant_post_util"]})
        });
        let retake = row(&report.team_retake_facts, nr, defend)
            .map(|r| self.retake(nr, defend, plant_ms, r))
            .transpose()?;
        let def = self.defense(nr, defend, barrier, defense_facts, execute_row.is_some())?;
        let kills = self.kills(nr, barrier, plant_ms)?;
        let victim_us = |k: &Value| string(&k["victim"]).starts_with("us:");
        // P6-0b-fix: team_round_facts.deaths counts void deaths as the scoreboard does; they are no fight, so they
        // are neither in `kills` nor in the deaths this request gives (the assessment's trade and collapse rules).
        let falls = |team: Team| {
            report
                .coach_falls
                .iter()
                .filter(|f| {
                    f.round_number == nr
                        && self.players.get(&f.victim).is_some_and(|p| p["team"] == team.name())
                })
                .count()
        };
        let mut fights = [0; 2];
        for (i, (is_us, facts, team)) in [(true, us, anchor), (false, them, other)].into_iter().enumerate() {
            let victims: Vec<_> = kills.iter().filter(|k| victim_us(k) == is_us).collect();
            let traded = victims.iter().filter(|k| k["traded_3s"] == true).count();
            if facts["deaths"] != victims.len() + falls(team) || facts["deaths_traded_3s"] != traded {
                return Err(InputError::Data);
            }
            fights[i] = victims.len();
        }
        let desync = |team: Team| {
            report
                .coach_economy
                .iter()
                .filter(|r| {
                    r.round_number == nr
                        && self
                            .players
                            .get(&r.player_state)
                            .is_some_and(|p| p["team"] == team.name())
                })
                .map(|r| r.desync.is_some())
                .reduce(|a, b| a || b)
        };
        Ok(json!({
            "r":nr+1,"side":us["side"],"won":us["won"],"result":us["result"],
            "afk":{"us":us["afk"],"them":them["afk"]},
            "buy":{"us":us["buy_label"],"them":them["buy_label"]},
            "desync":{"us":desync(anchor),"them":desync(other)},
            "exec":exec,"plant":plant,"def":def,"retake":retake,
            "deaths":{"us":fights[0],"us_traded_3s":us["deaths_traded_3s"],
                "them":fights[1],"them_traded_3s":them["deaths_traded_3s"]},
            "kills":kills
        }))
    }

    fn kills(&self, nr: i64, barrier: i64, plant: Option<i64>) -> Result<Vec<Value>> {
        self.source
            .report
            .coach_kills
            .iter()
            .filter(|k| k.round_number == nr)
            .map(|k| {
                let t = match plant {
                    Some(plant) if k.time_ms >= plant => post(k.time_ms - plant),
                    _ => clock(k.time_ms, barrier),
                };
                let killer = k
                    .killer
                    .filter(|s| *s != k.victim)
                    .map(|s| self.state_name(s))
                    .transpose()?;
                let place = k
                    .lane
                    .as_deref()
                    .map(|lane| self.place(lane, k.region_en.as_deref()))
                    .transpose()?;
                Ok(
                    json!({"t":t,"killer":killer,"victim":self.state_name(k.victim)?,
                "traded_3s":k.traded,"place":place,"mate_m":k.nearest_teammate_m.map(metres)}),
                )
            })
            .collect()
    }

    fn execute(&self, nr: i64, team: Team, barrier: i64, e: &Row) -> Result<Value> {
        let entrants = rows(&self.source.report.team_entrants, nr, team)
            .map(|r| {
                if r["pre_in"].as_bool() != Some(r["entry_clock"].is_null()) {
                    return Err(InputError::Data);
                }
                Ok(json!({"who":self.who(&r["player"])?,"clock":r["entry_clock"]}))
            })
            .collect::<Result<Vec<_>>>()?;
        let entry = if e["entry_first"].is_null() {
            Value::Null
        } else {
            let who = self.who(&e["entry_first"])?;
            let at = clock(e["entry_ms"].as_i64().ok_or(InputError::Data)?, barrier);
            if entrants
                .first()
                .is_none_or(|p| p["who"] != who || p["clock"] != at)
            {
                return Err(InputError::Data);
            }
            json!({
                "who":who,"role":e["entry_role"],"clock":at,
                "support_s":seconds(&e["entry_support_s"]),"support_last_s":seconds(&e["entry_support_last_s"]),
                "support_kinds":e["entry_support_kinds"],"support_by":self.who_list(&e["entry_support_by"])?,
                "dry":e["entry_dry"],"self_only":e["entry_self_only"],"flash_for":e["entry_flash_for"],
                "self_flash":e["entry_self_flash"],"second_s":seconds(&e["entry_second_s"]),
                "mate_m":e["entry_mate_m"].as_f64().map(metres),"died_s":seconds(&e["entry_died_s"]),
                "traded_3s":e["entry_traded_3s"],"traded_5s":e["entry_traded_5s"],"kill":e["entry_kill"]
            })
        };
        Ok(
            json!({"team":self.side(team),"site":e["site"],"class":e["class"],"clock":e["exec_clock"],
            "fake_site":e["fake_site"],"kinds":e["exec_kinds"],"util_players":e["exec_util_players"],
            "entrants":entrants,"entry":entry}),
        )
    }

    fn defense(&self, nr: i64, team: Team, barrier: i64, d: &Row, executed: bool) -> Result<Value> {
        let mut left: Vec<_> = rows(&self.source.report.team_left_early, nr, team).collect();
        left.sort_by_key(|r| (r["left_ms"].as_i64(), string(&r["defender"])));
        let left = if executed {
            Some(left.into_iter().map(|r| {
                let departed = r["left_ms"].as_i64().ok_or(InputError::Data)?;
                let arrived = r["arrived_ms"].as_i64().map(|t| clock(t, barrier));
                let lane = |key: &str| self.places["lane"][string(&r[key])].clone();
                Ok(json!({"who":self.who(&r["defender"])?,"from":lane("from_lane"),"to":lane("to_lane"),
                    "left":clock(departed,barrier),"arrived":arrived,"attackers_seen":r["attackers_seen"],
                    "att_util_there":r["att_util_there"]}))
            }).collect::<Result<Vec<_>>>()?)
        } else {
            if !left.is_empty() {
                return Err(InputError::Data);
            }
            None
        };
        let at = &d["def_at15"];
        let at15 = (!at.is_null()).then(|| json!({"A":at["A"],"B":at["B"],"C":at["C"]}));
        Ok(
            json!({"team":self.side(team),"at15":at15,"empty15":d["def_empty15"],
            "on_site":d["def_on_site"],"util":d["def_util"],"left_early":left}),
        )
    }

    fn retake(&self, nr: i64, team: Team, plant: Option<i64>, r: &Row) -> Result<Value> {
        let plant = plant
            .filter(|ms| r["plant_ms"] == *ms)
            .ok_or(InputError::Data)?;
        let mut arrivals: Vec<_> =
            rows(&self.source.report.team_retake_arrivals, nr, team).collect();
        arrivals.sort_by_key(|a| a["arrival_order"].as_i64());
        let arrivals = arrivals
            .into_iter()
            .map(|a| {
                let at = a["arrival_ms"].as_i64().ok_or(InputError::Data)?;
                Ok(json!({"who":self.who(&a["player"])?,"t":post(at-plant)}))
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(
            json!({"team":self.side(team),"alive":r["alive"],"anchors":r["anchors"],
            "anchor_players":self.who_list(&r["anchor_players"])?, "arrivals":arrivals,
            "util_before":r["util_before"],"first_alone":r["first_alone"],"defused":r["defused"]}),
        )
    }
}

fn rows(table: &[Row], nr: i64, team: Team) -> impl Iterator<Item = &Row> {
    table
        .iter()
        .filter(move |r| r["round_number"] == nr && r["team"] == team.name())
}

fn row(table: &[Row], nr: i64, team: Team) -> Option<&Row> {
    rows(table, nr, team).next()
}

fn metres(v: f64) -> i64 {
    v.round() as i64
}

fn tenths(ms: i64) -> f64 {
    ((ms.unsigned_abs() + 50) / 100) as f64 * if ms < 0 { -1.0 } else { 1.0 } / 10.0
}

fn seconds(value: &Value) -> Option<f64> {
    value.as_f64().map(|s| tenths((s * 1_000.0).round() as i64))
}

fn clock(ms: i64, barrier: i64) -> String {
    let remaining = (100_000 + barrier - ms).max(0);
    let s = (remaining + 999) / 1000;
    format!("{}:{:02}", s / 60, s % 60)
}

fn post(ms: i64) -> String {
    format!("+{:.1}", tenths(ms))
}

/// Resolve a replay anchor from the local tables at full timestamp precision.
pub fn replay_ms(report: &MatchReport, anchor: Team, r: i64, fact: &str) -> Option<i64> {
    let n = r.checked_sub(1).filter(|n| *n >= 0)?;
    let ours = row(&report.team_round_facts, n, anchor)?;
    let attack = if ours["side"] == "attack" {
        anchor
    } else {
        anchor.other()
    };
    let defend = attack.other();
    let exec = || row(&report.team_exec_facts, n, attack);
    let tactic = || row(&report.round_tactics, n, attack);
    let guarded_exec = || {
        let row = exec()?;
        let plant = tactic().and_then(|t| t["plant_ms"].as_i64());
        (!assessment::entry_after_plant(row["entry_ms"].as_i64(), plant)).then_some(row)
    };
    let barrier = || {
        report
            .coach_rounds
            .iter()
            .find(|r| r.round_number == n)?
            .buy_end_ms
    };
    let own_kills = || {
        report.coach_kills.iter().filter(move |k| {
            k.round_number == n
                && report
                    .scoreboard
                    .players
                    .iter()
                    .any(|p| p["player_state"] == k.victim && p["team"] == anchor.name())
        })
    };
    match fact {
        "entry.died_s" | "entry.traded_3s" | "entry.traded_5s" => {
            let exec = guarded_exec()?;
            Some(
                exec["entry_ms"].as_i64()?
                    + (exec["entry_died_s"].as_f64()? * 1_000.0).round() as i64,
            )
        }
        "entrants" | "def.on_site" | "def.util" => guarded_exec()?["exec_ms"].as_i64(),
        "def.at15" | "def.empty15" => {
            let def = row(&report.team_round_facts, n, defend)?;
            (!def["def_at15"].is_null())
                .then(|| barrier().map(|ms| ms + 15_000))
                .flatten()
        }
        "def.left_early" => rows(&report.team_left_early, n, defend)
            .filter_map(|r| r["left_ms"].as_i64())
            .min(),
        "retake.arrivals" | "retake.util_before" | "retake.first_alone" => {
            rows(&report.team_retake_arrivals, n, defend).find(|a| a["arrival_order"] == 1)?
                ["arrival_ms"]
                .as_i64()
        }
        "retake.alive" | "retake.anchors" | "retake.defused" => {
            row(&report.team_retake_facts, n, defend)?["plant_ms"].as_i64()
        }
        "round.deaths_traded" => own_kills()
            .find(|kill| !kill.traded)
            .map(|kill| kill.time_ms),
        "death_context.nearest_teammate_m" => own_kills()
            .find(|kill| kill.nearest_teammate_m.is_some())
            .map(|kill| kill.time_ms),
        "buy.label" | "economy.desync" => barrier(),
        fact if fact.starts_with("exec.") => guarded_exec()?["exec_ms"].as_i64(),
        fact if fact.starts_with("entry.") => guarded_exec()?["entry_ms"].as_i64(),
        fact if fact.starts_with("plant.") => {
            let plant = tactic()?;
            (!plant["plant_clock"].is_null())
                .then(|| plant["plant_ms"].as_i64())
                .flatten()
        }
        _ => None,
    }
}
