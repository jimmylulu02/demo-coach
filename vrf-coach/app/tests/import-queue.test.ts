// PERF-5 item 1: the front end's import counter (`running` in src/state.tsx) gets its place back from the native
// final event that `Service::run` now sends for a job that panicked (`failed` / `internal`), so the row ends and the
// next waiting file is handed over. Progress events before it do not free a place, and a repeated final event does
// not free a second one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  isTauri: true,
});
const handed: string[] = [];
/** P6-1a fix: while an update is being installed the native side refuses new imports with this code. */
let refusal: string | null = null;
/** P6-1d: the settings file cannot be read (no access, a disk error). */
let unreadable = false;
const callbacks = new Map<number, (message: any) => void>();
const listeners = new Map<string, number>();
let nextCallback = 0;
Object.assign(window, {
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    transformCallback: (callback: (message: any) => void) => {
      callbacks.set(++nextCallback, callback);
      return nextCallback;
    },
    metadata: {
      currentWebview: { label: "main" },
      currentWindow: { label: "main" },
    },
    invoke: async (cmd: string, args: any) => {
      if (cmd === "load_settings") {
        if (unreadable) throw "error.internal";
        return { lang: "en", theme: "dark", selected: {}, imported: [] };
      }
      if (cmd === "plugin:event|listen") {
        listeners.set(args.event, args.handler);
        return args.handler;
      }
      if (cmd === "analyze_files") {
        if (refusal) throw refusal;
        handed.push(...args.fileIds);
        return "job-1";
      }
      return null;
    },
  },
});
const { Provider, useApp } = await import("../src/state");
let model: ReturnType<typeof useApp>;
function Capture() {
  model = useApp();
  return null;
}
/** Deliver one native `analysis-progress` event, as Tauri does. */
async function progress(payload: Record<string, unknown>) {
  const handler = callbacks.get(listeners.get("analysis-progress")!);
  assert.ok(handler, "the import page does not listen to analysis-progress");
  await act(async () => {
    handler!({ event: "analysis-progress", id: 1, payload });
  });
}

test("a panicked job's native failed event ends its row and hands over the next file", async () => {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(Provider, null, createElement(Capture)));
  });
  try {
    await act(async () => {
      model.addFiles(Array.from({ length: 8 }, (_, i) => `/replays/m${i}.vrf`));
    });
    assert.equal(handed.length, 6, "the front end hands over at most 6 files");
    const panicked = handed[0];
    await progress({ file_id: panicked, status: "reading", pct: 5 });
    assert.equal(handed.length, 6, "a progress event freed a place");
    await progress({
      file_id: panicked,
      status: "failed",
      pct: 0,
      error: { code: "internal", detail: "Panic" },
    });
    assert.equal(handed.length, 7, "the failed event did not free the panicked job's place");
    const row = model.jobs.find((j) => j.file_id === panicked)!;
    assert.equal(row.status, "failed");
    assert.equal(row.error?.code, "internal");
    await progress({ file_id: panicked, status: "failed", pct: 0 });
    assert.equal(handed.length, 7, "a repeated final event freed a second place");
    await progress({ file_id: handed[1], status: "done", pct: 100 });
    assert.equal(handed.length, 8);
    assert.equal(new Set(handed).size, 8);
  } finally {
    await act(async () => root.unmount());
  }
});

test("files dropped while an update is being installed end as refused, none stays queued", async () => {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(createElement(Provider, null, createElement(Capture)));
  });
  try {
    const before = handed.length;
    refusal = "error.updating";
    await act(async () => {
      model.addFiles(Array.from({ length: 8 }, (_, i) => `/replays/late${i}.vrf`));
    });
    const rows = model.jobs.filter((j) => j.path.includes("/late"));
    assert.equal(rows.length, 8);
    for (const row of rows) {
      assert.equal(row.status, "failed", `${row.name} stayed ${row.status}`);
      assert.deepEqual(row.error, { code: "updating" });
    }
    assert.equal(handed.length, before, "nothing was handed over");
    // any other refusal stays the generic one
    refusal = "error.internal";
    await act(async () => {
      model.addFiles(["/replays/other.vrf"]);
    });
    const other = model.jobs.find((j) => j.path === "/replays/other.vrf")!;
    assert.equal(other.status, "failed");
    assert.deepEqual(other.error, { code: "internal", detail: "IPC" });
    // once the app is open again (the install failed), files are handed over again
    refusal = null;
    await act(async () => {
      model.addFiles(["/replays/after.vrf"]);
    });
    assert.equal(handed.length, before + 1);
  } finally {
    refusal = null;
    await act(async () => root.unmount());
  }
});

test("settings that cannot be read leave the loading screen: defaults, the settings banner, imports work (P6-1d)", async () => {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  unreadable = true;
  await act(async () => {
    root.render(createElement(Provider, null, createElement(Capture)));
  });
  try {
    assert.equal(model.ready, true, "still loading");
    assert.equal(model.error, "error.internal");
    assert.deepEqual(model.settings.imported, []);
    assert.equal(model.settings.theme, "system");
    const before = handed.length;
    await act(async () => {
      model.addFiles(["/replays/without-settings.vrf"]);
    });
    assert.equal(handed.length, before + 1);
  } finally {
    unreadable = false;
    await act(async () => root.unmount());
  }
});
