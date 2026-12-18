// POL-1b (handoff/POL-1b-guide-keymoments-impl.md item 1.3): the key-moment rules of `key-moments.ts` on small made-up
// rounds. Every expected value is written out by hand from the round below, never computed with the function under
// test. Round: t0 = 1,000, end_ms = 98,000, t1 = 101,000 (end + 3 s). Players: Red Clove (1), Red Sage (2), Blue Jett
// (3). Frames every 200 ms; `alive` is what replay_frames would say (spans end 50 ms after a death).
import { test } from "node:test";
import assert from "node:assert/strict";
import { indexReplay, type Frame, type Kill, type RoundReplay } from "../src/replay-model";
import {
  currentKey,
  DEATH_GRACE_MS,
  deathsFrom,
  KEY_LEAD_MS,
  keyClock,
  keyNote,
  keySpans,
  keyStep,
  leadIn,
  openPlan,
  sameKey,
  stateOf,
  type KeySpan,
} from "../src/key-moments";
import type { KeyRound } from "../src/teamwork-build";

const T0 = 1000,
  END = 98000,
  T1 = 101000;

/** Frames of one player from `from` to `to` (inclusive) every 200 ms with one alive flag. */
function frames(ps: number, from: number, to: number, alive: boolean): Frame[] {
  const out: Frame[] = [];
  for (let t = from; t <= to; t += 200) out.push({ t, player_state: ps, u: 0.5, v: 0.5, angle: 0, alive });
  return out;
}
const kill = (t: number, victim: number, killer = 3): Kill => ({
  t,
  killer,
  victim,
  killer_u: null,
  killer_v: null,
  victim_u: 0.5,
  victim_v: 0.5,
  weapon: null,
});
function round(clove: Frame[], kills: Kill[]): RoundReplay {
  return {
    schema: 1,
    meta: { map: "Ascent", supported: true },
    minimap: null,
    round: {
      round_number: 5,
      t0: T0,
      t1: T1,
      buy_end_ms: T0 + 500,
      end_ms: END,
      winning_team: "Blue",
      attacker_team: "Red",
      result: "Eliminated",
      plant_ms: null,
      plant_site: null,
      plant_u: null,
      plant_v: null,
      defuse_ms: null,
      explode_ms: null,
      step_ms: 200,
    },
    players: [
      { player_state: 1, team: "Red", agent_en: "Clove", agent_zh: "暮蝶" },
      { player_state: 2, team: "Red", agent_en: "Sage", agent_zh: "贤者" },
      { player_state: 3, team: "Blue", agent_en: "Jett", agent_zh: "捷风" },
    ],
    frames: [...clove, ...frames(3, T0, T1, true)],
    utility: [],
    utility_active: [],
    utility_points: [],
    kills,
    shots: [],
  };
}
const key = (kind: KeyRound["kind"], t: number | null, extra: Partial<KeyRound> = {}): KeyRound => ({
  kind,
  r: 5,
  t,
  won: false,
  a: "Red Clove",
  ...extra,
});
const ME = "Red Clove";
/** The spans without the KeyRound object, for compact comparisons. */
const flat = (s: KeySpan[]) => s.map(({ k, ...rest }) => ({ kind: k.kind, ...rest }));

// alive all round
const allAlive = round(frames(1, T0, T1, true), []);
// dies at 70,000 for good (corpse frames to 72,800, then nothing)
const diesAt70 = round(
  [...frames(1, T0, 70000, true), ...frames(1, 70200, 72800, false)],
  [kill(70000, 1)],
);
// Clove-like self-revive: down at 60,000, dead frames to 61,000, alive again from 61,200 (no gap in movement), killed
// for good at 75,000
const cloveRevive = round(
  [...frames(1, T0, 60000, true), ...frames(1, 60200, 61000, false), ...frames(1, 61200, 75000, true), ...frames(1, 75200, 77800, false)],
  [kill(60000, 1), kill(75000, 1)],
);
// Sage-like revive: down at 60,000, corpse frames to 62,800, no frames at all until 70,000, then alive to the end
const sageRevive = round(
  [...frames(1, T0, 60000, true), ...frames(1, 60200, 62800, false), ...frames(1, 70000, T1, true)],
  [kill(60000, 1)],
);
// LIFE-3s corpse: a span exactly 3 s after the death that replay_frames counts dead (alive false): no revive
const corpseSpan = round(
  [...frames(1, T0, 60000, true), ...frames(1, 60200, 67000, false)],
  [kill(60000, 1)],
);
// a frame inside the detector's 50 ms grace is still alive without any revive
const graceFrame = round(
  [...frames(1, T0, 60000, true), { t: 60020, player_state: 1, u: 0.5, v: 0.5, angle: 0, alive: true }, ...frames(1, 60220, 62820, false)],
  [kill(60000, 1)],
);
// revived only after the round's end (no revive: Life takes revives up to the round end)
const lateRevive = round(
  [...frames(1, T0, 60000, true), ...frames(1, 60200, 62800, false), ...frames(1, 98200, T1, true)],
  [kill(60000, 1)],
);

test("stateOf finds the replay player of a 'Team Agent' label and nothing for another", () => {
  const ix = indexReplay(allAlive);
  assert.equal(stateOf(ix, "Red Clove"), 1);
  assert.equal(stateOf(ix, "Blue Jett"), 3);
  assert.equal(stateOf(ix, "Blue Clove"), undefined);
});

test("the grace constant is the detector's 50 ms and the lead-in is 3 s", () => {
  assert.equal(DEATH_GRACE_MS, 50);
  assert.equal(KEY_LEAD_MS, 3000);
});

test("first kill and first death are points at their time", () => {
  const ix = indexReplay(allAlive);
  assert.deepEqual(flat(keySpans([key("first_kill", 20000)], ix, ME)), [{ kind: "first_kill", start: 20000, end: null }]);
  assert.deepEqual(flat(keySpans([key("first_death", 21000)], ix, ME)), [{ kind: "first_death", start: 21000, end: null }]);
});

test("a clutch is a band from its kill to the player's death", () => {
  const ix = indexReplay(diesAt70);
  assert.deepEqual(flat(keySpans([key("clutch", 50000)], ix, ME)), [
    { kind: "clutch", start: 50000, end: 70000, endBy: "death", revived: [] },
  ]);
});

test("a clutch the player survives ends at the round's end (end_ms, not t1)", () => {
  const ix = indexReplay(allAlive);
  assert.deepEqual(flat(keySpans([key("clutch", 50000)], ix, ME)), [
    { kind: "clutch", start: 50000, end: 98000, endBy: "end", revived: [] },
  ]);
});

test("Clove-like self-revive: the band runs on to the final death and names the undone death", () => {
  const ix = indexReplay(cloveRevive);
  assert.deepEqual(flat(keySpans([key("clutch", 50000)], ix, ME)), [
    { kind: "clutch", start: 50000, end: 75000, endBy: "death", revived: [60000] },
  ]);
  assert.deepEqual(deathsFrom(ix, 1, T0), { revived: [60000], final: 75000 });
});

test("Sage-like revive after a gap: the band runs to the round's end", () => {
  const ix = indexReplay(sageRevive);
  assert.deepEqual(flat(keySpans([key("clutch", 50000)], ix, ME)), [
    { kind: "clutch", start: 50000, end: 98000, endBy: "end", revived: [60000] },
  ]);
});

test("dead frames after a death (corpse, LIFE-3s span) and a frame inside the 50 ms grace are no revive", () => {
  for (const r of [corpseSpan, graceFrame]) {
    assert.deepEqual(flat(keySpans([key("clutch", 50000)], indexReplay(r), ME)), [
      { kind: "clutch", start: 50000, end: 60000, endBy: "death", revived: [] },
    ]);
  }
});

test("alive frames only after the round's end are no revive", () => {
  assert.deepEqual(deathsFrom(indexReplay(lateRevive), 1, T0), { revived: [], final: 60000 });
});

test("a death before the clutch's kill does not end the band", () => {
  // the Clove-like round: the 60,000 death is before a clutch that starts at 65,000 (after the revive)
  const ix = indexReplay(cloveRevive);
  assert.deepEqual(flat(keySpans([key("clutch", 65000)], ix, ME)), [
    { kind: "clutch", start: 65000, end: 75000, endBy: "death", revived: [] },
  ]);
});

test("the last round: a point at the final death; alive at the end, or no death in part B: caption only", () => {
  assert.deepEqual(flat(keySpans([key("last", END, { died: "0:30" })], indexReplay(diesAt70), ME)), [
    { kind: "last", start: 70000, end: null, revived: [] },
  ]);
  // revived once, killed for good later: the point is the final death and the undone death is named
  assert.deepEqual(flat(keySpans([key("last", END, { died: "0:40" })], indexReplay(cloveRevive), ME)), [
    { kind: "last", start: 75000, end: null, revived: [60000] },
  ]);
  // part B says died (first death by an opponent), the replay shows a revive and the player alive at the end
  assert.deepEqual(flat(keySpans([key("last", END, { died: "0:40" })], indexReplay(sageRevive), ME)), [
    { kind: "last", start: null, end: null, revived: [60000] },
  ]);
  assert.deepEqual(flat(keySpans([key("last", END, { died: null })], indexReplay(allAlive), ME)), [
    { kind: "last", start: null, end: null, revived: [] },
  ]);
});

test("t == null is caption only, for every kind but the last round (which reads the replay)", () => {
  const ix = indexReplay(diesAt70);
  assert.deepEqual(flat(keySpans([key("clutch", null), key("first_kill", null), key("first_death", null)], ix, ME)), [
    { kind: "clutch", start: null, end: null },
    { kind: "first_kill", start: null, end: null },
    { kind: "first_death", start: null, end: null },
  ]);
});

test("times outside the round are clamped to [t0, t1]", () => {
  const ix = indexReplay(allAlive);
  assert.deepEqual(flat(keySpans([key("first_kill", 200), key("first_death", 150000)], ix, ME)), [
    { kind: "first_kill", start: 1000, end: null },
    { kind: "first_death", start: 101000, end: null },
  ]);
});

test("a player missing from the replay: points stay, a clutch runs to the round's end", () => {
  const ix = indexReplay(allAlive);
  assert.deepEqual(flat(keySpans([key("clutch", 50000), key("last", END, { died: "0:10" })], ix, "Blue Clove")), [
    { kind: "clutch", start: 50000, end: 98000, endBy: "end", revived: [] },
    { kind: "last", start: null, end: null, revived: [] },
  ]);
});

test("moments are sorted by time and the ones without a time come last", () => {
  const ix = indexReplay(diesAt70);
  const got = keySpans(
    [key("last", END, { died: "0:30" }), key("clutch", null), key("first_death", 30000), key("clutch", 50000)],
    ix,
    ME,
  );
  assert.deepEqual(
    got.map((s) => [s.k.kind, s.start]),
    [
      ["first_death", 30000],
      ["clutch", 50000],
      ["last", 70000],
      ["clutch", null],
    ],
  );
});

test("the lead-in is 3 s before the first timed moment (or the given one), clamped at the round's start", () => {
  const ix = indexReplay(diesAt70);
  const spans = keySpans([key("clutch", null), key("first_kill", 20000), key("clutch", 50000)], ix, ME);
  assert.equal(leadIn(spans, T0), 17000);
  assert.equal(leadIn(spans, T0, 50000), 47000);
  assert.equal(leadIn(keySpans([key("first_kill", 2500)], ix, ME), T0), 1000);
  assert.equal(leadIn(keySpans([key("clutch", null)], ix, ME), T0), undefined);
});

test("prev / next key moment and the caption's current moment", () => {
  const ix = indexReplay(diesAt70);
  const spans = keySpans([key("first_kill", 20000), key("clutch", 50000), key("clutch", null)], ix, ME);
  // before, on (1 ms slack) and between the moments
  assert.equal(keyStep(spans, 10000, 1), 20000);
  assert.equal(keyStep(spans, 10000, -1), undefined);
  assert.equal(keyStep(spans, 20000, 1), 50000);
  assert.equal(keyStep(spans, 20000, -1), undefined);
  assert.equal(keyStep(spans, 20001, -1), undefined);
  assert.equal(keyStep(spans, 20002, -1), 20000);
  assert.equal(keyStep(spans, 60000, -1), 50000);
  assert.equal(keyStep(spans, 60000, 1), undefined);
  assert.equal(currentKey(spans, 10000), 0);
  assert.equal(currentKey(spans, 19999), 0);
  assert.equal(currentKey(spans, 49999), 1);
  assert.equal(currentKey(spans, 80000), 1);
});

// ---------------------------------------------------------------------------------------------------------------
// POL-1b fix 1. Clocks by hand: buy_end = 1,500, so the timer at match ms t is ceil((100,000 - (t - 1,500)) / 1,000)
// seconds: 70,000 → 0:32, 75,000 → 0:27, 60,000 → 0:42, 98,000 → 0:04, 50,000 → 0:52. After a plant: "+N.N" s since it.
// ---------------------------------------------------------------------------------------------------------------
const fall = (t: number, victim: number): Kill => ({ ...kill(t, victim), killer: null, weapon: "fall" });
// falls to death at 70,000: part B's kill events leave falls out (died null), the replay's kills have it
const fallAt70 = round([...frames(1, T0, 70000, true), ...frames(1, 70200, 72800, false)], [fall(70000, 1)]);
/** A round planted at 60,000 that runs to 140,000 (the round timer runs out at 101,500). */
function planted(r: RoundReplay): RoundReplay {
  return { ...r, round: { ...r.round, plant_ms: 60000, end_ms: 140000, t1: 143000 } };
}
// planted; a clutch from 95,000; killed for good at 130,000 (28.5 s after the timer ran out)
const postPlant = planted(round([...frames(1, T0, 130000, true), ...frames(1, 130200, 133000, false)], [kill(130000, 1)]));

test("S6: a fall in the last round is its point, and the caption carries the replay's death clock (part B: died null)", () => {
  const got = keySpans([key("last", END, { died: null })], indexReplay(fallAt70), ME);
  assert.deepEqual(flat(got), [{ kind: "last", start: 70000, end: null, revived: [] }]);
  assert.equal(got[0].k.died, "0:32");
  // part B's own clock wins when it has one; nothing invented for a player alive at the end
  assert.equal(keySpans([key("last", END, { died: "0:30" })], indexReplay(diesAt70), ME)[0].k.died, "0:30");
  assert.equal(keySpans([key("last", END, { died: null })], indexReplay(allAlive), ME)[0].k.died, null);
});

test("S7: key-moment clocks are the plant-aware round time (`+N.N` after the plant), never a stuck 0:00", () => {
  const ix = indexReplay(postPlant);
  assert.equal(keyClock(ix, 50000), "0:52");
  assert.equal(keyClock(ix, 60000), "+0.0");
  assert.equal(keyClock(ix, 130000), "+70.0");
  const [clutch] = keySpans([key("clutch", 95000)], ix, ME);
  assert.deepEqual(flat([clutch]), [{ kind: "clutch", start: 95000, end: 130000, endBy: "death", revived: [] }]);
  assert.deepEqual(keyNote(clutch, ix), { key: "replay.key_end_death", vars: { clock: "+70.0" } });
});

test("one note per moment: clutch end, clutch end after a revive, last round after a revive; none otherwise", () => {
  const note = (r: RoundReplay, k: KeyRound) => keyNote(keySpans([k], indexReplay(r), ME)[0], indexReplay(r));
  assert.deepEqual(note(diesAt70, key("clutch", 50000)), { key: "replay.key_end_death", vars: { clock: "0:32" } });
  assert.deepEqual(note(allAlive, key("clutch", 50000)), { key: "replay.key_end_round", vars: { clock: "0:04" } });
  assert.deepEqual(note(cloveRevive, key("clutch", 50000)), { key: "replay.key_end_death_revived", vars: { clock: "0:27", down: "0:42" } });
  assert.deepEqual(note(sageRevive, key("clutch", 50000)), { key: "replay.key_end_round_revived", vars: { clock: "0:04", down: "0:42" } });
  assert.deepEqual(note(cloveRevive, key("last", END, { died: "0:42" })), { key: "replay.key_last_revived_died", vars: { clock: "0:27" } });
  assert.deepEqual(note(sageRevive, key("last", END, { died: "0:42" })), { key: "replay.key_last_revived_alive", vars: {} });
  assert.equal(note(diesAt70, key("last", END, { died: "0:32" })), undefined);
  assert.equal(note(diesAt70, key("first_kill", 20000)), undefined);
});

test("a clutch that starts past the round's end is never a negative-width band", () => {
  assert.deepEqual(flat(keySpans([key("clutch", 150000)], indexReplay(allAlive), ME)), [
    { kind: "clutch", start: 101000, end: 101000, endBy: "end", revived: [] },
  ]);
});

test("S5: where a key round opens and first pauses — the round's first moment, or the moment a card names", () => {
  const ix = indexReplay(diesAt70);
  const fk = key("first_kill", 20000), clutch = key("clutch", 50000), last = key("last", END, { died: "0:32" });
  const spans = keySpans([fk, clutch, last], ix, ME);
  // a round chip: 3 s before the first moment, playing, first pause there
  assert.deepEqual(openPlan(spans, T0), { at: 17000, play: true, pauseAt: 20000 });
  // the last round's card: its own place is the final death (70,000), not part B's round-end time (98,000)
  assert.deepEqual(openPlan(spans, T0, last), { at: 67000, play: true, pauseAt: 70000, pinned: 2, pinUntil: 70000 });
  assert.deepEqual(openPlan(spans, T0, clutch), { at: 47000, play: true, pauseAt: 50000, pinned: 1, pinUntil: 50000 });
  // reduced motion: at the moment, paused
  assert.deepEqual(openPlan(spans, T0, last, true), { at: 70000, play: false, pinned: 2, pinUntil: 70000 });
  assert.deepEqual(openPlan(spans, T0, undefined, true), { at: 20000, play: false });
  // another moment inside the chosen one's lead-in does not take the first pause
  const close = keySpans([key("first_kill", 48000), clutch], ix, ME);
  assert.deepEqual(openPlan(close, T0, clutch), { at: 47000, play: true, pauseAt: 50000, pinned: 1, pinUntil: 50000 });
  // a chosen moment without a place (alive at the end): the round start, paused, its caption shown
  const alive = keySpans([clutch, key("last", END, { died: null })], indexReplay(allAlive), ME);
  assert.deepEqual(openPlan(alive, T0, key("last", END, { died: null })), { at: 1000, play: false, pinned: 1, pinUntil: 1000 });
  // the lead-in stops at the round's start; no timed moment and none chosen: not a key opening
  assert.deepEqual(openPlan(keySpans([key("first_kill", 2500)], ix, ME), T0), { at: 1000, play: true, pauseAt: 2500 });
  assert.equal(openPlan(keySpans([key("clutch", null)], ix, ME), T0), undefined);
  // the card's moment is found even when keySpans hands back a copy (a fall: the replay's clock filled in)
  const fallLast = key("last", END, { died: null });
  const fallSpans = keySpans([fallLast], indexReplay(fallAt70), ME);
  assert.notEqual(fallSpans[0].k, fallLast);
  assert.ok(sameKey(fallSpans[0].k, fallLast));
  assert.deepEqual(openPlan(fallSpans, T0, fallLast), { at: 67000, play: true, pauseAt: 70000, pinned: 0, pinUntil: 70000 });
});
