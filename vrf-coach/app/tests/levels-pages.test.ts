// TD-3 phase 2: the pages and the export by tactical detail level. The narration filter of the dual replay (pure),
// the export's strict read, and the single-match export at each level over the real preview dumps of the 13 local
// matches (`~/.vrf-coach/qa/TD-2/dump` + the round replay dumps `qa/TA-4b/dump`, outside the repository; without
// them the dump cases are skipped): the level line and the root mark re-read from the written HTML, the Detailed
// coach views, time points and sources appendix (no links), the stack line only when present (I3, synthetic), the
// page around the table unchanged by the level (I2, export half), no account ID and no JSON blob.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { renderExport, renderCoachExport, exportStyles, type ExportReportData } from "../src/export-render";
import { fixtures as sourceFixtures } from "../src/preview";
import { validateLevels } from "../src/levels-validate";
import { LEVELS, LevelText, sharedAgents, type Clk, type Level } from "../src/levels-text";
import { TimeRows } from "../src/levels-view";
import type { TimeRow } from "../src/levels-text";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  BRIEF_KINDS,
  fullNarration,
  matchLabels,
  narrationLists,
  strictLevels,
  teamLevels,
  type LevelsOk,
  type MatchLevels,
} from "../src/levels-data";
import { text } from "../src/i18n";
import type { LevelRow, MatchFixture, TacticsLevels } from "../src/types";
import type { TeamResponse } from "../src/round-review";

const HOME = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const LEVELS_DIR = path.join(HOME, "qa/TD-2/dump");
const REPLAY_DIR = path.join(HOME, "qa/TA-4b/dump");
const haveDumps = ["03a473ff", "bb7cd1af"].every((m) => existsSync(path.join(LEVELS_DIR, m, "Blue.levels.json")) && existsSync(path.join(REPLAY_DIR, m, "Blue.json")));
const skip = !haveDumps && `no level / replay dumps in ${HOME}/qa`;

// realistic synthetic account IDs (as export.test.ts): the scan must find none of them in the document
const fixtures = structuredClone(sourceFixtures) as MatchFixture[];
for (const m of fixtures)
  for (const p of m.players) {
    const h = createHash("sha256").update(p.account).digest("hex").slice(0, 32);
    p.account = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
const read = (p: string) => readFileSync(p, "utf8");
const assets = {
  css: exportStyles(read("../design/tokens.css"), read("src/styles.css"), read("src/export-print.css"), []),
  portraits: {},
  icon: "",
};
const byStem = (s: string) => fixtures.find((m) => m.id.startsWith(s))!;

/** Both teams' page states of one match from the dumps, through the validator (as `backend.ts` `tacticsLevels`). */
function levelsOf(m: MatchFixture, edit?: (team: string, raw: any) => void): MatchLevels {
  const mid = m.id.slice(0, 8);
  const labels = matchLabels(m);
  const one = (team: "Red" | "Blue") => {
    const raw = JSON.parse(read(path.join(LEVELS_DIR, mid, `${team}.levels.json`)));
    edit?.(team, raw);
    let levels: TacticsLevels | Error;
    try {
      levels = validateLevels(raw, { labels });
    } catch (e) {
      levels = e as Error;
    }
    return teamLevels(levels, JSON.parse(read(path.join(REPLAY_DIR, mid, `${team}.json`))) as TeamResponse);
  };
  return { Red: one("Red"), Blue: one("Blue") };
}
const exportOf = (m: MatchFixture, lang: "zh-CN" | "en", level: Level, teams: MatchLevels): ExportReportData => {
  const p = m.players.find((p) => p.is_me)!;
  return {
    lang,
    matches: [m],
    account: p.account,
    me: p.account,
    ranking: m.ranking[p.key],
    rounds: true,
    generatedAt: new Date("2026-12-05T12:00:00"),
    version: "0.1.0",
    levels: { level, teams },
  };
};
/** The document without its inlined stylesheet (the class names live in the CSS too). */
const bodyOf = (html: string) => html.slice(html.indexOf("</style>"));
const doc = (html: string) => {
  const w = new Window();
  w.document.write(html);
  return w;
};

// ---- the dual replay's narration filter (section 4, U8) --------------------------------------------------------------
test("narration: full or brief by (level, active, picked, opened)", () => {
  // no level facts: today's narration at every level
  for (const l of LEVELS) assert.equal(fullNarration(l, false, false, false), true);
  assert.equal(fullNarration("detailed", true, false, false), true);
  assert.equal(fullNarration("default", true, true, false), true);
  assert.equal(fullNarration("default", true, false, false), false);
  assert.equal(fullNarration("default", true, null, false), true, "no picks: every round full");
  assert.equal(fullNarration("simple", true, true, false), false);
  assert.equal(fullNarration("simple", true, null, false), false);
  // "展开讲解" or a link with a moment (D3) opens it at every level
  for (const l of LEVELS) assert.equal(fullNarration(l, true, false, true), true);
});

test("narration: the filter only hides, never changes what was selected (U8)", () => {
  const left = [
    { k: "setup15", t: 1 },
    { k: "first_blood", t: 2 },
    { k: "exec", t: 3 },
    { k: "plant", t: 4 },
    { k: "end", t: 5 },
  ];
  const right = [{ k: "hold", t: 3 }];
  const keep = JSON.stringify([left, right]);
  const full = narrationLists(true, left, right);
  assert.deepEqual(full, { left, right });
  const brief = narrationLists(false, left, right);
  assert.deepEqual(brief.left.map((m) => m.k), ["first_blood", "plant", "end"]);
  assert.deepEqual(brief.right, []);
  assert.ok(brief.left.every((m) => left.includes(m)), "the same moment objects");
  assert.equal(JSON.stringify([left, right]), keep, "inputs untouched");
  assert.deepEqual([...BRIEF_KINDS].sort(), ["end", "first_blood", "plant"]);
});

test("export: a rejected or unreadable team fails the export (strictLevels)", () => {
  const ok = { state: "reimport" } as const;
  assert.doesNotThrow(() => strictLevels({ Red: ok, Blue: { state: "unsupported" } }));
  assert.throws(() => strictLevels({ Red: ok, Blue: { state: "error" } }), /export\.error\.write/);
  assert.throws(() => strictLevels({ Red: { state: "error" }, Blue: ok }), /export\.error\.write/);
});

test("export: a tampered dump (unknown key, coordinate alias) is rejected before rendering", { skip }, () => {
  const m = byStem("03a473ff");
  for (const edit of [
    (_: string, raw: any) => (raw.rounds[0].secret = 1),
    (_: string, raw: any) => (raw.rounds[0].timeline[0].x = 1234.5),
    (_: string, raw: any) => (raw.rounds[0].pos_x = 1),
  ]) {
    const teams = levelsOf(m, (team, raw) => team === "Blue" && edit(team, raw));
    assert.equal(teams.Blue.state, "error");
    assert.throws(() => strictLevels(teams), /export\.error\.write/);
  }
});

// ---- the single-match export at each level --------------------------------------------------------------------------
test("export: level line, root mark, columns and Detailed content per level (03a473ff, bb7cd1af; zh, en)", { skip }, () => {
  const sizes: Record<string, number> = {};
  for (const stem of ["03a473ff", "bb7cd1af"]) {
    const m = byStem(stem);
    const teams = levelsOf(m);
    assert.equal(teams.Red.state, "ok");
    assert.equal(teams.Blue.state, "ok");
    const rows = (teams.Red.state === "ok" ? teams.Red.rows.size : 0) + (teams.Blue.state === "ok" ? teams.Blue.rows.size : 0);
    for (const lang of ["zh-CN", "en"] as const) {
      const around: string[] = [];
      for (const level of LEVELS) {
        const html = renderExport(exportOf(m, lang, level, teams), assets);
        if (lang === "zh-CN") sizes[`${stem} ${level}`] = Buffer.byteLength(html);
        const w = doc(html);
        const d = w.document;
        // the file records its level: a visible line and a mark on the document root (enum value only)
        assert.equal(d.documentElement.getAttribute("data-tactics-detail"), level);
        const header = d.querySelector(".lv-header")!;
        assert.equal(header.textContent, text(lang, "levels.header", { level: text(lang, `coach.detail_${level}`) }));
        assert.equal(d.querySelectorAll(".lv-header").length, 1);
        // a static document: no controls, no links, no scripts, no raw payload
        assert.doesNotMatch(bodyOf(html), /<(button|script|a)\b|href=|\{\{|"timeline"|"exec_t"|"picks"/i);
        // no account ID of the match (the synthetic ones above) and nothing UUID-like
        for (const p of m.players) assert.ok(!html.includes(p.account) && !html.includes(p.account.slice(0, 8)), stem);
        assert.doesNotMatch(html, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
        const heads = [...d.querySelectorAll(".team-block table.rr thead th")].map((x) => x.textContent);
        const line = text(lang, "levels.col.line");
        const extra = text(lang, "levels.col.extra");
        assert.equal(heads.includes(line), level === "simple", `${stem} ${level} line column`);
        assert.equal(heads.includes(extra), level !== "simple", `${stem} ${level} extra column`);
        // Detailed: every coach view open, the time points as text, "回放看不到的" once per team, the appendix
        const coach = d.querySelectorAll("details.lv-coach");
        assert.equal(coach.length, level === "detailed" ? rows : 0);
        assert.equal(d.querySelectorAll("details.lv-coach[open]").length, coach.length);
        assert.equal(d.querySelectorAll(".lv-cantsee").length, level === "detailed" ? 2 : 0);
        assert.equal(d.querySelectorAll(".lv-tl-export").length > 0, level === "detailed");
        const appendix = d.querySelector(".lv-appendix");
        assert.equal(!!appendix, level === "detailed");
        if (appendix) {
          assert.ok(appendix.querySelectorAll("li").length >= 5);
          assert.match(appendix.textContent!, /https:\/\//);
          assert.equal(appendix.querySelectorAll("a").length, 0);
        }
        // I2 (export half): the scores, results and the today's columns do not change with the level
        around.push(
          [...d.querySelectorAll(".team-block")]
            .map((b) => [...b.querySelectorAll("td.sc, .res")].map((x) => x.textContent).join("|") + b.querySelector(".team-head")!.textContent)
            .join("#"),
        );
        w.happyDOM.abort();
      }
      assert.equal(new Set(around).size, 1, `${stem} ${lang}: the page around the levels changed`);
    }
  }
  // measurements (section 6): flag, do not cut, when Detailed is above 3× Standard
  const lines = Object.entries(sizes).map(([k, v]) => `${k}: ${v} B`);
  for (const stem of ["03a473ff", "bb7cd1af"]) {
    const ratio = sizes[`${stem} detailed`] / sizes[`${stem} default`];
    lines.push(`${stem} detailed / standard = ${ratio.toFixed(2)}${ratio > 3 ? " (FLAG: above 3x)" : ""}`);
  }
  console.log(`# export sizes\n# ${lines.join("\n# ")}`);
});

test("export: Combined exports and unsupported maps carry no level", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  const two = { ...exportOf(m, "zh-CN", "detailed", teams), matches: [m, byStem("bb7cd1af")], rounds: false };
  const html = renderExport(two as ExportReportData, assets);
  assert.doesNotMatch(bodyOf(html), /data-tactics-detail|lv-header|lv-appendix/);
  assert.doesNotMatch(html.slice(0, 200), /data-tactics-detail/);
  const off = renderExport({ ...exportOf(m, "zh-CN", "detailed", teams), rounds: false }, assets);
  assert.doesNotMatch(bodyOf(off), /data-tactics-detail|lv-header/);
  assert.doesNotMatch(off.slice(0, 200), /data-tactics-detail/);
});

test("export: an old import (reimport) keeps today's table with the grey line", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  const html = renderExport(exportOf(m, "zh-CN", "detailed", { ...teams, Red: { state: "reimport" } }), assets);
  const w = doc(html);
  const d = w.document;
  assert.equal(d.querySelectorAll('[data-levels-read="reimport"]').length, 1);
  // the Red table has no level column; the Blue one has
  const blocks = [...d.querySelectorAll(".team-block")];
  const has = blocks.map((b) => [...b.querySelectorAll("thead th")].some((x) => x.textContent === text("zh-CN", "levels.col.extra")));
  assert.deepEqual(has.sort(), [false, true]);
  w.happyDOM.abort();
});

test("I3 (page half): a synthetic stack hit shows the row and pattern lines at Standard and Detailed only", { skip }, () => {
  const m = byStem("03a473ff");
  let hitRound = 0;
  const teams = levelsOf(m, (team, raw) => {
    if (team !== "Blue") return;
    const def = raw.rounds.find((r: any) => r.side === "defense" && r.stack.evaluable && r.timeline.length > 2);
    const labels = [...new Set(JSON.stringify(def).match(/Blue [A-Za-z/]+/g))];
    def.stack.hits = [{ t: def.timeline[1].t, a: labels[0], b: labels[1], cell: def.timeline.find((t: any) => t.cell)?.cell ?? null }];
    raw.match.stack_rounds = 1;
    hitRound = def.r;
  });
  assert.equal(teams.Blue.state, "ok");
  // without the synthetic hit: no stack line anywhere (the 13 matches never have one, U5)
  for (const level of LEVELS) {
    const plain = bodyOf(renderExport(exportOf(m, "zh-CN", level, levelsOf(m)), assets));
    assert.doesNotMatch(plain, /data-key="(p\.)?stack/, level);
  }
  for (const level of LEVELS) {
    const html = renderExport(exportOf(m, "zh-CN", level, teams), assets);
    const w = doc(html);
    const d = w.document;
    const rowLine = [...d.querySelectorAll(".lv-extra li")].filter((x) => x.getAttribute("data-key")?.startsWith("stack@"));
    const pattern = d.querySelectorAll('.lv-pattern[data-key="p.stack"]');
    assert.equal(rowLine.length, level === "simple" ? 0 : 1, `${level} row line`);
    assert.equal(pattern.length, level === "simple" ? 0 : 1, `${level} pattern line`);
    if (level !== "simple") assert.match(pattern[0].textContent!, /1 个回合/);
    w.happyDOM.abort();
  }
  assert.ok(hitRound > 0);
});

test("AI report export says its own level (from the saved config; absent on old reports)", async () => {
  const { coachFixtures } = await import("../src/coach-fixtures");
  const [id, sample] = Object.entries(coachFixtures)[0];
  const lang = sample.input.language;
  const base = { ...sample, id, replay_hashes: [], created_at: 1795032000, usage: {}, repairs: [], save_failed: false };
  const config = { language: lang, provider: "anthropic", model: "claude-sonnet-5-5" };
  for (const detail of [undefined, "simple", "default", "detailed"] as const) {
    const html = renderCoachExport({ ...base, config: detail ? { ...config, detail } : config } as never, assets);
    const line = detail ? text(lang, "coach.detail_line", { level: text(lang, `coach.detail_${detail}`) }) : null;
    if (line) assert.ok(html.includes(line), `${detail}`);
    else assert.doesNotMatch(bodyOf(html), /coach-detail-line/);
    // the AI export is not a rounds export: no tactical level mark
    assert.doesNotMatch(html.slice(0, 200), /data-tactics-detail/);
  }
});

test("I4 (rows): seekable time points are buttons, the others plain rows (03a473ff Blue R8 and R1)", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  assert.equal(teams.Blue.state, "ok");
  const ok = teams.Blue as LevelsOk;
  const lt = new LevelText("zh-CN", ok.map, "Blue", sharedAgents(matchLabels(m)));
  const seen = { buy: 0, after: 0 };
  for (const r of [8, 1]) {
    const { row, clk } = ok.rows.get(r) as { row: LevelRow; clk: Clk };
    const rows = lt.timeline(row, clk);
    const seek = rows.filter((x) => x.seek).length;
    const w = doc(`<div>${renderToStaticMarkup(createElement(TimeRows, { rows, lang: "zh-CN", onSeek: () => {} }))}</div>`);
    const d = w.document;
    assert.equal(d.querySelectorAll("li").length, row.timeline.length, `R${r} every stored row`);
    assert.equal(d.querySelectorAll("li button").length, seek, `R${r} buttons = seekable rows`);
    for (const li of d.querySelectorAll('li[data-seek="false"]')) {
      assert.equal(li.querySelectorAll("button, [tabindex], a").length, 0, `R${r} a non-seekable row is not focusable`);
      if (li.getAttribute("data-phase") === "buy") {
        seen.buy++;
        assert.equal(li.querySelector(".mclock")!.textContent, text("zh-CN", "levels.timeline.buy_phase"));
      }
      if (li.getAttribute("data-phase") === "after") {
        seen.after++;
        assert.ok(li.querySelector(".lv-after"));
      }
    }
    // the export (no onSeek): every row is text
    const e = doc(`<div>${renderToStaticMarkup(createElement(TimeRows, { rows, lang: "zh-CN" }))}</div>`);
    assert.equal(e.document.querySelectorAll("button").length, 0);
    w.happyDOM.abort();
    e.happyDOM.abort();
  }
  assert.ok(seen.buy > 0 && seen.after > 0, JSON.stringify(seen));
});

test("P5-2: time points after the plant keep their unit and the list says what “+” means (zh, en)", () => {
  const row = (t: number, clock: string): TimeRow => ({ t, k: "kill", phase: "round", seek: true, clock, who: "", ours: null, text: "x" });
  for (const lang of ["zh-CN", "en"] as const) {
    const plus = text(lang, "teamwork:replay.clock_plus", { s: "12.3" });
    const w = doc(`<div>${renderToStaticMarkup(createElement(TimeRows, { rows: [row(1, "1:40"), row(2, plus)], lang }))}</div>`);
    const clocks = [...w.document.querySelectorAll(".mclock")].map((e) => e.textContent);
    assert.deepEqual(clocks, ["1:40", plus], lang);
    assert.match(plus, lang === "zh-CN" ? /^\+12\.3 秒$/ : /^\+12\.3 s$/);
    assert.equal(w.document.querySelector(".lv-plus-note")?.textContent, text(lang, "levels.timeline.plus_note"));
    // no plant in the list → no note
    const n = doc(`<div>${renderToStaticMarkup(createElement(TimeRows, { rows: [row(1, "1:40")], lang }))}</div>`);
    assert.equal(n.document.querySelector(".lv-plus-note"), null);
    w.happyDOM.abort();
    n.happyDOM.abort();
  }
});
