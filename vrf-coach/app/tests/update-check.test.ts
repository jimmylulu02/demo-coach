// P6-1a (the user's decision of 2026-12-13): updates are checked only when the player presses "Check for updates" in
// Settings → About, never at start-up, on a timer or anywhere else; a new version is installed only after "Install and
// restart". Checked twice: on the real App (development preview with `?updatePreview=`, as provider-labels.test.ts)
// — no check while starting or visiting every page, exactly one per press, every state in zh and en — and in the
// source: the button's handler is the only caller of `checkForUpdate`, `update_check` is invoked only there and only
// the command calls the plugin's `check()`; the plugin's JavaScript API is neither installed nor permitted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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
    if (/\/src\/[\w-]+\.tsx?$/.test(new URL(url).pathname) && out.source && /import\.meta\.env\.DEV\b/.test(String(out.source)))
      return { ...out, source: String(out.source).replace(/import\.meta\.env\.DEV\b/g, "true") };
    return out;
  },
});
const root = new URL("../../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");
const pkg = JSON.parse(read("app/package.json"));
const window = new Window({
  url: "http://localhost/?updatePreview=available#/import",
  settings: { enableImageFileLoading: false },
});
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
  // what vite.config.ts defines from package.json
  __DC_APP_VERSION__: pkg.version,
});
const IMPORTED = ["03a473ff", "1a35fead", "1c6279a5", "1ec8306c", "4a1fad2d", "56562afd", "9cf73d54", "b4bb658f",
  "bb7cd1af", "bfd96ba4", "ddbfe841", "e79d7399", "f951cd7b"];
window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang: "en", theme: "light", imported: IMPORTED, selected: {} }));
const { default: App } = await import("../src/App");
const { calls } = await import("../src/update-preview");
const ui = {
  en: JSON.parse(read("i18n/ui.en.json")),
  "zh-CN": JSON.parse(read("i18n/ui.zh-CN.json")),
};
type Lang = keyof typeof ui;

const host = window.document.createElement("div") as unknown as HTMLElement;
window.document.body.append(host as any);
const appRoot = createRoot(host);
const until = async (what: string, ok: () => boolean, tries = 400) => {
  for (let i = 0; i < tries && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
const settle = () => act(async () => new Promise((r) => setTimeout(r, 200)));
const click = async (el: Element | null | undefined) => {
  assert.ok(el, "nothing to click");
  await act(async () => (el as HTMLElement).click());
};
const go = async (path: string) =>
  act(async () => {
    window.history.pushState(null, "", path);
    window.dispatchEvent(new window.PopStateEvent("popstate") as any);
  });
// Leave Settings first, so the About card starts fresh with the new `?updatePreview=` mode.
const openSettings = async (mode?: string) => {
  const query = mode ? `?updatePreview=${mode}` : "";
  await go(`/${query}#/import`);
  await settle();
  await go(`/${query}#/settings`);
};
const card = () => host.querySelector(".update-check") as HTMLElement | null;
const button = (text: string) => [...(card()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === text);
const langButton = (lang: Lang) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === (lang === "en" ? "English" : "中文"));
const fill = (s: string, v: Record<string, string>) => s.replace(/\{\{(\w+)\}\}/g, (_, k) => v[k]);

test("starting the app and visiting every page never checks for updates", async () => {
  await act(async () => appRoot.render(createElement(App)));
  await until("the import page", () => !!host.querySelector(".side button.nav"));
  for (const path of [
    "/?updatePreview=available#/import",
    `/?updatePreview=available#/match/${IMPORTED[0]}/scoreboard`,
    `/?updatePreview=available#/match/${IMPORTED[0]}/report`,
    "/?updatePreview=available#/combined",
    "/?updatePreview=available#/coach",
    "/?updatePreview=available#/settings",
    "/?updatePreview=available#/settings#ai",
  ]) {
    await go(path);
    await settle();
  }
  await until("the About card", () => !!card());
  await settle();
  await settle();
  assert.equal(calls.check, 0, "no check without the button");
  assert.equal(calls.install, 0);
});

test("each press checks once; a new version shows its notes, Install and restart, Not now; nothing installs before the confirm", async () => {
  for (const lang of ["en", "zh-CN"] as const) {
    const t = ui[lang].update;
    await openSettings("available");
    await until("Settings", () => !!langButton(lang));
    await click(langButton(lang));
    await until(`About in ${lang}`, () => !!button(t.check));
    assert.equal(card()!.querySelector("small")?.textContent, t.privacy, "what a check sends, next to the button");
    const before = calls.check;
    const installs = calls.install;
    await click(button(t.check));
    assert.equal(calls.check, before + 1, "one check per press");
    await until("the offer", () => !!button(t.install));
    const text = card()!.textContent!;
    assert.ok(text.includes(fill(t.available, { v: "1.0.1", current: pkg.version })), text);
    assert.ok(text.includes(t.notes) && text.includes("读取最新游戏版本的回放。"), "release notes shown");
    assert.ok(!button(t.check), "the offer replaces the check button");
    assert.equal(calls.install, installs, "nothing downloaded or installed yet");
    await click(button(t.later));
    await until("back to the button", () => !!button(t.check) && !button(t.install));
    assert.equal(calls.install, installs, "Not now installs nothing");
    await settle();
    assert.equal(calls.check, before + 1, "Not now does not check again");
    await click(button(t.check));
    await until("the offer again", () => !!button(t.install));
    await click(button(t.install));
    assert.equal(calls.install, installs + 1, "one install after the confirm");
    await until("installing", () => card()!.textContent!.includes(t.installing));
    assert.ok(button(t.install)!.disabled && button(t.later)!.disabled, "no second install while installing");
  }
});

test("up to date, offline, unavailable, invalid, signature and busy read in plain words in zh and en", async () => {
  for (const lang of ["en", "zh-CN"] as const) {
    const t = ui[lang].update;
    await openSettings("current");
    await until("Settings", () => !!langButton(lang));
    await click(langButton(lang));
    await until("the button", () => !!button(t.check));
    await click(button(t.check));
    await until("up to date", () => card()!.textContent!.includes(fill(t.current, { v: pkg.version })));
    for (const mode of ["offline", "unavailable", "invalid", "platform", "unconfigured"] as const) {
      await openSettings(mode);
      await until("the button", () => !!button(t.check));
      await click(button(t.check));
      await until(`${mode} error`, () => card()!.querySelector('[role="alert"]')?.textContent === t.error[mode]);
      assert.ok(!!button(t.check) && !button(t.install), "after an error the player can check again");
    }
    // a bad signature: nothing installed, the offer is gone
    await openSettings("signature");
    await until("the button", () => !!button(t.check));
    await click(button(t.check));
    await until("offer", () => !!button(t.install));
    await click(button(t.install));
    await until("signature error", () => card()!.querySelector('[role="alert"]')?.textContent === t.error.signature);
    assert.ok(!button(t.install), "no second try with a bad signature");
    // refused while something runs: the offer stays for later
    await openSettings("busy");
    await until("the button", () => !!button(t.check));
    await click(button(t.check));
    await until("offer", () => !!button(t.install));
    await click(button(t.install));
    await until("busy error", () => card()!.querySelector('[role="alert"]')?.textContent === t.error.busy);
    assert.ok(!!button(t.install) && !button(t.install)!.disabled, "the offer stays while busy");
    // P6-1a fix: a stalled download ends with its own error, and the offer stays for another try
    await openSettings("timeout");
    await until("the button", () => !!button(t.check));
    await click(button(t.check));
    await until("offer", () => !!button(t.install));
    await click(button(t.install));
    await until("timeout error", () => card()!.querySelector('[role="alert"]')?.textContent === t.error.timeout);
    assert.ok(!!button(t.install) && !button(t.install)!.disabled, "the offer stays after a stalled download");
  }
});

test("the preview without ?updatePreview cannot check (desktop only)", async () => {
  await openSettings();
  await until("Settings", () => !!langButton("en"));
  await click(langButton("en"));
  const t = ui.en.update;
  await until("the button", () => !!button(t.check));
  assert.ok(button(t.check)!.disabled);
  assert.equal(card()!.querySelector("small")?.textContent, t.preview);
});

test("in the source, only the About button starts a check, and only after a confirm an install", () => {
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src).filter((f) => /\.tsx?$/.test(f));
  const uses = (pattern: RegExp) =>
    files.filter((f) => pattern.test(readFileSync(new URL(f, src), "utf8"))).sort();
  assert.deepEqual(uses(/checkForUpdate\s*\(/), ["backend.ts", "update-check.tsx"]);
  assert.deepEqual(uses(/installUpdate\s*\(/), ["backend.ts", "update-check.tsx"]);
  assert.deepEqual(uses(/["']update_check["']/), ["backend.ts"]);
  assert.deepEqual(uses(/["']update_install["']/), ["backend.ts"]);
  assert.deepEqual(uses(/<UpdateCheck\b/), ["settings.tsx"]);
  const component = readFileSync(new URL("update-check.tsx", src), "utf8");
  assert.equal(component.match(/checkForUpdate\(/g)?.length, 1, "one call site");
  assert.equal(component.match(/installUpdate\(/g)?.length, 1, "one call site");
  assert.equal(component.replace("async function check()", "").match(/\bcheck\(\)/g)?.length, 1, "check() runs from one place");
  assert.match(component, /onClick=\{\(\) => void check\(\)\}/, "…the button's click");
  assert.equal(component.match(/\binstall\(offer\)/g)?.length, 1);
  assert.match(component, /onClick=\{\(\) => void install\(offer\)\}/, "install only from Install and restart");
  assert.doesNotMatch(component, /useEffect|useLayoutEffect|setInterval|setTimeout|addEventListener/, "nothing runs by itself");
  // native side: the command is the only caller of the plugin's check(), nothing at start-up
  const rust = new URL("../src-tauri/src/", import.meta.url);
  const main = readFileSync(new URL("main.rs", rust), "utf8");
  const updater = readFileSync(new URL("updater.rs", rust), "utf8");
  assert.equal(main.match(/updater::update_check/g)?.length, 1, "registered once as a command");
  assert.doesNotMatch(main, /\.check\(\)|updater_builder|UpdaterExt/, "main.rs never checks");
  const production = updater.slice(0, updater.indexOf("#[cfg(test)]\nmod tests"));
  assert.equal(production.match(/\.check\(\)/g)?.length, 1, "the plugin's check() is called in one place");
  assert.equal(production.match(/async fn check\(/g)?.length, 1);
  assert.equal(production.match(/[^.\w]check\(app\./g)?.length, 1, "…which only update_check calls");
  assert.match(production, /pub async fn update_check[^}]*\bcheck\(app\.updater_builder\(\)/);
  for (const f of readdirSync(rust, { recursive: true }) as string[]) {
    if (!f.endsWith(".rs") || f === "updater.rs") continue;
    assert.doesNotMatch(readFileSync(new URL(f, rust), "utf8"), /updater_builder|\.updater\(\)|UpdaterExt/, `${f} checks for updates`);
  }
  // the plugin's JavaScript API is not installed, and no window may call its commands
  assert.equal(pkg.dependencies["@tauri-apps/plugin-updater"], undefined);
  assert.equal(pkg.devDependencies["@tauri-apps/plugin-updater"], undefined);
  for (const f of readdirSync(new URL("../src-tauri/capabilities/", import.meta.url)))
    assert.doesNotMatch(read(`app/src-tauri/capabilities/${f}`), /updater/, `${f} grants an updater permission`);
});
