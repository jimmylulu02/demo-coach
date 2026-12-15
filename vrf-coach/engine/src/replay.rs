//! Lazy, account-free per-round projection over materialized replay tables.
use crate::{db, Analysis, EngineError, ErrorKind, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Complete post-analysis storage contract shared by replay and combined ranking.
/// Add any new lazy-query dependency here before the App starts using it.
pub(crate) const RETAINED_TABLES: &[&str] = &[
    "ranking_inputs",
    "ranking_events",
    "replay_rounds",
    "replay_frames",
    "replay_utility",
    "replay_utility_active",
    "replay_utility_points",
    "replay_kills",
    "replay_shots",
    "replay_meta",
    "replay_transform",
    "team_schematics",
    "team_round_replay",
    "team_levels",
    "players",
];

#[derive(Debug, Serialize, Deserialize)]
pub struct RoundReplay {
    pub schema: u32,
    pub meta: Value,
    pub minimap: Option<Value>,
    pub round: Value,
    pub players: Vec<Value>,
    pub frames: Vec<Value>,
    pub utility: Vec<Value>,
    pub utility_active: Vec<Value>,
    pub utility_points: Vec<Value>,
    pub kills: Vec<Value>,
    pub shots: Vec<Value>,
}

impl Analysis {
    /// Release pipeline intermediates and worker threads, keeping only lazy-query inputs.
    /// Report and identity values remain valid; other diagnostic SQL is no longer available.
    pub fn compact(&mut self) -> Result<()> {
        db::compact(&mut self.con, RETAINED_TABLES)
    }

    /// Round numbers are zero-based. No export files are needed after analysis.
    pub fn replay_round(&self, n: i64) -> Result<RoundReplay> {
        let con = &self.con;
        let round = db::rows(
            con,
            "SELECT * FROM replay_rounds WHERE round_number = ?",
            [n],
        )?
        .pop()
        .ok_or_else(|| EngineError::new(ErrorKind::InvalidInput, "replay round does not exist"))?;
        let per_round = |table: &str, order: &str| {
            db::rows(
                con,
                &format!("SELECT * FROM {table} WHERE round_number = ? ORDER BY {order}"),
                [n],
            )
        };
        Ok(RoundReplay {
            schema: 1,
            meta: db::rows(con, "SELECT * FROM replay_meta", [])?.remove(0),
            minimap: db::rows(con, "SELECT * FROM replay_transform", [])?.pop(),
            round,
            players: db::rows(con, "SELECT player_state, team, agent_id, agent_en, agent_zh FROM players ORDER BY player_state", [])?,
            frames: per_round("replay_frames", "t, player_state")?,
            utility: per_round("replay_utility", "util_seq")?,
            utility_active: per_round("replay_utility_active", "util_seq, on_t, off_t")?,
            utility_points: per_round("replay_utility_points", "util_seq, seq")?,
            kills: per_round("replay_kills", "t, killer NULLS LAST, victim NULLS LAST")?,
            shots: per_round("replay_shots", "t, player_state")?,
        })
    }
}
