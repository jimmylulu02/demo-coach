// TA-4b: the round review's dual replay — the reader response (ROUND_REPLAY A.7, `round_replay`) and the round's
// tracks (`replay_round`, 0-based) as pure functions of (response, tracks, t). The rules are the signed prototype's
// (`research/ai2/round_replay_proto.html`: `rightStateOf`, `killShown`, `utilShown`, `spikeState`, `activeMoment`,
// stops, `resolveAnchor`, `computeCrop`), never a second copy of the choice logic: views, moments, scripts and
// overlays come from the reader as they are.
import { positionAt, type Kill, type ReplayIndex, type ReplayPlayer, type Utility } from "./replay-model";
import type { PaneState } from "./replay-canvas";
import type { ReviewRow, ReviewSource } from "./round-link";

export const RESPONSE_V = 3;
type Any = any; // reader JSON (A.7); the fields read here are listed in the types below

export type Moment = {
  id: string;
  k: string;
  t: number;
  a?: string[] | null;
  f?: Any;
  c?: [string, string, number][];
  sp?: boolean;
};
export type RightMoment = {
  t: number;
  kind: string;
  slot: string;
  a: string[];
  f?: Any;
  link?: [string, string, number];
  spike?: boolean;
};
export type Overlay = {
  type: "ring" | "ghost" | "wait" | "star" | "hold";
  from: number;
  to: number;
  u?: number;
  v?: number;
  r?: number | null;
  actor?: number;
  who?: string;
};
export type Sim = {
  t0: number;
  t1: number;
  diverge: number;
  edits: Record<string, { hold: number; go: number | null; until: number | null }>;
  cast: Record<string, { until: number | null }>;
  freeze: number;
  kills: number[];
  enemies: Record<string, [number, number, number | null, "frame" | "kill" | "snap"]>;
  enemies_t: number;
  overlays: Overlay[];
  band: [number, number] | null;
  bars: Any;
  obj: { plant: "before" | "ref" | null; plant_t: number | null };
};
export type View = {
  p: string | null;
  st: "sim" | "cue" | "text" | "none";
  read: string;
  sel: number[];
  scene?: number[];
  links?: Record<string, [string, string, number]>;
  hl?: Record<string, string[]>;
  t0: number;
  t1: number;
  others?: string[];
  rm?: RightMoment[];
  sim?: Sim | null;
  cue_draw?: { overlays: Overlay[]; band: [number, number] | null } | null;
  static?: Any;
  anchor?: string | null;
  why?: string | null;
  f?: Any;
  rt?: Any;
  cue?: string | null;
  cd?: Any;
  sm?: Any;
  src?: string | null;
  rotate?: Any;
  fb?: string;
};
export type Round = {
  r: number;
  v: number;
  read: "ok" | "nothing" | "not_assessed" | "missing";
  reason?: string;
  side?: "attack" | "defense";
  won?: boolean;
  res?: string;
  score: [number, number];
  buy?: { us: string; them: string };
  deaths?: Any;
  clk?: [number, number | null, number];
  moments?: Moment[];
  sel?: number[];
  views: View[];
  sum?: { exec: { team: string; site: string; kinds: string[] } | null; plant: { team: string; site: string } | null };
  bad?: string[];
  chk?: Any;
  tracks?: boolean;
  tracks_why?: string;
};
export type TeamResponse = {
  v: number;
  read: "ok" | "missing" | "old_version" | "unsupported_map";
  reason?: string;
  team: string;
  score?: { us: number; them: number };
  first_side?: string;
  issues?: Any;
  rounds: Round[];
};

/** The team-level read state (A.7), in the opener's order. */
export function teamState(resp: TeamResponse | null): "ok" | "missing" | "old_version" | "unsupported_map" {
  if (!resp || !Array.isArray(resp.rounds)) return "missing";
  if (resp.v !== RESPONSE_V) return "old_version";
  if (resp.read !== "ok") return resp.read;
  if (!resp.rounds.length) return "missing";
  return "ok";
}

/** `openPlan`'s source from the reader response (rows by their read state; a broken row keeps its own round). */
export function reviewSource(resp: TeamResponse | null): ReviewSource {
  const st = teamState(resp);
  if (st === "missing") return { kind: "missing" };
  if (st === "unsupported_map") return { kind: "unsupported_map" };
  if (st === "old_version") return { kind: "rows", version: resp?.v ?? 0, rows: [] };
  const rows: ReviewRow[] = resp!.rounds.map((x) => ({
    v: x.v,
    team: resp!.team,
    r: x.r,
    // a broken row opens as its own "missing" card in the page; openPlan sees it as a round without views
    state: x.read === "missing" ? "not_assessed" : x.read,
    moments: (x.moments ?? []) as ReviewRow["moments"],
    views: x.views.filter((v) => v.p).map((v) => ({ p: v.p!, st: v.st as "sim" | "cue" | "text", anchor: v.anchor ?? undefined })),
  }));
  return { kind: "rows", version: resp!.v, rows };
}

// ---- players and kills ------------------------------------------------------------------------------------------
/** "Red Sage" (the reader's label) -> player_state of the round's tracks. */
export function labelMap(ix: ReplayIndex): Map<string, number> {
  return new Map(ix.data.players.map((p) => [`${p.team} ${p.agent_en}`, p.player_state]));
}
/** Kill ids of the row (moment ids and merged components "kill:<id>") -> their time. */
export function killTimes(round: Round): Map<number, number> {
  const out = new Map<number, number>();
  const add = (key: string, t: number) => {
    const m = /^kill:(\d+)$/.exec(key);
    if (m) out.set(Number(m[1]), t);
  };
  for (const m of round.moments ?? []) {
    add(m.id, m.t);
    for (const c of m.c ?? []) add(c[1], c[2]);
  }
  return out;
}

/** A moment of the key-moment list (left) or of the correction list (right), with its highlight players. */
export type ListMoment = {
  i: number | null;
  id?: string;
  k: string;
  t: number;
  a: string[];
  f?: Any;
  slot?: string;
  scene?: boolean;
  /** Highlighted players: the view's `hl` override, else the moment's actors. */
  hl: string[];
  link?: [string, string, number];
  spike?: boolean;
};
export function leftMoments(round: Round, view: View): ListMoment[] {
  const scene = new Set(view.scene ?? []);
  return view.sel.map((i) => {
    const m = round.moments![i];
    const a = m.a ?? [];
    return {
      i,
      id: m.id,
      k: m.k,
      t: m.t,
      a,
      f: m.f,
      scene: scene.has(i),
      hl: view.hl?.[String(i)] ?? a,
      link: view.links?.[String(i)],
      spike: !!m.sp,
    };
  });
}
export function rightMoments(view: View): ListMoment[] {
  return (view.rm ?? []).map((m) => ({ i: null, k: m.kind, t: m.t, a: m.a, f: m.f, slot: m.slot || "fix", hl: m.a, link: m.link, spike: !!m.spike }));
}

/** Autopause stops: the union of both panes' moments in (t0, t1], and the end. */
export function stopsOf(view: View, left: ListMoment[]): number[] {
  const s = [...new Set([...left.map((m) => m.t), ...(view.rm ?? []).map((m) => m.t)])]
    .filter((t) => t > view.t0 && t <= view.t1)
    .sort((a, b) => a - b);
  if (s.at(-1) !== view.t1) s.push(view.t1);
  return s;
}

// ---- the simulation (B.5 / B.6) ---------------------------------------------------------------------------------
export const simOn = (view: View, t: number) => view.st === "sim" && !!view.sim && t >= view.sim.diverge;
/** The pane's effective clock: the simulation stops at t1 (`tc = min(t, t1)`). */
export const paneClock = (view: View, side: "L" | "R", t: number) =>
  side === "R" && simOn(view, t) ? Math.min(t, view.sim!.t1) : t;
export function trackTime(e: { hold: number; go: number | null; until: number | null }, tau: number) {
  const tt = tau < e.hold ? tau : e.go === null || tau < e.go ? e.hold : e.hold + (tau - e.go);
  return e.until !== null ? Math.min(tt, e.until) : tt;
}
const lastKill = (ix: ReplayIndex, ps: number, t: number, cutoff = Infinity) =>
  ix.data.kills.filter((k) => k.victim === ps && k.t <= t && k.t < cutoff).at(-1);
const deadAt = (k: Kill | undefined) =>
  k && k.victim_u !== null && k.victim_v !== null ? { u: k.victim_u, v: k.victim_v } : undefined;
/** The actual replay at t: the position, else the last death's spot when the player is down. */
export function actualState(ix: ReplayIndex, ps: number, t: number): PaneState {
  // the view opens 0.5 s before the buy phase ends (t0), before the first 200 ms sample: show that sample
  const first = ix.tracks.get(ps)?.[0];
  const pos = positionAt(ix, ps, first && t < first.t ? first.t : t);
  if (pos) return { pos };
  const track = ix.tracks.get(ps);
  // hidden coordinates are not a death (replay-canvas): an X only when the player is down
  const k = lastKill(ix, ps, t);
  if (!track || !k) return {};
  const frames = track.filter((f) => f.t <= t);
  const last = frames.at(-1);
  if (last && last.alive && last.t > k.t) return {};
  return { dead: deadAt(k) };
}
export type SimCtx = { team: string; whitelist: Set<number> };
/** The right pane at t (H4): before D the actual replay; from D the edited players replay their own track on the
 * new clock, our other players stay frozen at D (deaths before D only, faded after the freeze), enemies are still
 * markers; a death after D shows only if whitelisted; everything stops at t1. */
export function rightState(ix: ReplayIndex, view: View, p: ReplayPlayer, t: number, cx: SimCtx): PaneState & { snap?: number | null; refKind?: string } {
  const ps = p.player_state;
  if (!simOn(view, t)) return actualState(ix, ps, t);
  const S = view.sim!,
    D = S.diverge,
    tc = Math.min(t, S.t1),
    e = S.edits[String(ps)],
    c = S.cast[String(ps)];
  if (e || c) {
    const tt = e ? trackTime(e, tc) : c.until !== null ? Math.min(tc, c.until) : tc;
    const pos = positionAt(ix, ps, tt);
    if (pos) return { pos, held: !!e && tc >= e.hold && (e.go === null || tc < e.go) };
    const k = lastKill(ix, ps, tt);
    const ok = k && (k.t < D || cx.whitelist.has(k.t));
    return ok ? { dead: deadAt(k) } : {};
  }
  if (p.team === cx.team) {
    const tt = Math.min(tc, S.freeze),
      faded = tc > S.freeze,
      pos = positionAt(ix, ps, tt, D);
    if (pos) return { pos, faded };
    const k = lastKill(ix, ps, tt, D);
    return k ? { dead: deadAt(k), faded } : {};
  }
  const m = S.enemies[String(ps)];
  if (!m) return {};
  return { pos: { u: m[0], v: m[1], angle: null }, faded: true, still: true, snap: m[2] ?? null, refKind: m[3] ?? "frame" };
}
/** Whitelisted kills (A.7 `sim.kills` ids) by their time in the tracks. */
export function whitelistTimes(view: View, round: Round): Set<number> {
  const times = killTimes(round);
  return new Set((view.sim?.kills ?? []).map((id) => times.get(id)).filter((t): t is number => t !== undefined));
}
export function killShown(view: View, k: Kill, side: "L" | "R", t: number, whitelist: Set<number>) {
  if (side === "L" || !simOn(view, t)) return k.t <= t;
  const S = view.sim!;
  return k.t <= Math.min(t, S.t1) && (k.t < S.diverge || whitelist.has(k.t));
}
export function utilShown(ix: ReplayIndex, view: View, u: Utility, side: "L" | "R", t: number) {
  if (side === "R" && simOn(view, t)) {
    const S = view.sim!;
    if (u.t >= S.diverge) return false;
    t = Math.min(t, S.t1);
  }
  return !!ix.active.get(u.util_seq)?.some((a) => a.on_t <= t && t < a.off_t);
}
/** H4 objective: before D the actual spike; after D frozen at D (a later plant only as a dashed timed reference). */
export function spikeState(ix: ReplayIndex, view: View, side: "L" | "R", t: number): "none" | "planted" | "done" | "ref" {
  if (side === "R" && simOn(view, t)) {
    const o = view.sim!.obj,
      tc = Math.min(t, view.sim!.t1);
    if (o.plant === "before") return "planted";
    if (o.plant === "ref" && o.plant_t !== null && tc >= o.plant_t) return "ref";
    return "none";
  }
  const r = ix.data.round;
  if (r.plant_ms === null || t < r.plant_ms) return "none";
  return (r.defuse_ms !== null && t >= r.defuse_ms) || (r.explode_ms !== null && t >= r.explode_ms) ? "done" : "planted";
}
/** The moment shown as active on a pane (exact effective clock, strict `m.t <= tc`; before D no simulated moment). */
export function activeMoment(view: View, left: ListMoment[], right: ListMoment[], side: "L" | "R", t: number): ListMoment | null {
  let tc = t,
    list = left;
  if (side === "R") {
    if (view.st === "sim" && view.sim) {
      const on = simOn(view, t);
      tc = on ? Math.min(t, view.sim.t1) : t;
      list = left.filter((m) => m.t < view.sim!.diverge);
      if (on) list = [...list, ...right];
    } else list = [...left, ...right];
  }
  let a: ListMoment | null = null;
  for (const m of list) if (m.t <= tc && (!a || m.t >= a.t)) a = m;
  return a;
}
/** A key moment stays highlighted for 2.2 s. */
export const FRESH_MS = 2200;

/** The anchor or merged sub-anchor time of a moment key (`exec:13` inside a merged moment has its own time). */
export function anchorTime(round: Round, key: string | undefined | null): number | null {
  if (!key) return null;
  for (const m of round.moments ?? []) {
    if (m.id === key) return m.t;
    for (const c of m.c ?? []) if (c[1] === key) return c[2];
  }
  return null;
}

/** One square for both panes when zoomed (moment actors near their moments, the simulation, overlays), as
 * [u0, v0, size] in map fractions. */
export function cropOf(ix: ReplayIndex, view: View, left: ListMoment[], right: ListMoment[], cx: SimCtx): [number, number, number] {
  const pts: [number, number][] = [];
  const add = (u: number | null | undefined, v: number | null | undefined) => {
    if (u != null && v != null) pts.push([u, v]);
  };
  const ids = labelMap(ix);
  const near = (ps: number, t: number) => {
    for (let d = -3000; d <= 3000; d += 1000) {
      const s = actualState(ix, ps, t + d);
      const p = s.pos ?? s.dead;
      if (p) add(p.u, p.v);
    }
  };
  for (const m of [...left, ...right]) for (const lab of m.a) if (ids.has(lab)) near(ids.get(lab)!, m.t);
  const S = view.sim;
  if (S) {
    for (const ps of [...Object.keys(S.edits), ...Object.keys(S.cast)]) {
      const p = ix.players.get(Number(ps));
      if (!p) continue;
      for (let t = S.diverge; t <= S.t1; t += 400) {
        const s = rightState(ix, view, p, t, cx);
        if (s.pos) add(s.pos.u, s.pos.v);
      }
    }
    for (const m of Object.values(S.enemies)) add(m[0], m[1]);
  }
  for (const o of [...(S?.overlays ?? []), ...(view.cue_draw?.overlays ?? [])])
    if (o.u !== undefined && o.v !== undefined) {
      const r = o.r || 0.02;
      add(o.u - r, o.v - r);
      add(o.u + r, o.v + r);
    }
  const r = ix.data.round;
  if (r.plant_ms !== null) add(r.plant_u, r.plant_v);
  if (pts.length < 2) return [0, 0, 1];
  const us = pts.map((p) => p[0]),
    vs = pts.map((p) => p[1]);
  const span = Math.max(Math.max(...us) - Math.min(...us), Math.max(...vs) - Math.min(...vs), 0.42);
  const size = Math.min(1, span * 1.22);
  const cu = (Math.min(...us) + Math.max(...us)) / 2,
    cv = (Math.min(...vs) + Math.max(...vs)) / 2;
  return [Math.max(0, Math.min(1 - size, cu - size / 2)), Math.max(0, Math.min(1 - size, cv - size / 2)), size];
}

/** The view a round opens with: the link's principle (when it is a candidate), else the default (first) view. */
export function viewIndex(round: Round, p: string | null | undefined): number {
  const i = p ? round.views.findIndex((v) => v.p === p) : -1;
  return i >= 0 ? i : 0;
}
