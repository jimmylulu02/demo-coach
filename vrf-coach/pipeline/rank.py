"""Thin, local-only runner for problem ranking (DuckDB 1.4).

  source vrf-coach/scripts/env.sh
  python vrf-coach/pipeline/rank.py --export DIR [--export DIR ...]
      [--scope match|combined] [--player me|all]

The account key is only used inside in-memory connections. Console and golden output use labels.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import duckdb

import run

RANKING_SQL = run.PIPELINE / "multi" / "ranking.sql"


def append_match(destination, source):
    """Copy only the two documented interface tables into another in-memory connection."""
    for name in ("ranking_inputs", "ranking_events"):
        incoming = source.execute(f"SELECT * FROM {name}").fetch_arrow_table()
        destination.register("_ranking_incoming", incoming)
        target = name + "_all"
        destination.execute(f"CREATE TABLE IF NOT EXISTS {target} AS SELECT * FROM _ranking_incoming LIMIT 0")
        destination.execute(f"INSERT INTO {target} SELECT * FROM _ranking_incoming")
        destination.unregister("_ranking_incoming")


def evaluate(con, scope):
    """Execute the same ranking SQL the desktop app will use."""
    if scope not in ("match", "combined"):
        raise ValueError("scope must be match or combined")
    con.execute("CREATE OR REPLACE TABLE ranking_params(scope VARCHAR)")
    con.execute("INSERT INTO ranking_params VALUES (?)", [scope])
    con.execute(RANKING_SQL.read_text(encoding="utf-8"))
    return con


def load_exports(paths):
    """Build detector inputs once per distinct export; reject repeated match ids."""
    con = duckdb.connect()
    try:
        seen = set()
        for path in paths:
            with run.run_sql(Path(path)) as source:
                match_id = source.execute("SELECT match_id FROM match").fetchone()[0]
                if match_id in seen:
                    raise ValueError("the same match was supplied more than once")
                if source.execute("SELECT count(*) FROM checks WHERE status = 'fail'").fetchone()[0]:
                    raise ValueError("a source match failed pipeline cross-checks")
                seen.add(match_id)
                append_match(con, source)
        if not seen:
            raise ValueError("at least one export is required")
        return con
    except Exception:
        con.close()
        raise


def round_numbers(value):
    """Stable, two-decimal JSON values, including nested DuckDB structs/lists."""
    if isinstance(value, float):
        return round(value, 2)
    if isinstance(value, dict):
        return {key: round_numbers(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [round_numbers(item) for item in value]
    return value


def redacted(con, player_key=None):
    """Golden representation: labels replace identities and example actor ids stay private.

    Combined golden output is deliberately limited to the locally selected player (named 'me').
    """
    scope = con.execute("SELECT scope FROM ranking_params").fetchone()[0]
    if scope == "combined" and player_key is None:
        raise ValueError("combined golden output requires a locally selected player")
    params = [] if player_key is None else [player_key]
    where = "" if player_key is None else "WHERE player_key = ?"
    players = con.execute(f"SELECT DISTINCT player_key, label FROM ranking_inputs_all {where} "
                          "ORDER BY label", params).fetchall()
    result = {"scope": scope, "players": {}}
    for key, label in players:
        display = label if scope == "match" else "me"
        if display in result["players"]:
            continue
        cursor = con.execute("""
            SELECT * EXCLUDE (player_key, label) FROM ranked_problems WHERE player_key = ?
            ORDER BY (kind = 'strength'), rank, family
        """, [key])
        names = [column[0] for column in cursor.description]
        ranked = [dict(zip(names, row)) for row in cursor.fetchall()]
        cursor = con.execute("""
            SELECT e.* EXCLUDE (player_key, other_player), p.label AS other_player
            FROM problem_examples e LEFT JOIN (
                SELECT DISTINCT match_id, player_state, label FROM ranking_inputs_all
            ) p ON p.match_id = e.match_id AND p.player_state = e.other_player
            WHERE e.player_key = ?
            ORDER BY e.family, e.value DESC NULLS LAST, e.match_id, e.time_ms, e.event_type,
                     e.round_number, p.label NULLS LAST
        """, [key])
        names = [column[0] for column in cursor.description]
        examples = [dict(zip(names, row)) for row in cursor.fetchall()]
        excluded = con.execute("SELECT excluded_match_ids FROM _ranking_players WHERE player_key = ?", [key]).fetchone()
        result["players"][display] = round_numbers({
            "ranked": ranked, "examples": examples, "excluded_match_ids": excluded[0] if excluded else [],
        })
    return result


def print_result(con, player_key=None):
    scope = con.execute("SELECT scope FROM ranking_params").fetchone()[0]
    players = con.execute("""
        SELECT player_key, string_agg(DISTINCT label, ' / ' ORDER BY label) AS label
        FROM ranking_inputs_all GROUP BY player_key ORDER BY label
    """).fetchall()
    for key, labels in players:
        if player_key is not None and key != player_key:
            continue
        display = "me" if player_key is not None else labels
        rows = con.execute("""
            SELECT kind, rank, family, value, peer, s FROM ranked_problems WHERE player_key = ?
            ORDER BY (kind = 'strength'), rank
        """, [key]).fetchall()
        print(f"{scope}: {display}")
        if not any(row[0] == "problem" for row in rows):
            print("  No clear weakness; positive gaps are relative weaknesses.")
        for kind, index, family, value, peer, score in rows:
            print(f"  {kind:8} {index} {family:12} {value:.2f} vs {peer:.2f}  s={score:.2f}")
        excluded = con.execute("SELECT excluded_match_ids FROM _ranking_players WHERE player_key = ?", [key]).fetchone()
        if excluded and excluded[0]:
            print(f"  Excluded matches: {len(excluded[0])} (kill_outlier)")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--export", action="append", required=True, type=Path)
    parser.add_argument("--scope", choices=("match", "combined"), default="match")
    parser.add_argument("--player", choices=("me", "all"), default="all")
    args = parser.parse_args(argv)
    me = os.environ.get("VRF_COACH_ME") if args.player == "me" else None
    if args.player == "me" and not me:
        parser.error("--player me requires VRF_COACH_ME in the machine-local environment")
    paths = [path.resolve() for path in args.export]
    if len(set(paths)) != len(paths):
        parser.error("the same export was supplied more than once")
    if any(not (path / "manifest.json").exists() for path in paths):
        parser.error("each export must contain manifest.json")
    batches = [paths] if args.scope == "combined" else [[path] for path in paths]
    try:
        for batch in batches:
            with load_exports(batch) as con:
                if me and not con.execute("SELECT count(*) FROM ranking_inputs_all WHERE player_key = ?", [me]).fetchone()[0]:
                    print("Selected player is absent from this input.")
                    continue
                evaluate(con, args.scope)
                print_result(con, me)
    except (duckdb.Error, ValueError, OSError):
        # Raw database errors can quote source rows containing private account keys.
        print("Ranking failed: check the local exports, reference files and SQL.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
