// POL-1b (handoff/POL-1b-guide-keymoments-impl.md items 3.1 and 3.2): every picture of the usage guide puts its red
// ring on the element it points at, in zh and en, dark and light, at 1024 and 1440 wide; at 1920 wide and at the
// window's smallest size (1024 × 680) no picture is cut off and the page never scrolls sideways.
//
//   source vrf-coach/scripts/env.sh
//   (development server on 1421: .claude/launch.json "app-review")
//   npx --package @playwright/cli playwright-cli -s=gd open http://127.0.0.1:1421
//   npx --package @playwright/cli playwright-cli -s=gd run-code --filename tests/guide.browser.js
//
// The ring is measured independently of guide.tsx: the highlighted element's box on screen against the ring's box on
// screen, which must be the element's box grown by the ring's 5-px padding (scaled with the picture), to 2 px.
// Counter-example: one highlighted element is moved after the pictures settle; the check must then fail.
// POL-1b fix 1: the exact pictures, their outlined elements (badge numbers in page order) and notes, so a picture or a
// box that goes missing fails too.
async (page) => {
  const EXPECT = [
    { numbers: [1, 2, 3], notes: 3 }, // import: nav item, drop zone, file button
    { numbers: [1, 2], notes: 2 }, // me: tick box, ★
    { numbers: [1, 3, 2], notes: 3 }, // report: the open match, the marks (a warning and an AI report on one row), the tabs
    { numbers: [1, 2], notes: 2 }, // rounds: round chip, side-by-side entry
    { numbers: [1, 2], notes: 2 }, // key moments: the caption (above), the timeline (below)
    { numbers: [1], notes: 1 }, // combined report: nav item
    { numbers: [1, 2], notes: 2 }, // AI coach: provider and key, new report
    { numbers: [1, 2], notes: 2 }, // export: button, format
  ];
  page.setDefaultTimeout(10000);
  const APP = new URL(page.url()).origin;
  const TOL = 2;
  const results = [];
  const check = (ok, what) => {
    results.push({ ok: !!ok, what });
    return !!ok;
  };
  let visit = 0;
  async function open({ lang, theme, width, height }) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.evaluate(({ lang, theme }) => {
      const s = JSON.parse(localStorage.getItem("demo-coach-settings") || "{}");
      localStorage.setItem("demo-coach-settings", JSON.stringify({ ...s, lang, theme }));
    }, { lang, theme });
    await page.goto(`${APP}/?g=${visit++}#/guide`);
    await page.locator(".guide-page .gshot").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    // the pictures measure again when fonts are ready, icons load or a target resizes; give that a moment
    await page.waitForTimeout(700);
  }
  /** Per picture: each highlighted element against its ring and badge. */
  const measure = () =>
    page.evaluate((TOL) => {
      const out = [];
      document.querySelectorAll(".guide-page .gshot").forEach((fig, f) => {
        const label = fig.querySelector(".gshot-fit").getAttribute("aria-label");
        const win = fig.querySelector(".gshot-win");
        const fit = fig.querySelector(".gshot-fit").getBoundingClientRect();
        const k = win.getBoundingClientRect().width / win.offsetWidth;
        const targets = [...win.querySelectorAll("[data-hl]")].filter((el) => !el.closest(".gshot-over"));
        const rings = [...fig.querySelectorAll(".gshot-ring")];
        const badges = [...fig.querySelectorAll(".gshot-badge-n")];
        const notes = fig.querySelectorAll(".gshot-notes li").length;
        const pic = { f, label, k, n: targets.length, rings: rings.length, notes, numbers: targets.map((el) => Number(el.dataset.hl)), errors: [] };
        if (!targets.length) pic.errors.push("no highlighted element");
        if (rings.length !== targets.length) pic.errors.push(`${rings.length} rings for ${targets.length} elements`);
        targets.forEach((el, i) => {
          const n = Number(el.dataset.hl);
          const e = el.getBoundingClientRect();
          const ring = rings[i]?.getBoundingClientRect();
          if (!ring) return;
          const pad = 5 * k;
          const want = { left: e.left - pad, top: e.top - pad, right: e.right + pad, bottom: e.bottom + pad };
          const off = Math.max(...["left", "top", "right", "bottom"].map((s) => Math.abs(ring[s] - want[s])));
          if (off > TOL) pic.errors.push(`#${n}: ring ${off.toFixed(1)} px off`);
          if (e.width < 2 || e.height < 2) pic.errors.push(`#${n}: element ${e.width}×${e.height}`);
          if (badges[i]?.textContent !== String(n)) pic.errors.push(`#${n}: badge says ${badges[i]?.textContent}`);
          if (n < 1 || n > notes) pic.errors.push(`#${n}: no note ${n} under the picture (${notes})`);
          // the element is inside the picture's frame (not cut off by it)
          if (e.left < fit.left - 1 || e.right > fit.right + 1 || e.top < fit.top - 1 || e.bottom > fit.bottom + 1)
            pic.errors.push(`#${n}: outside the picture`);
        });
        out.push(pic);
      });
      return out;
    }, TOL);
  /** Pictures fit the page: not wider than their column, the drawn window fits its frame, no sideways scroll. */
  const layout = () =>
    page.evaluate(() => {
      const errors = [];
      const se = document.scrollingElement;
      if (se.scrollWidth > se.clientWidth + 1) errors.push(`document scrolls sideways (${se.scrollWidth} > ${se.clientWidth})`);
      const main = document.querySelector(".guide-page");
      for (const el of [main, ...main.querySelectorAll("*")]) {
        if (el.closest(".gshot-win")) continue; // inside a picture: drawn on purpose with overflow hidden
        const cs = getComputedStyle(el);
        if (/(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1) errors.push(`${el.className} scrolls sideways`);
      }
      document.querySelectorAll(".guide-page .gshot").forEach((fig) => {
        const label = fig.querySelector(".gshot-fit").getAttribute("aria-label");
        const fit = fig.querySelector(".gshot-fit").getBoundingClientRect();
        const win = fig.querySelector(".gshot-win").getBoundingClientRect();
        const col = fig.parentElement.getBoundingClientRect();
        if (fit.right > col.right + 1 || fit.left < col.left - 1) errors.push(`${label}: wider than its column`);
        if (Math.abs(win.width - fit.width) > 3 || Math.abs(win.height - fit.height) > 3)
          errors.push(`${label}: drawn ${win.width.toFixed(0)}×${win.height.toFixed(0)} in a ${fit.width.toFixed(0)}×${fit.height.toFixed(0)} frame`);
        const notes = fig.querySelector(".gshot-notes").getBoundingClientRect();
        if (notes.right > col.right + 1) errors.push(`${label}: notes wider than the column`);
      });
      return { errors, pictures: document.querySelectorAll(".guide-page .gshot").length };
    });

  let pictures = 0;
  for (const width of [1024, 1440])
    for (const lang of ["zh-CN", "en"])
      for (const theme of ["dark", "light"]) {
        await open({ lang, theme, width, height: 900 });
        const pics = await measure();
        pictures = Math.max(pictures, pics.length);
        check(pics.length === EXPECT.length, `${width} ${lang} ${theme}: ${pics.length} pictures (${EXPECT.length} expected)`);
        for (const p of pics) {
          check(p.errors.length === 0, `${width} ${lang} ${theme} picture ${p.f + 1} "${p.label}" (${p.n} rings, ×${p.k.toFixed(3)}) ${p.errors.join("; ")}`);
          const want = EXPECT[p.f];
          check(
            want && p.numbers.join() === want.numbers.join() && p.notes === want.notes,
            `${width} ${lang} ${theme} picture ${p.f + 1}: boxes ${p.numbers.join()} / ${p.notes} notes (expected ${want?.numbers.join()} / ${want?.notes})`,
          );
        }
      }
  for (const [width, height] of [[1920, 1080], [1024, 680]])
    for (const lang of ["zh-CN", "en"]) {
      await open({ lang, theme: "dark", width, height });
      const l = await layout();
      check(l.errors.length === 0, `${width}×${height} ${lang}: ${l.pictures} pictures fit, no sideways scroll ${l.errors.join("; ")}`);
      const pics = await measure();
      check(pics.every((p) => p.errors.length === 0), `${width}×${height} ${lang}: rings on target ${pics.flatMap((p) => p.errors).join("; ")}`);
    }

  // ---- counter-example: a highlighted element moved after the pictures settled must fail the ring check ---------
  await open({ lang: "zh-CN", theme: "dark", width: 1440, height: 900 });
  await page.evaluate(() => {
    const el = document.querySelectorAll(".guide-page .gshot")[1].querySelector(".gshot-win [data-hl]");
    el.style.position = "relative";
    el.style.left = "24px";
  });
  const moved = await measure();
  const caught = moved[1].errors.some((e) => /ring .* px off/.test(e));
  const counter = { ok: caught, what: `counter (a target moved 24 px after layout): the ring check ${caught ? "fails" : "still PASSES"} ${moved[1].errors.join("; ")}` };
  // a box that goes missing (one data-hl removed from the AI picture) must fail the exact-count check
  await open({ lang: "zh-CN", theme: "dark", width: 1440, height: 900 });
  await page.evaluate(() => document.querySelectorAll(".guide-page .gshot")[6].querySelector(".gshot-win [data-hl]").removeAttribute("data-hl"));
  const lost = (await measure())[6];
  const caught2 = lost.numbers.join() !== EXPECT[6].numbers.join();
  const counter2 = { ok: caught2, what: `counter (a box removed): the count check ${caught2 ? "fails" : "still PASSES"} (${lost.numbers.join()})` };

  const failed = results.filter((r) => !r.ok);
  return {
    passed: results.length - failed.length + (counter.ok ? 1 : 0) + (counter2.ok ? 1 : 0),
    failed: failed.length + (counter.ok ? 0 : 1) + (counter2.ok ? 0 : 1),
    pictures,
    failures: failed.map((f) => f.what),
    counter: counter.what,
    counter2: counter2.what,
  };
}
