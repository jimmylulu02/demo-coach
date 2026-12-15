import { text, type Lang } from "./i18n";
import { providerKeys } from "./providers";
import type {
  CoachConfig,
  CoachPreview,
  CoachRequest,
  CoachRound,
  CoachTuple,
  MatchFixture,
  Team,
} from "./types";

export const MAX_COACH_MATCHES = 5;
export type CoachMatch = CoachRequest["matches"][number];
export type Principle = CoachRequest["catalog"][number];
type Condition = {
  all?: Condition[];
  any?: Condition[];
  key?: string;
  op?: string;
  field?: string;
  value?: unknown;
};

export function coachLink(matches: MatchFixture[]) {
  const params = new URLSearchParams();
  matches.forEach((match) => params.append("match", match.id));
  return `/coach?${params}`;
}

export function matchBlock(match: MatchFixture) {
  if (match.tactics.supported === false || !match.tactics.callouts)
    return "coach.unsupported_map";
  const agents = match.players.map(
    (player) => `${player.team}:${player.agent_en}`,
  );
  if (new Set(agents).size !== agents.length)
    return "llm_error.coach_duplicate_agent";
}

export function selectionError(
  matches: { block?: string; team?: Team }[],
  overflow = false,
) {
  if (overflow || matches.length > MAX_COACH_MATCHES) return "coach.limit";
  if (!matches.length) return "coach.select_prompt";
  return (
    matches.find((match) => match.block)?.block ??
    (matches.some((match) => !match.team)
      ? "coach.choose_team_reason"
      : undefined)
  );
}

export function providerLabel(lang: Lang, provider: CoachConfig["provider"]) {
  return text(lang, providerKeys(provider).name);
}

export function estimate(lang: Lang, cost: NonNullable<CoachPreview["cost"]>) {
  const usd = (amount: number) =>
    new Intl.NumberFormat(lang, {
      style: "currency",
      currency: "USD",
      currencyDisplay: "narrowSymbol",
      maximumFractionDigits: amount < 0.01 ? 4 : 2,
    }).format(amount);
  return `${usd(cost.typical_usd)}–${usd(cost.envelope_usd)}`;
}

export function requestSize(lang: Lang, bytes: number) {
  return new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(
    bytes / 1000,
  );
}

export function reportDate(lang: Lang, seconds: number) {
  return new Intl.DateTimeFormat(lang, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(seconds * 1000));
}

function field(value: unknown, key: string) {
  return value != null && typeof value === "object"
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

const us = (player: string) => player.startsWith("us:");

export function resolveFact(
  match: CoachMatch,
  round: CoachRound | undefined,
  fact: string,
) {
  const [block, key] = fact.split(".");
  if (block === "comp")
    return {
      ours: key === "us",
      value: match.players.filter((p) => us(p.player) === (key === "us")),
    };
  if (!round) return { ours: false, value: null };
  const attacking = round.side === "attack";
  if (block === "exec" || block === "plant")
    return { ours: attacking, value: field(round[block], key) };
  if (block === "entry")
    return {
      ours: attacking,
      value: field(round.exec?.entry, key === "first" ? "who" : key),
    };
  if (block === "def" || block === "retake")
    return { ours: !attacking, value: field(round[block], key) };
  if (fact === "entrants")
    return { ours: attacking, value: round.exec?.entrants };
  let value: unknown;
  switch (fact) {
    case "buy.label":
      value = round.buy.us;
      break;
    case "economy.desync":
      value = round.desync.us;
      break;
    case "round.deaths_traded":
      value = round.deaths.us ? round.deaths : null;
      break;
    case "death_context.nearest_teammate_m": {
      const distances = round.kills
        .filter((kill) => us(kill.victim) && kill.mate_m != null)
        .map((kill) => kill.mate_m);
      value = distances.length ? distances : null;
      break;
    }
  }
  return { ours: true, value };
}

const scalar = new Set(["present", "eq", "in", "lt", "le", "gt", "ge"]);
function perElement(c: Condition): boolean {
  const children = c.all ?? c.any;
  return children
    ? children.every(perElement)
    : !!c.field && scalar.has(c.op ?? "");
}

function matchesCondition(
  c: Condition,
  value: unknown,
  match: CoachMatch,
  round?: CoachRound,
): boolean {
  if (c.all)
    return c.all.every((child) => matchesCondition(child, value, match, round));
  if (c.any)
    return c.any.some((child) => matchesCondition(child, value, match, round));
  const rhs = c.value;
  if (c.op === "lt_field") {
    const a = field(value, c.field ?? "");
    const b = field(value, String(rhs));
    return typeof a === "number" && typeof b === "number" && a < b;
  }
  const lhs = !c.field
    ? value
    : Array.isArray(value) && !scalar.has(c.op ?? "")
      ? value.map((v) => field(v, c.field!))
      : field(value, c.field);
  if (lhs == null) return false;
  const list = Array.isArray(lhs) ? lhs : undefined;
  switch (c.op) {
    case "present":
      return list?.length !== 0;
    case "empty":
      return list
        ? list.length === 0
        : typeof lhs === "object" && !Object.keys(lhs).length;
    case "eq":
      return lhs === rhs;
    case "in":
      return Array.isArray(rhs) && rhs.includes(lhs);
    case "contains":
      return list?.includes(rhs) ?? false;
    case "lacks":
      return list ? !list.includes(rhs) : false;
    case "contains_any":
      return !!list && Array.isArray(rhs) && rhs.some((v) => list.includes(v));
    case "lacks_all":
      return !!list && Array.isArray(rhs) && !rhs.some((v) => list.includes(v));
    case "contains_value_of": {
      const other = resolveFact(match, round, String(rhs)).value;
      return other != null && (list?.includes(other) ?? false);
    }
  }
  if (typeof lhs !== "number" || typeof rhs !== "number") return false;
  switch (c.op) {
    case "lt":
      return lhs < rhs;
    case "le":
      return lhs <= rhs;
    case "gt":
      return lhs > rhs;
    case "ge":
      return lhs >= rhs;
    default:
      return false;
  }
}

export function factMoment(
  round: CoachRound | undefined,
  fact: string,
): string | undefined {
  if (!round) return;
  const entry = round.exec?.entry;
  if (["entry.died_s", "entry.traded_3s", "entry.traded_5s"].includes(fact)) {
    if (!entry || entry.died_s == null) return;
    const [m, s] = entry.clock.split(":").map(Number);
    const time = Math.max(0, Math.floor(m * 60 + s - entry.died_s));
    return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, "0")}`;
  }
  if (fact.startsWith("entry.")) return entry?.clock;
  if (fact.startsWith("exec.") || fact === "entrants") return round.exec?.clock;
  if (fact.startsWith("plant.")) return round.plant?.clock;
  if (fact === "def.at15" || fact === "def.empty15")
    return round.def.at15 ? "1:25" : undefined;
  if (fact === "def.left_early") return round.def.left_early?.[0]?.left;
  if (fact.startsWith("def.")) return round.exec?.clock;
  if (
    ["retake.arrivals", "retake.util_before", "retake.first_alone"].includes(
      fact,
    )
  )
    return round.retake?.arrivals[0]?.t;
  if (fact.startsWith("retake.")) return round.retake ? "+0.0" : undefined;
  if (fact === "round.deaths_traded")
    return round.kills.find((k) => us(k.victim) && !k.traded_3s)?.t;
  if (fact === "death_context.nearest_teammate_m")
    return round.kills.find((k) => us(k.victim) && k.mate_m != null)?.t;
  if (fact === "buy.label" || fact === "economy.desync") return "1:40";
}

export function roundJudgement(
  principle: Principle,
  match: CoachMatch,
  round?: CoachRound,
) {
  if (round && (!principle.sides.includes(round.side) || round.afk.us))
    return null;
  const gates = (fact: Principle["facts"][number]) =>
    (fact.only_if as Condition[]).every((gate) =>
      matchesCondition(
        gate,
        resolveFact(match, round, gate.key ?? "").value,
        match,
        round,
      ),
    );
  const rules = principle.facts.filter((fact) => fact.polarity !== "context");
  const keys = [...new Set(rules.map((rule) => rule.key))].filter((key) => {
    const fact = rules.find((rule) => rule.key === key)!;
    const resolved = resolveFact(match, round, key);
    return resolved.ours && resolved.value != null && gates(fact);
  });
  const passing = rules.filter((rule) => {
    if (!keys.includes(rule.key) || !gates(rule)) return false;
    const { value } = resolveFact(match, round, rule.key);
    const condition = rule.when as Condition;
    return Array.isArray(value) && perElement(condition)
      ? value.some((entry) => matchesCondition(condition, entry, match, round))
      : matchesCondition(condition, value, match, round);
  });
  const bad = passing.find((rule) => rule.polarity === "not_done");
  const good = passing.find((rule) => rule.polarity === "done");
  const judgement = bad ?? good;
  const facts = [...new Set([...(judgement ? [judgement.key] : []), ...keys])];
  return keys.length
    ? {
        polarity: judgement?.polarity ?? "none",
        fact: facts.find((fact) => factMoment(round, fact) !== undefined),
        facts,
      }
    : null;
}

export function lookupTuple(input: CoachRequest, tuple: CoachTuple) {
  const match = input.matches.find((m) => m.match === tuple.match);
  return {
    match,
    round: match?.rounds.find((round) => round.r === tuple.round),
  };
}

/** The "+" panel's model short list per provider (the Settings model is added when it is not in it; anything else
 *  goes through "其他…"). Only the models llm/providers.json prices get a cost estimate. */
export const COACH_MODELS: Record<CoachConfig["provider"], string[]> = {
  anthropic: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  openai: ["gpt-6.1-sol", "gpt-6.2-sol"],
  deepseek: ["deepseek-flash"],
};
export const COACH_EFFORTS = ["low", "medium", "high"] as const;
/** The level the coach request uses today (llm/providers.json `coach_effort`: medium for Anthropic and OpenAI). */
export const DEFAULT_EFFORT = "medium" as const;
/** Whether a thinking-effort level can be chosen: DeepSeek's request only turns thinking on or off
 *  (`coach_thinking`), so it has no level; null = it can. */
export function effortBlock(provider: CoachConfig["provider"]) {
  return provider === "deepseek" ? "coach.effort_none_deepseek" : null;
}
/** TD-A: the AI report's detail levels; the Settings default is "detailed" (the user, TD-0). "default" is the
 *  system prompt unchanged; the others add one paragraph (llm/coach/prompts/detail.*.md). */
export const COACH_DETAILS = ["simple", "default", "detailed"] as const;
export const DEFAULT_DETAIL = "detailed" as const;
/** The report's own choices as the saved list, the duplicate notice and the report header show them: provider · model,
 *  then the effort and the detail level when the saved config has them (reports from before TA-6 phase 2 do not). */
export function configParts(lang: Lang, config: CoachConfig) {
  return [
    `${providerLabel(lang, config.provider)} · ${config.model}`,
    config.effort && text(lang, "coach.effort_line", { level: text(lang, `coach.effort_${config.effort}`) }),
    config.detail && text(lang, "coach.detail_line", { level: text(lang, `coach.detail_${config.detail}`) }),
  ].filter((x): x is string => !!x);
}
