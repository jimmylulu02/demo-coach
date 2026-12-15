//! TD-2 phase 3 (docs/TACTICS_LEVELS.md 5-7): the stored tactical detail level facts of one team, read back for the
//! page (`tactics_levels`). The version first, then the read states of the round replay (A.7), then every stored row
//! through the whitelist again (R10b: a failing row is `invalid` and never carried), then the Default level's picks
//! (R1) on the `bad` / `st` the round replay reader computes (`round_replay::reader::marks`, the same code), then the
//! whole response through the whitelist. The level setting (`tacticsDetail`) is never an input (S3).
use super::{
    dto::Team,
    round_replay::reader::{self, Mark},
};
use demo_coach_engine::{
    levels::{StoredLevels, LEVELS_V},
    Analysis, EngineError, ErrorKind,
};
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet},
};

#[cfg(test)]
mod tests;

fn state(team: &str, read: &str, reason: Option<&str>) -> Value {
    let mut out = json!({"version": LEVELS_V, "read": read, "team": team});
    if let Some(reason) = reason {
        out["reason"] = json!(reason);
    }
    out
}

/// The `tactics_levels` response of one team.
pub fn read(analysis: &Analysis, team: Team) -> Result<Value, EngineError> {
    let name = team.name();
    let rows = match analysis.levels_rows(name)? {
        StoredLevels::Missing => return Ok(state(name, "missing", Some("no_table"))),
        StoredLevels::Rows(rows) => rows,
    };
    // the version first, before any row is parsed
    if rows.iter().any(|x| x.v != Some(LEVELS_V)) {
        return Ok(state(name, "old_version", None));
    }
    if rows.is_empty() {
        return Ok(match analysis.levels_supported() {
            Some(false) => state(name, "unsupported_map", None),
            _ => state(name, "missing", Some("no_rows")),
        });
    }
    let validator = analysis.levels_validator()?;
    let mut per: BTreeMap<i64, usize> = BTreeMap::new();
    for x in &rows {
        *per.entry(x.round).or_default() += 1;
    }
    let (mut matchrow, mut rounds, mut invalid) = (Value::Null, Vec::new(), Vec::new());
    for stored in rows {
        let r = stored.round;
        if per[&r] > 1 {
            // two rows for one round: neither is trusted (reported once)
            if per[&r] != usize::MAX {
                invalid.push(json!({"r": r}));
                per.insert(r, usize::MAX);
            }
            continue;
        }
        let row = stored.json.as_deref().and_then(|raw| {
            let v: Value = serde_json::from_str(raw).ok()?;
            let side = matches!(
                (r, v["side"].as_str()),
                (0, Some("match")) | (1.., Some("attack" | "defense"))
            );
            (side && v["r"] == json!(r) && validator.row(&v, raw).is_ok()).then_some(v)
        });
        match row {
            Some(v) if r == 0 => matchrow = v,
            Some(v) => rounds.push(v),
            None => invalid.push(json!({"r": r})),
        }
    }
    let picks = reader::marks(analysis, team)?.map(|m| pick_rounds(&m).json());
    let out = json!({
        "version": LEVELS_V, "read": "ok", "team": name, "map": analysis.levels_map(), "match": matchrow,
        "rounds": rounds, "invalid": invalid, "picks": picks,
    });
    let raw = serde_json::to_string(&out).map_err(|_| failed("tactics_levels response"))?;
    validator
        .response(&out, &raw)
        .map_err(|e| failed(&format!("tactics_levels whitelist: {e}")))?;
    Ok(out)
}

fn failed(what: &str) -> EngineError {
    EngineError::new(ErrorKind::PipelineFailed, what)
}

// ---- the Default level's important rounds (R1; TD-0-plan 2.4 + the user's pistol decision) -------------------------
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Picks {
    pub cap: usize,
    /// (round, why) by round.
    pub rounds: Vec<(i64, Vec<&'static str>)>,
    /// Every pick is on one side (reported).
    pub one_side: bool,
}

impl Picks {
    fn json(&self) -> Value {
        json!({
            "cap": self.cap, "one_side": self.one_side,
            "rounds": self.rounds.iter().map(|(r, why)| json!({"r": r, "why": why})).collect::<Vec<_>>(),
        })
    }
}

/// Round 1 and the first regulation round (1-24) whose side differs from round 1's (the second half's pistol).
/// Overtime rounds are never pistols; a match that ends before the switch has one. The side of a round whose row is
/// broken still counts (the round was played; only its replay row is unreadable).
pub(crate) fn pistols(marks: &[Mark]) -> BTreeSet<i64> {
    let mut all: Vec<&Mark> = marks.iter().filter(|m| !m.side.is_empty()).collect();
    all.sort_by_key(|m| m.r);
    let Some(first) = all.iter().find(|m| m.r == 1).or(all.first()).copied() else {
        return BTreeSet::new();
    };
    let mut out = BTreeSet::from([first.r]);
    if let Some(sw) = all.iter().find(|m| m.r > first.r && m.r <= 24 && m.side != first.side) {
        out.insert(sw.r);
    }
    out
}

/// docs/TACTICS_LEVELS.md 5. Candidates = played rounds with `bad >= 2`, a simulated view or a pistol; sorted by
/// (bad desc, simulated first, lost first, round); cap `max(4, min(8, ceil(rounds / 3)))`, each side at most
/// `ceil(cap / 2)` with a short side's places going to the other; fewer than 3 -> fill. Then every played pistol not
/// picked is added and the lowest-ranked non-pistol picks are dropped until the cap holds (fills rank lowest).
pub(crate) fn pick_rounds(marks: &[Mark]) -> Picks {
    let played: Vec<&Mark> = marks.iter().filter(|m| m.played).collect();
    let cap = 4.max(8.min(played.len().div_ceil(3)));
    let half = cap.div_ceil(2);
    let pist = pistols(marks);
    let key = |m: &Mark| (Reverse(m.bad), !m.sim, m.won, m.r);
    let mut cand: Vec<(&Mark, Vec<&'static str>)> = played
        .iter()
        .filter_map(|&m| {
            let mut why = Vec::new();
            if pist.contains(&m.r) {
                why.push("pistol");
            }
            if m.bad >= 2 {
                why.push("bad");
            }
            if m.sim {
                why.push("sim");
            }
            (!why.is_empty()).then_some((m, why))
        })
        .collect();
    cand.sort_by_key(|c| key(c.0));
    // (mark, why, is a fill)
    let mut taken: Vec<(&Mark, Vec<&'static str>, bool)> = Vec::new();
    let mut side_n: BTreeMap<&str, usize> = BTreeMap::new();
    let mut skipped = Vec::new();
    for (m, why) in &cand {
        if taken.len() >= cap {
            break;
        }
        let n = side_n.entry(m.side.as_str()).or_default();
        if *n < half {
            *n += 1;
            taken.push((m, why.clone(), false));
        } else {
            skipped.push((m, why.clone()));
        }
    }
    for (m, why) in skipped {
        if taken.len() >= cap {
            break;
        }
        taken.push((m, why, false));
    }
    if taken.len() < 3 {
        let got: BTreeSet<i64> = taken.iter().map(|t| t.0.r).collect();
        let mut rest: Vec<&Mark> = played.iter().copied().filter(|m| !got.contains(&m.r)).collect();
        rest.sort_by_key(|m| (Reverse(m.bad), m.won, m.r));
        let need = 3 - taken.len();
        for m in rest.into_iter().take(need) {
            taken.push((m, vec!["fill"], true));
        }
    }
    // the user's decision (2026-12-05): every played pistol, then the cap by dropping the lowest-ranked non-pistols
    for (m, why) in &cand {
        if pist.contains(&m.r) && !taken.iter().any(|t| t.0.r == m.r) {
            taken.push((m, why.clone(), false));
        }
    }
    while taken.len() > cap {
        let Some(worst) = taken
            .iter()
            .enumerate()
            .filter(|(_, t)| !pist.contains(&t.0.r))
            .max_by_key(|(_, t)| (t.2, key(t.0)))
            .map(|(i, _)| i)
        else {
            break;
        };
        taken.remove(worst);
    }
    let sides: BTreeSet<&str> = taken.iter().map(|t| t.0.side.as_str()).collect();
    let mut rounds: Vec<(i64, Vec<&'static str>)> = taken.into_iter().map(|t| (t.0.r, t.1)).collect();
    rounds.sort_by_key(|x| x.0);
    Picks { cap, rounds, one_side: sides.len() < 2 }
}
