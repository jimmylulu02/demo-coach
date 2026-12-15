//! Life (docs/ROUND_REPLAY.md A.2): the replay's own alive-at-event projection of one round, shared by both teams.
use crate::schematics::data::{Player, Round};
use std::collections::BTreeMap;

/// The detector's default dead window (60_detector_base.sql `dead_until = death + 3000`): a span that starts exactly
/// this long after a death is the corpse's movement, not a revive, unless an ultimate explains it.
pub const NOT_REVIVE_GAP_MS: i64 = 3000;
/// Phoenix and KAY/O revive only under their own ultimate: one cast this long before the death keeps the span a revive.
pub const SELF_REVIVE_ULT_MS: i64 = 15_000;
/// Agents whose own ultimate, cast before the death, can bring them back.
const SELF_REVIVE_AGENTS: [&str; 2] = ["Phoenix", "KAY/O"];

/// Who is alive at a time t.
///
/// Deaths: every `kill_events` row of the round at or before the round end (enemy kills only: `kill_events` drops
/// suicides and team kills).
/// Revive: the next `player_alive_spans` span of the same player that starts after the death and at or before the
/// round end. Exception (LIFE-3s, LIFE-3i): a span that starts exactly 3,000 ms after the death (the detector's
/// default `dead_until`, no tolerance) is not a revive when neither the player nor a teammate Sage has a
/// `characterUltimateUsed` in [death, span start], and the player is not Phoenix or KAY/O with their own
/// `characterUltimateUsed` in the 15,000 ms before the death; the player stays dead until the next qualifying span.
/// Replay frames inside that span, within the round's window (to round end + 3 s), are dead with no position
/// (pipeline/sql/80_replay.sql `replay_not_revived`). Presence: a player counts only while a span covers t (a
/// disconnected player has none). Tie rule: at time t every death with t_death <= t is applied, then every revive
/// with start <= t, so a death and a revive at the same millisecond leave the player alive, and a player killed at
/// exactly t is dead at t. The detector's 50 ms grace is not used here; it appears only in the K9 projection-parity
/// row.
#[derive(Clone, Debug, Default)]
pub struct Life {
    team_of: Vec<(i64, String)>,
    spans: BTreeMap<i64, Vec<(i64, i64)>>,
    /// player -> sorted (t, 0 death | 1 revive)
    events: BTreeMap<i64, Vec<(i64, u8)>>,
}

impl Life {
    pub fn new(players: &[Player], round: &Round) -> Self {
        let (lo, end) = (round.start, round.end);
        let not_revive = |ps: i64, d: i64, a: i64| not_a_revive(players, &round.ults, ps, d, a);
        let mut spans: BTreeMap<i64, Vec<(i64, i64)>> = BTreeMap::new();
        for (ps, a, b) in &round.spans {
            spans.entry(*ps).or_default().push((*a, *b));
        }
        let mut events: BTreeMap<i64, Vec<(i64, u8)>> = BTreeMap::new();
        for k in round.kill_events.iter().filter(|k| !k.post_round) {
            if let Some(v) = k.victim.filter(|_| k.t <= end) {
                events.entry(v).or_default().push((k.t, 0));
            }
        }
        for (ps, list) in events.iter_mut() {
            let mut deaths: Vec<i64> = list.iter().map(|e| e.0).collect();
            deaths.sort_unstable();
            for &d in &deaths {
                let next = round
                    .spans
                    .iter()
                    .filter(|s| s.0 == *ps && d <= s.1 && s.1 <= end && s.1 >= lo && !not_revive(*ps, d, s.1))
                    .map(|s| s.1)
                    .min();
                if let Some(next) = next {
                    if !deaths.iter().any(|&d2| d < d2 && d2 < next) {
                        list.push((next, 1));
                    }
                }
            }
            list.sort_unstable();
            list.dedup();
        }
        Self {
            team_of: players.iter().map(|p| (p.ps, p.team.clone())).collect(),
            spans,
            events,
        }
    }

    pub fn alive_ps(&self, ps: i64, t: i64) -> bool {
        if !self
            .spans
            .get(&ps)
            .is_some_and(|s| s.iter().any(|(a, b)| *a <= t && t < *b))
        {
            return false;
        }
        let mut state = true;
        for (tt, kind) in self.events.get(&ps).map_or(&[][..], Vec::as_slice) {
            if *tt > t {
                break;
            }
            state = *kind == 1;
        }
        state
    }

    /// The alive players of a team at t, by player state.
    pub fn alive(&self, team: &str, t: i64) -> Vec<i64> {
        let mut out: Vec<i64> = self
            .team_of
            .iter()
            .filter(|(ps, tm)| tm == team && self.alive_ps(*ps, t))
            .map(|(ps, _)| *ps)
            .collect();
        out.sort_unstable();
        out
    }
}

/// The revive exception (LIFE-3i): the span of `ps` that starts at `start` after the death at `death` is not a revive.
/// `ults` are (player, time) `characterUltimateUsed` casts.
pub fn not_a_revive(players: &[Player], ults: &[(i64, i64)], ps: i64, death: i64, start: i64) -> bool {
    if start - death != NOT_REVIVE_GAP_MS {
        return false;
    }
    let Some(me) = players.iter().find(|p| p.ps == ps) else {
        return false;
    };
    let cast = |who: i64, from: i64, to: i64| ults.iter().any(|&(p, t)| p == who && from <= t && t <= to);
    // 2: the player's own ultimate, or a teammate Sage's, in [death, span start], both ends included
    let sage_mates = players
        .iter()
        .filter(|p| p.ps != ps && p.team == me.team && p.agent == "Sage");
    if cast(ps, death, start) || sage_mates.into_iter().any(|p| cast(p.ps, death, start)) {
        return false;
    }
    // 3: Phoenix or KAY/O with their own ultimate in the 15,000 ms before the death
    !(SELF_REVIVE_AGENTS.contains(&me.agent.as_str()) && cast(ps, death - SELF_REVIVE_ULT_MS, death - 1))
}
