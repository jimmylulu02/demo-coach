import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Window } from "happy-dom";
import {
  renderExport,
  exportFilename,
  exportStyles,
  type ExportReportData,
} from "../src/export-render";
import { fixtures as sourceFixtures, combinedFixture } from "../src/preview";
import { evidenceClock, fmtUnit } from "../src/format";
import { text } from "../src/i18n";

// Use realistic high-entropy synthetic IDs; all-zero preview IDs can collide with
// harmless SVG precision digits under the mandatory eight-character scan.
const fixtures = structuredClone(sourceFixtures);
for (const m of fixtures)
  for (const p of m.players) {
    const h = createHash("sha256").update(p.account).digest("hex").slice(0, 32);
    p.account = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
const read = (path: string) => readFileSync(path, "utf8");
const css = exportStyles(
  read("../design/tokens.css"),
  read("src/styles.css"),
  read("src/export-print.css"),
  [500, 600].map(
    (w) =>
      `data:font/woff2;base64,${readFileSync(`src/assets/fonts/chakra-petch-latin-${w}-normal.woff2`).toString("base64")}`,
  ),
);
const assets = {
  css,
  portraits: {},
  icon: `data:image/png;base64,${readFileSync("src-tauri/icons/32x32.png").toString("base64")}`,
};
const samples = process.env.DC_EXPORT_SAMPLES;
const make = (
  lang: "en" | "zh-CN",
  index: number,
  rounds: boolean,
): ExportReportData => {
  const m = fixtures[index];
  const p = m.players.find((p) => p.is_me)!;
  return {
    lang,
    matches: [m],
    account: p.account,
    me: p.account,
    ranking: m.ranking[p.key],
    rounds,
    generatedAt: new Date("2026-11-03T12:00:00"),
    version: "0.1.0",
  };
};
function check(data: ExportReportData, name: string) {
  const html = renderExport(data, assets);
  assert.doesNotMatch(
    html,
    /<script\b|<button\b|<a\b|\{\{|data-trend-match|data-item-index|:hover|@import/i,
  );
  assert.match(html, /data-theme="light"/);
  assert.match(html, /@page\s*\{\s*size:\s*A4/);
  assert.match(html, /data:font\/woff2;base64,/);
  const dom = new Window();
  dom.document.write(html);
  const all = [...dom.document.querySelectorAll("[src], [href]")];
  assert.ok(
    all.every((e) =>
      /^(data:|#)/.test(e.getAttribute("src") ?? e.getAttribute("href") ?? ""),
    ),
  );
  assert.ok(
    dom.document.body.textContent.includes(text(data.lang, "settings.legal")),
  );
  for (const m of data.matches) {
    assert.ok(!html.includes(m.id), "no match identifier");
    assert.ok(!html.includes(m.match.match_id), "no full match UUID");
    for (const p of m.players)
      for (const form of [
        p.account.toLowerCase(),
        p.account.replaceAll("-", "").toLowerCase(),
      ]) {
        for (let i = 0; i + 8 <= form.length; i++)
          assert.ok(
            !html.toLowerCase().includes(form.slice(i, i + 8)),
            "account fragment canary",
          );
      }
  }
  assert.doesNotMatch(
    html,
    /(?:\/Users\/|\/home\/|file:\/\/|[a-z]:\\|\.vrf\b)/i,
  );
  for (const finding of data.ranking.ranked
    .filter((f) => f.kind !== "strength")
    .slice(0, 3)) {
    assert.ok(
      dom.document.body.textContent.includes(
        fmtUnit(finding.primary_metric, finding.value, data.lang),
      ),
    );
    assert.ok(
      dom.document.body.textContent.includes(
        fmtUnit(finding.primary_metric, finding.peer, data.lang),
      ),
    );
  }
  if (samples) {
    mkdirSync(samples, { recursive: true });
    writeFileSync(`${samples}/${name}.html`, html);
  }
  dom.happyDOM.abort();
  return html;
}
for (const lang of ["en", "zh-CN"] as const) {
  test(`${lang}: three full single reports, rounds on/off, and thirteen-match combined are offline, anonymous and use app formatting`, () => {
    for (let i = 0; i < 3; i++)
      for (const rounds of [false, true])
        check(
          make(lang, i, rounds),
          `single-${i}-${rounds ? "rounds" : "overview"}-${lang}`,
        );
    const data = {
      ...make(lang, 0, false),
      matches: fixtures,
      ranking: combinedFixture,
    };
    check(data, `combined-${lang}`);
    const other = fixtures[0].players.find((p) => !p.is_me)!;
    const selected = {
      ...make(lang, 0, true),
      account: other.account,
      me: undefined,
      ranking: fixtures[0].ranking[other.key],
    };
    check(selected, `other-player-${lang}`);
  });
}
test("unsupported map keeps results and omits tactical columns", () => {
  const data = make("en", 0, true);
  data.matches = [
    {
      ...data.matches[0],
      tactics: { ...data.matches[0].tactics, supported: false },
    },
  ];
  const html = check(data, "unsupported-en");
  assert.ok(!html.includes('class="patterns"'));
  assert.ok(html.includes("res ally") && html.includes("res enemy"));
});
test("ASCII filenames are stable and safe", () => {
  const data = make("en", 0, false);
  assert.match(
    exportFilename(data, "html"),
    /^demo-coach-[a-z0-9-]+-2026-11-03\.html$/,
  );
  assert.equal(
    exportFilename({ ...data, matches: fixtures }, "pdf"),
    "demo-coach-combined-13-matches-2026-11-03.pdf",
  );
});

test("provided trend points render as inline SVG and embedded build portraits stay local", () => {
  const data = {
    ...make("en", 0, false),
    matches: fixtures,
    ranking: structuredClone(combinedFixture),
  };
  const finding = data.ranking.ranked.find((f) => f.kind !== "strength")!;
  finding.trend = fixtures.slice(0, 3).map((m, i) => ({
    match_id: m.id,
    value: 30 + i * 5,
    peer: 40,
    n: 50 + i,
  }));
  const html = check(data, "trend-en");
  const dom = new Window();
  dom.document.write(html);
  assert.equal(dom.document.querySelectorAll(".trend svg rect").length, 3);
  assert.ok(
    dom.document.body.textContent.includes(
      fmtUnit(finding.primary_metric, finding.value, "en"),
    ),
  );
  dom.happyDOM.abort();
  const p = fixtures[0].players.find((p) => p.is_me)!;
  const portrait = renderExport(make("en", 0, false), {
    ...assets,
    portraits: { [p.agent_en]: assets.icon },
  });
  assert.ok(portrait.includes(`src="${assets.icon}"`));
  assert.ok(!portrait.includes('src="./generated/'));
});

test("a selected opponent retains the same team perspective and score as the visible single report", () => {
  const data = make("en", 0, false);
  const match = data.matches[0];
  const me = match.players.find((p) => p.account === data.account)!;
  const selected = match.players.find((p) => p.team !== me.team)!;
  const html = renderExport(
    {
      ...data,
      account: selected.account,
      ranking: match.ranking[selected.key],
    },
    assets,
  );
  const dom = new Window();
  dom.document.write(html);
  const score = `${match.match[me.team === "Blue" ? "blue_score" : "red_score"]} : ${match.match[me.team === "Blue" ? "red_score" : "blue_score"]}`;
  assert.ok(
    dom.document
      .querySelector(".export-header .muted")!
      .textContent.includes(score),
  );
  assert.ok(dom.document.querySelector(".export-player .tdot.enemy"));
  dom.happyDOM.abort();
});

// ---- TA-6 H: the AI report export (2.1 and the two legacy 2.0 samples) ----
test("TA-6 H: the ten 2.1 and two 2.0 reports export every card's text, escaped, with replay moments as text only", async () => {
  const { coachFixtures } = await import("../src/coach-fixtures");
  const { renderCoachExport } = await import("../src/export-render");
  const escape = (s: string) =>
    s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
  let moments = 0;
  for (const [id, sample] of Object.entries(coachFixtures)) {
    const report = structuredClone(sample.report) as typeof sample.report;
    report.summary = `<script>alert(1)</script> ${report.summary}`;
    const result = {
      ...sample,
      report,
      id,
      config: { language: sample.input.language, provider: "anthropic", model: "claude-sonnet-5-5" },
      replay_hashes: [],
      created_at: 1795032000,
      usage: {},
      repairs: [],
      save_failed: false,
    } as never;
    const html = renderCoachExport(result, assets);
    const lang = sample.input.language;
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/, id);
    // no controls and no links in a static document; folds open as sections
    assert.doesNotMatch(html, /<(button|script|details|a)\b/, id);
    assert.doesNotMatch(html, /href=/, id);
    // every AI text of every card is in the document
    const texts: string[] = [report.summary];
    if (report.contract === "2.1") {
      for (const issue of report.issues)
        texts.push(issue.title, ...issue.observed.split("\n"), issue.why, ...issue.steps, ...(issue.fix_you ? [issue.fix_you] : []));
      for (const s of report.strengths) texts.push(s.title, s.observed, s.why, ...s.keep, ...(s.you ? [s.you] : []));
      if (report.issues.length) for (const n of report.next_match) texts.push(n.text);
      // the 7.7 moments of the cards (issues with a round, strengths with a local replay) are plain text
      const expected =
        report.issues.filter((i) => i.replay.round != null).length +
        (sample.strength_replays as unknown[]).filter(Boolean).length;
      const found = html.split('data-coach="replay-text"').length - 1;
      assert.equal(found, expected, `${id} replay moments`);
      moments += found;
      assert.doesNotMatch(html, /data-coach="legacy"/, id);
    } else {
      for (const issue of report.issues) texts.push(issue.title, ...issue.observed.split("\n"), issue.fix_team);
      for (const n of report.next_match) texts.push(n.text);
      assert.match(html, new RegExp(escape(text(lang, "coach.legacy"))), id);
      assert.match(html, /data-coach="legacy"/, id);
    }
    for (const t of texts) assert.ok(html.includes(escape(t)), `${id}: ${t.slice(0, 40)}`);
    if (id === "09-zero-en") assert.match(html, /data-coach="no-local-issues"/);
    // the local-more line is text, never a link
    if (/data-coach="local-more"/.test(html))
      assert.doesNotMatch(html.split('data-coach="local-more"')[1].split("</p>")[0], /<a\b/, id);
    // nothing account-like: no UUID and no 32-hex key
    assert.doesNotMatch(html, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{32}\b/i, id);
  }
  assert.equal(moments, 37);
});

test("UI-R2: the app's screen-only chrome (direction B) never reaches an export", () => {
  const app = read("src/styles.css");
  assert.match(app, /screen-only:start/, "the app stylesheet marks its screen-only layer");
  assert.match(app, /screen-only:end/);
  // the export keeps everything outside the markers and nothing inside them
  assert.doesNotMatch(css, /screen-only/);
  assert.doesNotMatch(css, /--dc-focus-inset\)|--dc-accent-top\)|skewX\(-18deg\)/);
  assert.match(css, /\.btn\.primary \{ border: 0; background: var\(--dc-accent-strong\)/);
  // the 700 weight is screen-only too: an export embeds 500 and 600
  assert.doesNotMatch(css, /latin-700/);
});
