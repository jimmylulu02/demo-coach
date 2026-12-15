// Playwright CLI run-code --filename. The app runs with browser-only coach commands.
async (page) => {
  const errors = [];
  const shots = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const origin = new URL(page.url()).origin;
  const shotDir = new URL(page.url()).searchParams.get("shots");
  const qa = !!new URL(page.url()).searchParams.get("qa"); // TA-6 phase 2: the QA moments dumps are served
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  // TA-6 phase 2: `seed=1` loads the 13 fixture matches into the sidebar (as tests/assessment.browser.js does)
  const SEED = ["03a473ff", "1a35fead", "1c6279a5", "1ec8306c", "4a1fad2d", "56562afd", "9cf73d54", "b4bb658f",
    "bb7cd1af", "bfd96ba4", "ddbfe841", "e79d7399", "f951cd7b"];
  await page.addInitScript((seed) => {
    const params = new URL(location.href).searchParams;
    const lang = params.get("lang");
    const theme = params.get("theme");
    if (lang && theme)
      localStorage.setItem(
        "demo-coach-settings",
        JSON.stringify({ lang, theme, tacticsDetail: "default", ...(params.get("seed") ? { imported: seed, selected: {} } : {}) }),
      );
  }, SEED);
  let visit = 0;
  async function open({
    lang = "en",
    theme = "light",
    scenario = "",
    width = 1280,
    height = 900,
    list = false,
  } = {}) {
    await page.setViewportSize({ width, height });
    // TA-6 proto rev 1: /coach lists the saved reports; the picker is the "+" view (?new=1)
    await page.goto(
      origin +
        `/?coachPreview=${scenario}&lang=${lang}&theme=${theme}&visit=${++visit}#/coach${list ? "" : "?new=1"}`,
    );
    await page.locator(list ? ".coach-saved li" : ".coach-match").first().waitFor();
  }
  async function shot(name, target, fullPage = true) {
    if (!shotDir) return;
    const path = `${shotDir}/${name}.png`;
    if (target) {
      await target.screenshot({ path });
    } else {
      if (/^(01|06)-/.test(name))
        await page.addStyleTag({
          content:
            ".app.coach-frame{height:auto}.coach-frame .main{overflow:visible}",
        });
      await page.screenshot({ path, fullPage });
    }
    shots.push(path);
  }
  const generate = () =>
    page.getByRole("button", { name: "Generate", exact: true });
  const reason = () => page.locator("#coach-generation-reason");
  const picker = (index) => page.locator(".coach-match").nth(index);
  const tick = (index) => picker(index).getByRole("checkbox").check();
  const waitEnabled = async () =>
    page.waitForFunction(
      (selector) => !document.querySelector(selector)?.disabled,
      "button[aria-describedby='coach-generation-reason'], .coach-picker-footer button",
    );
  const confirm = () => page.locator(".coach-confirm[open]");
  const send = () =>
    confirm()
      .getByRole("button", { name: "Send and generate", exact: true })
      .click();
  async function ready() {
    await tick(1);
    await waitEnabled();
  }

  await open({ scenario: "no-key" });
  assert(await generate().isDisabled(), "nothing selected disables Generate");
  assert(
    await picker(3).getByRole("checkbox").isDisabled(),
    "unsupported map must be disabled",
  );
  assert(
    (await picker(3).locator("label").first().getAttribute("title")).includes(
      "No callout",
    ),
    "missing map tooltip",
  );
  await tick(0);
  assert(
    (await reason().innerText()).includes("Choose a team"),
    "missing team reason",
  );
  assert(
    await page
      .locator(".coach-no-key .link")
      .evaluate((link) => getComputedStyle(link).whiteSpace === "nowrap"),
    "settings link must stay on one line",
  );
  await shot("picker");
  await shot("no-key-settings", page.locator(".coach-no-key"));
  await picker(0).getByRole("radio").first().check();
  await page.waitForFunction(() =>
    document.querySelector(".coach-estimate")?.textContent?.includes("Est."),
  );
  assert(
    (await generate().isDisabled()) &&
      (await reason().innerText()).includes("API key"),
    "keyless estimate and disabled Generate",
  );

  for (const [lang, expected] of [
    ["en", "1 selected · Cost estimate unavailable (Claude)"],
    ["zh-CN", "已选 1 场 · 暂无费用估算（Claude）"],
  ]) {
    await open({ lang, scenario: "unknown-cost" });
    await tick(1);
    await page.waitForFunction(
      (text) => document.querySelector(".coach-estimate")?.textContent === text,
      expected,
    );
  }

  await open();
  await ready();
  const footer = await page.locator(".coach-estimate").innerText();
  await generate().click();
  await confirm().waitFor();
  assert(
    (await confirm().locator("details").getAttribute("open")) === null,
    "body must be folded",
  );
  assert(
    footer.includes(
      (await confirm().locator(".coach-confirm-cost").innerText()).match(
        /\$[\d.]+–\$[\d.]+/,
      )[0],
    ),
    "cost differs between footer and modal",
  );
  await shot("confirm-folded");
  await confirm().locator("summary").click();
  const body = await confirm().locator("pre").textContent();
  const hash = await page.evaluate(
    async (body) =>
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
        ),
      )
        .map((n) => n.toString(16).padStart(2, "0"))
        .join(""),
    body,
  );
  assert(
    (await confirm().locator("code").textContent()) === hash,
    "hash does not match exact body",
  );
  await shot("confirm-unfolded");
  await page.evaluate(() => {
    location.hash = "/coach?match=coach-sample-M3";
  });
  await confirm().waitFor({ state: "hidden" });
  await waitEnabled();
  await generate().click();
  const stages = new Set();
  await page.evaluate(() => {
    window.coachStages = new Set();
    new MutationObserver(() => {
      const stage = document.querySelector(".coach-progress")?.dataset.stage;
      if (stage) window.coachStages.add(stage);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  });
  await send();
  await page.getByText("The model is thinking…").waitFor();
  assert(
    await page.locator(".coach-progress header").evaluate((header) => {
      const [stage, percent] = header.children;
      return (
        percent.getBoundingClientRect().left -
          stage.getBoundingClientRect().right >=
        12
      );
    }),
    "progress title and percentage need a visible gap",
  );
  await shot("progress", page.locator(".coach-progress"));
  await page.getByRole("button", { name: "Cancel generation" }).click();
  await page.getByText("Generation cancelled;", { exact: false }).waitFor();
  for (const stage of await page.evaluate(() => [...window.coachStages]))
    stages.add(stage);
  assert(
    stages.has("prepare") && stages.has("waiting") && stages.has("generating"),
    "progress stage sequence missing",
  );

  await open({ scenario: "repair-fails" });
  await ready();
  await generate().click();
  await send();
  const repair = () =>
    page.getByRole("button", { name: "Send one repair request", exact: true });
  await repair().waitFor();
  assert(
    (await page.locator(".coach-error").innerText()).includes("billed"),
    "billing notice missing",
  );
  await shot("error-repair");
  await repair().click();
  await confirm().waitFor();
  await confirm().locator("summary").click();
  assert(
    (await confirm().locator("pre").textContent()).includes("/summary"),
    "repair code/path missing",
  );
  await page.evaluate(() => {
    window.coachValidated = false;
    new MutationObserver(() => {
      if (document.querySelector('.coach-progress[data-stage="validating"]'))
        window.coachValidated = true;
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
    });
  });
  await confirm()
    .getByRole("button", { name: "Send one repair request", exact: true })
    .click();
  await page.locator(".coach-error").waitFor();
  assert(
    await page.evaluate(() => window.coachValidated),
    "validating stage missing",
  );
  assert((await repair().count()) === 0, "a second repair was offered");

  const cases = [
    "01-lotus-zh",
    "02-single-en",
    "03-nofocus-zh",
    "04-afk-zh",
    "05-comp-en",
    "06-three-en",
    "07-three-zh",
    "08-five-zh",
  ];
  for (const theme of ["light", "dark"]) {
    for (const width of [1280, 390]) {
      for (const [index, id] of cases.entries()) {
        const lang = id.endsWith("-zh") ? "zh-CN" : "en";
        await open({ theme, width, lang, list: true });
        await page
          .locator(`.coach-saved li[data-saved-id="${id}"]`)
          .getByRole("button", {
            name: lang === "en" ? "Open" : "打开",
            exact: true,
          })
          .click();
        await page.locator(".coach-report").waitFor();
        assert(
          await page.evaluate(() => {
            const report = document.querySelector(".coach-report");
            return (
              document.documentElement.scrollWidth <= innerWidth &&
              report.scrollWidth <= report.clientWidth + 1
            );
          }),
          `overflow: ${id} ${width} ${theme}`,
        );
        if (id === "03-nofocus-zh")
          assert(
            (await page.locator(".coach-fix-you").count()) === 0,
            "unexpected personal fix",
          );
        if (id === "04-afk-zh")
          assert(
            (await page.locator(".coach-strengths").count()) === 0,
            "unexpected strengths",
          );
        if (width === 1280 && (index === 5 || index === 6)) {
          const separator = lang === "en" ? ", " : "、";
          const other = lang === "en" ? "、" : ", ";
          const label = page
            .locator(`.coach-saved li[data-saved-id="${id}"]`)
            .locator("b")
            .first();
          const selection = page
            .locator(".coach-toolbar .coach-chips .pill")
            .last();
          const selected = await selection.innerText();
          await page.locator('[data-coach="back"]').click();
          for (const maps of [await label.innerText(), selected])
            assert(
              maps.split(separator).length === 3 && !maps.includes(other),
              `map separators: ${maps}`,
            );
          if (theme === "light" && lang === "zh-CN")
            await shot("maps-saved-zh", label);
          await page.locator(`.coach-saved li[data-saved-id="${id}"]`).getByRole("button", { name: lang === "en" ? "Open" : "打开", exact: true }).click();
          await page.locator(".coach-report").waitFor();
          if (theme === "light" && lang === "en")
            await shot("maps-toolbar-en", page.locator(".coach-toolbar"));
        }
        if (index === 0) {
          const cells = page.locator(".coach-issue.lead .rcell");
          const [filled, outlined, unavailable] = await cells.evaluateAll(
            (items) => [
              items.filter((cell) => cell.classList.contains("done")).length,
              items.filter((cell) => cell.matches("button:not(.done)")).length,
              items.filter((cell) => cell.matches("span.na")).length,
            ],
          );
          assert(
            filled === 12 && outlined === 0 && unavailable === 18,
            "lead issue grid polarity",
          );
          assert(
            (await page
              .locator(".coach-issue")
              .nth(1)
              .locator(".rcell:not(.done, .na)")
              .count()) === 1,
            "the retake grid outlines the round that met the principle",
          );
          assert(
            await page
              .locator(".coach-issue.lead .rcell.na")
              .first()
              .evaluate((cell) => {
                const style = getComputedStyle(cell);
                return (
                  cell.children.length === 1 &&
                  !cell.matches(".won-ally, .won-enemy") &&
                  style.borderColor === "rgba(0, 0, 0, 0)" &&
                  style.backgroundColor === "rgba(0, 0, 0, 0)" &&
                  style.boxShadow === "none"
                );
              }),
            "inapplicable rounds must show only the number",
          );
          assert(
            await page
              .locator(".coach-issue.lead .rcell.done")
              .first()
              .evaluate((cell) => getComputedStyle(cell).opacity === "1"),
            "filled rounds must render at full opacity",
          );
        }
        if (index === 0 || index === 5) await shot(`${id}-${theme}-${width}`);
      }
    }
  }
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出…" }).click();
  assert(
    (await download).suggestedFilename().endsWith(".html"),
    "HTML export missing",
  );

  const grid = () => page.locator(".coach-matches").evaluate((list) =>
    getComputedStyle(list).gridTemplateColumns.split(" ").length,
  );
  const main = page.locator(".coach-frame .main");
  const estimateReady = () => page.waitForFunction(() =>
    document.querySelector(".coach-estimate")?.textContent?.startsWith("3 selected · Est."),
  );
  const pickThree = async () => {
    await tick(0);
    await picker(0).getByRole("radio").first().check();
    assert(await picker(0).getByRole("checkbox").isChecked(), "choosing a team changed the checkbox");
    await tick(1);
    await tick(2);
    await estimateReady();
    await main.evaluate((el) => el.scrollTo(0, 0));
  };

  await open();
  for (const [width, columns] of [[759, 1], [760, 2], [1099, 2], [1100, 3]]) {
    await page.setViewportSize({ width, height: 800 });
    assert(await grid() === columns, `wrong column count at ${width} px`);
  }
  await picker(1).click({ position: { x: 3, y: 3 } });
  const checkbox = picker(1).getByRole("checkbox");
  assert(await checkbox.isChecked(), "card padding did not toggle the checkbox");
  await checkbox.focus();
  await checkbox.press("Space");
  assert(!(await checkbox.isChecked()), "keyboard did not toggle the checkbox");
  await picker(3).click({ position: { x: 3, y: 3 } });
  assert(!(await picker(3).getByRole("checkbox").isChecked()), "disabled card was selected");
  assert(await picker(3).locator(".pill").isVisible(), "disabled reason is hidden");

  // Extend the anonymous list just for this check so the footer must stick while scrolling.
  assert(await main.evaluate((el) => {
    const list = el.querySelector(".coach-matches");
    const footer = el.querySelector(".coach-picker-footer");
    const cards = [...list.children];
    const copies = Array.from({ length: 6 }, () => cards.map((card) => card.cloneNode(true))).flat();
    list.append(...copies);
    const limit = el.getBoundingClientRect().bottom;
    const top = footer.getBoundingClientRect().top;
    el.scrollTop += 160;
    const sticky = getComputedStyle(footer).position === "sticky" &&
      Math.abs(footer.getBoundingClientRect().bottom - limit) < 1 &&
      Math.abs(footer.getBoundingClientRect().top - top) < 1;
    copies.forEach((card) => card.remove());
    el.scrollTop = 0;
    return sticky;
  }), "footer scrolled out of view");

  for (const theme of ["light", "dark"]) {
    for (const [width, height, columns] of [[1280, 800, 3], [900, 700, 2], [375, 812, 1]]) {
      const size = { theme, width, height };
      const prefix = `${width}x${height}-${theme}`;
      const viewportShot = (state) => shot(`${prefix}-${state}`, undefined, false);
      await open(size);
      assert(await grid() === columns, `wide picker: ${prefix}`);
      assert(await main.evaluate((el) => el.scrollWidth <= el.clientWidth), `picker overflow: ${prefix}`);
      if (width === 1280) {
        await open({ ...size, list: true });
        assert(await page.locator(".coach-saved li").first().evaluate((row) =>
          getComputedStyle(row).gridTemplateColumns.split(" ").length === 5,
        ), "wide saved report must show five columns");
        await viewportShot("list");
        await open(size);
      }
      await viewportShot("empty");
      await pickThree();
      // TA-6 proto rev 1: the three sample matches are the saved 06 set, so the duplicate warning leads with
      // "Open the saved report"; generating again is the secondary button
      assert(await page.locator('[data-coach="duplicate"]').isVisible(), `duplicate warning: ${prefix}`);
      await viewportShot("three-selected");
      await page.getByRole("button", { name: "Generate again anyway", exact: true }).click();
      await send();
      await page.locator(".coach-progress").waitFor();
      // TA-6 proto rev 1: the progress shows above the picker; the finished report replaces the picker view
      assert(await page.locator('.coach-page[data-view="new"]').count() === 1, `generating view: ${prefix}`);
      await page.locator('.coach-progress[data-stage="generating"]').waitFor();
      await viewportShot("generating");
      await page.locator(".coach-report").waitFor();
      assert(await page.locator('.coach-page[data-view="report"]').count() === 1, `report view: ${prefix}`);
      await viewportShot("report");

      await open({ ...size, scenario: "no-key" });
      await pickThree();
      assert(await page.getByRole("button", { name: "Generate again anyway", exact: true }).isDisabled() && await page.locator(".coach-no-key").isVisible(), `missing no-key state: ${prefix}`);
      await viewportShot("no-key");
    }
  }
  // ---- TA-6 phase 2: the click list of the brief (items 1-11) with the 13 fixture matches seeded. The replay and
  // round-review steps need the QA dumps (`qa=1` in the start URL, the `app-review` / `ta6-preview` servers); without
  // them they are skipped and reported. ----
  const skipped = [];
  const ta6 = { checks: 0 };
  const check = (condition, message) => {
    ta6.checks++;
    assert(condition, message);
  };
  const noScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
  async function seeded({ lang = "zh-CN", theme = "dark", width = 1280, height = 900, scenario = "", hash = "/coach" } = {}) {
    await page.setViewportSize({ width, height });
    await page.goto(origin + `/?seed=1&coachPreview=${scenario}&lang=${lang}&theme=${theme}&visit=${++visit}#${hash}`);
  }
  async function openReport(id, opts = {}) {
    await seeded({ ...opts, hash: `/coach?report=${id}` });
    await page.locator(".coach-report").waitFor();
  }
  const n = (selector) => page.locator(selector).count();
  async function focusRing(locator, label) {
    await locator.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const ring = await locator.evaluate((el) => {
      const s = getComputedStyle(el);
      return document.activeElement === el && (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 || s.boxShadow !== "none");
    });
    check(ring, `no visible focus: ${label}`);
  }

  // 1. /coach lists ten 2.1 reports and two 旧版; 01 has three issues, no strengths, local-more 1
  for (const lang of ["zh-CN", "en"])
    for (const theme of ["light", "dark"])
      for (const width of [1280, 375]) {
        const tag = `${lang}-${theme}-${width}`;
        await seeded({ lang, theme, width, height: width === 375 ? 812 : 900 });
        await page.locator(".coach-saved li").first().waitFor();
        check((await n(".coach-saved li")) === 12, `12 saved rows: ${tag}`);
        check((await n('.coach-saved li[data-contract="2.0"] [data-coach="legacy-row"]')) === 2, `two legacy rows: ${tag}`);
        check(await noScroll(), `list scroll: ${tag}`);
        await shot(`ta6-list-${tag}`, undefined, false);
        await openReport("01-lotus-zh", { lang, theme, width });
        check((await n('[data-coach="issue"]')) === 3 && (await n('[data-coach="strengths"]')) === 0, `01 cards: ${tag}`);
        check((await page.locator('[data-coach="local-more"]').getAttribute("data-n")) === "1", `01 local-more: ${tag}`);
        check(await noScroll(), `01 scroll: ${tag}`);
        await shot(`ta6-01-${tag}`, undefined, false);
        // 4. 09: one line for 要改的, no next-match section, one strength, no local-more line
        await openReport("09-zero-en", { lang, theme, width });
        check((await n('[data-coach="no-local-issues"]')) === 1 && (await n('[data-coach="next"]')) === 0, `09 E empty: ${tag}`);
        check((await n('[data-coach="strength"]')) === 1 && (await n('[data-coach="local-more"]')) === 0, `09 strength: ${tag}`);
        check(await noScroll(), `09 scroll: ${tag}`);
        // 2. 02: three issues, two strengths (the full card set at this size)
        await openReport("02-single-en", { lang, theme, width });
        check((await n('[data-coach="issue"]')) === 3 && (await n('[data-coach="strength"]')) === 2, `02 cards: ${tag}`);
        check((await n('[data-coach="review"]')) === 3, `02 review buttons: ${tag}`);
        check(await noScroll(), `02 scroll: ${tag}`);
        if (width === 375) await shot(`ta6-02-${tag}`, page.locator('[data-coach="issue"]').first());
      }

  // 2. replay of issue 1 opens the real minimap at the moment; "回合复盘里看" opens b4bb658f Blue R10 econ_buy_together;
  // Back returns to the same report
  await openReport("02-single-en", { lang: "en", theme: "dark" });
  const card1 = page.locator('[data-coach="issue"]').first();
  await focusRing(card1.locator('[data-coach="review"]'), "review button");
  await focusRing(card1.locator('[data-replay="card"]'), "card replay button");
  if (qa) {
    await card1.locator('[data-replay="card"]').click();
    await page.locator(".replay-dialog .replay-clock").waitFor();
    check((await page.locator("#replay-title").innerText()).includes("10"), "02 replay opens round 10");
    await shot("ta6-02-replay-r10", undefined, false);
    await page.keyboard.press("Escape");
    await page.locator(".replay-dialog").waitFor({ state: "detached" });
    await card1.locator('[data-coach="review"]').click();
    await page.waitForURL(/report\/review/);
    const url = new URL(page.url().replace("#", ""));
    check(page.url().includes("/match/b4bb658f/report/review") && url.searchParams.get("team") === "Blue" &&
      url.searchParams.get("r") === "10" && url.searchParams.get("p") === "econ_buy_together", `02 review link: ${page.url()}`);
    await page.locator(".dual-replay, .rdr, main").first().waitFor();
    await shot("ta6-02-review-b4bb658f-R10", undefined, false);
    await page.goBack();
    await page.locator(".coach-report").waitFor();
    check(page.url().includes("report=02-single-en"), `Back returns to the same report: ${page.url()}`);
  } else skipped.push("2: replay overlay and round review (no QA dumps)");

  // 3. 05: the composition issue has no replay and no review button; a strength's replay works
  await openReport("05-comp-en", { lang: "en", theme: "light" });
  const comp = page.locator('[data-coach="issue"][data-principle="comp_has_controller"]');
  check((await comp.locator('[data-coach="replay"], [data-coach="review"]').count()) === 0, "05 comp has no buttons");
  if (qa) {
    await page.locator('[data-coach="strength"] [data-replay="card"]').first().click();
    await page.locator(".replay-dialog .replay-clock").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".replay-dialog").waitFor({ state: "detached" });
  } else skipped.push("3: strength replay (no QA dumps)");

  // 5. 03: no 你的部分 anywhere
  await openReport("03-nofocus-zh", { lang: "zh-CN", theme: "dark" });
  check((await n('[data-coach="you"]')) === 0, "03 has no 你的部分");

  // 6. 08: "回合复盘里看" on the M4 card opens 03a473ff Red R1 entry_trade_spacing
  await openReport("08-five-zh", { lang: "zh-CN", theme: "dark" });
  if (qa) {
    await page.locator('[data-coach="issue"][data-principle="entry_trade_spacing"] [data-coach="review"]').click();
    await page.waitForURL(/report\/review/);
    const url = new URL(page.url().replace("#", ""));
    check(page.url().includes("/match/03a473ff/report/review") && url.searchParams.get("team") === "Red" &&
      url.searchParams.get("r") === "1" && url.searchParams.get("p") === "entry_trade_spacing", `08 M4 link: ${page.url()}`);
    await shot("ta6-08-M4-review-03a473ff-Red-R1", undefined, false);
    await page.goBack();
    await page.locator(".coach-report").waitFor();
  } else skipped.push("6: the 08 M4 round review (no QA dumps)");

  // 7. 旧版 reports: the 2.0 layout, the label and hint, replay only
  for (const [id, lang] of [["legacy-01-lotus-zh", "zh-CN"], ["legacy-06-three-en", "en"]]) {
    await openReport(id, { lang, theme: "light" });
    check((await n('[data-coach="legacy"]')) === 1 && (await n('[data-contract="2.0"]')) === 1, `${id} legacy label`);
    check((await n('[data-coach="review"]')) === 0 && (await n('[data-coach="local-more"]')) === 0, `${id} replay only`);
    await shot(`ta6-${id}`, undefined, false);
  }

  // 8. match report AI tabs: reports containing the match first
  for (const [mid, ids] of [
    ["03a473ff", ["08-five-zh"]],
    ["bb7cd1af", ["01-lotus-zh", "08-five-zh", "legacy-01-lotus-zh"]],
    ["1c6279a5", ["04-afk-zh", "06-three-en", "10-pooled-zh", "legacy-06-three-en"]],
    ["f951cd7b", []],
  ]) {
    await seeded({ lang: "zh-CN", theme: "dark", hash: `/match/${mid}/report/ai` });
    await page.locator('[data-coach-saved="this"]').waitFor();
    const mine = await page.locator('[data-coach-saved="this"] li[data-saved-id]').evaluateAll((rows) => rows.map((r) => r.dataset.savedId));
    check(JSON.stringify(mine) === JSON.stringify(ids), `${mid} AI tab: ${mine.join(",")}`);
    check(((await n('[data-coach-saved="this"] [data-coach="saved-empty"]')) === 1) === !ids.length, `${mid} empty line`);
    if (mid === "bb7cd1af" || mid === "f951cd7b") await shot(`ta6-ai-tab-${mid}`, undefined, false);
  }

  // 9. HTML export of 08 and of a 旧版 report
  for (const id of ["08-five-zh", "legacy-06-three-en"]) {
    await openReport(id, { lang: id.endsWith("-zh") ? "zh-CN" : "en", theme: "light" });
    await page.locator(".coach-toolbar .export-trigger").click();
    const download = page.waitForEvent("download");
    await page.locator(".export-dialog .ctl button.primary").click();
    const file = await download;
    check(file.suggestedFilename().endsWith(".html"), `${id} HTML export`);
    const stream = await file.createReadStream();
    let html = "";
    for await (const chunk of stream) html += chunk;
    check(html.length > 1000 && !/<(button|script|details|a)\b/.test(html), `${id} export has no controls or links`);
    if (id === "08-five-zh") check((html.match(/data-coach="replay-text"/g) ?? []).length > 0, `${id} replay moments as text`);
    else check(html.includes('data-coach="legacy"'), `${id} legacy label in the export`);
    await page.keyboard.press("Escape");
  }

  // 10. phone width, both themes, switch the UI language while a report of the other language is open
  for (const theme of ["light", "dark"]) {
    await openReport("07-three-zh", { lang: "en", theme, width: 375, height: 812 });
    check(await noScroll(), `07 375 ${theme}`);
    check((await page.locator(".coach-report").getAttribute("lang")) === "zh-CN", "report keeps its own language");
    // below 600 px the whole app hides the sidebar (no language switch there): switch at desktop width, then back
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator(".side-foot button.nav").click();
    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForFunction(() => document.documentElement.lang === "zh-CN");
    check((await page.locator(".coach-report").getAttribute("lang")) === "zh-CN", "report language after the switch");
    check(await noScroll(), `07 375 ${theme} after the switch`);
    await shot(`ta6-07-375-${theme}-switched`, undefined, false);
  }

  // 11. no key: generate disabled with the reason; the ticked set's saved report opens from the duplicate notice
  await seeded({ lang: "en", theme: "dark", scenario: "no-key", hash: "/coach?new=1" });
  await page.locator(".coach-match").first().waitFor();
  check(await page.locator('[data-coach="detail"] [aria-pressed="true"]').getAttribute("data-level") === "detailed", "detail defaults to detailed");
  await page.locator('.coach-match[data-match="b4bb658f"]').getByRole("checkbox").check();
  await page.locator('[data-coach="duplicate"]').waitFor();
  check(await page.locator('[data-coach="generate"]').isDisabled(), "no key disables generate");
  check(await page.locator(".coach-no-key").isVisible(), "no-key reason shown");
  await focusRing(page.getByRole("button", { name: "Open the saved report", exact: true }), "open saved");
  await shot("ta6-no-key-duplicate", undefined, false);
  await page.getByRole("button", { name: "Open the saved report", exact: true }).click();
  await page.locator(".coach-report").waitFor();
  check(page.url().includes("report=02-single-en"), `duplicate opens 02: ${page.url()}`);

  // TD-A: the settings page has the detail level, default "detailed"; a change is the "+" panel's new default
  await seeded({ lang: "en", theme: "light", hash: "/settings" });
  const setting = page.locator('[data-coach="detail-setting"]');
  await setting.waitFor();
  check(await setting.locator('[aria-pressed="true"]').getAttribute("data-level") === "detailed", "settings default detailed");
  await setting.locator('[data-level="simple"]').click();
  await shot("ta6-settings-detail", setting);
  await page.evaluate(() => { location.hash = "/coach?new=1"; });
  await page.locator('[data-coach="detail"]').waitFor();
  check(await page.locator('[data-coach="detail"] [aria-pressed="true"]').getAttribute("data-level") === "simple", "the panel starts from Settings");

  // TA-6 phase 2 (user review 2026-12-05): the sidebar marks' own tooltip, and the settings guide closed by default
  const tipBox = () => page.locator('[role="tooltip"]');
  const inside = () => tipBox().evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.width > 40;
  });
  for (const lang of ["zh-CN", "en"])
    for (const theme of ["light", "dark"])
      for (const [width, height] of [[1280, 900], [640, 480]]) {
        const tag = `${lang}-${theme}-${width}`;
        await seeded({ lang, theme, width, height, hash: "/settings" });
        await page.locator(".mlist .ai-mark").first().waitFor();
        // the marks sit exactly on the slot the row keeps free after the map name
        const aligned = await page.locator(".mlist li").evaluateAll((rows) => rows.every((li) => {
          const slot = li.querySelector(".m-marks-slot");
          const marks = li.querySelector(".m-marks");
          if (!slot || !marks) return !slot && !marks;
          const a = slot.getBoundingClientRect(), b = marks.getBoundingClientRect();
          return Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1 && Math.abs(a.width - b.width) < 1;
        }));
        check(aligned, `marks on their slot: ${tag}`);
        for (const sel of [".mlist .warn-mark", ".mlist .ai-mark"]) {
          const mark = page.locator(sel).first();
          await mark.hover();
          check((await tipBox().count()) === 1 && (await inside()), `${sel} tooltip on hover inside the window: ${tag}`);
          if (sel.endsWith("warn-mark"))
            check((await tipBox().locator("[data-tip-line]").count()) === (await mark.getAttribute("data-flags")).split(" ").length, `one line per flag: ${tag}`);
          if (width === 1280 && sel.endsWith("ai-mark")) await shot(`ta6-tip-ai-${tag}`, undefined, false);
          await page.mouse.move(width - 5, height - 5);
          check((await tipBox().count()) === 0, `${sel} tooltip gone on leave: ${tag}`);
          await focusRing(mark, `${sel} ${tag}`);
          check((await tipBox().count()) === 1 && (await inside()), `${sel} tooltip on focus: ${tag}`);
          if (width === 1280 && sel.endsWith("warn-mark")) await shot(`ta6-tip-warn-focus-${tag}`, undefined, false);
          await page.keyboard.press("Escape");
          check((await tipBox().count()) === 0, `${sel} tooltip gone on Escape: ${tag}`);
        }
        // the last row's mark near the window bottom: the tip goes above it, still inside
        const last = page.locator(".mlist li .tip-mark").last();
        await last.scrollIntoViewIfNeeded();
        await last.hover();
        check(await inside(), `last mark's tooltip inside the window: ${tag}`);
        await page.mouse.move(width - 5, height - 5);
        // the guide: closed by default, opens on its title row
        const guide = page.locator("#guide");
        check((await guide.locator("button[aria-expanded]").getAttribute("aria-expanded")) === "false", `guide closed: ${tag}`);
        check(!(await guide.locator("#settings-guide-body").isVisible()), `guide body hidden: ${tag}`);
        if (width === 1280) await shot(`ta6-guide-closed-${tag}`, guide);
        await guide.locator("button[aria-expanded]").focus();
        await page.keyboard.press("Enter");
        check(await guide.locator("#settings-guide-body").isVisible(), `guide opens from the keyboard: ${tag}`);
        check(await noScroll(), `settings scroll: ${tag}`);
      }
  // a #guide link lands on it open; at 375 the sidebar (and its marks) is hidden with the rest of the app's
  await seeded({ lang: "zh-CN", theme: "dark", width: 375, height: 812, hash: "/settings#guide" });
  await page.locator("#guide").waitFor();
  check((await page.locator("#guide button[aria-expanded]").getAttribute("aria-expanded")) === "true", "#guide opens it");
  check(await page.locator("#guide").evaluate((el) => el.getBoundingClientRect().top < innerHeight), "#guide scrolled into view");
  check(await noScroll(), "settings 375 scroll");
  await shot("ta6-guide-link-375-dark", undefined, false);

  // TA-6w: every changed string in place (zh/en × light/dark × 1280/375), nothing wider than its box or the window,
  // and "+" reopened after a generate starts from Settings again (Sol's TA-6 suggestion 1)
  const fits = (sel) =>
    page.locator(sel).evaluateAll((els) =>
      els.every((el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= innerWidth + 1),
    );
  const options = () => page.locator('[data-coach="options"]');
  const panelState = () =>
    options().evaluate((el) => ({
      model: el.querySelector("select").value,
      effort: [...el.querySelector('.seg[role="group"]').querySelectorAll("button")].findIndex((b) => b.getAttribute("aria-pressed") === "true"),
      detail: el.querySelector('[data-coach="detail"] [aria-pressed="true"]')?.getAttribute("data-level"),
    }));
  for (const lang of ["zh-CN", "en"])
    for (const theme of ["light", "dark"])
      for (const [width, height] of [[1280, 900], [375, 812]]) {
        const tag = `${lang}-${theme}-${width}`;
        // the "+" panel: each level's button and help line
        await seeded({ lang, theme, width, height, hash: "/coach?new=1" });
        await options().waitFor();
        for (const level of ["simple", "default", "detailed"]) {
          await options().locator(`[data-coach="detail"] [data-level="${level}"]`).click();
          check(await noScroll(), `TA-6w + panel ${level} scroll: ${tag}`);
          check(await fits('[data-coach="options"] .seg button, [data-coach="options"] .coach-options-help'), `TA-6w + panel ${level} fits: ${tag}`);
          await shot(`ta6w-panel-${level}-${tag}`, options());
        }
        // fix 1: the confirmation with a listed model that has no price (unknown price, request limit), then the
        // duplicate notice of a set a saved report covers
        await options().locator("select").selectOption({ index: 1 });
        const pick = page.locator('.coach-match[data-match="e79d7399"]');
        await pick.getByRole("checkbox").check();
        await pick.locator('input[type="radio"]').first().check();
        await waitEnabled();
        await page.locator('[data-coach="generate"]').click();
        await confirm().waitFor();
        check(await fits(".coach-confirm p, .coach-confirm li"), `TA-6w fix 1 confirm fits: ${tag}`);
        await shot(`ta6w-confirm-unpriced-${tag}`, confirm());
        await confirm().locator(".ctl button").first().click();
        await confirm().waitFor({ state: "hidden" });
        await pick.getByRole("checkbox").uncheck();
        await page.locator('.coach-match[data-match="b4bb658f"]').getByRole("checkbox").check();
        await page.locator('[data-coach="duplicate"]').waitFor();
        check(await noScroll(), `TA-6w fix 1 duplicate scroll: ${tag}`);
        await shot(`ta6w-duplicate-${tag}`, page.locator('[data-coach="duplicate"]'));
        // Settings: the default detail row, and the guide's report and AI steps
        await seeded({ lang, theme, width, height, hash: "/settings#guide" });
        const setting = page.locator('[data-coach="detail-setting"]');
        await setting.waitFor();
        check(await noScroll(), `TA-6w settings scroll: ${tag}`);
        // below 600 px every settings row's two-column grid is already too narrow for its buttons (language, theme,
        // provider, detail; reported in TA-6w, not a copy change; the native window is at least 1024 px wide)
        check(await fits(`${width === 1280 ? '[data-coach="detail-setting"] .seg button, ' : ""}#guide [data-guide] p, #guide [data-guide] li`), `TA-6w settings fits: ${tag}`);
        await shot(`ta6w-setting-${tag}`, setting);
        // fix 1: one name for the AI section ("AI 教练"), the language help and the privacy line
        await shot(`ta6w-ai-section-${tag}`, page.locator("#ai > h2"));
        await shot(`ta6w-language-${tag}`, page.locator(".set-row").first());
        const privacy = page.locator(".set-sec p", { hasText: lang === "en" ? /^Replays are read only/ : /^回放只在这台电脑上解析/ });
        check((await privacy.count()) === 1, `TA-6w fix 1 privacy line: ${tag}`);
        await shot(`ta6w-privacy-${tag}`, privacy);
        for (const key of ["report", "ai"]) await shot(`ta6w-guide-${key}-${tag}`, page.locator(`#guide [data-guide="${key}"]`));
        // the report's basis line (it follows the report's language)
        await openReport(lang === "en" ? "02-single-en" : "01-lotus-zh", { lang, theme, width, height });
        const basis = page.locator(".coach-section p.muted", { hasText: lang === "en" ? /^Matches: / : /^依据：/ });
        check((await basis.count()) === 1, `TA-6w basis line: ${tag}`);
        check(!/\b1 matches\b/.test(await basis.innerText()), `TA-6w basis without '1 matches': ${tag}`);
        check(await noScroll(), `TA-6w report scroll: ${tag}`);
        await shot(`ta6w-basis-${tag}`, basis.locator("xpath=.."));
        const more = page.locator('[data-coach="local-more"]');
        if (lang === "zh-CN") check((await more.count()) === 1, `TA-6w fix 1 local-more line on 01: ${tag}`);
        if (await more.count()) await shot(`ta6w-local-more-${tag}`, more);
        if (width !== 1280) continue; // below 600 px the app hides the sidebar with its marks
        // the sidebar tooltips: the singular and plural AI sentence, and the unusual-match line
        await seeded({ lang, theme, width, height, hash: "/settings" });
        await page.locator(".mlist .ai-mark").first().waitFor();
        for (const [sel, name] of [
          ['.mlist .ai-mark[data-ai-reports="1"]', "ai-one"],
          ['.mlist .ai-mark:not([data-ai-reports="1"])', "ai-many"],
          ['.mlist .warn-mark[data-flags~="kill_outlier"]', "warn-kill"],
        ]) {
          const mark = page.locator(sel).first();
          check((await mark.count()) === 1, `TA-6w ${name} mark present: ${tag}`);
          await mark.hover();
          check((await tipBox().count()) === 1 && (await inside()), `TA-6w ${name} tooltip inside the window: ${tag}`);
          await shot(`ta6w-tip-${name}-${tag}`, undefined, false);
          await page.mouse.move(width - 5, height - 5);
        }
        if (theme !== "light") continue;
        // "+" → change model, effort and detail → generate with the mock → back to the list → "+": Settings values
        await seeded({ lang, theme, width, height, hash: "/coach" });
        await page.locator('.coach-new-btn[data-coach="new"]').click();
        await options().waitFor();
        const defaults = await panelState();
        await options().locator("select").selectOption({ index: 1 });
        await options().locator('.seg[role="group"]').first().locator("button").nth(defaults.effort === 2 ? 0 : 2).click();
        await options().locator('[data-coach="detail"] [data-level="default"]').click();
        const changed = await panelState();
        check(changed.model !== defaults.model && changed.effort !== defaults.effort && changed.detail === "default", `TA-6w changed all three: ${tag}`);
        // no "Me" in the seeded preview: tick the match, then pick the team to analyze
        const row = page.locator('.coach-match[data-match="e79d7399"]');
        await row.getByRole("checkbox").check();
        await row.locator('input[type="radio"]').first().check();
        await waitEnabled();
        await page.locator('[data-coach="generate"]').click();
        await confirm().waitFor();
        await shot(`ta6w-confirm-${tag}`, confirm());
        await confirm().locator(".ctl button").last().click();
        await page.locator(".coach-report").waitFor({ timeout: 15000 });
        await shot(`ta6w-report-head-${tag}`, page.locator(".coach-report-view"), true);
        await page.locator('[data-coach="back"]').click();
        await page.locator('.coach-new-btn[data-coach="new"]').click();
        await options().waitFor();
        const again = await panelState();
        check(JSON.stringify(again) === JSON.stringify(defaults), `TA-6w reopened "+" starts from Settings: ${tag} ${JSON.stringify(again)} vs ${JSON.stringify(defaults)}`);
      }

  assert(!errors.length, errors.join("\n"));
  return { shots, shotCount: shots.length, reportLayouts: cases.length * 4, pickerScreenshots: 30, ta6Checks: ta6.checks, skipped };
}
