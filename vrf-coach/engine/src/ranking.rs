use crate::{
    db::{connection, rounded, rows, InterruptGuard},
    report::{PlayerRanking, RankingReport},
    AccountKey, Analysis, CancelToken, EngineError, ErrorKind, Result,
};
use duckdb::Connection;
use std::collections::HashSet;

pub struct Combined {
    con: Connection,
    seen: HashSet<String>,
}
impl Combined {
    pub fn new() -> Result<Self> {
        Ok(Self {
            con: connection()?,
            seen: HashSet::new(),
        })
    }
    pub fn append(&mut self, analysis: &Analysis) -> Result<()> {
        if self.seen.contains(&analysis.match_id) {
            return Err(EngineError::new(ErrorKind::DuplicateMatch, ""));
        }
        // Both input tables are copied transactionally and only through in-memory Arrow.
        self.con.execute_batch("BEGIN TRANSACTION")?;
        let result = append(&self.con, &analysis.con);
        if result.is_err() {
            let _ = self.con.execute_batch("ROLLBACK");
            return result;
        }
        self.con.execute_batch("COMMIT")?;
        self.seen.insert(analysis.match_id.clone());
        Ok(())
    }
    /// None returns every account under anonymous P1, P2... report-local aliases.
    /// A selected account is labelled `me`; AccountKey never implements Serialize/Debug.
    pub fn report(
        &self,
        player: Option<&AccountKey>,
        cancel: &CancelToken,
    ) -> Result<RankingReport> {
        if self.seen.is_empty() {
            return Err(EngineError::new(ErrorKind::InvalidInput, "no matches"));
        }
        let _guard = InterruptGuard::new(&self.con, cancel);
        cancel.check()?;
        let result = evaluate(&self.con, "combined")
            .and_then(|_| report(&self.con, "combined", player.map(|p| p.0.as_str())));
        cancel.check()?;
        result
    }
}
fn append(destination: &Connection, source: &Connection) -> Result<()> {
    for name in ["ranking_inputs", "ranking_events"] {
        let mut describe = source.prepare(&format!("DESCRIBE {name}"))?;
        let columns = describe
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let definition = columns
            .iter()
            .map(|(n, t)| format!("\"{}\" {t}", n.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(",");
        destination.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS {name}_all ({definition})"
        ))?;
        let mut query = source.prepare(&format!("SELECT * FROM {name}"))?;
        let mut appender = destination.appender(&format!("{name}_all"))?;
        for batch in query.query_arrow([])? {
            appender.append_record_batch(batch)?;
        }
        appender.flush()?;
    }
    Ok(())
}
pub(crate) fn evaluate(con: &Connection, scope: &str) -> Result<()> {
    con.execute_batch("CREATE OR REPLACE TABLE ranking_params(scope VARCHAR)")?;
    con.execute("INSERT INTO ranking_params VALUES (?)", [scope])?;
    con.execute_batch(crate::embedded::RANKING)?;
    Ok(())
}
pub(crate) fn match_ranking(con: &Connection) -> Result<RankingReport> {
    con.execute_batch("CREATE TABLE ranking_inputs_all AS SELECT * FROM ranking_inputs; CREATE TABLE ranking_events_all AS SELECT * FROM ranking_events;")?;
    evaluate(con, "match")?;
    report(con, "match", None)
}
fn report(con: &Connection, scope: &str, selected: Option<&str>) -> Result<RankingReport> {
    let players = rows(con, "SELECT player_key, min(label) AS label, min(match_id || ':' || player_state::VARCHAR) AS ordering FROM ranking_inputs_all WHERE (? IS NULL OR lower(player_key) = lower(?)) GROUP BY player_key ORDER BY label, ordering", [selected, selected])?;
    if selected.is_some() && players.is_empty() {
        return Err(EngineError::new(
            ErrorKind::InvalidInput,
            "selected player not in these matches",
        ));
    }
    let mut result = RankingReport {
        scope: scope.into(),
        ..Default::default()
    };
    for (index, player) in players.into_iter().enumerate() {
        let key = player["player_key"]
            .as_str()
            .ok_or_else(|| EngineError::new(ErrorKind::Corrupt, "missing player key"))?;
        let display = if scope == "match" {
            player["label"].as_str().unwrap_or("unknown").to_owned()
        } else if selected.is_some() {
            "me".into()
        } else {
            format!("P{}", index + 1)
        };
        let mut ranked = rows(con, "SELECT r.* EXCLUDE (player_key, label), s.min_n, s.better FROM ranked_problems r JOIN problem_scores s ON s.player_key = r.player_key AND s.scope = r.scope AND s.metric_id = r.primary_metric WHERE r.player_key = ? ORDER BY (r.kind = 'strength'), r.rank, r.family", [key])?;
        for r in &mut ranked {
            if scope == "combined" {
                r["trend"] = rows(con, "SELECT match_id, value, peer_median AS peer, n FROM _ranking_selected WHERE player_key = ? AND metric_id = ? AND value IS NOT NULL AND n > 0 AND peer_n >= 3 ORDER BY match_id", [key, r["primary_metric"].as_str().unwrap_or("")])?.into();
            }
        }
        let examples = rows(con, "SELECT e.* EXCLUDE (player_key, other_player), p.label AS other_player FROM problem_examples e LEFT JOIN (SELECT DISTINCT match_id, player_state, label FROM ranking_inputs_all) p ON p.match_id = e.match_id AND p.player_state = e.other_player WHERE e.player_key = ? ORDER BY e.family, e.value DESC NULLS LAST, e.match_id, e.time_ms, e.event_type, e.round_number, p.label NULLS LAST", [key])?;
        let excluded = rows(
            con,
            "SELECT excluded_match_ids FROM _ranking_players WHERE player_key = ?",
            [key],
        )?;
        let value = rounded(
            serde_json::json!({"ranked": ranked, "examples":examples, "excluded_match_ids": excluded[0]["excluded_match_ids"]}),
            2,
        );
        result
            .players
            .insert(display, serde_json::from_value::<PlayerRanking>(value)?);
    }
    Ok(result)
}
