// Run with playwright-cli run-code --filename (see README). Uses synthetic fixtures only.
async (page) => {
  const fixtures = await page.evaluate(async () => {
    const { fixtures } = await import("/src/preview.ts");
    return fixtures.map((m) => ({
      id: m.id,
      outlier: m.match.flags.includes("kill_outlier"),
      me: m.players.find((p) => p.is_me).account,
      other: m.players.find((p) => !p.is_me).account,
    }));
  });
  if (fixtures.length !== 13 || fixtures.filter((m) => m.outlier).length !== 1)
    throw Error("Expected the 13-match preview with one excluded match");
  const normal = fixtures.find((m) => !m.outlier);
  const outlier = fixtures.find((m) => m.outlier);
  const sidebar = page.locator(".side button.nav").first();
  const results = [];

  async function seed(lang, imported = fixtures.map((m) => m.id), me = normal.me) {
    await page.evaluate(
      (settings) => {
        history.replaceState(null, "", "?coachPreview=no-key#/import");
        localStorage.setItem("demo-coach-settings", JSON.stringify(settings));
      },
      { lang, theme: "dark", imported, me, selected: {}, tacticsDetail: "default" },
    );
    await page.reload();
    await sidebar.waitFor();
    await page.waitForFunction((lang) => document.documentElement.lang === lang, lang);
  }

  async function assertAnchor(label) {
    await page.waitForURL((url) => decodeURIComponent(url.hash) === "#/settings#ai", { timeout: 5000 });
    // Check geometry, not just DOM presence or Playwright's visibility heuristic. Since TA-6 / TD-3 the AI section
    // (provider, model, key, detail level, saved reports) is taller than a 680 px window, so the whole section can no
    // longer fit: the anchor must scroll, and the section heading, the key field and the connection test button
    // (the key setting the player came for) must each lie entirely inside the scrolled viewport.
    await page.waitForFunction(() => {
      const main = document.querySelector(".main");
      const ai = document.querySelector("#ai");
      if (!main || !ai) return false;
      const viewport = main.getBoundingClientRect();
      const inside = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.height > 0 && r.top >= viewport.top - 1 && r.bottom <= viewport.bottom + 1;
      };
      const test = [...ai.querySelectorAll("button")].find((b) => /Test connection|测试连接/i.test(b.textContent));
      return main.scrollTop > 0 && inside(ai.querySelector("h2")) &&
        inside(ai.querySelector('input[type="password"]')) && inside(test);
    }, null, { timeout: 5000 }).catch(async (e) => {
      const state = await page.evaluate(() => {
        const main = document.querySelector(".main");
        const ai = document.querySelector("#ai");
        const box = (el) => el && [el.getBoundingClientRect().top, el.getBoundingClientRect().bottom].map(Math.round);
        return { hash: location.hash, scrollTop: main?.scrollTop, viewport: box(main), section: box(ai),
          heading: box(ai?.querySelector("h2")), key: box(ai?.querySelector('input[type="password"]')) };
      });
      throw Error(`${label}: AI key setting not in view ${JSON.stringify(state)} (${e.message})`);
    });
    const test = page.locator("#ai button").filter({ hasText: /Test connection|测试连接/i });
    if (!(await test.isDisabled())) throw Error(`${label}: keyless connection test is enabled`);
    results.push(label);
  }

  for (const [width, height] of [[1024, 680], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    for (const lang of ["zh-CN", "en"]) {
      await seed(lang);
      await sidebar.click();
      const shown = Number(await sidebar.locator(".count").innerText());
      const subtitle = await page.evaluate(async (lang) => {
        const { text } = await import("/src/i18n.ts");
        return text(lang, "combined.subtitle", { who: text(lang, "combined.who_me"), n: 12 });
      }, lang);
      if (shown !== 12 || !(await page.locator(".report-head > p").innerText()).includes(subtitle))
        throw Error(`${lang}: sidebar and combined header must both count 12`);

      for (const route of [`/match/${normal.id}/report/overview`, "/combined/overview"]) {
        for (const visit of ["first", "repeat"]) {
          // Change the HashRouter route without reloading the app.
          await page.evaluate((route) => { location.hash = `#${route}`; }, route);
          // TA-4 proto r1: a match report opens the coach as its third tab; the combined report keeps the link card.
          // TA-6: the tab opens the saved-report list, whose round "+" opens the match picker (`?new=1`); the
          // combined card's `/coach?match=…` opens the picker directly. The no-key notice sits in the picker footer.
          if (route.startsWith("/match/")) {
            await page.locator('a.tab[href*="/report/ai"]').click();
            await page.locator('.coach-page[data-view="list"] .coach-new-btn[data-coach="new"]').click();
          } else await page.locator(".coach-entry").click();
          await page.locator('.coach-page[data-view="new"]').waitFor();
          await page.locator('.coach-no-key a[href="#/settings#ai"]').click();
          await assertAnchor(`${width}x${height} ${lang} ${route} ${visit}`);

          // Settings remains mounted: remove the anchor through its sidebar link,
          // scroll away, then restore the anchored history entry.
          await page.locator('.side a[href="#/settings"]').click();
          await page.waitForURL((url) => url.hash === "#/settings");
          // The address changes before React Router's transition commits. Allow
          // that distinct visit to finish before performing a separate Back action.
          await page.waitForTimeout(100);
          await page.locator(".main").evaluate((el) => { el.scrollTop = 0; });
          await page.goBack();
          await assertAnchor(`${width}x${height} ${lang} mounted settings ${visit}`);
        }
      }
    }
  }

  // Sol BT-1 review: the AI section's controls load lazily. Delay that module so the anchor lands before they exist.
  // (a) Nobody scrolls: once they load, the anchor is aligned again (the key field and test button come into view).
  // (b) The player scrolls away before they load: the page must stay where the player put it (no pull back).
  await page.setViewportSize({ width: 1280, height: 800 });
  let lazyChecks = 0;
  for (const scrollAway of [false, true]) {
    await page.route(/connection-settings/, async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await seed("zh-CN");
    await page.evaluate(() => { location.hash = "#/settings#ai"; });
    await page.locator("#ai h2").waitFor();
    if (await page.locator('#ai input[type="password"]').count())
      throw Error("lazy AI controls were not delayed; the check would prove nothing");
    await page.waitForTimeout(300); // the first alignment (next frame) has run
    if (scrollAway) await page.locator(".main").evaluate((el) => { el.scrollTop = 0; });
    await page.locator('#ai input[type="password"]').waitFor({ timeout: 10000 });
    await page.waitForTimeout(300); // a re-alignment, if any, has run
    if (scrollAway) {
      const top = await page.locator(".main").evaluate((el) => el.scrollTop);
      if (top !== 0) throw Error(`lazy AI section pulled the player back to the anchor (scrollTop ${top})`);
    } else await assertAnchor("1280x800 zh-CN lazy AI controls delayed");
    await page.unroute(/connection-settings/);
    lazyChecks++;
  }

  // Inclusion affects the badge, while account presence alone enables the entry.
  for (const lang of ["zh-CN", "en"]) {
    const cases = [
      { imported: [normal.id], count: 1, disabled: true },
      { imported: [normal.id, outlier.id], count: 1, disabled: false },
      { imported: [outlier.id], count: 0, disabled: true },
      { imported: fixtures.map((m) => m.id), me: normal.other, count: 1, disabled: true },
      { imported: fixtures.map((m) => m.id), me: null, count: 0, disabled: true },
    ];
    for (const c of cases) {
      await seed(lang, c.imported, c.me === undefined ? normal.me : c.me);
      if (Number(await sidebar.locator(".count").innerText()) !== c.count ||
          await sidebar.isDisabled() !== c.disabled)
        throw Error(`${lang}: incorrect count or eligibility for ${c.imported.length} imports`);
    }
  }
  return { anchorChecks: results.length, lazyChecks, countChecks: 14, passed: true };
}
