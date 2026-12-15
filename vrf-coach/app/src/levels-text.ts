// TD-3: the text builders of the tactical detail levels (simple / default / detailed). Pure: no React, no fetch.
// They turn TD-2's stored facts (`tactics_levels`, docs/TACTICS_LEVELS.md, validated by levels-validate.ts) into the
// sentences the round review table, the coach view, the dual replay and the export show. Rules:
// - every round time goes through `round-clock.ts` `roundTime` (one clock, R8; the "+N.N" form is worded like the
//   narration's `teamwork:replay.clock_plus`), every number is the stored value as is (already 0.1 s / 0.1 m);
// - every string comes from `i18n/ui.*.json` `levels.*` (placeholders only); clauses are joined in one helper;
// - the level only chooses which items are shown; an item's text never depends on the level (I1);
// - an agent on both teams of the match gets a side mark (我方 / 对方, our / their) in every sentence (TD-1 copy note 2).
import { countNouns, resources, template, text, zhSpace, type Lang } from "./i18n";
import { roundTime } from "./round-clock";
import { Texts } from "./tactics";
import type { LevelAttackRow, LevelMatchRow, LevelRow, LevelTimelineRow } from "./types";
import notesZh from "../../i18n/coachnotes.zh-CN.json";
import notesEn from "../../i18n/coachnotes.en.json";

export type Level = "simple" | "default" | "detailed";
export const LEVELS: readonly Level[] = ["simple", "default", "detailed"];
/** The stored setting (`tacticsDetail`); absent or unknown = Standard (`default`), as native `public_settings`. */
export function levelOf(value: unknown): Level {
  return LEVELS.includes(value as Level) ? (value as Level) : "default";
}
/** `[buy_end, plant | null, end]` of one round, from the round replay response (`round-review.ts` `Round.clk`). */
export type Clk = readonly [number, number | null, number];
/** One shown fact: `key` is stable (the fact's name), `concept` names its coach note (null: none). */
export interface Item {
  key: string;
  concept: string | null;
  text: string;
}
/** One row of the Detailed time point list. `phase` says where it lies against the replay window. */
export interface TimeRow {
  t: number;
  k: LevelTimelineRow["k"];
  /** "buy": before the buy phase's end (no clock, grouped at the top); "after": later than end + 1.5 s. */
  phase: "buy" | "round" | "after";
  /** Only rows the reader marks seekable (R9) can be jumped to. */
  seek: boolean;
  /** `roundTime` of the row; empty for buy-phase rows (the list shows "Buy phase" instead). */
  clock: string;
  who: string;
  /** Our side (true), theirs (false), or neither (null). */
  ours: boolean | null;
  text: string;
}
export type PickWhy = "pistol" | "bad" | "sim" | "fill";

// ---- coach notes (i18n/coachnotes.*.json, research/tactics/td1_coachnotes.py) --------------------------------------
const NOTES = { "zh-CN": notesZh, en: notesEn } as const;
export interface CoachNote {
  concept: string;
  tier: "T1" | "T2" | "T3" | "C";
  confidence: "high" | "medium" | "low";
  rule_of_thumb: boolean;
  sources: string[];
  text: string;
  solo_queue_note: string;
  use: boolean;
}
export interface Source {
  title: string;
  url: string;
  outlet: string;
  tier: string;
}
export function coachNote(lang: Lang, concept: string): CoachNote | null {
  const n = (NOTES[lang].notes as Record<string, CoachNote>)[concept];
  return n && n.use ? n : null;
}
export function source(lang: Lang, id: string): Source | null {
  return (NOTES[lang].sources as Record<string, Source>)[id] ?? null;
}

/** Agent names that play on both teams of the match (from its `"<Team> <Agent>"` labels). */
export function sharedAgents(labels: Iterable<string>): Set<string> {
  const teams = new Map<string, Set<string>>();
  for (const l of labels) {
    const i = l.indexOf(" ");
    const agent = l.slice(i + 1);
    if (!teams.has(agent)) teams.set(agent, new Set());
    teams.get(agent)!.add(l.slice(0, i));
  }
  return new Set([...teams].filter(([, t]) => t.size > 1).map(([a]) => a));
}

const isAttack = (r: LevelRow): r is LevelAttackRow => r.side === "attack";
/** Every entry cell is known (the schema allows null cells: Sol B4). */
const allCells = (xs: readonly (string | null | undefined)[]): xs is string[] => xs.every((x) => x != null);
/** A stored 0.1 s / 0.1 m value as written (5 → "5.0"): formatting only, the value is already rounded by TD-2. */
export const num1 = (x: number): string => x.toFixed(1);

export class LevelText {
  readonly tx: Texts;
  constructor(
    readonly lang: Lang,
    readonly map: string,
    /** The team whose facts these are ("Red" / "Blue"). */
    readonly team: string,
    /** Agents on both teams (`sharedAgents`): their names get a side mark. */
    readonly shared: ReadonlySet<string> = new Set(),
  ) {
    this.tx = new Texts(lang, map);
  }

  // ---- strings ----------------------------------------------------------------------------------------------------
  /** A `levels.*` sentence: strict placeholders, English count nouns, the Chinese spacing rule of the frozen copy. */
  T(key: string, vars: Record<string, unknown> = {}): string {
    const tpl = this.raw(key);
    const out = template({ k: this.lang === "en" ? countNouns(tpl, vars) : tpl }, "k", vars);
    return this.lang === "zh-CN" ? zhSpace(out) : out;
  }
  /** Raw piece (no spacing rule): separators whose spaces matter. */
  private raw(key: string): string {
    let node: unknown = resources[this.lang].ui;
    for (const part of `levels.${key}`.split(".")) node = (node as Record<string, unknown> | undefined)?.[part];
    if (typeof node !== "string") throw Error(`Missing text key: levels.${key}`);
    return node;
  }
  /** Join finished clauses into one sentence (`；` / `; `, then `。` / `.`). The one place clauses are glued. */
  clauses(head: string, parts: string[]): string {
    return head + parts.join(this.raw("join.sep")) + this.raw("join.end");
  }
  /** Two whole sentences side by side (no space in Chinese, one in English). */
  sentences(...xs: string[]): string {
    return xs.filter(Boolean).join(this.raw("join.space"));
  }
  list(xs: string[]): string {
    if (xs.length <= 1) return xs.join("");
    const sep = text(this.lang, "teamwork:replay.list.sep");
    const and = text(this.lang, "teamwork:replay.list.and");
    return xs.slice(0, -1).join(sep) + and + xs[xs.length - 1];
  }
  /** Items that contain commas themselves: joined with the clause separator (；/ ;). */
  joinSep(xs: string[]): string {
    return xs.join(this.raw("join.sep"));
  }
  arrow(xs: string[]): string {
    return xs.join(this.raw("join.arrow"));
  }
  /** The localized agent name; agents on both teams get 我方 / 对方 (our / their). */
  name(label: string | null | undefined): string {
    if (!label) return this.T("timeline.unknown");
    const who = this.tx.agent(label);
    const agent = label.slice(label.indexOf(" ") + 1);
    if (!this.shared.has(agent)) return who;
    return this.T(this.ours(label) ? "side.ours" : "side.theirs", { who });
  }
  ours(label: string | null | undefined): boolean {
    return !!label && label.startsWith(`${this.team} `);
  }
  /** A callout cell `"<lane>/<region>"` as the tactics copy names it (the sentence adds 附近 / near). */
  cell(cell: string): string {
    const i = cell.indexOf("/");
    return this.tx.place(cell.slice(0, i), cell.slice(i + 1));
  }
  cells(cs: string[]): string {
    return this.list(cs.map((c) => this.cell(c)));
  }
  lanes(label: string): string {
    return label
      .split("-")
      .map((x) => this.tx.t(`lane_short.${x}`))
      .join("-");
  }
  lane(l: string): string {
    return this.tx.t(`lane.${l}`);
  }
  kind(k: string): string {
    return ["move", "heal", "decoy", "other"].includes(k)
      ? this.T(`kind.${k}`)
      : text(this.lang, `teamwork:replay.kind.${k}`);
  }
  kinds(ks: string[]): string {
    return this.list(ks.map((k) => this.kind(k)));
  }
  buy(b: string): string {
    return text(this.lang, `teamwork:replay.buy.${b}`);
  }
  /** The one round clock (`roundTime`): the timer before the plant, "+N.N" (as the narration words it) from it on. */
  clock(clk: Clk, ms: number): string {
    const s = roundTime(ms, clk[0], clk[1]);
    return s.startsWith("+") ? text(this.lang, "teamwork:replay.clock_plus", { s: s.slice(1) }) : s;
  }

  // ---- Simple ---------------------------------------------------------------------------------------------------------
  /** Simple: one sentence about utility timing (attack) or utility on the hit site (defense). `reason`: today's
   *  no-execute reason from the tactics data, when the page has it. */
  simple(row: LevelRow, clk: Clk, reason?: string | null): Item {
    if (!isAttack(row)) {
      const d = row.def;
      const t = !d.opp_site
        ? this.T("simple.def_none")
        : this.T(d.util === null ? "simple.def_site" : d.util ? "simple.def_util" : "simple.def_noutil", { site: d.opp_site });
      return { key: "def", concept: null, text: t };
    }
    const x = row.timing;
    if (x.cls === "none" || x.exec_t === null || x.site === null)
      return { key: "timing", concept: "A6", text: reason ? this.T("simple.none_reason", { reason }) : this.T("simple.none") };
    const head = this.T(`simple.${x.cls}`, {
      clock: this.clock(clk, x.exec_t),
      site: x.site,
      s: x.last_s === null ? "" : num1(x.last_s),
      kinds: this.kinds(x.support_kinds),
      who: this.name(x.entrant),
    });
    // W1 (R2): both can be true; never say "after" alone when a smoke was also up before.
    const smoke = x.smoke_after ? this.T(x.smoke_before ? "simple.smoke_both" : "simple.smoke_after") : "";
    return { key: "timing", concept: "A6", text: this.sentences(head, smoke) };
  }

  // ---- Standard (default) ---------------------------------------------------------------------------------------------
  /** Standard's additions: entry (order, pre-in, gap, mate, trade), coverage, deep deaths, stack hits, empty sites. */
  standard(row: LevelRow, clk: Clk): Item[] {
    const out: Item[] = [];
    const push = (key: string, concept: string | null, t: string) => out.push({ key, concept, text: t });
    if (isAttack(row)) {
      if (row.entry_none === "no_entry") push("entry", "A7", this.T("default.no_entry"));
      else if (row.entry_none === "after_plant") push("entry", "A7", this.T("default.after_plant"));
      const e = row.entry;
      if (e && e.order.length) {
        // entrants after the plant are not in `order` (R3); say "before the plant" when the round had such entries
        const later = row.timeline.filter((x) => x.k === "entry").length > e.order.length;
        const who = e.order.map((x) => this.name(x.who));
        push(
          "entry",
          "A7",
          e.order.length > 1
            ? this.T(later ? "default.entry_order_plant" : "default.entry_order", { list: this.arrow(who) })
            : this.T(later ? "default.entry_alone_plant" : "default.entry_alone", { who: who[0] }),
        );
        if (e.pre_in) push("pre_in", "A7", this.T("default.pre_in", { n: e.pre_in }));
        if (e.second_s !== null) push("second", "A8", this.T("default.second", { s: num1(e.second_s) }));
        if (e.mate_m !== null) push("mate", "A8", this.T("default.mate", { m: num1(e.mate_m) }));
        if (e.died_s !== null)
          push(
            "trade",
            "A8",
            this.T("default.entry_died", {
              who: who[0],
              s: num1(e.died_s),
              traded: this.T(e.traded_3s ? "default.traded" : "default.untraded"),
            }),
          );
      }
      const c = row.coverage;
      if (c) {
        if (!c.smoke.length && !c.other.length)
          push("cover", "A5", this.T("default.cover_all_none", { site: c.site, n: c.cells.length }));
        else {
          const parts: string[] = [];
          if (c.smoke.length) parts.push(this.T("default.cover_smoke", { list: this.cells(c.smoke) }));
          if (c.other.length) parts.push(this.T("default.cover_other", { list: this.cells(c.other) }));
          if (c.none.length) parts.push(this.T("default.cover_none", { list: this.cells(c.none) }));
          push("cover", "A5", this.clauses(this.T("default.cover_head", { site: c.site, n: c.cells.length }), parts));
        }
      }
      return out;
    }
    for (const x of row.deep ?? [])
      push(
        `deep@${x.t}`,
        "D5",
        this.T(x.opening ? "default.deep_opening" : "default.deep", {
          who: this.name(x.who),
          place: this.cell(x.cell),
          traded: this.T(x.traded ? "default.deep_traded" : "default.deep_untraded"),
        }),
      );
    // U5: the stack line only when it happens
    for (const x of row.stack.hits)
      push(
        `stack@${x.t}`,
        "D2",
        x.cell
          ? this.T("default.stack", { clock: this.clock(clk, x.t), a: this.name(x.a), b: this.name(x.b), place: this.cell(x.cell) })
          : this.T("default.stack_np", { clock: this.clock(clk, x.t), a: this.name(x.a), b: this.name(x.b) }),
      );
    if (row.empty15.length) push("empty", "D4", this.T("default.empty", { list: this.list(row.empty15) }));
    return out;
  }

  // ---- Detailed ---------------------------------------------------------------------------------------------------
  /** Detailed's own measured facts of the coach view. */
  detailed(row: LevelRow, clk: Clk): Item[] {
    const out: Item[] = [];
    const push = (key: string, concept: string | null, t: string) => out.push({ key, concept, text: t });
    if (isAttack(row)) {
      if (row.spread30) push("spread30", "A1", this.T("detailed.spread30", { label: row.spread30.label, lanes: this.lanes(row.spread30.lanes) }));
      const dc = row.decision;
      if (dc)
        // W7: no "seconds left"; the two clock times only
        push(
          "decision",
          "A3",
          dc.last_util_t === null
            ? this.T("detailed.decision_nolast", { exec: this.clock(clk, dc.exec_t) })
            : this.T("detailed.decision", { last: this.clock(clk, dc.last_util_t), exec: this.clock(clk, dc.exec_t) }),
        );
      const uo = row.util_order;
      if (uo && uo.items.length) {
        // W8: the group execute and the first entrant are two marks, each named
        const marks: { t: number; o: number; s: string }[] = uo.items.map((u, i) => ({
          t: u.t,
          o: i,
          s: this.T("detailed.util_item", { clock: this.clock(clk, u.t), who: this.name(u.who), kind: this.kind(u.kind) }),
        }));
        marks.push({ t: uo.exec_t, o: 100, s: this.T("detailed.exec_mark", { clock: this.clock(clk, uo.exec_t) }) });
        if (uo.entry_t !== null) marks.push({ t: uo.entry_t, o: 101, s: this.T("detailed.entry_mark", { clock: this.clock(clk, uo.entry_t) }) });
        marks.sort((a, b) => a.t - b.t || a.o - b.o);
        const xs = marks.map((m) => m.s);
        if (uo.more) xs.push(this.T("detailed.util_more", { n: uo.more }));
        push("order", "A4", this.T("detailed.util_order", { list: this.arrow(xs) }));
      }
      const e = row.entry;
      if (e && e.order.length) {
        // W4 (R6): the cell they came in through and the number of ways; without `ways` the regions 4 s before, no count
        // P5-2 (TD-3 Sol suggestion): a lone entrant is shown too (it was skipped silently)
        // Sol B4: `via` is nullable in the schema; a way count only when every entrant has a cell (else no count)
        const via = e.order.map((x) => x.via);
        if (e.ways !== null && allCells(via))
          push("via", "A7", this.T("detailed.via", { list: this.vias(e.order.map((x, i) => [x.who, via[i]])), k: e.ways }));
        else push("via", "A7", this.T("detailed.seen4", { list: this.seen4(e.order.map((x) => [x.who, x.seen4])) }));
      }
    }
    const f = row.first;
    if (f) {
      const traded = this.T(f.traded ? "default.deep_traded" : "default.deep_untraded");
      if (f.ours_died) {
        const v = { victim: this.name(f.victim), traded, place: f.cell ? this.cell(f.cell) : "", m: f.mate_m === null ? "" : num1(f.mate_m) };
        push("first", "A9", this.T(!f.cell ? "detailed.first_died_np" : f.mate_m !== null ? "detailed.first_died" : "detailed.first_died_nom", v));
      } else {
        const v = { killer: this.name(f.killer), victim: this.name(f.victim), place: f.cell ? this.cell(f.cell) : "" };
        // M3's note is attack advice (bring the spike in, decide where to hit): only on attack rows (Neon TD-3)
        push("first", isAttack(row) ? "M3" : null, this.T(f.cell ? "detailed.first_kill" : "detailed.first_kill_np", v));
      }
    }
    if (isAttack(row)) {
      for (const x of row.lurk)
        if (x.cell)
          push(
            `lurk@${x.who}`,
            "A11",
            this.T(x.died_pre_exec ? "detailed.lurk_died" : x.kills ? "detailed.lurk_kills" : "detailed.lurk", {
              clock: this.clock(clk, x.t),
              who: this.name(x.who),
              place: this.cell(x.cell),
              k: x.kills,
            }),
          );
      const mu = row.man_up;
      if (mu) {
        const planted = this.T(mu.planted ? "detailed.planted" : "detailed.not_planted");
        const key =
          mu.exec_s !== null
            ? "detailed.man_up"
            : row.timing.exec_t !== null && f && row.timing.exec_t < f.t
              ? "detailed.man_up_before"
              : "detailed.man_up_none";
        push("man_up", "M3", this.T(key, { s: mu.exec_s === null ? "" : num1(mu.exec_s), planted }));
      }
      const pp = row.post_plant;
      // P5-2 (TD-3 Sol suggestion): none of us alive 10 s after the plant is said, not skipped (no spacing note then)
      if (pp && !pp.alive) push("post", null, this.T("detailed.post_plant_none"));
      else if (pp) {
        // W5 (R7): alive by Life and measured positions can differ
        const v = { n: pp.alive, k: pp.measured, near: pp.near, m: num1(pp.spread_m) };
        const key =
          pp.measured === pp.alive
            ? pp.alive > 1
              ? "detailed.post_plant"
              : "detailed.post_plant_one"
            : pp.measured > 1
              ? "detailed.post_plant_some"
              : "detailed.post_plant_some_one";
        push("post", "A14", this.T(key, v));
      }
    } else {
      const a = row.anchor;
      if (a) {
        const mate = a.mate
          ? this.T("detailed.anchor_mate", { who: this.name(a.mate.who), s: num1(a.mate.s), site: a.site })
          : this.T("detailed.anchor_nomate", { site: a.site });
        if (!a.n) push("anchor", "D8", this.sentences(this.T("detailed.anchor_empty", { site: a.site }), mate));
        else {
          // W6 (B3): `unknown` is "position not measured", never "left"
          const list = this.joinSep(
            a.anchors.map((x) =>
              this.T("detailed.anchor_item", { who: this.name(x.who), s: num1(x.held_s), how: this.T(`detailed.anchor_how.${x.how}`), k: x.kills }),
            ),
          );
          push("anchor", "D6", this.sentences(this.T("detailed.anchor", { site: a.site, n: a.n, list }), mate));
        }
      }
      const rt = row.retake;
      if (rt) {
        const head = this.T("detailed.retake", { n: rt.n, s: num1(rt.first_s) });
        // Sol B4: the same for the retake, and the cell list must pair with the players one to one
        const via = rt.via;
        const tail =
          rt.ways !== null && via.length === rt.who.length && allCells(via)
            ? this.T("detailed.retake_via", { list: this.vias(rt.who.map((w, i) => [w, via[i]])), k: rt.ways })
            : this.T("detailed.retake_seen4", { list: this.seen4(rt.who.map((w, i) => [w, rt.seen4[i] ?? null])) });
        push("retake", "D9", this.sentences(head, tail));
      }
    }
    if (row.ult.n)
      push("ult", null, this.T(row.ult.post_plant ? "detailed.ult_post" : "detailed.ult", { n: row.ult.n, k: row.ult.post_plant }));
    if (row.buy.ours && row.buy.theirs)
      push("buy", "E4", this.T("detailed.buy", { us: this.buy(row.buy.ours), them: this.buy(row.buy.theirs) }));
    return out;
  }
  /** "A and B came in from near X; C came in from near Y": players grouped by the cell they came in through. */
  private vias(xs: [string, string][]): string {
    const groups = new Map<string, string[]>();
    for (const [who, via] of xs) groups.set(via, [...(groups.get(via) ?? []), this.name(who)]);
    return this.joinSep([...groups].map(([via, who]) => this.T("detailed.via_item", { who: this.list(who), place: this.cell(via) })));
  }
  private seen4(xs: [string, string | null][]): string {
    return this.list(
      xs.map(([who, c]) =>
        c ? this.T("detailed.seen4_item", { who: this.name(who), place: this.cell(c) }) : this.T("detailed.seen4_unknown", { who: this.name(who) }),
      ),
    );
  }

  /** Every item a level shows for one round (the table's line / 补充 column and the Detailed coach view). Simple ⊆
   *  Standard ⊆ Detailed, and an item's text is the same at every level (I1). */
  items(level: Level, row: LevelRow, clk: Clk, reason?: string | null): Item[] {
    const out = [this.simple(row, clk, reason)];
    if (level === "simple") return out;
    out.push(...this.standard(row, clk));
    if (level === "detailed") out.push(...this.detailed(row, clk));
    return out;
  }

  // ---- the Detailed time point list (rule 12) -------------------------------------------------------------------------
  timeline(row: LevelRow, clk: Clk): TimeRow[] {
    const [buyEnd, , end] = clk;
    const rows = row.timeline.map((x): TimeRow => {
      const phase = x.t < buyEnd ? "buy" : x.t > end + 1500 ? "after" : "round";
      const base = { t: x.t, k: x.k, phase, seek: x.seek && phase === "round", clock: phase === "buy" ? "" : this.clock(clk, x.t) } as const;
      switch (x.k) {
        case "kill": {
          const key = `timeline.kill${x.cell ? "" : "_np"}${x.w ? "" : "_nw"}`;
          return {
            ...base,
            who: this.name(x.b),
            ours: x.b ? this.ours(x.b) : null,
            text: this.T(key, { place: x.cell ? this.cell(x.cell) : "", a: this.name(x.a), w: x.w ?? "" }),
          };
        }
        case "util":
          return {
            ...base,
            who: this.name(x.a),
            ours: this.ours(x.a),
            text: this.T(`timeline.util${x.ult ? "_ult" : ""}${x.cell ? "" : "_np"}`, { kind: this.kind(x.kind), place: x.cell ? this.cell(x.cell) : "" }),
          };
        case "plant":
          return { ...base, who: "", ours: x.ours, text: this.T(x.ours ? "timeline.plant" : "timeline.plant_them", { site: x.site }) };
        case "defuse":
          return { ...base, who: "", ours: x.ours, text: this.T(x.ours ? "timeline.defuse" : "timeline.defuse_them") };
        case "entry":
          return { ...base, who: this.name(x.a), ours: this.ours(x.a), text: this.T("timeline.entry", { n: x.n, site: x.site }) };
        case "arrival":
          return { ...base, who: this.name(x.a), ours: this.ours(x.a), text: this.T("timeline.arrival", { n: x.n }) };
        case "left":
          return {
            ...base,
            who: this.name(x.a),
            ours: this.ours(x.a),
            text: this.T("timeline.left", { from: x.from ? this.lane(x.from) : this.T("timeline.unknown"), to: x.to ? this.lane(x.to) : this.T("timeline.unknown") }),
          };
        case "setup15":
          return { ...base, who: this.T("timeline.team"), ours: true, text: this.T("timeline.setup15", { label: x.label, lanes: this.lanes(x.lanes) }) };
      }
    });
    // buy-phase rows first (grouped under one note), then the stored order
    return [...rows.filter((r) => r.phase === "buy"), ...rows.filter((r) => r.phase !== "buy")];
  }

  // ---- the match patterns ---------------------------------------------------------------------------------------------
  /** The pattern lines a level adds (counts only). Cumulative: Simple ⊆ Standard ⊆ Detailed (I1). */
  patterns(m: LevelMatchRow, level: Level): Item[] {
    const out: Item[] = [{ key: "p.timing", concept: "A6", text: this.T("simple.pattern", { n: m.timing.exec, tight: m.timing.tight }) }];
    if (level === "simple") return out;
    out.push({ key: "p.deep", concept: "D5", text: this.T("default.pattern_deep", { n: m.deep.n, traded: m.deep.traded }) });
    // U5: the stack line only when it happens
    if (m.stack_rounds > 0) out.push({ key: "p.stack", concept: "D2", text: this.T("default.pattern_stack", { n: m.stack_rounds }) });
    if (level === "default") return out;
    const fm = m.formations;
    // the longest streak belongs to `run_label`, which can differ from the most common setup `top` (Neon TD-3)
    if (fm.top)
      out.push({
        key: "p.forms",
        concept: "D12",
        text: fm.run_label
          ? this.T("detailed.pattern_forms", { n: fm.n_def, label: fm.top, k: fm.top_n, run_label: fm.run_label, run: fm.run })
          : this.T("detailed.pattern_forms_top", { n: fm.n_def, label: fm.top, k: fm.top_n }),
      });
    out.push({ key: "p.clutch", concept: null, text: this.T("detailed.pattern_clutch", { n: m.clutch.n, w: m.clutch.won }) });
    out.push({ key: "p.ult", concept: null, text: this.T("detailed.pattern_ult", { n: m.ult.n }) });
    return out;
  }

  // ---- coach note pieces ----------------------------------------------------------------------------------------------
  /** "教练常用的经验值 · 把握中等 · 职业教练、职业选手或官方解说". */
  noteHead(n: CoachNote): string {
    return [this.T(n.rule_of_thumb ? "note.thumb" : "note.do"), this.T(`note.conf.${n.confidence}`), this.T(`note.tier.${n.tier}`)].join(" · ");
  }
  /** D4: a source as outlet and title (no link in the App). */
  sourceLine(id: string): string {
    const s = source(this.lang, id);
    return s ? this.T("note.source", { outlet: s.outlet, title: s.title }) : id;
  }
  /** The pick reasons of one round (the strip's tooltip). `bad`: the round's number of things to fix. */
  why(why: PickWhy[], bad: number): string {
    return this.list(why.map((w) => this.T(`replay.why.${w}`, w === "bad" ? { n: bad } : {})));
  }
}

/** The coach view of one round: every item of the round at Detailed, each concept's note once (first item that
 *  names it). */
export function coachView(lt: LevelText, row: LevelRow, clk: Clk, reason?: string | null): { item: Item; note: CoachNote | null }[] {
  const seen = new Set<string>();
  return lt.items("detailed", row, clk, reason).map((item) => {
    const note = item.concept && !seen.has(item.concept) ? coachNote(lt.lang, item.concept) : null;
    if (item.concept) seen.add(item.concept);
    return { item, note };
  });
}
/** Every source id the coach views of these rows cite, in first-seen order (the export's appendix). */
export function citedSources(views: { note: CoachNote | null }[][]): string[] {
  const ids: string[] = [];
  for (const v of views) for (const { note } of v) for (const id of note?.sources ?? []) if (!ids.includes(id)) ids.push(id);
  return ids;
}
