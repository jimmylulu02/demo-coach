import type { Team } from "./types";
export interface ReplayPlayer {
  player_state: number;
  team: Team;
  agent_en: string;
  agent_zh: string;
}
export interface Frame {
  t: number;
  player_state: number;
  u: number | null;
  v: number | null;
  angle: number | null;
  alive: boolean;
}
export interface Utility {
  util_seq: number;
  t: number;
  end_t: number;
  player_state: number;
  kind: string;
  class_short: string;
  ult: boolean;
  u: number | null;
  v: number | null;
  shape: "circle" | "line" | "point";
  radius_m: number | null;
  angle: number | null;
  length_m: number | null;
  region_en: string | null;
  lane: string | null;
}
export interface Active {
  util_seq: number;
  on_t: number;
  off_t: number;
}
export interface WallPoint {
  util_seq: number;
  seq: number;
  t: number;
  end_t: number | null;
  u: number;
  v: number;
}
export interface Kill {
  t: number;
  killer: number | null;
  victim: number | null;
  killer_u: number | null;
  killer_v: number | null;
  victim_u: number | null;
  victim_v: number | null;
  weapon: string | null;
}
export interface RoundReplay {
  schema: number;
  meta: { map: string; supported: boolean };
  minimap: { x_multiplier: number; y_multiplier: number } | null;
  round: {
    round_number: number;
    t0: number;
    t1: number;
    buy_end_ms: number;
    end_ms: number;
    winning_team: Team;
    attacker_team: Team;
    result: string;
    plant_ms: number | null;
    plant_site: string | null;
    plant_u: number | null;
    plant_v: number | null;
    defuse_ms: number | null;
    explode_ms: number | null;
    step_ms: number;
  };
  players: ReplayPlayer[];
  frames: Frame[];
  utility: Utility[];
  utility_active: Active[];
  utility_points: WallPoint[];
  kills: Kill[];
  shots: { t: number; player_state: number }[];
}
export type EventType =
  "barrier" | "kill" | "util" | "plant" | "defuse" | "explode" | "end";
export interface ReplayEvent {
  id: string;
  t: number;
  type: EventType;
  player?: number | null;
  utility?: Utility;
  kill?: Kill;
}
export type Position = { u: number; v: number; angle: number };
export interface ReplayIndex {
  data: RoundReplay;
  tracks: Map<number, Frame[]>;
  players: Map<number, ReplayPlayer>;
  active: Map<number, Active[]>;
  points: Map<number, WallPoint[]>;
  events: ReplayEvent[];
}
export function indexReplay(data: RoundReplay): ReplayIndex {
  const tracks = new Map<number, Frame[]>(),
    active = new Map<number, Active[]>(),
    points = new Map<number, WallPoint[]>();
  for (const f of data.frames) {
    if (!tracks.has(f.player_state)) tracks.set(f.player_state, []);
    tracks.get(f.player_state)!.push(f);
  }
  for (const a of tracks.values()) a.sort((a, b) => a.t - b.t);
  for (const a of data.utility_active) {
    if (!active.has(a.util_seq)) active.set(a.util_seq, []);
    active.get(a.util_seq)!.push(a);
  }
  for (const p of data.utility_points) {
    if (!points.has(p.util_seq)) points.set(p.util_seq, []);
    points.get(p.util_seq)!.push(p);
  }
  for (const p of points.values()) p.sort((a, b) => a.seq - b.seq);
  const r = data.round;
  const events: ReplayEvent[] = [{ id: "barrier", t: r.t0, type: "barrier" }];
  data.utility.forEach((u) =>
    events.push({
      id: `util-${u.util_seq}`,
      t: u.t,
      type: "util",
      player: u.player_state,
      utility: u,
    }),
  );
  data.kills.forEach((k, i) =>
    events.push({
      id: `kill-${i}`,
      t: k.t,
      type: "kill",
      player: k.killer,
      kill: k,
    }),
  );
  for (const type of ["plant", "defuse", "explode"] as const) {
    const t = r[`${type}_ms`];
    if (t !== null) events.push({ id: type, t, type });
  }
  events.push({ id: "end", t: r.end_ms, type: "end" });
  events.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
  return {
    data,
    tracks,
    active,
    points,
    players: new Map(data.players.map((p) => [p.player_state, p])),
    events,
  };
}
// Last sample at or before t. Binary search keeps seeking independent of round length.
export function floorIndex<T extends { t: number }>(rows: T[], t: number) {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}
/** `cutoff`: deaths at or after it are ignored (TA-4b: our frozen teammates in a simulation use the deaths before
 * the fork only). */
export function positionAt(
  index: ReplayIndex,
  player: number,
  t: number,
  cutoff = Infinity,
): Position | null {
  const a = index.tracks.get(player);
  if (!a) return null;
  const i = floorIndex(a, t),
    p = a[i],
    q = a[i + 1];
  if (
    !p ||
    !p.alive ||
    p.u === null ||
    p.v === null ||
    p.angle === null ||
    t - p.t > index.data.round.step_ms
  )
    return null;
  // Death is an exact event, not the next 200 ms sample. Respawns become visible
  // at their first alive sample; never interpolate across a missing/dead sample.
  if (
    index.data.kills.some(
      (k) => k.victim === player && k.t > p.t && k.t <= t && k.t < cutoff,
    )
  )
    return null;
  if (
    !q ||
    !q.alive ||
    q.u === null ||
    q.v === null ||
    q.angle === null ||
    q.t - p.t > index.data.round.step_ms
  )
    return { u: p.u, v: p.v, angle: p.angle };
  const w = (t - p.t) / (q.t - p.t),
    da = ((q.angle - p.angle + 540) % 360) - 180;
  return {
    u: p.u + (q.u - p.u) * w,
    v: p.v + (q.v - p.v) * w,
    angle: (p.angle + da * w + 360) % 360,
  };
}
export function utilityInterval(index: ReplayIndex, u: Utility, t: number) {
  return index.active.get(u.util_seq)?.find((a) => a.on_t <= t && t < a.off_t);
}
export function spreadAge(
  index: ReplayIndex,
  u: Utility,
  t: number,
): number | null {
  const a = utilityInterval(index, u, t);
  return a && a.on_t >= index.data.round.t0 && t - a.on_t < 1000
    ? (t - a.on_t) / 1000
    : null;
}
// Keep breaks: joining all surviving points would reconnect destroyed Sage segments.
export function wallSegments(
  index: ReplayIndex,
  u: Utility,
  t: number,
): WallPoint[][] {
  const out: WallPoint[][] = [];
  let run: WallPoint[] = [];
  for (const p of index.points.get(u.util_seq) ?? []) {
    if (p.t <= t && t < (p.end_t ?? u.end_t)) run.push(p);
    else if (run.length) {
      out.push(run);
      run = [];
    }
  }
  if (run.length) out.push(run);
  return out;
}
export function clock(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
export const roundClock = (d: RoundReplay, t: number) =>
  clock(100000 - (t - d.round.buy_end_ms));
// The sole engine-to-display round conversion; IPC always uses the original number.
export const displayRound = (n: number) => n + 1;

export class RoundCache {
  private entries = new Map<number, Promise<RoundReplay>>();
  private center = -1;
  constructor(private fetch: (round: number) => Promise<RoundReplay>) {}
  get(n: number) {
    this.center = n;
    for (const k of this.entries.keys())
      if (Math.abs(k - n) > 1) this.entries.delete(k);
    let pending = this.entries.get(n);
    if (!pending) {
      pending = this.fetch(n).catch((e) => {
        if (this.entries.get(n) === pending) this.entries.delete(n);
        throw e;
      });
      this.entries.set(n, pending);
    }
    return pending;
  }
  get size() {
    return this.entries.size;
  }
  get current() {
    return this.center;
  }
}
