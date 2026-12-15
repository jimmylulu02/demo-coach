// The link between the report and the round review (docs/NAV_EXPORT_SPEC.md). TA-4 only emits links
// (assessment cards, the trend line, later the AI report); TA-4b only opens them. Both sides use this module.
import rules from "../../llm/team_assessment.json";

export const LINK_VERSION = 1;
export const TEAMS = ["Red", "Blue"] as const;
export type Team = (typeof TEAMS)[number];
export const PRINCIPLES: readonly string[] = Object.keys(rules.principles);
const MATCH = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Registry keys of the round replay rows (ROUND_REPLAY A.6): "<kind>:<rest>", e.g. kill:98, entry:13,
// kill:98+3s, left:Red KAY/O:2445945. Never coordinates, never account IDs.
const KEY = /^[a-z][a-z0-9_]*:[A-Za-z0-9 /+:._-]{1,96}$/;
const MAX_ROUND = 99;

export type RoundLink = {
  /** The loaded match ID (never an alias such as M2; the emitter resolves aliases). */
  m: string;
  /** The engine team key whose view opens. */
  team: Team;
  /** Round number, from 1, as the rows' r and the DTO's r. */
  r: number;
  /** The principle the right-hand pane selects. Absent on a key-round link of the "我自己" part (a clutch, a
   *  first kill: no principle); the round then opens its default view and only the anchor is highlighted. */
  p?: string;
  /** The evidence anchor: a top-level moment ID of the row. Absent when the view has none (text views). */
  a?: string;
  /** The merged sub-anchor: a component key inside moment a whose own time the clock starts at. */
  sub?: string;
};

export type LinkError =
  | "not_review"
  | "bad_version"
  | "bad_match"
  | "bad_team"
  | "bad_round"
  | "bad_principle"
  | "bad_anchor"
  | "bad_sub"
  | "sub_without_anchor"
  | "duplicate_field"
  | "unknown_field";

export class LinkInvalid extends Error {
  constructor(public code: LinkError) {
    super(code);
  }
}

function check(link: RoundLink): RoundLink {
  if (typeof link.m !== "string" || !MATCH.test(link.m))
    throw new LinkInvalid("bad_match");
  if (!TEAMS.includes(link.team)) throw new LinkInvalid("bad_team");
  if (!Number.isInteger(link.r) || link.r < 1 || link.r > MAX_ROUND)
    throw new LinkInvalid("bad_round");
  if (link.p !== undefined && !PRINCIPLES.includes(link.p))
    throw new LinkInvalid("bad_principle");
  if (link.a !== undefined && !KEY.test(link.a))
    throw new LinkInvalid("bad_anchor");
  if (link.sub !== undefined) {
    if (link.a === undefined) throw new LinkInvalid("sub_without_anchor");
    if (!KEY.test(link.sub) || link.sub === link.a)
      throw new LinkInvalid("bad_sub");
  }
  return link;
}

const FIELDS = ["v", "team", "r", "p", "a", "sub"];

/** The in-app route (HashRouter path) of a link. Throws LinkInvalid on a field that would not parse back. */
export function encodeLink(link: RoundLink): string {
  check(link);
  const q = new URLSearchParams();
  q.set("v", String(LINK_VERSION));
  q.set("team", link.team);
  q.set("r", String(link.r));
  if (link.p !== undefined) q.set("p", link.p);
  if (link.a !== undefined) q.set("a", link.a);
  if (link.sub !== undefined) q.set("sub", link.sub);
  return `/match/${encodeURIComponent(link.m)}/report/review?${q.toString()}`;
}

/** Parse a route (with or without the leading "#"). Strict: every problem is a LinkInvalid code. */
export function parseLink(route: string): RoundLink {
  const path = route.startsWith("#") ? route.slice(1) : route;
  const [pathname, search = ""] = path.split("?", 2);
  const hit = /^\/match\/([^/?#]+)\/report\/review\/?$/.exec(pathname);
  if (!hit) throw new LinkInvalid("not_review");
  let m: string;
  try {
    m = decodeURIComponent(hit[1]);
  } catch {
    throw new LinkInvalid("bad_match");
  }
  return parseQuery(m, new URLSearchParams(search));
}

/** The same check for a review page that already has the match ID from the router and the query. */
export function parseQuery(m: string, q: URLSearchParams): RoundLink {
  const seen = new Set<string>();
  for (const key of q.keys()) {
    if (key === "player") continue; // the report page's own focus player; not a link field
    if (!FIELDS.includes(key)) throw new LinkInvalid("unknown_field");
    if (seen.has(key)) throw new LinkInvalid("duplicate_field");
    seen.add(key);
  }
  if (q.get("v") !== String(LINK_VERSION)) throw new LinkInvalid("bad_version");
  const r = q.get("r") ?? "";
  if (!/^[1-9][0-9]?$/.test(r)) throw new LinkInvalid("bad_round");
  const link: RoundLink = { m, team: q.get("team") as Team, r: Number(r) };
  if (q.has("p")) link.p = q.get("p")!;
  if (q.has("a")) link.a = q.get("a")!;
  if (q.has("sub")) link.sub = q.get("sub")!;
  return check(link);
}

/** Aliases (M1…) of a merged report or an AI report → the link's real match ID. */
export function resolveAlias(
  aliases: Record<string, { m: string; team: Team }>,
  alias: string,
) {
  const hit = aliases[alias];
  if (!hit) throw new LinkInvalid("bad_match");
  return hit;
}

// ---- Opening (TA-4b): what the round review does with a link ------------------------------------------

export const ROW_VERSION = 3;
type Moment = { id: string; k: string; t: number; c?: [string, string, number][] };
type View = { p: string; st: "sim" | "cue" | "text"; anchor?: string };
export type ReviewRow = {
  v: number;
  team: string;
  r: number;
  state: "ok" | "nothing" | "not_assessed";
  moments: Moment[];
  views?: View[];
};
/** The match-level facts the opener reads before the row (ROUND_REPLAY A.7, in this order). */
export type ReviewSource =
  | { kind: "missing" } // no team_round_replay for this match / team (404, empty table)
  | { kind: "unsupported_map" }
  | { kind: "rows"; version: number; rows: ReviewRow[] };

export type OpenPlan =
  | { read: "missing" | "old_version" | "unsupported_map" }
  | {
      read: "not_assessed" | "nothing";
      round: number;
      /** The link's principle is not a candidate of this round (old report, data changed); false for a link
       *  without a principle. */
      fallback: boolean;
    }
  | {
      read: "ok";
      round: number;
      /** Index into row.views: the link's principle, else the default view (0). */
      view: number;
      /** True when the link's principle is not a candidate of this round. */
      fallback: boolean;
      /** The selected view only gives text (no simulation, no cue). */
      textOnly: boolean;
      /** Index into row.moments of the moment the key-moment list highlights, or null. */
      moment: number | null;
      /** The clock to start at: the sub-anchor's own time, else the anchor's, else null (first moment). */
      t: number | null;
    };

/** ROUND_REPLAY A.7 + B.7 as a pure function: read state first, then view, then anchor. */
export function openPlan(link: RoundLink, source: ReviewSource): OpenPlan {
  if (source.kind === "missing") return { read: "missing" };
  if (source.kind === "unsupported_map") return { read: "unsupported_map" };
  if (source.version !== ROW_VERSION) return { read: "old_version" };
  const row = source.rows.find((x) => x.r === link.r);
  if (!row) return { read: "missing" }; // a missing round never falls back to round 1
  if (row.v !== ROW_VERSION) return { read: "old_version" };
  if (row.state !== "ok")
    return { read: row.state, round: row.r, fallback: link.p !== undefined };
  const views = row.views ?? [];
  // A link without a principle (a key round of the "我自己" part) opens the default view and still uses its anchor.
  const own = link.p === undefined ? -1 : views.findIndex((v) => v.p === link.p);
  const view = own >= 0 ? own : 0;
  let moment: number | null = null;
  let t: number | null = null;
  if ((own >= 0 || link.p === undefined) && link.a !== undefined) {
    // The anchor is a top-level moment, or (older emitters) a component of a merged one.
    let i = row.moments.findIndex((x) => x.id === link.a);
    let comp: string | undefined = link.sub;
    if (i < 0) {
      i = row.moments.findIndex((x) => x.c?.some((c) => c[1] === link.a));
      comp = link.a;
    }
    if (i >= 0) {
      moment = i;
      const part = comp
        ? row.moments[i].c?.find((c) => c[1] === comp)
        : undefined;
      t = part ? part[2] : row.moments[i].t;
    }
  }
  return {
    read: "ok",
    round: row.r,
    view,
    fallback: link.p !== undefined && own < 0,
    textOnly: views[view]?.st === "text",
    moment,
    t,
  };
}
