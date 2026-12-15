//! Test support for the TA-2b real-data fixtures (docs/ROUND_REPLAY.md G.2, acceptance item 8): the round timeline
//! recomputed, end to end, after one side of one round's loaded inputs was changed. The import never calls this; the
//! app's fixture tests do, then run the changed timeline through the pane choice and the row. Reference:
//! research/ai2/round_replay_proto.py `RealFixtures` (its `inp` fields are named next to each variant).
use super::{registry::frame_at, result_key, Timeline};
use crate::schematics::{
    self,
    data::{Data, Departure, Frame, Lethal, ReplayKill, Round, TacticPos, Utility},
    SceneInput,
};
use crate::{error::ErrorKind, Analysis, CancelToken, EngineError, Result};

/// One change to one round's loaded inputs.
#[doc(hidden)]
#[derive(Clone, Debug)]
pub enum Tamper {
    /// `kills[].traded` (K5 engine side).
    KillTraded { id: i64, traded: bool },
    /// `kills[].trade_kill` (K6 engine side).
    KillTradeKill { id: i64, trade_kill: bool },
    /// `kills[].time_ms` (K1w / K1 engine side).
    KillTime { id: i64, t: i64 },
    /// `kills[].victim_teammates_alive` += delta (K9 engine side).
    KillMatesAlive { id: i64, delta: i64 },
    /// Drop every kill of this victim.
    DropKillsOf { victim: i64 },
    /// `witness` += (t, damager, victim): a lethal damage RPC (K5 independent side).
    AddLethal { t: i64, damager: i64, victim: i64 },
    /// `witness` minus every (damager, victim) RPC (K1w / K6 independent side).
    DropLethal { damager: i64, victim: i64 },
    /// `frames[ps] = []`.
    ClearFrames { ps: Vec<i64> },
    /// `frames[ps]` without t0 <= t <= t1.
    DropFramesIn { ps: i64, t0: i64, t1: i64 },
    /// The first frame (players in ps order) with t < f.t <= t + within gets its alive flag flipped (K9).
    FlipFrameAfter { t: i64, within: i64 },
    /// `frames[to]` = for each (src_t, dst_t), `from`'s frame at src_t (latest alive with a position, <= 200 ms old)
    /// moved to dst_t, alive.
    CopyFrames { from: i64, to: i64, at: Vec<(i64, i64)> },
    /// `spans` of ps = one span (round start, round end + 1000).
    WholeRoundSpan { ps: i64 },
    /// `exec[team].site` = the first other lane of the map.
    ExecSiteOther { team: String },
    /// `exec[team].entry_ms` += ms.
    EntryShift { team: String, ms: i64 },
    /// `plant_site` = the first other lane of the map.
    PlantSiteOther,
    /// `plant_replay` += ms.
    PlantShift { ms: i64 },
    /// `spike` += (name, t).
    AddSpike { name: String, t: i64 },
    /// `defuse_ms` += ms.
    DefuseShift { ms: i64 },
    /// `result`: a time-out becomes an elimination, anything else a time-out.
    ResultFlip,
    /// `result_ms` += ms.
    ResultShift { ms: i64 },
    /// `empty15[team]`.
    Empty15 { team: String, lanes: Option<Vec<String>> },
    /// `retake[team].anchor_players`.
    Anchors { team: String, players: Vec<String> },
    /// `left[(defender, left)].attackers_seen`.
    DepartureSeen { defender: String, left: i64, seen: i64 },
    /// `left` += a departure.
    AddDeparture {
        team: String,
        defender: String,
        from: Option<String>,
        to: Option<String>,
        left: i64,
        arrived: i64,
        seen: i64,
    },
    /// `tpos = []`.
    ClearTacticPos,
    /// `tpos` += (t, ps, lane).
    AddTacticPos { t: i64, ps: i64, lane: String },
    /// `util` minus these sequence numbers (the replay stream side).
    DropUtility { seqs: Vec<i64> },
    /// `tutil` minus the tactical records that witness these stream rows (the tactical side).
    DropUtilityWitness { seqs: Vec<i64> },
    /// `util` += a record at the plant position (the stream only).
    AddUtility { seq: i64, t: i64, ps: i64, kind: String, lane: String },
    /// `replay_kills` += a copy of the (t, killer, victim) row (ruling 7).
    DuplicateReplayKill { t: i64, killer: i64, victim: i64 },
}

fn missing(what: &str) -> EngineError {
    EngineError::new(ErrorKind::InvalidInput, format!("tamper: {what}"))
}

fn other_lane(lanes: &[String], now: Option<&str>) -> Result<String> {
    lanes
        .iter()
        .find(|l| Some(l.as_str()) != now)
        .cloned()
        .ok_or_else(|| missing("no other lane"))
}

fn apply(rd: &mut Round, lanes: &[String], change: &Tamper) -> Result<()> {
    let kill = |rd: &mut Round, id: i64| -> Result<usize> {
        rd.kill_events
            .iter()
            .position(|k| k.id == id)
            .ok_or_else(|| missing("no such kill"))
    };
    match change {
        Tamper::KillTraded { id, traded } => {
            let i = kill(rd, *id)?;
            rd.kill_events[i].traded = *traded;
        }
        Tamper::KillTradeKill { id, trade_kill } => {
            let i = kill(rd, *id)?;
            rd.kill_events[i].trade_kill = *trade_kill;
        }
        Tamper::KillTime { id, t } => {
            let i = kill(rd, *id)?;
            rd.kill_events[i].t = *t;
            rd.kill_events.sort_by_key(|k| (k.t, k.id));
        }
        Tamper::KillMatesAlive { id, delta } => {
            let i = kill(rd, *id)?;
            let k = &mut rd.kill_events[i];
            k.victim_teammates_alive = Some(k.victim_teammates_alive.ok_or_else(|| missing("no count"))? + delta);
        }
        Tamper::DropKillsOf { victim } => rd.kill_events.retain(|k| k.victim != Some(*victim)),
        Tamper::AddLethal { t, damager, victim } => {
            rd.lethal.push(Lethal { t: *t, damager: Some(*damager), victim: Some(*victim) });
            rd.lethal.sort_by_key(|w| w.t);
        }
        Tamper::DropLethal { damager, victim } => {
            rd.lethal.retain(|w| !(w.damager == Some(*damager) && w.victim == Some(*victim)))
        }
        Tamper::ClearFrames { ps } => {
            for p in ps {
                rd.frames.insert(*p, Vec::new());
            }
        }
        Tamper::DropFramesIn { ps, t0, t1 } => {
            if let Some(f) = rd.frames.get_mut(ps) {
                f.retain(|f| !(*t0 <= f.t && f.t <= *t1));
            }
        }
        Tamper::FlipFrameAfter { t, within } => {
            let mut ps: Vec<i64> = rd.frames.keys().copied().collect();
            ps.sort_unstable();
            let hit = ps.into_iter().find_map(|p| {
                let n = rd.frames[&p].iter().position(|f| *t < f.t && f.t <= t + within)?;
                Some((p, n))
            });
            let (p, n) = hit.ok_or_else(|| missing("no frame to flip"))?;
            let f = &mut rd.frames.get_mut(&p).expect("player frames")[n];
            f.alive = !f.alive;
        }
        Tamper::CopyFrames { from, to, at } => {
            let mut out = Vec::new();
            for (src, dst) in at {
                let (_, uv) = frame_at(rd, *from, *src, 200).ok_or_else(|| missing("no frame to copy"))?;
                out.push(Frame { t: *dst, uv: Some(uv), alive: true });
            }
            out.sort_by_key(|f| f.t);
            rd.frames.insert(*to, out);
        }
        Tamper::WholeRoundSpan { ps } => {
            let span = (*ps, rd.start, rd.end + 1000);
            rd.spans.retain(|s| s.0 != *ps);
            rd.spans.push(span);
        }
        Tamper::ExecSiteOther { team } => {
            let ex = rd.exec.iter_mut().find(|e| &e.team == team).ok_or_else(|| missing("no execute"))?;
            ex.site = Some(other_lane(lanes, ex.site.as_deref())?);
        }
        Tamper::EntryShift { team, ms } => {
            let ex = rd.exec.iter_mut().find(|e| &e.team == team).ok_or_else(|| missing("no execute"))?;
            ex.entry_ms = Some(ex.entry_ms.ok_or_else(|| missing("no entry"))? + ms);
        }
        Tamper::PlantSiteOther => rd.plant_site = Some(other_lane(lanes, rd.plant_site.as_deref())?),
        Tamper::PlantShift { ms } => rd.plant_ms = Some(rd.plant_ms.ok_or_else(|| missing("no plant"))? + ms),
        Tamper::AddSpike { name, t } => rd.spike.push((name.clone(), *t)),
        Tamper::DefuseShift { ms } => rd.defuse = Some(rd.defuse.ok_or_else(|| missing("no defuse"))? + ms),
        Tamper::ResultFlip => {
            let to = if result_key(rd.result.as_deref()) != "time" { "time_expired" } else { "elimination" };
            rd.result = Some(to.into());
        }
        Tamper::ResultShift { ms } => rd.result_ms = Some(rd.result_ms.unwrap_or(0) + ms),
        Tamper::Empty15 { team, lanes } => {
            rd.empty15.retain(|x| &x.0 != team);
            rd.empty15.push((team.clone(), lanes.clone()));
        }
        Tamper::Anchors { team, players } => {
            let rt = rd.retake.iter_mut().find(|x| &x.team == team).ok_or_else(|| missing("no retake"))?;
            rt.anchor_players = players.clone();
        }
        Tamper::DepartureSeen { defender, left, seen } => {
            let d = rd
                .departures
                .iter_mut()
                .find(|d| &d.defender == defender && d.left == *left)
                .ok_or_else(|| missing("no departure"))?;
            d.seen = Some(*seen);
        }
        Tamper::AddDeparture { team, defender, from, to, left, arrived, seen } => rd.departures.push(Departure {
            team: team.clone(),
            defender: defender.clone(),
            from: from.clone(),
            to: to.clone(),
            left: *left,
            arrived: *arrived,
            seen: Some(*seen),
            util: false,
        }),
        Tamper::ClearTacticPos => rd.tactic_pos.clear(),
        Tamper::AddTacticPos { t, ps, lane } => {
            rd.tactic_pos.push(TacticPos { ps: *ps, t: *t, xy: None, lane: Some(lane.clone()), zone: None });
            rd.tactic_pos.sort_by_key(|p| p.t);
        }
        Tamper::DropUtility { seqs } => rd.utility.retain(|u| !seqs.contains(&u.seq)),
        Tamper::DropUtilityWitness { seqs } => {
            let keys: Vec<_> = rd
                .utility
                .iter()
                .filter(|u| seqs.contains(&u.seq))
                .map(|u| (u.ps, u.t, u.kind.clone(), u.lane.clone()))
                .collect();
            rd.tactic_utility.retain(|x| !keys.iter().any(|k| x.same_record(k.0, k.1, &k.2, k.3.as_deref())));
        }
        Tamper::DuplicateReplayKill { t, killer, victim } => {
            let k = rd
                .replay_kills
                .iter()
                .find(|k| k.t == *t && k.killer == Some(*killer) && k.victim == Some(*victim))
                .ok_or_else(|| missing("no replay kill"))?;
            let copy = ReplayKill { t: k.t, killer: k.killer, victim: k.victim, killer_uv: k.killer_uv, victim_uv: k.victim_uv };
            rd.replay_kills.push(copy);
        }
        Tamper::AddUtility { seq, t, ps, kind, lane } => {
            rd.utility.push(Utility {
                seq: *seq,
                t: *t,
                ps: *ps,
                kind: kind.clone(),
                uv: rd.plant_uv,
                lane: Some(lane.clone()),
            });
            rd.utility.sort_by_key(|u| (u.t, u.seq));
        }
    }
    Ok(())
}

impl Analysis {
    /// The round timeline after `changes` to round `r`'s loaded inputs (one-based), recomputed end to end like the
    /// import's: Life, the registry, every TA-2a scene build and the rotate holds. Writes nothing. Needs the import
    /// tables, so it runs before `discard_export`. None for an unsupported map.
    #[doc(hidden)]
    pub fn timeline_tampered(
        &self,
        input: &SceneInput,
        r: i64,
        changes: &[Tamper],
        cancel: &CancelToken,
    ) -> Result<Option<Timeline>> {
        if !schematics::data::supported(&self.con)? {
            return Ok(None);
        }
        let mut data = Data::load(&self.con, input)?;
        let lanes = data.lanes();
        let rd = data.round_mut(r).ok_or_else(|| missing("no such round"))?;
        for change in changes {
            apply(rd, &lanes, change)?;
        }
        schematics::compute_from(&self.con, &data, input, cancel).map(|(_, _, timeline)| Some(timeline))
    }
}
