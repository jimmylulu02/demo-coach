// P5-3: the P5-2 proposals the user chose (2 folded picker, 3 no empty evidence dropdown) and Neon's suggestions
// 3 (newest-first order has a test) and 4 (the cache-row label test reads settings.tsx).
import "./system-zh"; // P6-1d: static renders without saved settings start in Chinese (pins the system language)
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
Object.assign(globalThis, { location: { search: "" }, localStorage: { getItem: () => null, setItem: () => {} } });
const { ReportSnapshot, Provider } = await import("../src/state");
const { FindingCard } = await import("../src/components");
const { MergedPicker, newestFirst } = await import("../src/pages");
const { fixtures, combinedFixture } = await import("../src/preview");
const { text } = await import("../src/i18n");
import type { MatchFixture, Ranking } from "../src/types";

const src = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
const snap = (child: ReturnType<typeof createElement>, lang: "zh-CN" | "en" = "zh-CN", matches: MatchFixture[] = []) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(ReportSnapshot, { lang, matches, me: undefined, children: child })),
  );

// The picker reads the live model (mePlayer), so it renders under the App's Provider (static render: zh defaults).
const live = (child: ReturnType<typeof createElement>) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(Provider, null, child)));
test("P5-3 item 2: the combined report's merged picker starts folded, with a 'choose' button; a chosen set says 'change'", () => {
  const combined = src("pages.tsx").slice(src("pages.tsx").indexOf("function CombinedReport("));
  assert.match(combined, /<MergedPicker startOpen=\{false\} \/>/, "the combined report folds the picker");
  const folded = live(createElement(MergedPicker, { startOpen: false, options: fixtures }));
  assert.doesNotMatch(folded, /class="ta-picks"/, "no rows while folded");
  assert.ok(folded.includes(`aria-expanded="false"`) && folded.includes(`>${text("zh-CN", "combined.pick_open")}</button>`), folded);
  const chosen = live(
    createElement(MergedPicker, { startOpen: false, initial: [fixtures[0].id, fixtures[1].id], options: fixtures }),
  );
  assert.ok(chosen.includes(`>${text("zh-CN", "combined.pick_change")}</button>`), "a chosen set keeps 换几场");
  assert.equal(text("zh-CN", "combined.pick_open"), "选几场");
  assert.equal(text("en", "combined.pick_open"), "Choose matches");
});

test("P5-3 item 3: a card with 0 moments has no evidence dropdown, it says there is none in place", () => {
  // P5-4 (Neon P5-3 suggestion 3): the single-match and the combined cards are counted apart, and the hover title is
  // checked on each 0-moment line
  const zero = { single: 0, combined: 0 };
  const some = { single: 0, combined: 0 };
  const rankings: { ranking: Ranking; m?: MatchFixture; ally: string; kind: "single" | "combined" }[] = [
    { ranking: combinedFixture as Ranking, ally: "Blue", kind: "combined" },
    ...fixtures
      .slice(0, 4)
      .flatMap((m) => m.players.map((p) => ({ ranking: m.ranking[p.key], m, ally: p.team, kind: "single" as const }))),
  ];
  for (const { ranking, m, ally, kind } of rankings)
    for (const f of ranking.ranked.filter((f) => f.kind !== "strength")) {
      const n = ranking.examples.filter((e) => e.family === f.family).length;
      for (const lang of ["zh-CN", "en"] as const) {
        const html = snap(createElement(FindingCard, { f, ranking, m, ally }), lang, m ? [m] : fixtures);
        const button = text(lang, "report.evidence_count", { n: 0 });
        if (n === 0) {
          const line = html.match(/<span class="ev-none"[^>]*>[^<]*<\/span>/)?.[0] ?? "";
          assert.ok(line.includes('data-evidence="none"'), `${kind} ${f.family}: the static line`);
          assert.ok(line.includes(`title="${text(lang, "report.evidence_none")}"`), `${kind} ${f.family}: hover ${line}`);
          assert.ok(line.endsWith(`>${text(lang, "report.evidence_zero")}</span>`), `${kind} ${f.family}: ${line}`);
          assert.ok(!html.includes(button), `${kind} ${f.family}: no "${button}" button`);
        } else {
          assert.ok(!html.includes('data-evidence="none"'));
          assert.ok(html.includes(text(lang, "report.evidence_count", { n: Math.min(n, 5) })), `${f.family}: the dropdown`);
        }
      }
      if (n === 0) zero[kind]++;
      else some[kind]++;
    }
  for (const kind of ["single", "combined"] as const)
    assert.ok(zero[kind] >= 1 && some[kind] >= 1, `${kind}: both cases met (0: ${zero[kind]}, >0: ${some[kind]})`);
  // the hover line no longer says "whole match" (it is also used on the combined report)
  assert.doesNotMatch(text("zh-CN", "report.evidence_none"), /整场/);
  assert.doesNotMatch(text("en", "report.evidence_none"), /whole match/);
});

test("P5-3 (Neon suggestion 3): newest first, for the picker, the 计入的比赛 table and the accounts' lists", () => {
  const m = (id: string, at: string) => ({ id, match: { started_at: at } }) as unknown as MatchFixture;
  const shuffled = [m("b", "2026-10-02T10:00:00Z"), m("c", "2026-10-03T09:00:00Z"), m("a", "2026-10-01T23:00:00Z"),
    m("d", "2026-10-03T21:00:00Z")];
  assert.deepEqual(newestFirst(shuffled).map((x) => x.id), ["d", "c", "b", "a"]);
  assert.deepEqual(shuffled.map((x) => x.id), ["b", "c", "a", "d"], "the input is not changed");
  // the 13 local matches are in import order in the preview; the helper orders them by start time
  const order = newestFirst(fixtures).map((f) => f.match.started_at);
  assert.deepEqual(order, [...order].sort().reverse());
  const pages = src("pages.tsx");
  const combined = pages.slice(pages.indexOf("function CombinedReport("), pages.indexOf("function CombinedReport(") + 900);
  assert.match(combined, /const eligible = newestFirst\(matches\.filter\(\(m\) => mePlayer\(m\)\)\);/);
  assert.match(combined, /for \(const m of newestFirst\(matches\)\)/);
  const picker = pages.slice(pages.indexOf("export function MergedPicker("), pages.indexOf("export function MergedPicker(") + 900);
  assert.match(picker, /const list = newestFirst\(matches\.filter\(\(m\) => mePlayer\(m\)\)\);/);
});

test("P5-3 (Neon suggestion 4): the settings cache row is labelled settings.cache_location, not the heading again", () => {
  const s = src("settings.tsx");
  const start = s.indexOf('<h2>{t("settings.cache")}</h2>');
  assert.ok(start > 0, "the cache section heading");
  const section = s.slice(start, s.indexOf("</section>", start));
  const labels = [...section.matchAll(/row\(\s*"([\w.]+)"/g)].map((r) => r[1]);
  assert.ok(labels.includes("settings.cache_location"), `row labels: ${labels.join(", ")}`);
  assert.ok(!labels.includes("settings.cache"), "no row repeats the section heading");
});
