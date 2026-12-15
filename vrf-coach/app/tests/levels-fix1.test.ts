// TD-3 fix 1 (handoff/TD-3-levels-ui.md, "Sol code review ruling — Fix round 1"; review
// research/tactics/TD-3-review.md): B2 the Simple sentences say their scope (utility on this site, traps not counted),
// B3 the coach view's decision says traps are not counted, B4 a null entry / retake cell never crashes Detailed and
// never gets a way count. B1 (the zoom area) is a page test in round-dual-replay.test.ts. Each test fails without its
// fix (reverts logged in ~/.vrf-coach/qa/TD-3/). The real-data cases read the preview dumps of the 13 local matches
// (`~/.vrf-coach/qa/TD-2/dump` + `qa/TA-4b/dump`, outside the repository) and are skipped without them; the synthetic
// cases use the committed golden (labels / cells / enums / counts / ms only) and always run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import golden from "../../tests/golden/team_levels/56562afd.json";
import { coachView, LevelText, LEVELS, sharedAgents, type Clk } from "../src/levels-text";
import { validateLevels } from "../src/levels-validate";
import { matchLabels, teamLevels, type LevelsOk } from "../src/levels-data";
import { fixtures } from "../src/preview";
import { text } from "../src/i18n";
import type { LevelAttackRow, LevelDefenseRow, LevelRow, TacticsLevels } from "../src/types";
import type { TeamResponse } from "../src/round-review";

const HOME = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const LEVELS_DIR = path.join(HOME, "qa/TD-2/dump");
const REPLAY_DIR = path.join(HOME, "qa/TA-4b/dump");
const haveDumps = ["03a473ff", "b4bb658f"].every(
  (m) => existsSync(path.join(LEVELS_DIR, m, "Red.levels.json")) && existsSync(path.join(REPLAY_DIR, m, "Red.json")),
);
const skip = !haveDumps && `no level / replay dumps in ${HOME}/qa`;
const LANGS = ["zh-CN", "en"] as const;
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const byStem = (s: string) => fixtures.find((m) => m.id.startsWith(s))!;

/** One team's validated level rows from the dumps (as `backend.ts` `tacticsLevels` + the page's reader). */
function team(stem: string, side: "Red" | "Blue", edit?: (raw: any) => void): LevelsOk {
  const m = byStem(stem);
  const raw = read(path.join(LEVELS_DIR, stem, `${side}.levels.json`));
  edit?.(raw);
  const levels = validateLevels(raw, { labels: matchLabels(m) }) as TacticsLevels;
  const t = teamLevels(levels, read(path.join(REPLAY_DIR, stem, `${side}.json`)) as TeamResponse);
  assert.equal(t.state, "ok", `${stem} ${side}`);
  return t as LevelsOk;
}
const textOf = (lt: LevelText, row: LevelRow, clk: Clk, key: string) => lt.items("detailed", row, clk).find((i) => i.key === key)?.text;

// ---- B2: the Simple sentences --------------------------------------------------------------------------------------
test("B2 (b4bb658f Red R6): dry says 'on this site, traps not counted'; table, replay line and time points agree", { skip }, () => {
  const stem = "b4bb658f";
  const ok = team(stem, "Red");
  const { row, clk } = ok.rows.get(6) as { row: LevelAttackRow; clk: Clk };
  assert.equal(row.timing.cls, "dry");
  assert.equal(row.timing.site, "B");
  const E = row.timing.entrant!;
  const TE = row.timing.entry_t!;
  for (const lang of LANGS) {
    const lt = new LevelText(lang, ok.map, "Red", sharedAgents(matchLabels(byStem(stem))));
    // the replay's brief line is `simple()` (round-dual-replay.tsx `briefLine`); the table's first item is the same text
    const line = lt.simple(row, clk).text;
    for (const level of LEVELS) assert.equal(lt.items(level, row, clk)[0].text, line, `${lang} ${level}: the table line is the replay line`);
    if (lang === "zh-CN") {
      assert.doesNotMatch(line, /自己也没交/);
      assert.match(line, /第一个人进点前 15 秒内没有队友给这个点交技能/);
      assert.match(line, /在进点前后也没给这个点交（陷阱不算）/);
    } else {
      assert.doesNotMatch(line, /used none either/);
      assert.match(line, /no teammate utility on this site in the 15 s before the first player went in/);
      assert.match(line, /used none on it around the entry either \(traps not counted\)/);
    }
    // Detailed time points: the entrant's molly 8.6 s before the entry landed at A (another site), and no time point
    // has our non-trap utility on B in the entrant's own window [T_E - 15 s, T_E + 1 s] (the fact behind "dry")
    const own = row.timeline.filter((x: any) => x.k === "util" && x.a === E && x.t < TE);
    assert.ok(own.some((x: any) => x.kind === "molly" && x.cell?.startsWith("A/")), "the entrant's molly at A is a time point");
    const onB = row.timeline.filter(
      (x: any) => x.k === "util" && x.a?.startsWith("Red ") && x.kind !== "trap" && x.cell?.startsWith("B/") && x.t >= TE - 15000 && x.t <= TE + 1000,
    );
    assert.equal(onB.length, 0, "no counted utility on B around the entry");
    const rows = lt.timeline(row, clk);
    const molly = own.find((x: any) => x.kind === "molly") as any;
    const shown = rows.find((r) => r.t === molly.t);
    assert.ok(shown, "the molly row is listed");
    assert.ok(shown!.text.includes(lt.cell(molly.cell)), `${lang}: the molly row names its own place (A)`);
  }
});

test("B2 (synthetic): tight / early / self_only name the site's scope and that traps are not counted (zh = en)", () => {
  const rows = (golden as any).teams.Blue as any[];
  const base = structuredClone(rows.slice(1).find((x: any) => x.side === "attack" && x.entry && x.timing.cls === "tight")) as LevelAttackRow;
  const clk: Clk = [base.timing.exec_t! - 30000, null, base.timing.exec_t! + 60000];
  const zh = new LevelText("zh-CN", (golden as any).map, "Blue");
  const en = new LevelText("en", (golden as any).map, "Blue");
  const want: Record<string, [RegExp, RegExp]> = {
    tight: [/队友给这个点交了.+，最后一个在进点前 [\d.]+ 秒（陷阱不算）/, /teammate utility on this site before the first player went in: .+, the last [\d.]+ s before \(traps not counted\)/],
    early: [/队友给这个点的最后一个技能在第一个人进点前 [\d.]+ 秒（陷阱不算）/, /the last teammate utility on this site came [\d.]+ s before the first player went in \(traps not counted\)/],
    self_only: [/15 秒内没有队友给这个点交技能，只有第一个进点的 ?.+ ?自己在进点前后给这个点交了技能（陷阱不算）/, /no teammate utility on this site in the 15 s before .+, used utility on it around the entry \(traps not counted\)/],
    dry: [/15 秒内没有队友给这个点交技能，第一个进点的 ?.+ ?在进点前后也没给这个点交（陷阱不算）/, /no teammate utility on this site in the 15 s before .+, used none on it around the entry either \(traps not counted\)/],
  };
  for (const [cls, [z, e]] of Object.entries(want)) {
    const a = structuredClone(base);
    a.timing.cls = cls as LevelAttackRow["timing"]["cls"];
    if (cls === "early") a.timing.last_s = 6.2;
    if (cls === "self_only" || cls === "dry") {
      a.timing.support_kinds = [];
      a.timing.support_by = [];
      a.timing.last_s = null;
    }
    assert.match(zh.simple(a, clk).text, z, `zh ${cls}`);
    assert.match(en.simple(a, clk).text, e, `en ${cls}`);
  }
});

// ---- B3: the coach view's decision ---------------------------------------------------------------------------------
test("B3 (03a473ff Blue R20): a pre-execute trap and no counted cast → the decision says traps are not counted", { skip }, () => {
  const ok = team("03a473ff", "Blue");
  const { row, clk } = ok.rows.get(20) as { row: LevelAttackRow; clk: Clk };
  assert.equal(row.decision!.last_util_t, null);
  assert.ok(
    row.timeline.some((x: any) => x.k === "util" && x.kind === "trap" && x.a?.startsWith("Blue ") && x.t < row.decision!.exec_t),
    "a trap of ours before the execute is a time point",
  );
  const zh = new LevelText("zh-CN", ok.map, "Blue");
  const en = new LevelText("en", ok.map, "Blue");
  assert.match(textOf(zh, row, clk, "decision")!, /在这之前没有我方技能（陷阱和同一刻交的不算）/);
  assert.match(textOf(en, row, clk, "decision")!, /no utility from us before it \(traps and casts at the same moment are not counted\)/);
  // the coach view shows the same text
  assert.ok(coachView(zh, row, clk).some((v) => v.item.key === "decision" && /陷阱/.test(v.item.text)));
});

test("B3 (synthetic): with a last counted cast the decision also says traps are not counted (zh = en)", () => {
  const rows = (golden as any).teams.Blue as any[];
  const a = structuredClone(rows.slice(1).find((x: any) => x.side === "attack" && x.decision?.last_util_t != null)) as LevelAttackRow;
  const clk: Clk = [a.decision!.exec_t - 30000, null, a.decision!.exec_t + 60000];
  assert.match(textOf(new LevelText("zh-CN", (golden as any).map, "Blue"), a, clk, "decision")!, /；在这之前我方最后一个技能在 .+（陷阱不算）。$/);
  assert.match(textOf(new LevelText("en", (golden as any).map, "Blue"), a, clk, "decision")!, /our last utility before it came at .+ \(traps not counted\)\.$/);
});

// ---- B4: null entry / retake cells ---------------------------------------------------------------------------------
const noCount = (lang: string) => (lang === "zh-CN" ? /个入口/ : /ways in/);

test("B4 (03a473ff Red R8): order[0].via = null with ways = 1 validates and Detailed shows no way count, no crash", { skip }, () => {
  for (const unknown of [false, true]) {
    const ok = team("03a473ff", "Red", (raw) => {
      const r = raw.rounds.find((x: any) => x.r === 8);
      assert.equal(r.entry.ways, 1);
      r.entry.order[0].via = null;
      if (unknown) r.entry.order[0].seen4 = null;
    });
    const { row, clk } = ok.rows.get(8) as { row: LevelAttackRow; clk: Clk };
    for (const lang of LANGS) {
      const lt = new LevelText(lang, ok.map, "Red");
      // every builder the Detailed table, coach view and time points run (the table builds them even when folded)
      const via = textOf(lt, row, clk, "via")!;
      assert.ok(via, "the entry line is still there");
      assert.doesNotMatch(via, noCount(lang), `${lang}: no invented way count`);
      const pre = text(lang, "levels.detailed.seen4", { list: "\u0001" }).split("\u0001")[0];
      assert.ok(via.startsWith(pre), `${lang}: the seen4 sentence`);
      if (unknown) assert.ok(via.includes(text(lang, "levels.detailed.seen4_unknown", { who: "" }).trim()), `${lang}: unknown cell → not measured`);
      coachView(lt, row, clk);
      lt.timeline(row, clk);
    }
  }
});

test("B4 (03a473ff Blue R9 retake): a short or null via list shows no way count, no crash", { skip }, () => {
  for (const edit of ["short", "null"] as const) {
    const ok = team("03a473ff", "Blue", (raw) => {
      const rt = raw.rounds.find((x: any) => x.r === 9).retake;
      assert.ok(rt.ways !== null && rt.who.length >= 2);
      if (edit === "short") rt.via.pop();
      else rt.via[1] = null;
    });
    const { row, clk } = ok.rows.get(9) as { row: LevelDefenseRow; clk: Clk };
    for (const lang of LANGS) {
      const lt = new LevelText(lang, ok.map, "Blue");
      const t = textOf(lt, row, clk, "retake")!;
      assert.ok(t, `${edit} ${lang}: the retake line is still there`);
      assert.doesNotMatch(t, noCount(lang), `${edit} ${lang}: no invented way count`);
      coachView(lt, row, clk);
    }
  }
});

test("B4 (synthetic): null / short cells never reach cell(); a full list keeps its count", () => {
  const rows = (golden as any).teams.Blue as any[];
  const a = structuredClone(rows.slice(1).find((x: any) => x.side === "attack" && x.entry && x.entry.order.length > 1 && x.entry.ways !== null)) as LevelAttackRow;
  const clk: Clk = [a.timing.exec_t! - 30000, null, a.timing.exec_t! + 60000];
  const zh = new LevelText("zh-CN", (golden as any).map, "Blue");
  assert.match(textOf(zh, a, clk, "via")!, /个入口/, "control: every cell known → the count");
  a.entry!.order[0].via = null;
  a.entry!.order[0].seen4 = null;
  const via = textOf(zh, a, clk, "via")!;
  assert.doesNotMatch(via, /个入口/);
  assert.match(via, /位置测不到/);
  const d = structuredClone(rows.slice(1).find((x: any) => x.side === "defense" && x.retake && x.retake.ways !== null)) as LevelDefenseRow | undefined;
  if (d) {
    d.retake!.who = [...d.retake!.who, d.retake!.who[0]];
    d.retake!.seen4 = [...d.retake!.seen4];
    assert.doesNotMatch(textOf(zh, d, clk, "retake")!, /个入口/, "a via list shorter than who");
  }
});
