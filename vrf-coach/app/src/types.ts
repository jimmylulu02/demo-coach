export type Team = "Red" | "Blue";
export type RoundSide = "attack" | "defense";
export type Row = Record<string, any>;
export interface Player extends Row {
  key: string;
  team: Team;
  /** Opaque session key, never an account UUID. */
  account: string;
  agent_en: string;
  agent_zh: string;
  agent_role: string;
  is_me: boolean;
  kills: number;
  deaths: number;
  assists: number;
  acs: number;
  adr: number;
  headshot_pct: number;
}
export interface Finding extends Row {
  kind: "problem" | "weak" | "strength";
  rank: number;
  family: string;
  primary_metric: string;
  value: number;
  peer: number;
  n_total: number;
  s: number;
  matches: number;
  recurrence: number;
  min_n: number;
  better: "higher" | "lower" | "none";
  trend?: { match_id: string; value: number; peer: number; n: number }[];
  supporting: Row[];
}
export interface Ranking {
  ranked: Finding[];
  examples: Row[];
  excluded_match_ids: string[];
}
interface TeamRoundKey {
  team: Team;
  round_number: number;
}
export interface TeamworkTables {
  team_exec_facts: (TeamRoundKey & {
    exec_ms: number;
    exec_kinds: string[];
    entry_first: string | null;
    entry_ms: number | null;
    entry_support_s: number | null;
    entry_flash_for: boolean | null;
    entry_second_s: number | null;
    entry_died_s: number | null;
    entry_traded_3s: boolean | null;
  })[];
  team_entrants: (TeamRoundKey & {
    player: string;
    entry_order: number | null;
    entry_ms: number | null;
    pre_in: boolean;
  })[];
  team_round_facts: (TeamRoundKey & {
    side: RoundSide;
    won: boolean;
    afk: boolean;
    plant_post_util: boolean | null;
    def_empty15: string[] | null;
    buy_label: string;
    deaths: number;
    deaths_traded_3s: number;
  })[];
  team_left_early: (TeamRoundKey & { left_ms: number })[];
  team_retake_facts: (TeamRoundKey & {
    plant_ms: number;
    util_before: boolean | null;
    first_alone: boolean | null;
  })[];
  team_retake_arrivals: (TeamRoundKey & {
    arrival_order: number;
    arrival_ms: number;
  })[];
  team_comp: { team: Team; role: string | null }[];
}
export interface MatchFixture {
  id: string;
  match: Row;
  rounds: Row[];
  players: Player[];
  ranking: Record<string, Ranking>;
  tactics: Row;
  teamwork?: TeamworkTables;
}
export type Status =
  "queued" | "reading" | "analyzing" | "done" | "failed" | "cancelled";
export interface FileJob {
  file_id: string;
  name: string;
  path: string;
  status: Status;
  pct: number;
  fixture?: MatchFixture;
  error?: { code: string; build?: string; detail?: string };
}

export type CoachTeam = "Blue" | "Red";
export type CoachSide = "us" | "them";
export type CoachLanguage = "en" | "zh-CN";
export type CoachProvider = "anthropic" | "openai" | "deepseek";
export interface CoachConfig {
  provider: CoachProvider;
  model: string;
  language: CoachLanguage;
  /** TA-6 phase 2: the report's thinking effort ("+" panel); absent for DeepSeek, the connection test and reports
   *  saved before phase 2. */
  effort?: CoachEffort;
  /** TD-A: the report's detail level; absent in reports saved before phase 2 (nothing is shown for them). */
  detail?: CoachDetail;
}
export interface CoachPick {
  match_id: string;
  anchor_team?: CoachTeam | null;
}
export interface CoachPreview {
  id: number;
  revision: number;
  saved_id: string;
  body: string;
  hash: string;
  bytes: number;
  cost: { typical_usd: number; envelope_usd: number } | null;
  price_checked_on: string;
  prompt_hash: string;
  schema_hash: string;
  max_output_tokens: number;
  summary: Omit<CoachConfig, "effort" | "detail"> & {
    matches: {
      alias: string;
      map: string;
      rounds: number;
      focus: string | null;
    }[];
    principles: number;
    repair: boolean;
    /** The effort the body sends (the chosen one, else the provider's default); null for DeepSeek. */
    effort: CoachEffort | null;
    /** The chosen detail level; null when none was chosen. */
    detail: CoachDetail | null;
  };
}
export type CoachEffort = "low" | "medium" | "high";
export type CoachDetail = "simple" | "default" | "detailed";
export type CoachApproval = Pick<CoachPreview, "id" | "hash" | "revision"> & {
  config: CoachConfig;
  selection: CoachPick[];
};
export interface CoachProgress {
  id: number;
  stage: "prepare" | "waiting" | "generating" | "validating";
  pct: number;
  elapsed_ms: number;
  thinking: boolean;
}
export interface CoachTuple {
  match: string;
  round: number | null;
  fact: string;
}
export interface CoachIssue {
  principle: string;
  title: string;
  observed: string;
  fix_team: string;
  fix_you: string | null;
  evidence: CoachTuple[];
  replay: CoachTuple;
  confidence: "low" | "medium";
}
/** Contract 2.0 (frozen): saved reports from before TA-5 open as "旧版报告" (TEAM_ASSESSMENT 5.8). */
export interface CoachReport20 {
  contract: "2.0";
  language: CoachLanguage;
  summary: string;
  issues: CoachIssue[];
  strengths: {
    principle: string;
    title: string;
    text: string;
    evidence: CoachTuple[];
  }[];
  next_match: { issue: number; text: string }[];
}
/** Contract 2.1 (TEAM_ASSESSMENT 5.1): the local card slots. */
export interface CoachIssue21 {
  principle: string;
  title: string;
  observed: string;
  why: string;
  steps: string[];
  fix_you: string | null;
  evidence: CoachTuple[];
  replay: CoachTuple;
  confidence: "low" | "medium";
}
export interface CoachStrength21 {
  principle: string;
  title: string;
  observed: string;
  why: string;
  keep: string[];
  you: string | null;
  evidence: CoachTuple[];
}
export interface CoachReport21 {
  contract: "2.1";
  language: CoachLanguage;
  summary: string;
  issues: CoachIssue21[];
  strengths: CoachStrength21[];
  next_match: { issue: number; text: string }[];
}
export type CoachReport = CoachReport20 | CoachReport21;
export interface CoachRound {
  r: number;
  side: "attack" | "defense";
  won: boolean;
  result: string;
  afk: Record<CoachSide, boolean>;
  buy: Record<CoachSide, string | null>;
  desync: Record<CoachSide, boolean | null>;
  exec: {
    team: CoachSide;
    site: string;
    class: string;
    clock: string;
    fake_site: string | null;
    kinds: string[];
    util_players: number;
    entrants: { who: string; clock: string | null }[];
    entry: {
      who: string;
      role: string;
      clock: string;
      support_s: number | null;
      support_last_s: number | null;
      support_kinds: string[];
      support_by: string[];
      dry: boolean;
      self_only: boolean;
      flash_for: boolean;
      self_flash: boolean;
      second_s: number | null;
      mate_m: number | null;
      died_s: number | null;
      traded_3s: boolean | null;
      traded_5s: boolean | null;
      kill: boolean;
    } | null;
  } | null;
  plant: {
    team: CoachSide;
    site: string;
    clock: string;
    post_util: boolean | null;
  } | null;
  def: {
    team: CoachSide;
    at15: { A: number; B: number; C: number | null } | null;
    empty15: string[] | null;
    on_site: number | null;
    util: boolean | null;
    left_early:
      | {
          who: string;
          from: string;
          to: string;
          left: string;
          arrived: string | null;
          attackers_seen: number;
          att_util_there: boolean;
        }[]
      | null;
  };
  retake: {
    team: CoachSide;
    alive: number;
    anchors: number;
    anchor_players: string[];
    arrivals: { who: string; t: string }[];
    util_before: boolean | null;
    first_alone: boolean | null;
    defused: boolean;
  } | null;
  deaths: {
    us: number;
    us_traded_3s: number;
    them: number;
    them_traded_3s: number;
  };
  kills: {
    t: string;
    killer: string | null;
    victim: string;
    traded_3s: boolean;
    place: string | null;
    mate_m: number | null;
  }[];
}
export interface CoachRequest {
  contract: "2.0" | "2.1";
  language: CoachLanguage;
  catalog_version: string;
  matches: {
    match: string;
    map: string;
    queue: string;
    rounds_played: number;
    score: Record<CoachSide, number>;
    first_side_us: CoachRound["side"];
    overtime: boolean;
    flags: string[];
    players: { player: string; name: string; role: string }[];
    focus: {
      player: string;
      facts: { key: string; side: string; n: number; of_n: number }[];
      economy: { rounds: number; solo_buy: number; solo_save: number };
    } | null;
    rounds: CoachRound[];
  }[];
  catalog: {
    id: string;
    topic: string;
    short: string;
    text: string;
    solo_queue_note: string | null;
    scope: string;
    sides: CoachRound["side"][];
    roles: string[];
    confidence: CoachIssue["confidence"];
    source_kinds: string[];
    facts: {
      key: string;
      polarity: "not_done" | "done" | "context";
      when: unknown;
      only_if: unknown[];
    }[];
    thresholds: {
      id: string;
      value: number;
      unit: string;
      kind: string;
      fact: string;
    }[];
    min_evidence: { unit: "rounds" | "matches"; n: number };
  }[];
  aggregates: {
    principle: string;
    scope: string;
    of: number;
    not_done: number;
    done: number | null;
    not_done_won: number;
    done_won: number | null;
    keys: { key: string; of: number; not_done: number; done: number | null }[];
    counts: { name: string; value: number | null }[];
    focus: { name: string; value: number }[] | null;
  }[];
}
/** 2.1 request additions (TEAM_ASSESSMENT 5.2): the local assessment rows and the per-round verdicts. */
export type CoachAssessmentRow = {
  scope: string;
  issues: [string, string, string][];
  strengths: [string, string, string][];
  thin: unknown[];
  na: unknown[];
};
export type CoachVerdictRow = {
  principle: string;
  scope: string;
  not_done?: Record<string, (number | null)[]>;
  done?: Record<string, (number | null)[]>;
};
export interface CoachRequest21 extends CoachRequest {
  contract: "2.1";
  assessment: CoachAssessmentRow[];
  verdicts: CoachVerdictRow[];
}
/** `contract` names the report's contract; a result whose `report.contract` differs is unreadable (TA-6). */
export type CoachResult = CoachResultBase &
  (
    | {
        contract: "2.0";
        report: CoachReport20;
        strength_replays?: (CoachTuple | null)[];
      }
    | {
        contract: "2.1";
        input: CoachRequest21;
        report: CoachReport21;
        /** One per kept strength, in order; null: no local moment (no replay button). */
        strength_replays: (CoachTuple | null)[];
      }
  );
export type CoachResult20 = Extract<CoachResult, { contract: "2.0" }>;
export type CoachResult21 = Extract<CoachResult, { contract: "2.1" }>;
export interface CoachResultBase {
  id: string;
  input: CoachRequest;
  report: CoachReport;
  repairs: { code: string; item?: string; reason?: string; dropped?: number }[];
  aliases: Record<string, string>;
  anchor_teams: Record<string, CoachTeam>;
  replay_hashes: string[];
  usage: Record<string, number>;
  created_at: number;
  config: CoachConfig;
  save_failed: boolean;
}
export interface CoachSavedSummary {
  id: string;
  maps: string[];
  matches: number;
  created_at: number;
  config: CoachConfig;
  matches_selection: boolean;
  /** The saved report's own contract ("2.0" rows are "旧版"). */
  contract: string;
  /** The stored replays resolved to the loaded match ids, stored order; missing ones left out (TA-5 ruling 6). */
  match_ids: string[];
}
export type CoachSaved =
  | { status: "ready"; result: CoachResult; reanalysed: boolean }
  | { status: "missing" | "invalid" | "unreadable" };

// ---- TD-2: the tactical detail level facts (`tactics_levels`, docs/TACTICS_LEVELS.md) ----------------------------
// Language-free and level-free: the same response for every `tacticsDetail`; the page (TD-3) filters by level and
// formats every time with `round-clock.ts`. Validated by `levels-validate.ts` before anything else sees it.
/** "Blue Sage": a player of this match, by team and agent. */
export type LevelLabel = string;
/** "A/Link": `<lane>/<region>` of the map's callouts. */
export type LevelCell = string;
export type LevelSite = "A" | "B" | "C";
export type LevelUtilKind = "smoke" | "flash" | "molly" | "stun" | "wall" | "recon";
export type LevelBuy = "pistol" | "eco" | "partial" | "split" | "full" | "overtime" | null;
export interface LevelFirst {
  t: number;
  killer: LevelLabel | null;
  victim: LevelLabel | null;
  ours_died: boolean;
  traded: boolean;
  mate_m: number | null;
  cell: LevelCell | null;
}
export interface LevelUlt {
  n: number;
  post_plant: number;
  who: LevelLabel[];
}
type Tl<K extends string, F> = { t: number; k: K; seek: boolean } & F;
export type LevelTimelineRow =
  | Tl<"kill", { a: LevelLabel | null; b: LevelLabel | null; w: string | null; cell: LevelCell | null }>
  | Tl<"util", { a: LevelLabel; kind: LevelUtilKind | "trap" | "move" | "heal" | "decoy" | "other"; ult: boolean; cell: LevelCell | null }>
  | Tl<"plant", { site: LevelSite; ours: boolean }>
  | Tl<"defuse", { ours: boolean }>
  | Tl<"entry", { a: LevelLabel; n: number; site: LevelSite }>
  | Tl<"arrival", { a: LevelLabel; n: number }>
  | Tl<"left", { a: LevelLabel; from: string | null; to: string | null }>
  | Tl<"setup15", { label: string; lanes: string }>;
interface LevelBoth {
  r: number;
  first: LevelFirst | null;
  ult: LevelUlt;
  buy: { ours: LevelBuy; theirs: LevelBuy };
  timeline: LevelTimelineRow[];
}
export interface LevelEntrant {
  who: LevelLabel;
  t: number;
  via: LevelCell | null;
  seen4: LevelCell | null;
}
export interface LevelAttackRow extends LevelBoth {
  side: "attack";
  timing: {
    cls: "none" | "exec_only" | "dry" | "self_only" | "tight" | "early";
    site: LevelSite | null;
    exec_t: number | null;
    entry_t: number | null;
    entrant: LevelLabel | null;
    kinds: LevelUtilKind[];
    last_s: number | null;
    support_kinds: LevelUtilKind[];
    support_by: LevelLabel[];
    smoke_before: boolean | null;
    smoke_after: boolean | null;
  };
  entry_none: "no_exec" | "no_entry" | "after_plant" | null;
  entry: {
    order: LevelEntrant[];
    pre_in: number;
    second_s: number | null;
    mate_m: number | null;
    died_s: number | null;
    traded_3s: boolean | null;
    ways: number | null;
  } | null;
  coverage: { site: LevelSite; cells: LevelCell[]; smoke: LevelCell[]; other: LevelCell[]; none: LevelCell[] } | null;
  spread30: { label: string; lanes: string } | null;
  decision: { last_util_t: number | null; exec_t: number } | null;
  util_order: {
    exec_t: number;
    entry_t: number | null;
    items: { t: number; who: LevelLabel; kind: LevelUtilKind }[];
    more: number;
  } | null;
  lurk: { who: LevelLabel; t: number; cell: LevelCell | null; died_pre_exec: boolean; kills: number }[];
  post_plant: { site: LevelSite; alive: number; measured: number; near: number; spread_m: number } | null;
  man_up: { exec_s: number | null; planted: boolean } | null;
}
export interface LevelDefenseRow extends LevelBoth {
  side: "defense";
  def: { opp_site: LevelSite | null; util: boolean | null };
  deep: { who: LevelLabel; by: LevelLabel | null; t: number; cell: LevelCell; traded: boolean; opening: boolean }[] | null;
  stack: { evaluable: boolean; hits: { t: number; a: LevelLabel; b: LevelLabel; cell: LevelCell | null }[] };
  empty15: string[];
  at15: Record<string, number> | null;
  anchor: {
    site: LevelSite;
    n: number;
    /** `unknown`: the hold ended where the position could not be measured (fix 2, B3); `left` only when measured out. */
    anchors: { who: LevelLabel; held_s: number; how: "died" | "left" | "unknown" | "round_end"; kills: number }[];
    mate: { who: LevelLabel; s: number } | null;
  } | null;
  retake: {
    n: number;
    first_s: number;
    who: LevelLabel[];
    via: (LevelCell | null)[];
    seen4: (LevelCell | null)[];
    ways: number | null;
  } | null;
}
export type LevelRow = LevelAttackRow | LevelDefenseRow;
export interface LevelMatchRow {
  r: 0;
  side: "match";
  timing: { exec: number; tight: number; early: number; dry: number; self_only: number; exec_only: number };
  deep: { n: number; traded: number };
  stack_rounds: number;
  formations: { n_def: number; top: string | null; top_n: number; run: number; run_label: string | null };
  clutch: { n: number; won: number };
  ult: { n: number; after_end: number };
}
export interface LevelPicks {
  cap: number;
  /** True when every pick is on one side (reported, R1). */
  one_side: boolean;
  rounds: { r: number; why: ("pistol" | "bad" | "sim" | "fill")[] }[];
}
export type TacticsLevels =
  | {
      version: number;
      read: "ok";
      team: CoachTeam;
      /** The match's map codename; the client checks cells and lanes against this map's names (vocab.json, B2). */
      map: string;
      match: LevelMatchRow | null;
      rounds: LevelRow[];
      /** Rounds whose stored row failed the whitelist (r 0 = the match row); the response never carries them. */
      invalid: { r: number }[];
      /** The Default level's important rounds (R1), null when the round replay cannot be read. */
      picks: LevelPicks | null;
    }
  | { version: number; read: "missing"; team: CoachTeam; reason: "no_table" | "no_rows" }
  | { version: number; read: "old_version" | "unsupported_map"; team: CoachTeam };
