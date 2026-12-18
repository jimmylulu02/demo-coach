// POL-1b (handoff/POL-1b-guide-keymoments-impl.md item 1.4): the player's key moments in the replay dialog and the
// side-by-side review, in the browser preview over the real dumps of the 13 local matches.
//
//   source vrf-coach/scripts/env.sh
//   (dump server on 1436 + development server with VITE_ROUND_QA on 1421: .claude/launch.json "app-review")
//   npx --package @playwright/cli playwright-cli -s=km open http://127.0.0.1:1421
//   npx --package @playwright/cli playwright-cli -s=km run-code --filename tests/key-moments.browser.js
//
// Match 03a473ff, player Blue Clove. The expected times are written out below from the dump and checked against the
// dump's own rows (kills, frames) here, never computed with key-moments.ts:
//   R13  first kill +10.257 s (the round's first kill); clutch from +26.653 s (a kill) to Clove's death +28.770 s
//   R17  clutch from +67.237 s; Clove down at +68.206 s, alive again (self-revive), dead for good at +73.431 s
//   R2   not a key round of Blue Clove
// POL-1b fix 1, same match unless named:
//   R24  Red Sage: first kill +4.999 s, killed for good +7.211 s; the round ends +121.674 s (the last-round card opens
//        at the death, and the first kill inside its lead-in does not take the pause). Red Reyna: clutch from +30.243 s
//        to her death +121.651 s, the plant at +88.137 s: the note's clock is "+33.5" s after the plant (the round
//        timer ran out at +100 s). Blue Clove: alive at the end (the last-round card opens at t0, paused).
//   1a35fead R17  Blue Sage: first kill +16.590 s, alive at the end: the last-round card opens at t0, paused, and the
//        caption names the last round, not the first kill.
// Every behaviour is also run against a page broken on purpose (a test-only module rewrite, page.route) and must fail
// there: the "counter" lines of the summary.
async (page) => {
  // playwright-cli sets no default timeout: a missing element would wait for ever
  page.setDefaultTimeout(10000);
  const QA = "http://127.0.0.1:1436";
  const APP = new URL(page.url()).origin;
  const MID = "03a473ff";
  const WHO = "Blue Clove";
  const results = [];
  let section = "";
  const check = (ok, what) => {
    results.push({ ok: !!ok, what: `${section}: ${what}` });
    return !!ok;
  };
  const dump = async (r, mid = MID) => (await page.request.get(`${QA}/${mid}/r${r}.json`)).json();
  const [d13, d17, d2, d24, e17] = [await dump(13), await dump(17), await dump(2), await dump(24), await dump(17, "1a35fead")];
  const me = (d, who = WHO) => d.players.find((p) => `${p.team} ${p.agent_en}` === who).player_state;
  const E = {
    13: { t0: d13.round.t0, t1: d13.round.t1, first: d13.round.t0 + 10257, clutch: d13.round.t0 + 26653, death: d13.round.t0 + 28770 },
    17: { t0: d17.round.t0, t1: d17.round.t1, clutch: d17.round.t0 + 67237, down: d17.round.t0 + 68206, death: d17.round.t0 + 73431 },
    2: { t0: d2.round.t0 },
    24: { t0: d24.round.t0, first: d24.round.t0 + 4999, sage: d24.round.t0 + 7211, end: d24.round.t0 + 121674, reyna: d24.round.t0 + 30243, reynaDeath: d24.round.t0 + 121651, plant: d24.round.t0 + 88137 },
    e17: { t0: e17.round.t0, first: e17.round.t0 + 16590 },
  };
  // ---- the written-out times against the dump's own rows -------------------------------------------------------
  section = "dump";
  const kills13 = d13.kills.map((k) => k.t).sort((a, b) => a - b);
  check(kills13[0] === E[13].first, "R13 first kill = the round's first kill");
  check(kills13.includes(E[13].clutch), "R13 clutch start is a kill");
  check(d13.kills.filter((k) => k.victim === me(d13)).map((k) => k.t).join() === String(E[13].death), "R13 Clove dies once, at the clutch's end");
  const deaths17 = d17.kills.filter((k) => k.victim === me(d17)).map((k) => k.t);
  check(deaths17.join() === `${E[17].down},${E[17].death}`, "R17 Clove dies twice");
  const alive17 = d17.frames.filter((f) => f.player_state === me(d17) && f.alive);
  check(alive17.some((f) => f.t > E[17].down + 50 && f.t < E[17].death), "R17 alive frames between the two deaths (revive)");
  check(!alive17.some((f) => f.t > E[17].death + 50), "R17 no alive frame after the final death");
  check(d2.round.round_number === 1, "R2 loaded (round_number counts from 0)");
  const kills24 = d24.kills.map((k) => k.t).sort((a, b) => a - b);
  check(kills24[0] === E[24].first && d24.kills.find((k) => k.t === E[24].first).killer === me(d24, "Red Sage"), "R24 the round's first kill is Red Sage's");
  check(d24.kills.filter((k) => k.victim === me(d24, "Red Sage")).map((k) => k.t).join() === String(E[24].sage), "R24 Red Sage dies once");
  check(!d24.frames.some((f) => f.player_state === me(d24, "Red Sage") && f.alive && f.t > E[24].sage + 50), "R24 Red Sage not revived");
  check(d24.round.end_ms === E[24].end && d24.round.plant_ms === E[24].plant, "R24 round end and plant");
  check(kills24.includes(E[24].reyna) && d24.kills.filter((k) => k.victim === me(d24, "Red Reyna")).map((k) => k.t).join() === String(E[24].reynaDeath), "R24 Red Reyna's clutch kill and death");
  check(E[24].reynaDeath - d24.round.buy_end_ms > 100000, "R24 Red Reyna dies after the round timer ran out");
  check(!d24.kills.some((k) => k.victim === me(d24, "Blue Clove")), "R24 Blue Clove survives");
  check(e17.kills.map((k) => k.t).sort((a, b) => a - b)[0] === E.e17.first && e17.kills.find((k) => k.t === E.e17.first).killer === me(e17, "Blue Sage"), "1a35fead R17 the first kill is Blue Sage's");
  check(!e17.kills.some((k) => k.victim === me(e17, "Blue Sage")), "1a35fead R17 Blue Sage survives");

  // ---- page helpers -----------------------------------------------------------------------------------------------
  const breaks = new Map();
  await page.route(/\/src\/[^/?]+\.(ts|tsx|css)(\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.split("/").pop();
    const rules = [...breaks.entries()].filter(([file]) => file === name);
    if (!rules.length) return route.continue();
    const response = await route.fetch();
    let body = await response.text();
    for (const [, rule] of rules) {
      const [re, to] = rule;
      // a rewrite that matches nothing leaves the page working: the counter-example then reports "not applied"
      if (!re.test(body)) continue;
      body = body.replace(re, to);
      rule.applied = true;
    }
    await route.fulfill({ response, body });
  });
  // the 13-match preview, imported (as the other browser tests seed it): without it every route falls back to Import
  await page.goto(`${APP}/#/import`);
  const fixtures = await page.evaluate(async () => (await import("/src/preview.ts")).fixtures.map((m) => m.id));
  if (fixtures.length !== 13) throw Error(`Expected the 13-match preview, got ${fixtures.length}`);
  const ID = fixtures.find((id) => id.startsWith(MID));
  const ID2 = fixtures.find((id) => id.startsWith("1a35fead"));
  async function open(hash, { lang = "zh-CN", theme = "dark", reduced = false, width = 1280, height = 800 } = {}) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference", colorScheme: theme });
    await page.evaluate(
      (s) => {
        history.replaceState(null, "", "#/import");
        localStorage.setItem("demo-coach-settings", JSON.stringify(s));
      },
      { lang, theme, imported: fixtures, selected: {} },
    );
    // a fresh document every time: module rewrites (counter-examples) take effect, nothing carries over
    await page.reload();
    await page.locator(".side button.nav, .side a.nav").first().waitFor({ state: "attached" });
    await page.evaluate((h) => (location.hash = `#${h}`), hash);
  }
  const T = async (key, vars = {}) =>
    page.evaluate(async ([key, vars]) => (await import("/src/i18n.ts")).text(JSON.parse(localStorage.getItem("demo-coach-settings")).lang, key, vars), [key, vars]);
  const clock = async () => Number(await page.locator(".replay-timeline input").inputValue());
  const playing = async () => (await page.locator(".replay-play").textContent()).startsWith("❚❚");
  const sleep = (ms) => page.waitForTimeout(ms);
  async function chip(n) {
    await page.locator(".rchip", { has: page.locator(`b:text-is("${n}")`) }).first().click();
    await page.locator(".replay-timeline input").waitFor();
    // the round's data loaded: the slider's range is the round's
    await page.waitForFunction(() => Number(document.querySelector(".replay-timeline input")?.max) > 0);
  }
  /** Wait until playback stops (or `ms` passes); returns the clock. */
  async function settle(ms = 9000) {
    const end = Date.now() + ms;
    while (Date.now() < end && (await playing())) await sleep(100);
    return clock();
  }
  const rounds = `/match/${ID}/report/rounds?player=${encodeURIComponent(WHO)}`;
  const roundsOf = (who, id = ID) => `/match/${id}/report/rounds?player=${encodeURIComponent(who)}`;
  /** Click a key-round card's ▶ (part B) and wait for the round. */
  async function card(kind, r) {
    await page.locator(`.me-key[data-kind="${kind}"][data-round="${r}"] [data-action="replay"]`).click();
    await page.locator(".replay-timeline input").waitFor();
    await page.waitForFunction(() => Number(document.querySelector(".replay-timeline input")?.max) > 0);
  }
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  // ---- the checks, each a function so the counter-examples can run it again on a broken page ---------------------
  const behaviours = {
    // a ◆ round chip opens 3 s before the first key moment, plays, and pauses at it
    async chipLeadAndPause(o = {}) {
      await open(rounds, o);
      await chip(13);
      const c0 = await clock();
      const lead = check(c0 >= E[13].first - 3000 && c0 <= E[13].first - 3000 + 900, `opens 3 s before the first moment (${c0 - E[13].first} ms)`);
      const startedPlaying = await playing();
      const at = await settle();
      const paused = check(at === E[13].first && !(await playing()), `pauses exactly at the first moment (${at - E[13].first} ms)`);
      check(startedPlaying, "plays from the lead-in");
      check((await page.locator(".replay-ticks .key-dot").count()) === 2, "two ◆ on the timeline");
      check((await page.locator(".replay-ticks .key-band").count()) === 1, "one clutch band");
      check((await page.locator(".replay-key .label").textContent()).includes("1/2"), "the caption says 1/2");
      return lead && paused;
    },
    // [ / ] and the prev / next buttons move between the moments; the hint line names the keys
    async prevNext(o = {}) {
      await open(rounds, o);
      await chip(13);
      await settle();
      await page.keyboard.press("]");
      const a = check((await clock()) === E[13].clutch, "] jumps to the next moment");
      check((await page.locator(".replay-key .label").textContent()).includes("2/2"), "the caption follows (2/2)");
      check(await page.locator('[data-key-step="next"]').isDisabled(), "next is disabled on the last moment");
      await page.keyboard.press("[");
      const b = check((await clock()) === E[13].first, "[ jumps back");
      await page.locator('[data-key-step="next"]').click();
      const c = check((await clock()) === E[13].clutch, "the next button");
      await page.locator('[data-key-step="prev"]').click();
      const d = check((await clock()) === E[13].first, "the previous button");
      check(await page.locator('[data-key-step="prev"]').isDisabled(), "previous is disabled on the first moment");
      const hint = await page.locator(".replay-keys").textContent();
      check(hint.includes(await T("replay.keys")) && hint.includes(await T("replay.keys_key")), "the hint line names [ ]");
      return a && b && c && d;
    },
    // the key-round card's ▶ opens 3 s before its own moment (the clutch, not the round's first) and pauses there
    async cardPlay(o = {}) {
      await open(`${rounds}&part=me`, o);
      await page.locator('.me-key[data-kind="clutch"][data-round="13"] [data-action="replay"]').click();
      await page.locator(".replay-timeline input").waitFor();
      await page.waitForFunction(() => Number(document.querySelector(".replay-timeline input")?.max) > 0);
      const c0 = await clock();
      const lead = check(c0 >= E[13].clutch - 3000 && c0 <= E[13].clutch - 3000 + 900, `opens 3 s before its moment (${c0 - E[13].clutch} ms)`);
      const at = await settle();
      const paused = check(at === E[13].clutch, `pauses at its own moment (${at - E[13].clutch} ms)`);
      return lead && paused;
    },
    // the auto-pause switch off: playback runs through the moment
    async autoPauseOff(o = {}) {
      await open(rounds, o);
      await chip(13);
      await settle();
      await page.locator(".replay-key .chk input").uncheck();
      await page.keyboard.press("Shift+ArrowLeft"); // 5 s before the first moment
      await page.locator(".replay-play").click();
      await sleep(6500);
      const now = await clock();
      return check(now > E[13].first + 500 && (await playing()), `plays through the moment (${now - E[13].first} ms past it)`);
    },
    // a round that is not the player's key round opens as before: at the round's start, paused, no caption
    async nonKey(o = {}) {
      await open(rounds, o);
      await chip(2);
      const c0 = await clock();
      await sleep(1500);
      const same = check(c0 === E[2].t0 && (await clock()) === E[2].t0 && !(await playing()), "at the round's start, paused");
      const none = check((await page.locator(".replay-key").count()) === 0 && (await page.locator(".key-dot").count()) === 0, "no caption, no ◆");
      check(!(await page.locator(".replay-keys").textContent()).includes(await T("replay.keys_key")), "the hint line without [ ]");
      return same && none;
    },
    // reduced motion: the key round opens at the moment, paused
    async reduced(o = {}) {
      await open(rounds, { ...o, reduced: true });
      await chip(13);
      const c0 = await clock();
      await sleep(1500);
      return check(c0 === E[13].first && (await clock()) === E[13].first && !(await playing()), `at the moment, paused (${c0 - E[13].first} ms)`);
    },
    // the side-by-side review shows the player's ◆ only on the player's own team's view
    async dualReview(o = {}) {
      await open(`/match/${ID}/report/review?v=1&team=Blue&r=13&player=${encodeURIComponent(WHO)}`, o);
      await page.locator(".rr-ticks").waitFor();
      await page.locator(".rr-keyline").waitFor({ timeout: 8000 }).catch(() => {});
      const own = check((await page.locator(".rr-keyline button").count()) === 2 && (await page.locator(".rr-ticks .key-dot").count()) === 2, "own team: ◆ and the key line");
      check((await page.locator(".rr-ticks .key-band").count()) === 1, "own team: the clutch band");
      await open(`/match/${ID}/report/review?v=1&team=Red&r=13&player=${encodeURIComponent(WHO)}`, o);
      await page.locator(".rr-ticks").waitFor();
      await sleep(1500);
      const other = check((await page.locator(".rr-keyline").count()) === 0 && (await page.locator(".rr-ticks .key-dot").count()) === 0, "other team: none");
      return own && other;
    },
    // Clove's self-revive: the band runs to the final death and the caption names the undone death
    async revive(o = {}) {
      await open(rounds, o);
      await chip(17);
      await settle();
      const band = await page.locator(".replay-ticks .key-band").evaluate((el) => [parseFloat(el.style.left), parseFloat(el.style.width)]);
      const span = E[17].t1 - E[17].t0;
      const want = [((E[17].clutch - E[17].t0) / span) * 100, ((E[17].death - E[17].clutch) / span) * 100];
      const ends = check(Math.abs(band[0] - want[0]) < 0.01 && Math.abs(band[1] - want[1]) < 0.01, `band from the clutch to the final death (${band} vs ${want})`);
      const note = check((await page.locator(".replay-key [data-revived]").count()) === 1, "the caption names the revive");
      return ends && note;
    },
    // S5: the last round's card opens 3 s before the final death (not the round's end) and pauses there, even though
    // the round's first kill lies inside that lead-in; reduced motion: at the death, paused
    async lastCard(o = {}) {
      await open(`${roundsOf("Red Sage")}&part=me`, o);
      await card("last", 24);
      const c0 = await clock();
      const lead = check(c0 >= E[24].sage - 3000 && c0 <= E[24].sage - 3000 + 900, `opens 3 s before the final death (${c0 - E[24].sage} ms; the round ends ${E[24].end - E[24].sage} ms later)`);
      check(c0 < E[24].first, "the first kill lies inside the lead-in");
      const at = await settle();
      const paused = check(at === E[24].sage, `first pause at the final death, not the first kill (${at - E[24].sage} ms)`);
      check((await page.locator(".replay-key").getAttribute("data-kind")) === "last", "the caption names the last round");
      await page.keyboard.press("Escape");
      await open(`${roundsOf("Red Sage")}&part=me`, { ...o, reduced: true });
      await card("last", 24);
      await sleep(1200);
      const red = check((await clock()) === E[24].sage && !(await playing()), "reduced motion: at the final death, paused");
      return lead && paused && red;
    },
    // S5: a last-round card without a death (alive at the end) opens at the round's start, paused, and the caption
    // shows that moment (pinned), not the round's timed first kill
    async lastCardAlive(o = {}) {
      await open(`${roundsOf("Blue Sage", ID2)}&part=me`, o);
      await card("last", 17);
      const c0 = await clock();
      await sleep(1200);
      const start = check(c0 === E.e17.t0 && (await clock()) === E.e17.t0 && !(await playing()), `at the round's start, paused (${c0 - E.e17.t0} ms)`);
      const pinned = check((await page.locator(".replay-key").getAttribute("data-kind")) === "last", "the caption shows the last round");
      return start && pinned;
    },
    // S7: a clutch that ends after the plant (and after the round timer ran out) says when, as "+N.N s" after the plant
    async postPlantNote(o = {}) {
      await open(`${roundsOf("Red Reyna")}&part=me`, o);
      await card("clutch", 24);
      await settle();
      const note = (await page.locator('.replay-key[data-kind="clutch"] [data-note]').textContent()) ?? "";
      const want = await T("teamwork:assessment.clock_plus", { s: "33.5" });
      return check(note.includes(want) && !note.includes("0:00"), `the clutch's end after the plant: ${JSON.stringify(note)} has ${JSON.stringify(want)}`);
    },
    // own-1 / own-2: in the side-by-side review the ◆ row sits under the slider, never on the yellow window label, and
    // the key line carries the same note as the replay window's caption
    async dualPlace(o = {}) {
      let ok = true;
      for (const width of [1024, 1440]) {
        await open(`/match/${ID}/report/review?v=1&team=Blue&r=13&player=${encodeURIComponent(WHO)}`, { ...o, width });
        await page.locator(".rr-ticks .key-dot").first().waitFor();
        await page.locator(".rr-ticks em").first().waitFor();
        const g = await page.evaluate(() => {
          const r = (e) => e.getBoundingClientRect().toJSON();
          return {
            dots: [...document.querySelectorAll(".rr-ticks .key-dot")].map(r),
            labels: [...document.querySelectorAll(".rr-ticks em")].map(r),
            input: r(document.querySelector(".rr-scrub input")),
            scrub: r(document.querySelector(".rr-scrub")),
          };
        });
        const clear = g.dots.every((d) => g.labels.every((l) => !overlap(d, l)));
        const under = g.dots.every((d) => d.top >= g.input.bottom && d.bottom <= g.scrub.bottom);
        ok = check(clear, `${width}: no ◆ on a yellow label (${g.dots.length} ◆, ${g.labels.length} labels)`) && ok;
        ok = check(under, `${width}: the ◆ row is under the slider, inside the scrubber`) && ok;
      }
      return ok;
    },
    async dualNote(o = {}) {
      await open(rounds, o);
      await chip(17);
      await settle();
      const caption = await page.locator(".replay-key [data-note]").textContent();
      await page.keyboard.press("Escape");
      await open(`/match/${ID}/report/review?v=1&team=Blue&r=17&player=${encodeURIComponent(WHO)}`, o);
      await page.locator(".rr-keyline").waitFor();
      // the key line shows first from part B; the note comes once the round's replay is read
      await page.locator(".rr-keyline [data-note]").first().waitFor({ timeout: 8000 }).catch(() => {});
      const notes = await page.locator(".rr-keyline [data-note]").allTextContents();
      return check(notes.length === 1 && notes[0].trim() === caption.trim() && !!caption.trim(), `the key line's note is the caption's (${JSON.stringify(notes)} / ${JSON.stringify(caption)})`);
    },
    // the clutch band reads in both themes: solid, at least 3:1 against what is around it
    async bandContrast(o = {}) {
      await open(rounds, o);
      await chip(17);
      await settle();
      const r = await page.locator(".replay-ticks .key-band").evaluate((el) => {
        const rgb = (c) => c.match(/[\d.]+/g).slice(0, 4).map(Number);
        const lum = ([r, g, b]) => [r, g, b].map((v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
        const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
        let bg = el.parentElement;
        while (bg && rgb(getComputedStyle(bg).backgroundColor)[3] === 0) bg = bg.parentElement;
        const band = rgb(getComputedStyle(el).backgroundColor);
        const under = rgb(getComputedStyle(bg).backgroundColor);
        const box = el.getBoundingClientRect(), input = document.querySelector(".replay-timeline input").getBoundingClientRect();
        return { alpha: band[3] ?? 1, ratio: ratio(band, under), above: box.bottom <= input.top + input.height / 2 - 2, h: box.height };
      });
      return check(r.alpha === 1 && r.ratio >= 3 && r.above && r.h >= 5, `solid band above the track, ${r.ratio.toFixed(2)}:1 against the surface (${o.theme})`);
    },
  };

  // ---- run: zh dark and en light --------------------------------------------------------------------------------
  for (const o of [{ lang: "zh-CN", theme: "dark" }, { lang: "en", theme: "light" }]) {
    for (const [name, run] of Object.entries(behaviours)) {
      section = `${name} ${o.lang} ${o.theme}`;
      try {
        await run(o);
      } catch (e) {
        check(false, `threw ${String(e).split("\n")[0]}`);
      }
      await page.keyboard.press("Escape").catch(() => {});
    }
  }

  // ---- counter-examples: each fix removed in the served module must make its check fail --------------------------
  const counters = [
    ["chipLeadAndPause", "replay.tsx", /start = plan\.at;/, "start = start;", "no lead-in"],
    ["chipLeadAndPause", "replay.tsx", /const hit = (keyPause\d*) \?/, "const hit = false ?", "no pause at the moment"],
    ["prevNext", "replay.tsx", /e\.key === "\[" \|\| e\.key === "\]"\) &&/, "false) &&", "no [ ] shortcut"],
    ["cardPlay", "rounds.tsx", /replay\.launch\(k\.r - 1, k\.t \?\? (?:undefined|void 0), k\)/, "replay.launch(k.r - 1, k.t)", "the card opens without its key moment"],
    ["autoPauseOff", "replay.tsx", /const hit = (keyPause\d*) \?/, "const hit = true ?", "the switch ignored"],
    ["nonKey", "key-moments.ts", /if \(target == null\) return (?:undefined|void 0);/, "if (target == null) return { at: t0 + 5e3, play: true };", "every round keyed"],
    ["reduced", "replay.tsx", /request\.key, reduced\(\)\)/, "request.key, false)", "reduced motion ignored"],
    ["dualReview", "round-dual-replay.tsx", /team === player\.team \?/, "true ?", "every team view"],
    ["revive", "key-moments.ts", /if \(track\.some\(\(f\) => f\.alive && f\.t >= d \+ DEATH_GRACE_MS && f\.t <= end\)\)/, "if (false)", "first death ends the band"],
    // POL-1b fix 1
    ["lastCard", "rounds.tsx", /replay\.launch\(k\.r - 1, k\.t \?\? (?:undefined|void 0), k\)/, "replay.launch(k.r - 1, k.t)", "the last-round card opens at part B's time"],
    ["lastCard", "replay.tsx", / && s >= pauseFrom\.current/, "", "an earlier moment in the lead-in takes the pause"],
    ["lastCardAlive", "key-moments.ts", /if \(i >= 0 && spans\[i\]\.start == null\) return/, "if (false) return", "a moment without a time opens elsewhere"],
    ["lastCardAlive", "replay.tsx", /pin && now <= pin\.until \? pin\.i : (?:undefined|void 0)/, "undefined", "the caption not pinned to the card's moment"],
    ["postPlantNote", "key-moments.ts", /return roundTime\(ms, index\.data\.round\.buy_end_ms, index\.data\.round\.plant_ms\);/, "return roundTime(ms, index.data.round.buy_end_ms, null);", "the round timer after the plant"],
    ["dualPlace", "styles.css", /\.rr-ticks \.key-dot \{ top: 32px; \}/, ".rr-ticks .key-dot { top: -14px; }", "the ◆ back above the slider"],
    ["dualNote", "round-dual-replay.tsx", /ix && keyNoteText\(lang, s, ix\) &&/, "false &&", "no note in the key line"],
  ];
  const counterResults = [];
  for (const [name, file, re, to, why] of counters) {
    breaks.clear();
    const rule = [re, to];
    breaks.set(file, rule);
    const before = results.length;
    section = `counter ${name}: ${why}`;
    let ok;
    try {
      ok = await behaviours[name]({ lang: "zh-CN", theme: "dark" });
    } catch (e) {
      ok = false;
    }
    await page.keyboard.press("Escape").catch(() => {});
    results.splice(before); // the broken page's own checks are expected to fail
    counterResults.push({
      ok: !ok && !!rule.applied,
      what: `counter ${name} (${why}): ${rule.applied ? `the check ${ok ? "still PASSES" : "fails"}` : `rewrite NOT APPLIED (${re} not in ${file})`}`,
    });
  }
  breaks.clear();
  results.push(...counterResults);
  const failed = results.filter((r) => !r.ok);
  return { passed: results.length - failed.length, failed: failed.length, total: results.length, failures: failed.map((f) => f.what), counters: counterResults.map((c) => c.what) };
}
