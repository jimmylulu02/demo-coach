//! Input of the engine's schematics (TA-2a): the 7.5 not_done rounds of the three drawn principles, for both teams, and
//! the language-independent facts of those rounds from the guarded request layer. Both run during import, before
//! the exports and the intermediate tables go.
use super::{
    assessment::{self, SchematicMode, SchematicModes},
    dto::{self, InputError, Source, Team},
    items, string,
};
use demo_coach_engine::{
    report::MatchReport,
    schematics::{
        ArrivalFact, Candidate, EntryFact, ExecFact, KillFact, Kind, PlantFact, RetakeFact,
        RoundFacts, SceneInput, SceneSummary, Schematic, TeamScenes,
    },
    timeline::Timeline,
    Analysis, CancelToken, EngineError, ErrorKind,
};
use serde_json::Value;

const DRAWN: [(Kind, &str); 3] = [
    (Kind::Trade, "entry_trade_spacing"),
    (Kind::Retake, "retake_together"),
    (Kind::Exec, "exec_smoke_and_flash"),
];

/// Fill `team_schematics`. A match the request layer refuses by design (unsupported map, duplicate agent) has no
/// candidates: the import goes on, the table stays empty and the summary says why. Any other input error on a
/// supported replay is an engine bug that the coach request would hit later on the same data, so the import fails
/// with the existing analysis error instead of showing zero schematics (TA-2a fix round F2). Whether a map is
/// supported comes from the shipped reference and the catalog alone (`dto::supported`); a supported map whose import
/// lost its metadata is such a broken input, here or in the engine (fix round 2, F2b). Also returns the engine's round
/// timeline for the round replay step (TA-2b); None when the match has no scenes by design (unsupported map,
/// duplicate agent).
pub fn build_with_timeline(
    analysis: &mut Analysis,
    cancel: &CancelToken,
) -> Result<(SceneSummary, Option<Timeline>), EngineError> {
    #[cfg(test)]
    tests::sabotage_analysis(analysis);
    let input = match input(&analysis.report) {
        Ok(input) => input,
        Err(InputError::UnsupportedMap) => return Ok((SceneSummary::skipped("unsupported_map"), None)),
        Err(InputError::DuplicateAgent) => return Ok((SceneSummary::skipped("duplicate_agent"), None)),
        Err(_) => return Err(EngineError::new(ErrorKind::PipelineFailed, "scene input")),
    };
    #[cfg(test)]
    let input = tests::sabotage(input, cancel);
    analysis.build_schematics_with_timeline(&input, cancel)
}

/// `build_with_timeline` without the timeline (the TA-2a tests).
#[cfg(test)]
pub fn build(analysis: &mut Analysis, cancel: &CancelToken) -> Result<SceneSummary, EngineError> {
    build_with_timeline(analysis, cancel).map(|(summary, _)| summary)
}

/// Candidates and facts of both teams. They do not depend on the focus player or the language.
pub fn input(report: &MatchReport) -> Result<SceneInput, InputError> {
    input_with(report, None, "en")
}

fn input_with(
    report: &MatchReport,
    focus: Option<i64>,
    language: &str,
) -> Result<SceneInput, InputError> {
    Ok(SceneInput {
        rules_version: assessment::rules_version().to_owned(),
        teams: [Team::Blue, Team::Red]
            .into_iter()
            .map(|anchor| team(report, anchor, focus, language))
            .collect::<Result<_, _>>()?,
    })
}

fn team(
    report: &MatchReport,
    anchor: Team,
    focus: Option<i64>,
    language: &str,
) -> Result<TeamScenes, InputError> {
    // a focus belongs to the anchored team only
    let focus = focus.filter(|state| {
        report
            .scoreboard
            .players
            .iter()
            .any(|p| p["player_state"] == *state && p["team"] == anchor.name())
    });
    let data = dto::request_data(
        &mut [Source {
            report,
            anchor,
            focus,
        }],
        language,
    )?;
    let m = &data["matches"][0];
    let mut candidates = Vec::new();
    for (kind, id) in DRAWN {
        let principle = items(&data["catalog"])
            .iter()
            .find(|p| p["id"] == id)
            .ok_or(InputError::Data)?;
        candidates.extend(
            assessment::not_done_rounds(principle, m)
                .into_iter()
                .map(|round| Candidate {
                    principle: id.to_owned(),
                    kind,
                    round,
                }),
        );
    }
    let rounds = items(&m["rounds"])
        .iter()
        .filter(|r| candidates.iter().any(|c| r["r"] == c.round))
        .map(|r| round(r, anchor))
        .collect::<Result<_, _>>()?;
    Ok(TeamScenes {
        team: anchor.name().to_owned(),
        candidates,
        rounds,
    })
}

/// "us:Sage" -> "Red Sage": the engine's label, the same for both anchors.
fn label(value: &Value, anchor: Team) -> Result<Option<String>, InputError> {
    let Some(alias) = value.as_str() else {
        return Ok(None);
    };
    let (side, agent) = alias.split_once(':').ok_or(InputError::Data)?;
    let team = if side == "us" { anchor } else { anchor.other() };
    Ok(Some(format!("{} {agent}", team.name())))
}

fn text(value: &Value) -> Option<String> {
    value.as_str().map(str::to_owned)
}

fn round(r: &Value, anchor: Team) -> Result<RoundFacts, InputError> {
    let who = |v: &Value| label(v, anchor);
    let named = |v: &Value| who(v)?.ok_or(InputError::Data);
    let present = |v: &'_ Value| (!v.is_null()).then(|| v.clone());
    let kills = items(&r["kills"])
        .iter()
        .map(|k| {
            Ok(KillFact {
                t: string(&k["t"]).to_owned(),
                killer: who(&k["killer"])?,
                victim: named(&k["victim"])?,
                traded_3s: k["traded_3s"].as_bool(),
                mate_m: k["mate_m"].as_i64(),
            })
        })
        .collect::<Result<_, _>>()?;
    let exec = present(&r["exec"])
        .map(|e| {
            Ok(ExecFact {
                ours: e["team"] == "us",
                site: text(&e["site"]),
                clock: text(&e["clock"]),
                kinds: e["kinds"]
                    .as_array()
                    .map(|kinds| kinds.iter().filter_map(text).collect()),
                entry: present(&e["entry"])
                    .map(|entry| {
                        Ok(EntryFact {
                            who: who(&entry["who"])?,
                            clock: text(&entry["clock"]),
                        })
                    })
                    .transpose()?,
            })
        })
        .transpose()?;
    let retake = present(&r["retake"])
        .map(|rt| {
            Ok(RetakeFact {
                ours: rt["team"] == "us",
                anchors: rt["anchors"].as_i64(),
                anchor_players: items(&rt["anchor_players"])
                    .iter()
                    .map(named)
                    .collect::<Result<_, _>>()?,
                arrivals: items(&rt["arrivals"])
                    .iter()
                    .map(|a| {
                        Ok(ArrivalFact {
                            who: named(&a["who"])?,
                            t: string(&a["t"]).to_owned(),
                        })
                    })
                    .collect::<Result<_, _>>()?,
            })
        })
        .transpose()?;
    Ok(RoundFacts {
        round: r["r"].as_i64().ok_or(InputError::Data)?,
        side: string(&r["side"]).to_owned(),
        won: r["won"].as_bool(),
        result: text(&r["result"]),
        kills,
        exec,
        plant: present(&r["plant"]).map(|p| PlantFact {
            site: text(&p["site"]),
            clock: text(&p["clock"]),
        }),
        retake,
    })
}

/// The modes of one team's drawn schematics under a match alias, for `assess` (F3) and the Python entry point. A dropped
/// row is no schematic.
pub fn modes(rows: &[Schematic], team: Team, alias: &str) -> SchematicModes {
    rows.iter()
        .filter(|r| r.drawn() && r.team == team.name())
        .filter_map(|r| {
            let mode = match r.mode.as_deref()? {
                "position" => SchematicMode::Position,
                "timing" => SchematicMode::Timing,
                "actual" => SchematicMode::Actual,
                _ => return None,
            };
            Some(((r.principle.clone(), alias.to_owned(), r.round), mode))
        })
        .collect()
}

#[cfg(test)]
#[path = "scenes_tests.rs"]
pub(crate) mod tests;
