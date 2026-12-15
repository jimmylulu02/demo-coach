use crate::{
    db::{round, rows},
    Result,
};
use duckdb::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// SQL owns the row schema. These named collections preserve its column names,
/// nested lists, nullability, integer timestamps and localized reference data.
pub type Row = BTreeMap<String, Value>;
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct MatchReport {
    pub schema: u32,
    pub scoreboard: Scoreboard,
    pub detector_compare: Vec<Row>,
    pub detector_events: Vec<Row>,
    pub detector_flags: Vec<Row>,
    pub ranking: RankingReport,
    pub round_tactics: Vec<Row>,
    pub round_setup_items: Vec<Row>,
    pub tactic_patterns: Vec<Row>,
    pub tactic_events: Vec<Row>,
    pub tactic_meta: Vec<Row>,
    pub player_facts: Vec<Row>,
    pub player_fact_rounds: Vec<Row>,
    pub player_round_rows: Vec<Row>,
    pub player_utility_effects: Vec<Row>,
    pub player_ult_casts: Vec<Row>,
    pub team_exec_util: Vec<Row>,
    #[serde(default)]
    pub team_exec_facts: Vec<Row>,
    #[serde(default)]
    pub team_entrants: Vec<Row>,
    #[serde(default)]
    pub team_round_facts: Vec<Row>,
    #[serde(default)]
    pub team_left_early: Vec<Row>,
    #[serde(default)]
    pub team_retake_facts: Vec<Row>,
    #[serde(default)]
    pub team_retake_arrivals: Vec<Row>,
    #[serde(default)]
    pub team_comp: Vec<Row>,
    #[serde(default)]
    pub coach_kills: Vec<CoachKill>,
    /// Void deaths (P6-0b-fix): in `team_round_facts.deaths` as on the scoreboard, but no fight, so not in
    /// `coach_kills`.
    #[serde(default)]
    pub coach_falls: Vec<CoachFall>,
    #[serde(default)]
    pub coach_economy: Vec<CoachEconomy>,
    #[serde(default)]
    pub coach_rounds: Vec<CoachRound>,
    #[serde(default)]
    pub coach_started_at_us: Option<i64>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct CoachKill {
    pub round_number: i64,
    pub time_ms: i64,
    pub killer: Option<i64>,
    pub victim: i64,
    pub traded: bool,
    pub lane: Option<String>,
    pub region_en: Option<String>,
    pub nearest_teammate_m: Option<f64>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct CoachFall {
    pub round_number: i64,
    pub victim: i64,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct CoachEconomy {
    pub round_number: i64,
    pub player_state: i64,
    pub desync: Option<String>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct CoachRound {
    pub round_number: i64,
    pub buy_end_ms: Option<i64>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Scoreboard {
    pub schema: u32,
    pub replay: String,
    #[serde(rename = "match")]
    pub match_info: Value,
    pub rounds: Vec<Value>,
    pub players: Vec<Value>,
    pub checks: Value,
}
#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct RankingReport {
    pub scope: String,
    pub players: BTreeMap<String, PlayerRanking>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct PlayerRanking {
    pub ranked: Vec<RankedProblem>,
    pub examples: Vec<Row>,
    pub excluded_match_ids: Vec<String>,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct RankedProblem {
    pub min_n: i64,
    pub better: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trend: Option<Vec<Trend>>,
    #[serde(flatten)]
    pub columns: Row,
}
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct Trend {
    pub match_id: String,
    pub value: f64,
    pub peer: f64,
    pub n: i64,
}

fn select(value: &Value, names: &[&str]) -> Value {
    Value::Object(
        names
            .iter()
            .map(|k| ((*k).to_string(), value[*k].clone()))
            .collect(),
    )
}
pub(crate) fn table<T: serde::de::DeserializeOwned>(con: &Connection, sql: &str) -> Result<Vec<T>> {
    rows(con, sql, [])?
        .into_iter()
        .map(|r| serde_json::from_value(r).map_err(Into::into))
        .collect()
}
pub(crate) fn scoreboard(con: &Connection, replay: &str, me: Option<&str>) -> Result<Scoreboard> {
    let mut match_info = rows(con, "SELECT * EXCLUDE (started_at_utc), strftime(started_at_utc, '%Y-%m-%dT%H:%M:%SZ') AS started_at FROM match", [])?.remove(0);
    round(&mut match_info, 2);
    let stats = rows(con, "SELECT s.*, l.label, (SELECT count(*) FROM player_round_afk a WHERE a.player_state = s.player_state AND a.afk_penalized) AS afk_rounds FROM player_stats s JOIN player_labels l USING (player_state) ORDER BY team, agent_en", [])?;
    let weapons = rows(
        con,
        "SELECT * FROM player_weapon_stats ORDER BY player_state, shots DESC, weapon_en",
        [],
    )?;
    let p_rounds = rows(con, "SELECT pr.*, a.afk_penalized FROM player_rounds pr LEFT JOIN player_round_afk a USING (player_state, round_number) ORDER BY player_state, round_number", [])?;
    let mut players = Vec::new();
    for s in stats {
        let mut p = select(
            &s,
            &[
                "player_state",
                "team",
                "agent_en",
                "agent_zh",
                "agent_role",
                "competitive_tier",
                "kills",
                "deaths",
                "assists",
                "score",
                "acs",
                "damage_dealt",
                "damage_received",
                "adr",
                "damage_dealt_rpc_enemy",
                "shots_fired",
                "gun_hits",
                "head_hits",
                "body_hits",
                "leg_hits",
                "headshot_pct",
                "ultimates_used",
                "afk_rounds",
            ],
        );
        p["key"] = s["label"].clone();
        p["weapons"] = weapons
            .iter()
            .filter(|w| w["player_state"] == s["player_state"])
            .map(|w| {
                select(
                    w,
                    &[
                        "weapon_en",
                        "weapon_category",
                        "shots",
                        "hits",
                        "head_hits",
                        "body_hits",
                        "leg_hits",
                        "killing_blows",
                        "damage",
                    ],
                )
            })
            .collect();
        p["rounds"] = p_rounds
            .iter()
            .filter(|r| r["player_state"] == s["player_state"])
            .map(|r| {
                select(
                    r,
                    &[
                        "round_number",
                        "side",
                        "won",
                        "kills",
                        "deaths",
                        "damage_rpc",
                        "shots_fired",
                        "start_money",
                        "spent",
                        "end_money",
                        "end_loadout_value",
                        "afk_penalized",
                    ],
                )
            })
            .collect();
        if let Some(me) = me {
            p["is_me"] = json!(s["subject"].as_str().unwrap_or("").eq_ignore_ascii_case(me));
        }
        round(&mut p, 1);
        players.push(p);
    }
    let checks = rows(
        con,
        "SELECT * FROM checks ORDER BY check_id, item, expected, actual",
        [],
    )?;
    let counts: BTreeMap<_, _> = ["ok", "known", "fail"]
        .into_iter()
        .map(|s| (s, checks.iter().filter(|c| c["status"] == s).count()))
        .collect();
    Ok(Scoreboard {
        schema: 1, replay: replay.into(), match_info,
        rounds: rows(con, "SELECT * EXCLUDE (next_start_ms, result_ms) FROM rounds JOIN round_scores USING (round_number) ORDER BY round_number", [])?,
        players, checks: json!({"summary":counts, "not_ok": checks.into_iter().filter(|c| c["status"] != "ok").collect::<Vec<_>>()})
    })
}
