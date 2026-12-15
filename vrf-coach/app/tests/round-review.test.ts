// TA-4b phase 1 (handoff/TA-4b-round-dual-replay.md, carry-overs a and b) on the round review page's text path.
//   (a) could_group: a non-simulated retake view's budget moment renders replay.fix.could_group_{ok,short,late} from
//       the facts the reader now copies (`f.status`, `f.last`, `f.spare_ms`); without them the sentence is gone.
//   (b) r_actual_plain: the static retake picture says "arrived" (no "先后" / "one by one", no gaps) when arrivals
//       share a time; a strictly-later retake keeps r_actual.
// The unit cases always run. The real cases read the reader responses of the 13 local matches, dumped (with
// coordinates, outside the repository) by the ignored Rust test `dump_for_the_dual_replay_page`; without them they
// are skipped and say so.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { Window } from "happy-dom";
// round-dual-replay.tsx reaches export-schematics.tsx, which imports assets the Vite way (as in assessment-pages)
registerHooks({
  load(url, context, next) {
    if (/\.(css|svg|woff2|png)(\?(raw|inline))?$/.test(url)) {
      const body = url.endsWith("?inline") ? "data:," : readFileSync(new URL(url.split("?")[0]), "utf8");
      return { format: "module", shortCircuit: true, source: "export default " + JSON.stringify(body) };
    }
    return next(url, context);
  },
});
const window = new Window({ url: "http://localhost/", settings: { enableImageFileLoading: false } });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, localStorage: window.localStorage });

const { text } = await import("../src/i18n");
const { Ctx, viewText, say } = await import("../src/round-review-text");
const { rightMoments } = await import("../src/round-review");
const { retakeStaticLines } = await import("../src/round-dual-replay");
const { Texts } = await import("../src/tactics");
import type { Round, View, TeamResponse } from "../src/round-review";
import type { StoredSchematic } from "../src/schematic";

const LANGS = ["zh-CN", "en"] as const;
const DUMP = path.join(process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach"), "qa/TA-4b/dump");
const haveDump = existsSync(DUMP);

/** The right column's sentences of a view, as the page renders them. */
function rightText(lang: (typeof LANGS)[number], team: string, round: Round, view: View) {
  const cx = new Ctx(lang, team, round, null, true);
  const vt = viewText(view, cx, () => undefined, rightMoments(view));
  return vt.right.map((g) => say(lang, g));
}
const stripF = (view: View): View => ({ ...view, rm: (view.rm ?? []).map((m) => (m.kind === "could_group" ? { ...m, f: undefined } : m)) as View["rm"] });

// ---- unit: a synthetic retake round (no coordinates, always runs) ------------------------------------------------
const BUY = 100000,
  PLANT = 150000;
function retakeRound(status: "ok" | "short" | "late"): [Round, View] {
  const view = {
    p: "retake_together",
    st: "text",
    read: "ok",
    t0: BUY - 500,
    t1: PLANT + 40000,
    rm: [{ t: PLANT + 17800, kind: "could_group", slot: "budget", a: ["Red Neon"], f: { status, last: "Red Neon", spare_ms: 1800 } }],
    f: { alive: 3, arrivals: [["Red Sage", "+9.6"], ["Red Neon", "+17.8"]], util_before: false },
  } as unknown as View;
  const round = { r: 7, v: 3, read: "ok", side: "defense", won: false, res: "detonate", score: [3, 3], clk: [BUY, PLANT, PLANT + 45000], moments: [], views: [view], sum: { exec: null, plant: { site: "B" } } } as unknown as Round;
  return [round, view];
}
test("could_group: the three sentences come from the copied facts (unit)", () => {
  const expect: Record<string, Record<string, RegExp>> = {
    "zh-CN": { ok: /^\+17\.8 秒：最后一个人霓虹到了点外。假设先到的人在点外等，这时可以一起进。$/, short: /约 1\.8 秒/, late: /已经来不及拆包/ },
    en: { ok: /^\+17\.8 s: the last player, Neon, is outside the site\./, short: /only about 1\.8 s would be left/, late: /would come too late/ },
  };
  for (const lang of LANGS)
    for (const st of ["ok", "short", "late"] as const) {
      const [round, view] = retakeRound(st);
      const lines = rightText(lang, "Red", round, view);
      assert.equal(lines.length, 1, `${lang} ${st}`);
      assert.match(lines[0], expect[lang][st], `${lang} ${st}: ${lines[0]}`);
      assert.doesNotMatch(lines[0], /\{\{|undefined|replay\.fix/);
      // without the reader's copy step the page has no status: no could_group sentence
      const bare = rightText(lang, "Red", round, stripF(view));
      assert.ok(!bare.some((s) => expect[lang][st].test(s)), `${lang} ${st} without f`);
    }
});

// ---- unit: r_actual vs r_actual_plain -----------------------------------------------------------------------------
const row = (): StoredSchematic => ({ round: 7, principle: "retake_together", kind: "retake", mode: "position", coverage: {}, elements: [], near: [] }) as unknown as StoredSchematic;
test("r_actual_plain: simultaneous arrivals say 'arrived', strictly later ones keep 'one by one' (unit)", () => {
  const [round, view] = retakeRound("ok");
  const same = { ...view, f: { ...view.f, arrivals: [["Red Sage", "+9.6"], ["Red Neon", "+9.6"]] } } as View;
  for (const lang of LANGS) {
    const name = (l: string) => new Texts(lang, "Bonsai").agent(l);
    const plain = retakeStaticLines(lang, round, same, row(), name).map((x) => x[1]).join("\n");
    assert.match(plain, lang === "zh-CN" ? /回防：贤者 \+9\.6、霓虹 \+9\.6 秒到点。/ : /Retake: Sage \+9\.6.*Neon \+9\.6 ?s? arrived\./, plain);
    assert.doesNotMatch(plain, /先后|one by one|apart/);
    const later = retakeStaticLines(lang, round, view, row(), name).map((x) => x[1]).join("\n");
    assert.match(later, lang === "zh-CN" ? /先后到点，前后隔 8\.2 秒/ : /arrived one by one, 8\.2 s apart/, later);
  }
});

// ---- the 13 local matches (reader responses; skipped without the dumps) ------------------------------------------
type Place = { stem: string; team: string; round: Round; view: View; map: string };
function places(): Place[] {
  const out: Place[] = [];
  for (const stem of readdirSync(DUMP).filter((d) => /^[0-9a-f]{8}$/.test(d)).sort())
    for (const team of ["Red", "Blue"]) {
      const file = path.join(DUMP, stem, `${team}.json`);
      if (!existsSync(file)) continue;
      const resp = JSON.parse(readFileSync(file, "utf8")) as TeamResponse;
      const map = JSON.parse(readFileSync(path.join(DUMP, stem, "r1.json"), "utf8")).meta.map as string;
      for (const round of resp.rounds) for (const view of round.views ?? []) out.push({ stem, team, round, view, map });
    }
  return out;
}
test("could_group: the 14 places of the 13 matches render their sentence in zh and en", { skip: !haveDump && `no dumps in ${DUMP}` }, () => {
  const cg = places().filter((p) => (p.view.rm ?? []).some((m) => m.kind === "could_group"));
  assert.equal(cg.length, 14);
  const seen = new Set<string>();
  for (const p of cg) {
    const m = p.view.rm!.find((x) => x.kind === "could_group")!;
    // the reader's whitelist: exactly these three keys, these types (no coordinate-like key)
    assert.deepEqual(Object.keys(m.f ?? {}).sort(), ["last", "spare_ms", "status"], `${p.stem} ${p.team} R${p.round.r}`);
    assert.ok(["ok", "short", "late"].includes(m.f!.status as string));
    assert.equal(typeof m.f!.spare_ms, "number");
    assert.match(String(m.f!.last), /^(Red|Blue) \S/);
    seen.add(m.f!.status as string);
    for (const lang of LANGS) {
      const want = text(lang, `teamwork:replay.fix.could_group_${m.f!.status}`, { go: "\u0000", who: "\u0000", spare: "\u0000" }).split("\u0000").map((s) => s.trim()).filter((s) => s.length > 3);
      const lines = rightText(lang, p.team, p.round, p.view);
      const hit = lines.find((s) => want.every((w) => s.includes(w)));
      assert.ok(hit, `${lang} ${p.stem} ${p.team} R${p.round.r}: ${lines.join(" / ")}`);
      assert.doesNotMatch(hit!, /\{\{|undefined/);
      const bare = rightText(lang, p.team, p.round, stripF(p.view));
      assert.ok(!bare.some((s) => want.every((w) => s.includes(w))), `${lang} ${p.stem} R${p.round.r} without f`);
    }
  }
  assert.deepEqual([...seen].sort(), ["late", "ok", "short"]);
});

test("r_actual_plain on the real rounds: 4a1fad2d Blue R9 and b4bb658f Blue R10 plain, 4a1fad2d Blue R10 one by one", { skip: !haveDump && `no dumps in ${DUMP}` }, () => {
  const all = places();
  const at = (stem: string, r: number) => all.find((p) => p.stem === stem && p.team === "Blue" && p.round.r === r && p.view.p === "retake_together")!;
  for (const lang of LANGS) {
    for (const [stem, r, plain] of [["4a1fad2d", 9, true], ["b4bb658f", 10, true], ["4a1fad2d", 10, false]] as const) {
      const p = at(stem, r);
      assert.ok(p?.view.static, `${stem} R${r} has a static retake scene`);
      // tracks withheld: the page's fallback draws the static scene with these lines
      const round = { ...p.round, tracks: false } as Round;
      const rowOf = { round: r, principle: "retake_together", ...p.view.static } as unknown as StoredSchematic;
      const name = (l: string) => new Texts(lang, p.map).agent(l);
      const lines = retakeStaticLines(lang, round, p.view, rowOf, name).map((x) => x[1]).join("\n");
      if (plain) {
        assert.match(lines, lang === "zh-CN" ? /回防：.+到点。/ : /Retake: .+ arrived\./, `${lang} ${stem} R${r}: ${lines}`);
        assert.doesNotMatch(lines, /先后|one by one|apart/, `${lang} ${stem} R${r}`);
      } else assert.match(lines, lang === "zh-CN" ? /先后到点/ : /one by one/, `${lang} ${stem} R${r}: ${lines}`);
    }
  }
});
