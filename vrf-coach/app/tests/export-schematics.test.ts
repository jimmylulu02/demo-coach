// TA-4 phase 3: the team section of the report export (docs/NAV_EXPORT_SPEC.md 3, TEAM_ASSESSMENT 3.7 / 3.8).
// Every card exports the stored picture of its own principle at its lead round ("<lead_round>:<principle>"), never
// another principle's; a bad card without one writes "这一回合没有示意图", a good one exports text only; old or
// missing stored data gives text only; the section is static (no buttons, links or h5, which the export scanner
// refuses) and every tag is on the scanner's list (read from report_export.rs, so the two cannot drift apart).
//
// With the local data (the phase 2 / phase 3 dumps under $VRF_COACH_HOME/qa/TA-4) it also writes the export
// documents of the 13 matches (zh / en x light / dark x fix / actual) to qa/TA-4/phase3/export/ for the browser D5 gate
// (`app/tests/export_d5.mjs`). Those files hold drawn pictures of the user's replays: never in OneDrive or git.
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Window } from "happy-dom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderExport, exportStyles, exportDocument, type ExportReportData } from "../src/export-render";
import { buildFigures, exportKeys, figureKey, SchematicFigure, type ExportFigure, type ExportFigures } from "../src/export-schematics";
import { WIDTHS, orderCallouts, renderSchematic, storedScene } from "../src/schematic";
import { Texts } from "../src/tactics";
import { parseMapCallouts } from "../src/replay-map";
import { fixtures as sourceFixtures, teamAssessment } from "../src/preview";
import { buildMatch, killEvents } from "../src/teamwork-build";
import { text, type Lang } from "../src/i18n";
import type { StoredSchematics, StoredSchematic, Theme, DrawState } from "../src/schematic";
import type { MatchAssessment } from "../src/teamwork-assessment";

const home = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const qa = path.join(home, "qa/TA-4/phase3");
const LANGS: Lang[] = ["zh-CN", "en"];
const read = (p: string) => readFileSync(p, "utf8");
const ref = (f: string) => read(fileURLToPath(new URL(`../../pipeline/ref/${f}`, import.meta.url)));
const callouts = parseMapCallouts(ref("map_minimap.csv"), ref("map_callouts.csv"));

// high-entropy synthetic account IDs, as export.test.ts (the eight-character scan must not hit SVG digits)
const fixtures = structuredClone(sourceFixtures);
for (const m of fixtures)
  for (const p of m.players) {
    const h = createHash("sha256").update(p.account + m.id + p.key).digest("hex").slice(0, 32);
    p.account = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
const css = exportStyles(
  read("../design/tokens.css"),
  read("src/styles.css"),
  read("src/export-print.css"),
  [500, 600].map(
    (w) =>
      `data:font/woff2;base64,${readFileSync(`src/assets/fonts/chakra-petch-latin-${w}-normal.woff2`).toString("base64")}`,
  ),
);
const assets = { css, portraits: {}, icon: "" };
const assessments: Record<string, MatchAssessment> = Object.fromEntries(
  await Promise.all(
    fixtures.map(async (m) => {
      const answer = await teamAssessment([{ match_id: m.id, anchor_team: null }]);
      return [m.id, buildMatch(answer, m.id, killEvents(m.tactics), m.match.rounds_played)] as const;
    }),
  ),
);

// the export scanner's tag list (report_export.rs `scan`)
const TAGS = (() => {
  const src = read("src-tauri/src/report_export.rs");
  const body = /const TAGS: &\[&str\] = &\[([\s\S]*?)\];/.exec(src)![1];
  return new Set([...body.matchAll(/"([a-z0-9]+)"/g)].map((m) => m[1]));
})();

function exportHtml(lang: Lang, mid: string, teamwork: ExportReportData["teamwork"]) {
  const m = fixtures.find((f) => f.id === mid)!;
  const p = m.players.find((p) => p.is_me)!;
  return renderExport(
    {
      lang, matches: [m], account: p.account, me: p.account, ranking: m.ranking[p.key], rounds: true,
      generatedAt: new Date("2026-12-03T12:00:00"), version: "0.1.0", teamwork,
    },
    assets,
  );
}
/** The export's own checks: static markup, scanner tags and sources, no account. */
function checkStatic(html: string, mid: string) {
  const m = fixtures.find((f) => f.id === mid)!;
  const tags = new Set([...html.matchAll(/<\s*([a-zA-Z][a-zA-Z0-9:-]*)\b/g)].map((x) => x[1].toLowerCase()));
  assert.deepEqual([...tags].filter((t) => !TAGS.has(t)), [], "tags outside the export scanner's list");
  assert.doesNotMatch(html, /<button\b|<a\b|<h5\b|<image\b|<script\b|\{\{/i);
  const dom = new Window();
  dom.document.write(html);
  for (const e of dom.document.querySelectorAll("[src], [href]"))
    assert.match(e.getAttribute("src") ?? e.getAttribute("href") ?? "", /^(data:image\/png;base64,|#)/);
  for (const p of m.players) {
    const plain = p.account.replaceAll("-", "").toLowerCase();
    assert.ok(!html.toLowerCase().includes(p.account.toLowerCase()), "no account");
    assert.ok(!html.toLowerCase().includes(plain), "no de-hyphenated account");
    for (let i = 0; i + 8 <= plain.length; i += 4)
      assert.ok(!html.toLowerCase().includes(plain.slice(i, i + 8)), "no account fragment");
  }
  assert.ok(!html.includes(m.id) && !html.includes(m.match.match_id), "no match identifier");
  return dom.document;
}

// ---- synthetic stored rows (no replay data): the selection rules -------------------------------------------------
const el = (type: string, layer: "actual" | "fix", role: string, uv: [number, number], label: [string, unknown] | null, actor: string | null, r_m: number | null = null) =>
  ({ type, layer, role, uv, pts: null, r_m, label, req: true, label_req: !!label, actor });
const tradeRow = (round: number, principle = "entry_trade_spacing"): StoredSchematic => ({
  round, principle, kind: "trade", mode: "position", coverage: { ghost: true }, near: [0],
  elements: [
    el("death", "actual", "us", [0.42, 0.4], ["victim", { who: "Blue Sage" }], "Blue Sage"),
    el("marker", "actual", "them", [0.47, 0.37], ["killer", { who: "Red Jett" }], "Red Jett"),
    el("marker", "actual", "us", [0.33, 0.5], ["near", { who: "Blue Clove", m: 12 }], "Blue Clove"),
    el("ghost", "fix", "fix", [0.4, 0.43], ["ghost", null], null),
  ],
});
const synthetic = (rows: StoredSchematic[], state: StoredSchematics["state"] = "ok"): StoredSchematics =>
  ({ state, map: "Ascent", x_multiplier: 7e-5, rows });

test("a card takes its own principle's picture at its lead round, never another one", () => {
  const a = assessments["03a473ff"];
  const card = a.sections.Blue.items.find((i) => i.principle === "entry_trade_spacing")!;
  assert.equal(card.place, "card");
  assert.equal(figureKey(card), "13:entry_trade_spacing");
  // another principle's row at the same round (a principle the store never draws) must not stand in
  const decoy = tradeRow(13, "def_setup_cover");
  const figs = buildFigures({
    lang: "en", sections: a.sections, map: null, callouts,
    schematics: { Blue: synthetic([decoy, tradeRow(9), tradeRow(13)]), Red: synthetic([tradeRow(13)]) },
  });
  assert.deepEqual(Object.keys(figs.Blue), ["13:entry_trade_spacing"]);
  // the Red section has no entry_trade_spacing card led by R13
  const redKeys = a.sections.Red.items.filter((i) => i.place === "card").map(figureKey);
  assert.deepEqual(Object.keys(figs.Red), redKeys.filter((k) => k === "13:entry_trade_spacing"));
  const svg = figs.Blue["13:entry_trade_spacing"].desktop.svg;
  assert.match(svg, /data-need-actors="\[&quot;them:Jett&quot;, &quot;us:Clove&quot;, &quot;us:Sage&quot;\]"/);
  assert.match(svg, /data-need-overlays="\[&quot;ghost&quot;\]" data-need-counts="\{&quot;ghost&quot;:1\}"/);
  assert.doesNotMatch(svg, /<rect width="100%" height="100%"/, "the export paints the background under the map");
  // the actual state draws no correction and requires none
  const actual = buildFigures({ lang: "en", sections: a.sections, map: null, callouts, state: "actual",
    schematics: { Blue: synthetic([tradeRow(13)]) } }).Blue["13:entry_trade_spacing"].desktop.svg;
  assert.match(actual, /data-need-overlays="\[\]" data-need-counts="\{\}"/);
  assert.doesNotMatch(actual, /data-overlay=/);
});

test("stored exec rows: the gate does not require the time band the store does not keep", () => {
  const a = assessments["03a473ff"];
  const exec = a.sections.Blue.items.find((i) => i.place === "card" && i.principle === "exec_smoke_and_flash");
  if (!exec) return;
  const r = Number(exec.lead);
  const row: StoredSchematic = {
    round: r, principle: "exec_smoke_and_flash", kind: "exec", mode: "timing", coverage: { band: true, ring: false, star: true },
    near: [0], elements: [el("marker", "actual", "us", [0.5, 0.5], ["entrant", { who: "Blue Sage" }], "Blue Sage"),
      el("star", "fix", "fix", [0.5, 0.5], ["star", null], null)],
  };
  const svg = buildFigures({ lang: "zh-CN", sections: a.sections, map: null, callouts, schematics: { Blue: synthetic([row]) } })
    .Blue[`${r}:exec_smoke_and_flash`].desktop.svg;
  assert.match(svg, /data-need-overlays="\[&quot;star&quot;\]" data-need-counts="\{&quot;star&quot;:1\}"/);
});

test("export markup: figure or 'no schematic' line, static cards, scanner tags, both languages", () => {
  for (const lang of LANGS) {
    const a = assessments["03a473ff"];
    const figures = buildFigures({ lang, sections: a.sections, map: null, callouts,
      schematics: { Blue: synthetic([tradeRow(13)]), Red: synthetic([], "old") } });
    const doc = checkStatic(exportHtml(lang, "03a473ff", { assessment: a, figures }), "03a473ff");
    const cards = [...doc.querySelectorAll("article.ta-card")];
    const all = a.sections.Blue.items.filter((i) => i.place === "card").length + a.sections.Red.items.filter((i) => i.place === "card").length;
    assert.equal(cards.length, all, "every card of both teams");
    assert.equal(doc.querySelectorAll(".ta-fig[data-figure]").length, 1);
    for (const c of cards) {
      const fig = c.querySelector(".ta-fig"), none = c.querySelector(".ta-no-fig");
      if (c.classList.contains("ta-bad")) assert.ok(!!fig !== !!none, "a bad card has its figure or the line");
      else assert.equal(none, null, "a good card without a figure has text only");
      if (none) assert.equal(none.textContent, text(lang, "assessment_ui.export_no_schematic"));
      assert.ok(c.querySelector(".ta-body"), "the card body is open");
    }
    // cited rounds as text, list rows all shown, no toggles
    assert.ok(doc.querySelector(".ta-cites-text"));
    assert.equal(doc.querySelectorAll(".ta-chip, .ta-more, .ta-actions").length, 0);
  }
});

test("old or missing stored pictures: text only, every bad card says so", () => {
  const a = assessments["1a35fead"];
  const figures = buildFigures({ lang: "en", sections: a.sections, map: null, callouts,
    schematics: { Red: synthetic([], "old"), Blue: { state: "unsupported", map: null, x_multiplier: null, rows: [] } } });
  assert.deepEqual(figures, { Red: {}, Blue: {} });
  const doc = checkStatic(exportHtml("en", "1a35fead", { assessment: a, figures }), "1a35fead");
  assert.equal(doc.querySelectorAll(".ta-fig").length, 0);
  assert.equal(doc.querySelectorAll(".ta-no-fig").length, doc.querySelectorAll("article.ta-card.ta-bad").length);
});

// ---- the 13 local matches: real stored pictures, documents for the browser gate -----------------------------------
test("13 local matches: every card's own lead-round picture, documents for the D5 gate", (t) => {
  const dir = path.join(qa, "schematics");
  if (!existsSync(dir) || !readdirSync(dir).length) return t.skip(`no stored schematics under ${dir}`);
  const out = path.join(qa, "export");
  mkdirSync(out, { recursive: true });
  const maps = path.join(home, "assets/maps");
  const counts = { docs: 0, cards: 0, bad: 0, figures: 0, badNoFigure: 0, goodFigure: 0, goodNoFigure: 0 };
  const index: Record<string, unknown>[] = [];
  // fix 2: the keys the export asks team_schematics for, and the keys it draws (the Rust check reads this file)
  const requests: Record<string, Record<string, { request: string[]; drawn: string[] }>> = {};
  for (const m of fixtures) {
    const a = assessments[m.id];
    const stored: Record<string, StoredSchematics> = {};
    for (const team of ["Red", "Blue"]) stored[team] = JSON.parse(read(path.join(dir, `${m.id}.${team}.json`)));
    const keys = exportKeys(a.sections);
    requests[m.id] = {};
    {
      // the page's request: only those keys come back; the pictures are the same as from all the stored rows
      const only = Object.fromEntries(Object.entries(stored).map(([team, st]) => [team,
        { ...st, rows: st.rows.filter((r) => (keys[team] ?? []).includes(`${r.round}:${r.principle}`)) }]));
      const full = buildFigures({ lang: "en", sections: a.sections, schematics: stored, map: null, callouts });
      const asked = buildFigures({ lang: "en", sections: a.sections, schematics: only, map: null, callouts });
      assert.deepEqual(asked, full, `${m.id}: the requested rows draw every exported picture`);
      for (const team of ["Red", "Blue"]) {
        const drawn = Object.keys(full[team] ?? {});
        assert.ok(drawn.every((k) => keys[team].includes(k)), `${m.id} ${team}: drawn keys are requested`);
        requests[m.id][team] = { request: keys[team] ?? [], drawn };
      }
    }
    const map = stored.Red.map ?? stored.Blue.map;
    const png = path.join(maps, `${map}.png`);
    const href = existsSync(png) ? `data:image/png;base64,${readFileSync(png).toString("base64")}` : null;
    for (const lang of LANGS)
      for (const theme of ["light", "dark"] as Theme[])
        for (const state of ["fix", "actual"] as DrawState[]) {
          const figures: ExportFigures = buildFigures({ lang, sections: a.sections, schematics: stored, map: href, callouts, state, theme });
          let html = exportHtml(lang, m.id, { assessment: a, figures });
          checkStatic(html, m.id);
          // the shipped document is light; the dark one is the gate's second theme (same markup, dark tokens)
          if (theme === "dark") html = html.replace('data-theme="light"', 'data-theme="dark"');
          const name = `${m.id}.${lang}.${theme}.${state}.html`;
          writeFileSync(path.join(out, name), html);
          counts.docs++;
          if (lang === "en" && theme === "light" && state === "fix") {
            for (const team of ["Red", "Blue"]) {
              for (const i of a.sections[team as "Red"].items.filter((i) => i.place === "card")) {
                const has = !!figures[team][figureKey(i) ?? ""];
                counts.cards++;
                if (i.verdict === "bad") counts.bad++;
                if (has) counts.figures++;
                if (i.verdict === "bad" && !has) counts.badNoFigure++;
                if (i.verdict === "good") has ? counts.goodFigure++ : counts.goodNoFigure++;
                index.push({ match: m.id, team, principle: i.principle, verdict: i.verdict, key: figureKey(i), figure: has });
              }
            }
          }
        }
  }
  writeFileSync(path.join(out, "index.json"), JSON.stringify({ counts, cards: index }, null, 1));
  const fix2 = path.join(home, "qa/TA-4/fix2");
  mkdirSync(fix2, { recursive: true });
  writeFileSync(path.join(fix2, "requests.json"), JSON.stringify(requests, null, 1));
  const drawn = Object.values(requests).flatMap((t) => Object.values(t)).reduce((n, t) => n + t.drawn.length, 0);
  assert.equal(drawn, counts.figures);
  console.log(`export documents: ${JSON.stringify(counts)}`);
  assert.equal(counts.docs, 13 * 8);
  assert.ok(counts.figures > 0);
});

test("all 370 stored pictures in export markup (the gallery of the D5 gate and its counter-examples)", (t) => {
  const dir = path.join(qa, "schematics");
  if (!existsSync(dir) || !readdirSync(dir).length) return t.skip(`no stored schematics under ${dir}`);
  const out = path.join(qa, "export");
  mkdirSync(out, { recursive: true });
  let n = 0;
  for (const lang of LANGS)
    for (const theme of ["light", "dark"] as Theme[])
      for (const state of ["fix", "actual"] as DrawState[]) {
        const figs: ReturnType<typeof createElement>[] = [];
        n = 0;
        for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
          const [mid, team] = f.replace(".json", "").split(".");
          const st: StoredSchematics = JSON.parse(read(path.join(dir, f)));
          const tx = new Texts(lang, st.map!);
          const co = orderCallouts(callouts[st.map!] ?? []).map((c) => ({ u: c.u, v: c.v, text: tx.place(c.lane, c.region) }));
          for (const row of st.rows) {
            const scene = storedScene(lang, row, team, st.x_multiplier!, co, (e) => tx.agent(e));
            const draw = (w: number) => renderSchematic(scene, theme, w, state, { background: false, gate: true });
            const fig: ExportFigure = { key: `${row.round}:${row.principle}`, theme, map: null, desktop: draw(WIDTHS.desktop), mobile: draw(WIDTHS.mobile) };
            figs.push(createElement("div", { key: `${mid}.${team}.${n}`, className: "ta-gallery", "data-row": `${row.kind}.${mid.slice(0, 4)}.${team}.R${row.round}` },
              createElement(SchematicFigure, { fig })));
            n++;
          }
        }
        let html = exportDocument(lang, "gallery", renderToStaticMarkup(createElement("section", null, ...figs)), css);
        if (theme === "dark") html = html.replace('data-theme="light"', 'data-theme="dark"');
        writeFileSync(path.join(out, `gallery.${lang}.${theme}.${state}.html`), html);
      }
  console.log(`gallery: ${n} pictures per document, 8 documents`);
  assert.equal(n, 370);
});
