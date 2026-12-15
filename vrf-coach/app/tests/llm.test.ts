import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Window } from "happy-dom";
const window = new Window({
  url: "http://localhost/",
  settings: { enableImageFileLoading: false },
});
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  isTauri: true,
});
const calls: { cmd: string; args: any }[] = [];
let savedCount = 3;
let revision = 0;
const preview = () => ({
  id: ++revision,
  revision,
  hash: `hash-${revision}`,
  body: JSON.stringify({
    model: "gpt-6.1-sol",
    input: [{ role: "user", content: "{}" }],
  }),
  endpoint: "https://api.openai.com/v1/responses",
  bytes: 123,
  input_tokens_estimate: 2171,
  max_output_tokens: 256,
  estimated_usd: 0.1,
  price_checked_on: "2026-11-02",
});
Object.assign(window, {
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    metadata: {
      currentWebview: { label: "main" },
      currentWindow: { label: "main" },
    },
    invoke: async (cmd: string, args: any) => {
      calls.push({ cmd, args });
      if (cmd === "load_settings")
        return {
          lang: "en",
          theme: "dark",
          selected: {},
          imported: [],
          ai: { provider: "openai", model: "gpt-6.1-sol" },
        };
      if (cmd === "cache_info") return { path: "local-cache", size: 0 };
      if (cmd === "coach_saved_manage") {
        if (args.action === "delete") savedCount = 0;
        return savedCount;
      }
      if (cmd === "llm_key") return true;
      if (cmd === "llm_connection_preview") return preview();
      return 1;
    },
  },
});
const { Provider, useApp } = await import("../src/state");
const { ConnectionReview, ConnectionSettings } =
  await import("../src/connection-settings");
let model: ReturnType<typeof useApp>;
function Capture() {
  model = useApp();
  return null;
}
function wrapper(child: any) {
  return createElement(
    MemoryRouter,
    null,
    createElement(Provider, null, createElement(Capture), child),
  );
}
function button(host: HTMLElement, label: string) {
  const el = [...host.querySelectorAll("button")].find(
    (b) => b.textContent === label,
  );
  assert.ok(el, `missing button ${label}`);
  return el;
}
async function render(child: any) {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(wrapper(child));
  });
  return { host: host as unknown as HTMLElement, root };
}
test("preview approval resets for a new exact hash, and settings keep masked keys out of persisted settings", async () => {
  let sent = 0;
  const first = preview();
  const { host, root } = await render(
    createElement(ConnectionReview, {
      key: first.hash,
      preview: first,
      busy: false,
      onSend: () => sent++,
      onClose: () => {},
    }),
  );
  try {
    await act(async () => {
      (
        host.querySelector(".connection-consent input") as HTMLInputElement
      ).click();
    });
    assert.equal(button(host, "Approve and send once").disabled, false);
    const second = preview();
    await act(async () =>
      root.render(
        wrapper(
          createElement(ConnectionReview, {
            key: second.hash,
            preview: second,
            busy: false,
            onSend: () => sent++,
            onClose: () => {},
          }),
        ),
      ),
    );
    assert.equal(button(host, "Approve and send once").disabled, true);
    assert.equal(sent, 0);
    await act(async () =>
      root.render(wrapper(createElement(ConnectionSettings))),
    );
    const field = host.querySelector('input[type="password"]');
    assert.ok(field);
    assert.equal(field.getAttribute("autocomplete"), "off");
    await act(async () =>
      model.setSettings((s) => ({
        ...s,
        ai: { provider: "deepseek", model: "custom" },
      })),
    );
    assert.equal(
      calls.filter((c) => c.cmd === "llm_connection_send").length,
      0,
    );
    assert.ok(
      calls
        .filter((c) => c.cmd === "save_settings")
        .every((c) => !JSON.stringify(c.args).includes("synthetic-canary-key")),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
test("a billed rejection shows its rule, and unsafe detail never reaches the UI", async () => {
  const { errorKey, errorText } = await import("../src/llm");
  const t = (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${vars.rule}` : key;
  const rule = errorKey("llm_error.invalid_output|length");
  assert.equal(errorText(t, rule), "llm_error.invalid_output_rule:length");
  assert.equal(errorText(t, "llm_error.auth"), "llm_error.auth");
  assert.equal(
    errorKey("llm_error.invalid_output|<b>model text</b>"),
    "llm_error.network",
  );
  // P6-1a fix: refused while an update is being installed (AI request, connection test, key change)
  assert.equal(errorKey("llm_error.updating"), "llm_error.updating");
  assert.equal(errorText(t, errorKey("llm_error.updating")), "llm_error.updating");
});

test("keeping reports defaults on; turning it off offers deletion, which requires confirmation", async () => {
  const { Settings } = await import("../src/settings");
  savedCount = 3;
  const { host, root } = await render(createElement(Settings));
  try {
    const label = [...host.querySelectorAll("label")].find((e) =>
      e.textContent?.includes("Keep AI reports on this computer"),
    )!;
    const check = label.querySelector("input") as HTMLInputElement;
    assert.equal(check.checked, true);
    const before = calls.filter(
      (c) => c.cmd === "coach_saved_manage" && c.args.action === "delete",
    ).length;
    await act(async () => check.click());
    assert.equal(model.settings.ai?.keep_reports, false);
    assert.match(host.textContent!, /existing saved reports/);
    await act(async () => button(host, "Delete saved AI reports (3)").click());
    assert.equal(
      calls.filter(
        (c) => c.cmd === "coach_saved_manage" && c.args.action === "delete",
      ).length,
      before,
    );
    await act(async () => button(host, "Delete saved reports").click());
    assert.equal(
      calls.filter(
        (c) => c.cmd === "coach_saved_manage" && c.args.action === "delete",
      ).length,
      before + 1,
    );
    assert.equal(button(host, "Delete saved AI reports (0)").disabled, true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
