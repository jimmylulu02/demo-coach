// Playwright CLI run-code; isolated browser preview, synthetic fixtures only.
//
//   source vrf-coach/scripts/env.sh
//   (.claude/launch.json "app-review", Vite on 1421; any browser preview works: the port is read from the page)
//   cd ~/.vrf-coach/app-workspace/vrf-coach/app
//   npx --package @playwright/cli playwright-cli -s=bt1 open "http://127.0.0.1:1421/?shots=$HOME/.vrf-coach/qa/BT-1/export"
//   npx --package @playwright/cli playwright-cli -s=bt1 run-code --filename tests/export.browser.js
//
// `shots` (optional): a folder outside the repository for the dialog screenshots. The browser preview cannot write
// report exports, and PDF is native only (since 2026-11-19): here the PDF choice must be disabled and HTML stays the
// format. Checks per language × single / combined report: the overview is required, the round review starts off and
// can be ticked, HTML is the default and pressed, PDF is disabled and cannot be chosen, Escape closes the dialog and
// reopening resets the section choices and the format.
async (page) => {
  const start = new URL(page.url());
  const APP = start.origin;
  const SHOTS = start.searchParams.get("shots") || "";
  const results = [];
  for (const lang of ["en", "zh-CN"]) {
    for (const combined of [false, true]) {
      await page.goto(APP);
      await page.evaluate(
        async ({ lang, combined }) => {
          const React = await import("/node_modules/.vite/deps/react.js");
          const { default: ReactDOM } =
            await import("/node_modules/.vite/deps/react-dom_client.js");
          const { ReportSnapshot } = await import("/src/state.tsx");
          const { ExportButton } = await import("/src/export.tsx");
          const { fixtures, combinedFixture } = await import("/src/preview.ts");
          const matches = combined ? fixtures : [fixtures[0]];
          const player = fixtures[0].players.find((p) => p.is_me);
          const host = document.createElement("div");
          document.body.append(host);
          host.id = "export-check";
          ReactDOM.createRoot(host).render(
            (React.default ?? React).createElement(
              ReportSnapshot,
              { lang, matches, me: player.account },
              (React.default ?? React).createElement(ExportButton, {
                matches,
                account: player.account,
                ranking: combined
                  ? combinedFixture
                  : fixtures[0].ranking[player.key],
              }),
            ),
          );
        },
        { lang, combined },
      );
      const label = `${lang} ${combined ? "combined" : "single"}`;
      const host = page.locator("#export-check");
      const trigger = host.locator(".export-trigger");
      await trigger.click();
      const dialog = host.locator("dialog[open]");
      await dialog.waitFor();
      const checks = dialog.locator('input[type="checkbox"]');
      if ((await checks.count()) !== (combined ? 1 : 2))
        throw Error(`${label}: unexpected export section choices`);
      if (
        !(await checks.first().isChecked()) ||
        !(await checks.first().isDisabled())
      )
        throw Error(`${label}: overview must be required`);
      if (!combined) {
        if (await checks.nth(1).isChecked())
          throw Error(`${label}: round review must start off`);
        await checks.nth(1).check();
        if (!(await checks.nth(1).isChecked()))
          throw Error(`${label}: round review must be selectable`);
      }
      const pressed = dialog.locator('.seg button[aria-pressed="true"]');
      if ((await pressed.count()) !== 1 || (await pressed.innerText()) !== "HTML")
        throw Error(`${label}: HTML must be the default`);
      const html = dialog.getByRole("button", { name: "HTML", exact: true });
      const pdf = dialog.getByRole("button", { name: "PDF", exact: true });
      if (await html.isDisabled())
        throw Error(`${label}: HTML must be available`);
      // PDF is native only: disabled in the browser preview, so it can never become the chosen format here.
      if (!(await pdf.isDisabled()))
        throw Error(`${label}: PDF must be disabled in the browser preview`);
      if ((await pdf.getAttribute("aria-pressed")) !== "false")
        throw Error(`${label}: disabled PDF must not be pressed`);
      await pdf.click({ force: true });
      if ((await pressed.count()) !== 1 || (await pressed.innerText()) !== "HTML")
        throw Error(`${label}: pressing the disabled PDF changed the format`);
      if (SHOTS)
        await page.screenshot({
          path: `${SHOTS}/dialog-${combined ? "combined" : "single"}-${lang}.png`,
        });
      await page.keyboard.press("Escape");
      if (await host.locator("dialog[open]").count())
        throw Error(`${label}: Escape did not close the dialog`);
      await trigger.click();
      await dialog.waitFor();
      if (
        (await host.locator('.seg button[aria-pressed="true"]').innerText()) !==
        "HTML"
      )
        throw Error(`${label}: format must reset on reopening`);
      if (!combined && (await checks.nth(1).isChecked()))
        throw Error(`${label}: round review must reset on reopening`);
      if (!(await pdf.isDisabled()))
        throw Error(`${label}: PDF must stay disabled after reopening`);
      await page.keyboard.press("Escape");
      results.push(
        `${label}: required overview, optional rounds, HTML default, PDF disabled, reset and Escape passed`,
      );
    }
  }
  if (results.length !== 4) throw Error(`expected 4 dialog checks, ran ${results.length}`);
  return { dialogChecks: results.length, results, passed: true };
}
