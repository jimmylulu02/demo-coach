// POL-1: where a player's key moment is on a round's replay timeline. The key rounds and their times come from part B
// (`meParts`, teamwork-build.ts): `t` is the moment's time (ms, the same clock as the replay) — for a clutch the kill
// that left the player alone (TEAM_ASSESSMENT / ROUND_REPLAY K9), for a first kill / first death the first kill of the
// round (K1), for the last round of the match the round's end. Where the player is finally dead is not in part B: it is
// read from the replay itself with the replay's own Life projection (ROUND_REPLAY A.2, the side-by-side review's M2;
// in the App `actualState` in round-review.ts): a death is a `kills` row with the player as victim; a death is
// followed by a revive when the player has an alive frame after it, up to the round's end (`replay_frames.alive`
// already counts the LIFE-3s corpse spans as dead). A Sage revive is alive frames again after a gap, a Clove
// self-revive alive frames about a second after the death (DATA_NOTES "死后的移动数据").
//
// POL-1b fix 1: the last round's point comes from the replay's deaths (falls included: part B's kill events leave them
// out, `kills` here has them), and every clock these notes show is the plant-aware round time part B uses (round-clock.ts
// `roundTime`: the timer before the plant, `+N.N` after it).
import type { ReplayIndex } from "./replay-model";
import { roundTime } from "./round-clock";
import type { KeyRound } from "./teamwork-build";

/** A key moment placed on the timeline: a point (`end` null) or a segment; `start` null = no usable time (caption only).
 *  `k` is part B's key round; for a last round whose death part B does not count (a fall) it carries the replay's death
 *  clock in `died`, so the caption never says "survived" next to a death marker. */
export type KeySpan = {
  k: KeyRound;
  start: number | null;
  end: number | null;
  /** Segments only: how the segment ends (the player's final death, or the round's end). */
  endBy?: "death" | "end";
  /** Clutch and last round: the player's deaths that a revive undid (a clutch band stays one piece; the caption says so). */
  revived?: number[];
};

/** The seconds shown before the first key moment when a key round opens (POL-1 lead-in). */
export const KEY_LEAD_MS = 3000;

/** The replay's player id of a "Team Agent" label (agents are unique within a team). */
export function stateOf(index: ReplayIndex, label: string): number | undefined {
  return index.data.players.find((p) => `${p.team} ${p.agent_en}` === label)?.player_state;
}

/** The detector's grace: a life span ends 50 ms after the death (60_detector_base.sql `dead_from = death + 50`), so a
 *  frame sampled inside it is still `alive` without any revive. Only an alive frame at or after `death + 50` is a new
 *  life (frames are alive while `t < alive_until`, 80_replay.sql). */
export const DEATH_GRACE_MS = 50;

/** The player's deaths at or after `from` up to the round's end, split into the ones a revive undid and the final one
 *  (undefined: alive at the round's end). A revive is an alive frame from `death + DEATH_GRACE_MS` up to the round's
 *  end (Life: a revive starts at or before the round end). */
export function deathsFrom(index: ReplayIndex, ps: number, from: number): { revived: number[]; final?: number } {
  const end = index.data.round.end_ms;
  const deaths = index.data.kills
    .filter((k) => k.victim === ps && k.t >= from && k.t <= end)
    .map((k) => k.t)
    .sort((a, b) => a - b);
  const track = index.tracks.get(ps) ?? [];
  const revived: number[] = [];
  for (const d of deaths) {
    if (track.some((f) => f.alive && f.t >= d + DEATH_GRACE_MS && f.t <= end)) revived.push(d);
    else return { revived, final: d };
  }
  return { revived };
}

/** The key moments of one round on its replay: `label` is the player's "Team Agent" label. Sorted by time; moments
 *  without a usable time last. A clutch is one band from the kill that left the player alone to their final death
 *  (after any revive) or the round's end, whichever is first. */
export function keySpans(keys: KeyRound[], index: ReplayIndex, label: string): KeySpan[] {
  const r = index.data.round;
  const me = stateOf(index, label);
  const inside = (t: number) => Math.max(r.t0, Math.min(r.t1, t));
  const out: KeySpan[] = [];
  for (const k of keys) {
    if (k.kind === "last") {
      // the last round: its point is the player's final death in the replay (falls included, after any revive); part B's
      // `died` (the first death by an opponent) only names the clock of its sentence. Alive at the end = caption only.
      const d = me != null ? deathsFrom(index, me, r.t0) : { revived: [] };
      const shown = d.final != null && !k.died ? { ...k, died: keyClock(index, d.final) } : k;
      out.push({ k: shown, start: d.final != null ? inside(d.final) : null, end: null, revived: d.revived });
      continue;
    }
    if (k.t == null) {
      out.push({ k, start: null, end: null });
      continue;
    }
    if (k.kind === "clutch") {
      const d = me == null ? { revived: [] } : deathsFrom(index, me, k.t);
      const start = inside(k.t);
      // never a negative width (a start past the round's end)
      const end = Math.max(start, inside(d.final ?? r.end_ms));
      out.push({ k, start, end, endBy: d.final != null ? "death" : "end", revived: d.revived });
    } else out.push({ k, start: inside(k.t), end: null });
  }
  return out.sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
}

/** The displayed round time of match ms `ms` in this round, as part B writes it: `m:ss` on the round timer before the
 *  plant, `+N.N` (seconds after the plant) from the plant on (round-clock.ts `roundTime`). */
export function keyClock(index: ReplayIndex, ms: number): string {
  return roundTime(ms, index.data.round.buy_end_ms, index.data.round.plant_ms);
}

/** The same key round (a card names one; `keySpans` may hand back a copy with the replay's death clock). */
export const sameKey = (a: KeyRound, b: KeyRound) => a.kind === b.kind && a.r === b.r && a.t === b.t && a.a === b.a;

/** The short note after a key moment's sentence (one note, never two, never a clock twice), as an i18n key and its
 *  values (clocks are `keyClock` strings): a clutch says where it ends and, after a revive, when the player went down;
 *  a last round with a revive says how it ended (part B's sentence already names the first death). */
export function keyNote(s: KeySpan, index: ReplayIndex): { key: string; vars: Record<string, string> } | undefined {
  const down = (s.revived ?? []).map((d) => keyClock(index, d));
  if (s.k.kind === "clutch" && s.end != null) {
    const key = `replay.key_end_${s.endBy === "death" ? "death" : "round"}${down.length ? "_revived" : ""}`;
    return { key, vars: { clock: keyClock(index, s.end), ...(down.length ? { down: down.join(", ") } : {}) } };
  }
  if (s.k.kind === "last" && down.length)
    return s.start != null
      ? { key: "replay.key_last_revived_died", vars: { clock: keyClock(index, s.start) } }
      : { key: "replay.key_last_revived_alive", vars: {} };
  return undefined;
}

/** Where a replay of a key round opens. `chosen` is the key moment a key-round card names (its ▶); without it, the
 *  round's first timed moment (a round chip, prev / next round). The replay opens `KEY_LEAD_MS` before the target and
 *  plays (`pauseAt`: the first auto-pause, even when another moment lies inside the lead-in); with reduced motion it
 *  opens at the target, paused. A chosen moment without a time opens at the round start, paused. `pinned`: the span
 *  the caption shows until the clock passes `pinUntil` (the chosen one, not whichever started last). Undefined: not a
 *  key opening (the round has no timed moment and none was chosen). */
export function openPlan(
  spans: KeySpan[], t0: number, chosen?: KeyRound, reducedMotion = false,
): { at: number; play: boolean; pauseAt?: number; pinned?: number; pinUntil?: number } | undefined {
  const i = chosen ? spans.findIndex((s) => sameKey(s.k, chosen)) : -1;
  if (i >= 0 && spans[i].start == null) return { at: t0, play: false, pinned: i, pinUntil: t0 };
  const target = i >= 0 ? spans[i].start! : spans.find((s) => s.start != null)?.start;
  if (target == null) return undefined;
  const pin = i >= 0 ? { pinned: i, pinUntil: target } : {};
  if (reducedMotion) return { at: target, play: false, ...pin };
  return { at: Math.max(t0, target - KEY_LEAD_MS), play: true, pauseAt: target, ...pin };
}

/** Where a key round opens: a few seconds before its first timed key moment (or the given one), never before t0. */
export function leadIn(spans: KeySpan[], t0: number, at?: number): number | undefined {
  const first = at ?? spans.find((s) => s.start != null)?.start ?? undefined;
  return first == null ? undefined : Math.max(t0, first - KEY_LEAD_MS);
}

/** The key moment the caption names at the clock `now`: the last one that started at or before it (1 ms slack), else
 *  the first. */
export function currentKey(spans: KeySpan[], now: number): number {
  let cur = 0;
  spans.forEach((s, i) => {
    if (s.start != null && s.start <= now + 1) cur = i;
  });
  return cur;
}

/** Where "previous / next key moment" (buttons, `[` / `]`) jumps from the clock `now`: the first timed moment after it,
 *  or the last one before it (1 ms slack, so standing on a moment moves past it); undefined when there is none. */
export function keyStep(spans: KeySpan[], now: number, dir: 1 | -1): number | undefined {
  const starts = spans.flatMap((s) => (s.start != null ? [s.start] : []));
  return dir > 0 ? starts.find((t) => t > now + 1) : starts.filter((t) => t < now - 1).at(-1);
}
