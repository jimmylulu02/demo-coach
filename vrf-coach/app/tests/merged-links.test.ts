// TA-4b carry-overs (c) and (d) (handoff/TA-4b-round-dual-replay.md) on the merged report (综合报告):
//   (c) a cited round / its replay button opens the rounds tab of that match with its ★ me player, not the scoreboard,
//       when nobody is ticked for that match;
//   (d) the picker and the section are siblings with their own React keys (no duplicate-key warning), and a new set
//       still remounts the picker.
// The merged report loads through the App's own path (`backend.teamAssessment`). Node has no Vite `import.meta.env`,
// so this file (only) lets backend.ts use the development preview's stand-in, as `npm run dev` does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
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
      // tsx has already compiled the module: the switch reads `import.meta.env?.DEV?import("./preview")`
      const src = String(out.source);
      const want = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!want.test(src)) throw Error("backend.ts: the preview switch moved; update this test");
      return { ...out, source: src.replace(want, "const preview = true ?") };
    }
    return out;
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: (t: number) => void) => setTimeout(() => f(Date.now()), 16),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const { Provider, useApp } = await import("../src/state");
const { fixtures } = await import("../src/preview");
const { Report, Combined, mergedRoundUrl } = await import("../src/pages");
import type { MatchFixture } from "../src/types";

const recorder = (m: MatchFixture) => m.players.find((p) => p.is_me)!;
const byStem = (stem: string) => fixtures.find((m) => m.id.slice(0, 8) === stem)!;
function WithMatches({ matches, children }: { matches: MatchFixture[]; children?: any }) {
  const { ready, matches: have, setMatches } = useApp();
  useEffect(() => {
    if (ready) setMatches(matches);
  }, [ready]);
  return have.length ? children : null;
}

test("TA-4b (c): a merged report's round link names that match's ★ me player (unit)", () => {
  assert.equal(mergedRoundUrl("m 1", "Red", 7, "Red Sage"), "/match/m%201/report/rounds?hl=7&hlteam=Red&player=Red%20Sage");
  assert.equal(mergedRoundUrl("m1", "Blue", 3, "Blue Jett", 61234), "/match/m1/report/rounds?hl=3&hlteam=Blue&player=Blue%20Jett&play=61234");
  assert.equal(mergedRoundUrl("m1", "Blue", 3, undefined), "/match/m1/report/rounds?hl=3&hlteam=Blue");
});

test("TA-4b (c)+(d): merged report with nobody ticked → a cited round and its replay open the rounds tab with ★ me; no duplicate key; a new set remounts the picker", async () => {
  const sets = JSON.parse(readFileSync(new URL("./ta4_merged_sets.json", import.meta.url), "utf8")).phase1;
  const ids = (sets.three as string[]).map((stem) => byStem(stem).id);
  const other = (sets.pair as string[]).map((stem) => byStem(stem).id);
  const ms = [...new Set([...ids, ...other])].map((id) => fixtures.find((f) => f.id === id)!);
  const me = recorder(ms[0]).account;
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  };
  let where = "";
  let nav: ((to: string) => void) | null = null;
  function Probe() {
    const loc = useLocation();
    const n = useNavigate();
    nav = n;
    where = loc.pathname + loc.search;
    return null;
  }
  function ReportRoute() {
    const { id, tab } = useParams();
    const m = ms.find((x) => x.id === id)!;
    return createElement(Report, { m, tab: tab ?? "overview" });
  }
  function CombinedRoute() {
    const { tab } = useParams();
    return createElement(Combined, { tab: tab ?? "overview" });
  }
  window.localStorage.setItem(
    "demo-coach-settings",
    JSON.stringify({ lang: "zh-CN", me, selected: Object.fromEntries(ms.map((m) => [m.id, []])), imported: [] }),
  );
  const host = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(host as any);
  const root = createRoot(host);
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.ok(ok(), what);
  };
  const tree = (url: string) =>
    createElement(
      MemoryRouter,
      { initialEntries: [url] },
      createElement(
        Provider,
        null,
        createElement(
          WithMatches,
          { matches: ms },
          createElement(Probe),
          createElement(
            Routes,
            null,
            createElement(Route, { path: "/combined/:tab", element: createElement(CombinedRoute) }),
            createElement(Route, { path: "/match/:id/report/:tab", element: createElement(ReportRoute) }),
          ),
        ),
      ),
    );
  try {
    for (const action of ["cite", "replay"] as const) {
      await act(async () => root.render(tree(`/combined/overview?ids=${ids.join(",")}`)));
      await until("the merged cards", () => host.querySelector(".ta-cite") !== null);
      // (d): the picker and the section are siblings with their own keys
      assert.ok(!errors.some((e) => /same key/i.test(e)), errors.filter((e) => /same key/i.test(e)).join("\n"));
      const btn = host.querySelector<HTMLElement>(action === "cite" ? ".ta-cite" : '[data-action="replay"]')!;
      assert.ok(btn, action);
      await act(async () => btn.click());
      await until(`${action}: the rounds tab`, () => /\/report\/rounds\?/.test(where));
      const url = new URL(where, "http://x");
      const m = ms.find((x) => url.pathname.includes(encodeURIComponent(x.id)))!;
      const star = m.players.find((p) => p.account === me)!;
      assert.equal(url.searchParams.get("player"), star.key, `${action}: ${where}`);
      await act(async () => new Promise((r) => setTimeout(r, 40)));
      assert.equal(host.querySelector(".sticky-foot"), null, `${action}: not the scoreboard`);
      await act(async () => root.render(createElement("div")));
    }
    // (d): a new set still remounts the picker (its open state resets)
    await act(async () => root.render(tree(`/combined/overview?ids=${ids.join(",")}`)));
    await until("the picker", () => host.querySelector(".ta-pick .ta-head .btn") !== null);
    await act(async () => host.querySelector<HTMLElement>(".ta-pick .ta-head .btn")!.click());
    assert.ok(host.querySelector(".ta-picks"), "opened");
    await act(async () => nav!(`/combined/overview?ids=${other.join(",")}`));
    await act(async () => new Promise((r) => setTimeout(r, 40)));
    assert.equal(host.querySelector(".ta-picks"), null, "a new set mounts a new (closed) picker");
    assert.ok(!errors.some((e) => /same key/i.test(e)), "no duplicate key after the set changed");
  } finally {
    console.error = origError;
    await act(async () => root.unmount());
    host.remove();
  }
});
