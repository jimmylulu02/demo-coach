// TA-4 phase 3 (TA-4e): the static schematics of an exported team section (docs/NAV_EXPORT_SPEC.md 3,
// docs/TEAM_ASSESSMENT.md 3.7, 3.8). Each card exports the stored `team_schematics` row of its own principle at its
// lead round (key "<lead_round>:<principle>"), drawn by `schematic.tsx` in the fix state (the overlay picture: actual
// layer + dashed correction layer, legend, numbered key, limit line). No other principle's picture stands in; a card
// without one exports its text only (a bad card also writes "这一回合没有示意图").
//
// The figures are drawn while the export is prepared and live only in memory and in the user's own export file: the
// SVG holds drawn pixels, never the stored coordinate arrays. The map is an <img> layered under the SVG (the export
// scanner admits no SVG <image>), placed in percent of the picture so it scales with it.
import { WIDTHS, THEMES, orderCallouts, renderSchematic, storedScene, type DrawState, type Rendered, type StoredSchematics, type Theme } from "./schematic";
import { mapCallouts, type Callout } from "./replay-map";
import { Texts } from "./tactics";
import type { Lang } from "./i18n";
import type { Item, Section } from "./teamwork-build";

export interface ExportFigure {
  key: string;
  theme: Theme;
  /** The map image (data:image/png) or null: the picture is drawn on the plain background then. */
  map: string | null;
  desktop: Rendered;
  mobile: Rendered;
}
/** Per team ("Red" / "Blue"), the figure of each card by its key "<lead_round>:<principle>". */
export type ExportFigures = Record<string, Record<string, ExportFigure>>;

/** The figure key of a single-match card: its lead round and its own principle (never another principle's). */
export function figureKey(item: Item): string | null {
  const l = item.lead;
  if (l == null || Array.isArray(l)) return null;
  return `${l}:${item.principle}`;
}

/** Fix 2 (Review 2, block 2): per team, the figure keys the export can draw: its "ok" section's cards, each by its own
 * lead round and principle. The page asks `team_schematics` for these keys only, so the native side returns no other
 * row (no other round's coordinates reach the page); `buildFigures` draws from the same cards. */
export function exportKeys(sections: Partial<Record<string, Section>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [team, section] of Object.entries(sections)) {
    if (!section || section.status !== "ok") continue;
    const keys = section.items.filter((i) => i.place === "card").map(figureKey);
    out[team] = [...new Set(keys.filter((k): k is string => k != null))];
  }
  return out;
}

export interface FigureInput {
  lang: Lang;
  sections: Partial<Record<string, Section>>;
  /** The native `team_schematics` answer of each team. */
  schematics: Partial<Record<string, StoredSchematics>>;
  map: string | null;
  callouts?: Record<string, Callout[]>;
  state?: DrawState;
  theme?: Theme;
}

/** Every exported card's figure; cards whose own row is missing (or old / unsupported data) get none. */
export function buildFigures(input: FigureInput): ExportFigures {
  const { lang, sections, schematics, map, state = "fix", theme = "light" } = input;
  const out: ExportFigures = {};
  for (const [team, section] of Object.entries(sections)) {
    const stored = schematics[team];
    out[team] = {};
    if (!section || section.status !== "ok" || !stored || stored.state !== "ok" || !stored.map || !stored.x_multiplier)
      continue;
    const tx = new Texts(lang, stored.map);
    const name = (eng: string) => tx.agent(eng);
    const callouts = orderCallouts((input.callouts ?? mapCallouts)[stored.map] ?? []).map((c) => ({
      u: c.u,
      v: c.v,
      text: tx.place(c.lane, c.region),
    }));
    for (const item of section.items) {
      if (item.place !== "card") continue;
      const key = figureKey(item);
      const row = key && stored.rows.find((r) => `${r.round}:${r.principle}` === key);
      if (!key || !row) continue;
      const scene = storedScene(lang, row, team, stored.x_multiplier, callouts, name);
      const draw = (w: number) => renderSchematic(scene, theme, w, state, { background: false, gate: true });
      out[team][key] = { key, theme, map, desktop: draw(WIDTHS.desktop), mobile: draw(WIDTHS.mobile) };
    }
  }
  return out;
}

const pct = (x: number) => `${(x * 100).toFixed(4)}%`;

/** One exported picture: desktop and phone variants (the stylesheet shows the one that fits), the map under each. */
export function SchematicFigure({ fig }: { fig: ExportFigure }) {
  const C = THEMES[fig.theme];
  return (
    <div className="ta-fig" data-figure={fig.key}>
      {(["desktop", "mobile"] as const).map((variant) => {
        const r = fig[variant];
        const { width, height, headH, crop, scale } = r.layout;
        return (
          <div
            key={variant}
            className={`ta-fig-v ta-fig-${variant}`}
            data-variant={variant}
            style={{ maxWidth: width, background: C.bg }}
          >
            {fig.map && (
              <div className="ta-fig-map" style={{ top: pct(headH / height), height: pct(width / height) }}>
                <img
                  src={fig.map}
                  alt=""
                  style={{
                    left: pct((-crop[0] * scale) / width),
                    top: pct((-crop[1] * scale) / width),
                    width: pct(scale / width),
                    height: pct(scale / width),
                    opacity: Number(C.map_opacity),
                    filter: C.map_filter || undefined,
                  }}
                />
              </div>
            )}
            <div className="ta-fig-svg" dangerouslySetInnerHTML={{ __html: r.svg }} />
          </div>
        );
      })}
    </div>
  );
}
