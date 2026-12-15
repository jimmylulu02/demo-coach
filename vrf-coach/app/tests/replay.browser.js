// playwright-cli run-code --filename tests/replay.browser.js (README).
// Test-only module adapter: anonymous real command-service outputs, not bundled fixtures.
async (page) => {
  const base = "http://127.0.0.1:1435";
  const runtime = await (await page.request.get(`${base}/runtime.json`)).json();
  const matches = runtime.matches;
  const m = matches.find((m) => m.id.startsWith("e79d7399"));
  const player = m.players.find((p) => p.key === "Blue Phoenix");
  const requests = [];
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/src/preview.ts*", async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(
      "export const fixtures = data.matches;",
      `export const fixtures = ${JSON.stringify(matches)};`,
    );
    await route.fulfill({ response, body });
  });
  await page.route("**/src/backend.ts*", async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    body = body.replace(
      "export async function replayRound(matchId, round) {",
      'export async function replayRound(matchId, round) { return fetch(`/__p35_round/${matchId.slice(0,8)}-${round}.json`).then(r=>{if(!r.ok)throw Error("round");return r.json()});',
    );
    body = body.replace(
      "export async function replayOutline(map) {",
      "export async function replayOutline(map) { return fetch(`/__p35_round/outline-${map}.json`).then(r=>r.json());",
    );
    await route.fulfill({ response, body });
  });
  await page.route("**/__p35_round/*", async (route) => {
    const file = new URL(route.request().url()).pathname.split("/").pop();
    requests.push(file);
    const response = await page.request.get(`${base}/${file}`);
    await route.fulfill({
      status: response.status(),
      body: await response.body(),
      contentType: "application/json",
    });
  });
  async function seed(lang, theme, width = 1280, height = 800) {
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
            selected: { [m.id]: [player.key] },
            route: `/match/${m.id}/report/rounds?player=${encodeURIComponent(player.key)}`,
          }),
        );
      },
      { matches, m, player, lang, theme },
    );
    await page.reload();
    await page.goto(
      `http://127.0.0.1:1420/#/match/${m.id}/report/rounds?player=${encodeURIComponent(player.key)}`,
    );
    await page.locator(".rchip").first().waitFor();
  }
  const checks = [];
  for (const lang of ["en", "zh-CN"])
    for (const theme of ["dark", "light"]) {
      await seed(lang, theme);
      const item = page.locator(".sitem").first();
      const before = requests.filter((s) => s === "e79d7399-0.json").length;
      // The team sections above push the table below the fold: scroll first, since a scroll hides the snapshot.
      await item.scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      await item.hover();
      await page.locator(".replay-snapshot canvas").waitFor();
      if (
        (await page
          .locator(".replay-snapshot")
          .evaluate((el) => getComputedStyle(el).pointerEvents)) !== "none"
      )
        throw Error("snapshot blocks pointer");
      await page.screenshot({
        path: `/private/tmp/p35-snapshot-${lang}-${theme}.png`,
      });
      await item.click();
      await page.locator("dialog[open] canvas").waitFor();
      if (requests.filter((s) => s === "e79d7399-0.json").length - before !== 1)
        throw Error("hover/click refetched round");
      const range = page.locator(".replay-timeline input");
      let value = Number(await range.inputValue());
      await page.keyboard.press("Shift+ArrowRight");
      if (Number(await range.inputValue()) !== value + 5000)
        throw Error("5s seek failed");
      await page.keyboard.press("ArrowRight");
      const stepped = Number(await range.inputValue());
      if (!(stepped > value + 5000)) throw Error("next event failed");
      await page.keyboard.press("ArrowLeft");
      if (!(Number(await range.inputValue()) < stepped))
        throw Error("previous event failed");
      await page.getByRole("button", { name: "4×", exact: true }).click();
      await page.keyboard.press("Space");
      await page.waitForTimeout(400);
      await page.keyboard.press("Space");
      if (Number(await range.inputValue()) <= value + 5000)
        throw Error("playback did not move");
      for (const box of await page.locator(".replay-layers input").all()) {
        const old = await box.isChecked();
        await box.click();
        if ((await box.isChecked()) === old) throw Error("layer toggle");
      }
      // Restore defaults for screenshots.
      const boxes = await page.locator(".replay-layers input").all();
      for (let i = 0; i < boxes.length; i++) await boxes[i].setChecked(i !== 4);
      await page.locator(".replay-event-head button").nth(1).click();
      if (
        (await page.locator(".replay-events button").count()) < 1
      )
        throw Error("kill filter");
      const event = page.locator(".replay-events button").first();
      const eventTime = Number(await event.getAttribute("data-time"));
      await event.click();
      if (Number(await range.inputValue()) !== eventTime)
        throw Error("event seek");
      await page.locator(".replay-event-head button").nth(0).click();
      const outline = page.locator(".replay-map-style button").nth(1);
      await outline.click();
      if ((await outline.getAttribute("aria-pressed")) !== "true")
        throw Error("map quick toggle");
      await page.locator(".replay-map-style button").first().click();
      await page.screenshot({
        path: `/private/tmp/p35-replay-${lang}-${theme}.png`,
      });
      await page.keyboard.press("Escape");
      await page.locator("dialog[open]").waitFor({ state: "detached" });
      // Keyboard focus creates the same snapshot.
      await page.locator(".rchip").first().focus();
      await item.focus();
      await page.locator(".replay-snapshot canvas").waitFor();
      await page.locator('.rchip[data-round="1"]').click();
      await page.locator("dialog[open] canvas").waitFor();
      if (
        !(
          Number(await range.getAttribute("max")) -
            Number(await range.getAttribute("min")) >
          140000
        )
      )
        throw Error("largest round not loaded");
      await page
        .getByRole("button", {
          name: lang === "en" ? "Previous round" : "上一回合",
          exact: false,
        })
        .click();
      await page.locator("dialog[open] canvas").waitFor();
      await page.keyboard.press("Escape");
      await page.setViewportSize({ width: 1024, height: 680 });
      await page.locator('.rchip[data-round="1"]').click();
      await page.locator("dialog[open] canvas").waitFor();
      const fits = await page.locator("dialog").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.left >= 0 &&
          r.top >= 0 &&
          r.right <= innerWidth &&
          r.bottom <= innerHeight &&
          el.scrollWidth <= el.clientWidth
        );
      });
      if (!fits) throw Error("modal overflows minimum window");
      await page.screenshot({
        path: `/private/tmp/p35-min-${lang}-${theme}.png`,
      });
      await page.keyboard.press("Escape");
      checks.push(
        `${lang}/${theme}: snapshot, cache, keyboard, playback, layers, events, map, largest round, minimum window`,
      );
    }
  // Real first round of each of the 13 imports through the same UI.
  for (const match of matches) {
    const p = match.players[0];
    await page.evaluate(
      ({ id, key }) => {
        location.hash = `#/match/${id}/report/rounds?player=${encodeURIComponent(key)}`;
      },
      { id: match.id, key: p.key },
    );
    await page.locator('.rchip[data-round="0"]').click();
    await page.locator("dialog[open] canvas").waitFor();
    await page.keyboard.press("Escape");
  }
  // Pointer scrubbing, all speed controls, shared persisted map setting, missing images.
  await seed("en", "dark");
  await page.locator('.rchip[data-round="1"]').click();
  await page.locator("dialog[open] canvas").waitFor();
  const slider = page.locator(".replay-timeline input");
  const bounds = await slider.boundingBox();
  await page.mouse.move(bounds.x + 8, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * .65, bounds.y + bounds.height / 2, {steps:12});
  await page.mouse.up();
  if(Number(await slider.inputValue()) < Number(await slider.getAttribute("min")) + 50000) throw Error("pointer scrub failed");
  for(const speed of [.5,1,2,4]) {
    await page.getByRole("button", {name:`${speed}×`,exact:true}).click();
    const start=Number(await slider.inputValue());
    await page.locator(".replay-play").click();await page.waitForTimeout(300);await page.locator(".replay-play").click();
    const delta=Number(await slider.inputValue())-start;
    if(delta < speed*150 || delta > speed*600) throw Error(`speed ${speed} did not affect playback: ${delta}`);
  }
  await page.locator(".replay-map-style button").nth(1).click();
  await page.keyboard.press("Escape");
  await page.evaluate(()=>location.hash="#/settings");
  await page.locator(".replay-map-style").waitFor();
  if(await page.locator(".replay-map-style button").nth(1).getAttribute("aria-pressed") !== "true") throw Error("setting did not sync from replay");
  await page.reload();await page.locator(".replay-map-style").waitFor();
  if(await page.locator(".replay-map-style button").nth(1).getAttribute("aria-pressed") !== "true") throw Error("map setting did not persist");
  await page.locator(".replay-map-style button").first().click();
  await page.evaluate(id=>location.hash=`#/match/${id}/report/rounds?player=Blue%20Phoenix`,m.id);
  await page.locator('.rchip[data-round="0"]').click();await page.locator("dialog[open] canvas").waitFor();
  if(await page.locator(".replay-map-style button").first().getAttribute("aria-pressed") !== "true") throw Error("setting did not sync to replay");
  await page.keyboard.press("Escape");
  await page.route("**/generated/riot/maps/**",route=>route.abort());
  await page.reload();
  await page.locator('.rchip[data-round="0"]').click();await page.locator("dialog[open] canvas").waitFor();
  await page.locator(".replay-map-style button").nth(1).click();await page.waitForTimeout(200);
  const footprint=await page.locator("dialog canvas").evaluate(el=>el.toDataURL());
  await page.locator(".replay-map-style button").first().click();await page.waitForTimeout(200);
  if(await page.locator("dialog canvas").evaluate(el=>el.toDataURL()) !== footprint) throw Error("missing map did not fall back to outline");
  await page.screenshot({path:"/private/tmp/p35-missing-map.png"});await page.keyboard.press("Escape");
  await page.unroute("**/generated/riot/maps/**");
  checks.push("pointer scrub, all playback speeds, persisted/shared map setting, missing-map outline fallback");
  // Measure requestAnimationFrame cadence with the real largest round, 4x, all layers.
  await seed("en", "dark");
  await page.locator('.rchip[data-round="1"]').click();
  await page.locator("dialog[open] canvas").waitFor();
  await page.getByRole("button", { name: "4×", exact: true }).click();
  await page.locator(".replay-layers input").last().check();
  await page.locator(".replay-play").click();
  const performance = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const stamps = [];
        const proto = CanvasRenderingContext2D.prototype;
        const clear = proto.clearRect;
        let draws = 0;
        proto.clearRect = function(...args) { if(this.canvas.classList.contains("replay-map")) draws++; return clear.apply(this,args); };
        let start;
        function frame(t) {
          if(start === undefined) {start=t;draws=0;}
          stamps.push(t);
          if (t - start < 5000) requestAnimationFrame(frame);
          else {
            const intervals = stamps
              .slice(1)
              .map((t, i) => t - stamps[i])
              .sort((a, b) => a - b);
            proto.clearRect = clear;
            resolve({
              fps: ((stamps.length - 1) * 1000) / (t - start),
              canvas_draw_fps: draws * 1000 / (t - start),
              p95_ms: intervals[Math.floor(intervals.length * 0.95)],
              frames: stamps.length,
            });
          }
        }
        requestAnimationFrame(frame);
      }),
  );
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  if (errors.length) throw Error(errors.join("\n"));
  return {
    checks,
    realMatches: matches.length,
    performance,
    roundRequests: requests.filter((x) => !x.startsWith("outline")).length,
    errors,
  };
}
