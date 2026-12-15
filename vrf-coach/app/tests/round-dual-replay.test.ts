// TA-4b phase 2 (handoff/TA-4b-round-dual-replay.md): the round review page rendered by the App's own code over the
// real reader responses of the 13 local matches (`round_replay` / `replay_round` dumps, with coordinates, outside the
// repository; written by the ignored Rust test `dump_for_the_dual_replay_page`). Without the dumps the page cases are
// skipped and say so; the unit cases always run.
//
// Covers phase 2 item 4 (openPlan wiring from the page, the 1-based link round vs the 0-based replay round) and the
// orchestrator's Neon copy ruling: blocks 1-5 (each case fails without its fix) and the accepted suggestions that
// change behaviour (6 no_table, 14 `fb` stops only the right pane, 16 the generic text-only line).
//
// The page reads its data through backend.ts exactly as the development preview does (VITE_ROUND_QA): this file
// serves the dumps from an in-process HTTP server and points backend.ts at it (Node has no Vite `import.meta.env`).
// The server can withhold a file (404) or rewrite a response, standing in for the read states.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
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
      // tsx has compiled the module already: point the QA reader at this file's server, and use the preview stand-in
      // for the local assessment (the kill places of the sentences), as `npm run dev` does.
      let src = String(out.source);
      const qa = /const roundQa\s*=[^;]*;/;
      const pv = /const preview\s*=\s*import\.meta\.env\?\.DEV\s*\?/;
      if (!qa.test(src) || !pv.test(src)) throw Error("backend.ts: the QA / preview switch moved; update this test");
      src = src.replace(qa, "const roundQa = globalThis.__ROUND_QA;").replace(pv, "const preview = true ?");
      return { ...out, source: src };
    }
    if (/\/src\/replay-canvas\.tsx$/.test(new URL(url).pathname)) {
      // TD-3 fix 1 (B1): record the options each canvas is rendered with (the zoom crop is one of them)
      const src = String(out.source);
      const hook = /current\.current\s*=\s*options;/;
      if (!hook.test(src)) throw Error("replay-canvas.tsx: the options ref moved; update this test");
      return { ...out, source: src.replace(hook, "current.current = options; globalThis.__paneOptions?.(options);") };
    }
    return out;
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
// a canvas that accepts every call (the page's drawing is checked in the browser tests, not here)
const noop = new Proxy(
  {},
  { get: (_, k) => (k === "measureText" ? () => ({ width: 10 }) : k === "canvas" ? undefined : () => undefined), set: () => true },
);
(window as any).HTMLCanvasElement.prototype.getContext = () => noop;
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  matchMedia: window.matchMedia.bind(window),
  devicePixelRatio: 1,
  Image: window.Image,
  IS_REACT_ACT_ENVIRONMENT: true,
  // no frames: nothing animates in this file (playback is the browser tests' job)
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => undefined,
});

const DUMP = path.join(process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach"), "qa/TA-4b/dump");
const haveDump = existsSync(path.join(DUMP, "03a473ff", "Blue.json"));
const skip = !haveDump && `no dumps in ${DUMP}`;

// ---- the dump server ----------------------------------------------------------------------------------------------
const LEVELS_DIR = path.join(process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach"), "qa/TD-2/dump");
/** TD-3 fix 1: serve `<mid8>/<team>.levels.json` from the TD-2 dumps (off by default: the other cases keep today's page). */
const levelsServed = { on: false };
const withheld = new Set<string>();
const rewrite = new Map<string, (j: any) => any>();
const requested: string[] = [];
const server = http.createServer((req, res) => {
  const file = decodeURIComponent(new URL(req.url!, "http://x").pathname.slice(1));
  requested.push(file);
  const full = levelsServed.on && file.endsWith(".levels.json") ? path.join(LEVELS_DIR, file) : path.join(DUMP, file);
  if (withheld.has(file) || !existsSync(full) || !(full.startsWith(DUMP) || full.startsWith(LEVELS_DIR))) {
    res.writeHead(404, { "access-control-allow-origin": "*" });
    return res.end();
  }
  let body = readFileSync(full, "utf8");
  const fn = rewrite.get(file);
  if (fn) body = JSON.stringify(fn(JSON.parse(body)));
  res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(body);
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
(globalThis as any).__ROUND_QA = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(() => server.close());

const { Provider } = await import("../src/state");
const { fixtures } = await import("../src/preview");
const { RoundDualReplay, paneState, tagKey, noReplayReason } = await import("../src/round-dual-replay");
const { encodeLink } = await import("../src/round-link");
const { hasSmoker } = await import("../src/round-review-text");
const { text } = await import("../src/i18n");
import type { Round, TeamResponse, View } from "../src/round-review";

const LANGS = ["zh-CN", "en"] as const;
type Lang = (typeof LANGS)[number];
const byStem = (stem: string) => fixtures.find((m) => m.id.slice(0, 8) === stem)!;
const resp = (stem: string, team: string) => JSON.parse(readFileSync(path.join(DUMP, stem, `${team}.json`), "utf8")) as TeamResponse;
const agentsOf = (stem: string, team: string, r: number) =>
  (JSON.parse(readFileSync(path.join(DUMP, stem, `r${r}.json`), "utf8")).players as { team: string; agent_en: string }[])
    .filter((p) => p.team === team)
    .map((p) => p.agent_en);

/** Render the page at a link and wait until it has answered (ready or a read card); returns the host. */
async function page(
  stem: string,
  link: { team: "Red" | "Blue"; r: number; p?: string; a?: string; sub?: string },
  opts: { lang?: Lang; theme?: string; level?: string; until?: (host: HTMLElement) => boolean } = {},
) {
  const m = byStem(stem);
  window.localStorage.setItem(
    "demo-coach-settings",
    JSON.stringify({
      lang: opts.lang ?? "zh-CN",
      theme: opts.theme ?? "dark",
      selected: {},
      imported: [],
      ...(opts.level ? { tacticsDetail: opts.level } : {}),
    }),
  );
  const host = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(host as any);
  const root = createRoot(host);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
  try {
    await act(async () =>
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [encodeLink({ m: m.id, ...link })] },
          createElement(Provider, null, createElement(RoundDualReplay, { m, ally: link.team })),
        ),
      ),
    );
    const settled = () => {
      const el = host.querySelector(".ta-review");
      if (!el || el.getAttribute("data-phase") === "loading" && !el.classList.contains("rr-page")) return false;
      // a round page waits for its tracks (the left pane, or the reason line) before it is judged
      if (el.classList.contains("rr-page") && el.querySelector(".rr-duo")) {
        return !!el.querySelector('[data-side="L"] canvas') || !!el.querySelector(".rr-note");
      }
      return true;
    };
    for (let i = 0; i < 300 && !settled(); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    for (let i = 0; i < 100 && opts.until && !opts.until(host); i++) await act(async () => new Promise((r) => setTimeout(r, 10)));
    await act(async () => new Promise((r) => setTimeout(r, 30)));
  } finally {
    console.error = origError;
  }
  return {
    host,
    errors,
    el: () => host.querySelector(".ta-review") as HTMLElement,
    done: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
const ui = (lang: Lang, k: string, v: Record<string, unknown> = {}) => text(lang, `round_review.${k}`, v);
const tw = (lang: Lang, k: string, v: Record<string, unknown> = {}) => text(lang, `teamwork:replay.${k}`, v);
function reset() {
  withheld.clear();
  rewrite.clear();
  requested.length = 0;
}

// ---- unit (always run) --------------------------------------------------------------------------------------------
test("unit: pane state pill, moment tag and the reason line follow the rules of the ruling", () => {
  const v = (x: Partial<View>) => ({ p: "x", st: "sim", read: "ok", sel: [], t0: 0, t1: 1, ...x }) as View;
  assert.equal(paneState(v({}), true, false), "sim");
  assert.equal(paneState(v({}), false, false), "text", "cannot play, no picture: text");
  assert.equal(paneState(v({}), false, true), "static", "a drawn static scene says static (block 4)");
  assert.equal(paneState(v({ st: "text" }), false, true), "static");
  assert.equal(paneState(v({ read: "not_assessed", p: null, st: "none" }), false, false), "not_assessed");
  assert.equal(tagKey("smoke_hold", true), "smoke_hold");
  assert.equal(tagKey("smoke_hold", false), "smoke_hold_no_smoker", "block 3");
  assert.equal(tagKey("hold", false), "hold");
  const r = (x: Partial<Round>) => ({ r: 1, v: 3, read: "ok", score: [0, 0], views: [], ...x }) as Round;
  assert.equal(noReplayReason(r({ tracks: false, tracks_why: "no_table" }), v({}), false), "no_table");
  assert.equal(noReplayReason(r({ tracks: true }), v({}), false), "no_replay", "the tracks request failed");
  assert.equal(noReplayReason(r({ tracks: true }), v({ fb: "kill_marker" }), true), "fb_kill_marker");
  assert.equal(noReplayReason(r({ tracks: true }), v({}), true), null);
  // every reason the reader can give has its line (suggestion 6: no_table used to throw)
  for (const lang of LANGS)
    for (const why of ["no_table", "no_replay", "no_frames", "fb_kill_marker", "fb_no_position"])
      assert.ok(tw(lang, `tracks.${why}`).length > 10, `${lang} ${why}`);
});

test("block 1 (unit): auto-pause is one full phrase per width, never prefix + suffix", () => {
  assert.equal(ui("en", "autopause"), "Auto-pause");
  assert.equal(ui("en", "autopause_long"), "Auto-pause at key moments");
  assert.equal(ui("zh-CN", "autopause"), "自动暂停");
  assert.equal(ui("zh-CN", "autopause_long"), "关键时刻自动暂停");
  const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-controls \.chk \.short \{ display: none; \}/, "desktop hides the short phrase");
  const narrow = css.slice(css.indexOf("@media (max-width: 819px)", css.indexOf(".rr-controls")));
  assert.match(narrow, /\.rr-controls \.chk \.long \{ display: none; \}|\.rr-controls \.chk \.long \{/, "narrow hides the long phrase");
  assert.match(narrow, /\.rr-controls \.chk \.short \{ display: inline; \}/, "narrow shows the short phrase");
});

// ---- the page over the real responses ----------------------------------------------------------------------------
test("TD-3 fix 1 (B1, U8): the zoom area of the real replay is the same at Simple / Standard / Detailed (03a473ff Blue R13, R2)", { skip: skip || (!existsSync(path.join(LEVELS_DIR, "03a473ff", "Blue.levels.json")) && "no TD-2 level dumps") }, async () => {
  reset();
  levelsServed.on = true;
  const seen: { label?: string; crop?: number[] }[] = [];
  (globalThis as any).__paneOptions = (o: { label?: string; crop?: number[] }) => void seen.push({ label: o.label, crop: o.crop });
  try {
    for (const r of [13, 2]) {
      const crops: Record<string, string> = {};
      const moments: Record<string, number> = {};
      for (const level of ["simple", "default", "detailed"]) {
        const pg = await page("03a473ff", { team: "Blue", r }, { level, until: (h) => h.querySelector(".ta-review")?.getAttribute("data-levels") === "ok" });
        const el = pg.el();
        assert.equal(el.getAttribute("data-level"), level);
        assert.equal(el.getAttribute("data-levels"), "ok", `R${r} ${level}: the level facts are read`);
        const zoomIn = [...el.querySelectorAll(".seg button")].find((b) => b.textContent === ui("zh-CN", "zoom_in")) as HTMLButtonElement;
        assert.ok(zoomIn, "the zoom button");
        seen.length = 0;
        await act(async () => zoomIn.click());
        await act(async () => new Promise((res) => setTimeout(res, 30)));
        const left = seen.filter((o) => o.label === ui("zh-CN", "actual") && o.crop);
        assert.ok(left.length > 0, `R${r} ${level}: the left canvas got a crop`);
        crops[level] = JSON.stringify(left[left.length - 1].crop);
        moments[level] = el.querySelectorAll("button[data-t]").length;
        await pg.done();
      }
      // the level did filter the narration here (else this case would prove nothing)
      assert.ok(moments.simple < moments.detailed, `R${r}: Simple shows fewer moments than Detailed`);
      // only equal / not equal is recorded (no map fractions in the output)
      const same = crops.simple === crops.detailed && crops.default === crops.detailed;
      assert.ok(same, `R${r}: the left canvas crop differs between levels (simple=detailed ${crops.simple === crops.detailed}, default=detailed ${crops.default === crops.detailed})`);
    }
  } finally {
    levelsServed.on = false;
    delete (globalThis as any).__paneOptions;
  }
});

test("block 1: the page renders both full phrases, each in its own element", { skip }, async () => {
  reset();
  for (const lang of LANGS) {
    const p = await page("03a473ff", { team: "Blue", r: 13 }, { lang });
    try {
      const chk = p.host.querySelector(".rr-controls .chk")!;
      assert.equal(chk.querySelector(".long")?.textContent, ui(lang, "autopause_long"));
      assert.equal(chk.querySelector(".short")?.textContent, ui(lang, "autopause"));
      assert.doesNotMatch(chk.textContent!, /Key-moment|^\s*pause/);
    } finally {
      await p.done();
    }
  }
});

test("phase 2 item 4: openPlan from the page — linked principle, anchor, merged sub-anchor, no-p link; 1-based link r vs 0-based replay round", { skip }, async () => {
  reset();
  const R = resp("03a473ff", "Blue").rounds.find((x) => x.r === 13)!;
  const timeOf = (key: string) => {
    for (const mo of R.moments ?? []) {
      if (mo.id === key) return mo.t;
      for (const c of mo.c ?? []) if (c[1] === key) return c[2];
    }
    throw Error(key);
  };
  const clamp = (t: number, v: View) => Math.max(v.t0, Math.min(v.t1, t));
  const trade = R.views.find((v) => v.p === "entry_trade_spacing")!;
  // the trade card: its principle on the right although the round's default is the execute simulation
  assert.notEqual(R.views[0].p, "entry_trade_spacing");
  for (const [link, view, at] of [
    [{ p: "entry_trade_spacing", a: "kill:98" }, "entry_trade_spacing", timeOf("kill:98")],
    [{ p: "exec_smoke_and_flash", a: "entry:13", sub: "exec:13" }, "exec_smoke_and_flash", 1230866],
    [{ a: "entry:13" }, R.views[0].p, timeOf("entry:13")],
  ] as const) {
    const p = await page("03a473ff", { team: "Blue", r: 13, ...link });
    try {
      const el = p.el();
      assert.equal(el.getAttribute("data-r"), "13");
      assert.equal(el.getAttribute("data-view"), view, JSON.stringify(link));
      const v = R.views.find((x) => x.p === view)!;
      assert.equal(Number(el.getAttribute("data-clock")), clamp(at - 2000, v), JSON.stringify(link));
    } finally {
      await p.done();
    }
  }
  assert.equal(timeOf("exec:13"), 1230866, "the merged sub-anchor keeps its own time");
  void trade;
  // the replay round: link r = 13 asks for the 0-based round 12 (the dump names files from 1, r13 = round_number 12)
  requested.length = 0;
  {
    const p = await page("03a473ff", { team: "Blue", r: 13 });
    try {
      assert.ok(requested.includes("03a473ff/r13.json"), requested.join(" "));
      assert.ok(p.host.querySelector('[data-side="L"] canvas'), "the left pane plays round 13's tracks");
    } finally {
      await p.done();
    }
  }
  // tracks of another round under that name are refused (round_number 13 ≠ 12): no animation, never a wrong round
  rewrite.set("03a473ff/r13.json", () => JSON.parse(readFileSync(path.join(DUMP, "03a473ff", "r14.json"), "utf8")));
  {
    const p = await page("03a473ff", { team: "Blue", r: 13 });
    try {
      assert.equal(p.host.querySelector('[data-side="L"] canvas'), null);
      assert.equal(p.host.querySelector(".rr-note")?.getAttribute("data-noreplay"), "no_replay");
    } finally {
      await p.done();
    }
  }
  reset();
});

test("block 2: the could_group tag says 'regroup timing', never 'could regroup', also for short / late", { skip }, async () => {
  reset();
  for (const [stem, r, status] of [["1a35fead", 9, "late"], ["56562afd", 1, "short"]] as const) {
    const R = resp(stem, "Blue").rounds.find((x) => x.r === r)!;
    const v = R.views.find((x) => (x.rm ?? []).some((m) => m.kind === "could_group"))!;
    assert.equal(v.rm!.find((m) => m.kind === "could_group")!.f.status, status);
    for (const lang of LANGS) {
      const p = await page(stem, { team: "Blue", r, p: v.p! }, { lang });
      try {
        const tag = p.host.querySelector('.mlist.fix .mtag[data-k="could_group"]');
        assert.ok(tag, `${stem} R${r} ${lang}: the tag is shown`);
        assert.equal(tag!.textContent, lang === "zh-CN" ? "集合时机" : "Regroup timing");
        assert.doesNotMatch(tag!.textContent!, /可以|Could/);
      } finally {
        await p.done();
      }
    }
  }
});

test("block 3: smoke_hold without a smoker is tagged 'wait at the doorstep'; with a smoker 'wait for smoke'", { skip }, async () => {
  reset();
  const places: { stem: string; team: "Red" | "Blue"; r: number; p: string; smoker: boolean }[] = [];
  for (const stem of readdirSync(DUMP).filter((d) => /^[0-9a-f]{8}$/.test(d)).sort())
    for (const team of ["Red", "Blue"] as const) {
      if (!existsSync(path.join(DUMP, stem, `${team}.json`))) continue;
      for (const R of resp(stem, team).rounds)
        for (const v of R.views ?? [])
          if ((v.rm ?? []).some((m) => m.kind === "smoke_hold"))
            places.push({ stem, team, r: R.r, p: v.p!, smoker: hasSmoker(agentsOf(stem, team, R.r)) });
    }
  // every smoke_hold of the 13 matches has a smoker in the team; the reader emits it for any execute simulation, so
  // the no-smoker case is the same round with the team's smokers renamed to agents without a smoke (test-only)
  const withS = places.find((x) => x.smoker)!;
  assert.ok(withS && places.length >= 10, `${places.length} places`);
  const NO_SMOKE = ["Reyna", "Jett", "Raze", "Neon", "Phoenix", "Yoru", "Iso", "Killjoy", "Cypher", "Sage", "Chamber", "Deadlock", "Vyse"].filter(
    (a) => !hasSmoker([a]),
  );
  const ag = agentsOf(withS.stem, withS.team, withS.r);
  const free = NO_SMOKE.filter((a) => !ag.includes(a));
  const swap = new Map(ag.filter((a) => hasSmoker([a])).map((a, i) => [a, free[i]] as const));
  assert.ok(swap.size >= 1 && [...swap.values()].every(Boolean), "replacement agents");
  const renamed = ag.map((a) => swap.get(a) ?? a);
  assert.equal(hasSmoker(renamed), false);
  const file = `${withS.stem}/r${withS.r}.json`;
  const without = { ...withS, smoker: false, file };
  for (const lang of LANGS)
    for (const pl of [without, withS]) {
      rewrite.clear();
      if (!pl.smoker)
        rewrite.set(file, (j: { players: { team: string; agent_en: string }[] }) => {
          for (const q of j.players) if (q.team === withS.team) q.agent_en = swap.get(q.agent_en) ?? q.agent_en;
          return j;
        });
      const p = await page(pl.stem, { team: pl.team, r: pl.r, p: pl.p }, { lang });
      try {
        const k = pl.smoker ? "smoke_hold" : "smoke_hold_no_smoker";
        const tag = p.host.querySelector(`.mlist.fix .mtag[data-k="${k}"]`);
        assert.ok(tag, `${pl.stem} ${pl.team} R${pl.r} ${lang}: ${k}`);
        assert.equal(tag!.textContent, ui(lang, `tag.${k}`));
        if (!pl.smoker) assert.doesNotMatch(tag!.textContent!, /等烟|smoke/);
      } finally {
        await p.done();
      }
    }
  reset();
});

test("block 4: a drawn static scene says 静态图 / Static with the static note; without a picture 文字点评 / text only", { skip }, async () => {
  for (const lang of LANGS) {
    reset();
    // tracks withheld for R13: the execute view has a stored static scene and the map scale comes from round 1
    withheld.add("03a473ff/r13.json");
    let p = await page("03a473ff", { team: "Blue", r: 13, p: "exec_smoke_and_flash" }, { lang, until: (h) => !!h.querySelector(".rr-static") });
    try {
      const R = p.host.querySelector('[data-side="R"]')!;
      assert.ok(R.querySelector(".rr-static"), `${lang}: the static picture is drawn`);
      assert.equal(R.querySelector("[data-pill]")!.getAttribute("data-pill"), "static");
      assert.equal(R.querySelector("[data-pill]")!.textContent, ui(lang, "state.static"));
      assert.equal(R.querySelector(".rr-label")!.textContent, tw(lang, "tracks.static_note"));
      assert.ok(!R.textContent!.includes(tw(lang, "state.text_label")), `${lang}: no "text only" above a picture`);
      assert.ok(!R.textContent!.includes(ui(lang, "state.text")), `${lang}: no "text review" pill above a picture`);
    } finally {
      await p.done();
    }
    // no scale either (round 1 withheld too): no picture, so it is the text card and says so
    withheld.add("03a473ff/r1.json");
    p = await page("03a473ff", { team: "Blue", r: 13, p: "exec_smoke_and_flash" }, { lang });
    try {
      const R = p.host.querySelector('[data-side="R"]')!;
      assert.equal(R.querySelector(".rr-static"), null);
      assert.equal(R.querySelector("[data-pill]")!.getAttribute("data-pill"), "text");
      assert.equal(R.querySelector(".rr-label")!.textContent, tw(lang, "state.text_label"));
    } finally {
      await p.done();
    }
  }
  reset();
});

test("block 5: no full-width punctuation in the English page (text card, other candidates, round meta); zh keeps its own", { skip }, async () => {
  for (const lang of LANGS) {
    reset();
    withheld.add("03a473ff/r13.json");
    withheld.add("03a473ff/r1.json"); // the text card with its "What to do:" head
    const p = await page("03a473ff", { team: "Blue", r: 13, p: "exec_smoke_and_flash" }, { lang });
    try {
      const card = p.host.querySelector(".rr-card")!;
      const head = card.querySelector("p b")!.textContent!;
      const others = p.host.querySelector(".others li")!.textContent!;
      const meta = p.host.querySelector(".rr-head .meta")!.textContent!;
      if (lang === "en") {
        assert.match(head, /: $/, head);
        assert.match(others, /\) ?: | \([^)]+\): /, others);
        for (const s of [head, others, meta, p.el().textContent!]) assert.doesNotMatch(s, /[：（）]/, s.slice(0, 200));
      } else {
        assert.match(head, /：$/);
        assert.match(others, /（[^）]+）：/);
        assert.match(meta, /（[^）]+）/);
      }
    } finally {
      await p.done();
    }
  }
  reset();
});

test("suggestion 6: tracks_why no_table shows its own line (it used to throw)", { skip }, async () => {
  reset();
  rewrite.set("03a473ff/Blue.json", (j: TeamResponse) => {
    const R = j.rounds.find((x) => x.r === 13)!;
    R.tracks = false;
    R.tracks_why = "no_table";
    return j;
  });
  for (const lang of LANGS) {
    const p = await page("03a473ff", { team: "Blue", r: 13 }, { lang });
    try {
      const note = p.host.querySelector(".rr-note");
      assert.equal(note?.getAttribute("data-noreplay"), "no_table");
      assert.equal(note!.textContent, tw(lang, "tracks.no_table"));
      assert.ok(!p.errors.some((e) => /Missing text key/.test(e)), p.errors.join("\n"));
      assert.ok(!requested.includes("03a473ff/r13.json"), "no tracks request when the reader says there are none");
    } finally {
      await p.done();
    }
  }
  reset();
});

test("suggestion 14: a view's fb stops only the right pane — the left keeps playing, the line says so", { skip }, async () => {
  reset();
  rewrite.set("03a473ff/Blue.json", (j: TeamResponse) => {
    const v = j.rounds.find((x) => x.r === 13)!.views.find((x) => x.p === "exec_smoke_and_flash")!;
    v.fb = "kill_marker";
    return j;
  });
  for (const lang of LANGS) {
    const p = await page("03a473ff", { team: "Blue", r: 13, p: "exec_smoke_and_flash" }, { lang });
    try {
      assert.ok(p.host.querySelector('[data-side="L"] canvas'), `${lang}: the left pane plays`);
      assert.equal(p.host.querySelector('[data-side="R"] canvas'), null, `${lang}: no simulation on the right`);
      assert.equal((p.host.querySelector("[data-play]") as HTMLButtonElement).disabled, false);
      assert.equal(p.host.querySelector(".rr-note")!.textContent, tw(lang, "tracks.fb_kill_marker"));
      assert.match(tw(lang, "tracks.fb_kill_marker"), lang === "zh-CN" ? /左边照常播放/ : /left side plays as usual/);
      assert.equal(p.host.querySelector('[data-side="R"] [data-pill]')!.getAttribute("data-pill"), "static");
    } finally {
      await p.done();
    }
  }
  reset();
});

test("suggestion 16: the generic text-only line only when no specific reason is shown", { skip }, async () => {
  reset();
  // text views of the 13 matches: with a reason line no generic line; without one, the generic line
  let withReason = 0,
    without = 0;
  for (const [stem, team, r, pr] of [
    ["03a473ff", "Red", 4, null],
    ["1a35fead", "Red", 13, null],
  ] as const) {
    const R = resp(stem, team).rounds.find((x) => x.r === r)!;
    const v = pr ? R.views.find((x) => x.p === pr)! : R.views[0];
    const p = await page(stem, { team, r, ...(v.p ? { p: v.p } : {}) });
    try {
      const card = p.host.querySelector(".rr-card");
      if (!card) continue;
      const reason = card.querySelectorAll("p.muted").length > 0 && !!card.querySelector("p.muted:not([data-text-only])");
      const generic = !!card.querySelector("[data-text-only]");
      assert.ok(!(reason && generic), `${stem} ${team} R${r}: a reason line and the generic line together`);
      if (reason) withReason++;
      else without++;
    } finally {
      await p.done();
    }
  }
  assert.ok(withReason + without > 0, "text cards were rendered");
});

// Review fix round 1 (Codex GPT 6.2 Sol review of fb09f73, research/ai2/TA-4b-review.md): the next three tests were
// written by the reviewer; the first two failed before the fix.
test("independent real replay: consecutive 1 ms moments can be stepped in both directions", { skip }, async () => {
  reset();
  const h = await page("b4bb658f", {team:"Red",r:2,p:"entry_flash_timing"});
  try {
    const readClock = () => Number(h.el().getAttribute("data-clock"));
    const results = [];
    for (const [start, button, target] of [[131871, "next", 131872], [131872, "prev", 131871]] as const) {
      const moment = h.host.querySelector<HTMLElement>(`button[data-t="${start}"]`);
      assert.ok(moment);
      await act(async () => moment.click());
      assert.equal(readClock(), start);
      await act(async () => h.host.querySelector<HTMLElement>(`button[data-act="${button}"]`)!.click());
      results.push([readClock(), target]);
      await act(async () => moment.click());
      const key = button === "next" ? "ArrowRight" : "ArrowLeft";
      await act(async () => window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles:true })));
      results.push([readClock(), target]);
    }
    console.log("adjacent-stop [actual, expected]", JSON.stringify(results));
    assert.deepEqual(results.map(([got]) => got), results.map(([,want]) => want));
  } finally {
    await h.done();
  }
});

test("independent real links: same round query after changing matches must show the second match", { skip }, async () => {
  reset();
  const {Link, Route, Routes, useParams} = await import("react-router-dom");
  const {Report} = await import("../src/pages");
  const [a, b] = ["03a473ff", "1a35fead"] as const;
  const u = (m: string) => `/match/${byStem(m).id}/report/review?v=1&team=Red&r=4`;
  const wanted = (m: string) => resp(m, "Red").rounds.find(r => r.r === 4)!.views[0].t0;
  assert.notEqual(wanted(a), wanted(b));
  function Outer() {
    const {id} = useParams();
    const match = fixtures.find(f => f.id === id)!;
    return createElement("div", null, createElement(Link, {to: u(b), id: "review-b"}, "Match B"), createElement(Report, {m: match, tab:"review"}));
  }
  const host = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.append(host as any);
  const root = createRoot(host);
  const readClock = () => Number(host.querySelector(".rr-page")?.getAttribute("data-clock"));
  const pause = () => act(async () => new Promise(r => setTimeout(r, 45)));
  try {
    await act(async () => root.render(createElement(MemoryRouter, {initialEntries: [u(a)]},
      createElement(Provider, null, createElement(Routes, null,
        createElement(Route, {path:"/match/:id/report/review", element:createElement(Outer)}))))));
    await pause();
    assert.equal(readClock(), wanted(a));
    await act(async () => host.querySelector("#review-b")!.dispatchEvent(new window.MouseEvent("click", { bubbles:true, cancelable:true, button:0 }) as any));
    await pause();
    // wait (up to 3 s) for the second match's row and tracks requests; without the fix they are never sent
    for (let i = 0; i < 60 && !(requested.includes(`${b}/Red.json`) && requested.includes(`${b}/r4.json`)); i++) await pause();
    assert.match(host.querySelector(".report-title h1")!.textContent!, new RegExp(String(byStem(b).match.map_zh)));
    console.log("second header and replay [actual clock, expected clock, requested new row, requested new tracks]",
      JSON.stringify([readClock(),wanted(b),requested.includes(`${b}/Red.json`),requested.includes(`${b}/r4.json`)]));
    assert.equal(readClock(), wanted(b));
    assert.ok(requested.includes(`${b}/Red.json`) && requested.includes(`${b}/r4.json`));
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("independent real responses: exact reader shapes reach the intended page cards", { skip }, async () => {
  const file = "03a473ff/Red.json";
  const entries: {name:string; read:string|null; r?:number; stem?:string; alter?:(j:any)=>any; withhold?:string; state?:string}[] = [
    {name:"absent round",read:"no_round",r:99},
    {name:"HTTP 404",read:"missing",withhold:file},
    {name:"no table",read:"no_table",alter:()=>({v:3,read:"missing",team:"Red",reason:"no_table",rounds:[]})},
    {name:"no rows",read:"no_rows",alter:()=>({v:3,read:"missing",team:"Red",reason:"no_rows",rounds:[]})},
    {name:"valid empty response",read:"missing",alter:j=>({...j,rounds:[]})},
    {name:"old response v1",read:"old_version",alter:j=>({...j,v:1})},
    {name:"old response v2",read:"old_version",alter:j=>({...j,v:2})},
    {name:"reader rejected old persisted data",read:"old_version",alter:()=>({v:3,read:"old_version",team:"Red",rounds:[]})},
    {name:"unsupported map",read:"unsupported_map",alter:()=>({v:3,read:"unsupported_map",team:"Red",rounds:[]})},
    {name:"duplicate agent",read:"duplicate_agent",alter:()=>({v:3,read:"missing",reason:"duplicate_agent",team:"Red",rounds:[]})},
    {name:"broken row",read:"broken_row",alter:j=>({...j,rounds:j.rounds.map((r:any)=>r.r===4?{r:4,v:3,read:"missing",reason:"broken_row",score:r.score,views:[]}:r)})},
    {name:"not assessed",read:null,stem:"1c6279a5",r:8,state:"not_assessed"},
    {name:"nothing to change",read:null,r:13,state:"none"},
    {name:"tracks not found",read:null,withhold:"03a473ff/r4.json",state:"text"},
  ];
  for (const v of entries) {
    reset();
    if (v.alter) rewrite.set(file,v.alter);
    if (v.withhold) withheld.add(v.withhold);
    const h = await page(v.stem ?? "03a473ff",{team:"Red",r:v.r ?? 4});
    try {
      assert.equal(h.host.querySelector("[data-read]")?.getAttribute("data-read") ?? null,v.read,v.name);
      assert.notEqual(h.el().getAttribute("data-r"),"1",v.name);
      if (v.state) assert.equal(h.host.querySelector('[data-side="R"] [data-pill]')?.getAttribute("data-pill"),v.state,v.name);
      if (v.withhold?.endsWith("/r4.json")) assert.ok(h.host.querySelector(".rr-note"),v.name);
      assert.deepEqual(h.errors,[],v.name);
    } finally { await h.done(); }
  }
  console.log("real response-shape component cases",entries.length);
});
