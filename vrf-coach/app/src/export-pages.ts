// TD-4b: the export dialog's "很长，约 N 页" for the single-match export with rounds, by the rounds section's tactical
// detail level. Fitted to the A4 pages of the 13 local matches (zh) and two of them in English, printed with the App's
// own PDF code (`dc-pdf-test`; `~/.vrf-coach/qa/TD-4b/export-pages.md`); the test keeps every one within ±30 %.
import type { Lang } from "./i18n";
import type { Level } from "./levels-text";
import type { MatchLevels } from "./levels-data";

/** Pages per round and fixed pages (overview, team sections, appendices) by level, in Chinese. */
const FIT: Record<Level, [number, number]> = {
  simple: [0.25, 5],
  default: [1.3, 0],
  detailed: [3.25, 0],
};
/** English runs longer (the Standard row lines wrap more). */
const EN: Record<Level, number> = { simple: 1.1, default: 1.3, detailed: 1.1 };

/** The page estimate of a single-match export with `rounds` rounds; `level` null: a map without level facts (today's
 *  rounds section and today's estimate). */
export function roundsPagesHint(rounds: number, level: Level | null, lang: Lang = "zh-CN"): number {
  if (level === null) return Math.ceil(rounds / 3) + 2;
  const [perRound, fixed] = FIT[level];
  return Math.round((perRound * rounds + fixed) * (lang === "en" ? EN[level] : 1));
}

/** Which estimate the export dialog may show (Sol TD-4b review B1): the level's estimate only when both teams have their
 *  level facts (the export prints the level's rounds section); an old import (both teams `reimport` / `unsupported`)
 *  prints today's table, so today's estimate (`null`); still loading, failed or one team only: no estimate
 *  (`undefined`). A map without level facts: today's estimate. */
export function roundsHintLevel(supported: boolean, teams: MatchLevels, level: Level): Level | null | undefined {
  if (!supported) return null;
  const s = [teams.Red.state, teams.Blue.state];
  if (s.every((x) => x === "ok")) return level;
  if (s.every((x) => x === "reimport" || x === "unsupported")) return null;
  return undefined;
}
