// TA-6 phase 2 (user review 2026-12-05): the sidebar row's icon-only marks explain themselves with the App's own
// tooltip (on hover and keyboard focus, gone on leave / Escape), and the usage guide is its own page (POL-1).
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
  // the settings page's anchor scroll (#support, #ai …) looks for its scroller after a frame; without this global the
  // frame could throw in whichever test runs then (POL-1c: seen once in a full run)
  getComputedStyle: window.getComputedStyle.bind(window),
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
  await until("the 13 sidebar rows", () => host.querySelectorAll(".app > .side .mlist li").length === 13);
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

// POL-1b; POL-1c (user 2026-12-18): with no mailbox (support.json "email": null) the card shows only the form's line
// and the form-only intro and notes; with a mailbox both lines and the mailbox texts. POL-1c fix 1 (Sol S2): the mounted
// Settings page is checked in whatever state support.json is committed in, and both states as fixtures (SupportCard's
// `contact`), so adding a mailbox later needs no test edit.
const supportTexts = (t: any, mailbox: boolean) =>
  ["intro", "paste", "privacy"].map((k) => t.settings.support[`${k}${mailbox ? "" : "_form"}`] as string);
/** Checks the card for `contact`: its rows, labels, values, Copy buttons and texts; then Copy on each row. */
async function checkSupportCard(card: Element, t: any, contact: { email: string | null; form: string }, tag: string) {
  const mailbox = contact.email !== null;
  assert.equal(card.querySelector("h2")!.textContent, t.settings.support.title, tag);
  assert.deepEqual([...card.querySelectorAll("[data-support]")].map((r) => r.getAttribute("data-support")), mailbox ? ["email", "form"] : ["form"], tag);
  assert.equal(card.querySelector('[data-support="form"] b')!.textContent, t.settings.support.form, tag);
  assert.equal(card.querySelector('[data-support="form"] .support-value')!.textContent, contact.form, tag);
  if (mailbox) {
    assert.equal(card.querySelector('[data-support="email"] b')!.textContent, t.settings.support.email, tag);
    assert.equal(card.querySelector('[data-support="email"] .support-value')!.textContent, contact.email, tag);
  } else {
    assert.equal(card.querySelector('[data-support="email"]'), null, `${tag}: no mailbox row`);
    assert.ok(!card.textContent!.includes(t.settings.support.email), `${tag}: no mailbox label`);
    assert.ok(!card.textContent!.includes("@"), `${tag}: no address`);
  }
  assert.equal(card.querySelectorAll("button").length, mailbox ? 2 : 1, `${tag}: one Copy button per channel`);
  assert.ok([...card.querySelectorAll("button")].every((b) => b.textContent === t.settings.support.copy), tag);
  assert.deepEqual([...card.querySelectorAll("p")].map((p) => p.textContent), supportTexts(t, mailbox), `${tag}: the ${mailbox ? "mailbox" : "form-only"} intro and notes`);
  for (const k of ["intro", "paste", "privacy"]) {
    const other = t.settings.support[`${k}${mailbox ? "_form" : ""}`];
    assert.ok(!card.textContent!.includes(other), `${tag}: not the ${mailbox ? "form-only" : "mailbox"} ${k}`);
  }
  // Copy writes each row's value to the clipboard and says so; a refused clipboard selects the value instead
  for (const [what, value] of [...(mailbox ? [["email", contact.email!]] : []), ["form", contact.form]] as const) {
    const written: string[] = [];
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (v: string) => void written.push(v) } });
    await act(async () => (card.querySelector(`[data-support="${what}"] button`) as any).click());
    assert.deepEqual(written, [value], `${tag}: Copy ${what}`);
    assert.equal(card.querySelector(`[data-support="${what}"] [role="status"]`)!.textContent, t.settings.support.copied, tag);
    Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async () => Promise.reject(Error("denied")) } });
    await act(async () => (card.querySelector(`[data-support="${what}"] button`) as any).click());
    assert.equal(card.querySelector(`[data-support="${what}"] [role="status"]`)!.textContent, t.settings.support.copy_failed, tag);
    assert.equal(String(window.getSelection()), value, `${tag}: ${what} selected`);
  }
}

test("POL-1c: Settings → Support & feedback shows what support.json holds (as committed), right before About; the guide links to it", async () => {
  const { SUPPORT_EMAIL, FEEDBACK_FORM } = await import("../src/support");
  for (const lang of ["zh-CN", "en"]) {
    const t = ui(lang);
    await mount(lang, "#/settings#support");
    await until("the support card", () => !!host.querySelector("#support"));
    const card = host.querySelector("#support")!;
    await checkSupportCard(card, t, { email: SUPPORT_EMAIL, form: FEEDBACK_FORM }, `${lang} as committed`);
    // it sits right before About
    assert.equal(card.nextElementSibling?.id, "about");
  }
  // the guide's last step points to the card
  await mount("en", "#/guide");
  await until("the guide page", () => !!host.querySelector(".guide-page"));
  assert.equal(host.querySelector("#guide-privacy a[data-support-link]")!.getAttribute("href"), "#/settings#support");
});

test("POL-1c: Support & feedback in both states: no mailbox shows only the form; a mailbox shows both lines and the mailbox texts", async () => {
  const { SupportCard } = await import("../src/settings");
  const { Provider } = await import("../src/state");
  const { FEEDBACK_FORM } = await import("../src/support");
  const mail = ["help", "democoach.test"].join("@");
  for (const lang of ["zh-CN", "en"]) {
    const t = ui(lang);
    for (const email of [null, mail]) {
      const tag = `${lang} ${email === null ? "no mailbox" : "with a mailbox"}`;
      await act(async () => root.render(createElement("div")));
      window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang, theme: "light", imported: IMPORTED, selected: {} }));
      await act(async () => root.render(createElement(Provider, { key: `${tag}`, children: createElement(SupportCard, { contact: { email, form: FEEDBACK_FORM } }) })));
      await until("the support card", () => host.querySelector("#support h2")?.textContent === t.settings.support.title);
      await checkSupportCard(host.querySelector("#support")!, t, { email, form: FEEDBACK_FORM }, tag);
    }
  }
});

test("POL-1: the usage guide is its own page: Settings and the nav link to it, an old #guide link lands on it", async () => {
  await mount("en", "#/settings");
  await until("the guide link", () => !!host.querySelector("#guide a[data-guide-link]"));
  assert.equal(host.querySelector("#guide a[data-guide-link]")!.getAttribute("href"), "#/guide");
  assert.ok(host.querySelector('.side-foot a[href="#/guide"]'), "the nav links to the guide");
  // an old link to #/settings#guide lands on the guide page, with every step and its pictures
  await mount("zh-CN", "#/settings#guide");
  await until("the guide page", () => !!host.querySelector(".guide-page"));
  assert.ok(host.querySelectorAll(".guide-page [data-guide]").length >= 8);
  assert.ok(host.querySelectorAll(".guide-page figure.gshot").length >= 7);
  await act(async () => root.unmount());
});
