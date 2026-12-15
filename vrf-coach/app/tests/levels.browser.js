// TD-3 phase 2 (handoff/TD-3-levels-ui.md "Tests"): the tactical detail levels in the browser preview over the real
// level and round replay dumps of the 13 local matches (the `app-review` preview: Vite on 1421 with VITE_ROUND_QA,
// the dump server on 1436 serving `qa/TA-4b/dump` and `qa/TD-2/dump`).
//
//   source vrf-coach/scripts/env.sh
//   (.claude/launch.json "app-review")
//   npx --package @playwright/cli playwright-cli -s=td3 open "http://127.0.0.1:1421/?shots=$HOME/.vrf-coach/qa/TD-3/shots&dshots=$HOME/.vrf-coach/qa/TD-3"
//   npx --package @playwright/cli playwright-cli -s=td3 run-code --filename tests/levels.browser.js
//
// `shots`: the zh / en × light / dark × 1280 / 375 screenshots of every new place; `dshots`: the D1–D8 departure
// screenshots for the user look (zh, dark, 1280). Both outside the repository; without them no screenshots.
// Checks: Settings row (three levels, help, save, reload keeps it, anchor), the table at each level, the coach view,
// the patterns, the corner link, the dual replay (ticks, autopause, right pane, dots = TD-2 picks, expand / collapse,
// D3 link opening), the Detailed time point list (folded, rows = stored rows, seek keeps playing, non-seekable rows
// not clickable), I2 (the page around the levels is the same), I5 (one view per level, re-render on change), the read
// states (old import, rejected payload), the export preview at each level, no page errors, no requests outside the
// two local servers, no page-level horizontal scroll at 375, focus rings on the new controls.
async (page) => {
  const QA = "http://127.0.0.1:1436";
  const url = new URL(page.url());
  const APP = url.origin;
  const SHOTS = url.searchParams.get("shots") || "";
  const DSHOTS = url.searchParams.get("dshots") || "";
  const results = [];
  const errors = [];
  const outside = new Set();
  const shots = [];
  let section = "";
  const check = (ok, what) => {
    results.push({ ok: !!ok, what: `${section}: ${what}` });
    return !!ok;
  };
  page.on("pageerror", (e) => errors.push(`${section}: ${String(e)}`));
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.protocol === "data:" || u.protocol === "blob:") return;
    if (!(["127.0.0.1", "localhost"].includes(u.hostname) && ["1421", "1436"].includes(u.port))) outside.add(u.origin);
  });
  // test-only rewrites of the dump files (read states)
  const rewrites = new Map();
  await page.route(`${QA}/**`, async (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    const fn = rewrites.get(file);
    if (!fn) return route.continue();
    const res = await route.fetch();
    const body = JSON.stringify(fn(await res.json()));
    return route.fulfill({ response: res, body, headers: { ...res.headers(), "content-type": "application/json" } });
  });
  const get = async (p) => {
    const r = await page.request.get(`${QA}/${p}`);
    if (!r.ok()) throw Error(`${p}: ${r.status()}`);
    return r.json();
  };

  await page.goto(`${APP}/#/import`);
  const fixtures = await page.evaluate(async () => {
    const { fixtures } = await import("/src/preview.ts");
    return fixtures.map((m) => ({ id: m.id, me: m.players.find((p) => p.is_me).account }));
  });
  const byStem = (s) => fixtures.find((m) => m.id.startsWith(s));
  const T = (lang, key, v = {}) => page.evaluate(async ([lang, key, v]) => (await import("/src/i18n.ts")).text(lang, key, v), [lang, key, v]);
  const link = (m, team, r, extra = {}) =>
    page.evaluate(async ([l]) => "#" + (await import("/src/round-link.ts")).encodeLink(l), [{ m: m.id, team, r, ...extra }]);

  let cur = {};
  async function seed({ lang = "zh-CN", theme = "dark", level = "default", width = 1280 } = {}) {
    await page.setViewportSize({ width, height: width < 600 ? 812 : 900 });
    await page.evaluate(
      (s) => {
        history.replaceState(null, "", "#/import");
        localStorage.setItem("demo-coach-settings", JSON.stringify(s));
      },
      { lang, theme, imported: fixtures.map((m) => m.id), me: fixtures[0].me, selected: {}, tacticsDetail: level },
    );
    await page.reload();
    await page.waitForFunction((lang) => document.documentElement.lang === lang, lang);
    cur = { lang, theme, level, width };
  }
  async function go(route) {
    await page.evaluate((route) => {
      location.hash = route.startsWith("#") ? route : `#${route}`;
    }, route);
  }
  async function rounds(m) {
    await go(`/match/${m.id}/report/rounds`);
    await page.waitForFunction(() => {
      const b = [...document.querySelectorAll("section.team-block")];
      return b.length === 2 && b.every((x) => x.dataset.levels !== "loading");
    }, null, { timeout: 20000 });
  }
  async function review(m, team, r, extra) {
    await go(await link(m, team, r, extra));
    await page.waitForFunction(
      (r) => {
        const p = document.querySelector(".rr-page[data-r]");
        return p && p.dataset.r === String(r) && p.dataset.phase === "ready" && p.dataset.levels !== "loading";
      },
      r,
      { timeout: 30000 },
    );
  }
  async function shot(name, el) {
    if (!SHOTS) return;
    const file = `${SHOTS}/${name}-${cur.lang}-${cur.theme}-${cur.width}.png`;
    if (el) await page.locator(el).first().screenshot({ path: file });
    else await page.screenshot({ path: file });
    shots.push(file);
  }
  async function dshot(name, el) {
    if (!DSHOTS) return;
    const file = `${DSHOTS}/${name}.png`;
    if (el) await page.locator(el).first().screenshot({ path: file });
    else await page.screenshot({ path: file });
    shots.push(file);
  }
  const noHScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  const pane = () =>
    page.evaluate(() => {
      const p = document.querySelector(".rr-page");
      return {
        level: p.dataset.level,
        narration: p.dataset.narration,
        moments: p.dataset.moments,
        fix: p.dataset.fixMoments,
        view: p.dataset.view,
        state: p.dataset.state,
        ticks: p.querySelectorAll(".rr-ticks i:not(.div)").length,
        autopauseBox: !!p.querySelector(".rr-controls input[type=checkbox]"),
        autopauseOff: !!p.querySelector('[data-autopause="off"]'),
        brief: !!p.querySelector(".rr-card.lv-brief"),
        canvasR: !!p.querySelector('.rr-pane[data-side="R"] canvas'),
        expand: !!p.querySelector("[data-expand]"),
        collapse: !!p.querySelector("[data-collapse]"),
        timeline: p.parentElement.querySelector("details.lv-timeline") ? 1 : 0,
        corner: document.querySelectorAll(".lv-corner").length,
      };
    });

  const m03 = byStem("03a473ff");
  const blue03 = await get("03a473ff/Blue.levels.json");
  const replay03 = await get("03a473ff/Blue.json");
  const kinds = (r) => {
    const round = replay03.rounds.find((x) => x.r === r);
    const sel = round.views[0].sel.map((i) => round.moments[i].k);
    return sel;
  };

  // ---- 1. Settings ----------------------------------------------------------------------------------------------------
  section = "settings";
  await seed({ level: "default" });
  await go("/settings#tactics-detail");
  const row = page.locator('#tactics-detail[data-levels="setting"]');
  await row.waitFor();
  check((await row.locator(".seg button").count()) === 3, "three level buttons");
  check((await row.locator('button[aria-pressed="true"]').innerText()) === (await T("zh-CN", "coach.detail_default")), "Standard by default");
  check((await row.innerText()).includes(await T("zh-CN", "levels.settings.help")), "help line");
  const top = await row.evaluate((e) => e.getBoundingClientRect().top);
  check(top >= -2 && top < 200, `anchor lands on the row (top ${Math.round(top)})`);
  await row.locator(".seg button").nth(2).click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("demo-coach-settings")).tacticsDetail === "detailed");
  await page.reload();
  await page.locator("#tactics-detail").waitFor();
  check((await page.locator('#tactics-detail button[aria-pressed="true"]').innerText()) === (await T("zh-CN", "coach.detail_detailed")), "reload keeps Detailed");
  // focus ring on the level buttons
  await page.locator("#tactics-detail .seg button").first().focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  // UI-R2 (direction B): a segment's ring is drawn inside it (inset box-shadow) so chamfered shapes cannot clip it
  const ring = await page.evaluate(() => {
    const cs = getComputedStyle(document.activeElement);
    return document.activeElement.matches(":focus-visible") && (cs.outlineStyle !== "none" ? cs.outlineStyle : cs.boxShadow.includes("inset") ? "inset" : "none");
  });
  check(ring && ring !== "none", `focus ring on a level button (${ring})`);
  await dshot("D2-level-names", "#tactics-detail");

  // ---- 2. The table at each level, patterns, coach view, corner (I5) --------------------------------------------------
  const around = {};
  for (const level of ["simple", "default", "detailed"]) {
    section = `table ${level}`;
    await seed({ level });
    await rounds(m03);
    const info = await page.evaluate(() =>
      [...document.querySelectorAll("section.team-block")].map((b) => ({
        team: b.dataset.team,
        state: b.dataset.levels,
        heads: [...b.querySelectorAll("table.rr thead th")].map((x) => x.textContent),
        extra: b.querySelectorAll(".lv-extra").length,
        firstExtra: b.querySelector(".lv-extra li")?.textContent ?? "",
        patterns: [...b.querySelectorAll(".lv-pattern")].map((x) => x.dataset.key),
        coach: b.querySelectorAll("details.lv-coach").length,
        coachOpen: b.querySelectorAll("details.lv-coach[open]").length,
        stack: b.querySelectorAll('[data-key^="stack"], [data-key="p.stack"]').length,
      })),
    );
    const lineHead = await T("zh-CN", "levels.col.line");
    const extraHead = await T("zh-CN", "levels.col.extra");
    for (const b of info) {
      check(b.state === "ok", `${b.team} facts read ok`);
      check(b.heads.includes(lineHead) === (level === "simple"), `${b.team} "这回合" column only at Simple`);
      check(b.heads.includes(extraHead) === (level !== "simple"), `${b.team} "补充" column at Standard and Detailed`);
      check(b.extra === (level === "simple" ? 0 : 24), `${b.team} "补充" lists on all 24 rounds (${b.extra})`);
      const want =
        level === "simple"
          ? ["p.timing"]
          : level === "default"
            ? ["p.timing", "p.deep"]
            : ["p.timing", "p.deep", ...(b.patterns.includes("p.forms") ? ["p.forms"] : []), "p.clutch", "p.ult"];
      check(JSON.stringify(b.patterns) === JSON.stringify(want), `${b.team} pattern lines ${b.patterns}`);
      check(b.stack === 0, `${b.team} no stack line on the 13 matches (U5)`);
      check(b.coach === (level === "detailed" ? 24 : 0) && b.coachOpen === 0, `${b.team} coach views ${b.coach}, folded`);
    }
    // D8: Standard's "补充" starts with the Simple sentence
    if (level === "default") {
      // the pattern lines (cumulative) at the top, the table scrolled right so "补充" shows
      await page.evaluate(() => {
        document.querySelector("section.team-block .patterns")?.scrollIntoView({ block: "start" });
        for (const w of document.querySelectorAll("section.team-block .tbl-wrap")) w.scrollLeft = w.scrollWidth;
      });
      await dshot("D8-standard-cumulative");
    }
    // one view per level (I5): one corner line naming the current level
    const corner = await page.locator(".lv-corner").allInnerTexts();
    check(corner.length === 1 && corner[0] === (await T("zh-CN", "levels.corner", { level: await T("zh-CN", `coach.detail_${level}`) })), `one corner line (${corner})`);
    // I2: the teamwork assessment section, the grid, scores and results do not change with the level
    around[level] = await page.evaluate(() =>
      [...document.querySelectorAll("section.team-block")]
        .map((b) => [b.querySelector(".ta-anchor")?.innerText ?? "", b.querySelector(".team-head")?.innerText ?? "", [...b.querySelectorAll("td.sc, .res")].map((x) => x.textContent).join("|")].join("#"))
        .join("##"),
    );
    if (level === "detailed") {
      const d = page.locator("section.team-block details.lv-coach").first();
      await d.locator(":scope > summary").click();
      check(await d.evaluate((e) => e.open), "a coach view opens");
      const items = await d.locator(":scope > ul > li").count();
      check(items >= 5, `coach view items (${items})`);
      check((await d.locator(".lv-cantsee").count()) === 1, "回放看不到的 inside the view");
      const fits = await d.evaluate((e) => {
        const w = e.closest(".tbl-wrap").getBoundingClientRect();
        const r = e.getBoundingClientRect();
        return r.left >= w.left - 1 && r.right <= w.right + 1;
      });
      check(fits, "the open coach view stays inside the visible table box");
      const src = d.locator("details.lv-src").first();
      await src.locator("summary").click();
      check((await src.locator("li").count()) >= 1 && (await src.locator("a").count()) === 0, "sources: outlet and title, no links (D4)");
      await src.evaluate((e) => e.scrollIntoView({ block: "center" }));
      await dshot("D4-sources");
      await d.evaluate((e) => e.scrollIntoView({ block: "start" }));
      await shot("table-detailed-coach");
    }
  }
  section = "table I2";
  check(around.simple === around.default && around.default === around.detailed, "the page around the levels is identical at every level");

  // I5: changing the setting re-renders an open page (no reload); the corner link lands on the setting
  section = "I5";
  await seed({ level: "default" });
  await rounds(m03);
  await page.locator(".lv-corner").click();
  await page.locator("#tactics-detail").waitFor();
  check(await page.evaluate(() => location.hash.startsWith("#/settings")), "corner link opens Settings");
  await page.locator("#tactics-detail .seg button").first().click();
  await page.goBack();
  await page.waitForFunction(() => document.querySelectorAll("section.team-block .lv-extra").length === 0 && document.querySelectorAll("section.team-block").length === 2, null, { timeout: 10000 });
  check((await page.locator(".lv-corner").innerText()).includes(await T("zh-CN", "coach.detail_simple")), "the table follows the new level without a reload");

  // ---- 3. The dual replay --------------------------------------------------------------------------------------------
  section = "replay";
  // Standard: picked R1 full; unpicked R2 brief with expand / collapse; dots = TD-2's picks (I7)
  await seed({ level: "default" });
  await review(m03, "Blue", 1);
  let p = await pane();
  check(p.narration === "full" && p.autopauseBox && !p.autopauseOff, "Standard picked R1: full narration, autopause box");
  const dots = await page.evaluate(() => [...document.querySelectorAll(".rr-chip.lv-dot")].map((x) => [Number(x.dataset.r), x.title]));
  const picks = blue03.picks.rounds.map((x) => x.r);
  check(JSON.stringify(dots.map((d) => d[0])) === JSON.stringify(picks), `dots = TD-2 picks (${dots.map((d) => d[0])})`);
  check(dots[0][1].includes(await T("zh-CN", "levels.replay.why.pistol")), `R1 tooltip names the pistol round (${dots[0][1]})`);
  check((await page.locator(".lv-dot-legend").innerText()).includes(await T("zh-CN", "levels.replay.dot_legend")), "dot legend");
  await shot("replay-standard-picked");
  await review(m03, "Blue", 2);
  p = await pane();
  const brief = kinds(2).filter((k) => ["first_blood", "plant", "end"].includes(k)).length;
  check(p.narration === "brief" && p.ticks === brief, `Standard unpicked R2: brief, ticks = first kill / plant / end (${p.ticks} vs ${brief})`);
  check(p.autopauseOff && !p.autopauseBox && p.brief && !p.canvasR && p.expand, "autopause off, right pane pill + title, expand button");
  await shot("replay-standard-brief");
  await page.locator("[data-expand]").click();
  p = await pane();
  check(p.narration === "full" && p.collapse && p.ticks >= kinds(2).length && p.ticks > brief, `expand: full (${p.ticks} ticks)`);
  await page.locator("[data-collapse]").click();
  check((await pane()).narration === "brief", "collapse: brief again");
  // the other team's dots, Sol's three (bb7cd1af Blue has R1 and R13, not R25 / R27)
  const bb = byStem("bb7cd1af");
  await review(bb, "Blue", 1);
  const bbDots = await page.evaluate(() => [...document.querySelectorAll(".rr-chip.lv-dot")].map((x) => Number(x.dataset.r)));
  const bbPicks = (await get("bb7cd1af/Blue.levels.json")).picks.rounds.map((x) => x.r);
  check(JSON.stringify(bbDots) === JSON.stringify(bbPicks) && bbDots.includes(1) && bbDots.includes(13) && !bbDots.includes(25) && !bbDots.includes(27), `bb7cd1af Blue dots ${bbDots}`);
  await shot("replay-strip-dots", ".rr-strip");

  // Simple: one sentence, no expand, no autopause; a link with a moment opens the full narration (D3)
  await seed({ level: "simple" });
  await review(m03, "Blue", 1);
  p = await pane();
  check(p.narration === "brief" && !p.expand && p.autopauseOff, "Simple: brief, no expand, autopause off");
  check((await page.locator(".lv-brief-texts").innerText()).includes(await T("zh-CN", "levels.replay.brief")), "Simple: 'one sentence' line");
  check((await page.locator(".rr-chip.lv-dot").count()) === 0, "Simple: no dots");
  await shot("replay-simple");
  await review(m03, "Blue", 18, { p: "entry_trade_spacing" });
  p = await pane();
  check(p.narration === "full" && p.collapse && p.autopauseBox, "D3: a linked round opens with its full narration and 收起讲解 at Simple");
  await page.setViewportSize({ width: 1280, height: 1500 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await dshot("D3-link-opened");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator("[data-collapse]").click();
  check((await pane()).narration === "brief", "D3: collapse returns to the brief at Simple");

  // I2 (dual replay): the computed moments, the view and the right pane's state are the same at every level
  section = "replay I2";
  for (const [stem, team, r] of [["03a473ff", "Blue", 13], ["4a1fad2d", "Blue", 10]]) {
    const seen = [];
    for (const level of ["simple", "default", "detailed"]) {
      await seed({ level });
      await review(byStem(stem), team, r);
      const x = await pane();
      seen.push(JSON.stringify([x.moments, x.fix, x.view, x.state]));
    }
    check(new Set(seen).size === 1, `${stem} ${team} R${r}: ${seen[0]}`);
  }

  // ---- 4. The Detailed time point list (I4, D1) ---------------------------------------------------------------------
  section = "time points";
  await seed({ level: "detailed" });
  for (const r of [8, 1]) {
    await review(m03, "Blue", r);
    const stored = blue03.rounds.find((x) => x.r === r).timeline;
    const tl = page.locator("details.lv-timeline");
    check(!(await tl.evaluate((e) => e.open)), `R${r} folded when the round opens`);
    await tl.locator("summary").click();
    const counts = await tl.evaluate((e) => ({
      rows: e.querySelectorAll("li").length,
      buttons: e.querySelectorAll("li button").length,
      plain: e.querySelectorAll('li[data-seek="false"]').length,
      plainFocusable: e.querySelectorAll('li[data-seek="false"] button, li[data-seek="false"] [tabindex]').length,
      buy: e.querySelectorAll('li[data-phase="buy"]').length,
      after: e.querySelectorAll('li[data-phase="after"]').length,
    }));
    const seekable = stored.filter((x) => x.seek).length;
    check(counts.rows === stored.length, `R${r} rows = stored rows (${counts.rows}/${stored.length})`);
    check(counts.buttons + counts.plain === counts.rows && counts.buttons <= seekable && counts.plainFocusable === 0, `R${r} ${counts.buttons} buttons, ${counts.plain} plain, none focusable`);
    if (r === 8) {
      check(counts.after >= 1 && counts.buy >= 1, `R8 has buy-phase and after-the-round rows (${counts.buy}, ${counts.after})`);
      // a click on a non-seekable row does nothing
      const before = await page.locator(".rr-page").getAttribute("data-clock");
      await tl.locator('li[data-seek="false"] .lv-row').first().click();
      check((await page.locator(".rr-page").getAttribute("data-clock")) === before, "a non-seekable row is not clickable");
      // seek keeps playing (autopause off so no stop interferes)
      await page.locator(".rr-controls input[type=checkbox]").uncheck();
      await page.locator("[data-play]").click();
      const target = Number(await tl.locator("li button").nth(3).getAttribute("data-t"));
      await tl.locator("li button").nth(3).click();
      await page.waitForTimeout(400);
      const clock = Number(await page.locator(".rr-page").getAttribute("data-clock"));
      const playing = (await page.locator("[data-play]").innerText()) === (await T("zh-CN", "round_review.pause"));
      check(clock >= target && playing, `seek keeps playing (${clock} ≥ ${target}, playing ${playing})`);
      await page.locator("[data-play]").click();
      await tl.locator('li[data-phase="buy"]').first().evaluate((e) => e.closest("details").scrollIntoView({ block: "start" }));
      await dshot("D1-nonseek-timepoints");
      await shot("replay-detailed-timeline");
      // the open state is kept for this round, a new round opens folded
      await page.locator('.rr-chip[data-r="9"]').click();
      await page.waitForFunction(() => document.querySelector(".rr-page")?.dataset.r === "9");
      check(!(await page.locator("details.lv-timeline").evaluate((e) => e.open)), "R9 opens folded");
    } else check(counts.buy >= 1, `R1 buy-phase rows grouped (${counts.buy})`);
  }
  // D7: the coach view of a round with the TD-2 wordings (W1 smoke before and after, W4 entrances, W8 two marks, and
  // the new "首杀前已经集体进点")
  section = "D7";
  await rounds(byStem("e79d7399"));
  const d7 = page.locator('section.team-block[data-team="Blue"] tr[data-r="18"] + tr details.lv-coach');
  await d7.locator(":scope > summary").click();
  const manUp = await d7.locator('li[data-key="man_up"]').first().innerText();
  const head = (await T("zh-CN", "levels.detailed.man_up_before", { planted: "" })).split("，")[0];
  check(manUp.includes(head), `man_up_before sentence shown (${head})`);
  await d7.evaluate((e) => e.scrollIntoView({ block: "start" }));
  await dshot("D7-sentences");

  // ---- 5. Read states (D5): an old import and a rejected payload -------------------------------------------------------
  section = "read states";
  rewrites.set("03a473ff/Red.levels.json", () => ({ version: 1, read: "missing", team: "Red", reason: "no_rows" }));
  rewrites.set("03a473ff/Blue.levels.json", (j) => ({ ...j, rounds: [{ ...j.rounds[0], secret: 1 }, ...j.rounds.slice(1)] }));
  await seed({ level: "detailed" });
  await rounds(m03);
  const states = await page.evaluate(() => [...document.querySelectorAll("section.team-block")].map((b) => [b.dataset.team, b.dataset.levels, b.querySelector(".lv-read")?.dataset.levelsRead ?? null, b.querySelectorAll(".lv-extra").length]));
  check(JSON.stringify(states.sort()) === JSON.stringify([["Blue", "error", "error", 0], ["Red", "reimport", "reimport", 0]]), `old import and rejected payload: today's table and a grey line (${JSON.stringify(states)})`);
  await page.evaluate(() => document.querySelector(".lv-read")?.scrollIntoView({ block: "center" }));
  await dshot("D5-read-states");
  // the export refuses a rejected payload (nothing is rendered or written)
  const refused = await page.evaluate(async (id) => {
    const { fixtures } = await import("/src/preview.ts");
    const { levelsExport } = await import("/src/export.tsx");
    try {
      await levelsExport(fixtures.find((m) => m.id === id), "detailed");
      return "written";
    } catch (e) {
      return String(e.message ?? e);
    }
  }, m03.id);
  check(refused === "export.error.write", `export with a rejected payload fails (${refused})`);
  rewrites.clear();

  // ---- 6. Export (D6): the dialog names the level; the document at each level ------------------------------------------
  section = "export";
  for (const level of ["simple", "default", "detailed"]) {
    await seed({ level });
    await go(`/match/${m03.id}/report/rounds`);
    await page.locator(".export-trigger").click();
    const dlg = page.locator("dialog[open]");
    await dlg.waitFor();
    const want = await T("zh-CN", "levels.export_option", { level: await T("zh-CN", `coach.detail_${level}`) });
    check((await dlg.locator(`[data-export-level="${level}"]`).innerText()) === want, `dialog names the level (${want})`);
    // TD-4b: the page hint by level (the fitted estimate of the measured PDF pages)
    const pages = await page.evaluate(
      async ([id, level]) => (await import("/src/export-pages.ts")).roundsPagesHint((await import("/src/preview.ts")).fixtures.find((x) => x.id === id).rounds.length, level, "zh-CN"),
      [m03.id, level],
    );
    check((await dlg.locator("[data-export-pages]").innerText()) === (await T("zh-CN", "export.rounds_help", { n: pages })), `page hint by level (${level}: ${pages})`);
    if (level === "detailed") await dshot("D6-export-dialog", "dialog[open]");
    await page.keyboard.press("Escape");
    const html = await page.evaluate(async ([id, level]) => {
      const { fixtures } = await import("/src/preview.ts");
      const { levelsExport, exportAssets } = await import("/src/export.tsx");
      const { renderExport } = await import("/src/export-render.tsx");
      const m = fixtures.find((x) => x.id === id);
      const p = m.players.find((x) => x.is_me);
      const levels = await levelsExport(m, level);
      return renderExport(
        { matches: [m], account: p.account, me: p.account, ranking: m.ranking[p.key], lang: "zh-CN", rounds: true, generatedAt: new Date(), version: "0", levels },
        await exportAssets([m]),
      );
    }, [m03.id, level]);
    const body = html.slice(html.indexOf("</style>"));
    check(new RegExp(`<html[^>]*data-tactics-detail="${level}"`).test(html), "root mark");
    check(body.includes(await T("zh-CN", "levels.header", { level: await T("zh-CN", `coach.detail_${level}`) })), "level line");
    check(!/<(button|script|a)\b|href=/.test(body), "no controls, links or scripts");
    check((body.match(/class="lv-cantsee/g) ?? []).length === (level === "detailed" ? 2 : 0), "回放看不到的 once per team at Detailed");
    check(body.includes('class="lv-appendix"') === (level === "detailed"), "sources appendix at Detailed");
    // TD-4b: Detailed prints each coach note once (appendix); the rounds cite it by number
    check(body.includes('class="lv-notes-appendix"') === (level === "detailed"), "notes appendix at Detailed");
    check(body.includes('class="lv-note-ref"') === (level === "detailed"), "note references at Detailed");
    if (level === "detailed") {
      const doc = await page.context().newPage();
      await doc.setViewportSize({ width: 1280, height: 900 });
      await doc.setContent(html);
      const notes = await doc.evaluate(() => {
        const rounds = document.querySelector(".export-rounds");
        const entries = [...document.querySelectorAll(".lv-notes-appendix li.lv-note-entry")];
        const refs = [...rounds.querySelectorAll(".lv-note-ref")];
        const byN = new Map(entries.map((e) => [e.dataset.note, e.dataset.concept]));
        return {
          inRounds: rounds.querySelectorAll(".lv-note").length,
          entries: entries.length,
          distinct: new Set(entries.map((e) => e.dataset.concept)).size,
          refs: refs.length,
          resolved: refs.filter((r) => byN.get(r.dataset.note) === r.dataset.concept).length,
        };
      });
      check(notes.inRounds === 0 && notes.entries > 0 && notes.distinct === notes.entries, `each note once in the appendix (${notes.entries})`);
      check(notes.refs > notes.entries && notes.resolved === notes.refs, `every reference resolves (${notes.refs})`);
      // on paper the team block is a plain block (WebKit ignores break-inside inside flex), and a row is not cut
      await doc.emulateMedia({ media: "print" });
      const print = await doc.evaluate(() => ({
        team: getComputedStyle(document.querySelector(".team-block")).display,
        row: getComputedStyle(document.querySelector(".print-round-row > table.rr")).breakInside,
        note: getComputedStyle(document.querySelector(".lv-note-entry")).breakInside,
      }));
      check(print.team === "block" && print.row === "avoid" && print.note === "avoid", `print rules ${JSON.stringify(print)}`);
      await doc.emulateMedia({ media: "screen" });
      if (DSHOTS) {
        await doc.locator(".lv-notes-appendix").screenshot({ path: `${DSHOTS}/D6-export-notes.png` });
        shots.push(`${DSHOTS}/D6-export-notes.png`);
      }
      await doc.locator(".lv-tl-export").first().evaluate((e) => e.closest(".print-round-row").scrollIntoView({ block: "start" }));
      if (DSHOTS) {
        await doc.screenshot({ path: `${DSHOTS}/D6-export-detailed.png` });
        await doc.locator(".lv-appendix").screenshot({ path: `${DSHOTS}/D6-export-appendix.png` });
        shots.push(`${DSHOTS}/D6-export-detailed.png`, `${DSHOTS}/D6-export-appendix.png`);
      }
      await doc.close();
    }
  }

  // ---- 7. zh / en × light / dark × 1280 / 375: every new place; no page-level horizontal scroll at 375 ----------------
  section = "layout";
  for (const lang of ["zh-CN", "en"])
    for (const theme of ["light", "dark"])
      for (const width of [1280, 375]) {
        await seed({ lang, theme, level: "detailed", width });
        await go("/settings#tactics-detail");
        await page.locator("#tactics-detail").waitFor();
        await page.waitForTimeout(200);
        check(await noHScroll(), `${lang} ${theme} ${width} settings: no horizontal scroll`);
        await shot("settings-row", "#tactics-detail");
        await rounds(m03);
        check(await noHScroll(), `${lang} ${theme} ${width} table: no horizontal scroll`);
        await page.locator("section.team-block details.lv-coach > summary").first().click();
        await page.locator("section.team-block details.lv-coach").first().evaluate((e) => e.closest("tr").scrollIntoView({ block: "start" }));
        await shot("table-coach");
        await page.locator("section.team-block .patterns").first().evaluate((e) => e.scrollIntoView({ block: "start" }));
        await shot("table-patterns");
        check(await noHScroll(), `${lang} ${theme} ${width} coach view open: no horizontal scroll`);
        await review(m03, "Blue", 8);
        await page.locator("details.lv-timeline summary").click();
        check(await noHScroll(), `${lang} ${theme} ${width} replay + time points: no horizontal scroll`);
        // Neon TD-3 item 10 (rejected after measuring): "Buy phase" / every clock fits its column, never under the tag
        const clocks = await page.evaluate(() =>
          [...document.querySelectorAll("details.lv-timeline .lv-tl .mclock")].map((e) => [e.textContent, e.scrollWidth, e.clientWidth, e.getBoundingClientRect().right, e.nextElementSibling?.getBoundingClientRect().left ?? 1e9]),
        );
        const over = clocks.filter(([, sw, cw, r, next]) => sw > cw + 1 || r > next);
        check(clocks.length > 0 && clocks.some(([t]) => t === (lang === "en" ? "Buy phase" : "买枪阶段")) && over.length === 0, `${lang} ${theme} ${width} time point clocks fit (${clocks.length}, over: ${JSON.stringify(over.slice(0, 2))})`);
        await page.locator("details.lv-timeline").evaluate((e) => e.scrollIntoView({ block: "start" }));
        await shot("replay-timeline");
        await page.evaluate((s) => {
          const x = JSON.parse(localStorage.getItem("demo-coach-settings"));
          localStorage.setItem("demo-coach-settings", JSON.stringify({ ...x, tacticsDetail: s }));
        }, "default");
        await page.reload();
        await page.waitForFunction(() => document.querySelector(".rr-page")?.dataset.levels === "ok", null, { timeout: 30000 });
        await review(m03, "Blue", 2);
        check(await noHScroll(), `${lang} ${theme} ${width} brief narration: no horizontal scroll`);
        await shot("replay-brief");
        await page.locator(".lv-corner").evaluate((e) => e.scrollIntoView({ block: "center" }));
        await shot("replay-corner");
      }
  // reduced motion: the page still opens at the first stop (TA-4b), at a brief level too
  section = "reduced motion";
  await page.emulateMedia({ reducedMotion: "reduce" });
  await seed({ level: "simple" });
  await review(m03, "Blue", 2);
  check((await page.locator(".rr-page").getAttribute("data-narration")) === "brief", "reduced motion: the page opens at Simple");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  section = "page";
  check(errors.length === 0, `no page errors ${errors.slice(0, 3)}`);
  check(outside.size === 0, `no requests outside the two local servers ${[...outside]}`);
  const failed = results.filter((r) => !r.ok);
  return { checks: results.length, failed, shots: shots.length, shotList: shots.filter((s) => s.includes("/D")) };
}
