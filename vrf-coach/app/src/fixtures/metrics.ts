// P3-1 fixture metadata copied from the final SELECTs in 61–65 SQL; P3-2 supplies it at runtime.
const definitions: Record<string, [number, "higher" | "lower" | "none"]> = {
  "aim.hs_pct": [30, "higher"],
  "aim.crosshair_angle": [15, "lower"],
  "aim.crosshair_pitch_abs": [15, "lower"],
  "aim.crosshair_pitch_bias": [15, "none"],
  "aim.flick_share": [15, "none"],
  "aim.flick_hit_pct": [10, "higher"],
  "aim.precise_hit_pct": [15, "higher"],
  "aim.recovery_pct": [10, "higher"],
  "aim.recovery_ms": [8, "lower"],
  "trigger.long_spray_pct": [10, "lower"],
  "trigger.excess_bullet_pct": [50, "lower"],
  "trigger.settle_ms": [15, "none"],
  "trigger.still_hit_pct.rifle": [15, "none"],
  "trigger.moving_hit_pct.rifle": [10, "none"],
  "duels.mutual_win_pct": [8, "higher"],
  "duels.ttk_ms": [8, "lower"],
  "duels.no_return_fire_pct": [8, "lower"],
  "duels.untraded_death_pct": [8, "lower"],
  "duels.opening_win_pct": [5, "higher"],
  "positioning.isolated_death_pct": [8, "lower"],
  "positioning.early_death_pct.attack": [8, "lower"],
  "positioning.teammate_dist_m": [8, "none"],
  "economy.desync_pct": [8, "lower"],
};
export function metadata(metric: string) {
  let entry = definitions[metric];
  if (!entry && /^aim\.(first_bullet_pct|hs_pct|accuracy)\./.test(metric))
    entry = [metric.includes("accuracy") ? 50 : 20, "higher"];
  if (
    !entry &&
    /^trigger\.(moving_first_shot_pct|decel_first_shot_pct)\./.test(metric)
  )
    entry = [20, "lower"];
  if (!entry) throw Error(`Missing fixture metric metadata: ${metric}`);
  return { min_n: entry[0], better: entry[1], trend: [] };
}
