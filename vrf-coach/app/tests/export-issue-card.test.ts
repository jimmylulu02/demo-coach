// P5-5 (user 2026-12-13, option 1): the AI report issue card in the export. The figure is the app's compact cells; the
// HTML on screen gets the app's layout B; on paper the figure goes under the full-width text, and the card body is a
// plain block, so WebKit's print keeps the figure whole instead of drawing it over the evidence on the next page (the
// overlap in 06-three-en, 07-three-zh, 08-five-zh before P5-5). The PDF measurements are in the P5-5 result.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";

Object.assign(globalThis, {
  location: { search: "" },
  localStorage: { getItem: () => JSON.stringify({}) },
});
const { coachFixtures } = await import("../src/coach-fixtures");
const { coachSavedOpen } = await import("../src/coach-preview");
const { renderCoachExport, exportStyles } = await import("../src/export-render");

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const app = read("../src/styles.css");
const print = read("../src/export-print.css");
const css = exportStyles(read("../../design/tokens.css"), app, print, []);

/** The body of the first `selector {…}` block at or after `from` in `src` (any nesting). */
function block(src: string, selector: string, from = 0): string {
  const at = src.indexOf(selector + " {", from);
  assert.ok(at >= 0, `no rule ${selector}`);
  let depth = 0;
  for (let i = src.indexOf("{", at); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(src.indexOf("{", at) + 1, i);
  }
  throw Error(`unclosed ${selector}`);
}
const p55 = print.indexOf("P5-5 (user 2026-12-13, option 1)");
/** Every `@media print` block of the export stylesheet, joined. */
const printRules = (() => {
  const out: string[] = [];
  for (let at = print.indexOf("@media print"); at >= 0; at = print.indexOf("@media print", at + 1)) out.push(block(print, "@media print", at));
  return out.join("\n");
})();

function exported(id: string) {
  const r = coachSavedOpen(id);
  assert.equal(r.status, "ready", id);
  const html = renderCoachExport((r as { result: Parameters<typeof renderCoachExport>[0] }).result, { css: "", portraits: {}, icon: "" });
  const w = new Window();
  w.document.body.innerHTML = html.slice(html.indexOf("<main>"), html.lastIndexOf("</main>") + 7);
  return w.document;
}

test("P5-5: the export's issue card figure is the app's cells (plain spans, every round, legend), not the fixed SVG", () => {
  let strips = 0;
  for (const id of Object.keys(coachFixtures)) {
    const doc = exported(id);
    for (const card of doc.querySelectorAll(".coach-issue")) {
      const grid = card.querySelector(".coach-grid")!;
      assert.ok(grid, `${id}: figure`);
      assert.equal(grid.querySelector("svg"), null, `${id}: no SVG grid in the AI card`);
      for (const group of grid.querySelectorAll(".rstrip-group")) {
        const cells = [...group.querySelectorAll(".rstrip-cells > .rcell")];
        assert.ok(cells.length > 0, `${id}: cells`);
        // each round once, in order; no controls; each names itself (as the SVG's label did)
        assert.deepEqual(cells.map((c) => Number(c.getAttribute("data-round"))), cells.map((_, i) => i + 1), `${id}: rounds`);
        for (const c of cells) {
          assert.equal(c.tagName, "SPAN");
          assert.equal(c.getAttribute("role"), "img");
          assert.ok(c.getAttribute("aria-label"), `${id}: label`);
          // hovering names the round too, like the not-applicable cells and the app's buttons (P5-5 review)
          assert.equal(c.getAttribute("title"), c.getAttribute("aria-label"), `${id}: hover label`);
          assert.equal(c.querySelector("b")?.textContent, c.getAttribute("data-round"));
          if (!c.classList.contains("na")) {
            assert.ok(c.classList.contains("won-ally") || c.classList.contains("won-enemy"), `${id}: winner bar`);
            assert.ok(c.querySelector("small"), `${id}: site tag slot`);
          }
        }
        strips++;
      }
      if (grid.querySelector(".rstrip")) assert.ok(grid.querySelector(".rstrip-legend"), `${id}: legend`);
    }
    assert.equal(doc.querySelectorAll("button, .coach-grid svg").length, 0, id);
  }
  assert.ok(strips >= 40, `strips checked: ${strips}`);
});

test("P5-5: the team section's static strip keeps its SVG (only the AI report export changed)", () => {
  const components = read("../src/components.tsx");
  assert.match(components, /if \(staticMode && !htmlCells\) \{\n\s+const perRow = 14;/);
  assert.match(read("../src/coach-report.tsx"), /staticMode=\{!controls\}\n\s+htmlCells\n/);
  assert.doesNotMatch(read("../src/teamwork.tsx"), /htmlCells/);
});

test("P5-5: compact cells everywhere in the export; layout B on screen; the card body a size container on screen only", () => {
  assert.ok(p55 > 0, "the P5-5 block");
  const own = print.slice(p55);
  assert.match(block(own, "@media screen"), /\.export-document \.coach-issue-body \{\s*container-type: inline-size;\s*\}/);
  assert.doesNotMatch(printRules, /container-type/, "no size container on paper: B's rules never apply in print");
  assert.match(block(own, ".export-document .coach-grid .rcell"), /width: 26px;\s*height: 32px;/);
  assert.match(block(own, ".export-document .coach-grid .rcell b"), /font-size: 11px;/);
  assert.match(block(own, ".export-document .coach-grid .rcell small"), /font-size: 9px;/);
  assert.match(block(own, ".export-document .coach-grid .rstrip-cells"), /gap: 3px;/);
  // the floor: no smaller than the app's B at 1024 px
  const b = block(app, "@container (min-width: 680px)", app.indexOf("P5-4 issue card layout B"));
  assert.match(b, /\.coach-grid \.rcell \{ width: 26px; height: 32px; \}/);
  assert.match(b, /\.coach-grid \.rcell b \{ font-size: 11px; \}/);
  assert.match(b, /\.coach-grid \.rcell small \{ font-size: 9px; min-height: 10px; \}/);
  // the export keeps the app's B rules (they sit outside the screen-only chrome exportStyles drops)
  assert.ok(css.includes("P5-4 issue card layout B") && css.includes(b), "layout B reaches the export stylesheet");
  assert.ok(css.indexOf("P5-5 (user 2026-12-13, option 1)") > css.indexOf("P5-4 issue card layout B"), "export rules after the app's");
});

test("P5-5: on paper the card body and text column are plain blocks and the figure sits under the text (fails on the pre-P5-5 overlap)", () => {
  // WebKit's print ignores break-inside inside a flex / grid container: with the flex card body the figure of a
  // multi-match card was drawn over the evidence on the next page
  assert.match(printRules, /\.export-document \.coach-issue-body \{\s*display: block;\s*\}/);
  assert.match(printRules, /\.export-document \.coach-issue-body > \* \+ \* \{\s*margin-top: 16px;\s*\}/);
  assert.match(printRules, /\.export-document \.coach-copy \{\s*display: block;\s*\}/);
  assert.match(printRules, /\.export-document \.coach-copy > \* \+ \* \{\s*margin-top: 12px;\s*\}/);
  // the figure is still kept whole; a card may still continue on the next page
  assert.match(css, /\.export-document \.coach-issue \{ break-inside: auto; \}/);
  assert.match(css, /\.export-document \.coach-grid \{ break-inside: avoid; \}/);
  // two or more matches: two match columns across the full width (9 cells a row each at 630 px); legend across both
  assert.match(printRules, /\.export-document \.coach-grid > \.rstrip:has\(> \.rstrip-group \+ \.rstrip-group\) \{\s*display: grid;\s*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);\s*gap: 10px 14px;\s*\}/);
  assert.match(printRules, /\.export-document \.coach-grid > \.rstrip > \.rstrip-legend \{\s*grid-column: 1 \/ -1;\s*\}/);
  assert.match(printRules, /\.export-document \.coach-grid > \.rstrip \{\s*padding-inline: 0;\s*\}/);
  assert.doesNotMatch(printRules, /sticky/, "nothing sticks on paper");
  // an evidence line is not cut by a page break (P5-5 review)
  assert.match(css, /\.export-document \.coach-evidence li \{\s*break-inside: avoid;/);
});

test("P5-5 review: a cell's number and site tag keep the cell's tight leading, so the tag clears the win bar in zh and en", () => {
  // tokens.css gives every element a language leading (:lang(zh) 1.7, :lang(en) 1.5); without their own line-height the
  // number and tag of a 32 px export cell took 34 px (zh) / 30 px (en) of a 25 px box and the tag sat on the 4 px bar
  assert.match(read("../../design/tokens.css"), /:lang\(zh\) \{ line-height: var\(--dc-leading-cjk\); \}/);
  assert.match(block(app, ".rcell b"), /line-height: 1\.15;/);
  assert.match(block(app, ".rcell small"), /line-height: 1\.15;/);
  for (const sel of [".export-document .coach-grid .rcell b", ".export-document .coach-grid .rcell small"])
    assert.doesNotMatch(block(print, sel), /line-height/, `${sel} keeps the app's leading`);
  // the boxes fit: height - 2 × 1.5 px border - 4 px bar padding (export 26 × 32, app 34 × 42)
  assert.ok(11 * 1.15 + Math.max(9 * 1.15, 10) <= 32 - 3 - 4);
  assert.ok(13 * 1.15 + Math.max(10 * 1.15, 12) <= 42 - 3 - 4);
});
