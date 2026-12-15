import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { AgentIcon } from "../src/AgentIcon";
import {
  agentImage,
  agentLetters,
  type RiotAssetManifest,
} from "../src/riot-assets";
import { text } from "../src/i18n";

const manifest: RiotAssetManifest = {
  enabled: true,
  agents: {
    Phoenix: "generated/riot/agents/phoenix.png",
    "KAY/O": "generated/riot/agents/kayo.png",
  },
  maps: {},
};
test("manifest uses exact agent_en keys, including punctuation; missing entries fall back", () => {
  assert.equal(
    agentImage("Phoenix", manifest),
    "./generated/riot/agents/phoenix.png",
  );
  assert.equal(
    agentImage("KAY/O", manifest),
    "./generated/riot/agents/kayo.png",
  );
  assert.equal(agentImage("不死鸟", manifest), undefined);
  assert.equal(agentImage("New Agent", manifest), undefined);
  assert.equal(agentLetters("Phoenix", "不死鸟", "zh-CN"), "不");
  assert.equal(agentLetters("Phoenix", "不死鸟", "en"), "Ph");
  assert.equal(agentLetters("KAY/O", "K/O", "en"), "KA");
});
test("disabled Riot images render discs without img even when the manifest contains files", () => {
  for (const [lang, letters] of [
    ["zh-CN", "不"],
    ["en", "Ph"],
  ]) {
    const html = renderToStaticMarkup(
      createElement(AgentIcon, {
        name: "Phoenix",
        zh: "不死鸟",
        lang,
        size: 16,
        team: "ally",
        manifest: { ...manifest, enabled: false },
      }),
    );
    assert.doesNotMatch(html, /<img/);
    assert.ok(html.includes(`>${letters}</span>`));
    assert.ok(html.includes("border-width:1.5px"));
  }
  assert.doesNotMatch(
    renderToStaticMarkup(
      createElement(AgentIcon, {
        name: "Missing",
        zh: "缺图",
        lang: "zh-CN",
        size: 24,
        manifest,
      }),
    ),
    /<img/,
  );
});
test("image load error replaces the actual img with letters; changing agent recovers", async () => {
  const window = new Window({
    url: "http://localhost/",
    settings: { enableImageFileLoading: false },
  });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const props = {
    name: "Phoenix",
    zh: "不死鸟",
    lang: "zh-CN",
    size: 20 as const,
    manifest,
  };
  try {
    await act(async () => root.render(createElement(AgentIcon, props)));
    assert.equal(host.querySelector("img")?.getAttribute("alt"), "");
    await act(async () => {
      host.querySelector("img")!.dispatchEvent(new window.Event("error"));
    });
    assert.equal(host.querySelector("img"), null);
    assert.equal(host.textContent, "不");
    await act(async () =>
      root.render(createElement(AgentIcon, { ...props, lang: "en" })),
    );
    assert.equal(host.textContent, "Ph");
    await act(async () =>
      root.render(createElement(AgentIcon, { ...props, name: "KAY/O" })),
    );
    assert.ok(host.querySelector("img"));
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const key of [
      "window",
      "document",
      "HTMLElement",
      "IS_REACT_ACT_ENVIRONMENT",
    ])
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
  }
});
test("asset credits are translated alongside the existing settings keys", () => {
  for (const lang of ["en", "zh-CN"] as const) {
    assert.ok(
      text(lang, "settings.assets_credit").includes("valorant-api.com"),
    );
    assert.ok(text(lang, "settings.legal"));
  }
});
