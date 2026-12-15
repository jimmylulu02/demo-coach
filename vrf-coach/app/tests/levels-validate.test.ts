// TD-2 R10c: the client whitelist of the `tactics_levels` response (src/levels-validate.ts) accepts the real facts and
// rejects every pass-through the engine rejects. The rows come from the committed goldens of the independent generator
// (labels, cells, enums, counts and ms only); the local preview dumps, when present, must all pass too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import golden from "../../tests/golden/team_levels/56562afd.json";
import picks from "../../tests/golden/team_levels/picks.json";
import vocabulary from "../../engine/src/levels/vocab.json";
import { LevelsRejected, validateLevels, validateLevelRow } from "../src/levels-validate";

const here = path.dirname(fileURLToPath(import.meta.url));
const rows = (golden as any).teams.Blue as any[];
const response = () =>
  structuredClone({
    version: 1,
    read: "ok",
    team: "Blue",
    map: (golden as any).map,
    match: rows[0],
    rounds: rows.slice(1),
    invalid: [],
    picks: (picks as any)["56562afd"].Blue,
  }) as any;
const attackIndex = rows.slice(1).findIndex((x) => x.side === "attack" && x.entry);
const defenseIndex = rows.slice(1).findIndex((x) => x.side === "defense" && x.first);
const labels = new Set<string>();
for (const team of ["Blue", "Red"]) for (const x of (golden as any).teams[team]) JSON.stringify(x, (k, v) => {
  if (typeof v === "string" && /^(Red|Blue) /.test(v)) labels.add(v);
  return v;
});

function rejects(f: (x: any) => void, why: RegExp, vocab?: { labels: Iterable<string> }) {
  const x = response();
  f(x);
  assert.throws(() => validateLevels(x, vocab), (e: unknown) => e instanceof LevelsRejected && why.test(e.message));
}

test("R10c: the golden facts of a real match pass, with and without the label vocabulary", () => {
  assert.equal(validateLevels(response()).read, "ok");
  assert.equal(validateLevels(response(), { labels }).read, "ok");
  for (const r of rows) validateLevelRow(r, (golden as any).map);
  assert.throws(() => validateLevelRow(rows[1], "Nowhere"), /unknown map/);
  for (const state of [
    { version: 1, read: "missing", team: "Red", reason: "no_table" },
    { version: 1, read: "old_version", team: "Red" },
    { version: 1, read: "unsupported_map", team: "Blue" },
  ])
    assert.equal(validateLevels(state).read, state.read);
  const nullMatch = response();
  nullMatch.match = null;
  nullMatch.invalid = [{ r: 0 }];
  validateLevels(nullMatch);
});

test("R10c: the five brief injections and more are rejected", () => {
  const a = attackIndex;
  const d = defenseIndex;
  assert.ok(a >= 0 && d >= 0);
  // a coordinate key injected into a stored row
  rejects((x) => (x.rounds[a].timing.pos_x = 1234.5), /coordinate alias key/);
  // a new field added to an input object (the prototype's `buy` case)
  rejects((x) => (x.rounds[a].buy.loadout = "full"), /\$\.rounds\[\d+\]\.buy: keys/);
  // an escaped account piece: JSON.parse decodes the escape, the hex run with a digit is rejected
  rejects(
    (x) => (x.rounds[d].timeline[0] = JSON.parse('{"t":1,"k":"kill","seek":true,"a":null,"b":null,"w":"\\u0034f2a9c1e","cell":null}')),
    /account-like string/,
  );
  // a nested position list
  rejects((x) => (x.rounds[a].entry.order[0].path = [[1, 2], [3, 4]]), /numeric array/);
  // a coordinate alias (also under a prefix / suffix)
  for (const k of ["uv", "plant_u", "pos_from", "spike_y", "xy"])
    rejects((x) => (x.rounds[d].first[k] = "A"), /coordinate alias key/);
  // an object with numeric members not in the schema
  rejects((x) => (x.rounds[a].timing.at = { a: 1.5, b: 2.5 }), /keys/);
  // a full account ID (UUID) in an allowed string
  rejects((x) => (x.rounds[d].first.killer = "0e38b510-41a8-5780-5e8f-568b2a4f2d6c"), /account-like/);
  // the reader's own fields
  rejects((x) => (x.invalid = [3]), /numeric array/);
  rejects((x) => (x.v = 1), /coordinate alias key/);
  rejects((x) => (x.team = "Green"), /not a enum/);
  rejects((x) => (x.picks.rounds[0].why = ["lucky"]), /not a enum/);
  rejects((x) => (x.picks.note = "x"), /picks: keys/);
  rejects((x) => (x.rounds[a].ult = null), /ult: null/);
  rejects((x) => (x.rounds[a].timing.exec_t = 61000.5), /not a ms/);
  rejects((x) => (x.rounds[d].first.cell = "A/Heaven!"), /not a cell/);
  // with the match's labels, an unknown agent is rejected
  rejects((x) => (x.rounds[d].first.killer = "Blue Reyna"), /not a label/, { labels });
});

test("B2: the payload must name a known map, and its cells must be that map's", () => {
  rejects((x) => (x.map = "Nowhere"), /\$\.map: not a map/);
  rejects((x) => delete x.map, /\$: keys/);
  // a real cell of another map is not this map's
  const other = Object.keys(vocabulary.maps).find((m) => m !== (golden as any).map)!;
  const foreign = (vocabulary.maps as any)[other].cells.find((c: string) => !(vocabulary.maps as any)[(golden as any).map].cells.includes(c));
  rejects((x) => (x.rounds[defenseIndex].timeline.find((t: any) => t.k === "kill").cell = foreign), /not a cell/);
  // a label with an unknown agent, and an unknown lane in a formation
  rejects((x) => (x.rounds[defenseIndex].first.killer = "Blue Nobody"), /not a label/);
  rejects((x) => (x.rounds[attackIndex].spread30 = { label: "1-1", lanes: "A-Imaginary" }), /not a lanes/);
});

// B2 (Sol xhigh, TD-2-review.md): the normal entry path checks cells / lanes against the match's map and weapons
// against the real weapon list, and screens letters-only hex runs too. The letters-only piece is built here at test
// time (synthetic, never a real account piece).
const lettersOnly = ["f", "e", "d", "c", "b", "a", "f", "e"].join("");
test("B2: a well-formed cell that the match's map does not have is rejected on the normal path", () => {
  const d = defenseIndex;
  rejects((x) => (x.rounds[d].timeline.find((t: any) => t.k === "kill").cell = "A/Imaginary Lane"), /not a cell/);
});
test("B2: a letters-only account-like piece in the weapon field is rejected on the normal path", () => {
  const d = defenseIndex;
  rejects((x) => (x.rounds[d].timeline.find((t: any) => t.k === "kill").w = lettersOnly), /account-like|not a weapon/);
  rejects((x) => (x.rounds[d].timeline.find((t: any) => t.k === "kill").w = "Laser Cannon"), /not a weapon/);
});

const dumps = path.join(process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach"), "qa/TD-2/dump");
test("R10c: every local preview dump passes (skipped without the dumps)", { skip: !existsSync(dumps) }, () => {
  let n = 0;
  for (const mid of readdirSync(dumps))
    for (const team of ["Red", "Blue"]) {
      const file = path.join(dumps, mid, `${team}.levels.json`);
      if (!existsSync(file)) continue;
      const out = validateLevels(JSON.parse(readFileSync(file, "utf8")));
      assert.equal(out.read, "ok", file);
      n++;
    }
  assert.ok(n > 0);
});

test("R10c: backend.ts validates the payload before returning it", () => {
  const src = readFileSync(path.join(here, "../src/backend.ts"), "utf8");
  const body = src.slice(src.indexOf("export async function tacticsLevels"), src.indexOf("export const roundReviewAvailable"));
  assert.match(body, /validateLevels\(payload/);
  assert.ok(body.indexOf("validateLevels(payload") < body.indexOf("return out"));
});
