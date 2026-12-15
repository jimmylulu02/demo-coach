// TA-4 phase 2: the App's own team assessment cards. The native `team_assessment` command (coach/local.rs) returns
// the guarded coach requests (zh-CN and en), the TA-1 assessment over them and the stored round replay rows; this
// module builds every card, list row, trend line, thin / n.a. line, the "回合复盘里看" link fields and part B "我自己"
// from them, sentence for sentence the way the Python reference builds them (app/tests/assessment_proto.py over the
// TA-3f builder research/ai2/teamwork_fixtures.py). app/tests/assessment-parity.test.ts holds the two equal.
//
// Sentences are [slot, key, params] per language with agent name tokens ⟦Red Sage⟧; the page finishes them with
// `text()` (names, count nouns, Chinese spacing). Lengths for table A are measured here on the raw template, as the
// reference does, and the round variants are picked for both languages together (the same facts in each).
import catalog from "../../llm/tactics.json";
import rules from "../../llm/team_assessment.json";
import principlesEn from "../../i18n/principles.en.json";
import principlesZh from "../../i18n/principles.zh-CN.json";
import { resources, type Lang } from "./i18n";
import type { Team } from "./round-link";

export const LANGS: Lang[] = ["zh-CN", "en"];
export type Params = Record<string, unknown>;
export type Sentence = [string, string, Params];
type Any = any; // the request and the assessment are JSON from the native side (contract 2.0, TA-1)

// ---- the native answer ------------------------------------------------------------------------------------------
export type Perspective = {
  team?: Team;
  status: "ok" | "unsupported_map" | "duplicate_agent";
  aliases?: [string, string, Team][];
  req?: Record<Lang, Any>;
  res?: Record<Lang, Any>;
  alias_res?: Record<Lang, Record<string, Any>>;
};
export type ReplayRow = {
  r: number;
  state: string;
  clk: (number | null)[];
  moments: Any[];
  views: { p: string | null; st: string; anchor?: string | null }[];
};
export type RetakeTimes = { go: number; plant: number; transit_ms: number; spare_ms: number };
export type MatchData = {
  rows: Record<string, ReplayRow[]>;
  budget: Record<string, Record<string, RetakeTimes>>;
};
export type Answer = { v: number; views: Perspective[]; matches: Record<string, MatchData> };

// ---- the sections the page shows (the Python reference's shape) -------------------------------------------------
export type LinkFields = {
  m: string;
  team: Team;
  r: number;
  p: string;
  row: string;
  view?: string | false;
  a?: string;
  sub?: string;
  t?: number;
};
export type Item = {
  principle: string;
  verdict: "bad" | "good";
  place: "card" | "list" | "list_hidden" | "trend";
  tier: "A" | "B" | null;
  n: number;
  of: number;
  lead: number | [string, number] | null;
  cited: (number | [string, number | null])[];
  card: Record<Lang, Sentence[]>;
  line?: Record<Lang, Sentence[]>;
  links?: Record<string, LinkFields>;
  split?: [string, number, number][];
};
export type Section = {
  status: "ok" | "unsupported_map" | "duplicate_agent";
  match?: string;
  team?: string;
  merged?: [string, string, Team][];
  names: Record<Lang, Record<string, string>>;
  items: Item[];
  lines: Partial<Record<"thin" | "na", Record<Lang, Sentence[]>>>;
};
export type KeyRound = {
  kind: "clutch" | "first_kill" | "first_death" | "last";
  r: number;
  t: number | null;
  clock?: string;
  n_opp?: number;
  won: boolean;
  other?: string;
  traded?: boolean;
  kills?: number;
  died?: string | null;
  a: string | null;
};
export type MePart = {
  team: Team;
  focus: boolean;
  coord: {
    first: number[];
    follow: number[];
    support: number[];
    exec_rounds: number;
    deaths: number;
    traded: number[];
    untraded: number[];
    trader: number[];
  };
  key: KeyRound[];
};

// ---- constants of the TA-3f builder -----------------------------------------------------------------------------
// Table A (§2.1) limits: zh in Word-style units, en in words
const LIMITS: Record<string, [number, number]> = {
  title: [12, 6], line1: [60, 26], round: [60, 26], what_total: [240, 105], step: [32, 16],
  keep: [40, 20], part: [60, 28], limit: [50, 24], list_row: [30, 14],
};
const EXEC_GROUP = ["exec_smoke_and_flash", "entry_not_dry", "exec_chain_tight", "entry_flash_timing"];
const SOURCE_ORDER = ["definition", "game_rule", "pro_data", "pro_coach", "coaching_guide"];
const KIND_ORDER = ["smoke", "flash", "stun", "molly", "wall", "recon", "trap"];
// The execute principles judge the execute; the link's merged sub-anchor is the exec moment (ROUND_REPLAY B.7).
const SUB_KIND: Record<string, string> = { exec_smoke_and_flash: "exec", exec_chain_tight: "exec" };
/** Non-ultimate utility kinds per agent: pipeline/ref/utility_classes.csv (`ult == false`). A test checks the two
 *  agree, so a new agent in the reference fails the build instead of naming nobody in the roster steps. */
export const UTILITY_KINDS: Record<string, string[]> = {
  Breach: ["flash", "molly", "stun"], Brimstone: ["molly", "smoke"], Chamber: ["trap"], Clove: ["molly", "smoke"],
  Cypher: ["recon", "smoke", "trap"], Deadlock: ["stun", "trap", "wall"], Fade: ["recon", "stun"],
  Gekko: ["flash", "molly", "stun"],
  Harbor: ["smoke", "stun", "wall"], Hush: ["flash", "other"], Iso: ["wall"], Jett: ["smoke"],
  "KAY/O": ["flash", "molly", "recon"], Killjoy: ["molly", "trap"], Miks: ["heal", "smoke", "stun"],
  Neon: ["stun", "wall"], Omen: ["flash", "smoke"], Phoenix: ["flash", "molly", "wall"], Raze: ["molly", "move"],
  Reyna: ["flash"], Sage: ["stun", "wall"], Skye: ["flash", "recon"], Sova: ["molly", "recon"],
  Tejo: ["molly", "recon", "stun"], Veto: ["trap"], Viper: ["molly", "smoke", "wall"], Vyse: ["molly", "trap"],
  Waylay: ["stun"], Yoru: ["decoy", "flash"],
};
const PRINCIPLES: Record<Lang, Any> = { "zh-CN": principlesZh, en: principlesEn };
const TACTICS: Record<string, Any> = Object.fromEntries(
  (catalog as Any).principles.map((p: Any) => [p.id, p]),
);
const REFS: Record<string, Any> = Object.fromEntries(
  Object.entries((rules as Any).principles).map(([pid, rule]: [string, Any]) => [pid, rule.reference]),
);
// Table A cuts (TA-3f fix round ruling 2): the non-failure details go first, in this order.
const DETAIL_ORDER: Record<string, string[]> = {
  exec_smoke_and_flash: ["@died", "@players", "entry", "support_people", "support_one", "support_span",
    "support_last_one", "support_last"],
  entry_not_dry: ["@died", "@players", "@plain", "entry", "@late_flash"],
  exec_chain_tight: ["@died", "@players", "@plain", "entry"],
  postplant_keep_util: ["@plant", "them_arrivals", "them_arrivals_plain", "them_arrival_one"],
  retake_together: ["retake_defused", "retake_not_defused", "retake_util", "retake_arrivals_uneven",
    "retake_arrivals", "retake_one", "@anchors_n"],
};

// ---- Python-compatible text helpers -----------------------------------------------------------------------------
function lookup(lang: Lang, key: string): string {
  let node: Any = resources[lang].teamwork;
  for (const part of key.split(".")) node = node?.[part];
  if (typeof node !== "string") throw Error(`teamwork key ${key}`);
  return node;
}
/** The raw template with its parameters, as the reference's `render` (no count nouns, no spacing). */
export function render(lang: Lang, key: string, params: Params): string {
  return lookup(lang, key).replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name) => {
    if (!(name in params)) throw Error(`${lang} ${key}: missing ${name}`);
    return String(params[name]);
  });
}
/** Python's `f"{x:.{digits}f}"`: the exact binary value, rounded half to even. */
export function pyFixed(x: number, digits: number): string {
  const exact = Math.abs(x).toFixed(100);
  const [int, frac] = exact.split(".");
  const keep = frac.slice(0, digits);
  const rest = frac.slice(digits);
  let digitsStr = int + keep;
  const first = rest[0];
  const tail = rest.slice(1).replace(/0+$/, "");
  let up = first > "5" || (first === "5" && tail.length > 0);
  if (first === "5" && tail.length === 0) up = Number(digitsStr[digitsStr.length - 1]) % 2 === 1;
  if (up) digitsStr = (BigInt(digitsStr) + 1n).toString().padStart(digitsStr.length, "0");
  const i = digitsStr.length - digits;
  const out = digits ? `${digitsStr.slice(0, i) || "0"}.${digitsStr.slice(i)}` : digitsStr;
  return x < 0 || Object.is(x, -0) ? "-" + out : out;
}
const fmt1 = (x: number) => pyFixed(x, 1);
const pyRound1 = (x: number) => Number(pyFixed(x, 1));
const CJK_UNIT = /[　-〿一-鿿＀-￯‘-”]/;
/** zh: Word-style count (each Han character or CJK punctuation mark 1, each ASCII run 1). en: words. */
export function countUnits(text: string, lang: Lang): number {
  if (lang === "en") return text.split(/\s+/).filter((w) => w && /[A-Za-z0-9]/.test(w)).length;
  let n = 0;
  for (const tok of text.match(/[A-Za-z0-9][A-Za-z0-9/:.+%'-]*|[^\sA-Za-z0-9]/g) ?? [])
    if (/^[A-Za-z0-9]/.test(tok) || CJK_UNIT.test(tok[0])) n += 1;
  return n;
}
export function swapTokens(text: string, names: Record<string, string>) {
  return text.replace(/⟦([^⟧]+)⟧/g, (_, t) => names[t] ?? t);
}
const otherTeam = (team: string) => (team === "Red" ? "Blue" : "Red");
const clockS = (c: string) => {
  const [m, s] = c.split(":");
  return Number(m) * 60 + Number(s);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Per-language helper for one perspective (the reference's `L`). */
class X {
  constructor(
    readonly lang: Lang,
    readonly team: string,
  ) {}
  t(key: string, p: Params = {}) {
    return render(this.lang, key, p);
  }
  tok(player: string) {
    if (player.includes(":")) {
      const [side, agent] = [player.slice(0, player.indexOf(":")), player.slice(player.indexOf(":") + 1)];
      return `⟦${side === "us" ? this.team : otherTeam(this.team)} ${agent}⟧`;
    }
    return `⟦${player}⟧`;
  }
  lst(items: unknown[], ns = "assessment", pair = true) {
    const xs = items.map(String);
    if (xs.length <= 1) return xs.join("");
    const sep = this.t(`${ns}.list.sep`);
    const and = this.t(`${ns}.list.and`);
    if (this.lang === "zh-CN" && !(pair && xs.length === 2)) return xs.join(sep);
    return xs.slice(0, -1).join(sep) + and + xs[xs.length - 1];
  }
  lstOr(items: unknown[]) {
    const xs = items.map(String);
    return xs.length === 1 ? xs[0] : xs.slice(0, -1).join(this.t("assessment.list.sep")) + this.t("assessment.list.or") + xs[xs.length - 1];
  }
  plus(s: string) {
    return this.t("assessment.clock_plus", { s });
  }
  dtoT(t: string) {
    return String(t).startsWith("+") ? this.plus(String(t).slice(1)) : t;
  }
  kind(k: string) {
    return this.t(`replay.kind.${k}`);
  }
  kinds(ks: string[]) {
    return this.lst([...ks].sort((a, b) => KIND_ORDER.indexOf(a) - KIND_ORDER.indexOf(b)).map((k) => this.kind(k)));
  }
}

// ---- cards (teamwork_fixtures.py) -------------------------------------------------------------------------------
type KP = [string, Params];

function aggOf(req: Any, pid: string, scope?: string) {
  const a = req.aggregates.find((x: Any) => x.principle === pid && (!scope || x.scope === scope));
  const counts: Record<string, number> = Object.fromEntries((a.counts ?? []).map((c: Any) => [c.name, c.value]));
  const focus: Record<string, number> = Object.fromEntries((a.focus ?? []).map((c: Any) => [c.name, c.value]));
  return { a, counts, focus };
}
function focusFact(m: Any, key: string) {
  if (!m.focus) return null;
  return m.focus.facts.find((f: Any) => f.key === key) ?? null;
}
function roster(m: Any, ...kinds: string[]): string[] {
  return m.players
    .filter((p: Any) => {
      const [side, agent] = [p.player.slice(0, p.player.indexOf(":")), p.player.slice(p.player.indexOf(":") + 1)];
      return side === "us" && (UTILITY_KINDS[agent] ?? []).some((k) => kinds.includes(k));
    })
    .map((p: Any) => p.player);
}
function whyParams(lang: Lang, pid: string, cat: Any[]): [Params, string | null] {
  const pr = cat.find((p) => p.id === pid);
  const kinds: string[] = [];
  for (const s of TACTICS[pid].sources ?? []) {
    const k = typeof s === "object" ? s.kind : s;
    if (!kinds.includes(k)) kinds.push(k);
  }
  kinds.sort((a, b) => SOURCE_ORDER.indexOf(a) - SOURCE_ORDER.indexOf(b));
  const names = kinds.slice(0, 2).map((k) => PRINCIPLES[lang].source_kind[k]);
  const source = names.length === 1 ? names[0] : render(lang, "assessment.source_pair", { first: names[0], second: names[1] });
  const confidence = PRINCIPLES[lang].confidence[TACTICS[pid].confidence];
  return [{ text: pr.text, source, confidence }, pr.solo_queue_note ?? null];
}
const roundDto = (m: Any, r: number) => m.rounds.find((x: Any) => x.r === r);

function execClause(x: X, d: Any, r: number, pid: string): KP[] {
  const ex = d.exec;
  const en = ex.entry ?? {};
  const verb = x.t(ex.class === "rush" ? "assessment.verb.rush" : "assessment.verb.hit");
  const kinds: string[] = ex.kinds ?? [];
  const base = { r, clock: ex.clock, verb, site: ex.site };
  const out: KP[] = [];
  if (pid === "entry_flash_timing") {
    if (en.who)
      out.push([en.flash_for ? "assessment.round.flash_yes" : "assessment.round.flash_none",
        { r, who: x.tok(en.who), clock: en.clock, site: ex.site }]);
    return out;
  }
  if (!kinds.length && pid !== "exec_smoke_and_flash") out.push(["assessment.round.exec_plain", base]);
  else if (!kinds.length) out.push(["assessment.round.exec_none", base]);
  else if (pid === "exec_smoke_and_flash") {
    const noSmoke = !kinds.includes("smoke");
    const noFlash = !(kinds.includes("flash") || kinds.includes("stun"));
    if (noSmoke && noFlash) out.push(["assessment.round.exec_kinds_missing_both", { ...base, kinds: x.kinds(kinds) }]);
    else if (noSmoke || noFlash) {
      const missing = noSmoke ? x.kind("smoke") : x.lstOr([x.kind("flash"), x.kind("stun")]);
      out.push(["assessment.round.exec_kinds_missing", { ...base, kinds: x.kinds(kinds), missing }]);
    } else if ((ex.util_players ?? 0) > 1)
      out.push(["assessment.round.exec_players", { ...base, players: ex.util_players, kinds: x.kinds(kinds) }]);
    else out.push(["assessment.round.exec_kinds", { ...base, kinds: x.kinds(kinds) }]);
  } else out.push(["assessment.round.exec_kinds", { ...base, kinds: x.kinds(kinds) }]);
  if (!en.who) return out;
  const by: string[] = en.support_by ?? [];
  const sk: string[] = en.support_kinds ?? [];
  if (pid === "entry_not_dry" && en.dry) {
    const late = kinds.length > 0 && clockS(en.clock) >= clockS(ex.clock) - 7;
    if (late) {
      if (out.length && out[out.length - 1][0] === "assessment.round.exec_kinds")
        out[out.length - 1] = ["assessment.round.exec_kinds_late", out[out.length - 1][1]];
      else out.push(["assessment.round.late_kinds", { kinds: x.kinds(kinds) }]);
    } else out.push(["assessment.round.dry_mates", { site: ex.site }]);
    if (en.flash_for && !late) out.push(["assessment.round.dry_flash_late", {}]);
  } else if (pid === "exec_chain_tight" && en.support_last_s != null) {
    if (by.length === 1 && sk.length === 1)
      out.push(["assessment.round.support_last_one", { who: x.tok(by[0]), kind: x.kind(sk[0]), last_s: fmt1(en.support_last_s) }]);
    else out.push(["assessment.round.support_last", { last_s: fmt1(en.support_last_s) }]);
  } else if (by.length && en.support_s != null) {
    if (by.length === 1 && sk.length === 1)
      out.push(["assessment.round.support_one", { who: x.tok(by[0]), kind: x.kind(sk[0]), s: fmt1(en.support_s) }]);
    else if (en.support_last_s != null && en.support_last_s !== en.support_s)
      out.push(["assessment.round.support_people", {
        people: x.lst(by.map((p) => x.tok(p))), kinds: x.kinds(sk),
        first_s: fmt1(en.support_s), last_s: fmt1(en.support_last_s),
      }]);
  }
  if (en.died_s != null)
    out.push(["assessment.round.entry_died", { who: x.tok(en.who), clock: en.clock, died_s: fmt1(en.died_s) }]);
  else out.push(["assessment.round.entry", { who: x.tok(en.who), clock: en.clock }]);
  return out;
}

const dtoSeconds = (t: unknown) => {
  const s = String(t);
  return s.startsWith("+") ? Number(s.slice(1)) : -clockS(s);
};
export const strictlyLater = (times: unknown[]) => {
  const s = times.map(dtoSeconds);
  return s.every((v, i) => i === 0 || v > s[i - 1]);
};

function plantClause(x: X, d: Any, r: number): KP[] {
  const pl = d.plant;
  const rt = d.retake ?? {};
  const out: KP[] = [];
  const anchors: string[] = rt.anchor_players ?? [];
  if (anchors.length)
    out.push(["assessment.round.plant_anchors", { r, clock: pl.clock, site: pl.site, who: x.lst(anchors.map((p) => x.tok(p))) }]);
  else out.push(["assessment.round.plant", { r, clock: pl.clock, site: pl.site }]);
  const arr: Any[] = rt.arrivals ?? [];
  if (arr.length === 1) out.push(["assessment.round.them_arrival_one", { who: x.tok(arr[0].who), t: x.dtoT(arr[0].t) }]);
  else if (arr.length) {
    const seq = x.lst(arr.map((a) => x.t("assessment.item.arrival", { who: x.tok(a.who), t: x.dtoT(a.t) })), "assessment", false);
    const key = strictlyLater(arr.map((a) => a.t)) ? "assessment.round.them_arrivals" : "assessment.round.them_arrivals_plain";
    out.push([key, { seq }]);
  }
  out.push([pl.post_util ? "assessment.round.post_yes" : "assessment.round.post_none", {}]);
  return out;
}

function at15Text(x: X, at15: Record<string, number | null>) {
  return x.lst(
    Object.entries(at15)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .filter(([, n]) => n != null)
      .map(([site, n]) => x.t("assessment.item.site_count", { site, n })),
    "assessment",
    false,
  );
}

function setupClause(x: X, d: Any, r: number): KP[] {
  const df = d.def;
  const ex = d.exec;
  const pl = d.plant;
  const base = { r, at15: at15Text(x, df.at15) };
  if (ex && ex.team === "them") {
    const verb = x.t(ex.class === "rush" ? "assessment.verb.rush" : "assessment.verb.hit");
    if (pl && pl.team === "them")
      return [["assessment.round.setup_hit_plant", { ...base, clock: ex.clock, verb, site: ex.site, plant: pl.clock }]];
    return [["assessment.round.setup_hit", { ...base, clock: ex.clock, verb, site: ex.site }]];
  }
  return [["assessment.round.setup", base]];
}

function retakeClause(x: X, d: Any, r: number): KP[] {
  const pl = d.plant;
  const rt = d.retake;
  const head = { r, clock: pl.clock, site: pl.site, alive: rt.alive };
  const out: KP[] = rt.anchor_players?.length
    ? [["assessment.round.retake_head_anchors", { ...head, who: x.lst(rt.anchor_players.map((p: string) => x.tok(p))) }]]
    : [["assessment.round.retake_head", head]];
  const arr: Any[] = rt.arrivals ?? [];
  const aloneOne = !!rt.first_alone && arr.length === 1;
  const last = rt.alive === 1 && aloneOne;
  if (arr.length === 1 && !last) out.push(["assessment.round.retake_one", { who: x.tok(arr[0].who), t: x.dtoT(arr[0].t) }]);
  else if (arr.length) {
    const ts = arr.filter((a) => String(a.t).startsWith("+")).map((a) => Number(String(a.t).replace(/^\++/, "")));
    const gaps = new Set(ts.slice(1).map((b, i) => pyRound1(b - ts[i])));
    const seq = x.lst(arr.map((a) => x.t("assessment.item.arrival", { who: x.tok(a.who), t: x.dtoT(a.t) })), "assessment", false);
    if (ts.length === arr.length && gaps.size === 1 && !gaps.has(0))
      out.push(["assessment.round.retake_arrivals", { seq, gap: fmt1([...gaps][0]) }]);
    else out.push(["assessment.round.retake_arrivals_uneven", { seq }]);
  }
  if (last) {
    const who = x.tok(arr[0].who);
    const t = x.dtoT(arr[0].t);
    if (rt.util_before === false) out.push(["assessment.round.retake_last_no_util", { site: pl.site, who, t }]);
    else out.push(["assessment.round.retake_last_died", { who, t }]);
  } else if (rt.util_before === false && aloneOne)
    out.push(["assessment.round.retake_alone_no_util", { site: pl.site, who: x.tok(arr[0].who) }]);
  else {
    if (rt.util_before === false) out.push(["assessment.round.retake_no_util", { site: pl.site }]);
    else if (rt.util_before === true) out.push(["assessment.round.retake_util", { site: pl.site }]);
    if (rt.first_alone)
      out.push(arr.length > 1
        ? ["assessment.round.retake_alone_second", {}]
        : ["assessment.round.retake_alone_nosecond", { who: x.tok(arr[0].who) }]);
  }
  if (rt.defused != null)
    out.push([rt.defused ? "assessment.round.retake_defused" : "assessment.round.retake_not_defused", {}]);
  return out;
}

function deathItems(x: X, d: Any): string[] {
  const rows = d.kills.filter((k: Any) => k.victim.startsWith("us:"));
  return rows.map((k: Any, i: number) => {
    const who = x.tok(k.victim);
    const t = x.dtoT(k.t);
    if (!k.place) return x.t("assessment.item.death_noplace", { who, t });
    if (k.mate_m == null) return x.t("assessment.item.death_nomate", { who, t, place: k.place });
    return x.t(i === 0 ? "assessment.item.death_first" : "assessment.item.death", { who, t, place: k.place, mate_m: k.mate_m });
  });
}

function tradeVariants(x: X, d: Any, r: number): KP[][] {
  const items = deathItems(x, d);
  const out: KP[][] = [[["assessment.round.deaths", { r, deaths: x.lst(items, "assessment", false) }]]];
  for (let keep = items.length - 1; keep > 0; keep--)
    out.push([["assessment.round.deaths_more", { r, deaths: x.lst(items.slice(0, keep), "assessment", false), more: items.length - keep }]]);
  return out;
}

function rotateClause(x: X, d: Any, r: number): KP[] {
  const ex = d.exec ?? {};
  for (const le of d.def.left_early ?? [])
    return [["assessment.round.rotate", {
      r, who: x.tok(le.who), left: le.left, from: le.from, to: le.to, seen: le.attackers_seen,
      exec: ex.clock ?? "?", site: ex.site ?? "?",
    }]];
  return [];
}

function econClause(x: X, d: Any, r: number, verdict: string): KP[] {
  const buy = d.buy.us;
  const buys = (resources[x.lang].teamwork as Any).assessment.buy;
  const bname = buy in buys ? x.t(`assessment.buy.${buy}`) : buy;
  if (verdict === "good") return [["assessment.round.econ_good", { r, buy: bname }]];
  if (buy === "split") return [["assessment.round.econ_split", { r }]];
  return [["assessment.round.econ_desync", { r, buy: bname }]];
}

const joiner = (lang: Lang) => (lang === "zh-CN" ? "" : " ");
function fits(lang: Lang, names: Record<string, string>, slot: string, sents: KP[]) {
  const lim = LIMITS[slot][lang === "zh-CN" ? 0 : 1];
  const txt = sents.map(([k, p]) => render(lang, k, p)).join(joiner(lang));
  return countUnits(swapTokens(txt, names), lang) <= lim;
}

function roundVariants(x: X, pid: string, verdict: string, d: Any, r: number): KP[][] {
  if (pid === "entry_trade_spacing") return tradeVariants(x, d, r);
  let s: KP[] = EXEC_GROUP.includes(pid)
    ? execClause(x, d, r, pid)
    : pid === "postplant_keep_util"
      ? plantClause(x, d, r)
      : pid === "def_setup_cover"
        ? setupClause(x, d, r)
        : pid === "retake_together"
          ? retakeClause(x, d, r)
          : pid === "def_rotate_on_signals"
            ? rotateClause(x, d, r)
            : pid === "econ_buy_together"
              ? econClause(x, d, r, verdict)
              : [];
  const out = [s];
  const R = "assessment.round.";
  const pick = (p: Params, keys: string[]) => Object.fromEntries(Object.entries(p).filter(([a]) => keys.includes(a)));
  const drop = (p: Params, key: string) => Object.fromEntries(Object.entries(p).filter(([a]) => a !== key));
  for (const step of DETAIL_ORDER[pid] ?? []) {
    let next: KP[];
    if (step === "@died") next = s.map(([k, p]) => (k === R + "entry_died" ? [R + "entry", { who: p.who, clock: p.clock }] : [k, p]));
    else if (step === "@players") next = s.map(([k, p]) => (k === R + "exec_players" ? [R + "exec_kinds", drop(p, "players")] : [k, p]));
    else if (step === "@plain")
      next = s.map(([k, p]) =>
        k === R + "exec_kinds" || k === R + "exec_players" ? [R + "exec_plain", pick(p, ["r", "clock", "verb", "site"])] : [k, p]);
    else if (step === "@anchors_n")
      next = s.map(([k, p]) =>
        k === R + "retake_head_anchors"
          ? [R + "retake_head_anchors_n", { r: p.r, clock: p.clock, site: p.site, n: d.retake.anchor_players.length }]
          : [k, p]);
    else if (step === "@late_flash") {
      const late = s.some(([k]) => k === R + "late_kinds" || k === R + "exec_kinds_late");
      next = late ? s.filter(([k]) => k !== R + "dry_flash_late") : s;
    } else if (step === "@plant") next = s.map(([k, p]) => (k === R + "plant_anchors" ? [R + "plant", drop(p, "who")] : [k, p]));
    else next = s.filter(([k]) => k !== R + step);
    if (!same(next, s) && next.length) {
      s = next;
      out.push(s);
    }
  }
  return out;
}

type RoundsMark = { rounds: (number | string)[]; fixed: number; variants: KP[][][] };
type Draft = (Sentence | ["__rounds__", RoundsMark])[];

function fitRounds(parts: Record<Lang, [Record<string, string>, number, KP[][][]]>): number[] {
  const langs = Object.keys(parts) as Lang[];
  const size = (lang: Lang, sents: KP[]) =>
    countUnits(swapTokens(sents.map(([k, p]) => render(lang, k, p)).join(joiner(lang)), parts[lang][0]), lang);
  const n = parts[langs[0]][2].length;
  const pick = new Array(n).fill(0);
  const lim = (slot: string, lang: Lang) => LIMITS[slot][lang === "zh-CN" ? 0 : 1];
  const room = (j: number) => Math.min(...langs.map((l) => parts[l][2][j].length));
  for (let j = 0; j < n; j++)
    while (pick[j] + 1 < room(j) && langs.some((l) => size(l, parts[l][2][j][pick[j]]) > lim("round", l))) pick[j] += 1;
  for (;;) {
    const over = langs.filter(
      (l) => parts[l][1] + parts[l][2].reduce((t, v, j) => t + size(l, v[pick[j]]), 0) > lim("what_total", l),
    );
    const can = [...Array(n).keys()].filter((j) => pick[j] + 1 < room(j));
    if (!over.length || !can.length) break;
    const lang = over[0];
    let best = can[0];
    for (const j of can) if (size(lang, parts[lang][2][j][pick[j]]) > size(lang, parts[lang][2][best][pick[best]])) best = j;
    pick[best] += 1;
  }
  return pick;
}

/** Replace the __rounds__ placeholder with the jointly picked round sentences (the reference's `resolve_rounds`). */
function resolveRounds(drafts: Record<Lang, Draft>, names: Record<Lang, Record<string, string>>): Record<Lang, Sentence[]> {
  const marks = Object.fromEntries(LANGS.map((l) => [l, drafts[l].findIndex((row) => row[0] === "__rounds__")])) as Record<Lang, number>;
  if (LANGS.some((l) => marks[l] < 0)) return drafts as Record<Lang, Sentence[]>;
  const parts = Object.fromEntries(
    LANGS.map((l) => {
      const mark = drafts[l][marks[l]][1] as unknown as RoundsMark;
      return [l, [names[l], mark.fixed, mark.variants]];
    }),
  ) as Record<Lang, [Record<string, string>, number, KP[][][]]>;
  const pick = fitRounds(parts);
  const out = {} as Record<Lang, Sentence[]>;
  for (const l of LANGS) {
    const mark = drafts[l][marks[l]][1] as unknown as RoundsMark;
    const rows: Sentence[] = [];
    mark.rounds.forEach((r, j) => {
      for (const [k, p] of parts[l][2][j][pick[j]]) rows.push([`round:${r}`, k, p]);
    });
    out[l] = [...(drafts[l].slice(0, marks[l]) as Sentence[]), ...rows, ...(drafts[l].slice(marks[l] + 1) as Sentence[])];
  }
  return out;
}

function steps(x: X, pid: string, verdict: string, m: Any): KP[] {
  const P = `assessment.p.${pid}.${verdict}`;
  const toks = (ps: string[]) => x.lst(ps.map((p) => x.tok(p)));
  if (verdict === "good") return [];
  if (pid === "exec_smoke_and_flash") {
    const smk = roster(m, "smoke");
    const fl = roster(m, "flash");
    const stn = roster(m, "stun");
    const out: KP[] = [smk.length ? [`${P}.step_smoker`, { agents: toks(smk) }] : [`${P}.step_no_smoker`, {}]];
    if (fl.length && stn.length) out.push([`${P}.step_flash_both`, { flash: toks(fl), stun: toks(stn) }]);
    else if (fl.length) out.push([`${P}.step_flash_only`, { flash: toks(fl) }]);
    else if (stn.length) out.push([`${P}.step_stun_only`, { stun: toks(stn) }]);
    else out.push([`${P}.step_flash_none`, {}]);
    out.push([`${P}.step_go`, {}]);
    return out;
  }
  if (pid === "entry_not_dry") {
    const smk = roster(m, "smoke");
    return [[`${P}.step_hold`, {}], smk.length ? [`${P}.step_who`, { agents: toks(smk) }] : [`${P}.step_who_any`, {}], [`${P}.step_go`, {}]];
  }
  if (pid === "exec_chain_tight") return [[`${P}.step_plan`, {}], [`${P}.step_window`, {}], [`${P}.step_go`, {}]];
  if (pid === "entry_flash_timing") return [[`${P}.step_timing`, {}], [`${P}.step_hold`, {}]];
  if (pid === "entry_trade_spacing") return [[`${P}.step_order`, {}], [`${P}.step_trade`, {}], [`${P}.step_spacing`, {}]];
  if (pid === "postplant_keep_util") {
    const who = roster(m, "smoke", "molly", "stun");
    return [who.length ? [`${P}.step_plan`, { who: toks(who) }] : [`${P}.step_plan_any`, {}], [`${P}.step_spread`, {}], [`${P}.step_use`, {}]];
  }
  if (pid === "def_setup_cover") {
    const rec = roster(m, "recon", "trap");
    return [
      [`${P}.step_each`, { map: m.map, sites: sitesOnMap(m).length }],
      rec.length ? [`${P}.step_stack`, { agents: toks(rec) }] : [`${P}.step_stack_any`, {}],
      [`${P}.step_fill`, {}],
    ];
  }
  if (pid === "def_rotate_on_signals") return [[`${P}.step_wait`, {}], [`${P}.step_call`, {}]];
  if (pid === "retake_together") return [[`${P}.step_wait`, {}], [`${P}.step_util`, {}], [`${P}.step_go`, {}]];
  if (pid === "econ_buy_together") return [[`${P}.step_check`, {}], [`${P}.step_call`, {}]];
  if (pid === "comp_has_controller") return [[`${P}.step_pick`, {}], [`${P}.step_fill`, {}]];
  return [];
}

function sitesOnMap(m: Any): string[] {
  const seen = new Set<string>();
  for (const d of m.rounds) for (const [s, n] of Object.entries(d.def?.at15 ?? {})) if (n != null) seen.add(s);
  return [...seen].sort();
}

function partSentences(pid: string, verdict: string, m: Any, req: Any, it: Any, cited: [string, number | null][]): KP[] | null {
  if (!m.focus) return null;
  const P = `assessment.p.${pid}.${verdict}`;
  const fo = aggOf(req, pid).focus;
  if (EXEC_GROUP.includes(pid)) {
    if (!("in_support_by" in fo) && pid !== "entry_flash_timing") return null;
    if (pid === "exec_smoke_and_flash" && verdict === "bad") {
      const me = m.focus.player;
      for (const [, r] of cited) {
        const en = roundDto(m, r!)?.exec?.entry ?? {};
        if (same(en.support_by, [me]) && (en.support_s ?? 0) > 3)
          return [[`${P}.part_early`, { in_support: fo.in_support_by, r, s: fmt1(en.support_s) }]];
      }
      return [[`${P}.part`, { in_support: fo.in_support_by }]];
    }
    if (pid === "exec_smoke_and_flash") return [[`${P}.part`, { of: it.of, in_support: fo.in_support_by }]];
    if (pid === "entry_not_dry") {
      if (!("first_entry" in fo)) return null;
      const p = { first_entry: fo.first_entry, first_dry: fo.first_entry_not_done ?? 0 };
      if (verdict === "bad") return [[`${P}.part`, { ...p, of: it.of, in_support: fo.in_support_by }], [`${P}.part_tip`, {}]];
      return [[`${P}.part`, p]];
    }
    if (pid === "exec_chain_tight") {
      if (verdict === "bad") return [[`${P}.part`, { in_support: fo.in_support_by, first_entry: fo.first_entry ?? 0 }]];
      return [[`${P}.part`, { in_support: fo.in_support_by }]];
    }
    if (pid === "entry_flash_timing") {
      if (!("first_entry" in fo)) return null;
      if (verdict === "bad") return [[`${P}.part`, { first_entry: fo.first_entry, first_dry: fo.first_entry_not_done ?? 0 }]];
      return [[`${P}.part`, { first_entry: fo.first_entry }]];
    }
  }
  if (pid === "entry_trade_spacing") {
    if (!("deaths" in fo)) return null;
    return [[`${P}.part`, { deaths: fo.deaths, traded: fo.deaths_traded_3s ?? 0, first_entry: fo.first_entry ?? 0 }]];
  }
  if (pid === "postplant_keep_util") {
    const f = focusFact(m, "att_postplant_util");
    return f == null ? null : [[`${P}.part`, { of_n: f.of_n, n: f.n }]];
  }
  if (pid === "def_setup_cover") {
    const f = focusFact(m, "def_util_on_hit");
    return f == null ? null : [[`${P}.part`, { of_n: f.of_n, n: f.n }]];
  }
  if (pid === "def_rotate_on_signals") {
    if (!("left_early" in fo)) return null;
    return [[`${P}.part`, { left: fo.left_early, left_bad: fo.left_early_not_done ?? 0 }]];
  }
  if (pid === "retake_together") {
    if (!("arrived" in fo)) return null;
    const p: Params = { arrived: fo.arrived, first: fo.first_arrival ?? 0 };
    if (verdict === "bad") p.alone = fo.first_arrival_alone ?? 0;
    return [[`${P}.part`, p]];
  }
  if (pid === "econ_buy_together") {
    const ec = m.focus.economy;
    if (!ec) return null;
    return [[`${P}.part`, { rounds: ec.rounds, solo_buy: ec.solo_buy, solo_save: ec.solo_save }]];
  }
  return null;
}

function what1(pid: string, verdict: string, it: Any, req: Any, res: Any, scope?: string): KP[] {
  const P = `assessment.p.${pid}.${verdict}`;
  const c = aggOf(req, pid, scope).counts;
  const { n, of } = it;
  const nd = () => res.verdicts.find((v: Any) => v.principle === pid)?.not_done ?? {};
  if (pid === "exec_smoke_and_flash" && verdict === "bad")
    return [[`${P}.what1`, { of, n, no_smoke: c.no_smoke ?? 0, no_flash: c.no_flash_or_stun ?? 0 }]];
  if (pid === "entry_trade_spacing") {
    const d = it.detail;
    const out: KP[] = [
      [`${P}.what1`, { of, n }],
      [`${P}.what2`, { of, not_done: d.not_done_75 ?? 0, deaths: c.deaths ?? 0, traded: c.deaths_traded_3s ?? 0 }],
    ];
    if (c.entry_died) out.push([`${P}.what2_entry`, { entry_died: c.entry_died, entry_traded: c.entry_traded_3s ?? 0 }]);
    return out;
  }
  if (pid === "def_setup_cover" && verdict === "bad")
    return [[`${P}.what1`, { empty: c.empty15_rounds ?? 0, of: c.def_rounds ?? of, n }]];
  if (pid === "retake_together" && verdict === "bad") {
    const v = nd();
    return [[`${P}.what1`, {
      plants: c.plants_against ?? 0, of, n, no_util: (v["retake.util_before"] ?? []).length,
      alone: (v["retake.first_alone"] ?? []).length, defused: c.defused ?? 0,
    }]];
  }
  if (pid === "econ_buy_together" && verdict === "bad") {
    const v = nd();
    return [[`${P}.what1`, { n, of, split: (v["buy.label"] ?? []).length, desync: (v["economy.desync"] ?? []).length }]];
  }
  if (pid === "comp_has_controller") return [[`${P}.what1`, {}]];
  return [[`${P}.what1`, { n, of }]];
}

function labelSents(x: X, it: Any): Sentence[] {
  const lk: string | null = it.label_key;
  const pk: string | null = it.label_prefix_key;
  if (!lk && !pk) return [];
  let params: Params = {};
  if (lk && ["bad_opportunities", "good_opportunities", "trade_collapse"].includes(lk.slice(lk.lastIndexOf(".") + 1))) {
    const [n, of] = REFS[it.principle][it.verdict];
    params = { n, of };
  }
  if (pk && lk) return [["label", "assessment.label_prefixed", { prefix: x.t(pk), label: render(x.lang, lk, params) }]];
  if (pk) return [["label", pk, {}]];
  return [["label", lk!, params]];
}

function retakeBudget(x: X, times: RetakeTimes | undefined, r: number): Params | null {
  if (!times) return null;
  return {
    r,
    go: x.plus(fmt1((times.go - times.plant) / 1000)),
    transit: pyFixed(times.transit_ms / 1000, 0),
    spare: pyFixed(times.spare_ms / 1000, 0),
  };
}

const SECTION_OF: Record<string, string> = { card: "bad", list: "bad_list", list_hidden: "bad_list", trend: "trend" };
const shortOf = (req: Any, pid: string) => req.catalog.find((p: Any) => p.id === pid).short;

/** One single-match card / list row / trend line (the reference's `build_card`). */
function buildCard(
  x: X,
  req: Any,
  res: Any,
  it: Any,
  names: Record<string, string>,
  itemsByPid: Record<string, Any>,
  budget: Record<string, RetakeTimes>,
  full = true,
): Draft {
  const m = req.matches[0];
  const lang = x.lang;
  const pid = it.principle;
  const verdict = it.verdict;
  const P = `assessment.p.${pid}.${verdict}`;
  const sents: Draft = [];
  const short = shortOf(req, pid);
  if ((it.place === "list" || it.place === "list_hidden") && !full) {
    const lp = pid === "comp_has_controller" ? { short, n: it.n, k: it.k ?? 1 } : { short, n: it.n, of: it.of };
    return [["list_row", `${P}.list`, lp], ...labelSents(x, it)];
  }
  if (it.place === "trend") return [["line1", `${P}.trend`, { short, n: it.n, of: it.of }]];
  sents.push(["title", `${P}.title`, {}], ...labelSents(x, it));
  for (const [k, p] of what1(pid, verdict, it, req, res)) sents.push([k.endsWith("what1") ? "line1" : "line2", k, p]);
  if (it.expected != null) sents.push(["ref", "assessment.ref_grey", { expected: it.expected }]);
  const afk = aggOf(req, pid).counts.afk_excluded;
  if (afk) sents.push(["line2", "assessment.afk", { afk }]);
  const rs: number[] = it.cited_rounds.map((c: Any) => c[1]).filter((r: Any) => r != null);
  const fixed = (sents as Sentence[])
    .filter(([slot]) => slot === "line1" || slot === "line2")
    .reduce((t, [, k, p]) => t + countUnits(swapTokens(render(lang, k, p), names), lang), 0);
  sents.push(["__rounds__", { rounds: rs, fixed, variants: rs.map((r) => roundVariants(x, pid, verdict, roundDto(m, r), r)) }]);
  const [why, solo] = whyParams(lang, pid, req.catalog);
  sents.push(["why", "assessment.why", why]);
  if (solo) sents.push(["solo", "assessment.solo_tag", {}], ["solo", "raw", { text: solo }]);
  if (verdict === "bad") {
    for (const [k, p] of steps(x, pid, verdict, m)) sents.push(["step", k, p]);
    if (pid === "retake_together" && it.lead_round) {
      const b = retakeBudget(x, budget[String(it.lead_round[1])], it.lead_round[1]);
      if (b) sents.push(["budget", `${P}.budget`, b]);
    }
  } else {
    sents.push(["keep", `${P}.keep1`, {}]);
    const nxt = it.next;
    if (nxt && nxt in itemsByPid) {
      const ni = itemsByPid[nxt];
      sents.push(["keep", "assessment.next", {
        short: shortOf(req, nxt), of: ni.of, n: ni.n, section: x.t(`assessment.section.${SECTION_OF[ni.place]}`),
      }]);
    }
  }
  let part = partSentences(pid, verdict, m, req, it, it.cited_rounds);
  if (part) {
    sents.push(["part_head", "assessment.part_head", { focus: x.tok(m.focus.player) }]);
    if (part.length > 1 && !fits(lang, names, "part", part)) part = part.slice(0, 1);
    for (const [k, p] of part) sents.push(["part", k, p]);
  }
  const limKey = `${P}.limit`;
  if (pid === "entry_trade_spacing") {
    let done = false;
    for (const [, r] of it.cited_rounds) {
      const d = roundDto(m, r);
      const k = d.kills.find((k: Any) => k.victim.startsWith("us:") && k.mate_m != null && k.mate_m <= 3);
      if (k) {
        sents.push(["limit", `${P}.limit_example`, { r, who: x.tok(k.victim), mate_m: k.mate_m }]);
        done = true;
        break;
      }
    }
    if (!done) sents.push(["limit", limKey, {}]);
  } else if (pid === "entry_not_dry" && verdict === "good")
    sents.push(["limit", limKey, { self_only: aggOf(req, pid).counts.self_only ?? 0 }]);
  else sents.push(["limit", limKey, {}]);
  return sents;
}

/** Name consistency (TA-4 revision 1 item 5): list rows, the trend line and "next" name a principle by its card
 *  title in the teamwork copy, not by the catalog short name. */
function retitle(sents: Sentence[], lang: Lang, cat: Any[]): Sentence[] {
  const byShort = Object.fromEntries(cat.map((p) => [p.short, p.id]));
  for (const s of sents) {
    if (s.length !== 3 || typeof s[1] !== "string" || !s[2] || typeof s[2] !== "object" || !("short" in s[2])) continue;
    const [, key, params] = s;
    const parts = key.split(".");
    if (key.startsWith("assessment.p.") && (parts[parts.length - 1] === "list" || parts[parts.length - 1] === "trend"))
      params.short = render(lang, `assessment.p.${parts[2]}.${parts[3]}.title`, {});
    else if (key === "assessment.next") params.short = render(lang, `assessment.p.${byShort[params.short as string]}.bad.title`, {});
  }
  return sents;
}

/** The name of a principle in a grey line: its card title ("要改的" one, which every principle has). */
export function cardTitle(lang: Lang, pid: string) {
  return render(lang, `assessment.p.${pid}.bad.title`, {});
}

/** The "样本太少" / "不适用" lines (TA-4 phase 2 fix 4): principles named by their card titles. */
function greyLines(section: Section, res: Record<Lang, Any>) {
  for (const kind of ["thin", "na"] as const) {
    if (!res["zh-CN"][kind].length) continue;
    const lines = {} as Record<Lang, Sentence[]>;
    for (const lang of LANGS) {
      const list = new X(lang, "Blue").lst(res[lang][kind].map((p: string) => cardTitle(lang, p)), "assessment", false);
      lines[lang] = [["line", `assessment.${kind}_line`, { list }]];
    }
    section.lines[kind] = lines;
  }
}

function namesOf(req: Any, team: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of req.matches[0].players) {
    const side = p.player.slice(0, p.player.indexOf(":"));
    const agent = p.player.slice(p.player.indexOf(":") + 1);
    out[`${side === "us" ? team : otherTeam(team)} ${agent}`] = p.name;
  }
  return out;
}

/** The link fields of a cited round plus the replay time the card buttons seek to (the reference's `link_of`).
 *  Exported for the AI report's "回合复盘里看" (TA-6 ruling 1: the same anchor as a local card). */
export function linkOf(rows: ReplayRow[] | undefined, m: string, team: Team, pid: string, r: number): LinkFields {
  const row = (rows ?? []).find((x) => x.r === r);
  const out: LinkFields = { m, team, r, p: pid, row: "missing" };
  if (!row) return out;
  out.row = row.state;
  const view = row.views.find((v) => v.p === pid);
  if (!view) {
    out.view = false;
    return out;
  }
  out.view = view.st;
  const anchor = view.anchor;
  const moment = anchor ? row.moments.find((x) => x.id === anchor) : null;
  if (moment) {
    out.a = anchor!;
    out.t = moment.t;
    const kind = SUB_KIND[pid];
    const sub = (moment.c ?? []).find((c: Any) => kind && c[0] === kind && c[1] !== anchor);
    if (sub) {
      out.sub = sub[1];
      out.t = sub[2];
    }
  }
  return out;
}

const itemMeta = (it: Any) => ({
  principle: it.principle, verdict: it.verdict, place: it.place, tier: it.tier ?? null, n: it.n, of: it.of,
});

/** One team's section of a single-match report. */
export function singleSection(view: Perspective, id: string, data: MatchData): Section {
  const team = view.team!;
  if (view.status !== "ok") return { status: view.status, match: id, team, names: { "zh-CN": {}, en: {} }, items: [], lines: {} };
  const reqs = view.req!;
  const ress = view.res!;
  const names = Object.fromEntries(LANGS.map((l) => [l, namesOf(reqs[l], team)])) as Record<Lang, Record<string, string>>;
  const res0 = ress["zh-CN"];
  const byPid = Object.fromEntries(
    res0.items.filter((it: Any) => it.verdict === "bad" && it.place).map((it: Any) => [it.principle, it]),
  );
  const section: Section = { match: id, team, status: "ok", names, items: [], lines: {} };
  const budget = data.budget[team] ?? {};
  for (const it of res0.items) {
    if (!it.place) continue;
    const entry: Any = itemMeta(it);
    entry.lead = it.lead_round ? it.lead_round[1] : null;
    entry.cited = it.cited_rounds.map((c: Any) => c[1]).filter((r: Any) => r != null);
    const drafts = {} as Record<Lang, Draft>;
    const line = {} as Record<Lang, Sentence[]>;
    for (const lang of LANGS) {
      const x = new X(lang, team);
      const itL = ress[lang].items.find((i: Any) => i.principle === it.principle);
      const card = itL.place === "trend" ? { ...itL, place: "card" } : itL;
      drafts[lang] = buildCard(x, reqs[lang], ress[lang], card, names[lang], byPid, budget);
      retitle(drafts[lang] as Sentence[], lang, reqs[lang].catalog);
      if (["list", "list_hidden", "trend"].includes(itL.place))
        line[lang] = retitle(buildCard(x, reqs[lang], ress[lang], itL, names[lang], byPid, budget, false) as Sentence[], lang, reqs[lang].catalog);
    }
    entry.card = resolveRounds(drafts, names);
    if (Object.keys(line).length) entry.line = line;
    if (it.verdict === "bad" && entry.lead != null)
      entry.links = Object.fromEntries(entry.cited.map((r: number) => [String(r), linkOf(data.rows[team], id, team, it.principle, r)]));
    section.items.push(entry);
  }
  greyLines(section, ress);
  return section;
}

function mergedLine(lang: Lang, req: Any, it: Any): Sentence[] {
  const pid = it.principle;
  const P = `assessment.p.${pid}.${it.verdict}`;
  const short = shortOf(req, pid);
  const x = new X(lang, "Blue");
  if (it.place === "trend") return [["line1", `${P}.trend`, { short, n: it.n, of: it.of }]];
  const lp = pid === "comp_has_controller" ? { short, n: it.n, k: it.k ?? 1 } : { short, n: it.n, of: it.of };
  return [["list_row", `${P}.list`, lp], ...labelSents(x, it)];
}

/** build_card for the pooled scope (the reference's `merged_card`). */
function mergedCard(
  lang: Lang,
  req: Any,
  res: Any,
  it: Any,
  aliasOf: Record<string, [string, Team]>,
  names: Record<string, string>,
  itemsByPid: Record<string, Any>,
): Draft {
  const pid = it.principle;
  const verdict = it.verdict;
  const P = `assessment.p.${pid}.${verdict}`;
  const first = Object.keys(aliasOf)[0];
  const x = new X(lang, aliasOf[first][1]);
  const sents: Draft = [["title", `${P}.title`, {}], ...labelSents(x, it)];
  if (pid === "comp_has_controller") sents.push(["line1", `${P}.what1_pooled`, { n: it.n, k: it.of }]);
  else for (const [k, p] of what1(pid, verdict, it, req, res, "all")) sents.push([k.endsWith("what1") ? "line1" : "line2", k, p]);
  if (it.expected != null) sents.push(["ref", "assessment.ref_grey", { expected: it.expected }]);
  const cited: [string, number][] = it.cited_rounds.filter((c: Any) => c[1] != null);
  const fixed = (sents as Sentence[])
    .filter(([slot]) => slot === "line1" || slot === "line2")
    .reduce((t, [, k, p]) => t + countUnits(swapTokens(render(lang, k, p), names), lang), 0);
  const variants = cited.map(([a, r]) => {
    const m = req.matches.find((mm: Any) => mm.match === a);
    return roundVariants(new X(lang, aliasOf[a][1]), pid, verdict, roundDto(m, r), r);
  });
  if (pid === "comp_has_controller")
    sents.push(["line2", "assessment.round.comp", { matches: new X(lang, "Blue").lst(it.cited_rounds.map((c: Any) => c[0]), "assessment", false) }]);
  sents.push(["__rounds__", { rounds: cited.map(([a, r]) => `${a}:${r}`), fixed, variants }]);
  const [why, solo] = whyParams(lang, pid, req.catalog);
  sents.push(["why", "assessment.why", why]);
  if (solo) sents.push(["solo", "assessment.solo_tag", {}], ["solo", "raw", { text: solo }]);
  if (verdict === "bad") {
    const union: Any = { players: [], rounds: req.matches[0].rounds, map: req.matches[0].map };
    const seen = new Set<string>();
    for (const mm of req.matches)
      for (const p of mm.players)
        if (p.player.startsWith("us:") && !seen.has(p.player)) {
          seen.add(p.player);
          union.players.push(p);
        }
    for (const [k, p] of steps(x, pid, verdict, union)) {
      if (pid === "def_setup_cover" && k.endsWith("step_each")) continue; // names one map; a merged report can span maps
      sents.push(["step", k, p]);
    }
  } else {
    sents.push(["keep", `${P}.keep1`, {}]);
    const nxt = it.next;
    if (nxt && nxt in itemsByPid) {
      const ni = itemsByPid[nxt];
      sents.push(["keep", "assessment.next", {
        short: shortOf(req, nxt), of: ni.of, n: ni.n, section: x.t(`assessment.section.${SECTION_OF[ni.place]}`),
      }]);
    }
  }
  if (pid === "entry_not_dry" && verdict === "good")
    sents.push(["limit", `${P}.limit`, { self_only: aggOf(req, pid, "all").counts.self_only ?? 0 }]);
  else sents.push(["limit", `${P}.limit`, {}]);
  return sents;
}

/** The merged report of 2-5 matches: the `all` scope, aliases M1… in the request's order (newest first). */
export function mergedSection(view: Perspective, matches: Record<string, MatchData>): Section {
  if (view.status !== "ok")
    return { status: view.status, merged: view.aliases ?? [], names: { "zh-CN": {}, en: {} }, items: [], lines: {} };
  const reqs = view.req!;
  const ress = view.res!;
  const aliasOf = Object.fromEntries(view.aliases!.map(([a, m, team]) => [a, [m, team]])) as Record<string, [string, Team]>;
  const names = { "zh-CN": {}, en: {} } as Record<Lang, Record<string, string>>;
  for (const lang of LANGS)
    for (const mm of reqs[lang].matches)
      for (const p of mm.players) {
        const agent = p.player.slice(p.player.indexOf(":") + 1);
        names[lang][`Red ${agent}`] = names[lang][`Blue ${agent}`] = p.name;
      }
  const res0 = ress["zh-CN"];
  const section: Section = { merged: view.aliases!, status: "ok", names, items: [], lines: {} };
  const byPid = Object.fromEntries(
    res0.items.filter((it: Any) => it.verdict === "bad" && it.place).map((it: Any) => [it.principle, it]),
  );
  for (const it of res0.items) {
    if (!it.place) continue;
    const pid = it.principle;
    const verdict = it.verdict;
    const entry: Any = itemMeta(it);
    entry.lead = it.lead_round ? [...it.lead_round] : null;
    entry.cited = it.cited_rounds.map((c: Any) => [...c]);
    entry.split = Object.keys(aliasOf).map((a) => {
      const sub = view.alias_res!["zh-CN"][a].items.find((i: Any) => i.principle === pid);
      const units = it[`${verdict}_units`].filter((u: Any) => u[0] === a);
      return [a, units.length, sub.of];
    });
    const drafts = {} as Record<Lang, Draft>;
    const line = {} as Record<Lang, Sentence[]>;
    for (const lang of LANGS) {
      const itL = ress[lang].items.find((i: Any) => i.principle === pid);
      drafts[lang] = mergedCard(lang, reqs[lang], ress[lang], itL.place === "trend" ? { ...itL, place: "card" } : itL,
        aliasOf, names[lang], byPid);
      retitle(drafts[lang] as Sentence[], lang, reqs[lang].catalog);
      if (["list", "list_hidden", "trend"].includes(itL.place))
        line[lang] = retitle(mergedLine(lang, reqs[lang], itL), lang, reqs[lang].catalog);
    }
    entry.card = resolveRounds(drafts, names);
    if (Object.keys(line).length) entry.line = line;
    if (verdict === "bad" && entry.lead != null) {
      entry.links = {};
      for (const [a, r] of entry.cited)
        if (r != null) {
          const [mid, team] = aliasOf[a];
          entry.links[`${a}:${r}`] = linkOf(matches[mid]?.rows[team], mid, team, pid, r);
        }
    }
    section.items.push(entry);
  }
  greyLines(section, ress);
  return section;
}

// ---- part B "我自己" (TA-4 revision 1; the reference's `me_parts`) -------------------------------------------------
// Only facts with a verified source (ROUND_REPLAY A.1 / C.0, TEAM_ASSESSMENT 2.1 table B): entries and support from the
// coach request round blocks of the player's team; deaths and 3 s trades from the DTO kills (K5); trading a teammate
// from the tactic kill events (ms) against `traded_3s`; key rounds from the team_round_replay moments (clutch K9,
// first_blood K1, end K11) and the last round of the match. Left out: positions, spacing, damage, comms.
type KillEvent = { t: number; killer: string; victim: string };

function msClock(row: ReplayRow, t: number) {
  const [buy, plant] = [row.clk[0]!, row.clk[1]];
  if (plant != null && t >= plant) return "+" + tenths(t - plant);
  return clock(t, buy);
}
// schematics.py `tenths` / `clock` (round timer from the buy phase's end).
export function tenths(ms: number) {
  const q = Math.floor((Math.abs(ms) + 50) / 100);
  return `${ms < 0 ? "-" : ""}${Math.floor(q / 10)}.${q % 10}`;
}
function clock(ms: number, buyEnd: number) {
  const left = Math.max(0, Math.ceil((100000 - (ms - buyEnd)) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/** Part B for all ten players of one match: {"Team Agent": facts}. `kills` are the tactic kill events (round from
 *  1, ms, killer and victim labels); `lastRound` the match's last round. */
export function meParts(
  views: Perspective[],
  data: MatchData,
  kills: Record<number, KillEvent[]>,
  lastRound: number,
): Record<string, MePart> {
  const out: Record<string, MePart> = {};
  for (const team of ["Red", "Blue"] as Team[]) {
    const view = views.find((v) => v.team === team);
    if (!view || view.status !== "ok") continue;
    const other = otherTeam(team);
    const mm = view.req!["zh-CN"].matches[0];
    const tok = (label: string) => `${label.startsWith("us:") ? team : other} ${label.slice(label.indexOf(":") + 1)}`;
    const focus = mm.focus ? mm.focus.player : null;
    const rowOf = new Map((data.rows[team] ?? []).map((row) => [row.r, row]));
    for (const pl of mm.players) {
      if (!pl.player.startsWith("us:")) continue;
      const me = tok(pl.player);
      const c: MePart["coord"] = { first: [], follow: [], support: [], exec_rounds: 0, deaths: 0, traded: [], untraded: [], trader: [] };
      const key: KeyRound[] = [];
      for (const r of mm.rounds) {
        const rn: number = r.r;
        const ex = r.exec;
        if (ex && ex.team === "us") {
          c.exec_rounds += 1;
          const who = (ex.entrants ?? []).map((e: Any) => tok(e.who));
          const entry = ex.entry;
          if (entry && tok(entry.who) === me) c.first.push(rn);
          else if (who.includes(me)) c.follow.push(rn);
          if (entry && tok(entry.who) !== me && (entry.support_by ?? []).map(tok).includes(me)) c.support.push(rn);
        }
        for (const k of r.kills)
          if (tok(k.victim) === me) {
            c.deaths += 1;
            (k.traded_3s ? c.traded : c.untraded).push(rn);
          }
        const ms = [...(kills[rn] ?? [])].sort((a, b) => a.t - b.t || cmp(a.killer, b.killer) || cmp(a.victim, b.victim));
        for (const { t: t0, killer, victim } of ms) {
          if (victim && victim.startsWith(team + " ") && victim !== me &&
            ms.some((e) => e.killer === me && e.victim === killer && t0 < e.t && e.t <= t0 + 3000)) {
            const dto = r.kills.filter((k: Any) => tok(k.victim) === victim && k.killer && tok(k.killer) === killer);
            if (dto.length && dto[0].traded_3s && !c.trader.includes(rn)) c.trader.push(rn);
          }
        }
        const row = rowOf.get(rn);
        if (!row) continue;
        const end = row.moments.find((x) => x.k === "end");
        const won = end ? end.f.won : r.won;
        for (const mo of row.moments) {
          if (mo.k === "clutch" && mo.f.ours && same(mo.a, [me]) && mo.f.n_opp >= 1)
            key.push({ kind: "clutch", r: rn, t: mo.t, clock: msClock(row, mo.t), n_opp: mo.f.n_opp, won, a: mo.id });
          if (mo.k === "first_blood" && mo.a && mo.a.includes(me)) {
            if (mo.a[0] === me)
              key.push({ kind: "first_kill", r: rn, t: mo.t, clock: msClock(row, mo.t), other: mo.a[1], won, a: mo.id });
            else {
              const dto = r.kills.find((k: Any) => tok(k.victim) === me);
              key.push({ kind: "first_death", r: rn, t: mo.t, clock: msClock(row, mo.t), other: mo.a[0],
                traded: !!(dto && dto.traded_3s), won, a: mo.id });
            }
          }
        }
        if (rn === lastRound) {
          const died = r.kills.find((k: Any) => tok(k.victim) === me);
          key.push({
            kind: "last", r: rn, t: end ? end.t : null, won,
            kills: r.kills.filter((k: Any) => k.killer && tok(k.killer) === me).length,
            died: died ? died.t : null, a: end ? end.id : null,
          });
        }
      }
      key.sort((a, b) => a.r - b.r || (a.t ?? 0) - (b.t ?? 0));
      out[me] = { team, focus: focus != null && tok(focus) === me, coord: c, key };
    }
  }
  return out;
}
const cmp = (a: string | null, b: string | null) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0);

/** The kill events of a match fixture's tactics table, by round from 1 (the reference reads the same rows). */
export function killEvents(tactics: Record<string, unknown>): Record<number, KillEvent[]> {
  const out: Record<number, KillEvent[]> = {};
  const cols = (tactics.event_columns ?? []) as string[];
  for (const e of (tactics.events ?? []) as unknown[][]) {
    const ev = Object.fromEntries(cols.map((c, i) => [c, e[i]])) as Any;
    if (ev.type === "kill") (out[ev.round + 1] ??= []).push({ t: ev.time_ms, killer: ev.player, victim: ev.ref });
  }
  return out;
}

/** Everything a single-match report shows: both teams' sections and part B of all ten players. */
export function buildMatch(answer: Answer, id: string, kills: Record<number, KillEvent[]>, lastRound: number) {
  const data = answer.matches[id];
  const sections = Object.fromEntries(answer.views.map((v) => [v.team!, singleSection(v, id, data)])) as Record<Team, Section>;
  return { sections, me: meParts(answer.views, data, kills, lastRound) };
}
