// TA-6 phase 2: the AI report's "回合复盘里看" link builder (ruling 1: the anchor of the issue principle's view in that
// round, exactly as a TA-4 card's `linkOf`), the duplicate notice and the sidebar counts. The parity with the round
// review dumps skips without them (like round-review.test.ts): ~/.vrf-coach/qa/TA-4b/dump/<mid8>/<Team>.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
const { coachFixtures } = await import("../src/coach-fixtures");
const { duplicates, replayRows, reportCounts, reviewRoute, reviewTarget } = await import("../src/coach-link");
const { encodeLink, parseLink } = await import("../src/round-link");
import type { CoachIssue21, CoachResult, CoachResult21 } from "../src/types";

const DUMP = path.join(process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach"), "qa/TA-4b/dump");
const haveDump = existsSync(DUMP);
const CASES = Object.keys(coachFixtures).filter((id) => coachFixtures[id].contract === "2.1");
const resultOf = (id: string) => ({ ...coachFixtures[id], id }) as unknown as CoachResult21;
const all = () => true;

// The phase 1 table (~/.vrf-coach/qa/TA-6/proto/anchor-gaps.md, read off the dumps by hand at the prototype review):
// case, alias, round, principle -> the anchor and sub-anchor the link carries ("" = a text view, no `a`).
const ANCHORS: [string, string, number, string, string, string][] = [
  ["01-lotus-zh", "M1", 18, "entry_trade_spacing", "", ""],
  ["01-lotus-zh", "M1", 21, "exec_chain_tight", "entry:21", "exec:21"],
  ["01-lotus-zh", "M1", 27, "retake_together", "arrival:1", ""],
  ["02-single-en", "M1", 10, "econ_buy_together", "", ""],
  ["02-single-en", "M1", 14, "exec_chain_tight", "entry:14", "exec:14"],
  ["02-single-en", "M1", 5, "retake_together", "arrival:1", ""],
  ["03-nofocus-zh", "M1", 16, "exec_smoke_and_flash", "entry:16", ""],
  ["03-nofocus-zh", "M1", 14, "entry_trade_spacing", "kill:98", ""],
  ["04-afk-zh", "M1", 1, "entry_not_dry", "entry:1", ""],
  ["04-afk-zh", "M1", 4, "entry_trade_spacing", "", ""],
  ["04-afk-zh", "M1", 4, "econ_buy_together", "", ""],
  ["05-comp-en", "M1", 1, "entry_trade_spacing", "kill:1", ""],
  ["05-comp-en", "M1", 2, "exec_smoke_and_flash", "entry:2", ""],
  ["06-three-en", "M2", 10, "econ_buy_together", "", ""],
  ["06-three-en", "M1", 20, "postplant_keep_util", "", ""],
  ["06-three-en", "M2", 15, "entry_trade_spacing", "kill:106", ""],
  ["07-three-zh", "M2", 17, "exec_chain_tight", "entry:17", "exec:17"],
  ["07-three-zh", "M2", 14, "entry_trade_spacing", "kill:97", ""],
  ["07-three-zh", "M2", 10, "retake_together", "arrival:1", ""],
  ["08-five-zh", "M4", 4, "postplant_keep_util", "", ""],
  ["08-five-zh", "M4", 1, "entry_trade_spacing", "kill:2", ""],
  ["08-five-zh", "M2", 27, "retake_together", "arrival:1", ""],
  ["10-pooled-zh", "M2", 1, "entry_not_dry", "entry:1", ""],
  ["10-pooled-zh", "M1", 19, "postplant_keep_util", "", ""],
];

test("the 24 round-unit issue cards get a target; the match-unit issue and 2.0 reports get none", () => {
  const targets = CASES.flatMap((id) => {
    const result = resultOf(id);
    return result.report.issues.flatMap((issue) => {
      const target = reviewTarget(result, issue, all);
      if (issue.replay.round == null) assert.equal(target, null, `${id} ${issue.principle}`);
      return target ? [[id, issue.replay.match, target.r, target.p] as const] : [];
    });
  });
  assert.equal(targets.length, 24);
  assert.deepEqual(
    targets.map((t) => t.join(" ")).sort(),
    ANCHORS.map(([id, alias, r, p]) => [id, alias, r, p].join(" ")).sort(),
  );
  for (const id of ["legacy-01-lotus-zh", "legacy-06-three-en"]) {
    const legacy = { ...coachFixtures[id], id } as unknown as CoachResult;
    for (const issue of legacy.report.issues)
      assert.equal(reviewTarget(legacy, issue as unknown as CoachIssue21, all), null, id);
  }
});

test("an alias that does not resolve (not loaded, unknown alias or team) gives no button", () => {
  const result = resultOf("08-five-zh");
  const issue = result.report.issues.find((i) => i.replay.match === "M4")!;
  assert.ok(reviewTarget(result, issue, all));
  assert.equal(reviewTarget(result, issue, (id) => id !== "03a473ff"), null);
  assert.equal(reviewTarget({ ...result, aliases: { ...result.aliases, M4: undefined } } as never, issue, all), null);
  assert.equal(reviewTarget({ ...result, anchor_teams: {} } as never, issue, all), null);
});

test("a field encodeLink refuses gives no button, never a broken link", () => {
  const result = resultOf("02-single-en");
  const issue = result.report.issues[0];
  const bad = (change: Partial<CoachIssue21>, res: CoachResult21 = result) =>
    reviewTarget(res, { ...issue, ...change }, all);
  assert.ok(bad({}));
  assert.equal(bad({ principle: "not_a_principle" }), null);
  assert.equal(bad({ replay: { ...issue.replay, round: 0 } }), null);
  assert.equal(bad({ replay: { ...issue.replay, round: 999 } }), null);
  assert.equal(bad({}, { ...result, aliases: { M1: "bad/id?" } }), null);
  assert.equal(bad({}, { ...result, anchor_teams: { M1: "Green" } } as never), null);
});

test("a failed read or a text view opens the link without an anchor; a sub-anchor needs its anchor", () => {
  const target = reviewTarget(resultOf("02-single-en"), resultOf("02-single-en").report.issues[0], all)!;
  const plain = parseLink(reviewRoute(target, undefined));
  assert.equal(plain.a, undefined);
  assert.equal(plain.sub, undefined);
  assert.equal(plain.r, target.r);
  assert.equal(plain.p, target.p);
  // a row whose view of the principle has an anchor but whose moment carries the exec sub-anchor
  const rows = replayRows({
    rounds: [
      {
        r: target.r,
        read: "ok",
        views: [{ p: target.p, st: "cue", anchor: "entry:9" }],
        moments: [{ id: "entry:9", t: 100, c: [["exec", "exec:9", 90]] }],
      } as never,
    ],
  });
  const plainP = reviewRoute(target, rows);
  assert.equal(parseLink(plainP).a, "entry:9");
  assert.equal(parseLink(plainP).sub, undefined, "econ_buy_together has no sub-anchor kind");
  const exec = { ...target, p: "exec_chain_tight" };
  const withSub = parseLink(reviewRoute(exec, replayRows({ rounds: [{ ...(rows[0] as object), read: "ok", views: [{ p: "exec_chain_tight", st: "cue", anchor: "entry:9" }] } as never] })));
  assert.deepEqual([withSub.a, withSub.sub], ["entry:9", "exec:9"]);
});

test("each of the 24 routes equals the link built from the dump rows by TA-4's linkOf (16 anchors, 3 with exec)", { skip: !haveDump && `no dumps in ${DUMP}` }, () => {
  let anchored = 0;
  let subs = 0;
  for (const [id, alias, r, p, a, sub] of ANCHORS) {
    const result = resultOf(id);
    const issue = result.report.issues.find((i) => i.replay.match === alias && i.replay.round === r && i.principle === p)!;
    const target = reviewTarget(result, issue, all)!;
    const m = result.aliases[alias];
    const team = result.anchor_teams[alias];
    assert.deepEqual(target, { m, team, r, p }, `${id} ${alias} R${r}`);
    const resp = JSON.parse(readFileSync(path.join(DUMP, m.slice(0, 8), `${team}.json`), "utf8"));
    const route = reviewRoute(target, replayRows(resp));
    const expected = encodeLink({ m, team, r, p, ...(a ? { a } : {}), ...(sub ? { sub } : {}) });
    assert.equal(route, expected, `${id} ${alias} R${r} ${p}`);
    if (a) anchored++;
    if (sub) subs++;
  }
  assert.deepEqual([anchored, subs, ANCHORS.length - anchored], [16, 3, 8]);
});

type Row = Parameters<typeof duplicates>[0][number];
const row = (id: string, ids: string[], extra: Partial<Row> = {}): Row & { id: string } => ({
  id,
  match_ids: ids,
  matches: ids.length,
  created_at: 100,
  contract: "2.1",
  matches_selection: false,
  ...extra,
});

test("the duplicate notice: same set (order ignored) first by the report the set opens, 2.1, newest; wider is a hint", () => {
  const saved = [
    row("wide", ["a", "b", "c"]),
    row("old20", ["b", "a"], { contract: "2.0", created_at: 300 }),
    row("new21", ["a", "b"], { created_at: 200 }),
    row("opens", ["a", "b"], { created_at: 50, matches_selection: true }),
    row("lost", ["a"], { matches: 2 }), // a match of it is no longer loaded: not the same set
    row("single", ["a"]),
  ];
  const { same, wider } = duplicates(saved, ["b", "a"]);
  assert.deepEqual(same.map((r) => r.id), ["opens", "new21", "old20"]);
  assert.deepEqual(wider.map((r) => r.id), ["wide"]);
  assert.deepEqual(duplicates(saved, ["a"]).same.map((r) => r.id), ["single"]);
  assert.deepEqual(duplicates(saved, []), { same: [], wider: [] });
});

test("the sidebar's AI mark counts each report once per match it contains, any contract", () => {
  assert.deepEqual(reportCounts([row("x", ["a", "b"]), row("y", ["a", "a"], { contract: "2.0" }), row("z", [])]), {
    a: 2,
    b: 1,
  });
});
