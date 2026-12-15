// TD-2 R8: the TypeScript round clock equals the engine's (`stat::round_time` / `tenths`) on the shared fixed table.
// The engine side is engine/tests/round_clock.rs; both read engine/tests/round_clock_table.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import table from "../../engine/tests/round_clock_table.json";
import { clock, roundTime, tenths } from "../src/round-clock";

test("R8: one round clock, the engine's table", () => {
  for (const x of table.time) assert.equal(roundTime(x.ms, table.buy_end, x.plant), x.want, JSON.stringify(x));
  for (const x of table.tenths) assert.equal(tenths(x.ms), x.want, JSON.stringify(x));
  assert.ok(table.time.length + table.tenths.length >= 30);
});

test("R8: 03a473ff Red R8, the execute 600 ms after the barrier reads 1:40 (no Math.round)", () => {
  assert.equal(clock(50600, 50000), "1:40");
  // the prototype's left_s = round(100 - 0.6) = 99 disagreed with the clock
  assert.notEqual(String(Math.round(100 - 0.6)), "100");
});
