// TA-4 phase 2 (TEAM_ASSESSMENT Part 6): the team assessment in the browser preview, over the App's own data path
// (preview `team_assessment` stand-in -> teamwork-build.ts): bad cards 0 / 2 / 3, "+N", did-well, thin / n.a., the
// pattern line, desktop and 375 px, zh / en; `?player=` of an unticked player; the AI tab; the merged report and the
// picker bounds. With the preview on port 1420:
//   npx --package @playwright/cli playwright-cli -s=ta4 open http://127.0.0.1:1420
//   npx --package @playwright/cli playwright-cli -s=ta4 run-code --filename tests/assessment.browser.js
// Screenshots: set window.__TA4_SHOTS__ to a folder outside the repository first (an init script); without it none.
async (page) => {
  const shots = await page.evaluate(() => window.__TA4_SHOTS__ || "");
  const fixtures = await page.evaluate(async () => {
    const { fixtures } = await import("/src/preview.ts");
    return fixtures.map((m) => ({
      id: m.id,
      me: m.players.find((p) => p.is_me).account,
      meKey: m.players.find((p) => p.is_me).key,
      meTeam: m.players.find((p) => p.is_me).team,
      other: m.players.find((p) => p.team !== m.players.find((q) => q.is_me).team).key,
    }));
  });
  if (fixtures.length !== 13) throw Error("Expected the 13-match preview");
  const byStem = (s) => fixtures.find((m) => m.id.startsWith(s));
  const results = [];
  const me = fixtures[0].me;

  async function seed(lang, theme = "dark") {
    await page.evaluate(
      (settings) => {
        history.replaceState(null, "", "#/import");
        localStorage.setItem("demo-coach-settings", JSON.stringify(settings));
      },
      { lang, theme, imported: fixtures.map((m) => m.id), me, selected: {}, tacticsDetail: "default" },
    );
    await page.reload();
    await page.locator(".side button.nav").first().waitFor({ state: "attached" });
    await page.waitForFunction((lang) => document.documentElement.lang === lang, lang);
  }
  async function go(route) {
    await page.evaluate((route) => { location.hash = `#${route}`; }, route);
  }
  async function section(m, team) {
    const sel = `#ta-${m.id}-${team} section.ta`;
    await page.locator(`${sel}[data-status="ok"]`).waitFor({ timeout: 10000 });
    const head = page.locator(`#ta-${m.id}-${team} .ta-head button[aria-expanded="false"]`);
    if (await head.count()) await head.first().click();
    return page.locator(sel);
  }
  async function shot(name) {
    if (!shots) return;
    await page.screenshot({ path: `${shots}/${name}.png`, fullPage: false });
  }
  const T = (lang, key, v = {}) =>
    page.evaluate(async ([lang, key, v]) => (await import("/src/i18n.ts")).text(lang, key, v), [lang, key, v]);

  // Real cases of the 13 matches (the recorder's team): bad cards, "+N", did-well, thin / n.a., the pattern line.
  const cases = [
    { stem: "bfd96ba4", bad: 0, plus: false, well: true, thin: true, na: true, trend: false },
    { stem: "03a473ff", bad: 2, plus: false, well: false, thin: false, na: false, trend: true },
    { stem: "1a35fead", bad: 3, plus: false, well: false, thin: false, na: false, trend: true },
    { stem: "b4bb658f", bad: 2, plus: true, well: false, thin: false, na: false, trend: true },
    { stem: "1ec8306c", bad: 3, plus: false, well: false, thin: true, na: true, trend: true },
  ];
  for (const [w, h] of [[1280, 800], [375, 812]])
    for (const lang of ["zh-CN", "en"]) {
      await page.setViewportSize({ width: w, height: h });
      await seed(lang, w === 375 ? "light" : "dark");
      for (const c of cases) {
        const m = byStem(c.stem);
        await go(`/match/${m.id}/report/rounds`);
        const s = await section(m, m.meTeam);
        const got = {
          bad: await s.locator('.ta-part[data-verdict="bad"] > .ta-card').count(),
          plus: (await s.locator(".ta-plus").count()) > 0,
          well: (await s.locator('[data-line="did-well"]').count()) > 0,
          thin: (await s.locator('[data-line="thin"]').count()) > 0,
          na: (await s.locator('[data-line="na"]').count()) > 0,
          // The pattern line (整场规律) of this team: in the team's own block, after its round grid.
          trend: (await page.locator(`#ta-${m.id}-${m.meTeam}`).locator("xpath=..").locator(".patterns .ta-trend").count()) > 0,
        };
        for (const k of Object.keys(got))
          if (got[k] !== c[k]) throw Error(`${w} ${lang} ${c.stem}: ${k} ${got[k]} != ${c[k]}`);
        // Nothing unfinished in the text, no raw IDs.
        const html = await s.innerHTML();
        if (/\{\{|undefined|NaN|[0-9a-f]{8}-[0-9a-f]{4}-/.test(html)) throw Error(`${c.stem}: raw text in the section`);
        // "+N" opens the hidden rows.
        if (c.plus) {
          const before = await s.locator(".ta-chip:not(.ta-plus)").count();
          await s.locator(".ta-plus").click();
          if ((await s.locator(".ta-chip:not(.ta-plus)").count()) <= before) throw Error(`${c.stem}: +N did not open the rows`);
        }
        // Nothing sticks out of the page at this width.
        const over = await s.evaluate((el) => el.scrollWidth - el.clientWidth);
        if (over > 1) throw Error(`${w} ${lang} ${c.stem}: the section overflows by ${over}px`);
        // TA-4 fix 1 (Neon S12): the "也没做到 / 也做到了" chips wrap; none is cut off or scrolled out of its row.
        const cut = await s.evaluate((el) =>
          [...el.querySelectorAll(".ta-chips")].flatMap((row) => {
            const box = row.getBoundingClientRect();
            const out = [...row.querySelectorAll(".ta-chip")].filter((c) => {
              const r = c.getBoundingClientRect();
              return r.left < box.left - 1 || r.right > box.right + 1 || c.scrollWidth > c.clientWidth + 1;
            });
            return row.scrollWidth > row.clientWidth + 1 || out.length ? [out.length || "row"] : [];
          }),
        );
        if (cut.length) throw Error(`${w} ${lang} ${c.stem}: list chips cut off (${cut.join(", ")})`);
        results.push(`${w} ${lang} ${c.stem}`);
        if (c.stem === "03a473ff") {
          await s.scrollIntoViewIfNeeded();
          await shot(`rounds-${lang}-${w === 375 ? "375-light" : "desktop-dark"}`);
        }
      }
    }
  // Both themes on desktop for the screenshot set.
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const lang of ["zh-CN", "en"]) {
    await seed(lang, "light");
    const m = byStem("03a473ff");
    await go(`/match/${m.id}/report/rounds`);
    const s = await section(m, m.meTeam);
    await s.scrollIntoViewIfNeeded();
    await shot(`rounds-${lang}-desktop-light`);
    await seed(lang, "dark");
    await go(`/match/${m.id}/report/rounds?part=me`);
    await page.locator('.me-part[data-whose="me"] .me-key').first().waitFor({ timeout: 10000 });
    await shot(`part-b-${lang}-desktop-dark`);
  }

  // A link that names a player who is not ticked (the default selection is the ★ me player only).
  await seed("zh-CN");
  {
    const m = byStem("03a473ff");
    await go(`/match/${m.id}/report/rounds?player=${encodeURIComponent(m.other)}&part=me`);
    await page.locator('.me-part[data-whose="enemy"]').waitFor({ timeout: 10000 });
    if ((await page.locator(".players .pchip").count()) !== 2) throw Error("the unticked player's chip is not shown");
    if ((await page.locator('.players .pchip[aria-pressed="true"] .me').count()) !== 0)
      throw Error("the pressed chip is ★ me, not the linked player");
    await shot("unticked-player-link");
    await go(`/match/${m.id}/report/rounds?player=nope`);
    await page.waitForFunction(() => document.querySelectorAll(".players .pchip").length === 1);
    if ((await page.locator('.players .pchip[aria-pressed="true"] .me').count()) !== 1) throw Error("bad ?player= is not the default");
    results.push("?player=");
  }

  // The AI coach tab: the saved reports first (TA-6 D: "包含这场的报告", then "其他已保存的报告"); "+" opens the
  // picker with this match ticked (TA-6 proto rev 1).
  {
    const m = byStem("03a473ff");
    await go(`/match/${m.id}/report/ai`);
    await page.locator('.coach-page.coach-in-report[data-view="list"]').waitFor();
    const head = await page.locator(".coach-saved h2").first().innerText();
    if (head !== (await T("zh-CN", "coach.saved_this_match"))) throw Error(`AI tab: saved heading ${head}`);
    await shot("ai-tab");
    await page.locator('.coach-new-btn[data-coach="new"]').click();
    await page.locator(`.coach-match[data-checked="true"]`).first().waitFor({ timeout: 10000 });
    const ticked = await page.locator('.coach-match input[type="checkbox"]:checked').count();
    if (ticked !== 1) throw Error(`AI tab: ${ticked} matches ticked`);
    await shot("ai-tab-new");
    results.push("ai tab");
  }

  // The merged report from the picker: the phase 1 pair (preview data), picker bounds, an unknown set.
  for (const lang of ["zh-CN", "en"]) {
    await seed(lang);
    const pair = [byStem("9cf73d54").id, byStem("1c6279a5").id];
    await go(`/combined/overview?ids=${pair.join(",")}`);
    const sec = page.locator("section.ta[data-status='ok']");
    await sec.waitFor({ timeout: 10000 });
    const title = await sec.locator("h3, h2").first().innerText();
    if (!title.includes(lang === "en" ? "2 matches" : "2 场")) throw Error(`merged title ${title}`);
    const chips = await sec.locator(".ta-cite").allInnerTexts();
    if (!chips.length || !chips.every((c) => /M[12]/.test(c))) throw Error(`merged cites ${chips.slice(0, 4)}`);
    await shot(`merged-${lang}`);
    // Not in the preview's three sets: a plain line, no cards.
    await go(`/combined/overview?ids=${[byStem("03a473ff").id, byStem("1a35fead").id].join(",")}`);
    await page.locator('.banner[data-merged="error"]').waitFor({ timeout: 10000 });
    if (!(await page.locator(".banner").innerText()).includes(await T(lang, "assessment_ui.preview_missing")))
      throw Error("preview_missing line");
    // 1 and 6 ids explain the bounds.
    await go(`/combined/overview?ids=${pair[0]}`);
    await page.locator(".banner").filter({ hasText: await T(lang, "combined.pick_few", { n: 1 }) }).waitFor();
    const six = fixtures.slice(0, 6).map((m) => m.id).join(",");
    await go(`/combined/overview?ids=${six}`);
    await page.locator(".banner").filter({ hasText: await T(lang, "combined.pick_many", { n: 6, k: 1 }) }).waitFor();
    results.push(`merged ${lang}`);
  }
  return results;
}
