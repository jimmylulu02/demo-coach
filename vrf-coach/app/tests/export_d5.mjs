// TA-4 phase 3: the D5 gate on the exported static schematics (docs/TEAM_ASSESSMENT.md 3.7 and Part 6), in Chrome.
//
// Input: the export documents `app/tests/export-schematics.test.ts` writes to $VRF_COACH_HOME/qa/TA-4/phase3/export/
// (13 matches x zh / en x light / dark x fix / actual, plus the gallery of all 370 stored pictures per language,
// theme and state). Each document is laid out at desktop width (1280), at 375 px and in print media at A4 width (the
// layout Chrome prints the PDF with); the picture the stylesheet shows there is audited.
//
// Presence first: every actor and correction overlay the root asks for (data-need-actors / -overlays) is drawn by a
// visible element (painted box, not display:none / visibility:hidden / opacity 0, its ancestors included), and every
// required overlay instance is counted (data-need-counts: one of three wait circles missing fails); in the actual
// state no overlay is drawn; no declaration fails. Bounds after it, as research/ai2/layout_audit.py: required
// elements inside their section (0.5 px), no label overlap (> 1 px both ways), no required label on a marker; in the
// picture's own units. Two counter-examples must be caught (Part 6, review 07c3116 R6): one of three wait circles
// deleted, and one set to visibility:hidden. PDFs (A4) and screenshots go to qa/TA-4/phase3/{pdf,shots}/.
//
//   node app/tests/export_d5.mjs            (PLAYWRIGHT_CORE=<path to playwright-core> to choose the library)
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const home = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const qa = path.join(home, "qa/TA-4/phase3");
const docs = path.join(qa, "export");
function playwrightCore() {
  if (process.env.PLAYWRIGHT_CORE) return process.env.PLAYWRIGHT_CORE;
  const npx = path.join(homedir(), ".npm/_npx");
  for (const d of existsSync(npx) ? readdirSync(npx) : []) {
    const p = path.join(npx, d, "node_modules/playwright-core");
    if (existsSync(p)) return p;
  }
  throw Error("playwright-core not found: set PLAYWRIGHT_CORE");
}
const { chromium } = await import(pathToFileURL(path.join(playwrightCore(), "index.mjs")).href);

// Runs in the page: one result per shown picture.
const AUDIT = () => {
  const shown = (el) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const box = (el, root, k) => {
    const r = el.getBoundingClientRect();
    let pad = 0;
    if (el.tagName === "text" && el.getAttribute("stroke")) pad = (parseFloat(el.getAttribute("stroke-width")) || 0) / 2;
    return { x0: (r.left - root.left) / k - pad, y0: (r.top - root.top) / k - pad, x1: (r.right - root.left) / k + pad,
      y1: (r.bottom - root.top) / k + pad, w: r.width, h: r.height };
  };
  const overlap = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 1 && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 1;
  const out = [];
  for (const fig of document.querySelectorAll(".ta-fig")) {
    const variants = [...fig.querySelectorAll(".ta-fig-v")].filter((v) => getComputedStyle(v).display !== "none");
    const res = { row: fig.closest("[data-row]")?.dataset.row ?? fig.dataset.figure, key: fig.dataset.figure,
      variants: variants.length, sections: {} };
    out.push(res);
    if (variants.length !== 1) continue;
    const v = variants[0];
    res.variant = v.dataset.variant;
    const svg = v.querySelector("svg");
    const root = svg.getBoundingClientRect();
    const k = root.width / svg.width.baseVal.value;
    res.scale = k;
    res.kind = svg.dataset.kind;
    res.state = svg.dataset.state;
    const painted = (el) => { const r = el.getBoundingClientRect(); return (r.width > 0 || r.height > 0) && shown(el); };
    const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
    const needA = parse(svg.dataset.needActors ?? "null"), needO = parse(svg.dataset.needOverlays ?? "null");
    const needN = parse(svg.dataset.needCounts ?? "null");
    const actors = [...svg.querySelectorAll("[data-actor]")].filter(painted).map((el) => el.dataset.actor);
    const overlays = [...svg.querySelectorAll("[data-overlay]")].filter(painted).map((el) => el.dataset.overlay);
    const count = (o) => overlays.filter((x) => x === o).length;
    res.presence = {
      declared: needA !== null && needO !== null && needN !== null,
      missing_actors: (needA || []).filter((a) => !actors.includes(a)),
      missing_overlays: (needO || []).filter((o) => !overlays.includes(o)),
      wrong_counts: Object.entries(needN || {}).filter(([o, n]) => count(o) !== n).map(([o, n]) => `${o} ${count(o)}/${n}`),
      stray_overlays: svg.dataset.state === "actual" ? [...new Set(overlays)] : [],
      map_hidden: !!v.querySelector(".ta-fig-map img") && !shown(v.querySelector(".ta-fig-map img")),
    };
    svg.querySelectorAll(":scope > g[data-sec]").forEach((g) => {
      const sec = g.dataset.sec;
      const m = /translate\(([-\d.]+),([-\d.]+)\)/.exec(g.getAttribute("transform") || "");
      const ox = m ? parseFloat(m[1]) : 0, oy = m ? parseFloat(m[2]) : 0;
      const frame = { x0: ox, y0: oy, x1: ox + parseFloat(g.dataset.w), y1: oy + parseFloat(g.dataset.h) };
      const s = { req_clipped: 0, opt_clipped: 0, req_label_overlap: 0, all_label_overlap: 0, label_on_marker: 0, n: 0, pairs: [] };
      const texts = [], marks = [];
      g.querySelectorAll("[data-req]").forEach((el) => {
        const b = box(el, root, k);
        if (b.w === 0 && b.h === 0) return;
        const req = el.dataset.req === "1";
        s.n++;
        const clip = b.x0 < frame.x0 - 0.5 || b.y0 < frame.y0 - 0.5 || b.x1 > frame.x1 + 0.5 || b.y1 > frame.y1 + 0.5;
        if (clip) req ? s.req_clipped++ : s.opt_clipped++;
        const badge = el.dataset.badge || null;
        if (el.tagName === "text") texts.push({ b, req, badge, t: el.textContent });
        else if (["circle", "rect", "polygon"].includes(el.tagName)) marks.push({ b, req, badge });
      });
      for (let i = 0; i < texts.length; i++)
        for (let j = i + 1; j < texts.length; j++)
          if (overlap(texts[i].b, texts[j].b)) {
            s.all_label_overlap++;
            if (texts[i].req && texts[j].req) s.req_label_overlap++;
            if (s.pairs.length < 3) s.pairs.push([texts[i].t, texts[j].t]);
          }
      if (sec === "map")
        for (const t of texts)
          for (const mk of marks)
            if (t.req && mk.req && mk.b.w / k < 40 && !(t.badge && t.badge === mk.badge) && overlap(t.b, mk.b)) {
              s.label_on_marker++;
              if (s.pairs.length < 3) s.pairs.push(["marker", t.t]);
            }
      res.sections[sec] = s;
    });
  }
  return out;
};

const presenceBad = (r) => r.variants !== 1 || !r.presence || !r.presence.declared || r.presence.missing_actors.length ||
  r.presence.missing_overlays.length || r.presence.wrong_counts.length || r.presence.stray_overlays.length || r.presence.map_hidden;
const sec = (r, s, k) => r.sections?.[s]?.[k] ?? 0;
const METRICS = {
  required_missing: (r) => presenceBad(r),
  map_req_clipped: (r) => sec(r, "map", "req_clipped"),
  map_req_overlap: (r) => sec(r, "map", "req_label_overlap"),
  map_any_overlap: (r) => sec(r, "map", "all_label_overlap"),
  label_on_marker: (r) => sec(r, "map", "label_on_marker"),
  head_clipped: (r) => sec(r, "head", "req_clipped") + sec(r, "head", "all_label_overlap"),
  legend_clipped: (r) => sec(r, "legend", "req_clipped") + sec(r, "legend", "all_label_overlap"),
  time_clipped: (r) => sec(r, "time", "req_clipped") + sec(r, "time", "all_label_overlap"),
};
function summarize(rows) {
  const m = { pictures: rows.length };
  for (const [k, f] of Object.entries(METRICS)) m[k] = rows.filter((r) => f(r)).length;
  m.failing = rows.filter((r) => Object.values(METRICS).some((f) => f(r))).slice(0, 3).map((r) => [r.row, r.presence, r.sections]);
  return m;
}

const VIEWS = [
  { name: "desktop", width: 1280, height: 900, media: "screen", variant: "desktop" },
  { name: "375", width: 375, height: 812, media: "screen", variant: "mobile" },
  // A4 at 96 dpi less the @page margins: the width Chrome lays the printed pages out at
  { name: "print", width: 794, height: 1123, media: "print", variant: "desktop" },
];
const browser = await chromium.launch({ channel: "chrome", headless: true });
const context = await browser.newContext({ deviceScaleFactor: 1 });
const page = await context.newPage();
const started = Date.now();
const files = readdirSync(docs).filter((f) => f.endsWith(".html")).sort();
if (files.length !== 13 * 8 + 8) throw Error(`expected 112 documents, found ${files.length}`);
const table = {}; // "<doc kind>.<lang>.<theme>.<state>.<view>" -> summary
const failures = [];
for (const f of files) {
  const [doc, lang, theme, state] = f.replace(".html", "").split(".");
  const kind = doc === "gallery" ? "gallery" : "cards";
  for (const view of VIEWS) {
    await page.setViewportSize({ width: view.width, height: view.height });
    await page.emulateMedia({ media: view.media });
    await page.goto(pathToFileURL(path.join(docs, f)).href);
    await page.evaluate(() => document.fonts.ready);
    const rows = await page.evaluate(AUDIT);
    for (const r of rows) if (r.variant && r.variant !== view.variant) r.variants = -1; // the wrong picture is shown
    const key = `${kind}.${lang}.${theme}.${state}.${view.name}`;
    const t = (table[key] ??= []);
    t.push(...rows.map((r) => ({ ...r, doc })));
  }
}
const summary = {};
for (const [k, rows] of Object.entries(table)) {
  summary[k] = summarize(rows);
  if (Object.entries(summary[k]).some(([m, v]) => m !== "pictures" && m !== "failing" && v)) failures.push(k);
}
// gallery: per picture kind, as the 3.7 table
const byKind = {};
for (const [k, rows] of Object.entries(table))
  if (k.startsWith("gallery."))
    for (const kind of ["trade", "retake", "exec"]) byKind[`${kind}.${k.slice(8)}`] = summarize(rows.filter((r) => r.kind === kind));

// ---- counter-examples: one of three wait circles deleted / hidden must fail; untouched passes ----------------------
const gallery = pathToFileURL(path.join(docs, "gallery.zh-CN.light.fix.html")).href;
await page.setViewportSize({ width: 1280, height: 900 });
await page.emulateMedia({ media: "screen" });
const counter = {};
for (const mode of ["untouched", "delete_one_wait", "hide_one_wait"]) {
  await page.goto(gallery);
  const target = await page.evaluate((mode) => {
    const svg = [...document.querySelectorAll(".ta-fig-desktop svg")].find(
      (s) => JSON.parse(s.dataset.needCounts || "{}").wait === 3);
    if (!svg) return null;
    const fig = svg.closest(".ta-fig");
    fig.closest("[data-row]").dataset.target = "1";
    const wait = svg.querySelectorAll('[data-overlay="wait"]')[1];
    if (mode === "delete_one_wait") wait.remove();
    if (mode === "hide_one_wait") wait.setAttribute("style", "visibility:hidden");
    return fig.closest("[data-row]").dataset.row;
  }, mode);
  if (!target) throw Error("no retake picture with three wait circles in the gallery");
  const rows = await page.evaluate(AUDIT);
  const r = rows.find((x) => x.row === target);
  counter[mode] = { row: target, failed: !!presenceBad(r), presence: r.presence };
}
const counterOk = !counter.untouched.failed && counter.delete_one_wait.failed && counter.hide_one_wait.failed;

// ---- PDFs (A4, both states, zh / en, light / dark) and screenshots -------------------------------------------------
const pdfDir = path.join(qa, "pdf"), shotDir = path.join(qa, "shots");
mkdirSync(pdfDir, { recursive: true });
mkdirSync(shotDir, { recursive: true });
const pdfs = [];
await page.emulateMedia({ media: "print" });
for (const f of files.filter((f) => !f.startsWith("gallery"))) {
  await page.goto(pathToFileURL(path.join(docs, f)).href);
  await page.evaluate(() => document.fonts.ready);
  const target = path.join(pdfDir, f.replace(".html", ".pdf"));
  await page.pdf({ path: target, format: "A4", printBackground: true, preferCSSPageSize: true });
  pdfs.push(statSync(target).size);
}
await page.emulateMedia({ media: "screen" });
const shots = [];
for (const [f, view, sel] of [
  ["03a473ff.zh-CN.light.fix.html", VIEWS[0], '[data-figure="13:entry_trade_spacing"]'],
  ["03a473ff.en.light.fix.html", VIEWS[1], '[data-figure="13:entry_trade_spacing"]'],
  ["03a473ff.zh-CN.light.actual.html", VIEWS[0], '[data-figure="13:entry_trade_spacing"]'],
  ["03a473ff.en.dark.fix.html", VIEWS[0], '[data-figure="13:exec_smoke_and_flash"]'],
  ["03a473ff.zh-CN.light.fix.html", VIEWS[1], '[data-figure="13:exec_smoke_and_flash"]'],
]) {
  await page.setViewportSize({ width: view.width, height: view.height });
  await page.goto(pathToFileURL(path.join(docs, f)).href);
  await page.evaluate(() => document.fonts.ready);
  const name = `${f.replace(".html", "")}.${view.name}.${sel.match(/"(.*)"/)[1].replace(":", "_")}.png`;
  const card = page.locator(sel).first().locator("xpath=ancestor::article[1]");
  await card.screenshot({ path: path.join(shotDir, name) });
  shots.push(name);
}
// the retake gallery picture of the counter-examples, both states
for (const state of ["fix", "actual"]) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(pathToFileURL(path.join(docs, `gallery.en.light.${state}.html`)).href);
  const name = `gallery.retake.${counter.untouched.row}.en.light.${state}.png`;
  await page.locator(`[data-row="${counter.untouched.row}"] .ta-fig-desktop`).screenshot({ path: path.join(shotDir, name) });
  shots.push(name);
}
await browser.close();

const report = {
  documents: files.length, views: VIEWS.map((v) => v.name), seconds: Math.round((Date.now() - started) / 1000),
  summary, byKind, counter, counterOk, pdf: { count: pdfs.length, min: Math.min(...pdfs), max: Math.max(...pdfs) }, shots,
  failures,
};
writeFileSync(path.join(qa, "d5_report.json"), JSON.stringify(report, null, 1));
const line = (k, s) => `${k.padEnd(34)} ${String(s.pictures).padStart(5)} | ` +
  Object.keys(METRICS).map((m) => `${m} ${s[m]}`).join(" ");
for (const [k, s] of Object.entries(summary)) console.log(line(k, s));
console.log("counter-examples:", JSON.stringify(Object.fromEntries(Object.entries(counter).map(([k, v]) => [k, v.failed]))), counterOk ? "OK" : "NOT CAUGHT");
console.log(`pdf: ${pdfs.length} files, ${pdfs.length ? Math.min(...pdfs) : 0}-${pdfs.length ? Math.max(...pdfs) : 0} bytes; shots: ${shots.length}; ${report.seconds} s`);
console.log(failures.length || !counterOk ? `D5 FAILED: ${failures.join(", ")}` : "D5 PASSED: all metrics 0");
process.exit(failures.length || !counterOk ? 1 : 0);
