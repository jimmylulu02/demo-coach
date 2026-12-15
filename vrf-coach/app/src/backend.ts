import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open } from "@tauri-apps/plugin-dialog";

import type {
  CoachApproval,
  CoachConfig,
  CoachLanguage,
  CoachPick,
  CoachPreview,
  CoachProgress,
  CoachResult,
  CoachSaved,
  CoachSavedSummary,
  CoachTeam,
  FileJob,
  MatchFixture,
} from "./types";

export const native = isTauri();
// TA-4b: the browser preview of the round review reads real command output dumped by an ignored Rust test
// (`dump_for_the_dual_replay_page`) and served by `app/tests/round_review_server.py`. Development server only:
// `import.meta.env.DEV` is false in a build, so the bundle has no QA endpoint; unset VITE_ROUND_QA = off.
const roundQa: string | undefined =
  import.meta.env?.DEV && !isTauri() ? import.meta.env.VITE_ROUND_QA : undefined;
async function qaGet<T>(path: string): Promise<T> {
  const r = await fetch(`${roundQa}/${path}`);
  if (!r.ok) throw Error(r.status === 404 ? "error.not_found" : "error.internal");
  return r.json();
}
export async function replayRound(
  matchId: string,
  round: number,
): Promise<import("./replay-model").RoundReplay> {
  if (native) return invoke("replay_round", { matchId, round });
  if (roundQa) return qaGet(`${matchId.slice(0, 8)}/r${round + 1}.json`);
  throw Error("replay.preview_unavailable");
}
export async function replayOutline(map: string): Promise<number[]> {
  if (!native && roundQa) return qaGet<number[]>(`outline-${map}.json`).catch(() => []);
  return native ? invoke("replay_outline", { map }) : [];
}
/** TA-4b: the round review's language-free response of one team (ROUND_REPLAY A.7, `round_replay`). */
export async function roundReplay(
  matchId: string,
  team: "Red" | "Blue",
): Promise<import("./round-review").TeamResponse> {
  if (native) return invoke("round_replay", { matchId, team, round: null });
  if (roundQa) return qaGet(`${matchId.slice(0, 8)}/${team}.json`);
  throw Error("replay.preview_unavailable");
}
/** TD-2: the tactical detail level facts of one team (docs/TACTICS_LEVELS.md, `tactics_levels`). The payload goes
 *  through the R10 whitelist (`levels-validate.ts`) before anything else sees it; a rejected payload is an error and
 *  none of it is returned. The preview reads the dump of the ignored test `dump_levels_for_the_preview`
 *  (`<mid8>/<team>.levels.json`, served by `app/tests/round_review_server.py`). Cells, lanes and weapons are always
 *  checked against closed lists (the payload's map, vocab.json; fix 2 B2); `labels`: the match's agent labels, when
 *  the caller has them (stricter than the closed agent list). */
export async function tacticsLevels(
  matchId: string,
  team: "Red" | "Blue",
  labels?: Iterable<string>,
): Promise<import("./types").TacticsLevels> {
  const payload: unknown = native
    ? await invoke("tactics_levels", { matchId, team })
    : roundQa
      ? await qaGet(`${matchId.slice(0, 8)}/${team}.levels.json`)
      : undefined;
  if (payload === undefined) throw Error("replay.preview_unavailable");
  const { validateLevels } = await import("./levels-validate");
  try {
    const out = validateLevels(payload, labels ? { labels } : undefined);
    if (out.team !== team) throw Error("team");
    return out;
  } catch {
    throw Error("error.internal");
  }
}
/** Whether this page can show the round review (the desktop App, or the development preview with the QA data). */
export const roundReviewAvailable = () => native || !!roundQa;
export async function pickFiles(): Promise<string[]> {
  if (!native) return [];
  const paths = await open({
    multiple: true,
    filters: [{ name: "VALORANT", extensions: ["vrf"] }],
  });
  return paths ? (Array.isArray(paths) ? paths : [paths]) : [];
}
// Vite removes this branch entirely from production builds.
const preview = import.meta.env?.DEV ? import("./preview") : undefined;
export async function previewMatches(ids: string[]): Promise<MatchFixture[]> {
  return !native && preview
    ? (await preview).fixtures.filter((f) => ids.includes(f.id))
    : [];
}
export async function combinedReport(
  ids: string[],
  key: string,
): Promise<import("./types").Ranking> {
  if (native)
    return invoke("combined_report", { matchIds: ids, playerKey: key });
  if (preview) return (await preview).combined(ids, key);
  throw Error("error.internal");
}
export async function removeMatch(matchId: string) {
  if (native) await invoke("remove_match", { matchId });
}
export async function subscribe(
  update: (event: Partial<FileJob> & { file_id: string }) => void,
) {
  if (native) return listen<any>("analysis-progress", (e) => update(e.payload));
  return preview ? (await preview).subscribe(update) : () => {};
}
export async function analyze(paths: string[], ids: string[]): Promise<string> {
  if (native) return invoke("analyze_files", { paths, fileIds: ids });
  if (preview) return (await preview).analyze(paths, ids);
  throw Error("error.internal");
}
export async function cancel(fileId: string) {
  if (native) await invoke("cancel_file", { fileId });
  else if (preview) (await preview).cancel(fileId);
}
export async function onDrop(
  paths: (paths: string[]) => void,
  hovering: (value: boolean) => void,
) {
  if (!native) return () => {};
  return getCurrentWebviewWindow().onDragDropEvent((e) => {
    hovering(e.payload.type === "over" || e.payload.type === "enter");
    if (e.payload.type === "drop") paths(e.payload.paths);
  });
}
export async function loadSettings(): Promise<Record<string, any>> {
  if (native) return invoke("load_settings");
  try {
    return JSON.parse(localStorage.getItem("demo-coach-settings") || "{}");
  } catch {
    return {};
  }
}
let saves = Promise.resolve();
export function saveSettings(settings: Record<string, any>): Promise<void> {
  const write = () =>
    native
      ? invoke<void>("save_settings", { settings })
      : Promise.resolve(
          localStorage.setItem("demo-coach-settings", JSON.stringify(settings)),
        );
  saves = saves.catch(() => {}).then(write);
  return saves;
}
export async function cacheInfo(): Promise<{ path: string; size: number }> {
  return native
    ? invoke("cache_info")
    : { path: "~/Library/Application Support/io.github.jimmylulu02.democoach/cache", size: 0 };
}
export async function cacheAction(action: string) {
  if (native) return invoke("cache_action", { action });
}

/** P6-1a: the answer of a manual update check (`updater.rs` `CheckOutcome`). */
export type UpdateOutcome =
  | { status: "current"; version: string }
  | { status: "available"; version: string; current: string; notes: string };
/** Whether this page can check for updates: the desktop App, or the development preview with `?updatePreview=`. */
export const updateCheckAvailable = () =>
  native ||
  (!!preview && new URLSearchParams(location.search).has("updatePreview"));
/** Settings → About → "Check for updates" is the only caller (the app never checks by itself:
 *  tests/update-check.test.ts). One GET of latest.json from GitHub; nothing is downloaded. */
export async function checkForUpdate(): Promise<UpdateOutcome> {
  if (native) return invoke("update_check");
  if (preview) return (await preview).update.check();
  throw Error("update.error.failed");
}
/** "Install and restart", only after a check showed `version` and the player confirmed it. */
export async function installUpdate(version: string): Promise<void> {
  if (native) return invoke("update_install", { version });
  if (preview) return (await preview).update.install(version);
  throw Error("update.error.failed");
}

export async function coachBrowserMatches() {
  return !native && preview ? (await preview).coach.previewCoachMatches : [];
}
export async function coachHasKey(
  provider: CoachConfig["provider"],
): Promise<boolean> {
  if (native)
    return invoke("llm_key", {
      provider,
      action: "status",
      key: null,
      memoryOnly: null,
    });
  return preview ? (await preview).coach.coachTestKey() : false;
}
export async function coachPreview(
  /** With the "+" panel's effort and detail level (TA-6 phase 2): they are part of the frozen request. */
  config: CoachConfig,
  selection: CoachPick[],
) {
  await saves;
  if (!native && preview)
    return (await preview).coach.coachPreview(config, selection);
  return invoke<CoachPreview>("coach_preview", { config, selection });
}
export async function coachSend(approval: CoachApproval) {
  if (!native && preview) return (await preview).coach.coachSend(approval);
  return invoke<CoachResult>("coach_send", { approval });
}
export async function coachRepairPreview(id: number) {
  if (!native && preview) return (await preview).coach.coachRepairPreview(id);
  return invoke<CoachPreview>("coach_repair_preview", { id });
}
export async function coachCancel(id: number) {
  if (!native && preview) return (await preview).coach.coachCancel(id);
  return invoke<void>("coach_cancel", { id });
}
export async function coachInvalidate() {
  if (!native && preview) return (await preview).coach.coachInvalidate();
  return invoke<void>("coach_invalidate");
}
export async function coachOnProgress(
  update: (progress: CoachProgress) => void,
) {
  if (!native && preview) return (await preview).coach.coachOnProgress(update);
  return listen<CoachProgress>("coach-progress", (event) =>
    update(event.payload),
  );
}
export async function coachSavedList(
  selection?: CoachPick[],
  language?: CoachLanguage,
) {
  if (!native && preview)
    return (await preview).coach.coachSavedList(selection, language);
  return invoke<CoachSavedSummary[]>("coach_saved_list", {
    selection,
    language,
  });
}
export async function coachSavedOpen(id: string) {
  if (!native && preview)
    return (await preview).coach.coachSavedOpen(id) as CoachSaved;
  return invoke<CoachSaved>("coach_saved_open", { id });
}
export async function coachSavedDelete(id: string) {
  if (!native && preview) return (await preview).coach.coachSavedDelete(id);
  return invoke<void>("coach_saved_delete", { id });
}
/** TA-4 phase 2: the local team assessment's input (coach/local.rs); the browser preview answers from its fixture.
 * `me`: the page's session key of the ★ me player (settings.me). TA-4 fix 1: the command takes it from here, never
 * from the settings file, so an answer always belongs to the key the page caches it under (a save may still be in
 * flight). The preview's answers are fixed to the recorder. */
export async function teamAssessment(
  selection: CoachPick[],
  me?: string,
): Promise<import("./teamwork-build").Answer> {
  if (native) return invoke("team_assessment", { selection, me: me ?? null });
  if (preview) return (await preview).teamAssessment(selection);
  throw Error("error.internal");
}
/** TA-4 phase 3: the stored static schematics of one team, for the report export only (coordinates stay in memory).
 * The browser preview has no stored schematics: every card exports its text with "这一回合没有示意图". */
export async function teamSchematics(
  matchId: string,
  team: "Red" | "Blue",
  keys: string[],
): Promise<import("./schematic").StoredSchematics> {
  // only the rows of these keys ("<lead round>:<principle>") come back: the native side filters before it serialises
  if (native) return invoke("team_schematics", { matchId, team, keys });
  // TA-4b: the development preview's dumps have no stored schematics; the round review only needs the map scale for
  // its static scene (the scene itself comes from the reader response). It is the match's minimap calibration, read
  // from the round 1 dump; no rows, so the export still says "no schematic" there.
  if (roundQa)
    return qaGet<import("./replay-model").RoundReplay>(`${matchId.slice(0, 8)}/r1.json`).then(
      (d) => ({ state: "ok", map: d.meta.map, x_multiplier: d.minimap?.x_multiplier ?? null, rows: [] }),
      () => ({ state: "unsupported", map: null, x_multiplier: null, rows: [] }),
    );
  return { state: "unsupported", map: null, x_multiplier: null, rows: [] };
}
export async function coachReplayMoment(
  matchId: string,
  anchorTeam: CoachTeam,
  round: number | null,
  fact: string,
) {
  // TA-6 F: the development preview with the QA dumps reads the 7.7 times an ignored Rust test wrote with the
  // native command's own function (`dump_coach_preview_moments`); without them it has no replay moments.
  if (!native && roundQa && round != null)
    return qaGet<Record<string, number | null>>(
      `${matchId.slice(0, 8)}/coach-moments.json`,
    ).then((all) => all[`${anchorTeam}:${round}:${fact}`] ?? null);
  if (!native && preview) return (await preview).coach.coachReplayMoment();
  return invoke<number | null>("coach_replay_moment", {
    matchId,
    anchorTeam,
    round,
    fact,
  });
}

export async function coachSavedManage(
  action: "count" | "delete",
): Promise<number> {
  if (!native && preview) {
    const coach = (await preview).coach;
    const rows = coach.coachSavedList();
    if (action === "count") return rows.length;
    rows.forEach(({ id }) => coach.coachSavedDelete(id));
    return 0;
  }
  return invoke("coach_saved_manage", { action });
}
