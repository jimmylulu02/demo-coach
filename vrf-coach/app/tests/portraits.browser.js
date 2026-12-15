// Run with playwright-cli run-code --filename against npm run dev (README).
async (page) => {
  const data = await page.evaluate(async () => {
    const { fixtures } = await import("/src/preview.ts");
    // Give two synthetic preview players one shared alias to expose the combined switch.
    const selected = {};
    for (const m of fixtures)
      selected[m.id] = [m.players.find((p) => p.is_me).key];
    for (const m of fixtures.slice(0, 2)) {
      const other = m.players.find((p) => !p.is_me);
      other.account = "portrait-preview-only";
      selected[m.id].push(other.key);
    }
    const match = fixtures.find((m) => m.match.map_en === "Fracture");
    selected[match.id] = match.players.map((p) => p.key);
    return {
      ids: fixtures.map((m) => m.id),
      selected,
      id: match.id,
      me: match.players.find((p) => p.is_me).account,
    };
  });
  const results = [];
  async function navigate(route) {
    await page.evaluate((route) => {
      location.hash = `#${route}`;
    }, route);
  }
  async function check(selector, size, count) {
    const icons = page.locator(selector);
    await icons.first().waitFor();
    if ((await icons.count()) !== count)
      throw Error(`${selector}: wrong icon count`);
    await page.waitForFunction(
      (selector) =>
        [...document.querySelectorAll(selector)].every((icon) => {
          const img = icon.querySelector("img");
          return img && img.complete && img.naturalWidth === 64;
        }),
      selector,
    );
    const values = await icons.evaluateAll((icons) =>
      icons.map((icon) => {
        const s = getComputedStyle(icon),
          rect = icon.getBoundingClientRect();
        const expected = getComputedStyle(document.documentElement)
          .getPropertyValue(
            icon.classList.contains("enemy") ? "--dc-enemy" : "--dc-ally",
          )
          .trim();
        const probe = document.createElement("span");
        probe.style.color = expected;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        // Chromium quantizes fractional borders to device pixels at 1x; inspect the authored width.
        return [
          rect.width,
          rect.height,
          icon.style.borderWidth,
          s.borderTopColor === color,
          icon.querySelector("img").getAttribute("alt"),
        ];
      }),
    );
    for (const [w, h, ring, color, alt] of values)
      if (
        w !== size ||
        h !== size ||
        ring !== `${size === 16 ? 1.5 : 2}px` ||
        !color ||
        alt !== ""
      )
        throw Error(
          `${selector}: wrong dimensions, ring or alt ${JSON.stringify(values)}`,
        );
    results.push(selector);
  }
  for (const lang of ["zh-CN", "en"])
    for (const theme of ["dark", "light"]) {
      await page.evaluate(
        (settings) =>
          localStorage.setItem("demo-coach-settings", JSON.stringify(settings)),
        {
          imported: data.ids,
          selected: data.selected,
          me: data.me,
          lang,
          theme,
        },
      );
      await page.reload();
      await page.waitForFunction(
        ({ lang, theme }) =>
          document.documentElement.lang === lang &&
          document.documentElement.dataset.theme === theme,
        { lang, theme },
      );
      await check(".mlist .agent-icon", 16, 13);
      const clipped = await page.locator(".m-sub").evaluateAll((rows) =>
        rows.some((row) => {
          const box = row.getBoundingClientRect(),
            icon = row
              .querySelector(".agent-with-icon")
              .getBoundingClientRect();
          return icon.left < box.left || icon.right > box.right;
        }),
      );
      if (clipped)
        throw Error("Sidebar portrait/name clipped by match metadata");
      await navigate(`/match/${data.id}/scoreboard`);
      await check(".sb .agent-icon", 24, 10);
      if ((await page.locator(".sb .agent-icon.enemy").count()) !== 5)
        throw Error("Enemy rings missing");
      await page.screenshot({
        path: `/private/tmp/p36-scoreboard-${lang}-${theme}.png`,
      });
      await navigate(`/match/${data.id}/report/overview`);
      await check(".players .agent-icon", 20, 10);
      await check(".stats .agent-icon", 32, 1);
      if (await page.locator(".finding .agent-icon").count())
        throw Error("Portrait in problem text");
      await page.screenshot({
        path: `/private/tmp/p36-overview-${lang}-${theme}.png`,
      });
      await navigate(`/match/${data.id}/report/rounds`);
      await page.locator(".rr").first().waitFor();
      if (
        await page
          .locator(".team-block .agent-icon, .patterns .agent-icon")
          .count()
      )
        throw Error("Portrait in round review sentence");
      await navigate("/combined/overview");
      await check(".mt .agent-icon", 20, 13);
      // Reload resets the preview-only alias: patch again without changing app state.
      await page.evaluate(async () => {
        const { fixtures } = await import("/src/preview.ts");
        for (const m of fixtures.slice(0, 2))
          m.players.find((p) => !p.is_me).account = "portrait-preview-only";
      });
      await navigate("/import");
      await page.locator(".drop").waitFor();
      await navigate("/combined/overview");
      await page.waitForFunction(
        () => document.querySelectorAll(".players .agent-icon").length >= 2,
      );
      const switchCount = await page.locator(".players .agent-icon").count();
      if (switchCount < 2) throw Error("Combined switch not exercised");
      await check(".players .agent-icon", 20, switchCount);
      await navigate("/settings");
      await check(".set-row .agent-icon", 20, 1);
      await page.locator(".assets-credit").waitFor();
    }
  // Actual browser image error, followed by a locale change of the same fallback.
  await page.route("**/generated/riot/agents/*", (route) => route.abort());
  await page.reload();
  await page.waitForFunction(
    () => document.querySelectorAll(".agent-icon.fallback").length >= 14,
  );
  if (await page.locator(".agent-icon img").count())
    throw Error("Broken img remained after error");
  await page.unroute("**/generated/riot/agents/*");
  return {
    placementChecks: results.length,
    languages: 2,
    themes: 2,
    imageErrorFallback: true,
  };
}
