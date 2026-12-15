// TA-4 fix 2 (Review 2, block 2): the single-match export with rounds asks `team_schematics` only for the pictures it
// draws. The page works out each team's exported keys ("<lead round>:<principle>" of its own cards) first and sends
// them; a team without such a card is not asked at all. This runs the export's own `teamworkExport` against a mocked
// native bridge that records each request and, like the native side, answers only the requested keys. The 13-match
// check that the native answer holds exactly the drawn keys is `coach::local::tests::fix2_*` (Rust, local data).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { Window } from "happy-dom";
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
Object.assign(globalThis, { window, document: window.document, isTauri: true });
const preview = await import("../src/preview");
const { exportKeys } = await import("../src/export-schematics");
const { loadMatchAssessment } = await import("../src/teamwork-assessment");
import type { StoredSchematic } from "../src/schematic";

const requests: { matchId: string; team: string; keys: unknown; hasKeys: boolean }[] = [];
// every round of the match has a stored picture of every principle on the cards: far more than the export draws
const stock = new Map<string, StoredSchematic[]>();
const el = (role: string, uv: [number, number], label: [string, unknown], actor: string) =>
  ({ type: "marker", layer: "actual" as const, role, uv, pts: null, r_m: null, label, req: true, label_req: true, actor });
function rows(matchId: string, team: string, principles: string[], rounds: number): StoredSchematic[] {
  const key = `${matchId}.${team}`;
  if (!stock.has(key))
    stock.set(key, Array.from({ length: rounds }, (_, i) => i + 1).flatMap((round) =>
      principles.map((principle) => ({
        round, principle, kind: "trade" as const, mode: "position" as const, coverage: {}, near: [0],
        elements: [el("us", [0.4, 0.4], ["victim", { who: `${team} Sage` }], `${team} Sage`)],
      })),
    ));
  return stock.get(key)!;
}
let principles: string[] = [];
Object.assign(window, {
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: {
    transformCallback: () => 1,
    metadata: { currentWebview: { label: "main" }, currentWindow: { label: "main" } },
    invoke: async (cmd: string, args: any) => {
      if (cmd === "team_assessment") return preview.teamAssessment(args.selection);
      if (cmd === "team_schematics") {
        const hasKeys = Object.prototype.hasOwnProperty.call(args, "keys");
        requests.push({ matchId: args.matchId, team: args.team, keys: args.keys, hasKeys });
        const m = preview.fixtures.find((f) => f.id === args.matchId)!;
        const all = rows(args.matchId, args.team, principles, m.match.rounds_played);
        // the native side: only the requested keys (an old request without keys got every row)
        const want = hasKeys ? new Set<string>(args.keys) : null;
        return { state: "ok", map: "Ascent", x_multiplier: 7e-5,
          rows: all.filter((r) => !want || want.has(`${r.round}:${r.principle}`)) };
      }
      return null;
    },
  },
});
const { teamworkExport } = await import("../src/export");

test("the export asks each team only for its exported cards' own pictures", async () => {
  let drawnTotal = 0;
  let asked = 0;
  for (const m of preview.fixtures) {
    requests.length = 0;
    const assessment = await loadMatchAssessment(m);
    const want = exportKeys(assessment.sections);
    principles = [...new Set(Object.values(assessment.sections).flatMap((s) => s.items.map((i) => i.principle)))];
    const { figures } = await teamworkExport(m, "en");
    for (const team of ["Red", "Blue"]) {
      const sent = requests.filter((r) => r.team === team);
      if (!want[team]?.length) {
        assert.equal(sent.length, 0, `${m.id} ${team}: no card that could have a picture, no request`);
        assert.deepEqual(Object.keys(figures[team] ?? {}), []);
        continue;
      }
      assert.equal(sent.length, 1, `${m.id} ${team}: one request`);
      assert.equal(sent[0].matchId, m.id);
      assert.ok(sent[0].hasKeys, `${m.id} ${team}: the request names its keys`);
      assert.deepEqual(sent[0].keys, want[team], `${m.id} ${team}: the exported cards' keys`);
      asked++;
      // every requested key has a stored row here, so every requested key is drawn and nothing else
      assert.deepEqual(Object.keys(figures[team]).sort(), [...want[team]].sort());
      drawnTotal += Object.keys(figures[team]).length;
      // the keys are each card's lead round and own principle, a small part of the team's stored rows
      const cards = assessment.sections[team as "Red"].items.filter((i) => i.place === "card");
      assert.ok(want[team].length <= cards.length);
      assert.ok(want[team].length < rows(m.id, team, principles, m.match.rounds_played).length);
    }
  }
  assert.ok(asked > 0 && drawnTotal > 0);
});

test("an export refused while an update is being installed says so; anything unknown is the write error", async () => {
  const { exportErrorKey } = await import("../src/export");
  for (const code of ["export.error.privacy", "export.error.write", "export.error.cancelled", "export.error.updating"])
    assert.equal(exportErrorKey(code), code);
  for (const other of ["error.updating", "llm_error.updating", "export.error.other", "x"])
    assert.equal(exportErrorKey(other), "export.error.write");
});
