//! TA-4 phase 2: what the App's local team assessment reads, from data the import already stores. Nothing is computed
//! here that the import does not already compute: the guarded coach request of each language (with its 7.5
//! aggregates), the TA-1 assessment over it (`assessment::assess` with the stored schematic modes), the language-free
//! `team_round_replay` rows the "回合复盘里看" links and part B read, and the retake times of the stored retake scripts
//! (the card's time budget line). The card sentences are built in the page (`app/src/teamwork-build.ts`), the way
//! `app/tests/assessment_proto.py` builds them (the Python reference of the parity tests).
//!
//! No account IDs (the request layer never has them) and no coordinates: rows keep their moments and the three view
//! fields a link needs; the schematic scripts give four times.
use super::{
    assessment::{self, SchematicModes},
    dto::{self, InputError, Source, Team},
    items, scenes, string,
};
use demo_coach_engine::{
    schematics::{Schematic, Schematics},
    timeline::StoredRows,
    Analysis,
};
use serde_json::{json, Map, Value};

pub const LANGS: [&str; 2] = ["zh-CN", "en"];

/// One match of a perspective: the analysis, the team the assessment is about, and the focus player (the local
/// account's player state when that player is on this team).
pub struct Pick<'a> {
    pub id: &'a str,
    pub analysis: &'a Analysis,
    pub team: Team,
    pub focus: Option<i64>,
}

fn status(err: InputError) -> Result<&'static str, InputError> {
    match err {
        InputError::UnsupportedMap => Ok("unsupported_map"),
        InputError::DuplicateAgent => Ok("duplicate_agent"),
        other => Err(other),
    }
}

fn schematic_rows(a: &Analysis) -> Vec<Schematic> {
    match a.schematics() {
        Ok(Schematics::Rows(rows)) => rows,
        _ => Vec::new(),
    }
}

/// The assessment of 1-5 matches (one perspective). `M1…` follow the request's order (newest first, as the request
/// layer sorts them); one match is scope `M1`, more are scope `all` plus each alias on its own (the merged report's
/// per-match split). Unsupported map / duplicate agent give the one-line status instead.
pub fn perspective(picks: &[Pick<'_>], accounts: &[String]) -> Result<Value, InputError> {
    let mut out = Map::new();
    let mut reqs = Map::new();
    let mut aliases = Vec::new();
    for lang in LANGS {
        let mut sources: Vec<Source<'_>> = picks
            .iter()
            .map(|p| Source {
                report: &p.analysis.report,
                anchor: p.team,
                focus: p.focus,
            })
            .collect();
        let request = match dto::build(&mut sources, lang, accounts) {
            Ok(request) => request,
            Err(err) => {
                out.insert("status".into(), json!(status(err)?));
                return Ok(Value::Object(out));
            }
        };
        if aliases.is_empty() {
            // the request layer sorted the sources: M1 is the first of them
            for (i, s) in sources.iter().enumerate() {
                let pick = picks
                    .iter()
                    .find(|p| std::ptr::eq(&p.analysis.report, s.report))
                    .ok_or(InputError::Data)?;
                aliases.push((format!("M{}", i + 1), pick));
            }
        }
        reqs.insert(lang.into(), request.data);
    }
    let mut modes = SchematicModes::new();
    for (alias, pick) in &aliases {
        modes.extend(scenes::modes(&schematic_rows(pick.analysis), pick.team, alias));
    }
    let scope = if picks.len() == 1 { "M1" } else { "all" };
    let mut res = Map::new();
    let mut per_alias = Map::new();
    for lang in LANGS {
        let request = &reqs[lang];
        res.insert(lang.into(), json!(assessment::assess(request, scope, &modes)?));
        if picks.len() > 1 {
            let mut each = Map::new();
            for (alias, _) in &aliases {
                each.insert(alias.clone(), json!(assessment::assess(request, alias, &modes)?));
            }
            per_alias.insert(lang.into(), Value::Object(each));
        }
    }
    out.insert("status".into(), json!("ok"));
    out.insert(
        "aliases".into(),
        json!(aliases
            .iter()
            .map(|(a, p)| json!([a, p.id, p.team.name()]))
            .collect::<Vec<_>>()),
    );
    out.insert("req".into(), Value::Object(reqs));
    out.insert("res".into(), Value::Object(res));
    if picks.len() > 1 {
        out.insert("alias_res".into(), Value::Object(per_alias));
    }
    Ok(Value::Object(out))
}

/// A stored round replay row reduced to what the page reads: read state, the round clocks, the moments (ids, kinds,
/// times, actor labels, facts, merged children) and per view its principle, state and anchor.
fn slim_row(row: &Value) -> Value {
    let views = items(&row["views"])
        .iter()
        .map(|v| json!({"p": v["p"], "st": v["st"], "anchor": v["anchor"]}))
        .collect::<Vec<_>>();
    json!({"r": row["r"], "state": row["state"], "clk": row["clk"], "moments": row["moments"], "views": views})
}

/// The match-level data of the page: both teams' rows and the retake times of the stored retake scripts.
pub fn match_data(a: &Analysis) -> Value {
    let mut rows = Map::new();
    let mut budget = Map::new();
    let schematics = schematic_rows(a);
    for team in [Team::Red, Team::Blue] {
        let name = team.name();
        let list = match a.round_replay_rows(name) {
            Ok(StoredRows::Rows(stored)) => stored
                .iter()
                .filter_map(|s| s.json.as_deref())
                .filter_map(|j| serde_json::from_str::<Value>(j).ok())
                .map(|row| slim_row(&row))
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        };
        rows.insert(name.into(), json!(list));
        let mut times = Map::new();
        for s in schematics
            .iter()
            .filter(|s| s.drawn() && s.team == name && s.principle == "retake_together")
        {
            if let Some(b) = retake_times(&s.script) {
                times.insert(s.round.to_string(), b);
            }
        }
        budget.insert(name.into(), Value::Object(times));
    }
    json!({"rows": rows, "budget": budget})
}

/// The retake card's time budget (TA-3f `retake_budget`): the simulated "go" and "together" moments and the actual
/// plant. Times only; None when the script has no simulation.
fn retake_times(script: &Value) -> Option<Value> {
    let find = |list: &Value, kind: &str| items(list).iter().find(|m| string(&m["kind"]) == kind).cloned();
    let sim = &script["sim"];
    if sim.is_null() {
        return None;
    }
    let go = find(&sim["moments"], "go")?;
    let together = find(&sim["moments"], "together")?;
    let plant = find(&script["actual"]["moments"], "plant")?;
    Some(json!({
        "go": go["t"], "plant": plant["t"],
        "transit_ms": together["f"]["transit_ms"], "spare_ms": together["f"]["spare_ms"]
    }))
}

/// The whole answer of the `team_assessment` command: one match gives both teams' perspectives, 2-5 matches give the
/// merged perspective of the chosen teams. `matches` holds the rows and retake times of every match.
pub fn answer(picks: &[Pick<'_>], accounts: &[String], single_teams: bool) -> Result<Value, InputError> {
    let mut views = Vec::new();
    if single_teams {
        let p = picks.first().ok_or(InputError::Selection)?;
        for team in [Team::Red, Team::Blue] {
            let focus = p.focus.filter(|state| {
                p.analysis
                    .report
                    .scoreboard
                    .players
                    .iter()
                    .any(|pl| pl["player_state"] == *state && pl["team"] == team.name())
            });
            let one = Pick { id: p.id, analysis: p.analysis, team, focus };
            let mut v = perspective(&[one], accounts)?;
            v["team"] = json!(team.name());
            views.push(v);
        }
    } else {
        views.push(perspective(picks, accounts)?);
    }
    let mut matches = Map::new();
    for p in picks {
        matches.insert(p.id.to_owned(), match_data(p.analysis));
    }
    Ok(json!({"v": 1, "views": views, "matches": matches}))
}

/// TA-4 phase 3: the stored static schematics of one team for the report export (TEAM_ASSESSMENT 3.7, 3.8;
/// NAV_EXPORT_SPEC 3). Only `drawn` rows, only the fields the static picture needs (round, principle, kind, mode,
/// coverage, elements, near), plus the map and its minimap calibration (`x_multiplier`: metres to map units). Nothing
/// is computed here and nothing changes in the store. The element coordinates are the user's own data: the page draws
/// them into the user's own export file and keeps them in memory only; players are "team + agent" labels, never
/// accounts. `state`: `ok`, or `old` when the table is missing or has a layout this build does not know (re-import).
pub fn schematics(a: &Analysis, team: Team) -> Value {
    let map = a.report.scoreboard.match_info["map_codename"].clone();
    let rows = match a.schematics() {
        Ok(Schematics::Rows(rows)) => rows,
        _ => return json!({"state": "old", "map": map, "x_multiplier": null, "rows": []}),
    };
    let x_multiplier = a
        .connection()
        .query_row("SELECT x_multiplier FROM replay_transform", [], |r| r.get::<_, Option<f64>>(0))
        .ok()
        .flatten();
    let drawn = rows
        .iter()
        .filter(|s| s.drawn() && s.team == team.name())
        .map(|s| {
            json!({
                "round": s.round, "principle": s.principle, "kind": s.kind, "mode": s.mode,
                "coverage": s.coverage, "elements": s.elements, "near": s.near
            })
        })
        .collect::<Vec<_>>();
    json!({"state": "ok", "map": map, "x_multiplier": x_multiplier, "rows": drawn})
}

/// TA-4 fix 2 (Review 2, block 2): keep only the rows the export asked for, by key `"<round>:<principle>"` (the card's
/// lead round and its own principle, `export-schematics.tsx` `exportKeys`), before the answer is serialised to the
/// page. Rows no exported card draws (a team's other rounds and principles) never leave the native side.
pub fn requested(mut answer: Value, keys: &[String]) -> Value {
    let keys: std::collections::HashSet<&str> = keys.iter().map(String::as_str).collect();
    if let Some(rows) = answer.get_mut("rows").and_then(Value::as_array_mut) {
        rows.retain(|r| {
            let key = format!("{}:{}", r["round"], r["principle"].as_str().unwrap_or_default());
            r["round"].is_i64() && keys.contains(key.as_str())
        });
    }
    answer
}

#[cfg(test)]
#[path = "local_tests.rs"]
mod tests;
