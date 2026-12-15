// TA-6 B: the AI report's "回合复盘里看" (TEAM_ASSESSMENT 5.7, NAV_EXPORT_SPEC 1.4-1.5, ROUND_REPLAY B.7) and the
// "团队配合评估里还有 N 条" line (`coach.local_more`). Pure functions over the result; the page reads `round_replay` only when a button is pressed.
import { encodeLink, PRINCIPLES, type RoundLink, type Team } from "./round-link";
import { factMoment, roundJudgement, type CoachMatch, type Principle } from "./coach-model";
import { linkOf, type ReplayRow } from "./teamwork-build";
import type { CoachIssue21, CoachResult, CoachResult21, CoachRound } from "./types";

/** The link fields an issue card's review button carries before the anchor is read: `m`, `team` from the alias,
 *  `r` = the 7.7 round, `p` = the issue's principle. Null (no button): 2.0, a match-unit issue (no round), an alias
 *  that does not resolve to a loaded match, a principle outside the link module, or any field `encodeLink` refuses. */
export function reviewTarget(
  result: CoachResult,
  issue: CoachIssue21,
  loaded: (id: string) => boolean,
): RoundLink | null {
  if (result.contract !== "2.1" || issue.replay.round == null) return null;
  const m = result.aliases[issue.replay.match];
  const team = result.anchor_teams[issue.replay.match] as Team | undefined;
  if (!m || !team || !loaded(m) || !PRINCIPLES.includes(issue.principle)) return null;
  const link: RoundLink = { m, team, r: issue.replay.round, p: issue.principle };
  try {
    encodeLink(link);
  } catch {
    return null;
  }
  return link;
}

/** The route of a review target with the anchor of the issue principle's view in that round, exactly as a TA-4
 *  card (`linkOf`, ruling 1); without rows (read failed) or without an anchor (text view) the link has no `a`. */
export function reviewRoute(target: RoundLink, rows?: ReplayRow[]) {
  const fields = rows ? linkOf(rows, target.m, target.team, target.p!, target.r) : undefined;
  try {
    return encodeLink({ ...target, a: fields?.a, sub: fields?.sub });
  } catch {
    return encodeLink(target);
  }
}

/** The round_replay answer's rounds as the rows `linkOf` reads (`read` is the row's state). */
export function replayRows(resp: { rounds?: { r: number; read: string }[] } | null | undefined) {
  return (resp?.rounds ?? []).map((x) => ({ ...x, state: x.read })) as unknown as ReplayRow[];
}

/** TA-6 A.5: N = principles in E ∪ S of the selected scope row minus the principles shown as AI cards; null for a
 *  2.0 report or a request without that row. */
export function localMore(result: CoachResult): number | null {
  if (result.contract !== "2.1") return null;
  const scope = result.input.matches.length > 1 ? "all" : "M1";
  const row = result.input.assessment?.find((a) => a.scope === scope);
  if (!row) return null;
  const local = new Set([...row.issues, ...row.strengths].map(([p]) => p));
  for (const item of [...result.report.issues, ...result.report.strengths]) local.delete(item.principle);
  return local.size;
}

/** Whether E (the scope row's issues) is empty: the "要改的" section is one line and "下一场记住" is absent. */
export function localIssuesEmpty(result: CoachResult21) {
  const scope = result.input.matches.length > 1 ? "all" : "M1";
  const row = result.input.assessment.find((a) => a.scope === scope);
  return !!row && row.issues.length === 0;
}

/** The 2.1 grid state of one round from the request's own verdicts (ruling 2): the first fact listed as not done,
 *  else done, for that round; null when the principle was not judged in that round. */
export function verdictAt(result: CoachResult21, principle: string, alias: string, round: number | null) {
  const row = result.input.verdicts.find((v) => v.principle === principle && v.scope === alias);
  for (const polarity of ["not_done", "done"] as const)
    for (const [fact, rounds] of Object.entries(row?.[polarity] ?? {}))
      if (rounds.includes(round)) return { polarity, fact };
  return null;
}

/** One grid cell's judgement: 2.1 reads the request's own verdicts (ruling 2; `fact` is the one the cell replays,
 *  when it has a moment), 2.0 re-judges the round in TypeScript as before (`roundJudgement`). */
export function roundState(result: CoachResult, principle: Principle, match: CoachMatch, round: CoachRound) {
  if (result.contract !== "2.1") return roundJudgement(principle, match, round);
  const v = verdictAt(result, principle.id, match.match, round.r);
  return v && { polarity: v.polarity, fact: factMoment(round, v.fact) ? v.fact : undefined, facts: [v.fact] };
}

/** TA-6 D: in a match report's AI tab, the saved reports containing this match first (newest first), then the rest. */
export function splitSaved<T extends { match_ids: string[]; created_at: number }>(saved: T[], only: string) {
  const newest = (a: T, b: T) => b.created_at - a.created_at;
  return {
    mine: saved.filter((s) => s.match_ids?.includes(only)).sort(newest),
    other: saved.filter((s) => !s.match_ids?.includes(only)),
  };
}

type SavedRow = {
  match_ids: string[];
  matches: number;
  created_at: number;
  contract: string;
  matches_selection: boolean;
};

/** TA-6 proto rev 1 (1): how many saved reports (any contract, single or merged) contain each loaded match; the
 *  sidebar draws the AI mark from it. */
export function reportCounts(saved: Pick<SavedRow, "match_ids">[]) {
  const counts: Record<string, number> = {};
  for (const row of saved)
    for (const id of new Set(row.match_ids ?? [])) counts[id] = (counts[id] ?? 0) + 1;
  return counts;
}

/** TA-6 proto rev 1 (2): the duplicate warning. `same` = saved reports whose match set equals the ticked ids (order
 *  ignored; a report with a match that is no longer loaded resolves to fewer ids than it has matches, so it is not
 *  one), the report the ticked set would open (`matches_selection`) first, then 2.1 before 2.0, newest first.
 *  `wider` = reports that contain every ticked match plus others (only a quiet hint, not a duplicate). */
export function duplicates<T extends SavedRow>(saved: T[], ids: string[]) {
  if (!ids.length) return { same: [] as T[], wider: [] as T[] };
  const want = new Set(ids);
  const contains = (row: T) => [...want].every((id) => row.match_ids?.includes(id));
  const same = saved
    .filter(
      (row) =>
        contains(row) && row.matches === want.size && new Set(row.match_ids).size === want.size,
    )
    .sort(
      (a, b) =>
        Number(b.matches_selection) - Number(a.matches_selection) ||
        Number(b.contract === "2.1") - Number(a.contract === "2.1") ||
        b.created_at - a.created_at,
    );
  const wider = saved.filter((row) => contains(row) && !same.includes(row));
  return { same, wider };
}
