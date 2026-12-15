// TA-4 (handoff/TA-4-local-assessment-ui.md): the report pages over the assessment the App computes. The data comes
// from the real path: the preview's stand-in for the native `team_assessment` command (fixtures/assessment-input.json,
// the native answers of the 13 local matches) built by teamwork-build.ts. Covers revision 1 (the AI coach as the third
// tab, "做得很好", the 2-5 picker, card-title names, part B "我自己") and the phase 2 fixes (`?player=` of an unticked
// player, the AI tab's saved list heading, grey-line names).
import "./system-zh"; // P6-1d: static renders without saved settings start in Chinese (pins the system language)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { HashRouter, MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { Window } from "happy-dom";
import { readFileSync as readAsset } from "node:fs";
import { registerHooks } from "node:module";
// pages.tsx reaches export.tsx, which imports assets the Vite way: a stylesheet / svg ?raw is its text, a font /
// image ?inline a data URL (not read here). Give Node the same.
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readAsset(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    return next(url, context);
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, {
  window,
  document: window.document,
  HTMLElement: window.HTMLElement,
  localStorage: window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { Provider, useApp } = await import("../src/state");
const preview = await import("../src/preview");
const { fixtures } = preview;
const { Report, Tabs, MergedPicker, pickState, PICK_MIN, PICK_MAX } = await import("../src/pages");
const { Rounds } = await import("../src/rounds");
const { MeSection, keyRounds, whose } = await import("../src/me-part");
const { AssessmentSection, didWell } = await import("../src/teamwork-assessment");
const { buildMatch, killEvents, mergedSection, cardTitle } = await import("../src/teamwork-build");
const { text } = await import("../src/i18n");
const { parseLink, encodeLink } = await import("../src/round-link");
import type { MatchFixture } from "../src/types";
import type { Section } from "../src/teamwork-build";

const recorder = (m: MatchFixture) => m.players.find((p) => p.is_me)!;
const byStem = (stem: string) => fixtures.find((m) => m.id.slice(0, 8) === stem)!;
const LANGS = ["zh-CN", "en"] as const;

/** The App's assessment of one match, the way the report loads it (minus the cache). */
async function assessed(m: MatchFixture) {
  const answer = await preview.teamAssessment([{ match_id: m.id, anchor_team: null }]);
  return buildMatch(answer, m.id, killEvents(m.tactics), m.match.rounds_played);
}
const all = new Map(await Promise.all(fixtures.map(async (m) => [m.id, await assessed(m)] as const)));
const sectionOf = (stem: string, team: "Red" | "Blue") => all.get(byStem(stem).id)!.sections[team];
const merged: Section[] = [];
{
  const sets = JSON.parse(readFileSync(new URL("./ta4_merged_sets.json", import.meta.url), "utf8")).phase1;
  for (const ids of Object.values(sets) as string[][]) {
    const picks = ids.map((id) => {
      const m = fixtures.find((f) => f.id === id)!;
      return { match_id: id, anchor_team: recorder(m).team as "Red" | "Blue" };
    });
    const answer = await preview.teamAssessment(picks);
    merged.push(mergedSection(answer.views[0], answer.matches));
  }
}

function WithMatches({ matches, children }: { matches: MatchFixture[]; children?: any }) {
  const { ready, matches: have, setMatches } = useApp();
  useEffect(() => {
    if (ready) setMatches(matches);
  }, [ready]);
  return have.length ? children : null;
}

/** Live render with the settings a user of the recorder's account would have. */
async function live(
  child: any,
  opts: { lang?: string; me?: string; selected?: Record<string, string[]>; url?: string; matches?: MatchFixture[] } = {},
) {
  window.localStorage.setItem(
    "demo-coach-settings",
    JSON.stringify({ lang: opts.lang ?? "zh-CN", me: opts.me, selected: opts.selected ?? {}, imported: [] }),
  );
  // Node has no preview data in the model (import.meta.env is Vite's): put the imported matches in, and render the
  // page only once they are there, as it would be in the App.
  if (opts.matches) child = createElement(WithMatches, { matches: opts.matches }, child);
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [opts.url ?? "/"] },
        createElement(Provider, null, child),
      ),
    );
  });
  // Settings load in an effect; let it settle.
  await act(async () => new Promise((r) => setTimeout(r, 20)));
  return { host: host as unknown as HTMLElement, done: () => act(async () => root.unmount()) };
}

test("the data path: 13 matches, both teams, part B of every player, three merged sets", async () => {
  assert.equal(all.size, 13);
  let players = 0;
  for (const m of fixtures) {
    const a = all.get(m.id)!;
    for (const team of ["Red", "Blue"] as const) assert.ok(a.sections[team], `${m.id.slice(0, 8)} ${team}`);
    for (const p of m.players) {
      const d = a.me[p.key];
      assert.ok(d, `${m.id.slice(0, 8)} ${p.key}`);
      assert.equal(d.focus, p.is_me, "the focus is the recorder (the local account)");
      assert.ok(d.key.every((k) => k.r >= 1 && k.r <= m.match.rounds_played));
      players++;
    }
  }
  assert.equal(players, 130);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((s) => s.merged!.length), [2, 3, 5]);
  // The preview answers only what it holds; the native App computes any set.
  await assert.rejects(
    preview.teamAssessment(fixtures.slice(0, 2).map((m) => ({ match_id: m.id, anchor_team: "Red" as const }))),
    /assessment_ui\.preview_missing/,
  );
});

test("third tab: overview / rounds / AI coach; the ai tab is the coach page fixed to the match", async () => {
  const tabs = renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(Provider, null, createElement(Tabs, { tab: "ai", base: "/match/x/report" }))),
  );
  assert.deepEqual([...tabs.matchAll(/href="\/match\/x\/report\/(\w+)"/g)].map((x) => x[1]), ["overview", "rounds", "ai"]);
  assert.match(tabs, /aria-selected="true"[^>]*href="\/match\/x\/report\/ai"|href="\/match\/x\/report\/ai"[^>]*aria-selected="true"/);
  const combined = renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(Provider, null, createElement(Tabs, { tab: "overview", base: "/combined", combined: true }))),
  );
  assert.equal([...combined.matchAll(/class="tab"/g)].length, 1);

  const m = byStem("03a473ff");
  const me = recorder(m);
  for (const account of [me.account, undefined, "not-in-this-match"]) {
    const { host, done } = await live(createElement(Report, { m, tab: "ai" }), {
      me: account,
      selected: account === me.account ? {} : { [m.id]: [m.players[0].key] },
    });
    try {
      const page = host.querySelector(".coach-page.coach-in-report");
      assert.ok(page, "the coach page is the tab body");
      assert.equal(page!.getAttribute("data-only"), m.id);
      assert.equal(host.querySelector(".coach-page h1"), null, "no second page title inside the report");
      assert.equal(host.querySelector(".coach-entry"), null, "the old coach link card is gone from the match report");
      assert.equal(host.querySelector('.tab[aria-selected="true"]')?.textContent, text("zh-CN", "report.tab_ai"));
      // TA-6 D: the tab lists the saved reports containing this match first ("包含这场的报告"), then the rest.
      assert.equal(host.querySelector(".coach-saved h2")?.textContent, text("zh-CN", "coach.saved_this_match"));
      // TA-6 proto rev 1: the list comes first, the picker sits behind the round "+" button
      assert.equal(page!.getAttribute("data-view"), "list");
      assert.ok(host.querySelector('.coach-new-btn[data-coach="new"]'), "the new-report header button");
      assert.equal(host.querySelector(".coach-match"), null, "no picker before +");
    } finally {
      await done();
    }
  }
  // The match is ticked from the first render on: the initial selection reads `only`, not the report's query.
  const coach = readFileSync(new URL("../src/coach.tsx", import.meta.url), "utf8");
  const init = coach.slice(coach.indexOf("const [selection, setSelection] = useState(() => ({"));
  assert.match(init.slice(0, 200), /ids: new URLSearchParams\(query\)\.getAll\("match"\)/);
  assert.match(coach, /const query = only\s*\?\s*new URLSearchParams\(\[\["match", only\]\]\)/);
  // The old redirect of /match/<m>/report/ai to overview is gone; the combined report still has no ai tab.
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const matchRoute = app.slice(app.indexOf("function MatchRoute"), app.indexOf("function CombinedRoute"));
  assert.doesNotMatch(matchRoute, /"ai"/);
  assert.match(app.slice(app.indexOf("function CombinedRoute")), /tab === "ai"\) return <Navigate replace to="\/combined\/overview"/);
  // Phase 2: the prototype page and its sidebar entry are gone.
  assert.doesNotMatch(app, /proto\/ta4|PrototypeHub|ta4-proto/);
});

test("?player=: a valid unticked player is shown, an unknown one falls back to the default", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const enemy = m.players.find((p) => p.team !== me.team)!;
  const chips = (host: HTMLElement) =>
    [...host.querySelectorAll(".players .pchip")].map((b) => ({
      pressed: b.getAttribute("aria-pressed") === "true",
      text: b.textContent ?? "",
    }));
  const base = `/match/${m.id}/report/overview`;
  // Only the recorder is ticked (the default selection); the link names a player of the other team.
  {
    const { host, done } = await live(createElement(Report, { m, tab: "overview" }), {
      me: me.account,
      url: `${base}?player=${encodeURIComponent(enemy.key)}`,
    });
    try {
      const c = chips(host);
      assert.equal(c.length, 2, "the asked player is added to the shown players");
      assert.equal(c.filter((x) => x.pressed).length, 1);
      assert.ok(!c.find((x) => x.pressed)!.text.includes("★"), "the pressed chip is the asked player, not ★ me");
      const tab = host.querySelector('a.tab[href*="/report/rounds"]')!.getAttribute("href")!;
      assert.ok(tab.endsWith(`?player=${encodeURIComponent(enemy.key)}`), "the tabs keep the asked player");
    } finally {
      await done();
    }
  }
  // An unknown key: the first ticked player, no error, no extra chip.
  for (const bad of ["nope", "", "%00"]) {
    const { host, done } = await live(createElement(Report, { m, tab: "overview" }), {
      me: me.account,
      url: `${base}?player=${bad}`,
    });
    try {
      const c = chips(host);
      assert.equal(c.length, 1, `${bad}: only the ticked player`);
      assert.equal(c[0].pressed, true);
      assert.ok(c[0].text.includes("★"));
      assert.equal(host.querySelector(".banner.error, .error"), null);
    } finally {
      await done();
    }
  }
});

test("做得很好: shown only when nothing is to fix and something was judged", () => {
  const well = sectionOf("bfd96ba4", "Blue");
  assert.equal(didWell(well), true, "bfd96ba4 Blue: no bad card or row, one good card");
  assert.equal(didWell(sectionOf("03a473ff", "Red")), false, "has cards to fix");
  assert.equal(didWell({ ...well, items: [] }), false, "every principle too few / n.a.");
  assert.equal(didWell({ ...well, status: "unsupported_map" }), false, "the one-line unsupported reason");
  // A bad trend line alone (整场规律) is not a 要改的 card or row.
  const trendOnly = { ...well, items: well.items.map((i) => ({ ...i, verdict: "bad" as const, place: "trend" as const })) };
  assert.equal(didWell(trendOnly), true);
  // Every section of the 13 matches agrees with the rule as written.
  for (const [mid, a] of all)
    for (const [team, sec] of Object.entries(a.sections)) {
      const bad = sec.items.some((i) => i.verdict === "bad" && ["card", "list", "list_hidden"].includes(i.place));
      assert.equal(didWell(sec), sec.status === "ok" && !bad && sec.items.length > 0, `${mid} ${team}`);
    }
  const render = (section: any) =>
    renderToStaticMarkup(
      createElement(Provider, null, createElement(AssessmentSection, { section, onCite: () => {}, onReplay: () => {} })),
    );
  const html = render(well);
  const line = text("zh-CN", "teamwork:assessment.all_good");
  assert.ok(html.includes(line));
  assert.ok(html.indexOf(line) < html.indexOf(text("zh-CN", "teamwork:assessment.section.good")), "above 做得好的");
  assert.ok(!render({ ...well, items: [] }).includes(line));
  assert.ok(!render(sectionOf("03a473ff", "Red")).includes(line));
  // The merged report says "这几场".
  const goodOnly = { ...merged[0], items: merged[0].items.filter((i) => i.verdict === "good") };
  assert.ok(render(goodOnly).includes(text("zh-CN", "teamwork:assessment.all_good_merged")));
  // While the App computes it / when it fails: one line, no cards.
  const loading = renderToStaticMarkup(
    createElement(Provider, null, createElement(AssessmentSection, { section: undefined, onCite: () => {}, onReplay: () => {} })),
  );
  assert.ok(loading.includes(text("zh-CN", "assessment_ui.loading")));
  const failed = renderToStaticMarkup(
    createElement(Provider, null, createElement(AssessmentSection, { section: undefined, failed: true, onCite: () => {}, onReplay: () => {} })),
  );
  assert.ok(failed.includes(text("zh-CN", "assessment_ui.failed")));
});

test("综合报告 picker: 2-5 ticked builds the merged report; fewer or more explains why", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(pickState), ["few", "few", "ok", "ok", "ok", "ok", "many"]);
  assert.equal(PICK_MIN, 2);
  assert.equal(PICK_MAX, 5);
  const me = recorder(fixtures[0]).account;
  const options = fixtures.filter((m) => m.players.some((p) => p.account === me));
  assert.ok(options.length >= 6, "the recorder plays every local match");
  const { host, done } = await live(createElement(MergedPicker, { options }), { me });
  try {
    const boxes = [...host.querySelectorAll<HTMLInputElement>(".ta-picks input")];
    assert.equal(boxes.length, options.length);
    // Newest first.
    const order = boxes.map((b) => b.getAttribute("data-match"));
    const want = [...options].sort((a, b) => b.match.started_at.localeCompare(a.match.started_at)).map((m) => m.id);
    assert.deepEqual(order, want);
    const go = () => host.querySelector<HTMLButtonElement>(".ta-pick-foot .btn")!;
    const state = () => host.querySelector(".ta-pick-foot [data-pick]")!.getAttribute("data-pick");
    assert.equal(go().disabled, true);
    for (let n = 1; n <= 6; n++) {
      await act(async () => boxes[n - 1].click());
      assert.equal(state(), pickState(n), `${n} ticked`);
      assert.equal(go().disabled, !(n >= 2 && n <= 5), `${n} ticked: button`);
    }
    assert.ok(host.textContent!.includes(text("zh-CN", "combined.pick_many", { n: 6, k: 1 })));
  } finally {
    await done();
  }
});

test("name consistency: list rows, trend lines and the 样本太少 / 不适用 lines name the card titles", () => {
  const sections = [...[...all.values()].flatMap((a) => Object.values(a.sections)), ...merged];
  let rows = 0;
  let grey = 0;
  for (const sec of sections)
    for (const lang of LANGS) {
      for (const it of sec.items) {
        for (const [, key, params] of it.line?.[lang] ?? []) {
          if (!/\.(list|trend)$/.test(key)) continue;
          const title = text(lang, `teamwork:assessment.p.${it.principle}.${it.verdict}.title`);
          assert.equal(params.short, title, `${it.principle} ${it.verdict} ${lang}`);
          rows++;
        }
        for (const [, key, params] of it.card[lang])
          if (key === "assessment.next")
            assert.ok(principles().some((pid) => cardTitle(lang, pid) === params.short), `next names a card title: ${params.short}`);
      }
      // Phase 2 fix: the grey lines list card titles too, nothing else between the separators.
      const titles = principles()
        .map((pid) => cardTitle(lang, pid))
        .sort((a, b) => b.length - a.length);
      for (const kind of ["thin", "na"] as const)
        for (const [, key, params] of sec.lines[kind]?.[lang] ?? []) {
          assert.equal(key, `assessment.${kind}_line`);
          let rest = String(params.list);
          for (const title of titles) rest = rest.split(title).join("");
          assert.match(rest, lang === "en" ? /^(, |,? and |\s)*$/ : /^(、|和|\s)*$/, `${kind} ${lang}: ${params.list}`);
          grey++;
        }
    }
  assert.ok(rows > 100, `${rows} rows checked`);
  assert.ok(grey > 20, `${grey} grey lines checked`);
  for (const lang of LANGS)
    for (const pid of principles()) assert.ok(cardTitle(lang, pid).length > 0, `${pid} ${lang}: a card title`);
});
function principles() {
  return Object.keys(JSON.parse(readFileSync(new URL("../../i18n/teamwork.zh-CN.json", import.meta.url), "utf8")).assessment.p);
}

test("part B 我自己: the ★ me player, with cards' part, coordination and key rounds", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const assessment = all.get(m.id)!;
  const data = assessment.me[me.key];
  assert.equal(data.focus, true);
  assert.ok(data.key.some((k) => k.kind === "clutch"), "03a473ff: the recorder has clutches");
  const { host, done } = await live(
    createElement(MeSection, { m, player: me, assessment, onMark: () => {}, onReplay: () => {} }),
    { me: me.account },
  );
  try {
    const sec = host.querySelector(".me-part")!;
    assert.equal(sec.getAttribute("data-whose"), "me");
    assert.ok(sec.querySelector("h3")!.textContent!.includes("★"));
    assert.ok(sec.querySelectorAll(".me-card").length > 0, "the cards' 你的部分 lines");
    assert.equal(sec.querySelectorAll(".me-coord li").length, 5);
    const keys = [...sec.querySelectorAll(".me-key")];
    assert.equal(keys.length, data.key.length);
    const clutch = sec.querySelector('.me-key[data-kind="clutch"]')!;
    const link = parseLink(clutch.querySelector('a[data-action="review"]')!.getAttribute("data-link")!);
    assert.equal(link.p, undefined, "a key round has no principle");
    assert.match(link.a!, /^clutch:/);
    assert.equal(link.team, me.team);
    assert.doesNotMatch(sec.innerHTML, /\{\{|00000000-/);
  } finally {
    await done();
  }
  // While the App computes it: one line.
  {
    const { host, done } = await live(
      createElement(MeSection, { m, player: me, assessment: undefined, onMark: () => {}, onReplay: () => {} }),
      { me: me.account },
    );
    try {
      assert.equal(host.querySelector(".me-part")!.getAttribute("data-status"), "loading");
    } finally {
      await done();
    }
  }
  // The rounds page: ?part=me opens part B and marks the key rounds ◆ in the strip.
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [`/match/${m.id}/report/rounds?part=me`] },
      createElement(Provider, null, createElement(Rounds, { m, ally: me.team, player: me, assessment })),
    ),
  );
  assert.ok(html.includes('data-part="me"'));
  assert.equal(html.includes('class="ta-anchor"'), false, "part A is hidden");
  const marked = [...html.matchAll(/class="rchip [a-z]+ mine"/g)].length;
  assert.equal(marked, keyRounds(data).length);
});

test("part B follows a player of the other team: no ★, says whose part, no ★-me-only slot", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const assessment = all.get(m.id)!;
  const enemy = m.players.find((p) => p.team !== me.team)!;
  assert.equal(whose(enemy, me), "enemy");
  assert.equal(assessment.me[enemy.key].focus, false);
  for (const lang of LANGS) {
    const { host, done } = await live(
      createElement(MeSection, { m, player: enemy, assessment, onMark: () => {}, onReplay: () => {} }),
      { me: me.account, lang },
    );
    try {
      const sec = host.querySelector(".me-part")!;
      assert.equal(sec.getAttribute("data-whose"), "enemy");
      const title = sec.querySelector("h3")!.textContent!;
      assert.ok(!title.includes("★"));
      assert.equal(
        title,
        text(lang, "assessment_ui.me.title_enemy", { agent: lang === "en" ? enemy.agent_en : enemy.agent_zh }),
      );
      assert.ok(sec.querySelector('[data-line="cards-none"]'), "the cards' 你的部分 is only for the player marked ★ me");
      for (const a of sec.querySelectorAll('a[data-action="review"]'))
        assert.equal(parseLink(a.getAttribute("data-link")!).team, enemy.team, "the link opens that player's team view");
    } finally {
      await done();
    }
  }
});

test("lead round (R5 of TEAM_ASSESSMENT): 03a473ff Blue retake — main buttons on R9, text and chips in time order", async () => {
  const sec = sectionOf("03a473ff", "Blue");
  const item = sec.items.find((i) => i.principle === "retake_together")!;
  assert.ok(item, "the retake card");
  assert.equal(item.place, "list", "a 也没做到 row; expanded it is the full card");
  assert.deepEqual(item.cited, [5, 9, 12]);
  assert.equal(item.lead, 9, "only R9 has a schematic (position)");
  for (const lang of LANGS) {
    const { host, done } = await live(
      createElement(AssessmentSection, { section: sec, onCite: () => {}, onReplay: () => {} }),
      { lang },
    );
    try {
      await act(async () => host.querySelector<HTMLButtonElement>('.ta-chip[data-principle="retake_together"]')!.click());
      const card = host.querySelector('.ta-card[data-principle="retake_together"]')!;
      assert.ok(card, `${lang}: the retake card`);
      const link = parseLink(card.querySelector('a[data-action="review"]')!.getAttribute("data-link")!);
      assert.equal(link.r, 9);
      assert.equal(link.p, "retake_together");
      const replay = card.querySelector('[data-action="replay"]')!.textContent!;
      assert.ok(replay.includes(text(lang, "assessment_ui.round", { r: 9 })), `${lang}: ${replay}`);
      const chips = [...card.querySelectorAll(".ta-cite")];
      assert.deepEqual(chips.map((c) => c.getAttribute("data-round")), ["5", "9", "12"]);
      assert.deepEqual(chips.map((c) => c.classList.contains("lead")), [false, true, false]);
      // The card's round sentences ("发生了什么") stay in time order (R5, R9, R12), not moved to the lead.
      const more = card.querySelector<HTMLButtonElement>(".ta-more");
      if (more) await act(async () => more.click());
      const rounds = [...card.querySelectorAll(".ta-rounds li")].map((li) => li.getAttribute("data-round"));
      assert.deepEqual(rounds, ["5", "9", "12"], lang);
    } finally {
      await done();
    }
  }
});

test("unsupported map / duplicate agent: one plain line, no cards, no buttons (Part 6)", () => {
  for (const status of ["unsupported_map", "duplicate_agent"] as const)
    for (const lang of LANGS) {
      const sec: Section = { status, names: { "zh-CN": {}, en: {} }, items: [], lines: {} };
      const html = renderToStaticMarkup(
        createElement(Provider, null, createElement(AssessmentSection, { section: sec, onCite: () => {}, onReplay: () => {} })),
      );
      assert.ok(html.includes(`data-status="${status}"`));
      assert.ok(html.includes(text("zh-CN", `teamwork:assessment.${status}`)));
      assert.doesNotMatch(html, /ta-card|data-action|aria-expanded/);
      void lang;
    }
});

test("fix 1 block 1: with nobody ticked, the AI tab and a round-review link open without the scoreboard gate", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const enemyTeam = me.team === "Red" ? "Blue" : "Red";
  const firstOf = (team: string) => m.players.find((p) => p.team === team)!;
  const none = { [m.id]: [] as string[] };
  const shown = (host: HTMLElement) => ({
    scoreboard: host.querySelector(".sticky-foot") !== null,
    chips: [...host.querySelectorAll(".players .pchip")].map((b) => ({
      pressed: b.getAttribute("aria-pressed") === "true",
      text: b.textContent ?? "",
    })),
    tabs: host.querySelector('a.tab[href*="/report/rounds"]')?.getAttribute("href") ?? "",
  });
  // The AI tab, opened directly: "me" unset → the match's first player; "me" set but unticked → ★ me.
  for (const [account, want] of [
    [undefined, m.players[0]],
    [me.account, me],
  ] as const) {
    const { host, done } = await live(createElement(Report, { m, tab: "ai" }), {
      me: account,
      selected: none,
      matches: [m],
      // TA-6 proto rev 1: the AI tab lists the saved reports first; "+" opens the picker (`?new=1`)
      url: `/match/${m.id}/report/ai?new=1`,
    });
    try {
      const s = shown(host);
      assert.equal(s.scoreboard, false, "not the scoreboard");
      assert.ok(host.querySelector(".coach-page.coach-in-report"), "the AI coach is the tab body");
      assert.equal(s.chips.length, 1);
      assert.equal(s.chips[0].pressed, true);
      assert.ok(s.tabs.endsWith(`?player=${encodeURIComponent(want.key)}`), `${account ?? "unset"}: ${s.tabs}`);
      assert.equal(s.chips[0].text.includes("★"), account !== undefined);
      // The match is ticked in the coach picker.
      assert.equal(host.querySelector(".coach-match")?.getAttribute("data-checked"), "true");
    } finally {
      await done();
    }
  }
  // A key-round "回合复盘里看" link (no player, no principle), opened directly with "me" unset: the first player of
  // the link's team; the way back to the rounds tab keeps that player.
  const clutch = all.get(m.id)!.me[me.key].key.find((k) => k.kind === "clutch")!;
  for (const [team, account, want] of [
    [enemyTeam, undefined, firstOf(enemyTeam)],
    [me.team, undefined, firstOf(me.team)],
    [enemyTeam, me.account, me],
  ] as const) {
    const route = encodeLink({ m: m.id, team: team as "Red" | "Blue", r: clutch.r, a: clutch.a! });
    const { host, done } = await live(createElement(Report, { m, tab: "review" }), {
      me: account,
      selected: none,
      url: route,
    });
    try {
      const s = shown(host);
      assert.equal(s.scoreboard, false, `${team} ${account ?? "unset"}: not the scoreboard`);
      assert.equal(host.querySelector(".ta-review")?.getAttribute("data-link-ok"), "true");
      assert.ok(s.tabs.endsWith(`?player=${encodeURIComponent(want.key)}`), `${team} ${account ?? "unset"}: ${s.tabs}`);
      const back = host.querySelector(".ta-review a.btn")!.getAttribute("href")!;
      assert.ok(back.endsWith(`&player=${encodeURIComponent(want.key)}`), back);
    } finally {
      await done();
    }
  }
  // Still the gate on the overview and rounds tabs without a player: nothing to show there.
  {
    const { host, done } = await live(createElement(Report, { m, tab: "overview" }), { selected: none });
    try {
      assert.equal(shown(host).scoreboard, true);
    } finally {
      await done();
    }
  }
});

test("fix 1 block 1: the real click — part B's key-round link through a hash router, nobody ticked", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const assessment = all.get(m.id)!;
  window.localStorage.setItem("demo-coach-settings", JSON.stringify({ lang: "zh-CN", selected: { [m.id]: [] }, imported: [] }));
  // The App's report route (App.tsx MatchRoute) over the same Report; part B renders with the App's assessment.
  function ReportRoute() {
    const { tab } = useParams();
    return createElement(Report, { m, tab: tab ?? "overview" });
  }
  const tree = createElement(
    Provider,
    null,
    createElement(
      HashRouter,
      null,
      createElement(
        Routes,
        null,
        createElement(Route, {
          path: "/me",
          element: createElement(MeSection, { m, player: me, assessment, onMark: () => {}, onReplay: () => {} }),
        }),
        createElement(Route, { path: "/match/:id/report/:tab?", element: createElement(ReportRoute) }),
      ),
    ),
  );
  window.location.hash = "#/me";
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const until = async (what: string, ok: () => boolean) => {
    for (let i = 0; i < 50 && !ok(); i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
    assert.ok(ok(), what);
  };
  try {
    await act(async () => root.render(tree));
    const anchor = () => host.querySelector('.me-key[data-kind="clutch"] a[data-action="review"]') as HTMLElement | null;
    await until("part B with its key rounds", () => anchor() !== null);
    assert.ok(!anchor()!.getAttribute("href")!.includes("player="), "the key-round link names no player");
    // A browser fires popstate on a fragment navigation (the router listens to it); happy-dom only changes the URL.
    const before = window.location.hash;
    await act(async () => anchor()!.click());
    assert.notEqual(window.location.hash, before, "the click followed the link");
    await act(async () => void window.dispatchEvent(new window.PopStateEvent("popstate")));
    await until("the round review", () => host.querySelector(".ta-review") !== null);
    assert.ok(window.location.hash.startsWith(`#/match/${m.id}/report/review?`), window.location.hash);
    assert.equal(host.querySelector(".sticky-foot"), null, "not the scoreboard");
    assert.equal(host.querySelector(".ta-review")!.getAttribute("data-link-ok"), "true");
    const first = m.players.find((p) => p.team === me.team)!;
    const tab = host.querySelector('a.tab[href*="/report/rounds"]')!.getAttribute("href")!;
    assert.ok(tab.endsWith(`?player=${encodeURIComponent(first.key)}`), `the first player of the link's team: ${tab}`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.location.hash = "";
  }
});

test("fix 1 (Sol suggestion): the AI tab shows this match ticked from its first render, never unticked first", async () => {
  const m = byStem("03a473ff");
  const me = recorder(m);
  const MO = (window as any).MutationObserver;
  for (const account of [me.account, undefined]) {
    const seen: string[] = [];
    const observer = new MO((records: any[]) => {
      for (const r of records) {
        if (r.type === "attributes" && r.attributeName === "data-checked") seen.push(`${r.oldValue}→`);
        for (const n of r.addedNodes ?? [])
          for (const li of n.querySelectorAll ? [n, ...n.querySelectorAll(".coach-match")] : [])
            if (li.classList?.contains("coach-match")) seen.push(`+${li.getAttribute("data-checked")}`);
      }
    });
    observer.observe(window.document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ["data-checked"],
    });
    const { host, done } = await live(createElement(Report, { m, tab: "ai" }), {
      me: account,
      matches: [m],
      selected: { [m.id]: [me.key] },
      // TA-6 proto rev 1: the picker behind "+" (`?new=1`) has this match pre-ticked from its first render
      url: `/match/${m.id}/report/ai?new=1`,
    });
    try {
      await new Promise((r) => setTimeout(r, 0));
      observer.disconnect();
      assert.equal(host.querySelector(".coach-match")?.getAttribute("data-checked"), "true");
      assert.ok(seen.length > 0, "the row was observed");
      assert.ok(!seen.includes("+false") && !seen.includes("false→"), `${account ?? "unset"}: ${seen.join(" ")}`);
    } finally {
      observer.disconnect();
      await done();
    }
  }
});
