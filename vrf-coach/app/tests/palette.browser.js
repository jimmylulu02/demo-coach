// Playwright CLI; see README's P3-7 instructions. All adapters are browser-local.
// Runtime reports contain anonymous player aliases.
async (page) => {
  const data = "http://127.0.0.1:1435";
  await page.unrouteAll({ behavior: "wait" });
  const runtime = await (await page.request.get(data + "/runtime.json")).json();
  const matches = runtime.matches,
    m = matches.find((m) => m.id.startsWith("e79d7399"));
  const player = m.players.find((p) => p.key === "Blue Phoenix");
  const errors = [],
    shots = [],
    checks = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/src/preview.ts*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    body = body.replace(
      "export const fixtures = data.matches;",
      `export const fixtures = ${JSON.stringify(matches)};`,
    );
    body = body.replace(
      "export const combinedFixture = data.combined;",
      `export const combinedFixture = ${JSON.stringify(runtime.combined)};`,
    );
    await route.fulfill({ response, body });
  });
  await page.route("**/src/state.tsx*", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "const value = useModel();",
      "const value = useModel(); window.__paletteModel = value;",
    );
    await route.fulfill({ response, body });
  });
  await page.route("**/src/backend.ts*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    body = body.replace(
      "export async function replayRound(matchId, round) {",
      "export async function replayRound(matchId, round) { return fetch(`/__palette/${matchId.slice(0,8)}-${round}.json`).then(r=>r.json());",
    );
    body = body.replace(
      "export async function replayOutline(map) {",
      "export async function replayOutline(map) { return fetch(`/__palette/outline-${map}.json`).then(r=>r.json());",
    );
    body = body.replace(
      "export async function combinedReport(ids, key) {",
      `export async function combinedReport(ids, key) { return ${JSON.stringify(runtime.combined)};`,
    );
    await route.fulfill({ response, body });
  });
  await page.route("**/__palette/*", async (route) => {
    const response = await page.request.get(
      data + "/" + new URL(route.request().url()).pathname.split("/").pop(),
    );
    await route.fulfill({
      status: response.status(),
      body: await response.body(),
      contentType: "application/json",
    });
  });
  let prefix = "";
  async function shot(name) {
    await page.waitForTimeout(100);
    const geom = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth <= innerWidth,
      main:
        document.querySelector(".main").scrollWidth <=
        document.querySelector(".main").clientWidth,
      dialogs: [...document.querySelectorAll("dialog[open]")].every((e) => {
        const r = e.getBoundingClientRect();
        return (
          r.left >= 0 &&
          r.top >= 0 &&
          r.right <= innerWidth + 1 &&
          r.bottom <= innerHeight + 1 &&
          e.scrollWidth <= e.clientWidth
        );
      }),
    }));
    if (Object.values(geom).some((x) => !x))
      throw Error(prefix + " " + name + " overflow " + JSON.stringify(geom));
    await page.screenshot({
      path: `/private/tmp/p37/screens/${prefix}-${name}.png`,
    });
    shots.push(prefix + "-" + name);
  }
  async function nav(route, selector) {
    await page.evaluate((route) => (location.hash = "#" + route), route);
    await page.locator(selector).first().waitFor();
    await page.locator(".main").evaluate((e) => (e.scrollTop = 0));
  }
  async function seed(lang, theme, width, height) {
    prefix = `${lang}-${theme}-${width}`;
    await page.setViewportSize({ width, height });
    await page.evaluate(
      ({ matches, m, player, lang, theme }) => {
        localStorage.setItem(
          "demo-coach-settings",
          JSON.stringify({
            lang,
            theme,
            me: player.account,
            imported: matches.map((m) => m.id),
            selected: { [m.id]: [player.key, m.players[0].key] },
            replay: { map_style: "official" },
          }),
        );
        history.replaceState(null, "", "#/import");
      },
      { matches, m, player, lang, theme },
    );
    await page.reload();
    await page.locator(".drop").waitFor();
    await page.waitForFunction(() => window.__paletteModel?.ready);
  }
  for (const [width, height] of [
    [1280, 800],
    [1024, 680],
  ])
    for (const lang of ["zh-CN", "en"])
      for (const theme of ["dark", "light"]) {
        await seed(lang, theme, width, height);
        await shot("import");
        await page.evaluate(() => window.__paletteModel.setOver(true));
        await shot("drop-over");
        await page.evaluate(() => {
          window.__paletteModel.setOver(false);
          window.__paletteModel.setJobs([
            {
              file_id: "qa1",
              name: "sample.vrf",
              path: "sample.vrf",
              status: "analyzing",
              pct: 72,
            },
            {
              file_id: "qa2",
              name: "invalid.txt",
              path: "invalid.txt",
              status: "failed",
              pct: 0,
              error: { code: "not_vrf" },
            },
          ]);
        });
        await shot("import-progress-error");
        await nav(`/match/${m.id}/scoreboard`, ".sb");
        await shot("scoreboard");
        await page.locator(".cbox").first().focus();
        await shot("focus");
        const route = `/match/${m.id}/report/`;
        await nav(
          route + "overview?player=" + encodeURIComponent(player.key),
          ".overview",
        );
        await shot("overview");
        await page
          .locator(".main")
          .evaluate((e) => (e.scrollTop = e.scrollHeight));
        await shot("overview-bottom");
        await page.locator(".main").evaluate((e) => (e.scrollTop = 0));
        await page.locator(".export-trigger").click();
        await shot("export-single");
        await page.keyboard.press("Escape");
        await nav(
          route + "rounds?player=" + encodeURIComponent(player.key),
          ".rchip",
        );
        await shot("rounds");
        await page.locator(".sitem").first().scrollIntoViewIfNeeded();
        await page.locator(".sitem").first().focus();
        await page.locator(".replay-snapshot canvas").waitFor();
        await shot("snapshot");
        await page.locator(".rchip").first().click();
        await page.locator("dialog[open] canvas").waitFor();
        await page.waitForTimeout(300);
        await shot("replay-official");
        await page.locator(".replay-events button").first().click();
        await page.locator(".replay-map-style button").nth(1).click();
        await page.waitForTimeout(200);
        await shot("replay-outline");
        await page.keyboard.press("Escape");
        await nav("/combined/overview", ".overview");
        await shot("combined");
        await page
          .locator(".main")
          .evaluate((e) => (e.scrollTop = e.scrollHeight));
        await shot("combined-bottom");
        await page.locator(".main").evaluate((e) => (e.scrollTop = 0));
        await page.locator(".export-trigger").click();
        await shot("export-combined");
        await page.keyboard.press("Escape");
        await nav("/settings", ".set-sec");
        await shot("settings");
        await page
          .locator(".main")
          .evaluate((e) => (e.scrollTop = e.scrollHeight));
        await shot("settings-bottom");
        // DESIGN 7.6 variants use local copies, never engine or stored replay data.
        await page.evaluate(
          ({ id, key }) => {
            const model = window.__paletteModel;
            model.setSettings((s) => ({
              ...s,
              selected: { [id]: [] },
              me: undefined,
            }));
          },
          { id: m.id, key: player.key },
        );
        await nav(`/match/${m.id}/scoreboard`, ".sb");
        await shot("scoreboard-unselected");
        await page.evaluate(
          ({ id, key }) => {
            const model = window.__paletteModel;
            const copy = structuredClone(model.matches);
            const match = copy.find((m) => m.id === id);
            match.match.flags.push("kill_outlier");
            match.players.find((p) => p.key === key).flags = [
              "view_hit_mismatch",
            ];
            match.ranking[key] = { ranked: [], examples: [] };
            match.tactics.supported = false;
            model.setMatches(copy);
            model.setSettings((s) => ({ ...s, selected: { [id]: [key] } }));
          },
          { id: m.id, key: player.key },
        );
        await nav(
          route + "overview?player=" + encodeURIComponent(player.key),
          ".overview",
        );
        await shot("empty-report-anomaly");
        await nav(
          route + "rounds?player=" + encodeURIComponent(player.key),
          ".rchip",
        );
        await shot("unsupported-map");
        await page.evaluate(() => window.__paletteModel.setMatches([]));
        await nav("/combined/overview", ".finding");
        await shot("combined-unavailable");
        checks.push(prefix);
      }
  if (errors.length) throw Error(errors.join("\n"));
  return { checks, screenshots: shots.length, errors };
}
