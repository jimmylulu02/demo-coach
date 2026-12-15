// TA-4 fix 1, block 2 (Sol review of phase 2): switching "me" while the settings save is still in flight must not
// cache the previous account's assessment under the new account. The page sends its own session key of the ★ me
// player with the `team_assessment` request; the native side no longer reads the settings file. This test runs the
// page against a mocked native bridge whose save is held back, and whose `team_assessment` answers for the key it is
// given — or, when no key is given (the old request), for whatever the settings file holds, as the old command did.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { Window } from "happy-dom";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    return next(url, context);
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  isTauri: true,
});
const preview = await import("../src/preview");
const m = preview.fixtures.find((f) => f.id.startsWith("03a473ff"))!;
const recorder = m.players.find((p) => p.is_me)!;

// The settings file on disk, written only when a held save is released.
const disk: { me?: string } = {};
const held: (() => void)[] = [];
const requests: { me: unknown; hasMe: boolean }[] = [];
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
async function answerFor(me: string | undefined | null) {
  const answer = clone(await preview.teamAssessment([{ match_id: m.id, anchor_team: null }]));
  // The fixture's answer has the recorder as the focus player; any other account has no focus in this match's team.
  if (me !== recorder.account)
    for (const view of answer.views as any[])
      for (const lang of ["zh-CN", "en"]) if (view.req?.[lang]) view.req[lang].matches[0].focus = null;
  return answer;
}
Object.assign(window, {
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    metadata: { currentWebview: { label: "main" }, currentWindow: { label: "main" } },
    invoke: async (cmd: string, args: any) => {
      if (cmd === "load_settings") return { lang: "zh-CN", theme: "dark", selected: {}, imported: [], me: null };
      if (cmd === "save_settings")
        return new Promise<void>((done) =>
          held.push(() => {
            disk.me = args.settings.me ?? undefined;
            done();
          }),
        );
      if (cmd === "team_assessment") {
        const hasMe = args && Object.prototype.hasOwnProperty.call(args, "me");
        requests.push({ me: args?.me, hasMe });
        return answerFor(hasMe ? args.me : disk.me);
      }
      return null;
    },
  },
});
const { Provider, useApp } = await import("../src/state");
const { Report } = await import("../src/pages");
let model: ReturnType<typeof useApp>;
function Capture() {
  model = useApp();
  return null;
}
const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));
const release = async () => {
  while (held.length) held.shift()!();
  await settle();
};
const route = `/match/${m.id}/report/rounds?part=me&player=${encodeURIComponent(recorder.key)}`;
async function render() {
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [route] },
        createElement(Provider, null, createElement(Capture), createElement(Report, { m, tab: "rounds" })),
      ),
    );
  });
  await settle();
  return {
    host: host as unknown as HTMLElement,
    done: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
const partB = (host: HTMLElement) => {
  const sec = host.querySelector(".me-part");
  return {
    status: sec?.getAttribute("data-status"),
    whose: sec?.getAttribute("data-whose"),
    cardsNone: sec?.querySelector('[data-line="cards-none"]') !== null,
    cards: sec?.querySelectorAll(".me-card").length ?? 0,
  };
};

test("switching ★ me with the save held back: the answer is the new account's, and the cache keeps it", async () => {
  const first = await render();
  try {
    // "me" unset: the recorder's part has no "你的部分".
    await release();
    assert.deepEqual(partB(first.host), { status: "ok", whose: "ally", cardsNone: true, cards: 0 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].hasMe, true, "the request names the page's ★ me (here: none)");
    assert.equal(requests[0].me, null);

    // ★ the recorder, the way the scoreboard's star does; the save to disk is still in flight.
    await act(async () =>
      model.setSettings((old) => ({ ...old, me: recorder.account, selected: { [m.id]: [recorder.key] } })),
    );
    await settle();
    assert.ok(held.length > 0, "the save is held");
    assert.equal(disk.me, undefined, "the file still has the previous account");
    assert.equal(requests.length, 2, "a new key, a new request");
    assert.equal(requests[1].me, recorder.account, "the request carries the new ★ me");
    const now = partB(first.host);
    assert.equal(now.whose, "me");
    assert.equal(now.cardsNone, false, "not the previous account's answer");
    assert.ok(now.cards > 0, "the cards' 你的部分 of ★ me");

    // The save lands: nothing is asked again and the page keeps the right answer.
    await release();
    assert.equal(disk.me, recorder.account);
    assert.equal(requests.length, 2);
    assert.ok(partB(first.host).cards > 0);
  } finally {
    await first.done();
  }
  // A cache hit on a fresh page: no request, the same (right) answer.
  const second = await render();
  try {
    await release();
    assert.equal(requests.length, 2, "served from the cache");
    assert.equal(model.settings.me ?? null, null, "load_settings of this mock gives no ★ me");
    // the mock's file was not re-read by load_settings: set ★ me again, the cached answer of that key returns
    await act(async () => model.setSettings((old) => ({ ...old, me: recorder.account })));
    await settle();
    assert.equal(requests.length, 2, "both keys are cached");
    assert.ok(partB(second.host).cards > 0);
    await release();
  } finally {
    await second.done();
  }
});
