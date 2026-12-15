// TD-2 R8 (docs/TACTICS_LEVELS.md 0): the one clock for every displayed round time of the level facts. The twin of the
// engine's `stat::round_time` / `stat::tenths` (`dto_time`), tested on the same table
// (`engine/tests/round_clock_table.json`, `app/tests/round-clock.test.ts`). The facts store match ms; this formats
// them. A "seconds left" is never computed any other way (no `Math.round`).

/** "N.N" seconds from integer ms, half away from zero (`stat::tenths`). */
export function tenths(ms: number): string {
  const q = Math.floor((Math.abs(ms) + 50) / 100);
  return `${ms < 0 ? "-" : ""}${Math.floor(q / 10)}.${q % 10}`;
}

/** The round timer `m:ss` at match ms `ms`: 100 s from the buy phase's end, rounded up, never below 0. */
export function clock(ms: number, buyEnd: number): string {
  const left = Math.max(0, Math.ceil((100000 - (ms - buyEnd)) / 1000));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/** The displayed round time: the timer before the round's plant, `+N.N` from the plant on. */
export function roundTime(ms: number, buyEnd: number, plant: number | null | undefined): string {
  return plant != null && ms >= plant ? `+${tenths(ms - plant)}` : clock(ms, buyEnd);
}
