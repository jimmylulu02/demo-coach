import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
// the browser preview's saved list reads the address and the seeded matches (assessment.browser.js seeds the 13)
const IMPORTED = ["03a473ff", "1a35fead", "1c6279a5", "1ec8306c", "4a1fad2d", "56562afd", "9cf73d54", "b4bb658f",
  "bb7cd1af", "bfd96ba4", "ddbfe841", "e79d7399", "f951cd7b"];
Object.assign(globalThis, {
  location: { search: "" },
  localStorage: { getItem: () => JSON.stringify({ imported: IMPORTED }) },
});
const { coachFixtures } = await import("../src/coach-fixtures");
const { configParts, matchBlock, roundJudgement, selectionError } = await import("../src/coach-model");
const { localMore, reviewTarget, roundState, splitSaved } = await import("../src/coach-link");
const { CoachReportBody } = await import("../src/coach-report");
const { renderCoachExport } = await import("../src/export-render");
const { ReportSnapshot } = await import("../src/state");
const { coachSavedList } = await import("../src/coach-preview");
import type { CoachResult, CoachResult21, CoachTuple, MatchFixture } from "../src/types";

test("coach selection blocks empty, oversized, missing team, and ineligible matches", () => {
  assert.equal(selectionError([]), "coach.select_prompt");
  assert.equal(selectionError([{ team: "Blue" }]), undefined);
  assert.equal(selectionError([{}]), "coach.choose_team_reason");
  assert.equal(
    selectionError([{ block: "coach.unsupported_map" }]),
    "coach.unsupported_map",
  );
  assert.equal(
    selectionError(Array.from({ length: 6 }, () => ({ team: "Blue" }))),
    "coach.limit",
  );
  const m = {
    tactics: { callouts: 0 },
    players: [],
  } as unknown as MatchFixture;
  assert.equal(matchBlock(m), "coach.unsupported_map");
  m.tactics.callouts = 2;
  m.players = [
    { team: "Blue", agent_en: "Phoenix" },
    { team: "Blue", agent_en: "Phoenix" },
  ] as typeof m.players;
  assert.equal(matchBlock(m), "llm_error.coach_duplicate_agent");
  m.players[1].team = "Red";
  assert.equal(matchBlock(m), undefined);
});

test("grid polarity and coverage reproduce every local aggregate in the eight reference inputs", () => {
  for (const { input } of Object.values(coachFixtures)) {
    for (const match of input.matches) {
      for (const principle of input.catalog) {
        const units =
          principle.min_evidence.unit === "matches"
            ? [undefined]
            : match.rounds;
        const results = units.map((round) =>
          roundJudgement(principle, match, round),
        );
        const aggregate = input.aggregates.find(
          (a) => a.principle === principle.id && a.scope === match.match,
        )!;
        const label = `${match.map} ${match.match} ${principle.id}`;
        assert.equal(
          results.filter(Boolean).length,
          aggregate.of,
          `coverage: ${label}`,
        );
        assert.equal(
          results.filter((r) => r?.polarity === "not_done").length,
          aggregate.not_done,
          `not done: ${label}`,
        );
        assert.equal(
          results.filter((r) => r?.polarity === "done").length,
          aggregate.done ?? 0,
          `done: ${label}`,
        );
      }
    }
  }
});

test("all reference reports export their local facts and escaped, plain AI text without replay controls", () => {
  for (const [id, sample] of Object.entries(coachFixtures)) {
    const result = {
      ...sample,
      report: { ...sample.report, summary: "**Literal** <em>not markup</em>" },
      id,
      config: {
        language: sample.input.language,
        provider: "openai",
        model: "gpt-6.1-sol",
      },
      aliases: {},
      anchor_teams: {},
      replay_hashes: [],
      created_at: 1795032000,
      usage: {},
      repairs: [],
      save_failed: false,
    } as CoachResult;
    const html = renderCoachExport(result, {
      css: "",
      portraits: {},
      icon: "",
    });
    assert.match(html, /\*\*Literal\*\* &lt;em&gt;not markup&lt;\/em&gt;/);
    assert.match(html, /gpt-6\.1-sol/);
    // the round grid is drawn on issue cards (the app's cells as plain spans since P5-5); 09 (E empty) has none
    if (sample.report.issues.length) assert.match(html, /<span class="rcell /);
    assert.doesNotMatch(html, /<(button|script|details)\b/);
    if (id === "03-nofocus-zh") assert.doesNotMatch(html, /coach-fix-you/);
    if (id === "04-afk-zh") assert.doesNotMatch(html, /coach-strengths/);
  }
});

// ---- TA-6 phase 2: the 2.1 page over the ten references (counts of the brief's table, found by data-* attributes) ----

const CASES = ["01-lotus-zh", "02-single-en", "03-nofocus-zh", "04-afk-zh", "05-comp-en", "06-three-en", "07-three-zh",
  "08-five-zh", "09-zero-en", "10-pooled-zh"];
//              issues, strengths, next, review buttons, local-more N (TA-6 brief "The ten 2.1 references")
const TABLE: Record<string, [number, number, number, number, number]> = {
  "01-lotus-zh": [3, 0, 3, 3, 1],
  "02-single-en": [3, 2, 3, 3, 4],
  "03-nofocus-zh": [2, 2, 2, 2, 1],
  "04-afk-zh": [3, 0, 3, 3, 2],
  "05-comp-en": [3, 2, 3, 2, 3],
  "06-three-en": [3, 1, 3, 3, 3],
  "07-three-zh": [3, 2, 3, 3, 3],
  "08-five-zh": [3, 1, 3, 3, 2],
  "09-zero-en": [0, 1, 0, 0, 0],
  "10-pooled-zh": [2, 2, 2, 2, 4],
};

export function resultOf(id: string, change: Partial<CoachResult> = {}): CoachResult {
  const sample = coachFixtures[id];
  return {
    ...sample,
    id,
    config: { language: sample.input.language, provider: "anthropic", model: "claude-sonnet-5-5" },
    replay_hashes: [],
    created_at: 1795032000,
    usage: {},
    repairs: [],
    save_failed: false,
    ...change,
  } as CoachResult;
}
/** The page as the report view draws it: every alias resolves, every replay is available. */
function page(result: CoachResult, lang: "zh-CN" | "en" = "zh-CN") {
  const controls = {
    canReplay: () => true,
    replay: () => {},
    canReview: (issue: Parameters<typeof reviewTarget>[1]) => !!reviewTarget(result, issue, () => true),
    review: () => {},
    localRoute: "/match/x/report/rounds",
  };
  return renderToStaticMarkup(
    createElement(MemoryRouter, null,
      createElement(ReportSnapshot, { lang, matches: [], children: createElement(CoachReportBody, { result, controls }) })),
  );
}
const count = (html: string, attr: string) => html.split(attr).length - 1;
/** The <article> cards of a page, in order. */
const cards = (html: string, kind: string) =>
  html.split("<article").slice(1).filter((a) => a.includes(`data-coach="${kind}"`));

test("TA-6 A: the ten 2.1 references render the counts of the brief's table", () => {
  const totals = { issues: 0, strengths: 0, next: 0, review: 0, cardReplay: 0 };
  for (const id of CASES) {
    const [issues, strengths, next, review, more] = TABLE[id];
    const html = page(resultOf(id));
    assert.match(html, /data-contract="2.1"/, id);
    assert.equal(count(html, 'data-coach="issue"'), issues, `${id} issue cards`);
    assert.equal(count(html, 'data-coach="strength"'), strengths, `${id} strength cards`);
    assert.equal(count(html, 'data-coach="next-item"'), next, `${id} next items`);
    assert.equal(count(html, 'data-coach="review"'), review, `${id} review buttons`);
    // one replay per issue card with a round (none for a match-unit issue) and per strength with a local moment
    const sample = coachFixtures[id] as CoachResult21;
    const replays =
      sample.report.issues.filter((i) => i.replay.round != null).length +
      sample.strength_replays.filter(Boolean).length;
    assert.equal(count(html, 'data-replay="card"'), replays, `${id} card replay buttons`);
    if (more) assert.match(html, new RegExp(`data-coach="local-more" data-n="${more}"`), id);
    else assert.doesNotMatch(html, /data-coach="local-more"/, id);
    assert.equal(localMore(sample), more, `${id} N`);
    totals.issues += issues;
    totals.strengths += strengths;
    totals.next += next;
    totals.review += review;
    totals.cardReplay += replays;
  }
  assert.deepEqual(totals, { issues: 25, strengths: 13, next: 25, review: 24, cardReplay: 37 });
});

test("TA-6 A: E empty (09) is one line without 下一场记住; no strengths (01, 04) drop the section; no focus (03) has no 你的部分", () => {
  const zero = page(resultOf("09-zero-en"));
  assert.equal(count(zero, 'data-coach="no-local-issues"'), 1);
  assert.doesNotMatch(zero, /data-coach="next"/);
  for (const id of ["01-lotus-zh", "04-afk-zh"]) assert.doesNotMatch(page(resultOf(id)), /data-coach="strengths"/, id);
  for (const id of CASES.filter((c) => c !== "09-zero-en"))
    assert.doesNotMatch(page(resultOf(id)), /data-coach="no-local-issues"/, id);
  assert.doesNotMatch(page(resultOf("03-nofocus-zh")), /data-coach="you"/);
  // a case with a focus player shows the part where the model wrote one
  assert.match(page(resultOf("02-single-en")), /data-coach="you"/);
});

test("TA-6 A: a strength whose local replay is null has no replay button (synthetic)", () => {
  const base = coachFixtures["02-single-en"] as CoachResult21;
  const html = page(resultOf("02-single-en", { strength_replays: [null, base.strength_replays[1]] } as Partial<CoachResult>));
  const [first, second] = cards(html, "strength");
  assert.doesNotMatch(first, /data-replay="card"/);
  assert.match(second, /data-replay="card"/);
  // strengths never carry "回合复盘里看"
  for (const card of cards(page(resultOf("07-three-zh")), "strength")) assert.doesNotMatch(card, /data-coach="review"/);
});

test("TA-6 A/B: the match-unit composition issue (05) has neither a replay nor a review button", () => {
  const html = page(resultOf("05-comp-en"));
  const comp = cards(html, "issue").find((c) => c.includes('data-principle="comp_has_controller"'))!;
  assert.ok(comp);
  assert.doesNotMatch(comp, /data-coach="replay"|data-coach="review"/);
  for (const card of cards(html, "issue").filter((c) => c !== comp)) assert.match(card, /data-coach="review"/);
});

test("TA-6 A: an evidence row repeating the card's replay moment gets no second button", () => {
  let buttons = 0;
  let repeats = 0;
  for (const id of CASES) {
    const html = page(resultOf(id));
    for (const card of [...cards(html, "issue"), ...cards(html, "strength")]) {
      const times = [...card.matchAll(/data-moment="([^"]+)"/g)].map((m) => m[1]);
      assert.equal(new Set(times).size, times.length, `${id}: ${times.join(" | ")}`);
      buttons += times.length;
      // the evidence text still lists every tuple, button or not
      const rows = count(card, "<li><span>");
      repeats += rows - count(card, 'data-replay="row"');
    }
  }
  assert.ok(buttons > 100, `buttons ${buttons}`);
  assert.ok(repeats > 0, "no repeated moment was found on any card");
});

test("TA-6 C: both legacy samples render the frozen 2.0 layout with the label; a contract mismatch is unreadable", () => {
  for (const id of ["legacy-01-lotus-zh", "legacy-06-three-en"]) {
    const html = page(resultOf(id));
    assert.match(html, /data-contract="2.0"/, id);
    assert.equal(count(html, 'data-coach="legacy"'), 1, id);
    assert.equal(count(html, 'data-coach="review"'), 0, id);
    assert.equal(count(html, 'data-coach="local-more"'), 0, id);
    assert.equal(count(html, 'data-coach="legacy-issue"'), coachFixtures[id].report.issues.length, id);
    assert.equal(count(html, 'data-coach="issue"'), 0, id);
  }
  const two = resultOf("02-single-en");
  const mismatch = { ...two, contract: "2.0" } as unknown as CoachResult;
  assert.match(page(mismatch), /data-coach="unreadable"/);
  const other = { ...two, report: { ...two.report, contract: "2.0" } } as unknown as CoachResult;
  assert.match(page(other), /data-coach="unreadable"/);
  const unknown = { ...two, contract: "3.0", report: { ...two.report, contract: "3.0" } } as unknown as CoachResult;
  assert.match(page(unknown), /data-coach="unreadable"/);
});

test("TA-6 D: the AI tab's split for the 13 fixture matches equals the brief's list (2.0 and 2.1 rows)", () => {
  const expected: Record<string, string[]> = {
    "03a473ff": ["08-five-zh"],
    "1a35fead": ["05-comp-en"],
    "1c6279a5": ["04-afk-zh", "06-three-en", "10-pooled-zh", "legacy-06-three-en"],
    "1ec8306c": ["08-five-zh"],
    "4a1fad2d": ["07-three-zh"],
    "56562afd": ["06-three-en", "legacy-06-three-en"],
    "9cf73d54": ["03-nofocus-zh", "08-five-zh", "10-pooled-zh"],
    "b4bb658f": ["02-single-en"],
    "bb7cd1af": ["01-lotus-zh", "08-five-zh", "legacy-01-lotus-zh"],
    "bfd96ba4": ["07-three-zh", "09-zero-en"],
    "ddbfe841": ["07-three-zh"],
    "e79d7399": ["06-three-en", "08-five-zh", "legacy-06-three-en"],
    "f951cd7b": [],
  };
  const saved = coachSavedList();
  assert.equal(saved.length, 12);
  for (const id of IMPORTED) {
    const { mine, other } = splitSaved(saved, id);
    assert.deepEqual(mine.map((s) => s.id), expected[id], id);
    assert.equal(mine.length + other.length, saved.length, id);
    // newest first in the first group
    assert.deepEqual(mine.map((s) => s.created_at), [...mine.map((s) => s.created_at)].sort((a, b) => b - a), id);
  }
  assert.deepEqual(saved.filter((s) => s.contract === "2.0").map((s) => s.id), ["legacy-01-lotus-zh", "legacy-06-three-en"]);
});

test("TA-6 G: the 2.1 grid reads the request's verdicts; roundJudgement agrees on every judged round", () => {
  const disagree: string[] = [];
  let judged = 0;
  for (const id of CASES) {
    const result = resultOf(id) as CoachResult21;
    for (const row of result.input.verdicts) {
      const principle = result.input.catalog.find((p) => p.id === row.principle)!;
      const match = result.input.matches.find((m) => m.match === row.scope);
      if (!match || principle.min_evidence.unit === "matches") continue;
      for (const round of match.rounds) {
        const listed = (polarity: "done" | "not_done") =>
          Object.values(row[polarity] ?? {}).some((rounds) => rounds.includes(round.r));
        const want = listed("not_done") ? "not_done" : listed("done") ? "done" : null;
        const state = roundState(result, principle, match, round);
        assert.equal(state?.polarity ?? null, want, `${id} ${row.scope} R${round.r} ${row.principle}`);
        if (want) judged++;
        const ts = roundJudgement(principle, match, round);
        const tsState = ts?.polarity === "done" || ts?.polarity === "not_done" ? ts.polarity : null;
        if (tsState !== want) disagree.push(`${id} ${row.scope} R${round.r} ${row.principle}: verdicts ${want}, TS ${tsState}`);
      }
    }
  }
  assert.ok(judged > 300, `judged ${judged}`);
  assert.deepEqual(disagree, []);
});

test("TA-6 phase 1 notes: the grid legend and the basis line follow the report language; en has no '1 matches'", () => {
  const en = page(resultOf("02-single-en"), "zh-CN");
  assert.doesNotMatch(en.split('class="rstrip-legend"')[1].split("</div>")[0], /[\u4e00-\u9fff]/);
  const zh = page(resultOf("01-lotus-zh"), "en");
  assert.match(zh.split('class="rstrip-legend"')[1].split("</div>")[0], /[\u4e00-\u9fff]/);
  assert.doesNotMatch(page(resultOf("02-single-en"), "en"), /\b1 matches\b/);
});

test("TA-6 phase 2 / TD-A: the saved config's effort and detail level show; older configs show only provider · model", () => {
  const old = { provider: "anthropic", model: "claude-sonnet-5-5", language: "en" } as const;
  assert.equal(configParts("en", old).length, 1);
  const chosen = configParts("zh-CN", { ...old, language: "zh-CN", effort: "high", detail: "detailed" });
  assert.equal(chosen.length, 3);
  assert.ok(chosen[1].includes("高") && chosen[2].includes("详细"), chosen.join(" | "));
});
