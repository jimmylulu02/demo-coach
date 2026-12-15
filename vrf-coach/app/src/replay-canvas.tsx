import { useEffect, useRef } from "react";
import { agentImage, agentLetters, riotAssets } from "./riot-assets";
import {
  floorIndex,
  positionAt,
  type Kill,
  type ReplayPlayer,
  type Utility,
  spreadAge,
  utilityInterval,
  wallSegments,
  type Position,
  type ReplayEvent,
  type ReplayIndex,
} from "./replay-model";
import type { Lang } from "./i18n";
import { mapCallouts } from "./replay-map";
import { Texts } from "./tactics";

export interface Layers {
  view: boolean;
  shots: boolean;
  util: boolean;
  names: boolean;
  trails: boolean;
}
export const defaultLayers: Layers = {
  view: true,
  shots: true,
  util: true,
  names: true,
  trails: false,
};
export interface SceneOptions {
  ally: string;
  focus?: number;
  lang: Lang;
  theme: string;
  layers: Layers;
  mapStyle: "official" | "outline";
  outline: number[];
  highlight?: ReplayEvent;
  crop?: [number, number, number];
  label: string;
  /** TA-4b: one pane of the round review's dual replay (actual or ideal). The same drawing, with the pane deciding
   * where each player is, which kills / utility / spike show, and its own marks drawn on top. */
  pane?: PaneHooks;
  /** Called once every portrait and the map image has loaded and decoded (or failed: `failed` names the agents). */
  onReady?: (failed: string[]) => void;
}
/** Where one player is drawn on a pane at a time (TA-4b; the prototype's `actualState` / `rightStateOf`). */
export interface PaneState {
  pos?: { u: number; v: number; angle: number | null };
  dead?: { u: number; v: number };
  /** Drawn at 40 % (a teammate frozen at the fork). */
  faded?: boolean;
  /** An enemy marker that does not move in the simulation: dashed ring, no view cone, no arrow. */
  still?: boolean;
  /** An edited player while they wait: an amber dashed ring around the portrait. */
  held?: boolean;
}
/** Drawing helpers a pane's own marks use, in map units (0-1000 over the full map). */
export interface PaneDraw {
  ctx: CanvasRenderingContext2D;
  color: (key: string) => string;
  /** The portrait radius in map units. */
  radius: number;
  /** One map unit in canvas pixels (labels and line widths keep their size when zoomed). */
  px: number;
  stateOf: (ps: number) => PaneState | undefined;
  circle: (x: number, y: number, r: number, fill?: boolean) => void;
  line: (x1: number, y1: number, x2: number, y2: number, width?: number) => void;
  /** A text with the map-background halo, placed at the first free candidate offset (label avoidance). */
  /** `first`: placed before the names (a correction's own label wins the free spot). */
  label: (s: string, x: number, y: number, color: string, size: number, cands: [number | "r" | "l", number][], weight?: number, alpha?: number, first?: boolean) => void;
  reserve: (x: number, y: number, w: number, h: number) => void;
  /** Pulse 0..1 (1 with reduced motion). */
  pulse: number;
  /** Records a pane mark in the frame's trace (what was drawn, for the browser tests; never sent anywhere). */
  note: (key: string, value: unknown) => void;
}
/** What one frame of a pane drew (TA-4b browser tests read it from the canvas element as `__trace`; in memory only).
 * Players: ["pos" | "still" | "dead", [u, v]] or ["none"]; kills as [t, victim]. */
export interface PaneTrace {
  t: number;
  tc: number;
  players: Record<number, [string, [number, number]?]>;
  kills: [number, number | null][];
  spike: string;
  hot: number[];
  icons: number;
  letters: string[];
  /** Boxes reserved by icons and marks before the labels, then each placed label with its text (map units). */
  reserved: [number, number, number, number][];
  labels: { s: string; b: [number, number, number, number] }[];
  view: [number, number, number];
  notes: Record<string, unknown>;
}
export interface PaneHooks {
  state: (p: ReplayPlayer, t: number) => PaneState;
  /** The effective clock of kill fading (the simulation stops at its end). */
  clock: (t: number) => number;
  kill: (k: Kill, t: number) => boolean;
  util: (u: Utility, t: number) => boolean;
  spike: (t: number) => "none" | "planted" | "done" | "ref";
  /** The label of a "ref" spike (the actual plant after the fork, drawn dashed). */
  spikeLabel?: string;
  /** The name under a portrait (enemy markers carry their snapshot time). */
  name: (p: ReplayPlayer, s: PaneState) => string;
  /** Players of the current key moment: a pulsing ring (accent on the actual pane, amber for a correction). */
  hot: (t: number) => { ids: number[]; color: "accent" | "weak" } | null;
  /** The pane's own marks (overlays, distance lines, spike pulse), drawn above the players. */
  decorate: (d: PaneDraw, t: number) => void;
}
export function eventCenter(
  index: ReplayIndex,
  e?: ReplayEvent,
): [number, number] {
  if (e?.utility?.u != null && e.utility.v != null)
    return [e.utility.u * 1000, e.utility.v * 1000];
  const k = e?.kill;
  if (k?.victim_u != null && k.victim_v != null) {
    return k.killer_u != null && k.killer_v != null
      ? [(k.victim_u + k.killer_u) * 500, (k.victim_v + k.killer_v) * 500]
      : [k.victim_u * 1000, k.victim_v * 1000];
  }
  const p = e?.player != null ? positionAt(index, e.player, e.t) : null;
  return p ? [p.u * 1000, p.v * 1000] : [500, 500];
}
export function ReplayCanvas({
  index,
  time,
  options,
}: {
  index: ReplayIndex;
  time: { current: number };
  options: SceneOptions;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const current = useRef(options);
  current.current = options;
  useEffect(() => {
    const el = canvas.current!,
      ctx = el.getContext("2d")!;
    let alive = true,
      raf = 0;
    const images = new Map<string, HTMLImageElement>();
    const waits: Promise<string | null>[] = [];
    const load = (src: string | undefined, name = "") => {
      if (!src || images.has(src)) return;
      const im = new Image();
      waits.push(
        new Promise((done) => {
          im.onload = () => im.decode().then(() => done(null), () => done(null));
          im.onerror = () => done(name || src);
        }),
      );
      im.src = src;
      images.set(src, im);
    };
    for (const p of index.data.players) load(agentImage(p.agent_en), p.agent_en);
    const mapFile = riotAssets.enabled && riotAssets.maps[index.data.meta.map];
    const mapSrc = mapFile
      ? `${import.meta.env?.BASE_URL ?? "./"}${mapFile}`
      : undefined;
    load(mapSrc, index.data.meta.map);
    void Promise.all(waits).then((failed) => {
      if (alive) current.current.onReady?.(failed.filter((x): x is string => !!x));
    });
    let oldTheme = "",
      colors: Record<string, string> = {},
      background: HTMLCanvasElement | undefined;
    let oldOutline: number[] | undefined,
      oldStyle = "",
      oldMapReady = false;
    const color = (key: string) => colors[key];
    const xy = (p: Position) => [p.u * 1000, p.v * 1000];
    function line(x1: number, y1: number, x2: number, y2: number, width = 2) {
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
    function circle(x: number, y: number, r: number, fill = false) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      fill ? ctx.fill() : ctx.stroke();
    }
    function render() {
      if (!alive) return;
      const o = current.current,
        t = time.current,
        L = o.layers;
      // Include the system theme: it can change without a React settings update.
      const theme = `${o.theme}-${o.lang}-${!!o.crop}-${matchMedia("(prefers-color-scheme: light)").matches}`;
      const changedTheme = oldTheme !== theme;
      if (changedTheme) {
        const s = getComputedStyle(document.documentElement);
        for (const k of [
          "ally",
          "enemy",
          "accent",
          "text",
          "map-bg",
          "map-floor",
          "map-label",
          "surface",
          "weak",
          "text-3",
        ])
          colors[k] = s.getPropertyValue(`--dc-${k}`).trim();
        oldTheme = theme;
      }
      const map = mapSrc ? images.get(mapSrc) : undefined;
      const mapReady = !!(map?.complete && map.naturalWidth);
      if (
        !background ||
        changedTheme ||
        oldOutline !== o.outline ||
        oldStyle !== o.mapStyle ||
        oldMapReady !== mapReady
      ) {
        background = document.createElement("canvas");
        background.width = 1000;
        background.height = 1000;
        const b = background.getContext("2d")!;
        b.fillStyle = color("map-bg");
        b.fillRect(0, 0, 1000, 1000);
        if (o.mapStyle === "official" && mapReady)
          b.drawImage(map!, 0, 0, 1000, 1000);
        else {
          b.fillStyle = color("map-floor");
          b.beginPath();
          // Occupied 1/256 cells expanded by one cell, a continuous local footprint.
          for (const cell of o.outline) {
            const x = (((cell % 256) + 0.5) * 1000) / 256,
              y = ((Math.floor(cell / 256) + 0.5) * 1000) / 256;
            b.moveTo(x + 6, y);
            b.arc(x, y, 6, 0, 2 * Math.PI);
          }
          b.fill();
        }
        const tx = new Texts(o.lang, index.data.meta.map);
        b.textAlign = "center";
        b.textBaseline = "middle";
        b.fillStyle = color("map-label");
        b.strokeStyle = color("map-bg");
        b.lineWidth = 3;
        for (const c of mapCallouts[index.data.meta.map] ?? []) {
          if (o.crop && c.region !== "Site") continue;
          b.font =
            c.region === "Site" ? "600 32px sans-serif" : "500 15px sans-serif";
          const label =
            c.region === "Site" ? c.lane : tx.place(c.lane, c.region);
          b.strokeText(label, c.u * 1000, c.v * 1000);
          b.fillText(label, c.u * 1000, c.v * 1000);
        }
        oldOutline = o.outline;
        oldStyle = o.mapStyle;
        oldMapReady = mapReady;
      }
      const rect = el.getBoundingClientRect(),
        size = Math.max(
          1,
          Math.round(rect.width * Math.min(devicePixelRatio, 2)),
        );
      if (el.width !== size) {
        el.width = size;
        el.height = size;
      }
      ctx.setTransform(size / 1000, 0, 0, size / 1000, 0, 0);
      ctx.clearRect(0, 0, 1000, 1000);
      const [cx, cy, cw] = o.crop ?? [0, 0, 1000];
      ctx.save();
      ctx.scale(1000 / cw, 1000 / cw);
      ctx.translate(-cx, -cy);
      ctx.drawImage(background, 0, 0);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      const pane = o.pane;
      const trace: PaneTrace | null = pane
        ? { t, tc: pane.clock(t), players: {}, kills: [], spike: "none", hot: [], icons: 0, letters: [], reserved: [], labels: [], view: [cx, cy, cw], notes: {} }
        : null;
      const placed: [number, number, number, number][] = [];
      const labels: { s: string; x: number; y: number; color: string; size: number; weight: number; alpha: number; cands: [number | "r" | "l", number][] }[] = [];
      const reserve = (x: number, y: number, w: number, h: number) => placed.push([x - w / 2, y - h / 2, w, h]);
      // one CSS pixel in map units: pane labels and marks keep their on-screen size at any canvas size or zoom
      const px = cw / Math.max(1, rect.width);
      if (L.util)
        for (const u of index.data.utility) {
          if (pane ? !pane.util(u, t) : !utilityInterval(index, u, t)) continue;
          const c = color(
            index.players.get(u.player_state)?.team === o.ally
              ? "ally"
              : "enemy",
          );
          ctx.strokeStyle = c;
          ctx.fillStyle = c;
          ctx.lineWidth = 2;
          ctx.globalAlpha = 0.7;
          if (u.shape === "line" && index.points.has(u.util_seq)) {
            ctx.lineWidth = 7;
            for (const run of wallSegments(index, u, t)) {
              if (run.length === 1) {
                circle(run[0].u * 1000, run[0].v * 1000, 3.5, true);
                continue;
              }
              ctx.beginPath();
              run.forEach((p, i) =>
                i
                  ? ctx.lineTo(p.u * 1000, p.v * 1000)
                  : ctx.moveTo(p.u * 1000, p.v * 1000),
              );
              ctx.stroke();
            }
          } else if (u.u != null && u.v != null) {
            const x = u.u * 1000,
              y = u.v * 1000,
              transform = index.data.minimap;
            if (
              u.shape === "line" &&
              u.angle != null &&
              u.length_m != null &&
              transform
            ) {
              const a = (u.angle * Math.PI) / 180;
              line(
                x,
                y,
                x +
                  Math.cos(a) *
                    u.length_m *
                    Math.abs(transform.x_multiplier) *
                    100000,
                y +
                  Math.sin(a) *
                    u.length_m *
                    Math.abs(transform.y_multiplier) *
                    100000,
                5,
              );
            } else if (
              u.shape === "circle" &&
              u.radius_m != null &&
              transform
            ) {
              const rx = u.radius_m * Math.abs(transform.x_multiplier) * 100000,
                ry = u.radius_m * Math.abs(transform.y_multiplier) * 100000;
              ctx.beginPath();
              ctx.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI);
              ctx.globalAlpha = u.kind === "smoke" ? 0.28 : 0.14;
              ctx.fill();
              ctx.globalAlpha = 0.8;
              ctx.setLineDash(u.kind === "smoke" ? [] : [6, 4]);
              ctx.stroke();
              ctx.setLineDash([]);
            } else if (u.kind === "flash") {
              ctx.beginPath();
              [
                [0, -13],
                [4, -4],
                [13, 0],
                [4, 4],
                [0, 13],
                [-4, 4],
                [-13, 0],
                [-4, -4],
              ].forEach(([dx, dy], i) =>
                i ? ctx.lineTo(x + dx, y + dy) : ctx.moveTo(x + dx, y + dy),
              );
              ctx.closePath();
              ctx.fill();
            } else if (u.kind === "trap") {
              ctx.beginPath();
              ctx.moveTo(x, y - 9);
              ctx.lineTo(x + 9, y);
              ctx.lineTo(x, y + 9);
              ctx.lineTo(x - 9, y);
              ctx.closePath();
              ctx.stroke();
            } else circle(x, y, 7, true);
          }
          if (u.u != null && u.v != null) {
            const age = spreadAge(index, u, t),
              hot = o.highlight?.utility?.util_seq === u.util_seq;
            if (age !== null || hot) {
              ctx.globalAlpha = age !== null ? 1 - age : 1;
              ctx.lineWidth = 2;
              circle(u.u * 1000, u.v * 1000, age !== null ? 12 + age * 30 : 26);
            }
          }
          ctx.globalAlpha = 1;
        }
      const r = index.data.round;
      const spike = pane?.spike(t);
      if (trace) trace.spike = spike ?? "none";
      if (spike === "ref" && r.plant_u !== null && r.plant_v !== null) {
        const x = r.plant_u * 1000,
          y = r.plant_v * 1000;
        ctx.strokeStyle = color("weak");
        ctx.lineWidth = 2.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, y - 12);
        ctx.lineTo(x + 10, y + 8);
        ctx.lineTo(x - 10, y + 8);
        ctx.closePath();
        ctx.stroke();
        ctx.setLineDash([]);
        reserve(x, y, 24, 24);
        if (pane?.spikeLabel)
          labels.push({ s: pane.spikeLabel, x, y, color: color("weak"), size: 11.5, weight: 600, alpha: 1, cands: [[0, 12 + 12 * px], [0, -12 - 12 * px], ["r", 0]] });
      } else if (
        (pane ? spike === "planted" || spike === "done" : r.plant_ms !== null && t >= r.plant_ms) &&
        r.plant_u !== null &&
        r.plant_v !== null
      ) {
        reserve(r.plant_u * 1000, r.plant_v * 1000, 24, 24);
        ctx.globalAlpha = (
          pane
            ? spike === "done"
            : (r.defuse_ms !== null && t >= r.defuse_ms) ||
              (r.explode_ms !== null && t >= r.explode_ms)
        )
          ? 0.3
          : 1;
        ctx.fillStyle = color("text");
        ctx.beginPath();
        ctx.moveTo(r.plant_u * 1000, r.plant_v * 1000 - 12);
        ctx.lineTo(r.plant_u * 1000 + 10, r.plant_v * 1000 + 8);
        ctx.lineTo(r.plant_u * 1000 - 10, r.plant_v * 1000 + 8);
        ctx.closePath();
        ctx.fill();
        ctx.globalAlpha = 1;
      }
      const tk = pane ? pane.clock(t) : t;
      for (const k of index.data.kills) {
        if (pane && !pane.kill(k, t)) continue;
        const age = tk - k.t,
          hot = o.highlight?.kill === k;
        if (
          ((age >= 0 && age < 1800) || hot) &&
          k.killer_u !== null &&
          k.killer_v !== null &&
          k.victim_u !== null &&
          k.victim_v !== null
        ) {
          trace?.kills.push([k.t, k.victim]);
          ctx.strokeStyle = color(
            index.players.get(k.killer!)?.team === o.ally ? "ally" : "enemy",
          );
          ctx.globalAlpha = hot ? 1 : 1 - age / 1800;
          ctx.setLineDash([7, 5]);
          line(
            k.killer_u * 1000,
            k.killer_v * 1000,
            k.victim_u * 1000,
            k.victim_v * 1000,
            2.5,
          );
          ctx.setLineDash([]);
          ctx.globalAlpha = 1;
        }
      }
      const states = new Map<number, PaneState>();
      const hot = pane?.hot(t);
      if (trace) trace.hot = hot ? [...hot.ids].sort((a, b) => a - b) : [];
      const pulse = matchMedia("(prefers-reduced-motion: reduce)").matches ? 1 : 0.5 + 0.5 * Math.sin(performance.now() / 160);
      if (trace) trace.notes.pulse = pulse;
      for (const p of index.data.players) {
        const c = color(p.team === o.ally ? "ally" : "enemy");
        ctx.fillStyle = c;
        ctx.strokeStyle = c;
        if (pane) {
          const s = pane.state(p, t);
          states.set(p.player_state, s);
          if (trace) trace.players[p.player_state] = s.pos ? [s.still ? "still" : "pos", [s.pos.u, s.pos.v]] : s.dead ? ["dead", [s.dead.u, s.dead.v]] : ["none"];
          if (s.dead && !s.pos) {
            const x = s.dead.u * 1000,
              y = s.dead.v * 1000;
            ctx.globalAlpha = s.faded ? 0.3 : 0.75;
            line(x - 8, y - 8, x + 8, y + 8, 4);
            line(x + 8, y - 8, x - 8, y + 8, 4);
            ctx.globalAlpha = 1;
            reserve(x, y, 20, 20);
            if (hot?.ids.includes(p.player_state)) {
              ctx.strokeStyle = color(hot.color);
              ctx.lineWidth = 3;
              ctx.globalAlpha = 0.45 + 0.55 * pulse;
              circle(x, y, 18 + 6 * pulse);
              ctx.globalAlpha = 1;
            }
            continue;
          }
        }
        const paneState = pane ? states.get(p.player_state) : undefined;
        const pos = pane
          ? paneState?.pos
            ? { ...paneState.pos, angle: paneState.pos.angle ?? 0 }
            : null
          : positionAt(index, p.player_state, t);
        if (!pos) {
          if (pane) continue;
          const frame = index.tracks.get(p.player_state);
          const f = frame?.[floorIndex(frame, t)];
          // Missing/hidden coordinates are not a death. A revived player has no X.
          if (
            !f?.alive ||
            index.data.kills.some(
              (k) => k.victim === p.player_state && k.t > f.t && k.t <= t,
            )
          ) {
            const k = index.data.kills
              .filter((k) => k.victim === p.player_state && k.t <= t)
              .at(-1);
            if (k?.victim_u != null && k.victim_v != null) {
              const x = k.victim_u * 1000,
                y = k.victim_v * 1000;
              ctx.globalAlpha = 0.75;
              line(x - 8, y - 8, x + 8, y + 8, 4);
              line(x + 8, y - 8, x - 8, y + 8, 4);
              ctx.globalAlpha = 1;
            }
          }
          continue;
        }
        const [x, y] = xy(pos),
          a = (pos.angle * Math.PI) / 180;
        const still = !!paneState?.still,
          alpha = paneState?.faded || still ? 0.4 : 1,
          aimed = !still && paneState?.pos?.angle !== null;
        ctx.globalAlpha = alpha;
        if (L.trails && !pane) {
          const track = index.tracks.get(p.player_state)!;
          const end = floorIndex(track, t);
          ctx.beginPath();
          let pen = false;
          for (const f of track.slice(Math.max(0, end - 15), end + 1)) {
            if (!f.alive || f.u === null || f.v === null) {
              pen = false;
              continue;
            }
            pen
              ? ctx.lineTo(f.u * 1000, f.v * 1000)
              : ctx.moveTo(f.u * 1000, f.v * 1000);
            pen = true;
          }
          ctx.globalAlpha = 0.35;
          ctx.lineWidth = 2;
          ctx.stroke();
          ctx.globalAlpha = 1;
        }
        if (L.view && aimed) {
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.arc(
            x,
            y,
            o.crop ? 75 : 100,
            a - (22 * Math.PI) / 180,
            a + (22 * Math.PI) / 180,
          );
          ctx.closePath();
          ctx.globalAlpha = 0.17 * alpha;
          ctx.fill();
          ctx.globalAlpha = alpha;
        }
        const src = agentImage(p.agent_en),
          im = src ? images.get(src) : undefined;
        const hasImage = !!(im?.complete && im.naturalWidth),
          radius = hasImage ? 22 : 17;
        if (trace) hasImage ? trace.icons++ : trace.letters.push(p.agent_en);
        if (p.player_state === o.focus) {
          ctx.strokeStyle = color("accent");
          ctx.lineWidth = 3;
          circle(x, y, radius + 7);
          ctx.strokeStyle = c;
        }
        if (o.highlight?.player === p.player_state) {
          ctx.lineWidth = 2;
          circle(x, y, radius + 11);
        }
        if (hasImage) {
          ctx.fillStyle = color("surface");
          circle(x, y, radius + 3, true);
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, radius, 0, 2 * Math.PI);
          ctx.clip();
          if (still) ctx.globalAlpha = alpha * 0.7;
          ctx.drawImage(im!, x - radius, y - radius, radius * 2, radius * 2);
          ctx.restore();
          ctx.globalAlpha = alpha;
          ctx.lineWidth = 3;
          if (still) ctx.setLineDash([5, 5]);
          circle(x, y, radius);
          ctx.setLineDash([]);
        } else {
          ctx.fillStyle = c;
          circle(x, y, radius, true);
          ctx.fillStyle = color("map-bg");
          ctx.font = "600 15px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(agentLetters(p.agent_en, p.agent_zh, o.lang), x, y);
        }
        const ax = x + Math.cos(a) * (radius + 4),
          ay = y + Math.sin(a) * (radius + 4);
        if (aimed) {
          line(ax, ay, ax + Math.cos(a + 2.4) * 7, ay + Math.sin(a + 2.4) * 7, 3);
          line(ax, ay, ax + Math.cos(a - 2.4) * 7, ay + Math.sin(a - 2.4) * 7, 3);
        }
        if (pane) {
          reserve(x, y, 2 * radius + 6, 2 * radius + 6);
          if (L.names || hot?.ids.includes(p.player_state))
            labels.push({
              s: pane.name(p, paneState!),
              x,
              y,
              color: color(alpha < 1 ? "text-3" : "text"),
              size: 11.5,
              weight: 500,
              alpha,
              cands: [[0, radius + 11 * px], [0, -radius - 11 * px], ["r", 0], ["l", 0], [0, radius + 25 * px]],
            });
          ctx.globalAlpha = 1;
          if (paneState?.held) {
            ctx.strokeStyle = color("weak");
            ctx.lineWidth = 2.5;
            ctx.setLineDash([6, 4]);
            circle(x, y, radius + 9);
            ctx.setLineDash([]);
          }
          if (hot?.ids.includes(p.player_state)) {
            ctx.strokeStyle = color(hot.color);
            ctx.lineWidth = 3.5;
            ctx.globalAlpha = 0.45 + 0.55 * pulse;
            circle(x, y, radius + 7 + 5 * pulse);
            ctx.globalAlpha = 1;
          }
          continue;
        }
        ctx.globalAlpha = 1;
        if (L.names) {
          ctx.fillStyle = color("text");
          ctx.strokeStyle = color("map-bg");
          ctx.lineWidth = 4;
          ctx.font = "500 16px sans-serif";
          ctx.textAlign = "center";
          const name = o.lang === "en" ? p.agent_en : p.agent_zh;
          ctx.strokeText(name, x, y + radius + 19);
          ctx.fillText(name, x, y + radius + 19);
          ctx.strokeStyle = c;
        }
      }
      if (pane) {
        pane.decorate(
          {
            ctx,
            color,
            radius: 22,
            px,
            stateOf: (ps) => states.get(ps),
            circle,
            line,
            label: (s, x, y, c, size, cands, weight = 600, alpha = 1, first = false) =>
              first
                ? labels.unshift({ s, x, y, color: c, size, weight, alpha, cands })
                : labels.push({ s, x, y, color: c, size, weight, alpha, cands }),
            reserve,
            pulse,
            note: (k, v) => {
              if (!trace) return;
              const old = trace.notes[k];
              trace.notes[k] = Array.isArray(old) ? [...old, v] : old === undefined ? v : [old, v];
            },
          },
          t,
        );
        if (trace) trace.reserved = placed.map((b) => [...b] as [number, number, number, number]);
        // label avoidance (the prototype's): first free candidate inside the visible square, else clamped
        const [vx, vy] = [cx, cy];
        for (const j of labels) {
          ctx.font = `${j.weight} ${j.size * px}px ${getComputedStyle(document.body).fontFamily}`;
          const w = ctx.measureText(j.s).width + 4 * px,
            h = (j.size + 3) * px;
          const free = (b: number[]) =>
            b[0] >= vx && b[1] >= vy && b[0] + b[2] <= vx + cw && b[1] + b[3] <= vy + cw &&
            !placed.some((q) => b[0] < q[0] + q[2] && q[0] < b[0] + b[2] && b[1] < q[1] + q[3] && q[1] < b[1] + b[3]);
          let at: [number, number] | null = null;
          for (const [dx, dy] of j.cands) {
            const lx = j.x + (dx === "r" ? 22 + 4 * px + w / 2 : dx === "l" ? -22 - 4 * px - w / 2 : dx),
              ly = j.y + dy;
            if (free([lx - w / 2, ly - h / 2, w, h])) {
              at = [lx, ly];
              break;
            }
          }
          // TA-4b phase 2 (3.12 item 6): in a crowded spot, widen the search in rings around the anchor before
          // giving up; then take the inside position that overlaps least (the prototype clamped onto the first one)
          const ring: [number, number][] = [];
          if (!at)
            for (const s of [1, 1.5, 2.1, 2.8, 3.6])
              for (let k = 0; k < 16; k++) {
                const a = Math.PI / 2 + (k * Math.PI) / 8;
                ring.push([j.x + Math.cos(a) * (22 + 4 * px + w / 2) * s, j.y + Math.sin(a) * (22 + 4 * px + h / 2) * s]);
              }
          for (const [lx, ly] of ring)
            if (free([lx - w / 2, ly - h / 2, w, h])) {
              at = [lx, ly];
              break;
            }
          if (!at) {
            const inside = (lx: number, ly: number): [number, number] => [
              Math.max(vx + w / 2, Math.min(vx + cw - w / 2, lx)),
              Math.max(vy + h / 2, Math.min(vy + cw - h / 2, ly)),
            ];
            const cost = ([lx, ly]: [number, number]) =>
              placed.reduce((sum, q) => {
                const ox = Math.min(lx + w / 2, q[0] + q[2]) - Math.max(lx - w / 2, q[0]),
                  oy = Math.min(ly + h / 2, q[1] + q[3]) - Math.max(ly - h / 2, q[1]);
                return sum + (ox > 0 && oy > 0 ? ox * oy : 0);
              }, 0);
            const tries = [inside(j.x, j.y + j.cands[0][1]), ...ring.map(([lx, ly]) => inside(lx, ly))];
            at = tries.reduce((best, c) => (cost(c) < cost(best) ? c : best), tries[0]);
          }
          reserve(at[0], at[1], w, h);
          trace?.labels.push({ s: j.s, b: [at[0] - w / 2, at[1] - h / 2, w, h] });
          ctx.globalAlpha = j.alpha;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.lineWidth = 3.5 * px;
          ctx.strokeStyle = color("map-bg");
          ctx.strokeText(j.s, at[0], at[1]);
          ctx.fillStyle = j.color;
          ctx.fillText(j.s, at[0], at[1]);
          ctx.globalAlpha = 1;
        }
        (el as HTMLCanvasElement & { __labels?: unknown; __trace?: PaneTrace }).__labels = placed;
        (el as HTMLCanvasElement & { __trace?: PaneTrace }).__trace = trace!;
      }
      if (L.shots && !pane) {
        const shots = index.data.shots;
        for (
          let i = floorIndex(shots, t);
          i >= 0 && t - shots[i].t <= 160;
          i--
        ) {
          const s = shots[i],
            pos = positionAt(index, s.player_state, s.t);
          if (!pos) continue;
          const a = (pos.angle * Math.PI) / 180,
            [x, y] = xy(pos);
          ctx.strokeStyle = color(
            index.players.get(s.player_state)?.team === o.ally
              ? "ally"
              : "enemy",
          );
          ctx.globalAlpha = 1 - (t - s.t) / 160;
          line(
            x + Math.cos(a) * 26,
            y + Math.sin(a) * 26,
            x + Math.cos(a) * 170,
            y + Math.sin(a) * 170,
            2,
          );
        }
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      raf = requestAnimationFrame(render);
    }
    raf = requestAnimationFrame(render);
    return () => {
      alive = false;
      cancelAnimationFrame(raf);
    };
  }, [index, time]);
  return (
    <canvas
      className="replay-map"
      ref={canvas}
      role="img"
      aria-label={options.label}
    />
  );
}
