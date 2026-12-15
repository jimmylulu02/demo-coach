// TA-4: the assessment copy goes through t() with the frozen rules (English count nouns, Chinese spacing), and the
// App's own assessment (teamwork-build.ts over the preview's `team_assessment` answers) emits the spec's links
// (docs/NAV_EXPORT_SPEC.md 1.2).
import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { countNouns, text, zhSpace } from "../src/i18n";
import { encodeLink, parseLink, type RoundLink } from "../src/round-link";
import { fixtures, teamAssessment } from "../src/preview";
import { buildMatch, killEvents, mergedSection } from "../src/teamwork-build";

const single = Object.fromEntries(
  await Promise.all(
    fixtures.map(async (m) => {
      const answer = await teamAssessment([{ match_id: m.id, anchor_team: null }]);
      return [m.id.slice(0, 8), buildMatch(answer, m.id, killEvents(m.tactics), m.match.rounds_played)] as const;
    }),
  ),
);

test("English count nouns: singular only when that count is 1 (TA-3f TA4_COUNT_KEYS)", () => {
  const part = "teamwork:assessment.p.entry_trade_spacing.bad.part";
  assert.match(
    text("en", part, { deaths: 1, traded: 1, first_entry: 1 }),
    /^You died 1 time on attack, traded within 3 s 1 time, and went in first 1 time\./,
  );
  assert.match(
    text("en", part, { deaths: 4, traded: 0, first_entry: 2 }),
    /^You died 4 times on attack, traded within 3 s 0 times, and went in first 2 times\./,
  );
  assert.match(
    text("en", "teamwork:assessment.p.entry_trade_spacing.bad.what2", { not_done: 1, of: 3, deaths: 1, traded: 0 }),
    /We died 1 time on attack/,
  );
  assert.equal(
    text("en", "teamwork:assessment.p.def_rotate_on_signals.bad.part", { left: 1, left_bad: 0 }),
    "You left early 1 time, 0 of them before the signs were there.",
  );
  // Only a noun right after a placeholder changes.
  assert.equal(countNouns("{{n}} times, other times", { n: 1 }), "{{n}} time, other times");
});

test("Chinese spacing inside t(): CJK closed up, one space around Latin and digits", () => {
  assert.equal(zhSpace("第 13 回合 进 A，  记到 了"), "第 13 回合进 A，记到了");
  assert.equal(zhSpace("测试样本里245次"), "测试样本里 245 次");
  const out = text("zh-CN", "teamwork:assessment.p.entry_trade_spacing.bad.part", {
    deaths: 3,
    traded: 0,
    first_entry: 1,
  });
  assert.doesNotMatch(out, /[一-鿿] +[一-鿿]/);
  assert.doesNotMatch(out, /[一-鿿][0-9]|[0-9][一-鿿]/);
  // Older ui text keeps its own separators.
  assert.match(text("zh-CN", "replay.keys"), /空格 /);
});

test("the trade card (03a473ff Blue) emits the spec's link, not the round default", () => {
  const item = single["03a473ff"].sections.Blue.items.find((i) => i.principle === "entry_trade_spacing")!;
  assert.equal(item.place, "card");
  assert.equal(item.lead, 13);
  const l = item.links!["13"];
  const link: RoundLink = { m: l.m, team: l.team, r: l.r, p: l.p, a: l.a };
  assert.equal(
    encodeLink(link),
    `/match/${l.m}/report/review?v=1&team=Blue&r=13&p=entry_trade_spacing&a=kill%3A98`,
  );
  assert.ok(l.m.startsWith("03a473ff"), "the full match id");
  assert.deepEqual(parseLink(encodeLink(link)), link);
  // Every bad item's links parse back; good items carry none.
  let links = 0;
  for (const [mid, a] of Object.entries(single))
    for (const sec of Object.values(a.sections))
      for (const it of sec.items) {
        const got = Object.values(it.links ?? {});
        if (it.verdict !== "bad") assert.equal(got.length, 0, `${mid} ${it.principle}`);
        for (const x of got) {
          const back: RoundLink = { m: x.m, team: x.team as RoundLink["team"], r: x.r, p: x.p };
          if (x.a) back.a = x.a;
          if (x.sub) back.sub = x.sub;
          assert.deepEqual(parseLink(encodeLink(back)), back);
          links++;
        }
      }
  assert.ok(links > 50, `${links} links`);
});

test("merged links carry the alias's own match and team; key-round links have no principle", async () => {
  const sets = JSON.parse(readFileSync(new URL("./ta4_merged_sets.json", import.meta.url), "utf8")).phase1;
  const ids: string[] = sets.three;
  const picks = ids.map((id) => {
    const m = fixtures.find((f) => f.id === id)!;
    return { match_id: id, anchor_team: m.players.find((p) => p.is_me)!.team as "Red" | "Blue" };
  });
  const answer = await teamAssessment(picks);
  const sec = mergedSection(answer.views[0], answer.matches);
  assert.deepEqual(sec.merged!.map(([a, id]) => [a, id]), ids.map((id, i) => [`M${i + 1}`, id]));
  const alias = Object.fromEntries(sec.merged!.map(([a, id, team]) => [a, { id, team }]));
  let n = 0;
  for (const it of sec.items)
    for (const [k, x] of Object.entries(it.links ?? {})) {
      const [a, r] = k.split(":");
      assert.equal(x.m, alias[a].id, `${it.principle} ${k}: the alias's match`);
      assert.equal(x.team, alias[a].team);
      assert.equal(x.r, Number(r));
      n++;
    }
  assert.ok(n > 0, "the merged set has linked rounds");
  // Part B key rounds: the page links each to its round and anchor, never a principle (assessment-pages.test.ts
  // checks the rendered link); here every anchor is one the spec accepts.
  let keys = 0;
  for (const a of Object.values(single))
    for (const me of Object.values(a.me))
      for (const k of me.key) {
        const link: RoundLink = { m: "03a473ff-0000", team: me.team, r: k.r };
        if (k.a) link.a = k.a;
        assert.deepEqual(parseLink(encodeLink(link)), link, `${k.kind} ${k.a}`);
        keys++;
      }
  assert.ok(keys > 100, `${keys} key-round links`);
});

test("fix 1 copy: Neon's two blocks and the accepted suggestions S1-S11", async () => {
  const { keySentence } = await import("../src/me-part");
  const zh = (k: string, v: Record<string, unknown> = {}) => text("zh-CN", k, v);
  const en = (k: string, v: Record<string, unknown> = {}) => text("en", k, v);
  // Block 3: "你的部分" is for the player marked ★ me, not "the recorder".
  assert.equal(zh("assessment_ui.me.cards_none", { agent: "贤者" }), "“你的部分”只按标了 ★“我”的玩家算，贤者没有这一项。");
  assert.equal(en("assessment_ui.me.cards_none", { agent: "Sage" }), '"Your part" is computed only for the player marked ★ Me; Sage has none.');
  // Block 4: the trader count is rounds (deduplicated), singular at 1.
  assert.equal(zh("assessment_ui.me.trader", { n: 2 }), "3 秒内补回队友：2 个回合");
  assert.equal(en("assessment_ui.me.trader", { n: 2 }), "Traded a teammate within 3 s: 2 rounds");
  assert.equal(en("assessment_ui.me.trader", { n: 1 }), "Traded a teammate within 3 s: 1 round");
  // S1: "hits" is a count noun.
  assert.equal(en("assessment_ui.me.entry_first", { n: 1, of: 1 }), "First in: 1 of the team's 1 hit");
  assert.equal(en("assessment_ui.me.entry_follow", { n: 0, of: 4 }), "Followed in: 0 of the team's 4 hits");
  // S2, S3, S4, S5, S6.
  assert.equal(zh("assessment_ui.failed"), "团队配合评估没算出来。重新打开这一页再试一次。");
  assert.equal(en("assessment_ui.me.traded", { d: 5, n: 2 }), "Killed by an opponent 5 times; 2 traded by a teammate within 3 s");
  assert.match(zh("assessment_ui.me.support", { n: 3 }), /（进点前 15 秒、打点那条路上记到的算数技能效果）$/);
  assert.match(en("assessment_ui.me.support", { n: 3 }), /\(counted effects on the hit lane in the 15 s before the entry\)$/);
  assert.equal(zh("assessment_ui.me.coord_head"), "和队友的配合");
  assert.equal(en("assessment_ui.me.coord_head"), "Playing with the team");
  assert.equal(zh("assessment_ui.me.key_none", { agent: "贤者" }), "这场没有记到贤者的残局、首杀或第一个倒下。");
  assert.equal(en("assessment_ui.me.key_none", { agent: "Sage" }), "No clutch, first kill or first death recorded for Sage this match.");
  // S9, S10, S11.
  assert.equal(zh("combined.pick_go", { n: 3 }), "看合并评估（已选 3 场）");
  assert.equal(en("combined.pick_go", { n: 3 }), "Open merged assessment (3)");
  assert.equal(zh("assessment_ui.merged_unknown"), "这几场里有比赛未导入，或找不到标了 ★“我”的账号，算不了合并评估。");
  assert.equal(
    en("assessment_ui.merged_unknown"),
    "One or more of these matches is missing or doesn't include your ★ Me account, so they can't be merged.",
  );
  for (const k of ["assessment_ui.loading", "assessment_ui.merged_loading"]) {
    assert.ok(zh(k).endsWith("…") && !zh(k).endsWith("……"), `${k}: one ellipsis`);
  }
  assert.equal(zh("assessment_ui.me.missing"), "这场没有这名玩家的个人配合数据。");
  assert.equal(en("assessment_ui.me.missing"), "This match has no individual data for this player.");
  // S7 and S8 on the real key rounds of the 13 matches: first deaths name the killer as "被…击杀", and every clutch
  // line starts with its clock (the new comma never opens a sentence).
  let deaths = 0;
  let clutches = 0;
  for (const a of Object.values(single))
    for (const part of Object.values(a.me))
      for (const k of part.key) {
        const names = a.sections.Red.names;
        if (k.kind === "first_death") {
          deaths++;
          assert.match(keySentence("zh-CN", k, "贤者", names["zh-CN"]), /（被[^（）]+击杀）/);
          assert.match(keySentence("en", k, "Sage", names.en), /\(killed by [^()]+\)/);
        }
        if (k.kind === "clutch") {
          clutches++;
          assert.ok(k.clock, "a clutch has its clock");
          assert.match(keySentence("zh-CN", k, "贤者", names["zh-CN"]), /^[^，]+，只剩贤者一个人，对面还有 \d 人。$/);
        }
      }
  assert.ok(deaths > 0 && clutches > 0, `${deaths} first deaths, ${clutches} clutches`);
});
