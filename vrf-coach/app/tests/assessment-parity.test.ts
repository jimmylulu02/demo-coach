// TA-4 phase 2 parity: the App's own assessment (teamwork-build.ts over the `team_assessment` answers the Rust test
// `coach::local::tests::dump_answers_for_parity` writes) equals the Python reference (app/tests/assessment_proto.py)
// for all 13 local matches × 2 teams × zh / en, part B of all 10 players of each match, and the merged report of the
// 3 phase 1 sets plus the 20 seeded sets of ta4_merged_sets.json. A mutation of one count must fail it.
//
// Local data only (outside the repository): run the Rust test and the Python reference first, e.g.
//   node app/scripts/run.mjs rust-test -- local:: --include-ignored && python3 app/tests/assessment_proto.py
// Without them the parity cases are skipped (and say so); the UTILITY_KINDS check always runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import data from "../src/fixtures/data.json";
import {
  buildMatch,
  killEvents,
  mergedSection,
  UTILITY_KINDS,
  pyFixed,
  countUnits,
  type Answer,
} from "../src/teamwork-build";

const home = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const qa = path.join(home, "qa/TA-4/phase2");
const input = path.join(qa, "app_input");
const reference = path.join(qa, "reference");
const local = existsSync(path.join(input, "single")) && existsSync(path.join(reference, "single"));
const sets = JSON.parse(readFileSync(new URL("./ta4_merged_sets.json", import.meta.url), "utf8"));
const named: [string, string[]][] = [
  ...Object.entries(sets.phase1 as Record<string, string[]>),
  ...(sets.seeded as string[][]).map((s, i) => [`seed${String(i + 1).padStart(2, "0")}`, s] as [string, string[]]),
];
const fixtures = (data as any).matches as any[];
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));

function firstDiff(a: any, b: any, at = ""): string | null {
  if (typeof a !== typeof b || Array.isArray(a) !== Array.isArray(b) || (a === null) !== (b === null))
    return `${at}: ${JSON.stringify(a)?.slice(0, 120)} != ${JSON.stringify(b)?.slice(0, 120)}`;
  if (a && typeof a === "object") {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    if (Array.isArray(a) && a.length !== b.length) return `${at}: length ${a.length} != ${b.length}`;
    for (const k of keys) {
      const d = firstDiff(a[k], b[k], `${at}.${k}`);
      if (d) return d;
    }
    return null;
  }
  return a === b ? null : `${at}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
}

function single(id: string, answer: Answer) {
  const m = fixtures.find((f) => f.id === id);
  return plain(buildMatch(answer, id, killEvents(m.tactics), m.match.rounds_played));
}

test("UTILITY_KINDS equals pipeline/ref/utility_classes.csv (non-ultimate kinds)", () => {
  const csv = readFileSync(new URL("../../pipeline/ref/utility_classes.csv", import.meta.url), "utf8").trim().split("\n");
  const head = csv[0].split(",");
  const want: Record<string, Set<string>> = {};
  for (const line of csv.slice(1)) {
    const row = Object.fromEntries(line.split(",").map((v, i) => [head[i], v]));
    if (row.ult === "false") (want[row.agent_en] ??= new Set()).add(row.kind);
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(UTILITY_KINDS).map(([k, v]) => [k, [...v].sort()])),
    Object.fromEntries(Object.entries(want).map(([k, v]) => [k, [...v].sort()])),
  );
});

test("Python number formatting and table A counting", () => {
  // f"{x:.1f}" / f"{x:.0f}" round the exact binary value half to even
  assert.deepEqual([0.25, 0.35, 3.75, 2.5, 3.5, 10.5, 9.3, -0.04].map((x, i) => pyFixed(x, i < 3 ? 1 : 0)), [
    "0.2", "0.3", "3.8", "2", "4", "10", "9", "-0",
  ]);
  assert.equal(pyFixed(-0.04, 1), "-0.0");
  assert.equal(countUnits("1:24 在 B 点，K/O 先进", "zh-CN"), 8);
  assert.equal(countUnits("Hit B at 1:24 with smoke.", "en"), 6);
});

test("single-match parity: 13 matches × 2 teams × zh / en, part B of every player", { skip: !local && "no local QA data" }, () => {
  const report: string[] = [];
  let sections = 0;
  let players = 0;
  for (const m of fixtures) {
    const got = single(m.id, read(path.join(input, `single/${m.id}.json`)));
    const want = read(path.join(reference, `single/${m.id}.json`));
    for (const team of ["Red", "Blue"]) {
      sections += 1;
      const d = firstDiff(got.sections[team], want[team], `${m.id}.${team}`);
      if (d) report.push(d);
    }
    players += Object.keys(want.me).length;
    const d = firstDiff(got.me, want.me, `${m.id}.me`);
    if (d) report.push(d);
  }
  mkdirSync(qa, { recursive: true });
  writeFileSync(path.join(qa, "parity-single.log"), `${sections} sections, ${players} players, ${report.length} differences\n${report.join("\n")}\n`);
  assert.equal(sections, 26);
  assert.equal(players, 130);
  assert.deepEqual(report, []);
});

test("merged parity: 3 phase 1 sets + 20 seeded sets", { skip: !local && "no local QA data" }, () => {
  const report: string[] = [];
  for (const [name, ids] of named) {
    const answer: Answer = read(path.join(input, `merged/${name}.json`));
    assert.deepEqual(answer.views[0].aliases!.map((a) => a[1]), ids, `${name}: M1… order`);
    const got = plain(mergedSection(answer.views[0], answer.matches));
    const d = firstDiff(got, read(path.join(reference, `merged/${name}.json`)), name);
    if (d) report.push(d);
  }
  writeFileSync(path.join(qa, "parity-merged.log"), `${named.length} sets, ${report.length} differences\n${report.join("\n")}\n`);
  assert.equal(named.length, 23);
  assert.deepEqual(report, []);
});

test("a mutation of one count fails the parity", { skip: !local && "no local QA data" }, () => {
  const id = "03a473ff";
  const answer: Answer = read(path.join(input, `single/${id}.json`));
  const want = read(path.join(reference, `single/${id}.json`));
  assert.equal(firstDiff(single(id, answer).sections.Blue, want.Blue), null);
  // one aggregate count of the Blue request (both languages, as the native side would give)
  for (const lang of ["zh-CN", "en"] as const) {
    const agg = answer.views[1].req![lang].aggregates.find((a: any) => a.principle === "entry_trade_spacing");
    const c = agg.counts.find((c: any) => c.name === "deaths");
    c.value += 1;
  }
  assert.notEqual(firstDiff(single(id, answer).sections.Blue, want.Blue), null);
  // one DTO fact of part B (a death of the recorder's team no longer traded)
  const fresh: Answer = read(path.join(input, `single/${id}.json`));
  const kill = fresh.views[0].req!["zh-CN"].matches[0].rounds
    .flatMap((r: any) => r.kills)
    .find((k: any) => k.victim.startsWith("us:") && k.traded_3s);
  kill.traded_3s = false;
  assert.notEqual(firstDiff(single(id, fresh).me, want.me), null);
});

test("the preview's slimmed fixture builds the same sections as the native answers", { skip: !local && "no local QA data" }, async () => {
  const { teamAssessment } = await import("../src/preview");
  for (const m of fixtures) {
    const fromPreview = single(m.id, await teamAssessment([{ match_id: m.id, anchor_team: null }]));
    const want = read(path.join(reference, `single/${m.id}.json`));
    for (const team of ["Red", "Blue"]) assert.equal(firstDiff(fromPreview.sections[team], want[team]), null, `${m.id} ${team}`);
    assert.equal(firstDiff(fromPreview.me, want.me), null, `${m.id} me`);
  }
  for (const name of ["pair", "three", "five"]) {
    const ids: string[] = sets.phase1[name];
    const picks = ids.map((id) => {
      const answer: Answer = read(path.join(input, `merged/${name}.json`));
      const team = answer.views[0].aliases!.find((a) => a[1] === id)![2] as "Red" | "Blue";
      return { match_id: id, anchor_team: team };
    });
    const answer = await teamAssessment(picks);
    assert.equal(firstDiff(plain(mergedSection(answer.views[0], answer.matches)), read(path.join(reference, `merged/${name}.json`))), null, name);
  }
});
