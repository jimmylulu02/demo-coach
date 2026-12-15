// TA-4b phase 2 (handoff/TA-4b-round-dual-replay.md; TEAM_ASSESSMENT Part 6 TA-4b row; ROUND_REPLAY G.2): the round
// review's dual replay in the browser preview over the real dumps of the 13 local matches, compared with the
// independent expectations that `research/ai2/round_replay_proto.py --app-expect` computes in Python from the same
// command output (reader response + tracks), never from the page.
//
//   source vrf-coach/scripts/env.sh
//   node vrf-coach/app/scripts/run.mjs rust-test -- round_replay::tests::dump_for_the_dual_replay_page --include-ignored
//   python3 vrf-coach/research/ai2/round_replay_proto.py --app-expect
//   (dump server on 1436 + development server with VITE_ROUND_QA on 1421: .claude/launch.json "app-review")
//   npx --package @playwright/cli playwright-cli -s=rr open http://127.0.0.1:1421
//   npx --package @playwright/cli playwright-cli -s=rr run-code --filename tests/round-dual-replay.browser.js
//
// The page draws into canvases; each pane's canvas keeps the last frame's `__trace` (players, kills, spike, highlight,
// labels; in memory only). Counter-examples break the page through test-only module rewrites (page.route) and must
// make the checks fail. Screenshots go to the folder named in <expect>/config.json (outside the repository).
async (page) => {
  const QA = "http://127.0.0.1:1436";
  const APP = new URL(page.url()).origin;
  const get = async (p) => {
    const r = await page.request.get(`${QA}/${p}`);
    if (!r.ok()) throw Error(`${p}: ${r.status()}`);
    return r.json();
  };
  const index = await get("_expect/index.json");
  const config = await get("_expect/config.json");
  const exp = {};
  for (const name of Object.keys(index)) exp[name] = await get(`_expect/${name}`);
  // TD-3: the tactical detail level is seeded explicitly (`?level=` on the opened URL, default `detailed` = today's full narration on
  // every round). At `default` (Standard) only the rounds TD-2 picked keep the full narration, so the run is limited to
  // them with the same expectations.
  const LEVEL = new URL(page.url()).searchParams.get("level") || "detailed";
  // leave the query first: with it, the first hash navigation of the opened page can stall past the 15 s wait
  if (new URL(page.url()).search) {
    await page.goto(`${APP}/#/import`);
    await page.locator(".side button.nav").first().waitFor({ state: "attached" }).catch(() => {});
  }
  const picks = new Map();
  const picked = async (stem, team, r) => {
    if (LEVEL !== "default") return true;
    const k = `${stem}/${team}`;
    if (!picks.has(k)) picks.set(k, new Set(((await get(`${k}.levels.json`)).picks?.rounds ?? []).map((x) => x.r)));
    return picks.get(k).has(r);
  };
  const skipped = [];
  for (const [name, e] of Object.entries(exp))
    if (!(await picked(e.mid, e.team, e.r))) {
      skipped.push(`${e.mid} ${e.team} R${e.r}`);
      delete exp[name];
    }
  const results = [];
  let section = "";
  const check = (ok, what) => {
    results.push({ ok: !!ok, what: `${section}: ${what}` });
    return !!ok;
  };

  // ---- network: withhold / rewrite dump files; break modules for the counter-examples ----------------------------
  const withheld = new Set();
  const rewrites = new Map();
  const delays = new Map();
  const requests = [];
  await page.route(`${QA}/**`, async (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    requests.push(file);
    if (delays.has(file)) await new Promise((r) => setTimeout(r, delays.get(file)));
    if (withheld.has(file)) return route.fulfill({ status: 404, body: "", headers: { "access-control-allow-origin": "*" } });
    const fn = rewrites.get(file);
    if (!fn) return route.continue();
    const res = await route.fetch();
    const body = JSON.stringify(fn(await res.json()));
    return route.fulfill({ response: res, body, headers: { ...res.headers(), "content-type": "application/json" } });
  });
  let mutation = null;
  const MUTATIONS = {
    // a dropped stop: the second stop vanishes from the page's list
    dropstop: ["if (s.at(-1) !== view.t1) s.push(view.t1);", "if (s.at(-1) !== view.t1) s.push(view.t1); s.splice(1, 1);"],
    // the edited actor not drawn while alive in the simulation
    noactor: ["if (pos) return { pos, held:", "if (pos && false) return { pos, held:"],
    // a kill after the fork shown although not whitelisted
    leakkill: ["(k.t < S.diverge || whitelist.has(k.t))", "(true)"],
    // an enemy that moves in the simulation (1 cm per 100 ms after the fork)
    moveenemy: ["return { pos: { u: m[0], v: m[1], angle: null }", "return { pos: { u: m[0] + Math.max(0, t - S.diverge) * 1e-5, v: m[1], angle: null }"],
    // a page error
    throw: ["export const FRESH_MS = 2200;", "export const FRESH_MS = 2200; setTimeout(() => { throw Error('mutation: page error'); }, 300);"],
  };
  await page.route("**/src/round-review.ts*", async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    if (mutation) {
      const [a, b] = MUTATIONS[mutation];
      if (!body.includes(a)) throw Error(`mutation ${mutation}: pattern not found`);
      body = body.replace(a, b);
    }
    return route.fulfill({ response: res, body });
  });
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));

  // ---- the App ----------------------------------------------------------------------------------------------------
  await page.goto(`${APP}/#/import`);
  const fixtures = await page.evaluate(async () =>
    (await import("/src/preview.ts")).fixtures.map((m) => ({ id: m.id, me: m.players.find((p) => p.is_me).account })),
  );
  if (fixtures.length !== 13) throw Error("Expected the 13-match preview");
  const idOf = (stem) => fixtures.find((m) => m.id.startsWith(stem)).id;
  async function seed(lang = "zh-CN", theme = "dark") {
    await page.evaluate(
      (s) => {
        history.replaceState(null, "", "#/import");
        localStorage.setItem("demo-coach-settings", JSON.stringify(s));
      },
      { lang, theme, imported: fixtures.map((m) => m.id), me: fixtures[0].me, selected: {}, tacticsDetail: LEVEL },
    );
    await page.reload();
    await page.locator(".side button.nav").first().waitFor({ state: "attached" });
  }
  const linkOf = (stem, team, r, p, a, sub) => {
    const q = new URLSearchParams({ v: "1", team, r: String(r) });
    if (p) q.set("p", p);
    if (a) q.set("a", a);
    if (sub) q.set("sub", sub);
    return `/match/${encodeURIComponent(idOf(stem))}/report/review?${q}`;
  };
  /** Open a link and wait for the page (ready, or a read card). */
  async function open(stem, team, r, p, a, sub, { lang, theme, width = 1280, height = 900, reload = false } = {}) {
    await page.setViewportSize({ width, height });
    if (lang || theme || reload) await seed(lang, theme);
    await page.evaluate((h) => (location.hash = `#${h}`), linkOf(stem, team, r, p, a, sub));
    await page
      .waitForFunction(
        () => {
          if (document.querySelector("[data-read]")) return true;
          const el = document.querySelector(".rr-page");
          return !!el && el.getAttribute("data-phase") === "ready";
        },
        null,
        { timeout: 15000 },
      )
      .catch(async () => {
        const st = await page.evaluate(() => {
          const el = document.querySelector(".ta-review");
          return el ? `${el.className} phase=${el.getAttribute("data-phase")} r=${el.getAttribute("data-r")} ${el.textContent.slice(0, 120)}` : `no page: ${location.hash}`;
        });
        throw Error(`open ${stem} ${team} R${r} ${p ?? ""}: not ready (${st})`);
      });
    await frames(2);
  }
  const frames = (n = 2) => page.evaluate((n) => new Promise((r) => { const f = (k) => (k ? requestAnimationFrame(() => f(k - 1)) : r()); f(n); }), n);
  const traces = () =>
    page.evaluate(() => {
      const of = (s) => document.querySelector(`[data-side="${s}"] canvas`)?.__trace ?? null;
      const el = document.querySelector(".rr-page");
      return { clock: Number(el?.getAttribute("data-clock")), L: of("L"), R: of("R") };
    });
  /** Seek both panes through the timeline input; returns the traces of the next frame. */
  async function seek(t) {
    await page.evaluate((t) => {
      const el = document.querySelector('.rr-scrub input[type="range"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, String(t));
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, t);
    await frames(2);
    return traces();
  }
  /** Seek many times inside the page (one evaluate) and return the right pane's trace per time. */
  const sweep = (ts) =>
    page.evaluate(async (ts) => {
      const el = document.querySelector('.rr-scrub input[type="range"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      const cv = (s) => document.querySelector(`[data-side="${s}"] canvas`);
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const out = [];
      for (const t of ts) {
        set.call(el, String(t));
        el.dispatchEvent(new Event("input", { bubbles: true }));
        await frame();
        const R = cv("R").__trace,
          L = cv("L").__trace;
        out.push({ t, rt: R.t, lt: L.t, players: R.players, kills: R.kills });
      }
      return out;
    }, ts);
  const shot = (name) => page.screenshot({ path: `${config.shots}/${name}.png` });

  // the comparison of a drawn right-pane frame with a Python snapshot
  const near = (a, b, tol) => Math.abs(a - b) <= tol;
  function snapBad(got, want, tol) {
    const bad = [];
    if (got.spike !== want.spike) bad.push(`spike ${got.spike} != ${want.spike}`);
    const k = (xs) => JSON.stringify([...xs].map((x) => [x[0], x[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]));
    if (k(got.kills) !== k(want.kills)) bad.push(`kills ${k(got.kills)} != ${k(want.kills)}`);
    if (JSON.stringify(got.hot) !== JSON.stringify(want.hot)) bad.push(`hot ${got.hot} != ${want.hot}`);
    const link = got.notes.link ?? null;
    if (JSON.stringify(link) !== JSON.stringify(want.link)) bad.push(`link ${JSON.stringify(link)} != ${JSON.stringify(want.link)}`);
    if (!!got.notes.spike_hl !== want.spike_hl) bad.push(`spike_hl ${!!got.notes.spike_hl} != ${want.spike_hl}`);
    bad.push(...playersBad(got.players, want.players, tol));
    return bad;
  }
  function playersBad(got, want, tol) {
    const bad = [];
    for (const [ps, w] of Object.entries(want)) {
      const g = got[ps] ?? ["none"];
      if (g[0] !== w[0] || (w[1] && !(near(g[1][0], w[1][0], tol) && near(g[1][1], w[1][1], tol))))
        bad.push(`player ${ps}: ${JSON.stringify(g)} != ${JSON.stringify(w)}`);
    }
    return bad;
  }

  let fatal = null;
  try {
  // ---- 1. every case: stops, sync, seeks, keys, clicks, portraits ---------------------------------------------------
  await seed("zh-CN", "dark");
  for (const [name, e] of Object.entries(exp)) {
    section = `${e.mid} ${e.team} R${e.r} ${e.p ?? "none"}`;
    await open(e.mid, e.team, e.r, e.default ? undefined : e.p);
    const pg = await page.evaluate(() => {
      const el = document.querySelector(".rr-page");
      return { view: el.getAttribute("data-view"), state: el.getAttribute("data-state"), t0: Number(el.getAttribute("data-clock")) };
    });
    check(pg.view === (e.p ?? "none"), `right pane principle ${pg.view} (expected ${e.p})`);
    // the page's stops, one ⏭ at a time from t0: both panes at each stop
    await seek(e.t0);
    const got = [];
    let sync = true;
    for (let i = 0; i < 40; i++) {
      await page.click('[data-act="next"]');
      await frames(2);
      const tr = await traces();
      got.push(tr.clock);
      if (tr.L.t !== tr.clock || (tr.R && tr.R.t !== tr.clock)) sync = false;
      if (tr.clock >= e.t1) break;
    }
    check(JSON.stringify(got) === JSON.stringify(e.stops), `⏭ stops = the independent stops (${e.stops.length}) got ${got.length}`);
    check(sync, "both panes drew the same instant at every stop");
    // ← back one stop
    await page.keyboard.press("ArrowLeft");
    await frames(2);
    const back = await traces();
    check(back.clock === e.stops.at(-2) && back.L.t === back.clock && (!back.R || back.R.t === back.clock), `← moves both panes to the previous stop (${back.clock})`);
    await page.keyboard.press("ArrowRight");
    await frames(2);
    check((await traces()).clock === e.t1, "→ moves both panes to the next stop");
    // drag to the middle
    const mid = Math.round((e.t0 + e.t1) / 2);
    const dr = await seek(mid);
    check(dr.clock === mid && dr.L.t === mid && (!dr.R || dr.R.t === mid), `drag seeks both panes (${dr.clock})`);
    // click each listed moment in either column
    const ts = await page.evaluate(() => [...document.querySelectorAll(".rr-texts .mlist button[data-t]")].map((b) => Number(b.dataset.t)));
    let clicks = 0;
    for (let i = 0; i < ts.length; i++) {
      await page.locator(".rr-texts .mlist button[data-t]").nth(i).click();
      await frames(2);
      const tr = await traces();
      if (tr.clock === Math.max(e.t0, Math.min(e.t1, ts[i])) && tr.L.t === tr.clock && (!tr.R || tr.R.t === tr.clock)) clicks++;
    }
    check(ts.length > 0 && clicks === ts.length, `clicking ${ts.length} listed moments seeks both panes (${clicks})`);
    // portraits: decoded before ready, no letter fallback where a portrait exists
    const tr = await traces();
    const letters = [...(tr.L?.letters ?? []), ...(tr.R?.letters ?? [])];
    check(tr.L.icons > 0 && letters.length === 0, `real portraits: ${tr.L.icons} drawn, letter fallbacks: ${letters.join(", ") || "none"}`);
  }

  // ---- 2. autopause: a real playback stops at each stop; off plays through once -----------------------------------
  {
    const e = exp["03a473ff-Blue-13-exec_smoke_and_flash.json"];
    section = "playback 03a473ff Blue R13";
    await open("03a473ff", "Blue", 13);
    await page.locator('.rr-speed button[data-v="4"]').click();
    await seek(e.t0);
    const paused = [];
    const playOnce = async () => {
      const before = Number(await page.locator(".rr-page").getAttribute("data-clock"));
      await page.click("[data-play]");
      // stopped again, and moved (a click right after a pause must not read the old clock)
      await page.waitForFunction(
        (before) => !document.querySelector("[data-play]").textContent.includes("⏸") && Number(document.querySelector(".rr-page").getAttribute("data-clock")) !== before,
        before,
        { timeout: 30000 },
      );
    };
    for (let i = 0; i < 40; i++) {
      await playOnce();
      await frames(2);
      const tr = await traces();
      paused.push(tr.clock);
      if (tr.clock >= e.t1) break;
    }
    check(JSON.stringify(paused) === JSON.stringify(e.stops), `autopause on: paused at ${paused.length} stops = the expected ${e.stops.length} (${paused} vs ${e.stops})`);
    await page.locator(".rr-controls .chk input").uncheck();
    await seek(e.t0);
    await playOnce();
    check((await traces()).clock === e.t1, "autopause off: one run to the end");
    await page.locator(".rr-controls .chk input").check();
  }

  // ---- 3. simulations: every 20 ms, the snapshots, backwards ----------------------------------------------------------
  for (const [name, e] of Object.entries(exp)) {
    if (!e.sim) continue;
    section = `sim ${e.mid} ${e.team} R${e.r}`;
    await open(e.mid, e.team, e.r, e.default ? undefined : e.p);
    const S = e.sim;
    const tol = Math.abs(S.x_multiplier) * 1.0; // 0.01 m = 1 game unit
    const rows = await sweep(S.series.map((x) => x[0]));
    let off = 0,
      enemyMoves = 0,
      leaks = 0,
      missing = 0,
      unsync = 0;
    const bad = [];
    rows.forEach((row, i) => {
      const want = S.series[i][1];
      if (row.rt !== row.t || row.lt !== row.t) unsync++;
      for (const ps of S.edited) {
        const w = want[ps],
          g = row.players[ps] ?? ["none"];
        if (w[0] === "pos" && g[0] !== "pos") missing++;
        if (w[1] && g[1] && (Math.abs(g[1][0] - w[1][0]) > tol || Math.abs(g[1][1] - w[1][1]) > tol)) off++;
      }
      for (const [ps, at] of Object.entries(S.enemies)) {
        const g = row.players[ps];
        if (!g || g[0] !== "still" || Math.abs(g[1][0] - at[0]) > 1e-6 || Math.abs(g[1][1] - at[1]) > 1e-6) enemyMoves++;
      }
      for (const k of row.kills) if (k[0] >= S.D && !S.white.includes(k[0])) leaks++;
      const pb = playersBad(row.players, want, tol);
      if (pb.length && bad.length < 3) bad.push(`${row.t}: ${pb[0]}`);
    });
    check(unsync === 0, `${rows.length} samples drawn at their time on both panes (${unsync} off)`);
    check(off === 0 && missing === 0, `edited players on their own track every 20 ms (≤ 0.01 m): ${off} off, ${missing} not drawn`);
    check(enemyMoves === 0, `enemies never move (${enemyMoves})`);
    check(leaks === 0, `0 kills outside the whitelist after the fork (${leaks})`);
    check(bad.length === 0, `every player every 20 ms equals the expectation ${bad.join(" | ")}`);
    for (const [k, want] of Object.entries(S.snap)) {
      const tr = await seek(want.t);
      const b = snapBad(tr.R, want, tol);
      check(b.length === 0, `snapshot ${k} equals the expectation ${b.slice(0, 2).join(" | ")}`);
    }
    await seek(e.t1);
    const bk = await seek(S.snap["D-1"].t);
    const b = snapBad(bk.R, S.snap["D-1"], tol);
    check(b.length === 0, `dragging back from the end to D-1 recomputes ${b.slice(0, 2).join(" | ")}`);
    if (S.snap.post_obj) check(S.snap.post_obj.spike === "ref" ? (await seek(S.snap.post_obj.t)).R.spike === "ref" : true, "post-fork plant: the dashed timed triangle");
  }

  // ---- 4. labels: no overlap, inside the square; highlighted players and correction marks present ----------------
  {
    let frames_ = 0,
      overlaps = [],
      outside = [],
      absent = [];
    for (const [name, e] of Object.entries(exp)) {
      if (e.st !== "sim" && e.st !== "cue") continue;
      section = `labels ${e.mid} ${e.team} R${e.r}`;
      const resp = await get(`${e.mid}/${e.team}.json`);
      const view = resp.rounds.find((x) => x.r === e.r).views.find((v) => v.p === e.p);
      const ovs = [...(view.sim?.overlays ?? []), ...(view.cue_draw?.overlays ?? [])];
      await open(e.mid, e.team, e.r, e.default ? undefined : e.p);
      for (const t of e.stops) {
        const tr = await seek(t);
        for (const side of ["L", "R"]) {
          const x = tr[side];
          if (!x) continue;
          frames_++;
          const [vx, vy, cw] = x.view;
          const hit = (a, b) => a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
          x.labels.forEach((l, i) => {
            const b = l.b;
            if (b[0] < vx - 0.5 || b[1] < vy - 0.5 || b[0] + b[2] > vx + cw + 0.5 || b[1] + b[3] > vy + cw + 0.5) outside.push(`${section} ${side} ${t} "${l.s}"`);
            if (x.reserved.some((r) => hit(b, r))) overlaps.push(`${section} ${side} ${t} "${l.s}" on an icon`);
            if (x.labels.slice(0, i).some((m) => hit(b, m.b))) overlaps.push(`${section} ${side} ${t} "${l.s}" on a label`);
          });
          for (const id of x.hot) if ((x.players[id] ?? ["none"])[0] === "none") absent.push(`${section} ${side} ${t} hot ${id} not drawn`);
          if (side === "R")
            for (const o of ovs) {
              if (x.tc < o.from || x.tc > o.to) continue;
              if (view.st === "sim" && t < view.sim.diverge) continue;
              const drawn = [].concat(x.notes.ov ?? []);
              const needsActor = o.actor !== undefined;
              if (needsActor && (x.players[o.actor] ?? ["none"])[0] !== "pos") continue; // marked on a drawn actor only
              if (!drawn.includes(o.type)) absent.push(`${section} R ${t} ${o.type} not drawn`);
            }
        }
      }
      if (view.st === "cue" && view.cue_draw?.band) check(await page.locator(".rr-ticks .band").count() === 1, "the time window band is on the timeline");
    }
    section = "labels";
    check(frames_ > 0 && overlaps.length === 0, `${frames_} key-moment frames: labels overlap nothing (${overlaps.length}) ${overlaps.slice(0, 6).join(" | ")}`);
    check(outside.length === 0, `labels stay inside the canvas ${outside.slice(0, 3).join(" | ")}`);
    check(absent.length === 0, `highlighted players and correction marks drawn ${absent.slice(0, 3).join(" | ")}`);
  }

  // ---- 5. links ------------------------------------------------------------------------------------------------
  {
    section = "links";
    const R = (await get("03a473ff/Blue.json")).rounds.find((x) => x.r === 13);
    const timeOf = (key) => {
      for (const m of R.moments) {
        if (m.id === key) return m.t;
        for (const c of m.c ?? []) if (c[1] === key) return c[2];
      }
    };
    const viewOf = (p) => R.views.find((v) => v.p === p);
    const clamp = (t, v) => Math.max(v.t0, Math.min(v.t1, t));
    for (const [p, a, sub, want, at, what] of [
      ["entry_trade_spacing", "kill:98", null, "entry_trade_spacing", timeOf("kill:98"), "the linked principle and its anchor"],
      ["exec_smoke_and_flash", "entry:13", "exec:13", "exec_smoke_and_flash", 1230866, "the merged sub-anchor's own time"],
      ["entry_not_dry", "entry:13", null, "entry_not_dry", timeOf("entry:13"), "a text-only principle"],
      [null, "entry:13", null, R.views[0].p, timeOf("entry:13"), "a key-round link without p: the default view"],
    ]) {
      await open("03a473ff", "Blue", 13, p, a, sub);
      const el = await page.evaluate(() => ({ view: document.querySelector(".rr-page").getAttribute("data-view"), clock: Number(document.querySelector(".rr-page").getAttribute("data-clock")) }));
      check(el.view === want && el.clock === clamp(at - 2000, viewOf(want)), `${what}: ${el.view} at ${el.clock}`);
    }
    // 看这条: keeps the clock, pauses
    await open("03a473ff", "Blue", 13, "entry_trade_spacing", "kill:98");
    await page.click("[data-play]");
    await page.waitForTimeout(300);
    const before = Number(await page.locator(".rr-page").getAttribute("data-clock"));
    const others = await page.locator(".others .sw").count();
    let kept = 0;
    const detail = [];
    for (let i = 0; i < others; i++) {
      // read the clock and click in one task: while playing (the first switch) the clock may still move by one frame
      const { c0, p, wasPlaying } = await page.evaluate((i) => {
        const b = document.querySelectorAll(".others .sw")[i];
        const c0 = Number(document.querySelector(".rr-page").getAttribute("data-clock"));
        const wasPlaying = document.querySelector("[data-play]").textContent.includes("⏸");
        b.click();
        return { c0, p: b.dataset.p, wasPlaying };
      }, i);
      await frames(2);
      const st = await page.evaluate(() => ({ view: document.querySelector(".rr-page").getAttribute("data-view"), clock: Number(document.querySelector(".rr-page").getAttribute("data-clock")), playing: document.querySelector("[data-play]").textContent.includes("⏸") }));
      const ok = st.view === p && st.clock - c0 >= 0 && st.clock - c0 <= (wasPlaying ? 250 : 0) && !st.playing;
      if (ok) kept++;
      detail.push(`${p}: ${c0}→${st.clock}${st.playing ? " playing" : ""}`);
    }
    check(before > 0 && others > 0 && kept === others, `看这条 to ${others} other candidates keeps the clock and pauses (${kept}: ${detail.join(", ")})`);
    // a link error: a "cannot open" card, never round 1
    await page.evaluate(() => (location.hash = location.hash.replace(/v=1/, "v=9")));
    await page.waitForSelector('.ta-review[data-link-ok="false"]');
    check(await page.locator(".rr-head").count() === 0, "a broken link shows the card, not a round");
  }

  // ---- 6. read states through the real read path -------------------------------------------------------------------
  {
    const team0 = (j) => j;
    const cases = [
      ["missing round (r = 99, never R1)", () => open("03a473ff", "Red", 99), "no_round"],
      ["404 team", async () => { withheld.add("03a473ff/Red.json"); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "missing"],
      ["old rows (reader: v 3, read old_version)", async () => { rewrites.set("03a473ff/Red.json", () => ({ v: 3, read: "old_version", team: "Red", rounds: [] })); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "old_version"],
      ["old response v = 1", async () => { rewrites.set("03a473ff/Red.json", (j) => ({ ...j, v: 1 })); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "old_version"],
      ["old response v = 2", async () => { rewrites.set("03a473ff/Red.json", (j) => ({ ...j, v: 2 })); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "old_version"],
      ["unsupported map", async () => { rewrites.set("03a473ff/Red.json", () => ({ v: 3, read: "unsupported_map", team: "Red", rounds: [] })); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "unsupported_map"],
      ["duplicate agent", async () => { rewrites.set("03a473ff/Red.json", () => ({ v: 3, read: "missing", reason: "duplicate_agent", team: "Red", rounds: [] })); await open("03a473ff", "Red", 4, undefined, undefined, undefined, { reload: true }); }, "duplicate_agent"],
      ["broken row (one round only)", async () => { rewrites.set("03a473ff/Red.json", (j) => ({ ...j, rounds: j.rounds.map((x) => (x.r === 5 ? { r: 5, v: 3, read: "missing", reason: "broken_row", score: x.score, views: [] } : x)) })); await open("03a473ff", "Red", 5, undefined, undefined, undefined, { reload: true }); }, "broken_row"],
    ];
    for (const [what, go, code] of cases) {
      section = `read ${what}`;
      withheld.clear();
      rewrites.clear();
      const e0 = pageErrors.length;
      await go();
      const st = await page.evaluate(() => ({ read: document.querySelector("[data-read]")?.getAttribute("data-read"), text: document.querySelector("[data-read]")?.textContent ?? "", r1: !!document.querySelector('.rr-page[data-r="1"]') }));
      check(st.read === code && st.text.length > 10 && !st.r1 && pageErrors.length === e0, `card ${st.read} (expected ${code}), no round 1, 0 errors`);
      if (code === "duplicate_agent") check(!/重新导入|re-import/i.test(st.text), "no re-import wording");
      if (code === "broken_row") {
        await page.locator('.rr-chip[data-r="4"]').click();
        await page.waitForSelector('.rr-page[data-r="4"]');
        check(await page.locator(".rr-duo").count() === 1, "the other rounds still open");
      }
    }
    withheld.clear();
    rewrites.clear();
    for (const [what, stem, team, r, want] of [["not assessed", "1c6279a5", "Red", 8, "not_assessed"], ["nothing to change", "03a473ff", "Red", 13, "none"]]) {
      section = `read ${what}`;
      await open(stem, team, r, undefined, undefined, undefined, { reload: true });
      const st = await page.evaluate(() => ({ state: document.querySelector(".rr-page").getAttribute("data-state"), pill: document.querySelector('[data-side="R"] [data-pill]').getAttribute("data-pill") }));
      check(st.state === want && st.pill === want, `${st.state} / pill ${st.pill}`);
    }
    // tracks withheld: the static scene or the text card, one line, 0 page errors (the console has the 404 only)
    section = "read tracks withheld";
    const c0 = consoleErrors.length,
      e0 = pageErrors.length;
    withheld.add("03a473ff/r13.json");
    await open("03a473ff", "Blue", 13, undefined, undefined, undefined, { reload: true });
    await page.waitForSelector(".rr-static", { timeout: 5000 }).catch(() => null);
    const st = await page.evaluate(() => ({ note: document.querySelector(".rr-note")?.textContent ?? "", stat: !!document.querySelector(".rr-static svg, .rr-static img, .rr-static canvas"), card: document.querySelector(".rr-card")?.textContent ?? "", left: document.querySelector('[data-left="moments"]') !== null }));
    const extra = consoleErrors.slice(c0).filter((m) => !/404|Failed to load resource/.test(m));
    check(st.note.length > 10 && st.stat && st.card.length > 10 && st.left && pageErrors.length === e0 && extra.length === 0, `static scene ${st.stat}, one line, left moment list ${st.left}, console ${extra.join(" | ") || "only the withheld request"}`);
    await shot("tracks-withheld-zh-dark");
    withheld.clear();
  }

  // ---- 7. fast perspective switch ------------------------------------------------------------------------------------
  {
    section = "perspective switch";
    await open("03a473ff", "Red", 8, undefined, undefined, undefined, { reload: true });
    delays.set("03a473ff/Blue.json", 1200);
    await page.click("[data-play]");
    await page.locator('.rr-tools button[data-team="Blue"]').click();
    const paused = await page.evaluate(() => !document.querySelector("[data-play]")?.textContent.includes("⏸"));
    await page.locator('.rr-tools button[data-team="Red"]').click();
    await page.waitForTimeout(1800);
    const red = (await get("03a473ff/Red.json")).rounds.find((x) => x.r === 8).views[0].p;
    const st = await page.evaluate(() => ({ team: document.querySelector(".rr-page")?.getAttribute("data-team"), view: document.querySelector(".rr-page")?.getAttribute("data-view"), playing: document.querySelector("[data-play]")?.textContent.includes("⏸") }));
    check(paused && st.team === "Red" && st.view === red && !st.playing && requests.includes("03a473ff/Blue.json"), `paused at once (${paused}), the late Blue answer dropped, ends on Red (${st.team} ${st.view})`);
    delays.clear();
  }

  // ---- 8. reduced motion, 375 px, the four right-pane states (zh / en, light / dark, desktop / 375) ----------------
  {
    section = "reduced motion";
    await page.emulateMedia({ reducedMotion: "reduce" });
    const e = exp["4a1fad2d-Blue-10-retake_together.json"];
    await open("4a1fad2d", "Blue", 10, undefined, undefined, undefined, { reload: true });
    const a = await traces();
    await page.waitForTimeout(250);
    const b = await traces();
    const playing = await page.evaluate(() => document.querySelector("[data-play]").textContent.includes("⏸"));
    check(!playing && a.clock === e.stops[0] && a.L.notes.pulse === 1 && b.L.notes.pulse === 1, `paused at the first moment (${a.clock} vs ${e.stops[0]}), no pulsing`);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const states = [["sim", "4a1fad2d", "Blue", 10], ["cue", "03a473ff", "Red", 10], ["text", "03a473ff", "Red", 4], ["none", "03a473ff", "Red", 13]];
    for (const lang of ["zh-CN", "en"])
      for (const theme of ["dark", "light"])
        for (const width of [1280, 375]) {
          await seed(lang, theme);
          for (const [st, stem, team, r] of states) {
            section = `${st} ${lang} ${theme} ${width}`;
            await open(stem, team, r, undefined, undefined, undefined, { width, height: width < 800 ? 1400 : 900 });
            const m = await page.evaluate(() => ({ state: document.querySelector(".rr-page").getAttribute("data-state"), over: document.documentElement.scrollWidth - innerWidth, lang: document.documentElement.lang }));
            check(m.state === st && m.over <= 0, `state ${m.state}, horizontal overflow ${m.over}`);
            if (lang === "en") check(!/[：（）]/.test(await page.locator(".rr-page").innerText()), "no full-width punctuation in English");
            await shot(`${st}-${lang}-${theme}-${width}`);
          }
        }
    // spot check at 390
    section = "390 px";
    await open("4a1fad2d", "Blue", 10, undefined, undefined, undefined, { width: 390, height: 1400 });
    check(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth) <= 0, "no horizontal scroll at 390");
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // ---- 9. counter-examples: each must make the checks fail -----------------------------------------------------------
  {
    const caught = {};
    for (const [mut, stem, team, r] of [["dropstop", "4a1fad2d", "Blue", 10], ["noactor", "4a1fad2d", "Blue", 10], ["leakkill", "03a473ff", "Blue", 13], ["moveenemy", "4a1fad2d", "Blue", 10], ["throw", "4a1fad2d", "Blue", 10]]) {
      mutation = mut;
      const name = Object.keys(exp).find((n) => n.startsWith(`${stem}-${team}-${r}-`) && exp[n].sim);
      const e = exp[name];
      const e0 = pageErrors.length;
      let hit = false;
      try {
        await seed("zh-CN", "dark");
        await open(stem, team, r);
        if (mut === "dropstop") {
          await seek(e.t0);
          const got = [];
          for (let i = 0; i < 40; i++) {
            await page.click('[data-act="next"]');
            await frames(2);
            const c = (await traces()).clock;
            got.push(c);
            if (c >= e.t1) break;
          }
          hit = JSON.stringify(got) !== JSON.stringify(e.stops);
        } else if (mut === "throw") {
          await page.waitForTimeout(600);
          hit = pageErrors.length > e0;
        } else {
          const S = e.sim;
          const tol = Math.abs(S.x_multiplier);
          const rows = await sweep(S.series.map((x) => x[0]));
          hit = rows.some((row, i) => playersBad(row.players, S.series[i][1], tol).length > 0 || row.kills.some((k) => k[0] >= S.D && !S.white.includes(k[0])));
          if (mut === "leakkill" && !hit) {
            // the leak needs a non-whitelisted kill inside [D, t1]: look at the snapshots too
            for (const want of Object.values(S.snap)) if (snapBad((await seek(want.t)).R, want, tol).length) hit = true;
          }
        }
      } catch (err) {
        hit = true;
      }
      caught[mut] = hit;
      mutation = null;
    }
    pageErrors.length = 0;
    await seed("zh-CN", "dark");
    section = "counter-examples";
    for (const [mut, hit] of Object.entries(caught)) check(hit, `${mut} is caught`);
  }

  section = "page";
  check(pageErrors.length === 0, `0 page errors ${pageErrors.slice(0, 3).join(" | ")}`);
  } catch (err) {
    fatal = `${section}: ${err && err.message}`;
  }
  const failed = results.filter((x) => !x.ok);
  return JSON.stringify({ level: LEVEL, skipped, fatal, checks: results.length, failed: failed.length + (fatal ? 1 : 0), failures: failed.map((x) => x.what), passed: results.filter((x) => x.ok).map((x) => x.what) }, null, 1);
}
