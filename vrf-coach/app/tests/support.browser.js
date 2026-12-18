// POL-1c (handoff/POL-1c-support-form-only.md item 4): Settings → Support & feedback in the browser, zh and en, dark
// and light, in both states of app/src/support.json:
//   - no mailbox ("email": null): only the GitHub feedback form's line and its Copy button, the form-only intro and
//     notes, no mailbox row or label;
//   - a mailbox: the mailbox line comes first and the mailbox texts show.
// POL-1c fix 1 (Sol S2): the committed state is shown as served; the other one comes from the development server's
// support.json module, rewritten in this test only (page.route): a test address on a reserved domain when none is
// committed, null when one is. So adding a mailbox later needs no edit here.
// The card's texts are compared with the App's own i18n (text()), never written out here.
//
//   source vrf-coach/scripts/env.sh
//   (development server on 1421: .claude/launch.json "app-review")
//   npx --package @playwright/cli playwright-cli -s=sp open http://127.0.0.1:1421
//   npx --package @playwright/cli playwright-cli -s=sp run-code --filename tests/support.browser.js
// Screenshots: open the page with ?shots=1; support-{null,set}-{zh,en}-{dark,light}.png are written to the folder the
// command runs in (keep it outside the repository).
// Counter-example: the mailbox row's label added to the null state's card must fail the "no mailbox label" check.
async (page) => {
  page.setDefaultTimeout(10000);
  const APP = new URL(page.url()).origin;
  const shots = new URL(page.url()).searchParams.get("shots") === "1";
  const MAIL = ["help", "democoach.test"].join("@");
  const results = [];
  const check = (ok, what) => {
    results.push({ ok: !!ok, what });
    return !!ok;
  };
  const T = (lang, key) => page.evaluate(async ([lang, key]) => (await import("/src/i18n.ts")).text(lang, key), [lang, key]);
  const form = await page.evaluate(async () => (await import("/src/support.ts")).FEEDBACK_FORM);
  const committed = await page.evaluate(async () => (await import("/src/support.ts")).SUPPORT_EMAIL);
  // the other state: the module Vite serves for support.json with `other` in place of the committed value
  const other = committed === null ? MAIL : null;
  const otherState = async (route) => {
    const res = await route.fetch();
    const body = await res.text();
    const out = body.replace(/(\bexport const email\s*=\s*|"email":\s*|\bemail:\s*)(null|"[^"]*")/g, (_m, key) => key + JSON.stringify(other));
    check(out !== body, "the other state's module is rewritten");
    // never cached: a later load of the null state must get the module as committed (no ETag to revalidate against)
    const headers = { ...res.headers(), "cache-control": "no-store" };
    delete headers.etag;
    await route.fulfill({ status: res.status(), headers, body: out });
  };
  let visit = 0;
  async function open({ lang, theme, rewrite }) {
    await page.unrouteAll();
    if (rewrite) await page.route(/\/src\/support\.json(\?.*)?$/, otherState);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.evaluate(({ lang, theme }) => {
      const s = JSON.parse(localStorage.getItem("demo-coach-settings") || "{}");
      localStorage.setItem("demo-coach-settings", JSON.stringify({ ...s, lang, theme }));
    }, { lang, theme });
    // a full load each time, so the (rewritten or not) module is fetched again
    await page.goto(`${APP}/?s=${visit++}#/settings#support`);
    await page.locator("#support h2").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
  }
  const card = () =>
    page.evaluate(() => {
      const c = document.querySelector("#support");
      return {
        rows: [...c.querySelectorAll("[data-support]")].map((r) => ({
          what: r.getAttribute("data-support"),
          label: r.querySelector("b")?.textContent,
          value: r.querySelector(".support-value")?.textContent,
          button: r.querySelector("button")?.textContent,
          shown: r.getBoundingClientRect().height > 0,
        })),
        texts: [...c.querySelectorAll(":scope > p")].map((p) => p.textContent),
        all: c.textContent,
        buttons: c.querySelectorAll("button").length,
        next: c.nextElementSibling?.id,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });

  check(form === "https://github.com/jimmylulu02/demo-coach/issues/new/choose", "the committed form is the public repository's");
  check(committed === null || (typeof committed === "string" && committed.includes("@")), `support.json as committed: ${committed === null ? "no mailbox" : "a mailbox"}`);
  for (const lang of ["zh-CN", "en"]) {
    const s = {};
    for (const k of ["email", "form", "copy", "intro", "paste", "privacy", "intro_form", "paste_form", "privacy_form"])
      s[k] = await T(lang, `settings.support.${k}`);
    for (const theme of ["dark", "light"]) {
      for (const rewrite of [false, true]) {
        const email = rewrite ? other : committed;
        const mailbox = email !== null;
        const tag = `${mailbox ? "set" : "null"} ${lang} ${theme}${rewrite ? " (fixture)" : " (as committed)"}`;
        await open({ lang, theme, rewrite });
        const c = await card();
        const want = mailbox ? ["email", "form"] : ["form"];
        check(JSON.stringify(c.rows.map((r) => r.what)) === JSON.stringify(want), `${tag}: rows ${c.rows.map((r) => r.what).join(",")}`);
        check(c.rows.every((r) => r.shown && r.button === s.copy), `${tag}: each row shows with its Copy button`);
        check(c.buttons === want.length, `${tag}: ${c.buttons} buttons`);
        const formRow = c.rows.find((r) => r.what === "form");
        check(formRow?.label === s.form && formRow?.value === form, `${tag}: the form's line`);
        if (mailbox) {
          const mailRow = c.rows.find((r) => r.what === "email");
          check(mailRow?.label === s.email && mailRow?.value === email, `${tag}: the mailbox line`);
          check(JSON.stringify(c.texts) === JSON.stringify([s.intro, s.paste, s.privacy]), `${tag}: the mailbox intro and notes`);
        } else {
          check(!c.all.includes(s.email), `${tag}: no mailbox label`);
          check(!c.all.includes("@"), `${tag}: no address`);
          check(JSON.stringify(c.texts) === JSON.stringify([s.intro_form, s.paste_form, s.privacy_form]), `${tag}: the form-only intro and notes`);
        }
        check(c.next === "about", `${tag}: right before About`);
        check(!c.overflow, `${tag}: no sideways scrolling`);
        if (shots) await page.locator("#support").screenshot({ path: `support-${mailbox ? "set" : "null"}-${lang === "en" ? "en" : "zh"}-${theme}.png` });
      }
    }
    // Copy on the form's line, as committed (the clipboard may be refused in this browser; either message is the App's own)
    await open({ lang, theme: "light", rewrite: false });
    await page.locator('#support [data-support="form"] button').click();
    const status = await page.locator('#support [data-support="form"] [role="status"]').textContent();
    check([await T(lang, "settings.support.copied"), await T(lang, "settings.support.copy_failed")].includes(status), `${lang}: Copy says ${status}`);
  }

  // the guide's last step links to the card
  await page.unrouteAll();
  await page.goto(`${APP}/?s=${visit++}#/guide`);
  await page.locator("#guide-privacy a[data-support-link]").click();
  await page.locator("#support h2").waitFor();
  check(new URL(page.url()).hash === "#/settings#support", `the guide's link opens ${new URL(page.url()).hash}`);

  // counter-example: a mailbox label in the null state's card must fail the label check
  await open({ lang: "zh-CN", theme: "dark", rewrite: committed !== null });
  const label = await T("zh-CN", "settings.support.email");
  await page.evaluate((label) => {
    const b = document.createElement("b");
    b.textContent = label;
    document.querySelector("#support").append(b);
  }, label);
  const caught = (await card()).all.includes(label);
  const counter = { ok: caught, what: `counter (a mailbox label in the null card): the label check ${caught ? "fails" : "still PASSES"}` };

  const failed = results.filter((r) => !r.ok);
  return {
    passed: results.length - failed.length + (counter.ok ? 1 : 0),
    failed: failed.length + (counter.ok ? 0 : 1),
    failures: failed.map((f) => f.what),
    counter: counter.what,
  };
}
