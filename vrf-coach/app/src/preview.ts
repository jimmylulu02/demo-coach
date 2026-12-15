// Browser-only development preview. This module is absent from production builds.
import data from "./fixtures/data.json";
import { metadata } from "./fixtures/metrics";
import assessmentInput from "./fixtures/assessment-input.json";
import type { Answer } from "./teamwork-build";
import type { CoachPick, FileJob, MatchFixture, Ranking } from "./types";
export const fixtures = data.matches as unknown as MatchFixture[];
for (const m of fixtures)
  for (const ranking of Object.values(m.ranking))
    for (const f of ranking.ranked)
      Object.assign(f, metadata(f.primary_metric));
export const combinedFixture = data.combined as unknown as Ranking;
for (const f of combinedFixture.ranked)
  Object.assign(f, metadata(f.primary_metric));
let update: ((e: Partial<FileJob> & { file_id: string }) => void) | undefined;
const cancelled = new Set<string>();
let sequence = 0;
export function subscribe(fn: typeof update) {
  update = fn;
  return () => {
    update = undefined;
  };
}
export function cancel(id: string) {
  cancelled.add(id);
}
export async function analyze(paths: string[], ids: string[]) {
  const job = ++sequence;
  paths.forEach((path, index) => {
    let pct = 0;
    const id = ids[index];
    const timer = setInterval(() => {
      if (cancelled.has(id)) {
        clearInterval(timer);
        update?.({ file_id: id, status: "cancelled", pct });
        return;
      }
      if (!path.toLowerCase().endsWith(".vrf")) {
        clearInterval(timer);
        update?.({
          file_id: id,
          status: "failed",
          pct: 0,
          error: { code: "not_vrf" },
        });
        return;
      }
      pct += 10;
      if (pct >= 100) {
        clearInterval(timer);
        const chosen =
          fixtures.find((f) => path.includes(f.id)) ||
          fixtures[(job + index - 1) % fixtures.length];
        update?.({ file_id: id, status: "done", pct: 100, fixture: chosen });
      } else
        update?.({
          file_id: id,
          status: pct <= 60 ? "reading" : "analyzing",
          pct,
        });
    }, 140);
  });
  return String(job);
}
export function combined(ids: string[], key: string): Ranking {
  // A preview never claims to rank a subset with the precomputed full-dataset answer.
  const selected = fixtures.filter((m) => ids.includes(m.id));
  if (
    selected.length === fixtures.length &&
    selected.every((m) => m.players.some((p) => p.account === key && p.is_me))
  )
    return combinedFixture;
  return {
    ranked: [],
    examples: [],
    excluded_match_ids: selected
      .filter((m) => m.match.flags.includes("kill_outlier"))
      .map((m) => m.id),
  };
}

export * as coach from "./coach-preview";
export * as update from "./update-preview";

// TA-4 phase 2: the native `team_assessment` answers of the 13 local matches and three merged sets
// (app/tests/assessment_preview_fixture.py stores them with the catalog once and merged match blocks by reference).
const assessed = assessmentInput as any;
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
function withCatalog(view: any) {
  for (const lang of ["zh-CN", "en"]) if (view.req) view.req[lang].catalog = assessed.catalog[lang];
  return view;
}
export async function teamAssessment(selection: CoachPick[]): Promise<Answer> {
  if (selection.length === 1 && !selection[0].anchor_team) {
    const one = assessed.single[selection[0].match_id];
    if (!one) throw Error("assessment_ui.preview_missing");
    const answer = clone(one);
    answer.views.forEach(withCatalog);
    return answer;
  }
  const want = selection.map((p) => `${p.match_id}:${p.anchor_team}`).sort().join();
  const set = Object.values(assessed.merged).find(
    (m: any) => m.aliases.map(([, id, team]: string[]) => `${id}:${team}`).sort().join() === want,
  ) as any;
  if (!set) throw Error("assessment_ui.preview_missing");
  const req: any = {};
  for (const lang of ["zh-CN", "en"])
    req[lang] = {
      language: lang,
      catalog: assessed.catalog[lang],
      aggregates: set.aggregates[lang],
      matches: set.aliases.map(([alias, id, team]: string[]) => ({
        ...assessed.single[id].views.find((v: any) => v.team === team).req[lang].matches[0],
        match: alias,
      })),
    };
  return clone({
    v: 1,
    views: [{ status: "ok", aliases: set.aliases, req, res: set.res, alias_res: set.alias_res }],
    matches: Object.fromEntries(set.aliases.map(([, id]: string[]) => [id, assessed.single[id].matches[id]])),
  });
}
