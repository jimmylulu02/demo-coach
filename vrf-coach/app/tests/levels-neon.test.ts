// TD-3 phase 3: the Neon copy review items the orchestrator's ruling adopted after checking them against the stored
// facts (docs/TACTICS_LEVELS.md, the 26 preview dumps). Each test fails on the phase 2 wording or code. Synthetic rows
// from the committed golden (56562afd, labels / cells / enums / counts / ms only), so they always run.
import { test } from "node:test";
import assert from "node:assert/strict";
import golden from "../../tests/golden/team_levels/56562afd.json";
import { coachView, LevelText, source, type Clk } from "../src/levels-text";
import { dotLegend, reasonOf } from "../src/levels-view";
import { Texts } from "../src/tactics";
import type { LevelAttackRow, LevelDefenseRow, LevelMatchRow } from "../src/types";

const MAP = (golden as any).map as string;
const rows = (golden as any).teams.Blue as any[];
const zh = new LevelText("zh-CN", MAP, "Blue");
const en = new LevelText("en", MAP, "Blue");
const attack = () => structuredClone(rows.slice(1).find((x: any) => x.side === "attack" && x.entry && x.timing.cls === "tight")) as LevelAttackRow;
const defense = () => structuredClone(rows.slice(1).find((x: any) => x.side === "defense" && x.anchor)) as LevelDefenseRow;
const clkOf = (row: LevelAttackRow): Clk => [row.timing.exec_t! - 30000, null, row.timing.exec_t! + 60000];
const pick = (lt: LevelText, level: "default" | "detailed", row: any, clk: Clk, key: string) =>
  lt.items(level, row, clk).find((i) => i.key === key)!.text;

test("B1 tight: several kinds are not put at the last support's time; no single 'a teammate'", () => {
  const a = attack();
  a.timing.support_kinds = ["smoke", "wall"];
  a.timing.support_by = ["Blue Omen", "Blue Neon"];
  a.timing.last_s = 1.9;
  const z = zh.simple(a, clkOf(a)).text;
  const e = en.simple(a, clkOf(a)).text;
  assert.doesNotMatch(z, /前 1\.9 秒队友交了/);
  assert.match(z, /第一个人进点前队友给这个点交了烟和墙，最后一个在进点前 1\.9 秒/);
  assert.doesNotMatch(e, /a teammate used/);
  assert.match(e, /the last 1\.9 s before/);
});

test("B2 formations: the longest streak names its own setup (run_label), not the most common one", () => {
  const m = structuredClone(rows[0]) as LevelMatchRow;
  m.formations = { n_def: 12, top: "1-0-3", top_n: 2, run: 3, run_label: "2-2-0" };
  const z = zh.patterns(m, "detailed").find((i) => i.key === "p.forms")!.text;
  const e = en.patterns(m, "detailed").find((i) => i.key === "p.forms")!.text;
  assert.match(z, /最常用 1-0-3（2 次）；连续最长的是 2-2-0，连着 3 次/);
  assert.match(e, /most common 15 s setup was 1-0-3 \(2 times\); the longest streak was 2-2-0, 3 in a row/);
  m.formations.run_label = null;
  assert.doesNotMatch(zh.patterns(m, "detailed").find((i) => i.key === "p.forms")!.text, /连续/);
});

test("B3 lurk died before the execute: no 'at the full entry' and 'before it' in one sentence", () => {
  const a = attack();
  a.lurk = [{ who: "Blue Omen", t: a.timing.exec_t! - 400, cell: "Mid/Top", died_pre_exec: true, kills: 0 }];
  const z = zh.items("detailed", a, clkOf(a)).find((i) => i.key.startsWith("lurk@"))!.text;
  const e = en.items("detailed", a, clkOf(a)).find((i) => i.key.startsWith("lurk@"))!.text;
  assert.doesNotMatch(z, /集体进点时/);
  assert.match(z, /在集体进点前倒下/);
  assert.doesNotMatch(e, /At the full entry/);
});

test("B4 decision: the last utility is the last one before the group execute", () => {
  const a = attack();
  assert.match(pick(zh, "detailed", a, clkOf(a), "decision"), /；在这之前我方最后一个技能在/);
  assert.match(pick(en, "detailed", a, clkOf(a), "decision"), /our last utility before it came at/);
  a.decision!.last_util_t = null;
  assert.match(pick(zh, "detailed", a, clkOf(a), "decision"), /在这之前没有我方技能（陷阱和同一刻交的不算）/);
});

test("B5 self_only: the entrant's own utility is not claimed as before the entry (window ends 1 s after)", () => {
  const a = attack();
  a.timing.cls = "self_only";
  a.timing.support_kinds = [];
  a.timing.support_by = [];
  a.timing.last_s = null;
  const z = zh.simple(a, clkOf(a)).text;
  assert.doesNotMatch(z, /进点前只有/);
  assert.match(z, /第一个人进点前 15 秒内没有队友给这个点交技能，只有第一个进点的.+自己在进点前后给这个点交了技能/);
  assert.match(en.simple(a, clkOf(a)).text, /no teammate utility on this site in the 15 s before the first player went in, only that player, .+, used utility on it around the entry/);
});

test("B6 no_entry / after_plant: no 'after the execute began', no 'every entry this round'", () => {
  const a = attack();
  a.entry = null;
  a.entry_none = "no_entry";
  assert.doesNotMatch(pick(zh, "default", a, clkOf(a), "entry"), /集体进点后/);
  assert.doesNotMatch(pick(en, "default", a, clkOf(a), "entry"), /after the full entry began/);
  a.entry_none = "after_plant";
  assert.equal(pick(zh, "default", a, clkOf(a), "entry"), "集体进点或测到的进点都在下包之后，不列进点顺序。");
  assert.doesNotMatch(pick(en, "default", a, clkOf(a), "entry"), /Every entry this round/);
});

test("B7–B9 and own finding: English counts of 1 read right (no '1 full entries', '1 were', '1 of us were', '1 things')", () => {
  const m = structuredClone(rows[0]) as LevelMatchRow;
  m.timing.exec = 1;
  m.timing.tight = 1;
  m.deep = { n: 1, traded: 1 };
  const lines = en.patterns(m, "detailed").map((i) => i.text).join(" | ");
  assert.doesNotMatch(lines, /\b1 full entries|\b1 were traded|\b1 times/);
  assert.match(lines, /Full entries: 1;/);
  assert.match(lines, /died on the attackers' side 1 time \(1 traded\)/);
  const d = defense();
  d.anchor!.n = 1;
  d.anchor!.anchors = d.anchor!.anchors.slice(0, 1);
  const anchor = pick(en, "detailed", d, [0, null, 200000], "anchor");
  assert.doesNotMatch(anchor, /\b1 of us were/);
  assert.match(anchor, /we had 1 on B:/);
  assert.equal(en.why(["pistol", "bad", "sim"], 1), "pistol round, 1 to fix and a simulation");
});

test("S3 no-execute reason: no 'no full entry (no full entry)'", () => {
  const tx = new Texts("zh-CN", MAP);
  assert.equal(reasonOf(tx, { side: "attack", exec_class: "none", no_exec_reason: "no_commit" }), null);
  assert.equal(reasonOf(tx, { side: "attack", exec_class: "none", no_exec_reason: null }), null);
  const a = attack();
  a.timing.cls = "none";
  a.timing.exec_t = null;
  assert.equal(zh.simple(a, [0, null, 1], reasonOf(tx, { side: "attack", exec_class: "none" })).text, "没有集体进点。");
});

test("S4 / S14 / S11: coverage 'none' names the four kinds; no 'other teammate' when none was on site; our plant says 我方", () => {
  const a = attack();
  a.coverage = { site: "B", cells: ["B/Back", "B/Site"], smoke: ["B/Site"], other: [], none: ["B/Back"] };
  assert.match(pick(zh, "default", a, clkOf(a), "cover"), /附近没有我方的烟、闪、火或控制/);
  assert.doesNotMatch(pick(en, "default", a, clkOf(a), "cover"), /none of these/);
  const d = defense();
  d.anchor = { site: "B", n: 0, anchors: [], mate: null };
  assert.doesNotMatch(pick(zh, "detailed", d, [0, null, 200000], "anchor"), /其他队友/);
  assert.doesNotMatch(pick(en, "detailed", d, [0, null, 200000], "anchor"), /other teammate/);
  const t = a.timeline[0].t;
  a.timeline = [{ k: "plant", t, site: "B", ours: true, seek: true } as any];
  assert.equal(zh.timeline(a, [t - 1000, null, t + 60000])[0].text, "我方下包（B）");
});

test("M3 coach note: attack advice never on a defense round's first kill", () => {
  const d = defense();
  d.first = { cell: "B/Back", killer: "Blue Omen", victim: "Red Jett", mate_m: 5, ours_died: false, t: d.timeline[0].t, traded: false };
  const v = coachView(zh, d, [0, null, 200000]);
  assert.ok(v.some((x) => x.item.key === "first"));
  assert.ok(!v.some((x) => x.note?.concept === "M3"), "M3 shown on a defense round");
  const a = attack();
  a.first = { ...d.first, killer: "Blue Neon", t: a.timing.exec_t! - 5000 };
  assert.ok(coachView(zh, a, clkOf(a)).some((x) => x.note?.concept === "M3"));
});

test("coach notes: descriptive outlets are Chinese in the zh file (S24, S25)", () => {
  assert.equal(source("zh-CN", "S24")!.outlet, "官方解说");
  assert.equal(source("zh-CN", "S25")!.outlet, "官方解说");
  assert.equal(source("en", "S24")!.outlet, "Official caster");
});

test("S2 one side: the dot legend and the one-side line are two parts, not run together", () => {
  assert.equal(dotLegend("en", "attack"), "Dot = rounds with more narration · Every dotted round in this match is an attack round.");
  assert.equal(dotLegend("zh-CN", "defense"), "小点 = 讲解较多的回合 · 这场标小点的都是防守回合。");
  assert.equal(dotLegend("en", null), "Dot = rounds with more narration");
});
