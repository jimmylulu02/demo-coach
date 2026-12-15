// P5-3 (P5-2 proposal 1): a saved AI report stores map names in the report's language. The app's own chrome around it
// (saved list, report header chip, confirm dialog) shows them in the UI language; the report body keeps its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    return next(url, context);
  },
});
Object.assign(globalThis, { location: { search: "" }, localStorage: { getItem: () => null } });
const { MAP_NAMES, mapName, mapList } = await import("../src/format");
const { coachFixtures } = await import("../src/coach-fixtures");
const { CoachReportHeader, CoachReportBody } = await import("../src/coach-report");
const { SavedList } = await import("../src/coach");
const { ReportSnapshot } = await import("../src/state");
import type { CoachResult, CoachSavedSummary } from "../src/types";

test("P5-3: MAP_NAMES equals pipeline/ref/maps.csv (name_en, name_zh)", () => {
  const rows = readFileSync(new URL("../../pipeline/ref/maps.csv", import.meta.url), "utf8").trim().split("\n").slice(1);
  const pairs = [...new Set(rows.map((r) => r.split(",").slice(2, 4).join("\t")))].map((p) => p.split("\t"));
  assert.deepEqual(MAP_NAMES.map(([en, zh]) => [en, zh]), pairs);
});

test("P5-3: mapName turns either language into the UI language; an unknown name stays as written", () => {
  assert.equal(mapName("莲华古城", "en"), "Lotus");
  assert.equal(mapName("Lotus", "zh-CN"), "莲华古城");
  assert.equal(mapName("Lotus", "en"), "Lotus");
  assert.equal(mapName("裂变峡谷", "zh-CN"), "裂变峡谷");
  assert.equal(mapName("Somewhere New", "zh-CN"), "Somewhere New");
  assert.equal(mapList(["霓虹町", "Haven"], "en"), "Split, Haven");
  assert.equal(mapList(["Split", "隐世修所"], "zh-CN"), "霓虹町、隐世修所");
});

const result = (id: string) => {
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
  } as CoachResult;
};
const inUi = (lang: "zh-CN" | "en", child: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(ReportSnapshot, { lang, matches: [], children: child })),
  );
const HAN = /[一-鿿]/;

test("P5-3: the report header chip names a zh report's maps in an en UI, and an en report's maps in a zh UI", () => {
  for (const [id, ui] of [["08-five-zh", "en"], ["06-three-en", "zh-CN"]] as const) {
    const r = result(id);
    const stored = r.input.matches.map((m) => m.map);
    const html = inUi(ui, createElement(CoachReportHeader, { result: r, children: null }));
    const want = mapList(stored, ui);
    assert.ok(html.includes(want), `${id} in ${ui}: ${want}`);
    for (const name of stored) if (mapName(name, ui) !== name) assert.ok(!html.includes(name), `${id}: stored "${name}" shown`);
  }
  // en UI, zh report: the chip has no Chinese map name left
  const chip = inUi("en", createElement(CoachReportHeader, { result: result("08-five-zh"), children: null }));
  for (const [, zh] of MAP_NAMES) assert.ok(!chip.includes(zh), zh);
});

test("P5-3: the report body keeps the report's own language for map names (as the export does)", () => {
  const r = result("08-five-zh");
  const controls = { canReplay: () => true, replay: () => {}, canReview: () => false, review: () => {}, localRoute: "/x" };
  const html = inUi("en", createElement(CoachReportBody, { result: r, controls }));
  const zhMap = r.input.matches.find((m) => HAN.test(m.map))!.map;
  assert.ok(html.includes(zhMap), "the body still shows the report-language map name");
});

test("P5-3: the saved list shows each row's maps in the UI language", () => {
  const row = (maps: string[]): CoachSavedSummary => ({
    id: maps.join("-"),
    maps,
    matches: maps.length,
    created_at: 1795032000,
    config: { language: "zh-CN", provider: "anthropic", model: "claude-sonnet-5-5" },
    matches_selection: false,
    contract: "2.1",
    match_ids: [],
  });
  const saved = [row(["莲华古城", "裂变峡谷"]), row(["Split"])];
  const list = (lang: "zh-CN" | "en") =>
    inUi(lang, createElement(SavedList, { saved, open: () => {}, remove: () => {}, busy: false, title: "coach.saved", group: "all" }));
  const en = list("en");
  assert.ok(en.includes("Lotus, Fracture") && en.includes(">Split<"), en);
  assert.ok(!HAN.test(en.match(/class="coach-saved-maps"[^>]*>([^<]*)</g)!.join("")), "no Chinese map name in the en list");
  const zh = list("zh-CN");
  assert.ok(zh.includes("莲华古城、裂变峡谷") && zh.includes(">霓虹町<"), zh);
});

test("P5-3: the confirm dialog's selection line goes through mapList in the UI language", () => {
  const src = readFileSync(new URL("../src/coach.tsx", import.meta.url), "utf8");
  assert.match(src, /maps: mapList\(\s*summary\.matches\.map\(\(m\) => m\.map\),\s*settings\.lang,?\s*\)/);
  // no other place joins saved-report map names by hand
  assert.doesNotMatch(src, /\.map\(\(m\) => m\.map\)\s*\.join/);
  assert.doesNotMatch(readFileSync(new URL("../src/coach-report.tsx", import.meta.url), "utf8"), /\.map\(\(m\) => m\.map\)\s*\.join/);
});
