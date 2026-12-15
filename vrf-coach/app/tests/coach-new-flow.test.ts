// TA-6w (Sol's two suggestions in research/ai2/TA-6-review.md):
// 1. every opening of the "+" new-report flow starts model / thinking effort / detail level from Settings, never from
//    the last run: the real App runs on the development preview with the 13 fixture matches seeded, as `npm run dev`;
// 2. the browser mock `coachSend` refuses a confirmation whose match selection (or team) differs from the frozen
//    preview, as native `flow.rs` `approve` does, and saves the frozen selection.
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
    if (/\/src\/[\w-]+\.tsx?$/.test(new URL(url).pathname) && out.source && /import\.meta\.env\.DEV\b/.test(String(out.source)))
      return { ...out, source: String(out.source).replace(/import\.meta\.env\.DEV\b/g, "true") };
    return out;
  },
});
const window = new Window({ url: "http://localhost/#/coach", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  location: window.location,
  HTMLElement: window.HTMLElement,
  // the page signals the sidebar with `new Event(...)` on the window after a generate
  Event: window.Event,
  CustomEvent: window.CustomEvent,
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
window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang: "en", theme: "light", imported: IMPORTED, selected: {} }));
const { default: App } = await import("../src/App");
const { coachPreview, coachSend, coachSavedList, coachSavedOpen } = await import("../src/coach-preview");
import type { CoachConfig, CoachPick } from "../src/types";

const host = window.document.createElement("div") as unknown as HTMLElement;
window.document.body.append(host as any);
const root = createRoot(host);
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const until = async (what: string, ok: () => boolean, tries = 400) => {
  for (let i = 0; i < tries && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
const click = async (el: Element | null) => {
  assert.ok(el, "nothing to click");
  await act(async () => (el as HTMLElement).click());
};
/** An address change as Back / Forward makes it (happy-dom: the router follows `popstate`). */
const go = async (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new window.PopStateEvent("popstate") as any);
  });
/** What the open "+" panel shows: the model, the pressed effort and the pressed detail level. */
function panel() {
  const options = $('[data-coach="options"]')!;
  const select = options.querySelector("select") as unknown as HTMLSelectElement;
  const pressed = (group: Element | null) =>
    [...(group?.querySelectorAll("button") ?? [])].findIndex((b) => b.getAttribute("aria-pressed") === "true");
  return {
    model: select.value,
    effort: pressed(options.querySelectorAll('.seg[role="group"]')[0]),
    detail: options.querySelector('[data-coach="detail"] [aria-pressed="true"]')?.getAttribute("data-level"),
  };
}

test("reopening \"+\" after a generate starts from the Settings values, not the last run's choice", async () => {
  window.location.hash = "#/coach";
  await act(async () => root.render(createElement(App)));
  await until("the 13 sidebar rows", () => host.querySelectorAll(".mlist li").length === 13);
  await until("the list view", () => !!$('.coach-new-btn[data-coach="new"]'));
  await click($('.coach-new-btn[data-coach="new"]'));
  await until("the options", () => !!$('[data-coach="options"]'));
  const defaults = panel();
  assert.equal(defaults.detail, "detailed", "Settings' detail level (default detailed)");
  assert.ok(defaults.effort >= 0, "an effort is pressed");

  // change all three
  const select = $('[data-coach="options"] select') as unknown as HTMLSelectElement;
  const other = [...select.options].map((o) => o.value).find((v) => v && v !== defaults.model);
  assert.ok(other, "a second listed model");
  await act(async () => {
    select.value = other!;
    select.dispatchEvent(new window.Event("change", { bubbles: true }) as any);
  });
  const efforts = [...$('[data-coach="options"] .seg[role="group"]')!.querySelectorAll("button")];
  await click(efforts.find((_, i) => i !== defaults.effort)!);
  await click($('[data-coach="detail"] [data-level="simple"]'));
  const changed = panel();
  assert.equal(changed.model, other);
  assert.notEqual(changed.effort, defaults.effort);
  assert.equal(changed.detail, "simple");

  // generate with the mock: tick a match and its team, Generate, then Send in the confirmation
  const box = host.querySelector('.coach-match input[type="checkbox"]:not(:disabled)');
  await click(box);
  // no "Me" is marked in the seeded preview: pick the team to analyze
  await click(box!.closest(".coach-match")!.querySelector('input[type="radio"]'));
  await until("Generate enabled", () => !($('[data-coach="generate"]') as HTMLButtonElement | null)?.disabled);
  await click($('[data-coach="generate"]'));
  await until("the confirmation", () => !!$(".coach-confirm"));
  assert.equal($('[data-coach="confirm-detail"]')?.textContent, "Detail level: Simple", "the confirmation shows the choice");
  const sendButton = [...$(".coach-confirm")!.querySelectorAll("button")].find((b) => b.textContent === "Send and generate");
  await click(sendButton!);
  await until("the generated report", () => $(".coach-page")?.getAttribute("data-view") === "report", 600);

  // back to the list, "+" again: the Settings values
  await click($('[data-coach="back"]'));
  await until("the list again", () => !!$('.coach-new-btn[data-coach="new"]'));
  await click($('.coach-new-btn[data-coach="new"]'));
  await until("the options again", () => !!$('[data-coach="options"]'));
  assert.deepEqual(panel(), defaults, "the reopened panel starts from Settings");

  // an opening by address (Back to the list, Forward into the panel) starts from Settings as well
  await click($('[data-coach="detail"] [data-level="simple"]'));
  assert.equal(panel().detail, "simple");
  await go("#/coach");
  await until("the list by address", () => !!$('.coach-new-btn[data-coach="new"]'));
  await go("#/coach?new=1");
  await until("the options by address", () => !!$('[data-coach="options"]'));
  assert.deepEqual(panel(), defaults, "the panel opened by address starts from Settings");
  await act(async () => root.render(createElement("div")));
});

test("the browser mock refuses a send whose match selection or team differs from the frozen preview", async () => {
  const config = { language: "en", provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium", detail: "default" } as CoachConfig;
  const frozen: CoachPick[] = [{ match_id: "1a35fead", anchor_team: "Blue" }];
  const p = await coachPreview(config, frozen);
  const base = { id: p.id, hash: p.hash, revision: p.revision, config };
  // Sol's counter-example: same config, id, revision and hash; another match and team at send
  await assert.rejects(coachSend({ ...base, selection: [{ match_id: "56562afd", anchor_team: "Red" }] }), /llm_error\.consent/);
  // the same match with the other team, or one match more
  await assert.rejects(coachSend({ ...base, selection: [{ match_id: "1a35fead", anchor_team: "Red" }] }), /llm_error\.consent/);
  await assert.rejects(coachSend({ ...base, selection: [...frozen, { match_id: "56562afd", anchor_team: "Red" }] }), /llm_error\.consent/);
  assert.equal(coachSavedList().filter((r) => r.match_ids.includes("56562afd") && r.id.startsWith("preview-new-")).length, 0,
    "a refused send saves nothing");
  // the refused attempts do not use up the confirmation: the confirmed selection still goes through and is saved
  const sent = await coachSend({ ...base, selection: frozen });
  const row = coachSavedList().find((r) => r.id === sent.id);
  assert.deepEqual(row?.match_ids, ["1a35fead"], "the saved row is the frozen selection");
});

// ---- TA-6w fix 1 (Sol's TA-6w review, research/ai2/TA-6w-review.md) ----
const en = (over: Partial<CoachConfig> = {}) =>
  ({ language: "en", provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium", detail: "default", ...over }) as CoachConfig;
async function sendOnce(config: CoachConfig, selection: CoachPick[]) {
  const p = await coachPreview(config, selection);
  return { p, sent: await coachSend({ id: p.id, hash: p.hash, revision: p.revision, config, selection }) };
}

test("fix 1 / Sol 1: a send saves the confirmed team; reopening, 重新生成 and the same-set lookup read that record", async () => {
  const red: CoachPick[] = [{ match_id: "b4bb658f", anchor_team: "Red" }];
  const { p, sent } = await sendOnce(en(), red);
  assert.equal(p.saved_id, "", "b4bb658f Red is a set no sample covers");
  const opened = coachSavedOpen(sent.id);
  assert.equal(opened.status, "ready");
  const report = (opened as { result: typeof sent }).result;
  const alias = report.input.matches[0].match;
  assert.equal(report.aliases[alias], "b4bb658f", "the saved report names the confirmed match");
  assert.equal(report.anchor_teams[alias], "Red", "the saved report keeps the confirmed team (重新生成 reads it)");
  const row = (sel: CoachPick[]) => coachSavedList(sel, "en").find((r) => r.id === sent.id)!;
  assert.equal(row(red).matches_selection, true, "the same match and team is the same set");
  assert.equal(row([{ match_id: "b4bb658f", anchor_team: "Blue" }]).matches_selection, false, "the other team is another set");
});

test("fix 1 / Sol 2: regenerating a set a saved report covers replaces it; the list and reopening show the new config", async () => {
  const blue: CoachPick[] = [{ match_id: "b4bb658f", anchor_team: "Blue" }];
  const config = en({ model: "claude-opus-5-5", effort: "high", detail: "simple" });
  const { p, sent } = await sendOnce(config, blue);
  assert.ok(p.saved_id, "b4bb658f Blue is covered by a saved sample");
  assert.equal(sent.id, p.saved_id);
  const rows = coachSavedList(blue, "en").filter((r) => r.id === p.saved_id);
  assert.equal(rows.length, 1, "the replaced report is listed once");
  assert.deepEqual(
    { model: rows[0].config.model, effort: rows[0].config.effort, detail: rows[0].config.detail },
    { model: "claude-opus-5-5", effort: "high", detail: "simple" },
    "the list shows the new model / effort / detail",
  );
  assert.equal(rows[0].matches_selection, true);
  const opened = coachSavedOpen(p.saved_id) as { result: typeof sent };
  assert.equal(opened.result.config.model, "claude-opus-5-5", "reopening reads the new record");
  assert.equal(opened.result.config.detail, "simple");
});

test("fix 1 / Sol 4: the preview freezes copies; changing the caller's config or selection afterwards is refused", async () => {
  const config = en({ detail: "simple" });
  const selection: CoachPick[] = [{ match_id: "1c6279a5", anchor_team: "Blue" }];
  const keep = { config: structuredClone(config), selection: structuredClone(selection) };
  const p = await coachPreview(config, selection);
  config.model = "claude-opus-5-5";
  config.detail = "detailed";
  selection[0].match_id = "9cf73d54";
  const base = { id: p.id, hash: p.hash, revision: p.revision };
  await assert.rejects(coachSend({ ...base, config, selection }), /llm_error\.consent/, "the changed objects are not what was confirmed");
  const sent = await coachSend({ ...base, ...keep });
  assert.equal(sent.config.model, "claude-sonnet-5-5");
  assert.deepEqual(coachSavedList().find((r) => r.id === sent.id)?.match_ids, ["1c6279a5"]);
});

test("fix 1 / Sol 3: moving between two new-report addresses (?new=1 ↔ ?match=…, Back / Forward) starts from Settings", async () => {
  await go("#/coach");
  await act(async () => root.render(createElement(App)));
  await until("the list", () => !!$('.coach-new-btn[data-coach="new"]'));
  await click($('.coach-new-btn[data-coach="new"]'));
  await until("the options", () => !!$('[data-coach="options"]'));
  const defaults = panel();
  const simple = async () => {
    await click($('[data-coach="detail"] [data-level="simple"]'));
    assert.equal(panel().detail, "simple");
  };
  await simple();
  await go("#/coach?match=b4bb658f");
  await until("the picker with b4bb658f ticked", () => $('.coach-match[data-match="b4bb658f"]')?.getAttribute("data-checked") === "true");
  assert.deepEqual(panel(), defaults, "?new=1 → ?match=… starts from Settings");
  await simple();
  await go("#/coach?new=1");
  await until("the empty picker", () => $('.coach-match[data-match="b4bb658f"]')?.getAttribute("data-checked") === "false");
  assert.deepEqual(panel(), defaults, "Back to ?new=1 starts from Settings");
  await simple();
  await go("#/coach?match=b4bb658f");
  await until("b4bb658f ticked again", () => $('.coach-match[data-match="b4bb658f"]')?.getAttribute("data-checked") === "true");
  assert.deepEqual(panel(), defaults, "Forward to ?match=… starts from Settings");
  await act(async () => root.render(createElement("div")));
});
