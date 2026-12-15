// TD-3: loading the tactical detail level facts of one match (both teams) for a page. The facts come only through
// `backend.ts` `tacticsLevels` (validated by levels-validate.ts); the round clocks only from the round replay
// response (`roundReplay`, each round's `clk`). One request of each per team and page view; changing the level never
// refetches (the level is not an input). The read states map to what a page shows (docs/TACTICS_LEVELS.md 10):
// - `ok`: the level's content for every round that has a stored row and a clock;
// - `reimport` (`missing` / `old_version`): today's content plus one grey line "re-import this match";
// - `unsupported`: today's unsupported-map text, nothing more;
// - `error` (a rejected payload, an IPC failure): like `reimport`, in the generic error style; nothing of the payload.
import { useEffect, useRef, useState } from "react";
import { roundReplay, tacticsLevels } from "./backend";
import { teamState as replayState, type TeamResponse } from "./round-review";
import type { Clk, Level, PickWhy } from "./levels-text";
import type { LevelMatchRow, LevelRow, MatchFixture, TacticsLevels } from "./types";

export type Team = "Red" | "Blue";
export const TEAMS: readonly Team[] = ["Red", "Blue"];
export interface LevelsOk {
  state: "ok";
  map: string;
  /** null when the match row is invalid (`invalid` has r = 0): no level pattern lines. */
  match: LevelMatchRow | null;
  /** The rows a page may use: stored, valid and with a clock. A round not here shows today's content. */
  rows: Map<number, { row: LevelRow; clk: Clk }>;
  /** Standard's picked rounds with their reasons (TD-2 `picks`, never recomputed); null = no dots, full narration. */
  picks: Map<number, PickWhy[]> | null;
  oneSide: boolean;
  /** Each round's number of things to fix (`bad`, the strip tooltip). */
  bad: Map<number, number>;
}
export type TeamLevels = { state: "loading" } | LevelsOk | { state: "reimport" | "unsupported" | "error" };
export type MatchLevels = Record<Team, TeamLevels>;

/** The page state of one team from the two responses (pure; a thrown request is passed as `Error`). */
export function teamLevels(levels: TacticsLevels | Error, replay: TeamResponse | Error): TeamLevels {
  if (levels instanceof Error) return { state: "error" };
  if (levels.read === "missing" || levels.read === "old_version") return { state: "reimport" };
  if (levels.read !== "ok") return { state: "unsupported" };
  if (replay instanceof Error) return { state: "error" };
  const rs = replayState(replay);
  if (rs === "unsupported_map") return { state: "unsupported" };
  if (rs !== "ok") return { state: "reimport" };
  const clk = new Map<number, Clk>();
  const bad = new Map<number, number>();
  for (const r of replay.rounds) {
    if (Array.isArray(r.clk) && r.clk.length === 3) clk.set(r.r, r.clk);
    bad.set(r.r, r.bad?.length ?? 0);
  }
  const rows = new Map<number, { row: LevelRow; clk: Clk }>();
  const invalid = new Set(levels.invalid.map((x) => x.r));
  for (const row of levels.rounds) {
    const c = clk.get(row.r);
    if (c && !invalid.has(row.r)) rows.set(row.r, { row, clk: c });
  }
  return {
    state: "ok",
    map: levels.map,
    match: invalid.has(0) ? null : levels.match,
    rows,
    picks: levels.picks ? new Map(levels.picks.rounds.map((p) => [p.r, p.why])) : null,
    oneSide: !!levels.picks?.one_side,
    bad,
  };
}

/** The match's agent labels (`"<Team> <Agent>"`), the stricter label check of `tacticsLevels`. */
export function matchLabels(m: MatchFixture): string[] {
  return m.players.map((p) => `${p.team} ${p.agent_en}`);
}

export type ReplayLoader = (team: Team) => Promise<TeamResponse>;
/** Both teams' level states of one match (the export calls this; pages use `useMatchLevels`). */
export async function loadMatchLevels(m: MatchFixture, replay: ReplayLoader = (t) => roundReplay(m.id, t)): Promise<MatchLevels> {
  const labels = matchLabels(m);
  const one = async (team: Team) =>
    teamLevels(
      await tacticsLevels(m.id, team, labels).catch((e: unknown) => (e instanceof Error ? e : Error(String(e)))),
      await replay(team).catch((e: unknown) => (e instanceof Error ? e : Error(String(e)))),
    );
  const [Red, Blue] = await Promise.all([one("Red"), one("Blue")]);
  return { Red, Blue };
}

const LOADING: MatchLevels = { Red: { state: "loading" }, Blue: { state: "loading" } };
/** Both teams' level states for a page view. `replay`: the page's own round replay loader when it has one (the dual
 *  replay), so the response is requested once per page view. `enabled = false`: no request (unsupported map, part B). */
export function useMatchLevels(m: MatchFixture, replay?: ReplayLoader, enabled = true): MatchLevels {
  const [got, setGot] = useState<{ id: string; value: MatchLevels } | null>(null);
  const loader = useRef(replay);
  loader.current = replay;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void loadMatchLevels(m, loader.current).then((value) => alive && setGot({ id: m.id, value }));
    return () => {
      alive = false;
    };
    // the level is not a dependency: changing it never refetches
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m.id, enabled]);
  // never a stale answer of another match
  return got && got.id === m.id ? got.value : LOADING;
}

// ---- the dual replay's narration by level (section 4; U8: the selection is computed first, the level only hides) ----
/** The left moments a brief narration keeps on the scrubber: first kill, plant, end. */
export const BRIEF_KINDS: ReadonlySet<string> = new Set(["first_blood", "plant", "end"]);
/** Whether a round gets the full narration. `active`: the round has level facts (state ok, a valid row with a clock);
 *  without them the page is as today (full). `picked`: Standard's pick (null when there are no picks: no dots, every
 *  round full). `opened`: "展开讲解" pressed, or the round was opened from a link with a moment (D3). */
export function fullNarration(level: Level, active: boolean, picked: boolean | null, opened: boolean): boolean {
  if (!active || opened || level === "detailed") return true;
  if (level === "default") return picked === null || picked;
  return false;
}
/** The level filter on the computed lists (pure; never changes what was selected, only what is shown). */
export function narrationLists<M extends { k: string }>(full: boolean, left: readonly M[], right: readonly M[]): { left: M[]; right: M[] } {
  return full ? { left: [...left], right: [...right] } : { left: left.filter((m) => BRIEF_KINDS.has(m.k)), right: [] };
}

/** The export's check (section 6): a team whose facts were rejected or could not be read fails the export (the
 *  existing export error; nothing is written), so a file never silently lacks its level. */
export function strictLevels(teams: MatchLevels): MatchLevels {
  if (teams.Red.state === "error" || teams.Blue.state === "error") throw Error("export.error.write");
  return teams;
}
