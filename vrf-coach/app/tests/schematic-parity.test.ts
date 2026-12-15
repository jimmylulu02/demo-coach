// TA-4 phase 3 parity: the export's static schematic (`src/schematic.tsx`) draws the same SVG text as the research
// renderer (`research/ai2/schematics.py` `render`) for every drawn scene of the 13 local matches, in every language x
// theme x width x state (2 x 2 x 2 x 2 = 16 pictures per scene), and reports the same numbered-key and dropped counts.
//
//   stored/   the 370 drawn rows of the native `team_schematics` answers, drawn the way the export draws them (the
//             stored elements alone): the scene comes from `storedScene` (the export's own path), with the research
//             title in place of the export title (the research title names the match).
//   builder/  the 370 scenes of the research builder with trails, header lines and the time axis: the whole port.
//
// Local data only (coordinates; outside the repository). Run first:
//   node app/scripts/run.mjs rust-test -- local:: --include-ignored && python3 app/tests/schematic_parity.py
// Without them the parity cases are skipped (and say so); the unit checks always run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  renderSchematic,
  storedScene,
  storedLabel,
  orderCallouts,
  WIDTHS,
  tw,
  wrap,
  type Scene,
  type SceneElement,
  type StoredSchematics,
  type Theme,
  type DrawState,
} from "../src/schematic";
import { parseMapCallouts } from "../src/replay-map";
import type { Lang } from "../src/i18n";

const home = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
const qa = path.join(home, "qa/TA-4/phase3");
const LANGS: Lang[] = ["zh-CN", "en"];
const THEMES: Theme[] = ["dark", "light"];
const STATES: DrawState[] = ["actual", "fix"];
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const files = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : []);
const engName = (eng: string) => eng.slice(eng.indexOf(" ") + 1);
const ref = (f: string) => readFileSync(new URL(`../../pipeline/ref/${f}`, import.meta.url), "utf8");
const appCallouts = parseMapCallouts(ref("map_minimap.csv"), ref("map_callouts.csv"));

function firstLineDiff(a: string, b: string): string {
  const la = a.split("\n"), lb = b.split("\n");
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] === lb[i]) continue;
    const x = la[i] ?? "", y = lb[i] ?? "";
    let j = 0;
    while (j < x.length && x[j] === y[j]) j++;
    return `line ${i}, col ${j}:\n  ts: ${x.slice(Math.max(0, j - 60), j + 80)}\n  py: ${y.slice(Math.max(0, j - 60), j + 80)}`;
  }
  return "";
}

/** Draw all 16 variants of a scene builder and compare with the reference case; returns the mismatches. */
function compare(id: string, scene: (lang: Lang) => Scene, ref: Record<string, { svg: string; keyed: number; dropped: number }>) {
  const bad: string[] = [];
  let n = 0;
  for (const lang of LANGS) {
    const sc = scene(lang);
    for (const theme of THEMES)
      for (const [wname, w] of Object.entries(WIDTHS))
        for (const state of STATES) {
          const key = `${lang}.${theme}.${wname}.${state}`;
          const want = ref[key];
          const got = renderSchematic(sc, theme, w, state);
          n++;
          if (got.svg !== want.svg) bad.push(`${id} ${key} svg ${firstLineDiff(got.svg, want.svg)}`);
          else if (got.keyed !== want.keyed || got.dropped !== want.dropped)
            bad.push(`${id} ${key} keyed ${got.keyed}/${want.keyed} dropped ${got.dropped}/${want.dropped}`);
        }
  }
  return { bad, n };
}

test("tw and wrap measure and break like schematics.py", () => {
  assert.equal(tw("Ab 1", 10), (0.68 + 0.56 + 0.3 + 0.6) * 10);
  assert.equal(tw("补枪", 12, true), 2 * 12 * 1.07);
  assert.deepEqual(wrap("一二三四五，六", 5 * 10, 10), ["一二三四", "五，六"]);
  assert.deepEqual(wrap("alpha beta gamma", 60, 10), ["alpha beta", "gamma"]);
});

test("stored rows: the export path draws what the Python renderer draws (13 matches, 16 variants each)", (t) => {
  const dir = path.join(qa, "parity/stored");
  if (!files(dir).length) return t.skip(`no reference under ${dir}`);
  const bad: string[] = [];
  let pictures = 0, rows = 0;
  const labelDiff = new Map<string, number>();
  for (const f of files(dir)) {
    const [mid, team] = f.replace(".json", "").split(".");
    const ans: StoredSchematics = read(path.join(qa, "schematics", f));
    const cases = read(path.join(dir, f));
    assert.equal(cases.length, ans.rows.length, `${f}: row count`);
    // the App's callouts (vite reference CSVs) are the reference's, in the reference order
    const raw = orderCallouts(appCallouts[ans.map!] ?? []).map((c) => ({ u: c.u, v: c.v }));
    assert.deepEqual(raw, cases[0].calloutsRaw, `${f}: callout positions`);
    cases.forEach((c: any, i: number) => {
      const row = ans.rows[i];
      assert.equal(`${row.round}:${row.principle}`, `${c.round}:${c.principle}`);
      const scene = (lang: Lang) => {
        const sc = storedScene(lang, row, team, ans.x_multiplier!, c.callouts[lang], engName, false);
        // the frozen copy (the App's labels) equals the reference's draft copy except the two reviewed wordings
        sc.elements.forEach((e: SceneElement, k: number) => {
          const want = c.labels[lang][k];
          const got = e.label ? storedLabel(lang, row.kind, e.label[0], e.label[1], engName) : null;
          if (got !== want) {
            const key = `${row.kind}.${e.label![0]}`;
            labelDiff.set(key, (labelDiff.get(key) ?? 0) + 1);
          }
        });
        // the picture itself: the reference's title and labels (the draft copy) so that the SVG compares byte for byte
        return { ...sc, title: c.title[lang], label: (_k: string, _a: unknown) => "" } as Scene;
      };
      const withLabels = (lang: Lang) => {
        const sc = scene(lang);
        const at = new Map(sc.elements.map((e, k) => [e, k]));
        // labels by element: look the element up by its identity in the scene's own list
        return { ...sc, elements: sc.elements.map((e) => ({ ...e, label: e.label ? ([e.label[0], at.get(e)] as [string, unknown]) : null })),
          label: (_k: string, k: unknown) => c.labels[lang][k as number] } as Scene;
      };
      const r = compare(`${mid}.${team} r${row.round} ${row.principle}`, withLabels, c.svg);
      bad.push(...r.bad.slice(0, 3));
      pictures += r.n;
      rows++;
    });
  }
  console.log(`stored parity: ${rows} rows, ${pictures} pictures, ${bad.length} mismatches; frozen-copy label differences ${JSON.stringify(Object.fromEntries(labelDiff))}`);
  assert.equal(rows, 370);
  // allowed: the TA-4b review's two wordings ("已在 A 点" / "already on A", "事后找到" / "found afterwards") and the
  // App's utility names (tactics `kind.*`: zh "闪" / "侦察" where the research draft has "闪光" / "侦查")
  assert.deepEqual([...labelDiff.keys()].sort().filter((k) => !["exec.kind", "exec.ring", "retake.anchor"].includes(k)), []);
  assert.deepEqual(bad.slice(0, 10), []);
});

test("builder scenes: trails, header lines, time axis and the numbered key match too (370 scenes)", (t) => {
  const dir = path.join(qa, "parity/builder");
  if (!files(dir).length) return t.skip(`no reference under ${dir}`);
  const bad: string[] = [];
  let pictures = 0, scenes = 0, keyed = 0, withTime = 0;
  for (const f of files(dir))
    for (const c of read(path.join(dir, f))) {
      const scene = (lang: Lang): Scene => ({
        kind: c.kind,
        mode: c.mode,
        coverage: c.coverage,
        elements: c.elements.map((e: any) => ({ ...e, uv: e.uv, pts: e.pts })),
        calloutNear: c.calloutNear,
        named: c.named,
        title: c.title[lang],
        lines: c.lines[lang],
        timeline: c.timeline[lang],
        label: (_kind, index) => c.labels[lang][index as number],
        mToU: (m) => m * 100 * Math.abs(c.xm),
        callouts: c.callouts[lang],
        legend: c.legend[lang],
      });
      const r = compare(`${c.match}.${c.team} r${c.round} ${c.kind}`, scene, c.svg);
      bad.push(...r.bad.slice(0, 3));
      pictures += r.n;
      scenes++;
      keyed += Object.values(c.svg as Record<string, { keyed: number }>).filter((v) => v.keyed > 0).length;
      if (c.timeline["en"]) withTime++;
    }
  console.log(`builder parity: ${scenes} scenes (${withTime} with a time axis), ${pictures} pictures, ${keyed} with a numbered key, ${bad.length} mismatches`);
  assert.equal(scenes, 370);
  assert.deepEqual(bad.slice(0, 10), []);
});
