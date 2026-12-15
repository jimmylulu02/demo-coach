export interface Callout {
  u: number;
  v: number;
  lane: string;
  region: string;
}
declare const __DC_REPLAY_CALLOUTS__: Record<string, Callout[]>;
export const mapCallouts =
  typeof __DC_REPLAY_CALLOUTS__ === "undefined" ? {} : __DC_REPLAY_CALLOUTS__;

// These checked-in reference CSVs contain no quoted fields. Fail on format drift.
function csv(source: string): Record<string, string>[] {
  const [head, ...lines] = source.trim().split(/\r?\n/),
    columns = head.split(",");
  return lines.filter(Boolean).map((line) => {
    const cells = line.split(",");
    if (line.includes('"') || cells.length !== columns.length)
      throw Error("Unsupported replay map reference CSV format");
    return Object.fromEntries(columns.map((key, i) => [key, cells[i]]));
  });
}
export function parseMapCallouts(
  transforms: string,
  callouts: string,
): Record<string, Callout[]> {
  const maps = new Map(csv(transforms).map((m) => [m.map_codename, m]));
  const out: Record<string, Callout[]> = {};
  for (const c of csv(callouts)) {
    const m = maps.get(c.map_codename);
    if (!m) continue;
    const u = Number(c.y) * Number(m.x_multiplier) + Number(m.x_scalar_add);
    const v = Number(c.x) * Number(m.y_multiplier) + Number(m.y_scalar_add);
    if (!Number.isFinite(u) || !Number.isFinite(v))
      throw Error("Invalid replay callout transform");
    (out[c.map_codename] ??= []).push({
      u,
      v,
      lane: c.super_region,
      region: c.region_en,
    });
  }
  return out;
}
export function nearestCallout(
  map: string,
  u: number,
  v: number,
  all = mapCallouts,
): Callout | undefined {
  return all[map]?.reduce<Callout | undefined>(
    (best, c) =>
      !best ||
      (c.u - u) ** 2 + (c.v - v) ** 2 < (best.u - u) ** 2 + (best.v - v) ** 2
        ? c
        : best,
    undefined,
  );
}
