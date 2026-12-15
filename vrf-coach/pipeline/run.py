"""Thin runner for the pipeline SQL (research / tests). The desktop app runs the same .sql files.

Usage:
  python pipeline/run.py --export <export-dir> [--export ...] --out <dir> [--golden] [--me <subject>]
                         [--vrfkit-derived <dir>]

  --export          a `vrfkit export` directory (no --checkpoints needed)
  --out             where to write <replay>.json (one file per export)
  --golden          redacted output for tests/golden: no account IDs, no NetGUIDs
  --me              account UUID to mark as "is_me" (only a boolean is written, never the ID)
  --vrfkit-derived  directory with <replay>.rounds.parquet / <replay>.damage.parquet written by
                    vrfkit's tools/extract_rounds.py and tools/extract_damage_events.py; adds
                    external cross-checks (X2, X3). The app has no Python and skips these.

Exit status 1 when any check has status 'fail' (output is still written, for the report).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import duckdb

PIPELINE = Path(__file__).resolve().parent
SQL_DIR = PIPELINE / "sql"
REF_DIR = PIPELINE / "ref"
SCHEMA_VERSION = 1


def sql_files(only_prefixes=None) -> list[Path]:
    """Pipeline SQL in execution order; `only_prefixes` (e.g. {"60", "61"}) keeps phase 1 (00-59)
    plus the files starting with those two digits, so one detector group can be tested alone."""
    files = sorted(SQL_DIR.glob("*.sql"))
    if only_prefixes is None:
        return files
    prefixes = set(only_prefixes)
    # Player facts (81) read the replay lifetimes of 80; the number keeps name order = run order,
    # which is also the order the Rust engine embeds and executes (engine/build.rs).
    if "81" in prefixes:
        prefixes.update({"60", "65", "75", "80"})
    return [p for p in files if p.name[:2] < "60" or p.name[:2] in prefixes]


def run_sql(export: Path, only_prefixes=None) -> duckdb.DuckDBPyConnection:
    con = duckdb.connect()
    for path in sql_files(only_prefixes):
        sql = path.read_text(encoding="utf-8")
        sql = sql.replace("{export_dir}", export.resolve().as_posix()).replace("{ref_dir}", REF_DIR.as_posix())
        con.execute(sql)
    return con


def rows(con, query):
    cur = con.execute(query)
    names = [d[0] for d in cur.description]
    return [dict(zip(names, r)) for r in cur.fetchall()]


def external_checks(con, replay: str, derived: Path):
    """Compare against vrfkit's own derived views (independent implementations, same replay)."""
    out = []
    rounds_file, damage_file = derived / f"{replay}.rounds.parquet", derived / f"{replay}.damage.parquet"
    if rounds_file.exists():
        r = rows(con, f"""
            SELECT count(*) AS n,
                   count(*) FILTER (WHERE abs(a.start_ms - t.start_ms) <= 1 AND a.buy_end_ms = t.buy_end_ms
                                     AND a.end_ms = t.post_round_ms AND a.winning_team = t.winning_team
                                     AND a.winning_role = t.winning_role AND a.result = t.result
                                     AND a.attacker_team = t.attacker_team) AS same,
                   (SELECT count(*) FROM read_parquet('{rounds_file.as_posix()}')) AS n_tool
            FROM rounds a JOIN read_parquet('{rounds_file.as_posix()}') t USING (round_number)""")[0]
        ok = r["same"] == r["n"] == r["n_tool"] == rows(con, "SELECT count(*) AS n FROM rounds")[0]["n"]
        out.append(("X2_rounds_vs_vrfkit", "match", f"{r['n_tool']} rounds identical",
                    f"{r['same']}/{r['n']}", "ok" if ok else "fail"))
    if damage_file.exists():
        r = rows(con, f"""
            WITH t AS (SELECT row_number() OVER (ORDER BY time_ms, packet_id, victim_actor_net_guid, damage_dealt) AS rn, *
                       FROM read_parquet('{damage_file.as_posix()}')),
                 s AS (SELECT row_number() OVER (ORDER BY time_ms, packet_id, victim_actor, damage_dealt) AS rn, *
                       FROM damage_events)
            SELECT (SELECT count(*) FROM t) AS n_tool, (SELECT count(*) FROM s) AS n_sql,
                   count(*) FILTER (WHERE t.time_ms = s.time_ms AND t.victim_actor_net_guid = s.victim_actor
                                     AND t.damage_dealt IS NOT DISTINCT FROM s.damage_dealt
                                     AND t.regional_damage IS NOT DISTINCT FROM s.regional_damage
                                     AND t.damager_player_state IS NOT DISTINCT FROM s.damager_player_state
                                     AND t.weapon_class_path IS NOT DISTINCT FROM s.weapon_class_path
                                     AND t.killed IS NOT DISTINCT FROM s.killed) AS same
            FROM t JOIN s USING (rn)""")[0]
        ok = r["n_tool"] == r["n_sql"] == r["same"]
        out.append(("X3_damage_vs_vrfkit", "match", f"{r['n_tool']} invocations identical",
                    f"{r['same']}/{r['n_sql']}", "ok" if ok else "fail"))
    return out


def r1(x):
    return None if x is None else round(float(x), 1)


def build(export: Path, golden: bool, me: str | None, derived: Path | None) -> dict:
    con = run_sql(export)
    replay = export.name
    match = rows(con, "SELECT *, strftime(started_at_utc, '%Y-%m-%dT%H:%M:%SZ') AS started_at FROM match")[0]
    match.pop("started_at_utc")

    labels = {r["player_state"]: r["label"] for r in rows(con, "SELECT * FROM player_labels")}
    stats = rows(con, """SELECT s.*, (SELECT count(*) FROM player_round_afk a
                                       WHERE a.player_state = s.player_state AND a.afk_penalized) AS afk_rounds
                         FROM player_stats s ORDER BY team, agent_en""")
    weapons = rows(con, "SELECT * FROM player_weapon_stats ORDER BY player_state, shots DESC, weapon_en")
    p_rounds = rows(con, """SELECT pr.*, a.afk_penalized FROM player_rounds pr
                            LEFT JOIN player_round_afk a USING (player_state, round_number)
                            ORDER BY player_state, round_number""")
    rounds = rows(con, "SELECT * EXCLUDE (next_start_ms, result_ms) FROM rounds JOIN round_scores USING (round_number) ORDER BY round_number")
    checks = rows(con, "SELECT * FROM checks ORDER BY check_id, item, expected, actual")
    if derived:
        checks += [dict(zip(("check_id", "item", "expected", "actual", "status"), c))
                   for c in external_checks(con, replay, derived)]

    players = []
    for s in stats:
        ps = s["player_state"]
        p = {
            "key": labels[ps], "team": s["team"], "agent_en": s["agent_en"], "agent_zh": s["agent_zh"],
            "agent_role": s["agent_role"], "competitive_tier": s["competitive_tier"],
            "kills": s["kills"], "deaths": s["deaths"], "assists": s["assists"],
            "score": s["score"], "acs": r1(s["acs"]),
            "damage_dealt": r1(s["damage_dealt"]), "damage_received": r1(s["damage_received"]), "adr": r1(s["adr"]),
            "damage_dealt_rpc_enemy": r1(s["damage_dealt_rpc_enemy"]),
            "shots_fired": int(s["shots_fired"]), "gun_hits": int(s["gun_hits"]),
            "head_hits": int(s["head_hits"]), "body_hits": int(s["body_hits"]), "leg_hits": int(s["leg_hits"]),
            "headshot_pct": r1(s["headshot_pct"]),
            "ultimates_used": s["ultimates_used"], "afk_rounds": s["afk_rounds"],
            "weapons": [
                {k: (r1(w[k]) if k == "damage" else (int(w[k]) if isinstance(w[k], float) else w[k]))
                 for k in ("weapon_en", "weapon_category", "shots", "hits", "head_hits", "body_hits",
                           "leg_hits", "killing_blows", "damage")}
                for w in weapons if w["player_state"] == ps],
            "rounds": [
                {k: (r1(r[k]) if k == "damage_rpc" else r[k])
                 for k in ("round_number", "side", "won", "kills", "deaths", "damage_rpc", "shots_fired",
                           "start_money", "spent", "end_money", "end_loadout_value", "afk_penalized")}
                for r in p_rounds if r["player_state"] == ps],
        }
        if me is not None:
            p["is_me"] = (s["subject"] or "").lower() == me.lower()
        if not golden:
            p["subject"] = s["subject"]
            p["player_state"] = ps
        players.append(p)

    summary = {st: sum(c["status"] == st for c in checks) for st in ("ok", "known", "fail")}
    doc = {
        "schema": SCHEMA_VERSION,
        "replay": replay,
        "match": {k: (v if not isinstance(v, float) else round(v, 2)) for k, v in match.items()},
        "rounds": rounds,
        "players": players,
        "checks": {"summary": summary,
                   "not_ok": [c for c in checks if c["status"] != "ok"]},
    }
    if golden:
        doc["match"].pop("match_id", None)
    return doc


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--export", action="append", required=True, type=Path)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--golden", action="store_true")
    ap.add_argument("--me")
    ap.add_argument("--vrfkit-derived", type=Path)
    args = ap.parse_args(argv)
    args.out.mkdir(parents=True, exist_ok=True)
    failed = False
    for export in args.export:
        doc = build(export, args.golden, args.me, args.vrfkit_derived)
        (args.out / f"{export.name}.json").write_text(
            json.dumps(doc, ensure_ascii=False, indent=1, default=str) + "\n", encoding="utf-8")
        s = doc["checks"]["summary"]
        m = doc["match"]
        print(f"{export.name}: {m['map_en']} {m['red_score']}-{m['blue_score']} {m['queue_inferred']} "
              f"flags={m['flags']} checks ok={s['ok']} known={s['known']} fail={s['fail']}")
        failed |= s["fail"] > 0
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
