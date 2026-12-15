import type { MatchFixture, RoundSide, TeamworkTables } from "./types";
import { records } from "./tactics";

const rowKeys = {
  attack: ["support", "flash_for", "smoke_flash", "entry_traded", "post_util"],
  defense: ["empty15", "left_early", "retake_util", "retake_alone"],
} as const;
type RowKey = (typeof rowKeys)[RoundSide][number];
type Fact = { hit: boolean; time: number | null; tag?: string };
type RoundFacts = TeamworkTables["team_round_facts"][number];
const buyLabels = [
  "full",
  "partial",
  "split",
  "eco",
  "pistol",
  "overtime",
] as const;
const roles = ["duelist", "initiator", "controller", "sentinel"] as const;

function byRound<Row extends { team: string; round_number: number }>(
  rows: readonly Row[],
  team: string,
) {
  return new Map(
    rows.filter((r) => r.team === team).map((r) => [r.round_number, r]),
  );
}

export function teamReview(
  tables: TeamworkTables,
  rounds: MatchFixture["rounds"],
  tactics: MatchFixture["tactics"],
  team: string,
) {
  const enemy = team === "Blue" ? "Red" : "Blue";
  const board = new Map(rounds.map((r) => [r.round_number, r]));
  // Use the plant entity timestamp that the team facts use.
  const plants = new Map(
    records(tactics, "round_columns", "rounds")
      .filter((r) => r.team === team && r.side === "attack")
      .map((r) => [r.round_number, r.plant_ms as number | null]),
  );
  const executes = byRound(tables.team_exec_facts, team);
  const enemyExecutes = byRound(tables.team_exec_facts, enemy);
  const retakes = byRound(tables.team_retake_facts, team);
  const arrivals = byRound(
    tables.team_retake_arrivals.filter((r) => r.arrival_order === 1),
    team,
  );
  const departures = new Map<number, { first: number; count: number }>();
  for (const { team: side, round_number, left_ms } of tables.team_left_early) {
    if (side !== team) continue;
    const previous = departures.get(round_number);
    departures.set(round_number, {
      first: Math.min(previous?.first ?? left_ms, left_ms),
      count: (previous?.count ?? 0) + 1,
    });
  }
  const teamRounds = tables.team_round_facts.filter((r) => r.team === team);
  const roundFacts = teamRounds.map((r) => ({
    round: r,
    facts: r.afk ? {} : factsAtRound(r),
  }));

  function factsAtRound(r: RoundFacts): Partial<Record<RowKey, Fact>> {
    const n = r.round_number;
    const timeline = board.get(n);
    const facts: Partial<Record<RowKey, Fact>> = {};
    if (r.side === "attack") {
      const exec = executes.get(n);
      if (exec) {
        const kinds = exec.exec_kinds;
        facts.smoke_flash = {
          hit:
            kinds.includes("smoke") &&
            (kinds.includes("flash") || kinds.includes("stun")),
          time: exec.exec_ms,
        };
        if (exec.entry_first != null) {
          facts.support = {
            hit: exec.entry_support_s != null,
            time: exec.entry_ms,
          };
          facts.flash_for = {
            hit: exec.entry_flash_for === true,
            time: exec.entry_ms,
          };
        }
        if (exec.entry_died_s != null) {
          facts.entry_traded = {
            hit: exec.entry_traded_3s === true,
            time:
              exec.entry_ms == null
                ? null
                : exec.entry_ms + Math.round(exec.entry_died_s * 1000),
          };
        }
      }
      if (r.plant_post_util != null)
        facts.post_util = {
          hit: r.plant_post_util,
          time: plants.get(n) ?? null,
        };
      return facts;
    }

    if (r.def_empty15 != null) {
      facts.empty15 = {
        hit: r.def_empty15.length > 0,
        tag: r.def_empty15.join(""),
        time: timeline?.buy_end_ms == null ? null : timeline.buy_end_ms + 15000,
      };
    }
    const enemyExec = enemyExecutes.get(n);
    if (enemyExec) {
      const departure = departures.get(n);
      facts.left_early = {
        hit: departure != null,
        tag: departure && departure.count > 1 ? String(departure.count) : "",
        time: departure?.first ?? enemyExec.exec_ms,
      };
    }
    const arrival = arrivals.get(n);
    if (arrival) {
      const retake = retakes.get(n);
      facts.retake_util = {
        hit: retake?.util_before === true,
        time: retake?.plant_ms ?? null,
      };
      facts.retake_alone = {
        hit: retake?.first_alone === true,
        time: arrival.arrival_ms,
      };
    }
    return facts;
  }

  function grid(side: RoundSide) {
    const sideRounds = roundFacts.filter((r) => r.round.side === side);
    return rowKeys[side].map((key) => {
      const cells = sideRounds.map(({ round, facts }) => ({
        round: round.round_number,
        won: round.won,
        afk: round.afk,
        fact: facts[key],
      }));
      return {
        key,
        cells,
        hits: cells.filter((c) => c.fact?.hit).length,
        eligible: cells.filter((c) => c.fact != null).length,
      };
    });
  }

  const gaps = teamRounds
    .filter((r) => !r.afk)
    .map((r) => executes.get(r.round_number)?.entry_second_s)
    .filter((n): n is number => n != null)
    .sort((a, b) => a - b);
  const middle = (gaps.length - 1) / 2;
  const comp = tables.team_comp.filter((r) => r.team === team);
  return {
    grid,
    secondGap: gaps.length
      ? (gaps[Math.floor(middle)] + gaps[Math.ceil(middle)]) / 2
      : null,
    buys: buyLabels.map((label) => ({
      label,
      count: teamRounds.filter((r) => r.buy_label === label).length,
    })),
    deaths: teamRounds.reduce((n, r) => n + r.deaths, 0),
    traded: teamRounds.reduce((n, r) => n + r.deaths_traded_3s, 0),
    roles: roles.map((role) => ({
      role,
      count: comp.filter((r) => r.role === role).length,
    })),
  };
}
