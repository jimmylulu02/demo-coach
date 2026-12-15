//! The per-round dual replay (TA-2b; docs/ROUND_REPLAY.md). At import, after the TA-2a scenes and before the exports
//! and the intermediate tables go, this builds one `team_round_replay` row per (team, round) from the engine's round
//! timeline and the guarded coach request of that team, and the engine writes them in one transaction. The reader
//! (`reader`) turns the stored rows into the page's team response. Reference: research/ai2/round_replay_proto.py.
mod choice;
mod moments;
pub(crate) mod reader;
mod row;
mod view;

#[cfg(test)]
mod fixtures;
#[cfg(test)]
mod synthetic;
#[cfg(test)]
pub(crate) mod tests;

use super::{
    assessment::{self, SchematicModes},
    dto::{self, InputError, Source, Team},
    facts, items, string,
};
use choice::TeamInputs;
use demo_coach_engine::{
    report::MatchReport,
    schematics::Kind,
    timeline::{ReplayRow, Timeline},
    Analysis, CancelToken, EngineError, ErrorKind,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const DRAWN: [(Kind, &str); 3] = [
    (Kind::Trade, "entry_trade_spacing"),
    (Kind::Retake, "retake_together"),
    (Kind::Exec, "exec_smoke_and_flash"),
];

fn failed(what: &str) -> EngineError {
    EngineError::new(ErrorKind::PipelineFailed, what)
}

/// One team's rows, with what the survey reads.
pub(crate) struct TeamRows {
    pub team: &'static str,
    pub rows: Vec<RowOut>,
}

/// One round's row, with what the survey tests read besides it (`views`, `capped_kinds`, `rejected`).
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct RowOut {
    pub r: i64,
    pub row: Value,
    pub views: Vec<(String, &'static str, Option<&'static str>, Option<String>)>,
    pub capped_kinds: Vec<&'static str>,
    pub rejected: usize,
    pub checks: Vec<(&'static str, demo_coach_engine::timeline::Class, bool)>,
    pub shown: Vec<(String, &'static str, i64)>,
    /// The TA-1 bad principles of the round.
    pub bad: Vec<String>,
}

/// The guarded request of one team as the rows read it: English, no focus player (the fields the rows use do not
/// depend on either), with its aggregates.
fn request(report: &MatchReport, anchor: Team) -> Result<Value, InputError> {
    let mut data = dto::request_data(&mut [Source { report, anchor, focus: None }], "en")?;
    data["aggregates"] = facts::aggregates(&data).into();
    Ok(data)
}

/// One team's guarded request and M1 assessment, as the rows read them.
pub(crate) struct TeamCtx {
    pub team: &'static str,
    pub data: Value,
    items: Vec<(String, Value)>,
    catalog: Vec<String>,
    assessed: BTreeSet<i64>,
    ta2a: BTreeSet<(&'static str, i64)>,
    bad: BTreeMap<i64, Vec<String>>,
}

impl TeamCtx {
    /// `Ok(None)`: the request layer refuses the match by design (no rows).
    pub(crate) fn new(report: &MatchReport, anchor: Team) -> Result<Option<Self>, EngineError> {
        let data = match request(report, anchor) {
            Ok(data) => data,
            Err(InputError::UnsupportedMap | InputError::DuplicateAgent) => return Ok(None),
            Err(_) => return Err(failed("round replay input")),
        };
        let m = &data["matches"][0];
        let alias = string(&m["match"]).to_owned();
        let assessment = assessment::assess(&data, &alias, &SchematicModes::default())
            .map_err(|_| failed("round replay assessment"))?;
        let assessment = serde_json::to_value(&assessment).map_err(|_| failed("round replay assessment"))?;
        let mut bad: BTreeMap<i64, Vec<String>> = BTreeMap::new();
        let mut item_rows = Vec::new();
        for it in items(&assessment["items"]) {
            let pid = string(&it["principle"]).to_owned();
            for unit in items(&it["bad_units"]) {
                if let Some(r) = unit[1].as_i64() {
                    bad.entry(r).or_default().push(pid.clone());
                }
            }
            item_rows.push((pid, it.clone()));
        }
        let catalog = items(&data["catalog"]);
        let mut assessed = BTreeSet::new();
        for p in catalog.iter().filter(|p| p["min_evidence"]["unit"] != "matches") {
            assessed.extend(assessment::judged_rounds(p, m));
        }
        let mut ta2a = BTreeSet::new();
        for (kind, pid) in DRAWN {
            let p = catalog.iter().find(|p| p["id"] == pid).ok_or_else(|| failed("round replay catalog"))?;
            ta2a.extend(assessment::not_done_rounds(p, m).into_iter().map(|r| (kind.name(), r)));
        }
        let catalog = catalog.iter().map(|p| string(&p["id"]).to_owned()).collect();
        Ok(Some(Self { team: anchor.name(), data, items: item_rows, catalog, assessed, ta2a, bad }))
    }

    /// The team's coach DTO rounds, by round.
    pub(crate) fn rounds(&self) -> Vec<&Value> {
        let mut rounds: Vec<&Value> = items(&self.data["matches"][0]["rounds"]).iter().collect();
        rounds.sort_by_key(|x| x["r"].as_i64());
        rounds
    }

    #[cfg(test)]
    pub(crate) fn dto(&self, r: i64) -> Option<&Value> {
        items(&self.data["matches"][0]["rounds"]).iter().find(|x| x["r"] == r)
    }

    /// The TA-1 bad principles of a round.
    pub(crate) fn bad(&self, r: i64) -> Vec<String> {
        self.bad.get(&r).cloned().unwrap_or_default()
    }

    fn inputs<'a>(&'a self, timeline: &'a Timeline) -> TeamInputs<'a> {
        TeamInputs { timeline, items: &self.items, catalog: &self.catalog, ta2a: &self.ta2a }
    }

    /// One round's row from a timeline and that round's DTO block.
    pub(crate) fn row(&self, timeline: &Timeline, dto: &Value) -> Result<RowOut, EngineError> {
        let r = dto["r"].as_i64().ok_or_else(|| failed("round replay round"))?;
        let tl = timeline.round(r).ok_or_else(|| failed("round replay timeline"))?;
        let bad = self.bad(r);
        let b = row::build(self.team, tl, dto, &bad, &self.inputs(timeline), self.assessed.contains(&r));
        Ok(RowOut {
            r,
            row: b.row,
            views: b.views,
            capped_kinds: b.capped_kinds,
            rejected: b.rejected,
            checks: b.checks,
            shown: b.shown,
            bad,
        })
    }
}

/// Every row of one team. `Ok(None)`: the request layer refuses the match by design (no rows).
pub(crate) fn team_rows(
    report: &MatchReport,
    timeline: &Timeline,
    anchor: Team,
) -> Result<Option<TeamRows>, EngineError> {
    let Some(ctx) = TeamCtx::new(report, anchor)? else {
        return Ok(None);
    };
    let rows = ctx.rounds().into_iter().map(|dto| ctx.row(timeline, dto)).collect::<Result<_, _>>()?;
    Ok(Some(TeamRows { team: ctx.team, rows }))
}

/// Both teams' rows (Red, then Blue). Empty when the match has no timeline (unsupported map) or the request layer
/// refuses it.
pub(crate) fn all_rows(report: &MatchReport, timeline: Option<&Timeline>) -> Result<Vec<TeamRows>, EngineError> {
    let Some(timeline) = timeline else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for anchor in [Team::Red, Team::Blue] {
        match team_rows(report, timeline, anchor)? {
            Some(t) => out.push(t),
            None => return Ok(Vec::new()),
        }
    }
    Ok(out)
}

/// The import step: build every row and write them in one transaction. Any failure fails the import and leaves no
/// partial rows.
#[cfg(test)]
pub(crate) type Fault = fn(&mut Analysis, &mut Vec<ReplayRow>, &CancelToken) -> Result<(), EngineError>;
#[cfg(test)]
thread_local! {
    /// Lifecycle tests break the next round replay step on their own thread (`Service::run` works on it).
    pub(crate) static FAULT: std::cell::Cell<Option<Fault>> = const { std::cell::Cell::new(None) };
}

pub fn build(analysis: &mut Analysis, timeline: Option<&Timeline>, cancel: &CancelToken) -> Result<(), EngineError> {
    cancel.check()?;
    #[allow(unused_mut)]
    let mut rows: Vec<ReplayRow> = all_rows(&analysis.report, timeline)?
        .into_iter()
        .flat_map(|t| {
            t.rows.into_iter().map(move |x| ReplayRow {
                team: t.team.to_owned(),
                round: x.r,
                row: x.row,
            })
        })
        .collect();
    #[cfg(test)]
    if let Some(fault) = FAULT.take() {
        fault(analysis, &mut rows, cancel)?;
    }
    analysis.write_round_replay(&rows, cancel)
}
