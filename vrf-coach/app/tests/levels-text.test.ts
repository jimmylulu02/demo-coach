// TD-3 phase 1: the tactical detail level text builders (src/levels-text.ts) and the page states (src/levels-data.ts)
// on TD-2's real facts. The 26 preview dumps (`~/.vrf-coach/qa/TD-2/dump`, labels / cells / enums / counts / ms
// only) and the round replay dumps that give each round its clock (`qa/TA-4b/dump`) live outside the repository;
// without them the dump cases are skipped (the synthetic cases always run). Level invariance (Sol TD-1 suggestion 3):
// I1 Simple ⊆ Standard ⊆ Detailed with identical text, I3 stack only when present, I6 one clock, I7 TD-2's picks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import golden from "../../tests/golden/team_levels/56562afd.json";
import picksJson from "../../tests/golden/team_levels/picks.json";
import { validateLevels } from "../src/levels-validate";
import { coachView, LEVELS, LevelText, levelOf, sharedAgents, type Clk, type Item, type Level } from "../src/levels-text";
import { teamLevels, type LevelsOk } from "../src/levels-data";
import type { LevelAttackRow, LevelDefenseRow, LevelRow, TacticsLevels } from "../src/types";
import type { TeamResponse } from "../src/round-review";

const HOME = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const LEVELS_DIR = path.join(HOME, "qa/TD-2/dump");
const REPLAY_DIR = path.join(HOME, "qa/TA-4b/dump");
const mids = existsSync(LEVELS_DIR) ? readdirSync(LEVELS_DIR).filter((d) => /^[0-9a-f]{8}$/.test(d)).sort() : [];
const haveDumps = mids.length === 13 && mids.every((m) => existsSync(path.join(REPLAY_DIR, m, "Blue.json")));
const skip = !haveDumps && `no level / replay dumps in ${HOME}/qa`;
const LANGS = ["zh-CN", "en"] as const;

type Loaded = { mid: string; team: "Red" | "Blue"; levels: TacticsLevels & { read: "ok" }; ok: LevelsOk; lt: Record<string, LevelText> };
function load(): Loaded[] {
  const out: Loaded[] = [];
  for (const mid of mids) {
    const raw = { Red: "", Blue: "" } as Record<string, string>;
    for (const team of ["Red", "Blue"]) raw[team] = readFileSync(path.join(LEVELS_DIR, mid, `${team}.levels.json`), "utf8");
    // the match's labels: every "<Team> <Agent>" string of both teams' facts
    const labels = new Set<string>();
    for (const s of Object.values(raw)) for (const x of s.matchAll(/"((?:Red|Blue) [^"]+)"/g)) labels.add(x[1]);
    const shared = sharedAgents(labels);
    for (const team of ["Red", "Blue"] as const) {
      const levels = validateLevels(JSON.parse(raw[team]), { labels }) as Loaded["levels"];
      const replay = JSON.parse(readFileSync(path.join(REPLAY_DIR, mid, `${team}.json`), "utf8")) as TeamResponse;
      const ok = teamLevels(levels, replay);
      assert.equal(ok.state, "ok", `${mid} ${team}`);
      const lt = Object.fromEntries(LANGS.map((l) => [l, new LevelText(l, levels.map, team, shared)]));
      out.push({ mid, team, levels, ok: ok as LevelsOk, lt });
    }
  }
  return out;
}
const all = haveDumps ? load() : [];
const find = (mid: string, team: string) => all.find((x) => x.mid === mid && x.team === team)!;
const roundOf = (mid: string, team: string, r: number) => {
  const x = find(mid, team);
  const got = x.ok.rows.get(r)!;
  return { ...got, lt: x.lt, x };
};

/** The keys a level must show for one row, derived from the stored facts on their own (I1's reverse check). */
function expectedKeys(level: Level, row: LevelRow): string[] {
  const out = [row.side === "attack" ? "timing" : "def"];
  if (level === "simple") return out;
  if (row.side === "attack") {
    const a = row as LevelAttackRow;
    if (a.entry_none === "no_entry" || a.entry_none === "after_plant" || a.entry?.order.length) out.push("entry");
    if (a.entry?.order.length) {
      if (a.entry.pre_in) out.push("pre_in");
      if (a.entry.second_s !== null) out.push("second");
      if (a.entry.mate_m !== null) out.push("mate");
      if (a.entry.died_s !== null) out.push("trade");
    }
    if (a.coverage) out.push("cover");
  } else {
    const d = row as LevelDefenseRow;
    for (const x of d.deep ?? []) out.push(`deep@${x.t}`);
    for (const x of d.stack.hits) out.push(`stack@${x.t}`);
    if (d.empty15.length) out.push("empty");
  }
  if (level === "default") return out;
  if (row.side === "attack") {
    const a = row as LevelAttackRow;
    if (a.spread30) out.push("spread30");
    if (a.decision) out.push("decision");
    if (a.util_order?.items.length) out.push("order");
    if (a.entry?.order.length) out.push("via");
  }
  if (row.first) out.push("first");
  if (row.side === "attack") {
    const a = row as LevelAttackRow;
    for (const x of a.lurk) if (x.cell) out.push(`lurk@${x.who}`);
    if (a.man_up) out.push("man_up");
    if (a.post_plant) out.push("post");
  } else {
    const d = row as LevelDefenseRow;
    if (d.anchor) out.push("anchor");
    if (d.retake) out.push("retake");
  }
  if (row.ult.n) out.push("ult");
  if (row.buy.ours && row.buy.theirs) out.push("buy");
  return out;
}
const BAD_TEXT = /\{\{|\}\}|undefined|null|NaN|\[object|还剩/;

test("levelOf: absent or unknown = Standard", () => {
  assert.equal(levelOf(undefined), "default");
  assert.equal(levelOf("loud"), "default");
  for (const l of LEVELS) assert.equal(levelOf(l), l);
});

test("I1: Simple ⊆ Standard ⊆ Detailed with identical text, and no stored fact dropped (26 dumps, zh and en)", { skip }, () => {
  let rounds = 0,
    items = 0;
  for (const x of all)
    for (const [r, { row, clk }] of x.ok.rows) {
      rounds++;
      for (const lang of LANGS) {
        const lt = x.lt[lang];
        const at = Object.fromEntries(LEVELS.map((l) => [l, lt.items(l, row, clk)])) as Record<Level, Item[]>;
        for (const l of LEVELS) {
          const keys = at[l].map((i) => i.key);
          assert.equal(new Set(keys).size, keys.length, `${x.mid} ${x.team} R${r} ${l}: duplicate keys ${keys}`);
          assert.deepEqual([...keys].sort(), expectedKeys(l, row).sort(), `${x.mid} ${x.team} R${r} ${l} ${lang}`);
          for (const i of at[l]) assert.doesNotMatch(i.text, BAD_TEXT, `${x.mid} ${x.team} R${r} ${i.key}: ${i.text}`);
        }
        for (const [lo, hi] of [
          ["simple", "default"],
          ["default", "detailed"],
        ] as const) {
          const higher = new Map(at[hi].map((i) => [i.key, i.text]));
          for (const i of at[lo]) assert.equal(higher.get(i.key), i.text, `${x.mid} ${x.team} R${r} ${i.key} ${lo}→${hi}`);
        }
        items += at.detailed.length;
        // the coach view is the Detailed set, each concept's note once
        const view = coachView(lt, row, clk);
        assert.deepEqual(view.map((v) => v.item.key), at.detailed.map((i) => i.key));
        const noted = view.filter((v) => v.note).map((v) => v.item.concept);
        assert.equal(new Set(noted).size, noted.length);
      }
      // the time point list: every stored row once, buy-phase rows first
      const tl = x.lt["zh-CN"].timeline(row, clk);
      assert.equal(tl.length, row.timeline.length);
      const firstRound = tl.findIndex((t) => t.phase !== "buy");
      assert.ok(firstRound === -1 || tl.slice(firstRound).every((t) => t.phase !== "buy"));
      for (const t of tl) {
        assert.doesNotMatch(t.text, BAD_TEXT);
        if (t.phase === "buy") assert.equal(t.clock, "");
        if (t.seek) assert.equal(t.phase, "round");
      }
    }
  assert.equal(rounds, 502, "team-rounds with a stored row and a clock");
  assert.ok(items > 5000, `${items} items`);
});

test("I1: the match pattern lines are cumulative", { skip }, () => {
  for (const x of all)
    for (const lang of LANGS) {
      const m = x.ok.match!;
      const p = Object.fromEntries(LEVELS.map((l) => [l, x.lt[lang].patterns(m, l)])) as Record<Level, Item[]>;
      assert.deepEqual(p.simple.map((i) => i.key), ["p.timing"]);
      for (const [lo, hi] of [
        ["simple", "default"],
        ["default", "detailed"],
      ] as const) {
        const higher = new Map(p[hi].map((i) => [i.key, i.text]));
        for (const i of p[lo]) assert.equal(higher.get(i.key), i.text);
      }
      assert.ok(p.detailed.some((i) => i.key === "p.clutch"));
      assert.equal(p.detailed.some((i) => i.key === "p.forms"), m.formations.top !== null);
    }
});

test("I3: no stack line on the 13 matches; a synthetic hit shows at Standard and Detailed only", { skip }, () => {
  for (const x of all) {
    assert.equal(x.ok.match!.stack_rounds, 0);
    for (const l of LEVELS) assert.ok(!x.lt["zh-CN"].patterns(x.ok.match!, l).some((i) => i.key === "p.stack"));
    for (const { row, clk } of x.ok.rows.values())
      for (const l of LEVELS) assert.ok(!x.lt.en.items(l, row, clk).some((i) => i.key.startsWith("stack")));
  }
});

test("I3: the synthetic stack payload passes validateLevels and shows both lines (golden 56562afd)", () => {
  const rows = (golden as any).teams.Blue as any[];
  const payload = structuredClone({
    version: 1,
    read: "ok",
    team: "Blue",
    map: (golden as any).map,
    match: rows[0],
    rounds: rows.slice(1),
    invalid: [],
    picks: (picksJson as any)["56562afd"].Blue,
  }) as any;
  const def = payload.rounds.find((r: any) => r.side === "defense" && r.stack.evaluable);
  const labels = [...new Set(JSON.stringify(def).match(/Blue [A-Za-z/]+/g))];
  const cell = def.timeline.find((t: any) => t.cell)?.cell ?? null;
  def.stack.hits = [{ t: def.timeline[0].t, a: labels[0], b: labels[1], cell }];
  payload.match.stack_rounds = 1;
  const v = validateLevels(payload) as any;
  const lt = new LevelText("zh-CN", v.map, "Blue");
  const row = v.rounds.find((r: any) => r.r === def.r);
  const clk: Clk = [def.timeline[0].t - 20000, null, def.timeline[0].t + 60000];
  const has = (l: Level) => lt.items(l, row, clk).filter((i) => i.key.startsWith("stack"));
  assert.equal(has("simple").length, 0);
  assert.equal(has("default").length, 1);
  assert.equal(has("detailed")[0].text, has("default")[0].text);
  assert.match(has("default")[0].text, /一颗闪可能同时打到两个人/);
  assert.match(has("default")[0].text, /^1:20 起/);
  assert.ok(!lt.patterns(v.match, "simple").some((i) => i.key === "p.stack"));
  for (const l of ["default", "detailed"] as const) assert.match(lt.patterns(v.match, l).find((i) => i.key === "p.stack")!.text, /1 个回合/);
});

test("I6: one clock — 03a473ff Red R8 reads 1:40 in every builder", { skip }, () => {
  const { row, clk, lt } = roundOf("03a473ff", "Red", 8);
  const a = row as LevelAttackRow;
  const exec = a.timing.exec_t!;
  for (const lang of LANGS) {
    const l = lt[lang];
    assert.equal(l.clock(clk, exec), "1:40");
    assert.match(l.simple(row, clk).text, /^1:40 /);
    const items = l.items("detailed", row, clk);
    assert.match(items.find((i) => i.key === "decision")!.text, /1:40/);
    assert.match(items.find((i) => i.key === "order")!.text, /1:40/);
    for (const t of l.timeline(row, clk)) if (t.t === exec) assert.equal(t.clock, "1:40");
  }
  // after the plant the clock is "+N.N" worded as the narration words it
  const pr = all.flatMap((x) => [...x.ok.rows.values()]).find(({ clk }) => clk[1] !== null)!;
  assert.equal(new LevelText("zh-CN", "Bonsai", "Red").clock(pr.clk, pr.clk[1]! + 12345), "+12.3 秒");
  assert.equal(new LevelText("en", "Bonsai", "Red").clock(pr.clk, pr.clk[1]! + 12345), "+12.3 s");
});

test("I7: the picks are TD-2's (162, both pistols, Sol's three)", { skip }, () => {
  let n = 0;
  for (const x of all) {
    const want = (picksJson as any)[x.mid][x.team].rounds.map((p: any) => [p.r, p.why]);
    assert.deepEqual([...x.ok.picks!.entries()], want, `${x.mid} ${x.team}`);
    n += x.ok.picks!.size;
    assert.equal([...x.ok.picks!.values()].filter((w) => w.includes("pistol")).length, 2, `${x.mid} ${x.team} pistols`);
    assert.ok(x.ok.picks!.has(1), `${x.mid} ${x.team} R1`);
  }
  assert.equal(n, 162);
  const bb = find("bb7cd1af", "Blue").ok.picks!;
  assert.ok(bb.has(1) && bb.has(13) && !bb.has(25) && !bb.has(27));
});

test("read states: what each response becomes for a page", () => {
  const rows = (golden as any).teams.Blue as any[];
  const ok = {
    version: 1,
    read: "ok",
    team: "Blue",
    map: (golden as any).map,
    match: rows[0],
    rounds: rows.slice(1),
    invalid: [],
    picks: { cap: 8, one_side: false, rounds: [{ r: 1, why: ["pistol"] }] },
  } as any;
  const replay = (over: Partial<TeamResponse> = {}) =>
    ({ v: 3, read: "ok", team: "Blue", rounds: rows.slice(1).map((r: any) => ({ r: r.r, clk: [1000, null, 90000], bad: ["a", "b"] })), ...over }) as any;
  const st = (l: any, r: any) => teamLevels(l, r).state;
  assert.equal(st(ok, replay()), "ok");
  assert.equal(st({ version: 1, read: "missing", team: "Blue", reason: "no_rows" }, replay()), "reimport");
  assert.equal(st({ version: 1, read: "old_version", team: "Blue" }, replay()), "reimport");
  assert.equal(st({ version: 1, read: "unsupported_map", team: "Blue" }, replay()), "unsupported");
  assert.equal(st(Error("error.internal"), replay()), "error");
  assert.equal(st(ok, Error("ipc")), "error");
  assert.equal(st(ok, replay({ read: "unsupported_map" })), "unsupported");
  assert.equal(st(ok, replay({ read: "missing" })), "reimport");
  assert.equal(st(ok, replay({ v: 1 })), "reimport");
  // a round listed in `invalid` or without a clock shows today's content; r = 0 drops the pattern lines
  const bad = structuredClone(ok);
  bad.invalid = [{ r: 0 }, { r: 3 }];
  const rp = replay();
  rp.rounds[4].clk = undefined;
  const got = teamLevels(bad, rp) as LevelsOk;
  assert.equal(got.match, null);
  assert.ok(!got.rows.has(3) && !got.rows.has(5) && got.rows.has(2));
  assert.equal(got.bad.get(2), 2);
  // picks null: no dots
  const np = structuredClone(ok);
  np.picks = null;
  assert.equal((teamLevels(np, replay()) as LevelsOk).picks, null);
  const one = structuredClone(ok);
  one.picks.one_side = true;
  assert.equal((teamLevels(one, replay()) as LevelsOk).oneSide, true);
});

test("same agent on both teams: 我方 / 对方 in every sentence (03a473ff Blue R13, Sage and Clove)", { skip }, () => {
  const { row, clk, lt } = roundOf("03a473ff", "Blue", 13);
  const zh = lt["zh-CN"];
  const entry = zh.items("default", row, clk).find((i) => i.key === "entry")!.text;
  assert.match(entry, /我方暮蝶 → 我方贤者/);
  const tl = zh.timeline(row, clk);
  assert.ok(tl.some((t) => t.who === "对方贤者" && t.ours === false));
  assert.ok(tl.some((t) => /被我方暮蝶击杀/.test(t.text)));
  const en = lt.en.items("detailed", row, clk).find((i) => i.key === "first")!.text;
  assert.match(en, /our Clove killed their Sage/);
  // an agent on one team only keeps its plain name
  assert.ok(!/我方幻棱|对方幻棱/.test(entry));
});

test("W1–W9: TD-2's counter-examples read right", { skip }, () => {
  const zh = (mid: string, team: string, r: number, level: Level = "detailed") => {
    const { row, clk, lt } = roundOf(mid, team, r);
    return Object.fromEntries(lt["zh-CN"].items(level, row, clk).map((i) => [i.key, i.text]));
  };
  // W1: smoke before only → no "after"
  const r2 = zh("03a473ff", "Red", 2);
  assert.doesNotMatch(r2.timing, /之后才起效/);
  // W2: after the plant → no entry order
  assert.match(zh("1c6279a5", "Red", 3).entry, /都在下包之后/);
  // W3: recon only → none of the four kinds
  assert.match(zh("1a35fead", "Blue", 14).cover, /都没有我方的烟、闪、火或控制/);
  // W4: one way in from the defender spawn
  assert.match(zh("1c6279a5", "Blue", 3).retake, /从守方侧.*附近进来；共 1 个入口/);
  // W5: three alive after the plant (Clove's self-revive)
  assert.match(zh("03a473ff", "Blue", 20).post, /3 人活着/);
  // W6: Brimstone's position not measured, never "left"
  const w6 = zh("f951cd7b", "Blue", 11).anchor;
  assert.match(w6, /位置测不到/);
  assert.match(w6, /守了 5\.0 秒/);
  // W8: the group execute and the first entrant are both named
  const order = zh("03a473ff", "Blue", 13).order;
  assert.match(order, /集体进点/);
  assert.match(order, /第一个人进点/);
  // W7: no "seconds left" anywhere (BAD_TEXT in I1 checks every item)
  // P5-2 (TD-3 Sol suggestion): a lone entrant's way in and "none alive after the plant" are said, not skipped
  assert.match(zh("1c6279a5", "Red", 9).via, /共 1 个入口/);
  assert.match(zh("03a473ff", "Blue", 21).post, /没有人活着/);
});

test("W1, W2, W5: synthetic wordings (smoke before and after, pre-in, alive ≠ measured)", () => {
  const rows = (golden as any).teams.Blue as any[];
  const atk = structuredClone(rows.slice(1).find((x: any) => x.side === "attack" && x.entry && x.timing.cls === "tight")) as LevelAttackRow;
  const clk: Clk = [atk.timing.exec_t! - 30000, null, atk.timing.exec_t! + 60000];
  const lt = new LevelText("zh-CN", (golden as any).map, "Blue");
  const en = new LevelText("en", (golden as any).map, "Blue");
  atk.timing.smoke_before = true;
  atk.timing.smoke_after = true;
  assert.match(lt.simple(atk, clk).text, /有烟在第一个人进点前起效，也有烟在之后才起效。$/);
  assert.match(en.simple(atk, clk).text, /Smoke was up before the first player went in, and more came up after\.$/);
  atk.timing.smoke_before = false;
  assert.match(lt.simple(atk, clk).text, /烟在第一个人进点之后才起效。$/);
  atk.entry!.pre_in = 2;
  assert.match(lt.items("default", atk, clk).find((i) => i.key === "pre_in")!.text, /另有 2 人在集体进点前已经在点里，不算进点/);
  atk.post_plant = { site: "A", alive: 3, measured: 2, near: 1, spread_m: 7.5 };
  assert.match(lt.items("detailed", atk, clk).find((i) => i.key === "post")!.text, /3 人活着，2 人测得到位置/);
  assert.match(en.items("detailed", atk, clk).find((i) => i.key === "post")!.text, /3 alive, 2 with a measured position/);
  // P5-2 (TD-3 Sol suggestion): 0 alive 10 s after the plant is a line (no spacing note), not a silent skip
  atk.post_plant = { site: "A", alive: 0, measured: 0, near: 0, spread_m: 0 };
  const none = lt.items("detailed", atk, clk).find((i) => i.key === "post")!;
  assert.equal(none.text, "下包后 10 秒：我方已经没有人活着。");
  assert.equal(none.concept, null);
  assert.equal(en.items("detailed", atk, clk).find((i) => i.key === "post")!.text, "10 s after the plant: none of us alive.");
  // P5-2: a lone entrant gets the way-in line too
  const one = structuredClone(atk);
  one.entry!.order = [{ ...atk.entry!.order[0], via: atk.entry!.order[0].via ?? "B/Main" }];
  one.entry!.ways = 1;
  assert.match(lt.items("detailed", one, clk).find((i) => i.key === "via")!.text, /^进点时：.+附近进来；共 1 个入口。$/);
  assert.match(en.items("detailed", one, clk).find((i) => i.key === "via")!.text, /^Going in: .+; ways in: 1\.$/);
  // the clause helper in both languages
  assert.equal(lt.clauses("头：", ["甲", "乙"]), "头：甲；乙。");
  assert.equal(en.clauses("Head: ", ["a", "b"]), "Head: a; b.");
});

test("time points: buy phase (03a473ff Blue R1) and after the round (03a473ff Blue R8) are not seekable", { skip }, () => {
  const b = roundOf("03a473ff", "Blue", 1);
  const tb = b.lt["zh-CN"].timeline(b.row, b.clk);
  const buy = tb.filter((t) => t.phase === "buy");
  assert.ok(buy.length > 0);
  for (const t of buy) assert.ok(!t.seek && t.clock === "");
  const a = roundOf("03a473ff", "Blue", 8);
  const ta = a.lt["zh-CN"].timeline(a.row, a.clk);
  const after = ta.filter((t) => t.phase === "after");
  assert.ok(after.length > 0);
  for (const t of after) assert.ok(!t.seek && t.clock !== "");
  // every seekable row lies in [buy_end, end + 1.5 s]
  for (const x of all)
    for (const { row, clk } of x.ok.rows.values())
      for (const t of x.lt.en.timeline(row, clk)) if (t.seek) assert.ok(t.t >= clk[0] && t.t <= clk[2] + 1500);
});
