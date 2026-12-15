// AI2-9 (the user, 2026-12-13): Claude and DeepSeek (thinking on) are offered and tagged "Tested", OpenAI stays and is
// tagged "Untested", and Claude is the recommended default. Checked on the real App (development preview, as
// coach-new-flow.test.ts): the Settings picker, the AI coach model line and the confirmation dialog, in zh and en; a
// fresh install selects Claude and saved settings are kept; llm/providers.json is the one source of the list, its
// order, the tags and the default.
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
const window = new Window({ url: "http://localhost/#/settings", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  location: window.location,
  HTMLElement: window.HTMLElement,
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
// a fresh install as far as the AI coach goes: no `ai` settings saved yet
window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang: "en", theme: "light", imported: IMPORTED, selected: {} }));
const { default: App } = await import("../src/App");
const { configOf, DEFAULT_PROVIDER, PROVIDERS, defaultModels } = await import("../src/llm");

const root = new URL("../../", import.meta.url);
const settingsFile = JSON.parse(readFileSync(new URL("llm/providers.json", root), "utf8"));
const ui = {
  en: JSON.parse(readFileSync(new URL("i18n/ui.en.json", root), "utf8")),
  "zh-CN": JSON.parse(readFileSync(new URL("i18n/ui.zh-CN.json", root), "utf8")),
};
type Lang = keyof typeof ui;
const fill = (s: string, model: string) => s.replace("{{model}}", model);

/** The user's decision, word for word from the brief. */
const DECISION = { anthropic: true, deepseek: true, openai: false } as const;
const TAG = { "zh-CN": { true: "实测过", false: "未实测" }, en: { true: "Tested", false: "Untested" } } as const;
const RECOMMENDED = { "zh-CN": "推荐", en: "Recommended" } as const;
const NAME = { anthropic: "Claude", deepseek: "DeepSeek", openai: "OpenAI" } as const;

const host = window.document.createElement("div") as unknown as HTMLElement;
window.document.body.append(host as any);
const appRoot = createRoot(host);
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const until = async (what: string, ok: () => boolean, tries = 400) => {
  for (let i = 0; i < tries && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
  assert.ok(ok(), what);
};
const click = async (el: Element | null | undefined) => {
  assert.ok(el, "nothing to click");
  await act(async () => (el as HTMLElement).click());
};
const go = async (hash: string) =>
  act(async () => {
    window.location.hash = hash;
    window.dispatchEvent(new window.PopStateEvent("popstate") as any);
  });
const tags = (el: Element) =>
  [...el.querySelectorAll("[data-provider-tag]")].map((t) => ({
    kind: t.getAttribute("data-provider-tag"),
    text: t.textContent,
    title: t.getAttribute("title"),
  }));
const langButton = (lang: Lang) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === (lang === "en" ? "English" : "中文"));

test("the decision is in llm/providers.json and the UI's table is read from it, not kept elsewhere", () => {
  assert.equal(settingsFile.default_provider, "anthropic", "Claude is the default");
  assert.deepEqual(
    Object.fromEntries(Object.entries(settingsFile.providers).map(([id, p]: [string, any]) => [id, p.tested])),
    DECISION,
  );
  assert.equal(Object.keys(settingsFile.providers)[0], "anthropic", "Claude first");
  assert.deepEqual(
    PROVIDERS,
    Object.entries(settingsFile.providers).map(([id, p]: [string, any]) => ({ id, model: p.model, tested: p.tested })),
  );
  assert.equal(DEFAULT_PROVIDER, settingsFile.default_provider);
  // no second list of providers, tags or default in the app's own code
  const src = new URL("../src/", import.meta.url);
  const files = readdirSync(src).filter((f) => /\.tsx?$/.test(f) && !["providers.ts", "types.ts"].includes(f));
  for (const f of files) {
    const text = readFileSync(new URL(f, src), "utf8");
    assert.doesNotMatch(text, /\[\s*"(anthropic|openai|deepseek)"\s*,\s*"(anthropic|openai|deepseek)"/, `${f}: a hard-coded provider list`);
    assert.doesNotMatch(text, /\?\?\s*\(?\s*"(anthropic|openai|deepseek)"/, `${f}: a hard-coded default provider`);
    assert.doesNotMatch(text, /llm\.provider_(un)?tested/, `${f}: a tag chosen outside providers.ts`);
  }
});

test("a fresh install uses Claude and its default model; saved settings are kept", () => {
  for (const lang of ["en", "zh-CN"] as const) {
    assert.deepEqual(configOf(undefined, lang), { provider: "anthropic", model: "claude-sonnet-5-5", language: lang });
    assert.deepEqual(configOf({ provider: "openai", model: "gpt-6.2-sol" }, lang).provider, "openai");
    assert.deepEqual(configOf({ provider: "deepseek", model: "deepseek-flash" }, lang).model, "deepseek-flash");
  }
});

test("Settings, the AI coach model line and the confirmation tag every provider in zh and en; Claude is preselected", async () => {
  window.location.hash = "#/settings";
  await act(async () => appRoot.render(createElement(App)));
  await until("the provider picker", () => !!$(".provider-seg"));
  // fresh install: Claude pressed
  assert.equal($('.provider-seg [aria-pressed="true"]')?.getAttribute("data-provider"), "anthropic");

  for (const lang of ["en", "zh-CN"] as const) {
    await go("#/settings");
    await until("Settings", () => !!$(".provider-seg") && !!langButton(lang));
    await click(langButton(lang));
    await until(`Settings in ${lang}`, () => $("#provider-help")?.textContent === ui[lang].settings.provider_help);
    const buttons = [...$(".provider-seg")!.querySelectorAll("button")];
    assert.deepEqual(buttons.map((b) => b.getAttribute("data-provider")), Object.keys(settingsFile.providers), "picker order");
    for (const b of buttons) {
      const id = b.getAttribute("data-provider") as keyof typeof DECISION;
      const tested = DECISION[id];
      const got = tags(b);
      const expected = [
        ...(id === "anthropic" ? [{ kind: "recommended", text: RECOMMENDED[lang], title: null }] : []),
        {
          kind: tested ? "tested" : "untested",
          text: TAG[lang][`${tested}`],
          title: fill(ui[lang].llm[tested ? "provider_tested_help" : "provider_untested_help"], defaultModels[id]),
        },
      ];
      assert.deepEqual(got, expected, `${lang} ${id} picker tags`);
      assert.ok(b.textContent!.startsWith(NAME[id]), `${lang} ${id} name first`);
    }
  }

  // each provider, picked in Settings, carries its tag to the AI coach model line and the confirmation
  const checkedOther = new Set<string>();
  for (const lang of ["en", "zh-CN"] as const) {
    for (const id of Object.keys(DECISION) as (keyof typeof DECISION)[]) {
      await go("#/settings");
      await until("Settings", () => !!$(".provider-seg") && !!langButton(lang));
      await click(langButton(lang));
      await click($(`.provider-seg [data-provider="${id}"]`));
      assert.equal($('.provider-seg [aria-pressed="true"]')?.getAttribute("data-provider"), id);
      const tested = DECISION[id];
      const tag = TAG[lang][`${tested}`];
      const help = fill(ui[lang].llm[tested ? "provider_tested_help" : "provider_untested_help"], defaultModels[id]);

      await go("#/coach?new=1");
      await until(`${lang} ${id} options`, () => !!$('[data-coach="options"]'));
      const line = $('[data-coach="options"] label')!;
      assert.deepEqual(tags(line), [{ kind: tested ? "tested" : "untested", text: tag, title: help }], `${lang} ${id} model line`);

      const box = host.querySelector('.coach-match input[type="checkbox"]:not(:disabled)');
      if (!(box as HTMLInputElement).checked) await click(box);
      const radio = box!.closest(".coach-match")!.querySelector('input[type="radio"]') as HTMLInputElement | null;
      if (radio && !radio.checked) await click(radio);
      await until("Generate enabled", () => !($('[data-coach="generate"]') as HTMLButtonElement | null)?.disabled);
      await click($('[data-coach="generate"]'));
      await until(`${lang} ${id} confirmation`, () => !!$(".coach-confirm"));
      const provider = $('[data-coach="confirm-provider"]')!;
      // Neon (AI2-9 review): the tag follows the provider's name, before the model
      assert.ok(provider.textContent!.startsWith(`${NAME[id]} ${tag} · ${defaultModels[id]}`), `${lang} ${id} confirmation: name, tag, model`);
      assert.deepEqual(tags(provider), [{ kind: tested ? "tested" : "untested", text: tag, title: help }], `${lang} ${id} confirmation tag`);
      assert.equal($('[data-coach="confirm-tested"]')?.textContent, help, `${lang} ${id} confirmation explanation`);
      const cancelConfirm = async () => {
        const cancel = [...$(".coach-confirm")!.querySelectorAll("button")].find((b) => b.textContent === ui[lang].common.cancel);
        await click(cancel);
        await until("confirmation closed", () => !$(".coach-confirm"));
      };
      await cancelConfirm();
      if (tested) {
        // a listed model other than the tested default says it has not been tested on its own
        const select = $('[data-coach="options"] select') as HTMLSelectElement;
        const other = [...select.options].map((o) => o.value).find((v) => v && v !== defaultModels[id]);
        if (other) {
          await act(async () => {
            // React tracks the value: set it through the element's own setter, then fire the event it listens to
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(select), "value")!.set!.call(select, other);
            select.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
          });
          await until(`${lang} ${id} model picked`, () => select.value === other);
          await until("Generate enabled", () => !($('[data-coach="generate"]') as HTMLButtonElement | null)?.disabled);
          await click($('[data-coach="generate"]'));
          await until(`${lang} ${id} confirmation (other model)`, () => !!$(".coach-confirm"));
          assert.equal(
            $('[data-coach="confirm-tested"]')?.textContent,
            `${help} ${fill(ui[lang].llm.provider_model_untested, other)}`,
            `${lang} ${id} confirmation names the untested model`,
          );
          checkedOther.add(id);
          await cancelConfirm();
        }
      } else assert.equal($('[data-coach="confirm-model-untested"]'), null);
    }
  }
  assert.ok(checkedOther.has("anthropic"), "a non-default Claude model was checked");
  await act(async () => appRoot.unmount());
});
