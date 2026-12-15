// TA-4 phase 3 (TA-4e): the static schematic of an exported assessment card (docs/TEAM_ASSESSMENT.md 3.7, 3.8;
// docs/NAV_EXPORT_SPEC.md 3). A port of `research/ai2/schematics.py` `render` (title wrapping, text measuring,
// crop, markers, label placement and avoidance, numbered key, callout names, legend, time axis) that produces the
// same SVG text for the same scene: `app/tests/schematic-parity.test.ts` compares the two byte for byte on the
// 13 local matches. The export draws the stored `team_schematics` row only (ROUND_REPLAY round 8 H1: elements and
// title, no trails, no time axis, which the store does not keep) plus the limit line of 3.8.
//
// Coordinates exist only in memory while the export renders and in the user's own exported file. The renderer is
// only used by the export (not by the round review page, TA-4b).
import { text, type Lang } from "./i18n";
import { pyFixed, strictlyLater, tenths } from "./teamwork-build";

export type Theme = "dark" | "light";
export type DrawState = "fix" | "actual";
export type UV = [number, number];

export const THEMES = {
  dark: { bg: "#14171c", text: "#eef2f6", sub: "#c9d1d9", muted: "#8b96a1", us: "#2bb5a5", them: "#ef6b63",
    fix: "#f2b134", path: "#7fd6cb", util: "#a7b1bb", outline: "#14171c", map_opacity: "0.8", map_filter: "",
    panel: "#1c2027", grid: "#3a424c" },
  light: { bg: "#f6f7f9", text: "#1b1f24", sub: "#3d4651", muted: "#66717d", us: "#0e7a6d", them: "#c0392b",
    fix: "#9a5800", path: "#2f8f84", util: "#5c6670", outline: "#f6f7f9", map_opacity: "0.55",
    map_filter: "grayscale(1)", panel: "#e9ecf0", grid: "#c3cad2" },
} as const;
type Colors = (typeof THEMES)[Theme];
type Role = "us" | "them" | "fix" | "util" | "muted" | "path";
export const WIDTHS = { desktop: 720, mobile: 343 } as const;
export const FONT = "PingFang SC, 'Helvetica Neue', Helvetica, Arial, sans-serif";

/** One drawn element of the stored row (3.6), plus the trail points the research builder has (never stored). */
export interface SceneElement {
  type: string;
  layer: "actual" | "fix";
  role: string;
  uv: UV | null;
  pts?: UV[] | null;
  r_m: number | null;
  label: [string, unknown] | null;
  req: boolean;
  label_req: boolean;
  actor: string | null;
}
/** The time axis, its labels already in the scene's language (schematics.py `timeline`). */
export interface TimelineSpec {
  t0: number;
  t1: number;
  ticks: number[];
  tick_fmt: string;
  band: { from: number; to: number; role: string; label: string } | null;
  bars: { from: number; to: number; role: string; label: string; hatch?: boolean }[];
  marks: { t: number; role: string; star?: boolean; label: string | null }[];
  events: { t: number; lane: "event" | "death"; role: string; label: string }[];
}
export interface LegendTexts {
  us: string;
  them: string;
  dead: string;
  fix: string;
  trail: string;
  star: string;
  util: string;
}
/** Everything one picture needs, in one language. */
export interface Scene {
  kind: "trade" | "retake" | "exec";
  mode: string;
  coverage: Record<string, boolean>;
  elements: SceneElement[];
  calloutNear: UV[];
  named: string[];
  title: string;
  /** Header lines after the title, each with its prefix applied: [role, text] (actual / fix / budget / limit / mode). */
  lines: [string, string][];
  timeline: TimelineSpec | null;
  label: (kind: string, arg: unknown) => string;
  mToU: (m: number) => number;
  /** Callout names in the reference order (super region, then region). */
  callouts: { u: number; v: number; text: string }[];
  legend: LegendTexts;
}
export interface RenderOptions {
  /** The map image (a data URI) inside the SVG; the parity test and the export leave it out. */
  mapHref?: string;
  /** false: no background rectangle (the export paints the background and the map under the SVG). */
  background?: boolean;
  /** The export's D5 gate (3.7, Part 6): the root also states the expected number of each correction overlay
   * (`data-need-counts`), and `band` is required only where a time axis is drawn (the stored row has none). */
  gate?: boolean;
}
export interface Rendered {
  svg: string;
  keyed: number;
  dropped: number;
  /** Where the map sits (for the map image under the SVG): SVG height, head height, crop in map units, scale. */
  layout: { width: number; height: number; headH: number; crop: [number, number, number, number]; scale: number };
}

// ---- Python-compatible formatting ----------------------------------------------------------------------------
const f1 = (x: number) => pyFixed(x, 1);
/** Python `str()` of a number that Python holds as a float (integral floats keep ".0"). */
function pyFloat(x: number): string {
  if (Number.isInteger(x)) return x.toFixed(1);
  return String(x);
}
/** A number Python may hold as int or float. */
const pyNum = (x: number, isFloat: boolean) => (isFloat ? pyFloat(x) : String(x));
export function esc(s: string): string {
  return String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
/** `json.dumps(list, ensure_ascii=False)`: ", " between items. */
function pyList(xs: string[]): string {
  return "[" + xs.map((x) => JSON.stringify(x)).join(", ") + "]";
}

// ---- text measuring and wrapping (schematics.py tw / wrap) ------------------------------------------------------
const isUpper = (ch: string) => ch !== ch.toLowerCase() && ch === ch.toUpperCase();
const isDigit = (ch: string) => /^\p{Nd}$/u.test(ch);
/** Estimated advance width in px (PingFang SC / Helvetica metrics), as `tw`. */
export function tw(s: string, size: number, bold = false): number {
  let w = 0.0;
  for (const ch of s) {
    const o = ch.codePointAt(0)!;
    if (o >= 0x2e80 || "“”‘’…".includes(ch)) w += 1.0;
    else if ("il.,:;|!'`·".includes(ch)) w += 0.3;
    else if (ch === " ") w += 0.3;
    else if ("mwMW@".includes(ch)) w += 0.88;
    else if (isUpper(ch)) w += 0.68;
    else if (isDigit(ch)) w += 0.6;
    else if ("+-–/()[]?".includes(ch)) w += 0.42;
    else w += 0.56;
  }
  return w * size * (bold ? 1.07 : 1.0);
}
const CLOSE = new Set("，。、；：！？）」』”’%,.;:!?)");
const OPEN = new Set("（「『“‘(");
const first = (s: string) => [...s][0] ?? "";
const last = (s: string) => [...s].at(-1) ?? "";
/** Greedy wrap, as `wrap`: CJK may break between any two characters, latin text at spaces; a closing mark never
 * starts a line and an opening mark never ends one. */
export function wrap(s: string, width: number, size: number, bold = false): string[] {
  const lines: string[] = [];
  let cur: string[] = [];
  const tokens: string[] = [];
  let buf = "";
  for (const ch of s) {
    if (ch.codePointAt(0)! >= 0x2e80) {
      if (buf) {
        tokens.push(buf);
        buf = "";
      }
      tokens.push(ch);
    } else if (ch === " ") {
      buf += ch;
      tokens.push(buf);
      buf = "";
    } else buf += ch;
  }
  if (buf) tokens.push(buf);
  for (const t of tokens) {
    if (cur.length && tw(cur.join("") + t, size, bold) > width) {
      const carry: string[] = [];
      if (CLOSE.has(first(t))) {
        while (cur.length > 1 && CLOSE.has(first(cur[cur.length - 1]))) carry.unshift(cur.pop()!);
        if (cur.length > 1) carry.unshift(cur.pop()!);
      }
      while (cur.length > 1 && OPEN.has(last(cur[cur.length - 1]))) carry.unshift(cur.pop()!);
      lines.push(cur.join("").trimEnd());
      cur = [...carry, t];
      cur[0] = cur[0].trimStart();
    } else cur.push(t);
  }
  if (cur.join("").trim()) lines.push(cur.join("").trimEnd());
  return lines;
}

// ---- geometry ----------------------------------------------------------------------------------------------------
class Box {
  constructor(
    public x0: number,
    public y0: number,
    public x1: number,
    public y1: number,
  ) {}
  hits(o: Box, pad = 2.0) {
    return this.x0 < o.x1 + pad && o.x0 < this.x1 + pad && this.y0 < o.y1 + pad && o.y0 < this.y1 + pad;
  }
  inside(o: Box, inset = 1.0) {
    return this.x0 >= o.x0 + inset && this.y0 >= o.y0 + inset && this.x1 <= o.x1 - inset && this.y1 <= o.y1 - inset;
  }
}
const boxDist = (px: number, py: number, b: Box) =>
  Math.hypot(Math.max(b.x0 - px, 0, px - b.x1), Math.max(b.y0 - py, 0, py - b.y1));
const DIRS: [number, number][] = [[1, -1], [1, 1], [-1, -1], [-1, 1], [0, -1], [0, 1], [1, 0], [-1, 0]];
/** First free spot: 8 directions next to the marker, then two outer rings with a leader line (`place_label`). */
function placeLabel(
  x: number, y: number, rr: number, w: number, h: number, inner: Box, obstacles: Box[], placed: Box[],
  others: [number, number][] = [],
): [number, number, boolean] | null {
  const gaps = [3, 22, 44];
  for (let ring = 0; ring < gaps.length; ring++) {
    for (const [dx, dy] of DIRS) {
      const d = rr + gaps[ring];
      const cx = x + dx * d, cy = y + dy * d;
      const bx = dx > 0 ? cx : dx < 0 ? cx - w : cx - w / 2;
      const by = dy < 0 ? cy - h : dy > 0 ? cy : cy - h / 2;
      const b = new Box(bx, by, bx + w, by + h);
      if (b.inside(inner) && !obstacles.some((o) => b.hits(o)) && !placed.some((o) => b.hits(o))) {
        const own = boxDist(x, y, b);
        if (ring === 0 && others.some(([ox, oy]) => boxDist(ox, oy, b) < own + 4)) continue;
        return [bx, by, ring > 0];
      }
    }
  }
  return null;
}
const clampToBox = (x: number, y: number, b: Box): [number, number] => [
  Math.min(Math.max(x, b.x0), b.x1),
  Math.min(Math.max(y, b.y0), b.y1),
];
/** Square crop (map units) holding every required element in full, plus a margin on each side (`crop_for`). */
export function cropFor(scene: Scene, minSize = 0.16, margin = 0.14): [number, number, number, number] {
  const pts: UV[] = [];
  for (const e of scene.elements) {
    if (!e.req) continue;
    if (e.uv !== null) {
      const rad = e.r_m ? scene.mToU(e.r_m) : 0.0;
      pts.push([e.uv[0] - rad, e.uv[1] - rad], [e.uv[0] + rad, e.uv[1] + rad]);
    }
    if (e.pts) pts.push(...e.pts);
  }
  const us = pts.map((p) => p[0]), vs = pts.map((p) => p[1]);
  const span = Math.max(Math.max(...us) - Math.min(...us), Math.max(...vs) - Math.min(...vs), minSize);
  const size = span * (1 + 2 * margin);
  const cx = (Math.min(...us) + Math.max(...us)) / 2, cy = (Math.min(...vs) + Math.max(...vs)) / 2;
  return [cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2];
}
/** The coverage key a drawn correction element stands for (`overlay_of`). */
export function overlayOf(kind: Scene["kind"], e: SceneElement): string | null {
  if (e.layer !== "fix") return null;
  return ({ ghost: kind === "retake" ? "wait" : "ghost", ring: "ring", star: "star" } as Record<string, string>)[e.type] ?? null;
}
/** The required content of one state (`Scene.needs`): actors and the correction overlays. */
export function needs(scene: Scene, state: DrawState): [string[], string[]] {
  const actors = [...new Set([...scene.elements.filter((e) => e.actor && e.req).map((e) => e.actor!), ...scene.named])].sort();
  const overlays = state === "fix" ? Object.keys(scene.coverage).filter((k) => scene.coverage[k]).sort() : [];
  return [actors, overlays];
}

// ---- SVG pieces --------------------------------------------------------------------------------------------------
function textEl(
  x: number, y: number, s: string, size: number, fill: string, outline: string, req: boolean, weight: number,
  anchor = "start", stroke = 3,
) {
  const st = stroke ? ` stroke="${outline}" stroke-width="${stroke}" paint-order="stroke" stroke-linejoin="round"` : "";
  return (
    `<text data-req="${req ? 1 : 0}" x="${f1(x)}" y="${f1(y)}" font-size="${size}" font-weight="${weight}"` +
    ` text-anchor="${anchor}" fill="${fill}"${st}>${esc(s)}</text>`
  );
}
function star(x: number, y: number, r: number, col: string, outline: string, req: string) {
  const pts: string[] = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rad = i % 2 === 0 ? r : r * 0.45;
    pts.push(`${f1(x + rad * Math.cos(a))},${f1(y + rad * Math.sin(a))}`);
  }
  return `<polygon data-req="${req}" points="${pts.join(" ")}" fill="${col}" stroke="${outline}" stroke-width="1.5"/>`;
}
function legendSymbol(kind: string, x: number, xFloat: boolean, y: number, col: string, outline: string) {
  const X = (v: number, isF = xFloat) => pyNum(v, isF);
  if (kind === "dot")
    return `<circle cx="${X(x)}" cy="${f1(y)}" r="5.5" fill="${col}" stroke="${outline}" stroke-width="1.5"/>`;
  if (kind === "dead")
    return (
      `<circle cx="${X(x)}" cy="${f1(y)}" r="5.5" fill="${col}"/><path d="M${pyFloat(x - 3.5)},${f1(y - 3.5)}L${pyFloat(x + 3.5)},${f1(y + 3.5)}` +
      `M${pyFloat(x + 3.5)},${f1(y - 3.5)}L${pyFloat(x - 3.5)},${f1(y + 3.5)}" stroke="${outline}" stroke-width="2"/>`
    );
  if (kind === "star") return star(x, y, 6.5, col, outline, "0");
  if (kind === "util")
    return `<circle cx="${X(x)}" cy="${f1(y)}" r="4.5" fill="${col}" stroke="${outline}" stroke-width="1.5"/>`;
  if (kind === "ghost")
    return `<circle cx="${X(x)}" cy="${f1(y)}" r="5.5" fill="${col}" fill-opacity="0.2" stroke="${col}" stroke-width="2" stroke-dasharray="3 2"/>`;
  return `<line x1="${X(x - 7)}" y1="${f1(y)}" x2="${X(x + 7)}" y2="${f1(y)}" stroke="${col}" stroke-width="3"/>`;
}
const roleColor = (C: Colors, role: string) => C[role as Role];

function tickText(fmt: string, t: number): string {
  if (fmt === "+{t}") return `+${t}`;
  if (fmt === "{t:+d}") return `${t < 0 ? "-" : "+"}${Math.abs(t)}`;
  throw Error(`tick format ${fmt}`);
}
function timelineSvg(scene: Scene, C: Colors, outW: number, pad: number, fs: number, state: DrawState): [string, number] {
  let tl = scene.timeline!;
  if (state === "actual") tl = { ...tl, band: null, bars: [], marks: tl.marks.filter((m) => m.role !== "fix") };
  const x0 = pad + 4, x1 = outW - pad - 4;
  const X = (t: number) => x0 + ((t - tl.t0) / (tl.t1 - tl.t0)) * (x1 - x0);
  const parts: string[] = [];
  const boxes: Box[] = [];
  const top = 6.0;
  const yBandLabel = top + fs;
  const yBar = yBandLabel + 6;
  const barH = 14;
  const yEv = yBar + barH + 12;
  const yDeath = yEv + 18;
  const yAxis = yDeath + 14;
  if (tl.band) {
    const bd = tl.band;
    parts.push(
      `<rect data-req="1" data-overlay="band" x="${f1(X(bd.from))}" y="${f1(yBar)}" width="${f1(X(bd.to) - X(bd.from))}"` +
        ` height="${f1(yAxis - yBar)}" fill="${C.fix}" fill-opacity="0.18"/>`,
    );
    const lab = bd.label;
    const w = tw(lab, fs);
    const bx = Math.min(Math.max(X((bd.from + bd.to) / 2) - w / 2, x0), x1 - w);
    parts.push(textEl(bx, yBandLabel, lab, fs, C.fix, C.bg, true, 600, "start", 0));
    boxes.push(new Box(bx, yBandLabel - fs, bx + w, yBandLabel + 2));
  }
  for (const b of tl.bars) {
    const hatch = b.hatch ? ' stroke-dasharray="4 3"' : "";
    const fillOp = b.hatch ? "0.15" : "0.45";
    parts.push(
      `<rect data-req="1" x="${f1(X(b.from))}" y="${f1(yBar)}" width="${f1(Math.max(1.0, X(b.to) - X(b.from)))}"` +
        ` height="${barH}" fill="${C.fix}" fill-opacity="${fillOp}" stroke="${C.fix}" stroke-width="1.5"${hatch}/>`,
    );
    const lab = b.label;
    const w = tw(lab, fs);
    let bx = X((b.from + b.to) / 2) - w / 2;
    bx = Math.min(Math.max(bx, x0), x1 - w);
    const bb = new Box(bx, yBandLabel - fs, bx + w, yBandLabel + 2);
    if (!boxes.some((o) => bb.hits(o))) {
      parts.push(textEl(bx, yBandLabel, lab, fs, C.fix, C.bg, true, 600, "start", 0));
      boxes.push(bb);
    }
  }
  parts.push(`<line x1="${f1(x0)}" y1="${f1(yAxis)}" x2="${f1(x1)}" y2="${f1(yAxis)}" stroke="${C.muted}"/>`);
  for (const t of tl.ticks) {
    const s = tickText(tl.tick_fmt, t);
    parts.push(`<line x1="${f1(X(t))}" y1="${f1(yAxis)}" x2="${f1(X(t))}" y2="${f1(yAxis + 4)}" stroke="${C.muted}"/>`);
    parts.push(textEl(X(t), yAxis + 4 + fs, s, fs - 1, C.muted, C.bg, false, 400, "middle", 0));
  }
  for (const m of tl.marks) {
    const col = roleColor(C, m.role);
    if (m.star) {
      parts.push(star(X(m.t) + 9, yEv, 7, col, C.bg, "1").replace("<polygon ", '<polygon data-overlay="star" '));
      continue;
    }
    parts.push(
      `<line data-req="1" x1="${f1(X(m.t))}" y1="${f1(yBar - 2)}" x2="${f1(X(m.t))}" y2="${f1(yAxis)}" stroke="${col}" stroke-width="2.5"/>`,
    );
  }
  const labelRows: Box[][] = [];
  const yLab0 = yAxis + 4 + fs + 8;
  const pending: [number, string, string][] = [];
  for (const ev of [...tl.events].sort((a, b) => a.t - b.t)) {
    const x = X(Math.min(Math.max(ev.t, tl.t0), tl.t1));
    const yy = ev.lane === "event" ? yEv : yDeath;
    const col = roleColor(C, ev.role);
    if (ev.lane === "death")
      parts.push(
        `<path data-req="1" d="M${f1(x - 4)},${f1(yy - 4)}L${f1(x + 4)},${f1(yy + 4)}M${f1(x + 4)},${f1(yy - 4)}L${f1(x - 4)},${f1(yy + 4)}"` +
          ` stroke="${col}" stroke-width="2.4"/>`,
      );
    else parts.push(`<circle data-req="1" cx="${f1(x)}" cy="${f1(yy)}" r="4" fill="${col}"/>`);
    pending.push([x, ev.label, col]);
  }
  for (const m of tl.marks) if (m.label) pending.push([X(m.t), m.label, roleColor(C, m.role)]);
  pending.sort((a, b) => (a[0] - b[0]) || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0));
  for (const [x, label, col] of pending) {
    const w = tw(label, fs) + 4;
    const bx = Math.min(Math.max(x - w / 2, x0), x1 - w);
    let row = 0;
    for (;;) {
      if (row === labelRows.length) labelRows.push([]);
      if (!labelRows[row].some((o) => new Box(bx, 0, bx + w, 1).hits(new Box(o.x0, 0, o.x1, 1), 4))) break;
      row += 1;
    }
    labelRows[row].push(new Box(bx, 0, bx + w, 1));
    const yy = yLab0 + row * (fs * 1.45) + fs;
    parts.push(`<line x1="${f1(x)}" y1="${f1(yAxis)}" x2="${f1(x)}" y2="${f1(yy - fs)}" stroke="${col}" stroke-width="0.8" opacity="0.5"/>`);
    parts.push(textEl(bx + 2, yy, label, fs, col, C.bg, true, 500, "start", 0));
  }
  const h = yLab0 + labelRows.length * fs * 1.45 + 8;
  return [parts.join(""), h];
}

/** SVG text plus the layout report, as `render(scene, lang, theme, width, embed, state)`. */
export function renderSchematic(
  scene: Scene, theme: Theme, width: number, state: DrawState = "fix", opts: RenderOptions = {},
): Rendered {
  const C = THEMES[theme];
  const mobile = width < 500;
  const [fsTitle, fsBody, fsLabel, fsSmall] = mobile ? [15, 12.5, 11.5, 10.5] : [19, 14.5, 13, 12];
  const pad = mobile ? 12 : 16;
  const outW = width;
  const head: string[] = [];
  let y = pad + fsTitle;
  for (const ln of wrap(scene.title, outW - 2 * pad, fsTitle, true)) {
    head.push(`<text data-req="1" x="${pad}" y="${f1(y)}" font-size="${fsTitle}" font-weight="700" fill="${C.text}">${esc(ln)}</text>`);
    y += fsTitle * 1.45;
  }
  y += 4;
  const color: Record<string, string> = { actual: C.sub, fix: C.fix, budget: C.fix, limit: C.muted, mode: C.fix };
  for (const [role, s] of scene.lines) {
    if (state === "actual" && role !== "actual") continue;
    for (const ln of wrap(s, outW - 2 * pad, fsBody, role === "mode")) {
      const weight = role === "mode" ? ' font-weight="600"' : "";
      head.push(`<text data-req="1" x="${pad}" y="${f1(y)}" font-size="${fsBody}" fill="${color[role]}"${weight}>${esc(ln)}</text>`);
      y += fsBody * 1.45;
    }
    y += 3;
  }
  const headH = y + pad / 2;
  const [x0, y0, x1, y1] = cropFor(scene);
  const mw = outW;
  const scale = mw / (x1 - x0);
  const P = (uv: UV): [number, number] => [(uv[0] - x0) * scale, (uv[1] - y0) * scale];
  const inner = new Box(2, 2, mw - 2, mw - 2);
  const items: string[] = [], obstacles: Box[] = [], labels: string[] = [];
  const keyed: [number, string, string][] = [];
  const dropped: string[] = [];
  const rMark = mobile ? 6 : 8;
  for (const e of scene.elements) {
    if (e.type !== "trail" || !e.pts || e.pts.length < 2) continue;
    const pts = e.pts.map(P);
    const keep: [number, number][] = [];
    for (const p of [...pts].reverse()) {
      if (!(inner.x0 + 1 <= p[0] && p[0] <= inner.x1 - 1 && inner.y0 + 1 <= p[1] && p[1] <= inner.y1 - 1)) break;
      keep.push(p);
    }
    keep.reverse();
    if (keep.length >= 2) {
      const col = e.role === "path" ? C.path : roleColor(C, e.role);
      const op = e.role === "path" ? "0.55" : "0.9";
      const d = keep.map(([px, py], i) => (i === 0 ? "M" : "L") + `${f1(px)},${f1(py)}`).join(" ");
      items.push(
        `<path data-req="0" d="${d}" fill="none" stroke="${col}" stroke-width="${e.role === "path" ? 2 : 3}"` +
          ` opacity="${op}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
  }
  type Mark = [SceneElement, number, number, number];
  const marks: Mark[] = [];
  for (const e of scene.elements) {
    if (e.type === "trail" || (state === "actual" && e.layer === "fix")) continue;
    const [x, yy] = P(e.uv!);
    const req = e.req ? "1" : "0";
    const ov = overlayOf(scene.kind, e);
    const tag = (e.actor && e.req ? ` data-actor="${esc(e.actor)}"` : "") + (ov ? ` data-overlay="${ov}"` : "");
    if (
      !e.req &&
      !(inner.x0 + rMark + 2 <= x && x <= inner.x1 - rMark - 2 && inner.y0 + rMark + 2 <= yy && yy <= inner.y1 - rMark - 2)
    ) {
      dropped.push(e.type);
      continue;
    }
    let rr: number;
    if (e.type === "ring") {
      const rad = scene.mToU(e.r_m!) * scale;
      items.push(
        `<circle data-req="${req}"${tag} cx="${f1(x)}" cy="${f1(yy)}" r="${f1(rad)}" fill="${C.fix}" fill-opacity="0.16"` +
          ` stroke="${C.fix}" stroke-width="2.5" stroke-dasharray="6 5"/>`,
      );
      obstacles.push(new Box(x - 3, yy - 3, x + 3, yy + 3));
      marks.push([e, x, yy - rad, 4]);
      continue;
    }
    if (e.type === "ghost") {
      items.push(
        `<circle data-req="${req}"${tag} cx="${f1(x)}" cy="${f1(yy)}" r="${rMark + 3}" fill="${C.fix}" fill-opacity="0.22"` +
          ` stroke="${C.fix}" stroke-width="2.5" stroke-dasharray="5 4"/>`,
      );
      rr = rMark + 4;
    } else if (e.type === "star") {
      const sx = x + rMark + 8, sy = yy - rMark - 8;
      items.push(star(sx, sy, mobile ? 9 : 11, C.fix, C.outline, req).replace("<polygon ", `<polygon${tag} `));
      obstacles.push(new Box(sx - 12, sy - 12, sx + 12, sy + 12));
      marks.push([e, sx, sy, 12]);
      continue;
    } else if (e.type === "spike") {
      items.push(
        `<rect data-req="${req}" x="${f1(x - 6)}" y="${f1(yy - 6)}" width="12" height="12" transform="rotate(45 ${f1(x)} ${f1(yy)})"` +
          ` fill="${C.them}" stroke="${C.outline}" stroke-width="2"/>`,
      );
      rr = 9;
    } else if (e.type === "util") {
      items.push(`<circle data-req="${req}" cx="${f1(x)}" cy="${f1(yy)}" r="4.5" fill="${C.util}" stroke="${C.outline}" stroke-width="1.5"/>`);
      rr = 5;
    } else if (e.type === "death") {
      const col = roleColor(C, e.role);
      items.push(
        `<circle data-req="${req}"${tag} cx="${f1(x)}" cy="${f1(yy)}" r="${rMark}" fill="${col}" stroke="${C.outline}" stroke-width="2"/>` +
          `<path data-req="${req}" d="M${f1(x - 5)},${f1(yy - 5)}L${f1(x + 5)},${f1(yy + 5)}M${f1(x + 5)},${f1(yy - 5)}L${f1(x - 5)},${f1(yy + 5)}"` +
          ` stroke="${C.outline}" stroke-width="2.5"/>`,
      );
      rr = rMark + 1;
    } else {
      const col = roleColor(C, e.role);
      items.push(`<circle data-req="${req}"${tag} cx="${f1(x)}" cy="${f1(yy)}" r="${rMark}" fill="${col}" stroke="${C.outline}" stroke-width="2"/>`);
      rr = rMark + 1;
    }
    obstacles.push(new Box(x - rr, yy - rr, x + rr, yy + rr));
    marks.push([e, x, yy, rr]);
  }
  // labels: required first, then optional, each placed after the crop is fixed
  const order = marks
    .filter((m) => m[0].label)
    .map((m, i) => ({ m, i, k1: m[0].label_req ? 0 : 1, k2: m[0].type === "util" ? 1 : 0 }))
    .sort((a, b) => a.k1 - b.k1 || a.k2 - b.k2 || a.i - b.i)
    .map((o) => o.m);
  const placed: Box[] = [];
  for (const [e, x, yy, rr] of order) {
    const [kind, arg] = e.label!;
    const label = scene.label(kind, arg);
    const w = tw(label, fsLabel, true) + 4, h = fsLabel * 1.42 + 3;
    const others = marks.filter((m2) => m2[0] !== e).map((m2) => [m2[1], m2[2]] as [number, number]);
    const spot = placeLabel(x, yy, rr, w, h, inner, obstacles, placed, others);
    const col = e.layer === "fix" ? C.fix : e.type !== "util" ? C.text : C.sub;
    if (spot) {
      const [bx, by, leader] = spot;
      const b = new Box(bx, by, bx + w, by + h);
      placed.push(b);
      if (leader) {
        const [lx, ly] = clampToBox(x, yy, b);
        items.push(
          `<line data-req="${e.label_req ? 1 : 0}" x1="${f1(x)}" y1="${f1(yy)}" x2="${f1(lx)}" y2="${f1(ly)}" stroke="${col}"` +
            ` stroke-width="1.2" opacity="0.8"/>`,
        );
      }
      labels.push(textEl(bx + 2, by + 1.5 + fsLabel * 1.06, label, fsLabel, col, C.outline, e.label_req, 600));
    } else if (e.label_req) {
      const n = keyed.length + 1;
      const [bx, by] = placeLabel(x, yy, rr, 15, 15, inner, obstacles, placed, others) ?? [x + rr, yy - rr - 15, false];
      placed.push(new Box(bx, by, bx + 15, by + 15));
      labels.push(
        `<circle data-req="1" data-badge="${n}" cx="${f1(bx + 7.5)}" cy="${f1(by + 7.5)}" r="7.5" fill="${col}"/>` +
          textEl(bx + 7.5, by + 11.5, String(n), 10.5, C.bg, col, true, 700, "middle", 0).replace("<text ", `<text data-badge="${n}" `),
      );
      keyed.push([n, label, col]);
    } else dropped.push(label);
  }
  // callout names: optional context, only where they fit
  const span = x1 - x0;
  for (const c of scene.callouts) {
    if (!scene.calloutNear.some(([u, v]) => Math.abs(c.u - u) < span * 0.45 && Math.abs(c.v - v) < span * 0.45)) continue;
    const [x, yy] = P([c.u, c.v]);
    const w = tw(c.text, fsSmall) + 4, h = fsSmall * 1.42 + 3;
    const b = new Box(x - w / 2, yy - h / 2, x + w / 2, yy + h / 2);
    if (b.inside(inner) && ![...obstacles, ...placed].some((o) => b.hits(o, 3))) {
      placed.push(b);
      labels.unshift(textEl(x, yy - h / 2 + 1.5 + fsSmall * 1.06, c.text, fsSmall, C.muted, C.outline, false, 400, "middle"));
    }
  }
  // legend: only what this picture actually draws, then the numbered key
  const has = marks.map((m) => [m[0].type, m[0].role]);
  const L = scene.legend;
  const legItems: [string, string, string][] = [["dot", C.us, L.us]];
  if (has.some(([t, r]) => t === "marker" && r === "them")) legItems.push(["dot", C.them, L.them]);
  if (has.some(([t]) => t === "death")) legItems.push(["dead", C.us, L.dead]);
  if (has.some(([t]) => t === "ghost" || t === "ring")) legItems.push(["ghost", C.fix, L.fix]);
  if (has.some(([t]) => t === "star")) legItems.push(["star", C.fix, L.star]);
  if (has.some(([t]) => t === "util")) legItems.push(["util", C.util, L.util]);
  if (items.some((it) => it.includes('<path data-req="0"'))) legItems.push(["line", C.us, L.trail]);
  const leg: string[] = [];
  let ly = 10.0;
  let lx = pad, lxFloat = false;
  const rowH = fsSmall * 1.7;
  for (const [kind, col, label] of legItems) {
    const w = 18 + tw(label, fsSmall) + 14;
    if (lx + w > outW - pad) {
      lx = pad;
      lxFloat = false;
      ly = ly + rowH;
    }
    leg.push(legendSymbol(kind, lx + 7, lxFloat, ly + fsSmall * 0.55, col, C.outline));
    leg.push(textEl(lx + 18, ly + fsSmall * 0.95, label, fsSmall, C.sub, C.bg, true, 400, "start", 0));
    lx += w;
    lxFloat = true;
  }
  ly += rowH;
  for (const [n, label, col] of keyed) {
    for (const ln of wrap(`${n}  ${label}`, outW - 2 * pad, fsSmall)) {
      leg.push(textEl(pad, ly + fsSmall, ln, fsSmall, col, C.bg, true, 600, "start", 0));
      ly += fsSmall * 1.4;
    }
  }
  const legH = ly + 4;
  const [tlSvg, tlH] = scene.timeline ? timelineSvg(scene, C, outW, pad, fsSmall, state) : ["", 0];
  const H = headH + mw + legH + tlH + pad / 2;
  const [needA, allO] = needs(scene, state);
  // the stored row keeps `band` coverage but no time axis (round 8 H1): the gate does not ask for what cannot be drawn
  const needO = opts.gate ? allO.filter((o) => o !== "band" || !!scene.timeline?.band) : allO;
  let counts = "";
  if (opts.gate) {
    // 3.7 / Part 6: every required overlay instance is counted, not only its kind (one of three wait circles).
    const n: Record<string, number> = {};
    if (state === "fix")
      for (const e of scene.elements) {
        const ov = overlayOf(scene.kind, e);
        if (ov && e.req) n[ov] = (n[ov] ?? 0) + 1;
      }
    if (state === "fix" && scene.timeline?.band) n.band = 1;
    counts = ` data-need-counts="${esc(JSON.stringify(n))}"`;
  }
  const filt = C.map_filter ? ` style="filter:${C.map_filter}"` : "";
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${outW}" height="${pyFixed(H, 0)}" viewBox="0 0 ${outW} ${pyFixed(H, 0)}"` +
      ` font-family="${FONT}" data-kind="${scene.kind}" data-mode="${scene.mode}" data-state="${state}"` +
      ` data-need-actors="${esc(pyList(needA))}" data-need-overlays="${esc(pyList(needO))}"${counts}>`,
    ...(opts.background === false ? [] : [`<rect width="100%" height="100%" fill="${C.bg}"/>`]),
    `<g data-sec="head" data-w="${outW}" data-h="${f1(headH)}">${head.join("")}</g>`,
    `<g data-sec="map" transform="translate(0,${f1(headH)})" data-w="${mw}" data-h="${mw}">`,
    `<svg width="${mw}" height="${mw}" overflow="hidden">`,
    ...(opts.mapHref
      ? [
          `<image href="${opts.mapHref}" x="${f1(-x0 * scale)}" y="${f1(-y0 * scale)}" width="${f1(scale)}" height="${f1(scale)}"` +
            ` opacity="${C.map_opacity}"${filt}/>`,
        ]
      : []),
    ...items,
    ...labels,
    "</svg>",
    `<rect data-frame="1" x="0" y="0" width="${mw}" height="${mw}" fill="none" stroke="${C.grid}"/></g>`,
    `<g data-sec="legend" transform="translate(0,${f1(headH + mw)})" data-w="${outW}" data-h="${f1(legH)}">${leg.join("")}</g>`,
    tlSvg
      ? `<g data-sec="time" transform="translate(0,${f1(headH + mw + legH)})" data-w="${outW}" data-h="${f1(tlH)}">${tlSvg}</g>`
      : "",
    "</svg>",
  ].join("\n");
  return {
    svg,
    keyed: keyed.length,
    dropped: dropped.length,
    layout: { width: outW, height: Number(pyFixed(H, 0)), headH, crop: [x0, y0, x1, y1], scale },
  };
}

// ---- the stored row (team_schematics, 3.6) as an export scene ---------------------------------------------------
/** One drawn `team_schematics` row as the native `team_schematics` command gives it (coordinates in memory only). */
export interface StoredSchematic {
  round: number;
  principle: string;
  kind: "trade" | "retake" | "exec";
  mode: string;
  coverage: Record<string, boolean>;
  elements: SceneElement[];
  near: number[];
}
/** The command's answer for one match and team. `state: "old"` = no table or an unknown layout (re-import). */
export interface StoredSchematics {
  state: "ok" | "old" | "unsupported";
  map: string | null;
  /** `x_multiplier` of the map's minimap calibration: metres -> map units is m * 100 * |x|. */
  x_multiplier: number | null;
  rows: StoredSchematic[];
}
type Who = { who: string };
/** The element label from its stored, language-independent argument (round_replay_proto.py `label_text`), in the
 * frozen copy (`teamwork.replay.static.*`); players by their localized agent name. */
export function storedLabel(lang: Lang, kind: Scene["kind"], label: string, arg: unknown, name: (eng: string) => string) {
  const T = (key: string, vars: Record<string, unknown> = {}) => text(lang, `teamwork:replay.static.${key}`, vars);
  const a = arg as Who & Record<string, unknown>;
  if (label === "agent") return name(a.who);
  if (label === "kind") return text(lang, `tactics:kind.${String(arg)}`);
  const table: Record<string, Record<string, () => string>> = {
    trade: {
      victim: () => T("t_l_victim", { victim: name(a.who) }),
      killer: () => T("t_l_killer", { killer: name(a.who) }),
      near: () => T("t_l_near", { near: name(a.who), m: a.m }),
      ghost: () => T("t_l_ghost"),
    },
    retake: {
      spike: () => T("r_l_spike"),
      // the stored time keeps its sign ("+2.3"), which the frozen label shows as it is
      arr: () => T("r_l_arr", { who: name(a.who), t: a.t }),
      wait: () => T("r_l_wait", { who: name(a.who) }),
      anchor: () => T("r_l_anchor", { who: name(a.who), site: a.site }),
      dead: () => T("r_l_dead", { who: name(a.who), t: a.clock }),
    },
    exec: {
      entrant: () => T("e_l_entrant", { who: name(a.who) }),
      killer: () => T("e_l_killer", { who: name(a.who) }),
      ring: () => T("e_l_ring"),
      star: () => T("e_l_star"),
      dead: () => T("e_l_dead", { who: name(a.who) }),
    },
  };
  const f = table[kind]?.[label];
  if (!f) throw Error(`schematic label ${kind}.${label}`);
  return f();
}
/** The limit line of the exported picture (3.8: "带图例、编号说明和限制行"), from the frozen static keys. */
export function limitLine(lang: Lang, row: StoredSchematic, name: (eng: string) => string): string {
  const T = (key: string, vars: Record<string, unknown> = {}) => text(lang, `teamwork:replay.static.${key}`, vars);
  const who = (label: string) => {
    const e = row.elements.find((x) => x.label?.[0] === label);
    return e ? name((e.label![1] as Who).who) : "";
  };
  let body: string;
  if (row.kind === "trade")
    body = row.coverage.ghost ? T("t_lim_ghost", { victim: who("victim"), killer: who("killer") }) : T("t_lim_actual");
  else if (row.kind === "retake") body = T("r_lim");
  else body = row.coverage.ring ? T("e_lim_ring") : T("e_lim_timing");
  return T("p_limit") + body;
}
/** Callout names of a map for the scene, in the reference order of `MapRef` (super region, then region). */
export function orderCallouts<C extends { lane: string; region: string }>(list: C[]): C[] {
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...list].sort((a, b) => cmp(a.lane, b.lane) || cmp(a.region, b.region));
}
/** The export scene of a stored row (round_replay_proto.py `record_scene`: no trails, no header text, no time axis),
 * plus the limit line. `team` is the row's team; actors become "us:Agent" / "them:Agent". */
export function storedScene(
  lang: Lang,
  row: StoredSchematic,
  team: string,
  xMultiplier: number,
  callouts: { u: number; v: number; text: string }[],
  name: (eng: string) => string,
  withLimit = true,
): Scene {
  const actor = (eng: string) => {
    const i = eng.indexOf(" ");
    return `${eng.slice(0, i) === team ? "us" : "them"}:${eng.slice(i + 1)}`;
  };
  const elements: SceneElement[] = row.elements.map((e) => ({
    ...e,
    uv: e.uv === null ? null : [e.uv[0], e.uv[1]],
    pts: null,
    actor: e.actor ? actor(e.actor) : null,
  }));
  const T = (key: string) => text(lang, `teamwork:replay.static.${key}`);
  return {
    kind: row.kind,
    mode: row.mode,
    coverage: row.coverage,
    elements,
    calloutNear: row.near.map((i) => elements[i].uv!),
    named: [],
    title: text(lang, `teamwork:replay.static.title_${row.kind}`, { r: row.round }),
    lines: withLimit ? [["limit", limitLine(lang, row, name)]] : [],
    timeline: null,
    label: (kind, arg) => storedLabel(lang, row.kind, kind, arg, name),
    mToU: (m) => m * 100 * Math.abs(xMultiplier),
    callouts,
    legend: {
      us: T("legend_us"), them: T("legend_them"), dead: T("legend_dead"), fix: T("legend_fix"),
      trail: T("legend_trail"), star: T("legend_star"), util: T("legend_util"),
    },
  };
}

/** The facts of a retake view in the round replay response (A.7 `f`, `rt`, the `could_group` budget moment) and its
 * round (`clk`, `res`, `sum.plant`) that the static retake lines read. Times stay as the response gives them. */
export interface RetakeFacts {
  site: string;
  /** [buy_end, plant, end] of the round, ms. */
  clk: [number, number | null, number];
  res: string;
  alive: number;
  /** [label "Team Agent", "+N.N"] in arrival order. */
  arrivals: [string, string][];
  anchors: string[];
  utilBefore: boolean;
  /** The `could_group` budget moment: its time and `f` (status ok / short / late, last, spare_ms), if any. */
  budget: { t: number; f: { status?: string; last?: string; spare_ms?: number } } | null;
}
/** TA-4b carry-over (b): the header lines of the static retake picture, in the order of `schematics.py` `retake`
 * (actual, fix, budget, limit, mode), from the frozen `replay.static.r_*` keys. Arrivals at the same time read
 * `r_actual_plain` (no "先后", no gaps), chosen like `assessment.round.them_arrivals_plain` (`strictlyLater`). The
 * response has no per-retaker waiting spots, so the "no sample" line (`r_fix_nosample`) is not written: a retake
 * without a budget moment gets its actual line and the limit line only. */
export function retakeLines(
  lang: Lang,
  fx: RetakeFacts,
  name: (eng: string) => string,
  limit: string | null,
): [string, string][] {
  const T = (key: string, vars: Record<string, unknown> = {}) => text(lang, `teamwork:replay.static.${key}`, vars);
  const sep = text(lang, "teamwork:replay.list.sep");
  const plant = fx.clk[1];
  const clockOf = (ms: number) => {
    const left = Math.max(0, Math.ceil((100000 - (ms - fx.clk[0])) / 1000));
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  };
  const times = fx.arrivals.map(([, t]) => t);
  const ms = times.map((t) => Math.round(Number(String(t).replace("+", "")) * 1000));
  const arrivals = fx.arrivals.map(([who, t]) => `${name(who)} ${t}`).join(sep) + (lang === "zh-CN" ? " 秒" : " s");
  const base = { site: fx.site, clock: plant == null ? "" : clockOf(plant), alive: fx.alive, arrivals };
  const actual = [
    strictlyLater(times) && times.length > 1
      ? T("r_actual", { ...base, gaps: ms.slice(1).map((m, i) => tenths(m - ms[i])).join(sep) })
      : T("r_actual_plain", base),
  ];
  if (fx.anchors.length)
    actual.push(T("r_actual_anchors", { site: fx.site, n: fx.anchors.length, who: fx.anchors.map(name).join(sep) }));
  actual.push(T(fx.utilBefore ? "r_actual_util" : "r_actual_no_util"));
  actual.push(T("r_actual_result", { result: text(lang, `teamwork:replay.result.${fx.res}`) }));
  const join = (parts: string[]) => parts.join(lang === "zh-CN" ? "" : " ");
  const lines: [string, string][] = [["actual", join(actual)]];
  const b = fx.budget;
  const ok = b?.f.status === "ok";
  if (b && plant != null) {
    const goS = (b.t - plant) / 1000;
    const go = pyFixed(goS, 1);
    const spare = b.f.spare_ms ?? 0;
    if (ok) {
      lines.push(["fix", join([T("r_fix", { go }), ...(fx.anchors.length ? [T("r_fix_anchor")] : [])])]);
      // spare = 45 - (go + transit + 7): the response keeps spare_ms, so the transit estimate is what is left
      const transit = 45 - 7 - goS - spare / 1000;
      lines.push(["budget", T("r_budget", { go, transit: pyFixed(transit, 0), spare: pyFixed(spare / 1000, 0) })]);
    } else if (b.f.status === "short") lines.push(["fix", T("r_fix_short", { go, spare: tenths(Math.max(100, spare)) })]);
    else if (b.f.status === "late") lines.push(["fix", T("r_fix_late", { go })]);
  }
  if (limit) lines.push(["limit", limit]);
  if (ok) lines.push(["mode", T("r_mode_fix")]);
  return lines;
}
