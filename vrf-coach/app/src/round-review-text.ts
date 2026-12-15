// TA-4b: the round review's sentences from the frozen copy (`teamwork:replay.*`, TA-3). A port of the reference
// `research/ai2/teamwork_fixtures.py` round renderer (`moment_sents`, `fix_sents`, `pane_sents`, `proof_sents`,
// `cue_sents`, `round_fixture`) reading the reader response (A.7) instead of the research scripts:
//   script sim moments (fix / budget)  -> view.rm
//   script sim edits (by actor)        -> view.sim.edits (by player_state; actors through the round's players)
//   script actual moments (entry, death) -> the row's moments / the view's own correction moments
// Players stay name tokens (⟦Red Sage⟧) until the page swaps them for the agent name of the language.
import { text, type Lang } from "./i18n";
import { tenths, UTILITY_KINDS } from "./teamwork-build";
import { Texts } from "./tactics";
import type { ListMoment, Round, View } from "./round-review";

type Any = any;
export type KP = [string, Record<string, unknown>];

/** The kill rows of the named report projection (DTO) of one round, for kill places. */
export type DtoKill = { t: string; killer: string; victim: string; place?: string | null; mate_m?: number | null };

const otherTeam = (team: string) => (team === "Red" ? "Blue" : "Red");
const tok = (label: string) => `⟦${label}⟧`;
function roundClock(ms: number, buyEnd: number) {
  const left = Math.max(0, Math.ceil((100000 - (ms - buyEnd)) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}
const fmt1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
const f0 = (x: number) => String(Math.round(x));

export class Ctx {
  missing: [string, string][] = [];
  constructor(
    readonly lang: Lang,
    readonly team: string,
    readonly round: Round,
    readonly dtoKills: DtoKill[] | null,
    /** F20: someone on our roster has a smoke. */
    readonly smoker: boolean,
  ) {}
  t(key: string, p: Record<string, unknown> = {}) {
    return text(this.lang, `teamwork:${key}`, p);
  }
  plus(s: string) {
    return this.t("replay.clock_plus", { s });
  }
  clock(ms: number) {
    const [buy, plant] = this.round.clk!;
    if (plant !== null && ms >= plant) return this.plus(tenths(ms - plant));
    return roundClock(ms, buy);
  }
  plusOf(ms: number) {
    const [buy, plant] = this.round.clk!;
    return plant !== null ? this.plus(tenths(ms - plant)) : roundClock(ms, buy);
  }
  lst(items: unknown[], pair = true) {
    const xs = items.map(String);
    if (xs.length <= 1) return xs.join("");
    const sep = this.t("replay.list.sep"),
      and = this.t("replay.list.and");
    if (this.lang === "zh-CN" && !(pair && xs.length === 2)) return xs.join(sep);
    return xs.slice(0, -1).join(sep) + and + xs[xs.length - 1];
  }
  kind(k: string) {
    return this.t(`replay.kind.${k}`);
  }
  kinds(ks: string[]) {
    return this.lst(ks.map((k) => this.kind(k)));
  }
  /** The DTO kill row of this kill (its place, its nearest-teammate distance), or null. */
  place(killer: string, victim: string, ms: number): DtoKill | null {
    if (!this.dtoKills) return null;
    const lab = (l: string) => {
      const i = l.indexOf(" ");
      return `${l.slice(0, i) === this.team ? "us" : "them"}:${l.slice(i + 1)}`;
    };
    const [buy, plant] = this.round.clk!;
    const want = plant !== null && ms >= plant ? "+" + tenths(ms - plant) : roundClock(ms, buy);
    const rows = this.dtoKills.filter((k) => k.killer === lab(killer) && k.victim === lab(victim) && k.t === want);
    return rows.length === 1 ? rows[0] : null;
  }
}

/** Whether our roster (the round's players of our team) has a smoke agent. */
export function hasSmoker(agents: string[]): boolean {
  return agents.some((a) => (UTILITY_KINDS[a] ?? []).includes("smoke"));
}

export function reasonKey(why: string) {
  return `replay.reason.${why.replace(":", "_")}`;
}
function hasReason(lang: Lang, why: string | null | undefined) {
  if (!why) return false;
  try {
    text(lang, `teamwork:${reasonKey(why)}`, { trader: "", d: "", s: "" });
    return true;
  } catch {
    return false;
  }
}

/** The key-moment sentences of one row moment (`moment_sents`). */
export function momentSents(m: ListMoment, cx: Ctx): KP[] {
  const f = m.f ?? {},
    c = cx.clock(m.t),
    a = m.a.map(tok),
    k = m.k;
  const M = "replay.moment.";
  if (k === "first_blood") {
    const pr = cx.place(m.a[0], m.a[1], m.t);
    const side = f.ours ? "us" : "them";
    const out: KP[] = [
      pr?.place
        ? [`${M}first_blood_${side}`, { clock: c, killer: a[0], victim: a[1], place: pr.place }]
        : [`${M}first_blood_${side}_noplace`, { clock: c, killer: a[0], victim: a[1] }],
    ];
    if (f.un) out.push(f.mate_m != null ? [`${M}untraded_tail_mate`, { mate_m: f.mate_m }] : [`${M}untraded_tail`, {}]);
    return out;
  }
  if (k === "exec" || k === "entry") {
    const side = f.ours ? "us" : "them",
      site = f.site;
    const out: KP[] = [];
    if (k === "entry" && f.merged) out.push([`${M}entry_merged_${side}`, { clock: c, who: a[0], site }]);
    else if (k === "exec") out.push([`${M}exec_${side}`, { clock: c, site }]);
    else out.push([`${M}entry_${side}`, { clock: c, who: a[0], site }]);
    if (k === "exec" || f.merged) {
      const kinds: string[] = f.kinds ?? [];
      out.push(kinds.length ? [`${M}exec_kinds_${side}`, { kinds: cx.kinds(kinds) }] : [`${M}exec_kinds_none`, {}]);
    }
    if (k === "entry" && f.ours) {
      if (f.dry && ((f.kinds ?? []).length || !f.merged)) out.push([`${M}entry_dry`, { site, who: a[0] }]);
      if (f.died_s != null) out.push([f.traded ? `${M}entry_died_traded` : `${M}entry_died`, { s: fmt1(f.died_s) }]);
      else if (f.kill_off != null) {
        const o = f.kill_off;
        out.push(o === 0 ? [`${M}entry_kill_at`, {}] : [o > 0 ? `${M}entry_kill_after` : `${M}entry_kill_before`, { s: tenths(Math.abs(o)) }]);
      }
    }
    return out;
  }
  if (k === "plant")
    return [[`${M}plant_${f.ours ? "us" : "them"}`, { clock: roundClock(m.t, cx.round.clk![0]), site: f.site, a_us: f.a_us, a_them: f.a_them }]];
  if (k === "untraded") {
    const pr = cx.place(m.a[1], m.a[0], m.t);
    const out: KP[] = [pr?.place ? [`${M}untraded`, { clock: c, victim: a[0], place: pr.place }] : [`${M}untraded_noplace`, { clock: c, victim: a[0] }]];
    if (f.mate_m != null) out.push([`${M}mate`, { mate_m: f.mate_m }]);
    return out;
  }
  if (k === "trade_kill") return [[`${M}trade_kill`, { clock: c, killer: a[0], victim: a[1], avenged: a[2] }]];
  if (k === "left_early")
    return [
      [`${M}left_early`, { clock: c, who: a[0], from: f.from, to: f.to, arr: cx.clock(f.arr) }],
      [`${M}left_seen`, { seen: f.seen, to: f.to }],
      [f.util ? `${M}left_util_yes` : `${M}left_util_no`, {}],
    ];
  if (k === "setup15") return [[`${M}setup15`, { lanes: cx.lst(f.lanes, false) }]];
  if (k === "arrival") {
    const out: KP[] = [[`${M}arrival`, { clock: cx.plusOf(m.t), who: a[0], site: f.site }]];
    const ub = f.util_before;
    out.push([`${M}arrival_util_${ub === false ? "none" : ub === true ? "yes" : "unknown"}`, { site: f.site }]);
    if (f.first_alone && f.died != null)
      out.push(
        f.second
          ? [`${M}arrival_died_second`, { who: a[0], died: cx.plusOf(f.died), second: cx.plusOf(f.second) }]
          : [`${M}arrival_died_nosecond`, { who: a[0], died: cx.plusOf(f.died) }],
      );
    return out;
  }
  if (k === "clutch") return [[`${M}clutch_${f.ours ? "us" : "them"}`, { clock: c, who: a[0], n_opp: f.n_opp }]];
  if (k === "end") {
    if (f.term === "defuse") return [[`${M}end_defuse_${f.by_us ? "us" : "them"}`, { clock: c }]];
    if (f.term === "explode") return [[`${M}end_explode_${f.won ? "won" : "lost"}`, { clock: c }]];
    return [[`${M}end_${f.won ? "won" : "lost"}`, { result: cx.t(`replay.result.${f.res}`) }]];
  }
  if (k === "death" || k === "anchor_death") return [[`${M}${k}`, { clock: c, victim: a[1] }]];
  if (k === "kill_exec" || k === "util") {
    const ref = f.ref_t;
    const off = ref == null ? 0 : m.t - ref;
    const rel = off === 0 ? "at" : off > 0 ? "after" : "before";
    if (ref == null) cx.missing.push([k, "no ref_t"]);
    const s = rel === "at" ? {} : { s: tenths(Math.abs(off)) };
    if (k === "kill_exec") return [[`${M}kill_exec_${f.entrant ? "entrant_" : ""}${rel}`, { clock: c, victim: a[1], killer: a[0], ...s }]];
    return [[`${M}util_${rel}`, { clock: c, who: a[0], kind: cx.kind(f.kind), site: f.site || "", ...s }]];
  }
  if (k === "arrival_n") return [[`${M}arrival_n`, { clock: cx.plusOf(m.t), who: a[0] }]];
  if (k === "untraded3") return [[`${M}untraded3`, { clock: c, killer: a[0] }]];
  if (k === "death_trade") {
    const pr = cx.place(m.a[0], m.a[1], m.t);
    if (!pr?.place || pr.mate_m == null || !f.near) return [[`${M}death_trade_noplace`, { clock: c, victim: a[1] }]];
    return [[`${M}death_trade`, { clock: c, victim: a[1], place: pr.place, near: tok(f.near), mate_m: pr.mate_m }]];
  }
  cx.missing.push([k, "no template"]);
  return [];
}

const pLab = (p: string | null) =>
  ({ retake_together: "retake", exec_smoke_and_flash: "exec", entry_trade_spacing: "trade" })[p ?? ""] as string | undefined;

/** The sentences of one right-pane correction moment (`fix_sents`). `ps` maps a label to its player_state. */
export function fixSents(m: ListMoment, view: View, cx: Ctx, ps: (label: string) => number | undefined): KP[] {
  const F = "replay.fix.";
  const f = m.f ?? {},
    a = m.a.map(tok),
    c = cx.clock(m.t),
    k = m.k,
    sim = view.sim,
    rm = view.rm ?? [],
    lab = pLab(view.p);
  if (view.src === "rotate") {
    if (k === "hold") return [[`${F}sim_from_example`, {}], [`${F}hold_rotate`, { who: a[0], from: f.from, clock: c }]];
    return [[`${F}exec_rotate`, { clock: c, site: f.site, who: a[0], from: f.from }], [`${F}rotate_stop`, {}]];
  }
  if (lab === "trade") {
    const death = rm.find((z) => z.kind === "death");
    if (k === "hold" && death)
      return [[`${F}sim_from`, {}], [`${F}hold_trade`, { near: a[0], s: tenths(death.t - m.t), d_m: f.d_m }]];
    if (k === "death")
      return [[`${F}death_fix_trade`, { victim: a[0], near: a[1], z_m: f.z_m, gain_m: view.f?.gain_m ?? "?" }], [`${F}trade_limit`, {}]];
  }
  if (lab === "retake") {
    if (k === "hold" && sim) {
      const first = Math.min(...rm.filter((z) => z.kind === "hold").map((z) => z.t));
      const e = sim.edits[String(ps(m.a[0]))];
      if (e && e.until !== null) {
        const out: KP[] = m.t === first ? [[`${F}sim_from`, {}]] : [];
        return [...out, [`${F}hold_retake`, { who: a[0], s: tenths(e.until - e.hold) }]];
      }
    }
    if (k === "go" && sim) {
      const rf = view.rt ?? {};
      const edits = Object.values(sim.edits).filter((e) => e.until !== null);
      const first = edits.reduce((x, y) => (y.until! < x.until! ? y : x), edits[0]);
      const out: KP[] = [[`${F}go`, { go: cx.plusOf(m.t) }]];
      if (rf.anchors) out.push([`${F}go_anchor`, {}]);
      if (rf.util_before === false && first?.go != null) out.push([`${F}go_util`, { delay: f0((first.go - first.hold) / 1000) }]);
      if (rf.first_alone) out.push([`${F}go_alone`, {}]);
      return out;
    }
    if (k === "together") {
      const go = rm.find((z) => z.kind === "go");
      return [
        [`${F}together`, { clock: cx.plusOf(m.t), n: m.a.length }],
        [`${F}budget`, { go: go ? cx.plusOf(go.t) : "?", transit: f0(f.transit_ms / 1000), spare: f0(f.spare_ms / 1000) }],
        [`${F}budget_limit`, {}],
      ];
    }
    if (k === "could_group") {
      const st = f.status;
      // a response without the reader's facts (before NAV 2.1): no sentence rather than a broken one
      if (st !== "ok" && st !== "short" && st !== "late") return [];
      const p: Record<string, unknown> = { go: cx.plusOf(m.t) };
      if (st === "ok") p.who = tok(f.last);
      if (st === "short") p.spare = tenths(Math.max(100, f.spare_ms));
      return [[`${F}could_group_${st}`, p]];
    }
  }
  if (lab === "exec") {
    const e = sim && Object.values(sim.edits)[0];
    const ov = new Set<string>(view.sm?.ov ?? []);
    if (k === "smoke_hold") {
      const entry = (cx.round.moments ?? []).find((z) => z.id === view.anchor) ?? (cx.round.moments ?? []).find((z) => z.k === "entry");
      const out: KP[] = [[`${F}sim_from`, {}], [`${F}smoke_hold`, { who: a[0], s: entry ? tenths(entry.t - m.t) : "?" }]];
      if (ov.has("ring")) out.push(...((cx.smoker ? [[`${F}smoke_ring`, {}]] : [[`${F}band_no_smoker`, {}], [`${F}ring_no_smoker`, {}]]) as KP[]));
      return out;
    }
    if (k === "entry" && e) {
      const out: KP[] = [[`${F}entry_fix`, { s: tenths(m.t - e.hold), who: a[0] }]];
      if (ov.has("star")) out.push([`${F}flash_star`, {}]);
      out.push([`${F}entry_stop`, {}]);
      return out;
    }
  }
  if (view.st === "cue") return [];
  cx.missing.push([`${lab}:${k}`, "no template"]);
  return [];
}

function reasonSent(why: string, f: Any): KP {
  let p: Record<string, unknown> = {};
  if (why === "not_on_track") p = { trader: tok(f?.trader ?? ""), d: f?.d ?? "?" };
  else if (why === "hold_before_window") p = { trader: tok(f?.trader ?? ""), s: f?.back_s ?? "?" };
  return [reasonKey(why), p];
}

/** The right pane's "this round" and "what to do" sentences (`pane_sents`). */
export function paneSents(view: View, cx: Ctx): [KP[], KP[]] {
  const Pn = "replay.pane.";
  const p = view.p!,
    f = view.f ?? {};
  if (view.src === "rotate") {
    const ri = view.rotate;
    return [
      [[`${Pn}rotate_what`, { left: cx.clock(ri.left), who: tok(ri.who), from: ri.from, to: ri.to, seen: ri.seen, exec: cx.clock(ri.exec), site: ri.site }]],
      [[`${Pn}def_rotate_on_signals.fix`, {}]],
    ];
  }
  if (p === "retake_together") {
    const arr: [string, string][] = f.arrivals ?? [];
    const alone = !!f.first_alone,
      noUtil = f.util_before === false;
    if (f.alive === 1) {
      const what: KP[] = arr.length ? [[`${Pn}retake_last_who`, { who: tok(arr[0][0]), t: cx.plus(arr[0][1].replace(/^\+/, "")) }]] : [[`${Pn}retake_last`, {}]];
      if (noUtil) what.push([`${Pn}retake_no_util`, {}]);
      return [what, noUtil ? [[`${Pn}retake_fix_util_only`, {}]] : [[`${Pn}retake_last_fix_none`, {}]]];
    }
    let what: KP[], fx: KP[];
    if (arr.length <= 1) {
      what = arr.length
        ? [[`${Pn}retake_one_who`, { alive: f.alive ?? 0, who: tok(arr[0][0]), t: cx.plus(arr[0][1].replace(/^\+/, "")) }]]
        : [[`${Pn}retake_one`, { alive: f.alive ?? 0, n: 0 }]];
      fx = [...((alone || !noUtil ? [[`${Pn}retake_one_fix`, {}]] : []) as KP[]), ...((noUtil ? [[`${Pn}retake_fix_util_only`, {}]] : []) as KP[])];
    } else {
      const seq = cx.lst(arr.map(([w, t]) => `${tok(w)} ${cx.plus(t.replace(/^\+/, ""))}`), false);
      what = [[`${Pn}retake_seq`, { alive: f.alive ?? 0, seq }]];
      fx = [[noUtil ? `${Pn}retake_fix_util` : `${Pn}retake_fix`, {}]];
    }
    if (alone) what.push([`${Pn}retake_lone`, {}]);
    if (noUtil) what.push([`${Pn}retake_no_util`, {}]);
    return [what, fx];
  }
  if (p === "exec_chain_tight")
    return [
      f.support_last_s != null ? [[`${Pn}chain_what`, { s: f.support_last_s }]] : [[`${Pn}chain_what_unknown`, {}]],
      [[`${Pn}chain_fix`, {}]],
    ];
  let wp: Record<string, unknown> = {};
  if (p === "econ_buy_together") {
    const b = f.buy;
    let buy = b;
    try {
      buy = cx.t(`replay.buy.${b}`);
    } catch {
      /* an unknown buy keeps its code, as the reference */
    }
    wp = { buy };
  } else if (p === "def_setup_cover") wp = { lanes: cx.lst(f.lanes ?? [], false) };
  else if (p === "entry_not_dry") wp = { site: f.site || "" };
  const fix: KP[] = [[p === "exec_smoke_and_flash" && !cx.smoker ? `${Pn}${p}.fix_no_smoker` : `${Pn}${p}.fix`, {}]];
  const star = (view.cue === "timing" || view.cue === "timing_generic") && view.cd?.star;
  if (p === "entry_flash_timing" && star) fix.push([`${Pn}star_note`, {}]);
  return [[[`${Pn}${p}.what`, wp]], fix];
}

/** Proof rows (element / real / not simulated), each a [key, params] triple (`proof_sents`). */
export function proofRows(view: View, cx: Ctx, ps: (label: string) => number | undefined): KP[][] {
  const PR = "replay.proof.";
  const row = (name: string, p: Record<string, unknown> = {}): KP[] => [[`${PR}${name}.element`, {}], [`${PR}${name}.real`, p], [`${PR}${name}.unknown`, {}]];
  if (view.st === "sim" && view.sim) {
    const sim = view.sim,
      sm = view.sm ?? {},
      edits = Object.values(sim.edits);
    const rows = [row("hold", { clock: cx.clock(Math.min(...edits.map((e) => e.hold))) })];
    if (edits.some((e) => e.go !== null))
      rows.push(row(view.p === "retake_together" ? "go_retake" : cx.smoker ? "go_exec" : "go_exec_no_smoker"), row("route"));
    else rows.push(row(view.p === "entry_trade_spacing" ? "stay_trade" : "stay"));
    const et = sm.et ?? sim.enemies_t;
    rows.push(row("enemy", { clock: et != null ? cx.clock(et) : "?" }));
    if (sm.kr) rows.push(row("enemy_kill", { killer: tok(sm.kr[0]), clock: cx.clock(sm.kr[1]) }));
    for (const [who, snapT] of sm.sn ?? []) rows.push(row("enemy_snap", { who: tok(who), clock: cx.clock(snapT) }));
    const types = new Set<string>(sm.ov ?? []);
    if (types.has("ring")) rows.push(row(cx.smoker ? "ring" : "ring_no_smoker"));
    if (types.has("star")) rows.push(row("star"));
    const ref = sm.obj ?? {};
    if (ref.plant === "ref") rows.push(row("ref_plant", { clock: cx.clock(ref.plant_t) }));
    rows.push(row("end"));
    void ps;
    return rows;
  }
  if (view.cue === "ghost") return [row("ghost"), row("same")];
  if (view.cue === "timing" || view.cue === "timing_generic") {
    const rows = [row("band")];
    if (view.cd?.star) rows.push(row("star"));
    rows.push(row("same"));
    return rows;
  }
  return [];
}

/** The cue view's correction sentences, one group per right moment (`cue_sents`). */
export function cueSents(view: View, cx: Ctx): KP[][] {
  const F = "replay.fix.";
  const cd = view.cd ?? {},
    p = view.p;
  const who = cd.entrant ? tok(cd.entrant) : "";
  if (view.cue === "ghost") {
    const out: KP[] = [[`${F}ghost`, {}]];
    if (hasReason(cx.lang, view.why)) out.push(reasonSent(view.why!, view.f ?? {}));
    return [out];
  }
  if (view.cue === "timing") {
    const missing: string[] = cd.missing ?? [];
    const band: KP[] = [[`${F}band_exec`, {}]];
    if (missing.includes("smoke") && !cx.smoker) band.push([`${F}band_no_smoker`, {}]);
    else if (missing.includes("smoke")) {
      band.push([`${F}band_smoke`, {}]);
      if (!cd.ring) band.push([`${F}band_nopos`, {}]);
    }
    if (missing.includes("flash")) band.push([`${F}band_flash`, {}]);
    const entry: KP[] = [[`${F}entry_exec`, { who }], missing.includes("flash") ? [`${F}flash_star`, {}] : [`${F}only_smoke`, {}]];
    return [band, entry];
  }
  if (view.cue === "timing_generic")
    return [[[`${F}band_generic_${p === "entry_flash_timing" ? "flash" : "chain"}`, {}]], [[`${F}entry_exec`, { who }]]];
  return [];
}

/** Everything the page writes for one view, as sentence groups (`round_fixture`'s view part). */
export type ViewText = {
  state: "sim" | "cue" | "text" | "none" | "not_assessed";
  p: string | null;
  title: string;
  what: KP[];
  fix: KP[];
  label: KP[];
  note: KP[];
  reason: KP[];
  left: KP[];
  /** One group per right moment (view.rm order). */
  right: KP[][];
  proof: KP[][];
};
export function viewText(view: View, cx: Ctx, ps: (label: string) => number | undefined, right: ListMoment[]): ViewText {
  if (!view.p) {
    const na = view.read === "not_assessed";
    return {
      state: na ? "not_assessed" : "none",
      p: null,
      title: cx.t(na ? "replay.card.na_title" : "replay.card.none_title"),
      what: [[na ? "replay.card.na_what" : "replay.card.none_what", {}]],
      fix: [],
      label: [],
      note: na ? [] : [["replay.card.none_note", {}]],
      reason: [],
      left: na ? [] : [["replay.card.none_left", {}]],
      right: [],
      proof: [],
    };
  }
  const [what, fix] = paneSents(view, cx);
  const v: ViewText = {
    state: view.st as ViewText["state"],
    p: view.p,
    title: principleTitle(cx.lang, view.p),
    what,
    fix,
    label: [],
    note: [],
    reason: [],
    left: [],
    right: [],
    proof: [],
  };
  if (view.st === "sim") {
    v.right = right.map((m) => fixSents(m, view, cx, ps));
    v.label = [["replay.state.sim_label", {}]];
    const sm = view.sm ?? {};
    const et = sm.et ?? view.sim?.enemies_t;
    const kr = sm.kr;
    v.note =
      kr && et != null && kr[1] !== et
        ? [["replay.state.sim_note_kill", { clock: cx.clock(et), killer: tok(kr[0]), kill_clock: cx.clock(kr[1]) }]]
        : [["replay.state.sim_note", { clock: et != null ? cx.clock(et) : "?" }]];
  } else if (view.st === "cue") {
    v.right = cueSents(view, cx);
    if (view.cue === "ghost") v.label = [["replay.state.cue_ghost_label", {}]];
    else {
      v.label = [[view.cd?.star ? "replay.state.cue_timing_star_label" : "replay.state.cue_timing_label", {}]];
      if (hasReason(cx.lang, view.why)) v.reason = [reasonSent(view.why!, view.f ?? {})];
    }
  } else {
    v.label = [["replay.state.text_label", {}]];
    if (hasReason(cx.lang, view.why)) v.reason = [reasonSent(view.why!, view.f ?? {})];
    // a non-simulated retake still names its budget (could_group, carry-over a)
    if (view.p === "retake_together") v.right = right.map((m) => fixSents(m, view, cx, ps));
  }
  v.proof = proofRows(view, cx, ps);
  return v;
}

/** The principle's title (TA-4 retitle: the bad-card title, not the catalog short). */
export function principleTitle(lang: Lang, p: string) {
  return text(lang, `teamwork:assessment.p.${p}.bad.title`);
}

/** The round's one-line summary (`round_fixture`'s summary). */
export function summaryParts(round: Round, cx: Ctx): { parts: KP[]; tail: KP } {
  const parts: KP[] = [[round.side === "attack" ? "replay.summary.attack" : "replay.summary.defense", {}]];
  const ex = round.sum?.exec;
  if (ex) {
    if (ex.team === "us") {
      const ks = [...(ex.kinds ?? [])].sort();
      parts.push(ks.length ? ["replay.summary.exec_us_kinds", { site: ex.site, kinds: cx.kinds(ks) }] : ["replay.summary.exec_us_none", { site: ex.site }]);
    } else parts.push(["replay.summary.exec_them", { site: ex.site }]);
  }
  const fb = (round.moments ?? []).find((m) => m.k === "first_blood");
  if (fb) parts.push([fb.f?.ours ? "replay.summary.fb_us" : "replay.summary.fb_them", {}]);
  if (round.sum?.plant) parts.push([round.sum.plant.team === "us" ? "replay.summary.plant_us" : "replay.summary.plant_them", {}]);
  let res = round.res ?? "time";
  if (res === "defuse") res = round.won ? "defuse_us" : "defuse_them";
  else if (res === "detonate" || res === "time") res = `${res}_${round.won ? "won" : "lost"}`;
  parts.push([`replay.summary.res.${res}`, {}]);
  const v0 = round.views[0];
  const tail: KP = !v0?.p
    ? [v0?.read === "not_assessed" ? "replay.summary.na" : "replay.summary.none", {}]
    : ["replay.summary.fix", { title: principleTitle(cx.lang, v0.p) }];
  return { parts, tail };
}

/** Name tokens (⟦Red Sage⟧) of the parameters -> the agent name of the language, swapped in before the frozen
 * spacing rule runs (i18n `text` with names), as the TA-3f fixtures read. */
function namesIn(lang: Lang, p: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const tx = new Texts(lang);
  for (const v of Object.values(p))
    for (const m of String(v).matchAll(/⟦([^⟧]+)⟧/g)) {
      try {
        out[m[1]] = tx.agent(m[1]);
      } catch {
        out[m[1]] = m[1].slice(m[1].indexOf(" ") + 1);
      }
    }
  return out;
}
export const one = (lang: Lang, [k, p]: KP) => text(lang, `teamwork:${k}`, p, namesIn(lang, p));
/** Sentences joined the reference way ("" in zh, " " in en). */
export function say(lang: Lang, rows: KP[]): string {
  return rows.map((r) => one(lang, r)).join(lang === "zh-CN" ? "" : " ");
}
export function summaryLine(lang: Lang, round: Round, cx: Ctx): string {
  const { parts, tail } = summaryParts(round, cx);
  const line = text(lang, "teamwork:replay.summary.line", {
    parts: parts.map((r) => one(lang, r)).join(text(lang, "teamwork:replay.summary.sep")),
  });
  return line + (lang === "zh-CN" ? "" : " ") + one(lang, tail);
}
export { otherTeam };
