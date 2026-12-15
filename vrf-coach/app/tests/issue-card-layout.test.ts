// P5-4: the AI report issue card in layout B (user 2026-12-13) and the P5-3 Neon suggestions 1, 2 and 4
// (suggestion 3, the 0-moment cards split by single / combined with their hover title, is in polish-followups.test.ts).
// Layout B is CSS; the browser check of its sizes is in the P5-4 result (card 1 of 08-five-zh 1625 → 1037 px).
import "./system-zh"; // P6-1d: static renders without saved settings start in Chinese (pins the system language)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Window } from "happy-dom";
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    const out = next(url, context);
    if (/\/src\/backend\.ts$/.test(new URL(url).pathname)) {
      // as merged-links.test.ts: the App's model runs on the development preview's stand-in
      const src = String(out.source);
      const want = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!want.test(src)) throw Error("backend.ts: the preview switch moved; update this test");
      return { ...out, source: src.replace(want, "const preview = true ?") };
    }
    return out;
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const { Provider } = await import("../src/state");
const { fixtures } = await import("../src/preview");
const { MergedPicker } = await import("../src/pages");
const { text } = await import("../src/i18n");

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
/** The body of the first `selector {…}` block at or after `from` (one level of nesting). */
function block(selector: string, from = 0): string {
  const at = css.indexOf(selector + " {", from);
  assert.ok(at >= 0, `no rule ${selector}`);
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", at) + 1, i);
  }
  throw Error(`unclosed ${selector}`);
}

test("P5-4 layout B: from 720 px with room for both, the text starts at the top and the figure is a compact sticky two-column block", () => {
  // the card body is the size container in the app here; the export makes it one on screen only (P5-5,
  // export-issue-card.test.ts), so this rule leaves the export alone
  assert.match(css, /body:not\(\.export-document\) \.coach-issue-body \{ container-type: inline-size; \}/);
  const wide = block("@media (min-width: 720px)", css.indexOf("P5-4 issue card layout B"));
  const room = block("@container (min-width: 680px)", css.indexOf("P5-4 issue card layout B"));
  assert.ok(wide.includes(room), "the container query sits inside the 720 px media query");
  const rule = (sel: string) => {
    const m = room.match(new RegExp(sel.replace(/[.>*+?^${}()|[\]\\]/g, "\\$&") + " \\{([^}]*)\\}"));
    assert.ok(m, `no ${sel} in layout B`);
    return m[1];
  };
  // the text column: top-aligned, no stretched gaps between its sections; the figure stays in view while it scrolls
  assert.match(rule(".coach-issue-body > .coach-copy"), /align-self: flex-start; align-content: start;/);
  assert.match(rule(".coach-issue-body > .coach-grid"), /align-self: flex-start; position: sticky; top: 16px;/);
  // smaller cells
  assert.match(rule(".coach-grid .rcell"), /width: 26px; height: 32px;/);
  assert.match(rule(".coach-grid .rstrip-cells"), /gap: 3px;/);
  // two or more matches: a 330–380 px figure with the matches in two columns (the legend across both); one match or
  // the composition list keeps the figure width, so the text column is not narrowed
  const many = ":has(> .rstrip > .rstrip-group + .rstrip-group)";
  assert.match(rule(`.coach-issue-body${many.replace("> .rstrip", "> .coach-grid > .rstrip")} > .coach-copy`), /^ flex: 1 1 0; $/);
  assert.match(rule(`.coach-issue-body > .coach-grid${many}`), /^ flex: 0 0 clamp\(330px, 34cqi, 380px\); $/);
  const strip = rule(".coach-grid > .rstrip:has(> .rstrip-group + .rstrip-group)");
  assert.match(strip, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  // 5 cells a row in each column down to the 330 px figure: 2 × (5 × 26 + 4 × 3) + 14 = 298 px of strip
  assert.match(strip, /gap: 10px 14px; padding-inline: clamp\(0px, \(100% - 298px\) \/ 2, 16px\);/);
  assert.match(rule(".coach-grid > .rstrip > .rstrip-legend"), /grid-column: 1 \/ -1;/);
  assert.doesNotMatch(rule(".coach-issue-body > .coach-copy"), /flex:/, "the text column's flex changes only with two or more matches");
  assert.doesNotMatch(rule(".coach-issue-body > .coach-grid"), /flex:/, "so does the figure's");
  // below 720 px the single column stays
  assert.match(block("@media (max-width: 719px)", css.indexOf(".coach-frame .main { padding: 12px; }") - 400), /\.coach-issue-body \{ display: grid; grid-template-columns: minmax\(0, 1fr\); \}/);
});

test("P5-4 (Neon P5-3 suggestion 2): the merged picker rows never run wider than the card", () => {
  assert.match(block(".ta-picks"), /grid-template-columns: repeat\(auto-fill, minmax\(min\(340px, 100%\), 1fr\)\);/);
});

test("P5-4 (Neon P5-3 suggestion 1): the 0-moment lines do not promise a replay (evidence rows cannot open one)", () => {
  const components = readFileSync(new URL("../src/components.tsx", import.meta.url), "utf8");
  const evidence = components.slice(components.indexOf("function Evidence("), components.indexOf("export function TrendChart("));
  assert.ok(evidence.length > 0 && !/onClick|<button|<a /.test(evidence), "the evidence rows are plain text");
  for (const key of ["report.evidence_zero", "report.evidence_none"]) {
    assert.doesNotMatch(text("zh-CN", key), /回放/, key);
    assert.doesNotMatch(text("en", key), /replay/i, key);
  }
  assert.equal(text("zh-CN", "report.evidence_zero"), "没有可单独指出的时刻");
  assert.equal(text("en", "report.evidence_zero"), "No single moment to point to");
  assert.equal(text("zh-CN", "report.evidence_none"), "这一项来自统计数字，没有可以单独指出的时刻。");
  assert.equal(text("en", "report.evidence_none"), "This comes from the stats; there is no single moment to point to.");
});

test("P5-4 (Neon P5-3 suggestion 4): the folded picker button names the panel it opens (aria-controls)", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  try {
    await act(async () =>
      root.render(
        createElement(MemoryRouter, null,
          createElement(Provider, null, createElement(MergedPicker, { startOpen: false, options: fixtures }))),
      ),
    );
    const button = () => host.querySelector<HTMLButtonElement>(".ta-pick .ta-head button")!;
    assert.ok(button(), "the folded button");
    assert.equal(button().textContent, text("zh-CN", "combined.pick_open"));
    assert.equal(button().getAttribute("aria-expanded"), "false");
    assert.equal(button().getAttribute("aria-controls"), null, "folded: no panel to point to");
    await act(async () => button().click());
    assert.equal(button().getAttribute("aria-expanded"), "true");
    const id = button().getAttribute("aria-controls");
    assert.ok(id, "open: aria-controls");
    const panel = document.getElementById(id!);
    assert.ok(panel && host.contains(panel), `the panel #${id}`);
    assert.ok(panel!.querySelector(".ta-picks") && panel!.querySelector(".ta-pick-foot"), "the panel holds the rows and the foot");
    // the wrapper keeps the 10 px gap the parts had as children of .ta
    assert.match(css, /\.ta-pick-panel \{ display: grid; gap: 10px; min-width: 0; \}/);
    await act(async () => button().click());
    assert.equal(button().getAttribute("aria-controls"), null, "folded again");
    assert.equal(host.querySelector(".ta-picks"), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
