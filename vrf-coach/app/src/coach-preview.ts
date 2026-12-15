import { coachFixtures, coachExamples } from "./coach-fixtures";
import data from "./fixtures/data.json";
import type {
  CoachApproval,
  CoachConfig,
  CoachPick,
  CoachPreview,
  CoachProgress,
  CoachResult,
  MatchFixture,
} from "./types";

const samples = Object.entries(coachFixtures);
const settings = () => new URLSearchParams(location.search).get("coachPreview");
export const coachTestKey = () => settings() !== "no-key";
const featured = coachFixtures["06-three-en"].input.matches;
export const previewCoachMatches: MatchFixture[] = [
  ...featured.map((m, i): MatchFixture => ({
    id: `coach-sample-${m.match}`,
    match: {
      map_en: m.map,
      map_zh: ["裂变峡谷", "霓虹町", "裂变峡谷"][i],
      map_codename: m.map,
      rounds_played: m.rounds_played,
      flags: m.flags,
      started_at: new Date(Date.UTC(2026, 10, 18 - i, 20)).toISOString(),
      queue_inferred: m.queue,
      blue_score: m.score.us,
      red_score: m.score.them,
    },
    rounds: m.rounds,
    players: m.players.map((p, i) => {
      const agent = p.player.slice(p.player.indexOf(":") + 1);
      return {
        key: `demo-agent-${i}`,
        account:
          p.player === m.focus?.player ? "coach-preview-me" : `demo-agent-${i}`,
        team: p.player.startsWith("us:") ? "Blue" : "Red",
        agent_en: agent,
        agent_zh: p.name,
        agent_role: p.role,
        is_me: p.player === m.focus?.player,
        kills: 0,
        deaths: 0,
        assists: 0,
        acs: 0,
        adr: 0,
        headshot_pct: 0,
      };
    }),
    ranking: {},
    tactics: { map: m.map, callouts: 1 },
  })),
  {
    id: "coach-sample-unsupported",
    match: {
      map_en: "District",
      map_zh: "街区",
      started_at: "2026-11-14T20:00:00Z",
      flags: [],
      queue_inferred: "competitive",
      blue_score: 13,
      red_score: 10,
    },
    rounds: [],
    players: [],
    ranking: {},
    tactics: { callouts: 0 },
  },
];

type Frozen = {
  p: CoachPreview;
  config: CoachConfig;
  selection: CoachPick[];
};
let pending: Frozen | undefined;
let active: { id: number; cancelled: boolean } | undefined;
let repair: Frozen | undefined;
let seq = 0;
let sendAs: string | undefined;
let revision = 0;
let failures = 0;
const listeners = new Set<(e: CoachProgress) => void>();
const removed = new Set<string>();
// TA-6 proto rev 1: a preview send of a set no sample covers is kept as a saved row, so the list, the duplicate
// warning and the sidebar's AI mark change after a generate (its content is the stand-in case's).
// TA-6w fix 1 (Sol): a send keeps the whole frozen selection with its teams, and a send of a set a sample covers
// replaces that sample (same store key, as native `store` does), so the list and reopening show the new config.
const made = new Map<string, { result: CoachResult; ids: string[]; maps: string[]; picks: CoachPick[] }>();
/** A selection as native compares it: match ids and anchor teams in order, a missing team the same as none. */
const picks = (selection: CoachPick[] | undefined) =>
  JSON.stringify((selection ?? []).map((p) => [p.match_id, p.anchor_team ?? null]));
/** The same ticked set, in any order (the store key is the set of match + team pairs). */
const sameSet = (a: CoachPick[] | undefined, b: CoachPick[]) =>
  !!a?.length &&
  a.length === b.length &&
  JSON.stringify(JSON.parse(picks(a)).sort()) === JSON.stringify(JSON.parse(picks(b)).sort());
/** The stand-in result as the frozen selection made it: each alias names the confirmed match and team (native
 *  saves the aliases and anchor teams of the frozen input). */
function asSent(fresh: CoachResult, selection: CoachPick[]): CoachResult {
  const matches = fresh.input.matches;
  if (matches.length !== selection.length) return fresh;
  const byId = new Map(selection.map((p) => [p.match_id, p]));
  const rest = selection.filter((p) => !matches.some((m) => fresh.aliases[m.match] === p.match_id));
  const aliases: Record<string, string> = {};
  const anchor_teams = { ...fresh.anchor_teams };
  for (const m of matches) {
    const pick = byId.get(fresh.aliases[m.match]) ?? rest.shift()!;
    aliases[m.match] = pick.match_id;
    if (pick.anchor_team) anchor_teams[m.match] = pick.anchor_team;
  }
  return { ...fresh, aliases, anchor_teams } as CoachResult;
}
const mapOf = (id: string, language: CoachConfig["language"]) => {
  const m = [...(data.matches as unknown as MatchFixture[]), ...previewCoachMatches].find((m) => m.id === id);
  return m ? (m.match[language === "en" ? "map_en" : "map_zh"] ?? m.match.map_en ?? id) : id;
};

// Newest first: the ten 2.1 references a day apart, the two legacy 2.0 samples older (TA-6 E).
const createdAt = (id: string) =>
  1795032000 - samples.findIndex(([key]) => key === id) * 86400;
function result(id: string, config?: CoachConfig): CoachResult {
  const sample = coachFixtures[id];
  return {
    ...sample,
    id,
    created_at: createdAt(id),
    config: config ?? {
      language: sample.input.language,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
    },
    repairs: [],
    usage: {},
    replay_hashes: [],
    save_failed: false,
  } as CoachResult;
}
/** The loaded match ids a case stands for (the browser's 13 fixtures are named by their replay prefix); the
 *  06 sample matches shown when nothing is imported are `coach-sample-M1…`. */
function idsOf(id: string) {
  const { aliases } = coachFixtures[id];
  return Object.keys(aliases).map((alias) =>
    id.endsWith("06-three-en") && !importedIds().length
      ? `coach-sample-${alias}`
      : aliases[alias],
  );
}
function importedIds(): string[] {
  try {
    return JSON.parse(localStorage.getItem("demo-coach-settings") || "{}")
      .imported ?? [];
  } catch {
    return [];
  }
}

/** Like native `cost()` (llm/coach/wire.rs): only the models llm/providers.json prices (`model` + `also_priced`) get an
 *  estimate, so a model chosen in the "+" panel outside that list shows "Cost estimate unavailable". */
const PRICED: Record<string, string[]> = {
  anthropic: ["claude-sonnet-5-5"],
  openai: ["gpt-6.1-sol", "gpt-6.2-sol"],
  deepseek: ["deepseek-flash"],
};
/** llm/providers.json `coach_typical_output_tokens`: the typical estimate follows the detail level (TD-A). */
const TYPICAL = { simple: 6000, default: 9000, detailed: 12000 };

async function freeze(
  config: CoachConfig,
  selection: CoachPick[],
  isRepair: boolean,
) {
  const id = ++seq;
  const current = revision;
  const sample =
    coachExamples.find(
      (input) =>
        input.language === config.language &&
        input.matches.length === selection.length,
    ) ??
    samples.find(
      ([, sample]) =>
        sample.contract === "2.1" &&
        sample.input.language === config.language &&
        sample.input.matches.length === selection.length,
    )?.[1].input;
  const matches =
    sample?.matches ??
    selection.flatMap((pick, i) => {
      const match = featured.find(
        (m) => pick.match_id === `coach-sample-${m.match}`,
      );
      return match ? [{ ...match, match: `M${i + 1}` }] : [];
    });
  // as native: DeepSeek takes no effort level; the others send the chosen one, else `coach_effort` (medium)
  if (config.provider === "deepseek" && config.effort) throw "llm_error.model_config";
  const effort = config.provider === "deepseek" ? null : (config.effort ?? "medium");
  const detail = config.detail ?? null;
  const body = JSON.stringify({
    model: config.model,
    ...(effort ? { effort } : {}),
    ...(detail && detail !== "default" ? { detail_paragraph: detail } : {}),
    input: {
      contract: "2.1",
      language: config.language,
      matches,
      catalog: sample?.catalog ?? [],
    },
    ...(isRepair ? { repair: { code: "length", path: "/summary" } } : {}),
  });
  const buffer = new TextEncoder().encode(body);
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  // The store key of exactly this ticked set: a saved report only when one covers it (2.1 before 2.0, as
  // store::selected); a send without one answers with a same-language case of the same size.
  const covering =
    samples.find(([id, s]) => s.contract === "2.1" && covers(id, selection, config.language)) ??
    samples.find(([id]) => covers(id, selection, config.language));
  sendAs =
    covering?.[0] ??
    samples.find(
      ([, s]) =>
        s.contract === "2.1" &&
        s.input.language === config.language &&
        s.input.matches.length === selection.length,
    )?.[0];
  const p: CoachPreview = {
    id,
    revision: current,
    hash,
    body,
    bytes: buffer.byteLength,
    saved_id: covering?.[0] ?? "",
    price_checked_on: "2026-11-18",
    prompt_hash: "",
    schema_hash: "",
    max_output_tokens: 32768,
    cost:
      settings() === "unknown-cost" || !PRICED[config.provider]?.includes(config.model)
        ? null
        : {
            typical_usd: buffer.length / 350000 + (0.09 * TYPICAL[detail ?? "default"]) / 9000,
            envelope_usd: buffer.length / 100000 + 0.34,
          },
    summary: {
      ...config,
      principles: sample?.catalog.length ?? 0,
      repair: isRepair,
      effort,
      detail,
      matches: matches.map((m) => ({
        alias: m.match,
        map: m.map,
        rounds: m.rounds_played,
        focus: m.focus?.player ?? null,
      })),
    },
  };
  if (current !== revision || id !== seq) throw "llm_error.consent";
  pending = { p, config, selection };
  return p;
}

export function coachPreview(config: CoachConfig, selection: CoachPick[]) {
  repair = undefined;
  failures = 0;
  // TA-6w fix 1 (Sol): frozen copies, as native deserializes its own; the caller's objects can change afterwards
  return freeze(structuredClone(config), structuredClone(selection), false);
}
export function coachInvalidate() {
  revision++;
  pending = undefined;
  repair = undefined;
  if (active) active.cancelled = true;
}
export function coachRepairPreview(id: number) {
  if (repair?.p.id !== id) throw "llm_error.consent";
  const { config, selection } = repair;
  repair = undefined;
  return freeze(config, selection, true);
}
export function coachCancel(id: number) {
  if (active?.id === id) active.cancelled = true;
}
export function coachOnProgress(listener: (e: CoachProgress) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export async function coachSend(approval: CoachApproval) {
  const frozen = pending;
  if (
    !frozen ||
    active ||
    approval.id !== frozen.p.id ||
    approval.hash !== frozen.p.hash ||
    approval.revision !== frozen.p.revision ||
    // as native `approve`: the frozen config, effort and detail level included
    JSON.stringify(approval.config) !== JSON.stringify(frozen.config) ||
    // and the frozen match selection with its teams (flow.rs `approve`, TA-6w after Sol's TA-6 review)
    picks(approval.selection) !== picks(frozen.selection) ||
    !coachTestKey()
  )
    throw "llm_error.consent";
  pending = undefined;
  const operation = { id: approval.id, cancelled: false };
  active = operation;
  const started = Date.now();
  try {
    const steps: [CoachProgress["stage"], number, boolean][] = [
      ["prepare", 4, false],
      ["waiting", 8, false],
      ["generating", 18, true],
      ["generating", 61, false],
      ["validating", 96, false],
    ];
    for (const [stage, pct, thinking] of steps) {
      if (operation.cancelled) throw "llm_error.cancelled";
      listeners.forEach((listen) =>
        listen({
          id: operation.id,
          stage,
          pct,
          elapsed_ms: Date.now() - started,
          thinking,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
    if (operation.cancelled) throw "llm_error.cancelled";
    if (
      settings() === "repair-fails" ||
      (settings() === "repair" && !failures)
    ) {
      failures++;
      if (!frozen.p.summary.repair) repair = frozen;
      throw "llm_error.invalid_output|length";
    }
    if (settings() === "network") throw "llm_error.network";
    const fresh = result(
      frozen.p.saved_id ||
        sendAs ||
        (frozen.config.language === "en" ? "06-three-en" : "01-lotus-zh"),
      frozen.config,
    );
    // TA-6: a fresh result whose save failed has no saved id ("回合复盘里看" then says it cannot be reopened)
    if (settings() === "save-failed") return { ...fresh, save_failed: true };
    // what was confirmed is what is saved: the frozen selection, teams and config, as native `send`; a covered set
    // replaces its saved report under the same id
    const kept = {
      ...asSent(fresh, frozen.selection),
      id: frozen.p.saved_id || `preview-new-${approval.id}`,
      created_at: Math.floor(Date.now() / 1000),
    };
    const ids = frozen.selection.map((p) => p.match_id);
    made.delete(kept.id);
    made.set(kept.id, {
      result: kept,
      ids,
      maps: ids.map((id) => mapOf(id, frozen.config.language)),
      picks: structuredClone(frozen.selection),
    });
    return kept;
  } finally {
    if (active === operation) active = undefined;
  }
}
/** The saved report of exactly this ticked set (same matches, same anchor teams, same language), as Rust's
 *  `store::selected` keys it. */
function covers(
  id: string,
  selection: CoachPick[] | undefined,
  language: CoachConfig["language"] | undefined,
) {
  const sample = coachFixtures[id];
  const ids = idsOf(id);
  return (
    !!selection?.length &&
    sample.input.language === language &&
    selection.length === ids.length &&
    ids.every((mid, i) =>
      selection.some(
        (p) =>
          p.match_id === mid &&
          (p.anchor_team ?? sample.anchor_teams[`M${i + 1}`]) ===
            sample.anchor_teams[`M${i + 1}`],
      ),
    )
  );
}
export function coachSavedList(
  selection?: CoachPick[],
  language?: CoachConfig["language"],
) {
  // a sample replaced by a send is listed once, as the new record
  const kept = samples.filter(([id]) => !removed.has(id) && !made.has(id));
  // a ticked set opens its 2.1 report if one is listed, else the newest 2.0 one (store::selected)
  const hits = kept.filter(([id]) => covers(id, selection, language));
  const pick =
    hits.find(([, s]) => s.contract === "2.1") ??
    hits.find(([, s]) => s.contract === "2.0");
  const fresh = [...made.values()].reverse().map(({ result, ids, maps, picks: sent }) => ({
    id: result.id,
    maps,
    matches: ids.length,
    created_at: result.created_at,
    config: result.config,
    // the same matches with the same teams (Sol: the same match as the other team is another set)
    matches_selection: sameSet(selection, sent) && result.config.language === language,
    contract: result.contract,
    match_ids: ids,
  }));
  return [...fresh, ...kept.map(([id, { input, contract }]) => ({
    id,
    maps: input.matches.map((m) => m.map),
    matches: input.matches.length,
    created_at: createdAt(id),
    config: result(id).config,
    matches_selection: pick?.[0] === id,
    contract,
    match_ids: idsOf(id),
  }))];
}
export function coachSavedOpen(id: string) {
  const kept = made.get(id);
  if (kept) return { status: "ready" as const, result: kept.result, reanalysed: false };
  if (removed.has(id) || !(id in coachFixtures))
    return { status: "missing" as const };
  return {
    status: "ready" as const,
    result: result(id),
    reanalysed: settings() === "reanalysed",
  };
}
export function coachSavedDelete(id: string) {
  made.delete(id);
  removed.add(id);
}
export const coachReplayMoment = () => null;
