// TD-4b: the Detailed export prints each coach note once. The rounds keep every measured line and cite the note by
// number ("→ 教练说法 3（见附录）"); the notes appendix after the rounds prints each cited note once, in order of first
// appearance. Simple / Standard rounds sections are byte-for-byte as before; the App's coach view keeps the note
// inline. Also: the export dialog's page hint by level (fitted to the PDF pages measured with the App's own PDF code,
// `dc-pdf-test`, `~/.vrf-coach/qa/TD-4b/export-pages.md`) and the print rules that keep a row on one page.
// Over the real preview dumps (`~/.vrf-coach/qa/TD-2/dump` + `qa/TA-4b/dump`, outside the repository; without them the
// dump cases are skipped), as levels-pages.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderExport, exportStyles, type ExportReportData } from "../src/export-render";
import { fixtures as sourceFixtures } from "../src/preview";
import { validateLevels } from "../src/levels-validate";
import { coachNote, coachView, LevelText, sharedAgents, type Level } from "../src/levels-text";
import { CoachView } from "../src/levels-view";
import { matchLabels, teamLevels, type LevelsOk, type MatchLevels } from "../src/levels-data";
import { roundsPagesHint } from "../src/export-pages";
import { ReportSnapshot } from "../src/state";
import { records, Texts } from "../src/tactics";
import { reasonOf } from "../src/levels-view";
import { text, type Lang } from "../src/i18n";
import type { MatchFixture, TacticsLevels } from "../src/types";
import type { TeamResponse } from "../src/round-review";

const HOME = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const LEVELS_DIR = path.join(HOME, "qa/TD-2/dump");
const REPLAY_DIR = path.join(HOME, "qa/TA-4b/dump");
const haveDumps = ["03a473ff"].every((m) => existsSync(path.join(LEVELS_DIR, m, "Blue.levels.json")) && existsSync(path.join(REPLAY_DIR, m, "Blue.json")));
const skip = !haveDumps && `no level / replay dumps in ${HOME}/qa`;

// realistic synthetic account IDs (as export.test.ts): the scan must find none of them in the document
const fixtures = structuredClone(sourceFixtures) as MatchFixture[];
for (const m of fixtures)
  for (const p of m.players) {
    const h = createHash("sha256").update(p.account).digest("hex").slice(0, 32);
    p.account = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
const read = (p: string) => readFileSync(p, "utf8");
const printCss = read("src/export-print.css");
const assets = { css: exportStyles(read("../design/tokens.css"), read("src/styles.css"), printCss, []), portraits: {}, icon: "" };
const byStem = (s: string) => fixtures.find((m) => m.id.startsWith(s))!;
function levelsOf(m: MatchFixture): MatchLevels {
  const mid = m.id.slice(0, 8);
  const labels = matchLabels(m);
  const one = (team: "Red" | "Blue") =>
    teamLevels(
      validateLevels(JSON.parse(read(path.join(LEVELS_DIR, mid, `${team}.levels.json`))), { labels }) as TacticsLevels,
      JSON.parse(read(path.join(REPLAY_DIR, mid, `${team}.json`))) as TeamResponse,
    );
  return { Red: one("Red"), Blue: one("Blue") };
}
const exportOf = (m: MatchFixture, lang: Lang, level: Level, teams: MatchLevels): ExportReportData => {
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
const bodyOf = (html: string) => html.slice(html.indexOf("</style>"));
const doc = (html: string) => {
  const w = new Window();
  w.document.write(html);
  return w;
};
/** Every coach view of the match, independent of the rendering (as the export's sources appendix walks them). */
function views(m: MatchFixture, lang: Lang, teams: MatchLevels) {
  const shared = sharedAgents(matchLabels(m));
  const tx = new Texts(lang, m.tactics.map);
  const rows = records(m.tactics, "round_columns", "rounds");
  const out: ReturnType<typeof coachView>[] = [];
  for (const team of ["Red", "Blue"] as const) {
    const ok = teams[team] as LevelsOk;
    const lt = new LevelText(lang, ok.map, team, shared);
    for (const [r, x] of ok.rows) {
      const row = rows.find((y) => y.round_number === r - 1 && y.team === team);
      out.push(coachView(lt, x.row, x.clk, row ? reasonOf(tx, row) : null));
    }
  }
  return out;
}

// ---- 1. Detailed: each coach note once, every reference resolves, every measured line kept ---------------------------
test("Detailed export: each cited coach note once in the appendix, every reference resolves (03a473ff zh, en)", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  for (const lang of ["zh-CN", "en"] as const) {
    const html = renderExport(exportOf(m, lang, "detailed", teams), assets);
    const w = doc(html);
    const d = w.document;
    const rounds = d.querySelector(".export-rounds")!;
    const appendix = d.querySelector(".lv-notes-appendix")!;
    assert.ok(appendix, `${lang}: notes appendix`);
    // order in the document: the rounds, the notes appendix, the sources appendix
    const sources = d.querySelector(".lv-appendix")!;
    assert.ok(rounds.compareDocumentPosition(appendix) & 4, `${lang}: appendix after the rounds`);
    assert.ok(appendix.compareDocumentPosition(sources) & 4, `${lang}: notes appendix before the sources appendix`);
    assert.equal(appendix.querySelector("h2")!.textContent, text(lang, "levels.notes.head"));

    // no note body inside the rounds; the measured lines are all still there
    assert.equal(rounds.querySelectorAll(".lv-note").length, 0, `${lang}: no note body in the rounds`);
    const v = views(m, lang, teams);
    const measured = v.reduce((a, x) => a + x.length, 0);
    const cited = v.flat().filter((x) => x.note);
    assert.equal(rounds.querySelectorAll(".lv-measured").length, measured, `${lang}: every measured line`);
    assert.ok(measured > 100 && cited.length > 50, `${lang}: a real Detailed export (${measured} lines, ${cited.length} notes)`);

    // every reference: where a note was, with the note's number and its own text
    const refs = [...rounds.querySelectorAll(".lv-note-ref")];
    assert.equal(refs.length, cited.length, `${lang}: one reference where each note was`);
    const entries = [...appendix.querySelectorAll("li.lv-note-entry")];
    const byN = new Map(entries.map((e) => [e.getAttribute("data-note"), e]));
    const firstSeen: string[] = [];
    for (const r of refs) {
      const n = r.getAttribute("data-note")!;
      const concept = r.getAttribute("data-concept")!;
      assert.equal(r.textContent, text(lang, "levels.note.ref", { n: Number(n) }));
      assert.doesNotMatch(r.textContent!, /\b[A-Z]\d+\b/, `${lang}: no concept id in the visible label`);
      const e = byN.get(n);
      assert.ok(e, `${lang}: reference ${n} resolves`);
      assert.equal(e!.getAttribute("data-concept"), concept, `${lang}: reference ${n} names the same note`);
      if (!firstSeen.includes(concept)) firstSeen.push(concept);
    }
    // each distinct cited note exactly once, numbered 1..N in order of first appearance
    const concepts = entries.map((e) => e.getAttribute("data-concept")!);
    assert.deepEqual(concepts, firstSeen, `${lang}: appendix order = first appearance`);
    assert.equal(new Set(concepts).size, concepts.length, `${lang}: each note once`);
    assert.deepEqual(new Set(concepts), new Set(cited.map((x) => x.note!.concept)), `${lang}: exactly the cited notes`);
    assert.deepEqual(entries.map((e) => e.getAttribute("data-note")), entries.map((_, i) => String(i + 1)));

    // each entry: the label, the head line, the note, the solo-queue line, the sources as outlet · title (no links)
    const lt = new LevelText(lang, (teams.Blue as LevelsOk).map, "Blue", sharedAgents(matchLabels(m)));
    for (const e of entries) {
      const note = coachNote(lang, e.getAttribute("data-concept")!)!;
      const n = Number(e.getAttribute("data-note"));
      assert.equal(e.querySelector("b")!.textContent, text(lang, "levels.notes.entry", { n }));
      assert.equal(e.querySelectorAll(".lv-note").length, 1);
      assert.equal(e.querySelector(".lv-note small")!.textContent, lt.noteHead(note));
      assert.equal(e.querySelector(".lv-note p")!.textContent, note.text);
      if (note.solo_queue_note) assert.ok(e.querySelector(".lv-solo")!.textContent!.endsWith(note.solo_queue_note));
      assert.deepEqual([...e.querySelectorAll(".lv-src li")].map((x) => x.textContent), note.sources.map((id) => lt.sourceLine(id)));
    }
    // the note text appears once in the whole document (the repetition is gone)
    const texts = [...d.querySelectorAll("p, li, small")].map((e) => e.textContent);
    for (const x of new Set(cited.map((c) => c.note!.text))) assert.equal(texts.filter((y) => y === x).length, 1, `${lang}: ${x.slice(0, 20)}`);

    // privacy as before: static, no links, no scripts, no raw payload, no account ID
    assert.doesNotMatch(bodyOf(html), /<(button|script|a)\b|href=|\{\{|"timeline"|"exec_t"|"picks"|"support_kinds"/i);
    for (const p of m.players) assert.ok(!html.includes(p.account) && !html.includes(p.account.slice(0, 8)));
    assert.doesNotMatch(html, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    w.happyDOM.abort();
  }
});

// ---- 2. Simple / Standard: the rounds section is as before (HEAD 30c6013) ---------------------------------------------
// sha256 of `.export-rounds` (outerHTML) of 03a473ff, recorded at HEAD before TD-4b
const ROUNDS_SHA: Record<string, string> = {
  "zh-CN simple": "a0f57b82da34148300c855ac077c39820111c85b83d6ba9a7a855df55fcb284a",
  "zh-CN default": "2b7f9c6058a09a4482b2fbbd439e24cdf0c9313a9db7f8f430cfd2190be79218",
  "en simple": "6b6c4fb94550c2e83ceb18a51c02299731fc60dce47cfa947b82ff0c7311032d",
  "en default": "3d4e99bcb9aabb4e34ea668891d6ca8929bf3c98a936d1e3f739c46ca2ce37fe",
};
test("Simple / Standard export: the rounds section is unchanged (03a473ff zh, en)", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  const got: Record<string, string> = {};
  for (const lang of ["zh-CN", "en"] as const)
    for (const level of ["simple", "default"] as const) {
      const w = doc(renderExport(exportOf(m, lang, level, teams), assets));
      const d = w.document;
      got[`${lang} ${level}`] = createHash("sha256").update(d.querySelector(".export-rounds")!.outerHTML).digest("hex");
      assert.equal(d.querySelectorAll(".lv-notes-appendix, .lv-note-ref, .lv-appendix").length, 0, `${lang} ${level}`);
      w.happyDOM.abort();
    }
  if (process.env.TD4B_PRINT_SHA) console.log(JSON.stringify(got));
  assert.deepEqual(got, ROUNDS_SHA);
});

// ---- 3. the App keeps the note inline -------------------------------------------------------------------------------
test("App coach view (and a static view outside the Detailed export) keeps the note inline", { skip }, () => {
  const m = byStem("03a473ff");
  const teams = levelsOf(m);
  const ok = teams.Blue as LevelsOk;
  const lt = new LevelText("zh-CN", ok.map, "Blue", sharedAgents(matchLabels(m)));
  const [, x] = [...ok.rows].find(([, x]) => coachView(lt, x.row, x.clk).some((v) => v.note))!;
  const notes = coachView(lt, x.row, x.clk).filter((v) => v.note).length;
  for (const staticMode of [false, true]) {
    const html = renderToStaticMarkup(
      createElement(ReportSnapshot, {
        lang: "zh-CN",
        matches: [m],
        children: createElement(CoachView, { lt, row: x.row, clk: x.clk, staticMode }),
      }),
    );
    assert.equal(html.split('class="lv-note"').length - 1, notes, `staticMode=${staticMode}: inline notes`);
    assert.doesNotMatch(html, /lv-note-ref/);
  }
});

// ---- 4. the page hint by level --------------------------------------------------------------------------------------
// PDF pages measured with the App's PDF code (`dc-pdf-test`, A4) after TD-4b: [rounds, Simple, Standard, Detailed]
// (counts only; `~/.vrf-coach/qa/TD-4b/export-pages.md`): the 13 zh matches and the two measured in English
const MEASURED: Record<Lang, [number, number, number, number][]> = {
  "zh-CN": [
    [13, 7, 16, 38], [15, 9, 20, 45], [16, 9, 20, 47], [17, 9, 23, 56], [17, 9, 24, 60], [18, 11, 25, 65], [19, 10, 26, 67],
    [19, 11, 25, 61], [21, 10, 27, 60], [21, 11, 25, 61], [21, 11, 27, 70], [24, 11, 33, 83], [30, 12, 39, 98],
  ],
  en: [[24, 12, 45, 90], [30, 13, 50, 113]],
};
test("export dialog: the page hint is within ±30 % of the measured pages at each level (13 zh + 2 en matches)", () => {
  assert.equal(MEASURED["zh-CN"].length, 13);
  const levels = ["simple", "default", "detailed"] as const;
  let worst = 0;
  for (const lang of ["zh-CN", "en"] as const)
    for (const [rounds, ...pages] of MEASURED[lang])
      levels.forEach((level, i) => {
        const hint = roundsPagesHint(rounds, level, lang);
        const err = Math.abs(hint - pages[i]) / pages[i];
        worst = Math.max(worst, err);
        assert.ok(err <= 0.3, `${lang} ${rounds} rounds ${level}: hint ${hint}, measured ${pages[i]}`);
      });
  console.log(`# page hint worst error ${(worst * 100).toFixed(1)} %`);
  // a map without level facts (unsupported): today's rounds section, today's estimate
  assert.equal(roundsPagesHint(24, null), Math.ceil(24 / 3) + 2);
  assert.equal(roundsPagesHint(24, null, "en"), Math.ceil(24 / 3) + 2);
});

// ---- 5. rows not cut across pages (print rules) ---------------------------------------------------------------------
test("print: a round row, a coach view item, a time point and an appendix note stay on one page", () => {
  // the TD-4b print block: its rules as [selectors, body]
  const block = printCss.slice(printCss.indexOf("/* TD-4b: a round's table row"));
  const media = block.slice(block.indexOf("@media print {") + "@media print {".length);
  const rules = [...media.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((r) => [r[1].split(",").map((x) => x.replace(/\/\*[\s\S]*?\*\//g, "").trim()), r[2]] as const);
  const has = (sel: string, decl: RegExp) => rules.some(([sels, body]) => sels.includes(`.export-document ${sel}`) && decl.test(body));
  // WebKit's native print ignores break-inside inside flex / grid: the containers are blocks on paper
  for (const sel of [".team-block", ".lv-coach > ul", ".lv-tl"]) assert.ok(has(sel, /display:\s*block/), `${sel} block`);
  for (const sel of [".print-round-row > table.rr", ".lv-coach li", ".lv-tl li", ".lv-note-entry"])
    assert.ok(has(sel, /(^|[^-])break-inside:\s*avoid/), `${sel} not cut`);
});

// Sol TD-4b review B1: an old import (no stored level facts) exports today's rounds table, so the dialog must show
// today's estimate, not the level's (03a473ff, 24 rounds, Detailed: 78 → 10); loading / failed / one team only: none.
test("TD-4b review B1: the page hint follows what the export prints (old import → today's estimate)", async () => {
  const { roundsHintLevel } = await import("../src/export-pages");
  const ok = { state: "ok" } as never;
  const st = (s: string) => ({ state: s }) as never;
  const both = (a: unknown, b: unknown) => ({ Red: a, Blue: b }) as never;
  assert.equal(roundsHintLevel(true, both(ok, ok), "detailed"), "detailed");
  for (const old of ["reimport", "unsupported"])
    assert.equal(roundsHintLevel(true, both(st(old), st("reimport")), "detailed"), null, old);
  // BT-1: `?? "detailed"` turned the old import's `null` back into the Detailed estimate (78), so this always failed
  const oldImport = roundsHintLevel(true, both(st("reimport"), st("reimport")), "detailed");
  assert.equal(oldImport, null);
  assert.equal(roundsPagesHint(24, oldImport), 10);
  for (const s of ["loading", "error"]) assert.equal(roundsHintLevel(true, both(st(s), ok), "detailed"), undefined, s);
  assert.equal(roundsHintLevel(true, both(ok, st("reimport")), "detailed"), undefined, "one team only");
  assert.equal(roundsHintLevel(false, both(ok, ok), "detailed"), null, "unsupported map");
});

test("P5-2 (TD-4b note 4): the appendix's source list is smaller than the 10 px note text, not the App's 11 px", () => {
  const rule = (sel: string) => {
    const m = printCss.match(new RegExp(`\\.export-document ${sel.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`));
    return m ? m[1] : "";
  };
  assert.match(rule(".lv-notes-appendix"), /font-size:\s*10px/);
  const src = rule(".lv-src").match(/font-size:\s*([\d.]+)em/);
  assert.ok(src && Number(src[1]) < 1, `export .lv-src font-size: ${rule(".lv-src")}`);
});
