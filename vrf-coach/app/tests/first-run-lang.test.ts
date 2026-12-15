// P6-1d (user decision 2026-12-14): the first run follows the system language, in the app itself: with no saved
// language the app opens and saves Chinese on a Chinese system and English otherwise; a saved choice wins.
// The webview's navigator is replaced per mount (the preview backend keeps settings in localStorage).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    if (/\?raw$/.test(url) || /\.(css|svg|woff2|png)(\?inline)?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    const out = next(url, context);
    // as update-check.test.ts: the development preview's synthetic backend, no desktop app
    if (/\/src\/backend\.ts$/.test(new URL(url).pathname)) {
      const src = String(out.source);
      const want = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!want.test(src)) throw Error("backend.ts: the preview switch moved; update this test");
      return { ...out, source: src.replace(want, "const preview = true ?") };
    }
    if (/\/src\/[\w-]+\.tsx?$/.test(new URL(url).pathname) && out.source && /import\.meta\.env\.DEV\b/.test(String(out.source)))
      return { ...out, source: String(out.source).replace(/import\.meta\.env\.DEV\b/g, "true") };
    return out;
  },
});
const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const pkg = JSON.parse(read("app/package.json"));
const window = new Window({ url: "http://localhost/#/import", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  location: window.location,
  history: window.history,
  HTMLElement: window.HTMLElement,
  Event: window.Event,
  CustomEvent: window.CustomEvent,
  localStorage: window.localStorage,
  innerWidth: 1280,
  innerHeight: 900,
  addEventListener: window.addEventListener.bind(window),
  removeEventListener: window.removeEventListener.bind(window),
  getComputedStyle: window.getComputedStyle.bind(window),
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  __DC_APP_VERSION__: pkg.version,
});
let languages: string[] = ["zh-CN"];
Object.defineProperties(globalThis.navigator, {
  languages: { configurable: true, get: () => languages },
  language: { configurable: true, get: () => languages[0] ?? "" },
});
const { default: App } = await import("../src/App");
const ui = { en: JSON.parse(read("i18n/ui.en.json")), "zh-CN": JSON.parse(read("i18n/ui.zh-CN.json")) };
const until = async (what: string, ok: () => boolean, tries = 300) => {
  for (let i = 0; i < tries && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
const saved = () => JSON.parse(window.localStorage.getItem("demo-coach-settings") || "{}");

// One mount: the system languages, the settings file before start (undefined: none), the language the app must use.
async function start(system: string[], before: Record<string, unknown> | undefined, want: "en" | "zh-CN") {
  languages = system;
  window.localStorage.clear();
  if (before) window.localStorage.setItem("demo-coach-settings", JSON.stringify(before));
  const host = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(host as any);
  const appRoot = createRoot(host);
  try {
    await act(async () => appRoot.render(createElement(App)));
    await until("the app", () => !!host.querySelector(".side"));
    await until(`saved ${want}`, () => saved().lang === want);
    // the sidebar switch offers the other language; the page language follows
    const toggle = [...host.querySelectorAll(".side-foot button")].map((b) => b.textContent);
    assert.deepEqual(toggle, [ui[want].scaffold.lang_switch], JSON.stringify({ system, before }));
    assert.equal(window.document.documentElement.lang, want);
  } finally {
    await act(async () => appRoot.unmount());
    host.remove();
  }
}

test("no saved language: Chinese systems start (and save) in Chinese, others in English", async () => {
  await start(["zh-TW"], undefined, "zh-CN");
  await start(["zh-Hans-CN", "en-US"], undefined, "zh-CN");
  await start(["en-US"], undefined, "en");
  await start(["de-DE", "zh-CN"], undefined, "en");
  await start([], undefined, "en");
  // a settings file without the field (written by an older build) is a first run for the language
  await start(["zh-CN"], { theme: "dark", imported: [], selected: {} }, "zh-CN");
  await start(["en-GB"], { theme: "dark", imported: [], selected: {} }, "en");
});

test("a saved language always wins over the system", async () => {
  await start(["zh-CN"], { lang: "en", imported: [], selected: {} }, "en");
  await start(["en-US"], { lang: "zh-CN", imported: [], selected: {} }, "zh-CN");
});
