// TA-6 phase 2 (user review 2026-12-05): the sidebar row's icon-only marks explain themselves with the App's own
// tooltip (on hover and keyboard focus, gone on leave / Escape), and the settings usage guide is closed by default.
// The real App (sidebar + settings page) runs on the development preview with the 13 fixture matches seeded, as
// `npm run dev` does; expected texts come from the i18n files, never written out here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    const out = next(url, context);
    if (/\/src\/backend\.ts$/.test(new URL(url).pathname)) {
      const src = String(out.source);
      const want = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!want.test(src)) throw Error("backend.ts: the preview switch moved; update this test");
      return { ...out, source: src.replace(want, "const preview = true ?") };
    }
    // the development build's own switches (`import.meta.env.DEV`), as under `npm run dev`
    if (/\/src\/[\w-]+\.tsx?$/.test(new URL(url).pathname) && out.source && /import\.meta\.env\.DEV\b/.test(String(out.source)))
      return { ...out, source: String(out.source).replace(/import\.meta\.env\.DEV\b/g, "true") };
    return out;
  },
});
const window = new Window({ url: "http://localhost/#/settings", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  location: window.location,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  innerWidth: 1280,
  innerHeight: 900,
  addEventListener: window.addEventListener.bind(window),
  removeEventListener: window.removeEventListener.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const IMPORTED = ["03a473ff", "1a35fead", "1c6279a5", "1ec8306c", "4a1fad2d", "56562afd", "9cf73d54", "b4bb658f",
  "bb7cd1af", "bfd96ba4", "ddbfe841", "e79d7399", "f951cd7b"];
const { default: App } = await import("../src/App");
const { fixtures } = await import("../src/preview");
const { coachSavedList } = await import("../src/coach-preview");
const { ROW_FLAGS } = await import("../src/side-marks");
const ui = (lang: string) => JSON.parse(readFileSync(new URL(`../../i18n/ui.${lang}.json`, import.meta.url), "utf8"));
const fill = (s: string, n: number) => s.replace("{{n}}", String(n));

const host = window.document.createElement("div") as unknown as HTMLElement;
window.document.body.append(host as any);
const root = createRoot(host);
const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 300 && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
async function mount(lang: string, hash: string) {
  await act(async () => root.render(createElement("div")));
  window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang, theme: "light", imported: IMPORTED, selected: {} }));
  window.location.hash = hash;
  await act(async () => root.render(createElement(App, { key: `${lang}${hash}` })));
  await until("the 13 sidebar rows", () => host.querySelectorAll(".mlist li").length === 13);
}
const tip = () => window.document.querySelector('[role="tooltip"]') as unknown as HTMLElement | null;
const fire = async (el: Element, type: string, init: Record<string, unknown> = {}) =>
  act(async () => {
    el.dispatchEvent(new (type.startsWith("key") ? window.KeyboardEvent : type.startsWith("mouse") ? window.MouseEvent : window.FocusEvent)(type, { bubbles: true, ...init }) as any);
  });

for (const lang of ["zh-CN", "en"]) {
  test(`TA-6 phase 2: every icon-only mark in the sidebar row has the App's tooltip (${lang})`, async () => {
    const t = ui(lang);
    const sep = lang === "en" ? ": " : "：";
    await mount(lang, "#/settings");
    // the saved list as the preview has it for the seeded matches
    const counts = new Map<string, number>();
    for (const row of coachSavedList()) for (const id of row.match_ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    await until("the AI marks", () => host.querySelectorAll(".ai-mark").length > 0);
    let warns = 0;
    let ais = 0;
    const seen = new Set<number>();
    for (const [id, li] of [...host.querySelectorAll(".mlist li")].entries()) {
      // every icon-only mark (role="img") is a focusable tip mark, never inside the row's button (no title tooltips)
      const marks = [...li.querySelectorAll('[role="img"]')];
      for (const mark of marks) {
        assert.ok(mark.classList.contains("tip-mark"), `row ${id}: an icon-only mark without the tooltip`);
        assert.equal(mark.getAttribute("tabindex"), "0");
        assert.ok(!mark.closest("button"), "a focusable mark inside the row's button");
        assert.ok(mark.getAttribute("aria-label"), "aria-label kept");
        assert.equal(mark.getAttribute("title"), null);
      }
      assert.equal(li.querySelectorAll("[title]").length, 0, "no native title tooltip left in the row");
      const warn = li.querySelector(".warn-mark");
      if (warn) {
        warns++;
        const flags = warn.getAttribute("data-flags")!.split(" ");
        assert.ok(flags.length && flags.every((f) => (ROW_FLAGS as readonly string[]).includes(f)));
        await fire(warn, "focusin");
        assert.ok(tip(), "the triangle's tooltip shows on focus");
        assert.equal(warn.getAttribute("aria-describedby"), tip()!.id);
        const lines = [...tip()!.querySelectorAll("[data-tip-line]")];
        assert.deepEqual(lines.map((l) => l.getAttribute("data-tip-line")), flags, "one line per flag");
        for (const l of lines) {
          const f = l.getAttribute("data-tip-line")!;
          assert.equal(l.textContent, `${t.flag[f]}${sep}${t.flag[`${f}_tip`]}`);
        }
        await fire(warn, "keydown", { key: "Escape" });
        assert.equal(tip(), null, "Escape hides it");
        await fire(warn, "focusout");
      }
      const ai = li.querySelector(".ai-mark");
      if (ai) {
        ais++;
        const n = Number(ai.getAttribute("data-ai-reports"));
        assert.ok(n > 0);
        await fire(ai, "mouseover");
        assert.ok(tip(), "the AI mark's tooltip shows on hover");
        const lines = [...tip()!.querySelectorAll("[data-tip-line]")];
        assert.deepEqual(lines.map((l) => l.getAttribute("data-tip-line")), ["count", "where"]);
        const count = fill(n === 1 ? t.nav.ai_mark_one : t.nav.ai_mark, n);
        assert.equal(lines[0].textContent, count);
        assert.equal(lines[1].textContent, t.coach.ai_mark_where);
        assert.equal(ai.getAttribute("aria-label"), count);
        seen.add(n);
        await fire(ai, "mouseout", { relatedTarget: window.document.body });
        assert.equal(tip(), null, "leaving hides it");
        await fire(ai, "focusin");
        assert.ok(tip(), "the AI mark's tooltip shows on focus");
        await fire(ai, "focusout");
        assert.equal(tip(), null, "blur hides it");
      }
    }
    // the seeded set has both kinds of marks, and the AI marks add up to the saved reports' matches
    assert.ok(warns >= 2 && ais >= 5, `marks seen: ${warns} warnings, ${ais} AI`);
    // TA-6w: both the singular and the plural sentence are on screen in the seeded set
    assert.ok(seen.has(1) && [...seen].some((n) => n > 1), `AI mark counts seen: ${[...seen]}`);
    const total = [...host.querySelectorAll(".ai-mark")].reduce((s, m) => s + Number(m.getAttribute("data-ai-reports")), 0);
    const loaded = fixtures
      .filter((f) => IMPORTED.some((stem) => f.id.startsWith(stem)))
      .reduce((s, f) => s + (counts.get(f.id) ?? counts.get(f.id.slice(0, 8)) ?? 0), 0);
    assert.equal(total, loaded, "AI mark counts = saved reports per loaded match");
  });
}

test("TA-6 phase 2: the settings usage guide is closed by default, opens on click and via a #guide link", async () => {
  await mount("en", "#/settings");
  const guide = () => host.querySelector("#guide")!;
  const toggle = () => guide().querySelector<HTMLElement>("button[aria-expanded]")!;
  const body = () => guide().querySelector("#settings-guide-body")!;
  await until("the guide", () => !!host.querySelector("#guide button[aria-expanded]"));
  assert.equal(toggle().getAttribute("aria-expanded"), "false");
  assert.equal(toggle().getAttribute("aria-controls"), body().id);
  assert.ok(body().hasAttribute("hidden"), "closed by default");
  await act(async () => toggle().click());
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.ok(!body().hasAttribute("hidden"), "opens on click");
  assert.ok(body().querySelectorAll("[data-guide]").length >= 8);
  await act(async () => toggle().click());
  assert.ok(body().hasAttribute("hidden"), "closes again");
  // a link to #/settings#guide lands on it open
  await mount("zh-CN", "#/settings#guide");
  await until("the guide", () => !!host.querySelector("#guide button[aria-expanded]"));
  assert.equal(toggle().getAttribute("aria-expanded"), "true");
  assert.ok(!body().hasAttribute("hidden"), "#guide opens it");
  await act(async () => root.unmount());
});
