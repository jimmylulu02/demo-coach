// Alias-only data for browser development and offline tests (TA-6 E): the ten contract 2.1 eval cases and two
// frozen 2.0 cases kept as "旧版" samples (TEAM_ASSESSMENT 5.8). Aliases, anchor teams and strength replays come
// from the generated `fixtures/coach-preview-2.1.json` (app/tests/coach_preview_fixture.py).
import type {
  CoachReport20,
  CoachReport21,
  CoachRequest,
  CoachRequest21,
  CoachTeam,
  CoachTuple,
} from "./types";
import generated from "./fixtures/coach-preview-2.1.json";
import exampleOne from "../../llm/coach/examples-2.1/bb7cd1af.zh-CN.input.json";
import exampleThree from "../../llm/coach/examples-2.1/three.en.input.json";
import request1 from "../../llm/coach/eval-2.1/inputs/01-lotus-zh.input.json";
import report1 from "../../llm/coach/eval-2.1/reference/01-lotus-zh.json";
import request2 from "../../llm/coach/eval-2.1/inputs/02-single-en.input.json";
import report2 from "../../llm/coach/eval-2.1/reference/02-single-en.json";
import request3 from "../../llm/coach/eval-2.1/inputs/03-nofocus-zh.input.json";
import report3 from "../../llm/coach/eval-2.1/reference/03-nofocus-zh.json";
import request4 from "../../llm/coach/eval-2.1/inputs/04-afk-zh.input.json";
import report4 from "../../llm/coach/eval-2.1/reference/04-afk-zh.json";
import request5 from "../../llm/coach/eval-2.1/inputs/05-comp-en.input.json";
import report5 from "../../llm/coach/eval-2.1/reference/05-comp-en.json";
import request6 from "../../llm/coach/eval-2.1/inputs/06-three-en.input.json";
import report6 from "../../llm/coach/eval-2.1/reference/06-three-en.json";
import request7 from "../../llm/coach/eval-2.1/inputs/07-three-zh.input.json";
import report7 from "../../llm/coach/eval-2.1/reference/07-three-zh.json";
import request8 from "../../llm/coach/eval-2.1/inputs/08-five-zh.input.json";
import report8 from "../../llm/coach/eval-2.1/reference/08-five-zh.json";
import request9 from "../../llm/coach/eval-2.1/inputs/09-zero-en.input.json";
import report9 from "../../llm/coach/eval-2.1/reference/09-zero-en.json";
import request10 from "../../llm/coach/eval-2.1/inputs/10-pooled-zh.input.json";
import report10 from "../../llm/coach/eval-2.1/reference/10-pooled-zh.json";
import legacyRequest1 from "../../llm/coach/eval/inputs/01-lotus-zh.input.json";
import legacyReport1 from "../../llm/coach/eval/reference/01-lotus-zh.json";
import legacyRequest6 from "../../llm/coach/eval/inputs/06-three-en.input.json";
import legacyReport6 from "../../llm/coach/eval/reference/06-three-en.json";

export const coachExamples = [
  exampleOne,
  exampleThree,
] as unknown as CoachRequest21[];

type Generated = {
  contract: "2.0" | "2.1";
  aliases: Record<string, string>;
  anchor_teams: Record<string, CoachTeam>;
  strength_replays: (CoachTuple | null)[];
};
export type CoachSample =
  | (Generated & {
      contract: "2.1";
      input: CoachRequest21;
      report: CoachReport21;
    })
  | (Generated & { contract: "2.0"; input: CoachRequest; report: CoachReport20 });
const cases = generated.cases as unknown as Record<string, Generated>;
const v21 = (id: string, input: unknown, report: unknown) =>
  [
    id,
    {
      ...cases[id],
      contract: "2.1",
      input: input as CoachRequest21,
      report: report as CoachReport21,
    },
  ] as const;
const v20 = (id: string, input: unknown, report: unknown) =>
  [
    id,
    {
      ...cases[id],
      contract: "2.0",
      input: input as CoachRequest,
      report: report as CoachReport20,
    },
  ] as const;

/** The ten 2.1 references (ids = case ids) and the two legacy 2.0 samples (`legacy-<case>`). */
export const coachFixtures: Record<string, CoachSample> = Object.fromEntries([
  v21("01-lotus-zh", request1, report1),
  v21("02-single-en", request2, report2),
  v21("03-nofocus-zh", request3, report3),
  v21("04-afk-zh", request4, report4),
  v21("05-comp-en", request5, report5),
  v21("06-three-en", request6, report6),
  v21("07-three-zh", request7, report7),
  v21("08-five-zh", request8, report8),
  v21("09-zero-en", request9, report9),
  v21("10-pooled-zh", request10, report10),
  v20("legacy-01-lotus-zh", legacyRequest1, legacyReport1),
  v20("legacy-06-three-en", legacyRequest6, legacyReport6),
]) as Record<string, CoachSample>;
