// docs/NAV_EXPORT_SPEC.md: the report → round review link. Round trip, every field, bad input, and the
// opening plan on real rows (03a473ff Blue R13 trimmed: ids, kinds, times and views only).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeLink,
  LinkInvalid,
  openPlan,
  parseLink,
  parseQuery,
  PRINCIPLES,
  resolveAlias,
  type ReviewRow,
  type RoundLink,
} from "../src/round-link";

// The real row of 03a473ff Blue R13 (TA-2b app rows), trimmed to what the opener reads.
const R13: ReviewRow = {
  v: 3,
  team: "Blue",
  r: 13,
  state: "ok",
  moments: [
    {
      id: "entry:13",
      k: "entry",
      t: 1229905,
      c: [
        ["exec", "exec:13", 1230866],
        ["entry", "entry:13", 1229905],
      ],
    },
    { id: "kill:97", k: "first_blood", t: 1230123 },
    { id: "kill:98", k: "untraded", t: 1232408 },
    {
      id: "kill:98+3s",
      k: "untraded3",
      t: 1235408,
      c: [["kill", "kill:98", 1232408]],
    },
    { id: "clutch:101", k: "clutch", t: 1246519 },
    { id: "end:13", k: "end", t: 1248673 },
  ],
  views: [
    { p: "exec_smoke_and_flash", st: "sim", anchor: "entry:13" },
    { p: "entry_trade_spacing", st: "cue", anchor: "kill:98" },
    { p: "entry_flash_timing", st: "cue", anchor: "entry:13" },
    { p: "entry_not_dry", st: "cue", anchor: "entry:13" },
  ],
};
// 03a473ff Blue R5: retake_together only gives text (0-1 arrivals).
const R5: ReviewRow = {
  v: 3,
  team: "Blue",
  r: 5,
  state: "ok",
  moments: [
    { id: "plant:5", k: "plant", t: 0 },
    { id: "arrival:1", k: "arrival", t: 5000 },
  ],
  views: [{ p: "retake_together", st: "text", anchor: "arrival:1" }],
};
const rows = (...r: ReviewRow[]) => ({ kind: "rows" as const, version: 3, rows: r });

const TRADE: RoundLink = {
  m: "03a473ff",
  team: "Blue",
  r: 13,
  p: "entry_trade_spacing",
  a: "kill:98",
};
const EXEC: RoundLink = {
  m: "03a473ff",
  team: "Blue",
  r: 13,
  p: "exec_smoke_and_flash",
  a: "entry:13",
  sub: "exec:13",
};

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof LinkInvalid) return e.code;
    throw e;
  }
  return "ok";
};

test("round trip: every field, with and without the optional ones", () => {
  const all: RoundLink[] = [
    TRADE,
    EXEC,
    { m: "03a473ff", team: "Red", r: 24, p: "retake_together" },
    {
      m: "f951cd7b-long.id_1",
      team: "Red",
      r: 99,
      p: "def_rotate_on_signals",
      a: "left:Red KAY/O:2445945",
    },
    ...PRINCIPLES.map((p) => ({ m: "1a35fead", team: "Red" as const, r: 1, p })),
  ];
  for (const link of all) {
    const route = encodeLink(link);
    assert.deepEqual(parseLink(route), link, route);
    assert.deepEqual(parseLink("#" + route), link);
  }
});

test("the exact route of the trade card (principle differs from the round default)", () => {
  assert.equal(
    encodeLink(TRADE),
    "/match/03a473ff/report/review?v=1&team=Blue&r=13&p=entry_trade_spacing&a=kill%3A98",
  );
  assert.equal(
    encodeLink(EXEC),
    "/match/03a473ff/report/review?v=1&team=Blue&r=13&p=exec_smoke_and_flash&a=entry%3A13&sub=exec%3A13",
  );
  // Spaces and slashes in agent labels survive.
  const left = encodeLink({ ...TRADE, p: "def_rotate_on_signals", a: "left:Red KAY/O:1" });
  assert.ok(left.endsWith("a=left%3ARed+KAY%2FO%3A1"), left);
});

test("the report's own player parameter is ignored, not a link field", () => {
  const q = new URLSearchParams("player=Blue+Sage&v=1&team=Blue&r=13&p=entry_trade_spacing&a=kill%3A98");
  assert.deepEqual(parseQuery("03a473ff", q), TRADE);
});

test("bad input: one code per problem", () => {
  const ok = "v=1&team=Blue&r=13&p=entry_trade_spacing";
  const cases: [string, string][] = [
    ["/match/03a473ff/report/rounds?" + ok, "not_review"],
    ["/combined/review?" + ok, "not_review"],
    ["/match/03a473ff/report/review?" + ok.replace("v=1", "v=2"), "bad_version"],
    ["/match/03a473ff/report/review?" + ok.replace("v=1&", ""), "bad_version"],
    ["/match/%E0%A4%A/report/review?" + ok, "bad_match"],
    ["/match/..%2F..%2Fx/report/review?" + ok, "bad_match"],
    ["/match/03a473ff/report/review?" + ok.replace("Blue", "blue"), "bad_team"],
    ["/match/03a473ff/report/review?" + ok.replace("Blue", "us"), "bad_team"],
    ["/match/03a473ff/report/review?" + ok.replace("r=13", "r=0"), "bad_round"],
    ["/match/03a473ff/report/review?" + ok.replace("r=13", "r=013"), "bad_round"],
    ["/match/03a473ff/report/review?" + ok.replace("r=13", "r=1.5"), "bad_round"],
    ["/match/03a473ff/report/review?" + ok.replace("r=13", "r=100"), "bad_round"],
    ["/match/03a473ff/report/review?" + ok.replace("r=13", "r="), "bad_round"],
    ["/match/03a473ff/report/review?" + ok.replace("entry_trade_spacing", "trade"), "bad_principle"],
    ["/match/03a473ff/report/review?" + ok.replace("entry_trade_spacing", ""), "bad_principle"],
    ["/match/03a473ff/report/review?" + ok + "&a=98", "bad_anchor"],
    ["/match/03a473ff/report/review?" + ok + "&a=kill%3A98%3Cscript%3E", "bad_anchor"],
    ["/match/03a473ff/report/review?" + ok + "&a=kill%3A1&sub=exec", "bad_sub"],
    ["/match/03a473ff/report/review?" + ok + "&a=kill%3A1&sub=kill%3A1", "bad_sub"],
    ["/match/03a473ff/report/review?" + ok + "&sub=exec%3A13", "sub_without_anchor"],
    ["/match/03a473ff/report/review?" + ok + "&r=14", "duplicate_field"],
    ["/match/03a473ff/report/review?" + ok + "&x=1", "unknown_field"],
    ["/match/03a473ff/report/review?" + ok + "&m=M2", "unknown_field"],
  ];
  for (const [route, want] of cases) assert.equal(code(() => parseLink(route)), want, route);
  // The emitter refuses what would not parse back.
  assert.equal(code(() => encodeLink({ ...TRADE, m: "M 2" })), "bad_match");
  assert.equal(code(() => encodeLink({ ...TRADE, r: 0 })), "bad_round");
  assert.equal(code(() => encodeLink({ ...TRADE, a: undefined, sub: "exec:13" })), "sub_without_anchor");
  assert.equal(code(() => encodeLink({ ...TRADE, team: "Green" as any })), "bad_team");
});

test("aliases resolve to the real match ID before a link is made", () => {
  const aliases = { M1: { m: "e79d7399", team: "Blue" as const }, M2: { m: "ddbfe841", team: "Red" as const } };
  assert.deepEqual(resolveAlias(aliases, "M2"), { m: "ddbfe841", team: "Red" });
  assert.equal(code(() => resolveAlias(aliases, "M3")), "bad_match");
  const { m, team } = resolveAlias(aliases, "M2");
  assert.ok(encodeLink({ m, team, r: 4, p: "entry_not_dry" }).startsWith("/match/ddbfe841/"));
});

test("open: the trade card selects its own principle, not the round default", () => {
  const plan = openPlan(TRADE, rows(R13));
  assert.deepEqual(plan, {
    read: "ok",
    round: 13,
    view: 1,
    fallback: false,
    textOnly: false,
    moment: 2,
    t: 1232408,
  });
  // Without a link the page would open view 0 (exec_smoke_and_flash), the round default.
  assert.equal(R13.views![0].p, "exec_smoke_and_flash");
});

test("open: the merged sub-anchor starts the clock at its own time", () => {
  const plan = openPlan(EXEC, rows(R13));
  assert.equal(plan.read, "ok");
  if (plan.read !== "ok") return;
  assert.equal(plan.moment, 0); // entry:13 is highlighted
  assert.equal(plan.t, 1230866); // exec:13's own time, not entry:13's 1229905
  // An emitter that put the component itself in a resolves the same way.
  const older = openPlan({ ...EXEC, a: "exec:13", sub: undefined }, rows(R13));
  assert.equal(older.read === "ok" && older.t, 1230866);
  // Anchor alone: the top-level time.
  const plain = openPlan({ ...EXEC, sub: undefined }, rows(R13));
  assert.equal(plain.read === "ok" && plain.t, 1229905);
});

test("open: text-only principle, principle not a candidate, unknown anchor", () => {
  const text = openPlan({ m: "03a473ff", team: "Blue", r: 5, p: "retake_together", a: "arrival:1" }, rows(R5));
  assert.deepEqual(text, { read: "ok", round: 5, view: 0, fallback: false, textOnly: true, moment: 1, t: 5000 });
  const other = openPlan({ ...TRADE, p: "postplant_keep_util", a: undefined }, rows(R13));
  assert.deepEqual(other, { read: "ok", round: 13, view: 0, fallback: true, textOnly: false, moment: null, t: null });
  const lost = openPlan({ ...TRADE, a: "kill:999" }, rows(R13));
  assert.equal(lost.read === "ok" && lost.moment, null);
});

test("open: read states before anything else (ROUND_REPLAY A.7)", () => {
  assert.deepEqual(openPlan(TRADE, { kind: "missing" }), { read: "missing" });
  assert.deepEqual(openPlan(TRADE, { kind: "unsupported_map" }), { read: "unsupported_map" });
  assert.deepEqual(openPlan(TRADE, { kind: "rows", version: 2, rows: [R13] }), { read: "old_version" });
  assert.deepEqual(openPlan(TRADE, rows({ ...R13, v: 2 })), { read: "old_version" });
  // A missing round is "no data", never round 1.
  assert.deepEqual(openPlan(TRADE, rows(R5)), { read: "missing" });
  assert.deepEqual(openPlan(TRADE, rows({ ...R13, state: "nothing", views: [] })), {
    read: "nothing",
    round: 13,
    fallback: true,
  });
  assert.deepEqual(openPlan(TRADE, rows({ ...R13, state: "not_assessed", views: [] })), {
    read: "not_assessed",
    round: 13,
    fallback: true,
  });
});

test("a key-round link has no principle: default view, anchor still highlighted (TA-4 proto r1)", () => {
  // The "我自己" part links a clutch / first kill: no principle, a = the moment.
  const KEY: RoundLink = { m: "03a473ff", team: "Blue", r: 13, a: "kill:98" };
  const route = encodeLink(KEY);
  assert.equal(route, "/match/03a473ff/report/review?v=1&team=Blue&r=13&a=kill%3A98");
  assert.deepEqual(parseLink(route), KEY);
  const plan = openPlan(KEY, rows(R13));
  assert.equal(plan.read, "ok");
  if (plan.read !== "ok") return;
  assert.equal(plan.view, 0); // the round default, not a principle's view
  assert.equal(plan.fallback, false); // nothing was asked for, so nothing fell back
  assert.equal(plan.moment, 2);
  assert.equal(plan.t, 1232408);
  // An empty p is still a bad principle; a row without candidates opens without a fallback note.
  assert.equal(code(() => parseLink(route + "&p=")), "bad_principle");
  const quiet = openPlan(KEY, rows({ ...R13, state: "nothing", views: [] }));
  assert.deepEqual(quiet, { read: "nothing", round: 13, fallback: false });
});
