// Strict TypeScript port of research/tactics/render_texts.py.
import { resources, template, type Lang } from "./i18n";
import fixtureData from "./fixtures/data.json";
import type { Row, Team } from "./types";
export type AgentToken = { agent_en: string; label: string; team: Team };
export type Segment = string | AgentToken;
export interface SetupItem {
  kind: string;
  detail: string;
  segments: Segment[];
  time_ms: number;
  player: string | null;
  ref: string | null;
  index: number;
}
export const records = (g: Row, cols: string, rows: string): Row[] =>
  g[rows].map((r: unknown[]) =>
    Object.fromEntries(g[cols].map((c: string, i: number) => [c, r[i]])),
  );
export class Texts {
  data: Row;
  constructor(
    public lang: Lang,
    public map?: string,
  ) {
    this.data = resources[lang].tactics;
  }
  t(key: string, vars: Row = {}) {
    return template(this.data, key, vars);
  }
  agent(player: string) {
    const name = player.slice(player.indexOf(" ") + 1);
    const a = (fixtureData.agents as Row)[name];
    if (!a) throw Error(`Unknown agent: ${name}`);
    return this.lang === "en" ? a.name_en : a.name_zh;
  }
  token(player: string): AgentToken {
    return {
      agent_en: player.slice(player.indexOf(" ") + 1),
      label: this.agent(player),
      team: player.split(" ")[0] as Team,
    };
  }
  region(region: string) {
    return this.t(
      this.map && this.data.region_map?.[this.map]?.[region]
        ? `region_map.${this.map}.${region}`
        : `region.${region}`,
    );
  }
  place(lane: string, region: string | null): string {
    const l = this.t(`lane.${lane}`);
    return region === null
      ? this.t("place_lane", { lane: l })
      : region === "Site"
        ? this.t("place_site", { lane: l })
        : this.t("place", { lane: l, region: this.region(region) });
  }
  site(letter: string) {
    return this.t("place_site", { lane: this.t(`lane.${letter}`) });
  }
  // Split the template's placeholders, never infer agent tokens from a rendered sentence.
  segments(
    key: string,
    vars: Record<string, string | number | AgentToken>,
  ): Segment[] {
    const node = key.split(".").reduce((n: any, p) => n?.[p], this.data);
    if (typeof node !== "string") throw Error(`Missing text key: ${key}`);
    const out: Segment[] = [];
    let last = 0;
    for (const m of node.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
      if (!(m[1] in vars)) throw Error(`${key}: missing ${m[1]}`);
      if (m.index! > last) out.push(node.slice(last, m.index));
      const value = vars[m[1]];
      out.push(typeof value === "object" ? value : String(value));
      last = m.index! + m[0].length;
    }
    if (last < node.length) out.push(node.slice(last));
    if (out.some((s) => typeof s === "string" && /\{\{|\}\}/.test(s)))
      throw Error(`${key}: leftover placeholder`);
    return out;
  }
}
export const segmentText = (parts: Segment[]) =>
  parts.map((p) => (typeof p === "string" ? p : p.label)).join("");
export function setupItem(tx: Texts, it: Row, index = 0): SetupItem {
  const kind = it.item;
  let segments: Segment[];
  const place = () => tx.place(it.lane, it.region_en);
  if (kind === "utility")
    segments = tx.segments(
      (it.n || 1) <= 1 ? "item.utility.one" : "item.utility.many",
      {
        agent: tx.token(it.player),
        kind: tx.t(`kind.${it.detail}`),
        n: it.n,
        place: place(),
      },
    );
  else if (kind === "fake") {
    segments = [tx.t(`item.fake.${it.detail}`, { site: tx.site(it.lane) })];
    if (it.n) segments.push(tx.t("item.fake.pulled", { n: it.n }));
  } else if (kind === "mid_control")
    segments = [tx.t("item.mid_control", { seconds: it.n })];
  else if (kind === "lurk")
    segments = tx.segments(it.n ? "item.lurk.kills" : "item.lurk.alone", {
      agent: tx.token(it.player),
      place: place(),
      kills: it.n,
    });
  else if (kind === "opening")
    segments = tx.segments(`item.opening.${it.detail}`, {
      agent: tx.token(it.player),
      other: tx.token(it.ref),
      place: place(),
    });
  else if (kind === "push")
    segments = tx.segments("item.push", {
      agent: tx.token(it.player),
      place: place(),
    });
  else throw Error(`Unknown setup item: ${kind}`);
  return {
    kind,
    detail: it.detail,
    segments,
    time_ms: it.time_ms,
    player: it.player,
    ref: it.ref,
    index,
  };
}
export function executeCell(tx: Texts, r: Row) {
  if (r.side !== "attack") return tx.t("empty");
  return r.exec_class === "none"
    ? tx.t("execute.none", {
        reason: tx.t(`no_exec.${r.no_exec_reason || "no_commit"}`),
      })
    : tx.t("execute.done", {
        clock: r.exec_clock,
        players: r.exec_players,
        class: tx.t(`class.${r.exec_class}`),
      });
}
export function siteCell(tx: Texts, r: Row) {
  return r.side !== "attack" || !r.exec_site
    ? tx.t("empty")
    : tx.t(r.rotated_from ? "site_cell.rotated" : "site_cell.plain", {
        from: r.rotated_from,
        site: r.exec_site,
      });
}
export function plantCell(tx: Texts, r: Row) {
  if (!r.plant_site) return tx.t("plant_cell.none");
  if (r.plant_clock === null)
    return tx.t("plant_cell.after_end", { site: r.plant_site });
  let out = tx.t("plant_cell.planted", {
    clock: r.plant_clock,
    site: r.plant_site,
  });
  if (r.side === "attack" && r.post_plant_att !== null)
    out += tx.t("plant_cell.numbers", {
      own: r.post_plant_att,
      opp: r.post_plant_def,
    });
  return out;
}
export function resultCell(tx: Texts, r: Row) {
  return tx.t(`result_cell.${r.won ? "won" : "lost"}`, {
    how: tx.t(`result.${r.result}.${r.won ? "won" : "lost"}`),
  });
}
export function defenseCell(tx: Texts, r: Row) {
  if (r.side !== "defense") return tx.t("empty");
  const parts: string[] = [];
  if (r.formation_15)
    parts.push(
      tx.t("defense.spread", {
        formation: r.formation_15,
        lanes: r.label_lanes
          .split("-")
          .map((x: string) => tx.t(`lane_short.${x}`))
          .join("-"),
      }),
    );
  for (const [field, key] of [
    ["mid_extra_15", "mid_extra"],
    ["spawn_15", "spawn"],
    ["rotations_pre_plant", "rotations"],
  ] as const)
    if (r[field]) parts.push(tx.t(`defense.${key}`, { n: r[field] }));
  // Preserve Python ordering: stack precedes rotations.
  const rotation = r.rotations_pre_plant ? parts.pop() : null;
  if (r.stack_15)
    parts.push(tx.t("defense.stack", { lane: tx.t(`lane.${r.stack_15}`) }));
  if (rotation) parts.push(rotation);
  if (r.retake_arrivals)
    parts.push(
      tx.t("defense.retake", {
        n: r.retake_arrivals,
        seconds: num(r.retake_first_s),
      }),
    );
  if (r.post_plant_att !== null)
    parts.push(
      tx.t("defense.post_plant", {
        own: r.post_plant_def,
        opp: r.post_plant_att,
      }),
    );
  return parts.length ? parts.join(tx.t("sep")) : tx.t("empty");
}
// Python round() uses ties-to-even. This also handles its exact x.25/x.75 cases.
export function num(x: number) {
  const scaled = x * 10;
  const floor = Math.floor(scaled);
  const rounded =
    scaled - floor === 0.5 ? floor + (floor % 2) : Math.round(scaled);
  return String(rounded / 10);
}
export function renderRow(tx: Texts, r: Row, items: Row[]) {
  const setup = items.map((it, i) => setupItem(tx, it, i));
  return {
    round: `${r.round_number + 1} ${tx.t("team." + r.team)} ${tx.t("side." + r.side)}`,
    score: tx.t("score_cell", { own: r.score_own, opp: r.score_opp }),
    setup,
    execute: executeCell(tx, r),
    site: siteCell(tx, r),
    plant: plantCell(tx, r),
    result: resultCell(tx, r),
    defense: defenseCell(tx, r),
  };
}
export function renderRounds(g: Row, lang: Lang) {
  const tx = new Texts(lang, g.map);
  const items = records(g, "item_columns", "setup_items").sort(
    (a, b) =>
      a.round - b.round || a.team.localeCompare(b.team) || a.order - b.order,
  );
  return records(g, "round_columns", "rounds").map((r) => ({
    round: r.round_number,
    team: r.team,
    row: r,
    cells: renderRow(
      tx,
      r,
      items.filter((i) => i.round === r.round_number && i.team === r.team),
    ),
  }));
}
export function patternLine(tx: Texts, p: Row) {
  // "No site" is a sentence of its own: the key would read "3 次打 未进点" / "went no site".
  if (p.pattern === "exec_site" && p.key === "none")
    return tx.t("pattern.exec_none", { n: p.n, of_n: p.of_n });
  if (p.pattern === "setup_to_site" && p.key.split(">")[1] === "none") {
    const [name, where] = p.key.split(">")[0].split(":");
    return tx.t("pattern.setup_to_none", {
      n: p.n,
      of_n: p.of_n,
      won: p.won,
      setup: tx.t(`pattern_setup.${name}`, where ? { site: tx.site(where) } : {}),
    });
  }
  let key =
    p.pattern === "exec_class"
      ? tx.t(`class.${p.key}`)
      : p.pattern === "exec_site"
        ? p.key === "none"
          ? tx.t("pattern_key.none")
          : p.key
        : p.pattern === "stack_15"
          ? tx.t(`lane.${p.key}`)
          : p.key;
  const vars: Row = { n: p.n, of_n: p.of_n, won: p.won, key };
  if (p.pattern === "setup_to_site") {
    const [setup, site] = p.key.split(">");
    const [name, where] = setup.split(":");
    vars.setup = tx.t(
      `pattern_setup.${name}`,
      where ? { site: tx.site(where) } : {},
    );
    vars.key = site === "none" ? tx.t("pattern_key.none") : tx.site(site);
  }
  return tx.t(`pattern.${p.pattern}`, vars);
}
export function renderPatterns(g: Row, lang: Lang) {
  const tx = new Texts(lang, g.map);
  return records(g, "pattern_columns", "patterns")
    .filter((p) => p.notable)
    .map((p) => ({ team: p.team, side: p.side, sentence: patternLine(tx, p) }));
}
