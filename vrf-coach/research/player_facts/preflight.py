"""Resumed P4-4a prerequisite audit; exits 2 at the first stop condition.

Run with env.sh loaded. Checks the recalled-swarm candidate first, then checks
lifetime coverage using the accepted 80 SQL. Never runs 81 SQL. Output contains
only replay prefixes, team/agent labels and facts, not account or actor IDs.
Optional --out writes redacted evidence JSON (not a player-facts golden).
The earlier one-use audit is historical evidence in PLAYER_FACTS.md / 8257fd2.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "pipeline"))
import run  # noqa: E402

KINDS = {"smoke", "flash", "molly", "stun", "wall", "recon", "trap"}


def trial_numbers():
    """Reproduce the design experiment without alive filtering or new SQL."""
    doc = json.loads((ROOT / "tests/golden/tactics/bb7cd1af.json").read_text())
    rounds = [dict(zip(doc["round_columns"], row)) for row in doc["rounds"]]
    events = [dict(zip(doc["event_columns"], row)) for row in doc["events"]]

    def count(team, player, plant=False, lane=False):
        anchor = "plant_ms" if plant else "exec_ms"
        eligible = [r for r in rounds if r["side"] == "attack"
                    and r["team"] == team and r[anchor] is not None]
        hits = [r["round_number"] + 1 for r in eligible if any(
            e["type"] == "utility" and e["round"] == r["round_number"]
            and e["player"] == player and e["detail"] in KINDS
            and (e["time_ms"] > r[anchor] if plant
                 else abs(e["time_ms"] - r[anchor]) <= 10000)
            and (not lane or e["lane"] == r["exec_site"]) for e in events)]
        return {"n": len(hits), "of_n": len(eligible), "game_rounds": hits}

    result = {
        "def_util_on_hit": count("Red", "Blue Killjoy", lane=True),
        "att_postplant_util": count("Blue", "Blue Killjoy", plant=True),
        "team_exec_util": {a: count("Blue", "Blue " + a)
                           for a in ("Phoenix", "Omen", "Sova", "Killjoy", "Sage")},
    }
    assert result["def_util_on_hit"] == {
        "n": 5, "of_n": 14, "game_rounds": [1, 4, 7, 8, 9]}
    assert result["att_postplant_util"] == {
        "n": 3, "of_n": 8, "game_rounds": [26, 28, 30]}
    assert [v["n"] for v in result["team_exec_util"].values()] == [10, 9, 5, 3, 0]
    assert all(v["of_n"] == 11 for v in result["team_exec_util"].values())
    return result


def raw_round(con, export, rn, include_internal=False):
    """Independently reconstruct utility from raw actors/fields in Python.

    Only round boundaries and pawn identity are taken from accepted base tables.
    Ownership, landing point, nearest region, and the class filter are recomputed.
    """
    r = run.rows(con, f"SELECT * FROM rounds WHERE round_number = {rn}")[0]
    bodies = dict(con.sql("SELECT character, player_state FROM body_owner").fetchall())
    players = {p["player_state"]: p for p in run.rows(
        con, "SELECT player_state, team, agent_en FROM players")}
    refs = {x["class_name"]: x for x in csv.DictReader(
        (run.REF_DIR / "utility_classes.csv").read_text().splitlines())}
    code = con.sql("SELECT map_codename FROM match").fetchone()[0]
    callouts = [x for x in csv.DictReader(
        (run.REF_DIR / "map_callouts.csv").read_text().splitlines())
        if x["map_codename"] == code]
    actors = run.rows(con, f"""SELECT actor_net_guid, time_ms, class_path, spawn_x, spawn_y
        FROM read_parquet('{export.as_posix()}/actors.parquet') WHERE event = 'open'
        AND time_ms >= {r['start_ms']} AND time_ms < {r['next_start_ms']}""")
    actors = [a for a in actors if (a["class_path"] or "").split(".")[-1] in refs]
    ids = ",".join(str(a["actor_net_guid"]) for a in actors) or "0"
    fields = run.rows(con, f"""SELECT actor_net_guid, field_name, value_i64, value_str
        FROM read_parquet('{export.as_posix()}/fields.parquet', file_row_number=true)
        WHERE actor_net_guid IN ({ids}) AND field_name IN ('Instigator','ReplicatedMovement')
        ORDER BY file_row_number""")
    grouped = {}
    for f in fields:
        grouped.setdefault(f["actor_net_guid"], []).append(f)
    actual, projected = [], []
    for a in actors:
        cls = a["class_path"].split(".")[-1]
        ref = refs[cls]
        if ref["kind"] not in KINDS:
            continue
        ff = grouped.get(a["actor_net_guid"], [])
        inst = next((f["value_i64"] for f in ff if f["field_name"] == "Instigator"
                     and f["value_i64"] is not None), None)
        ps = bodies.get(inst)
        if ps is None:
            raise AssertionError("Counted raw actor has no accepted owner")
        x, y = a["spawn_x"], a["spawn_y"]
        locations = [f["value_str"] for f in ff if f["field_name"] == "ReplicatedMovement"
                     and f["value_str"] is not None]
        if ref["loc"] == "path_end" and locations:
            loc = json.loads(locations[-1])["location"]
            x, y = loc["x"], loc["y"]
        nearest = min(callouts, key=lambda c: ((x - float(c["x"])) ** 2
                                              + (y - float(c["y"])) ** 2))
        actual.append((a["actor_net_guid"], ps, a["time_ms"], cls,
                       nearest["super_region"], nearest["region_en"]))
        p = players[ps]
        projected.append({"player": p["team"] + " " + p["agent_en"],
                          "side": "attack" if p["team"] == r["attacker_team"] else "defense",
                          "time_ms": a["time_ms"],
                          "t_s": round((a["time_ms"] - r["buy_end_ms"]) / 1000, 3),
                          "class_name": cls, "lane": nearest["super_region"],
                          "region_en": nearest["region_en"]})
    expected = con.execute("""SELECT actor_net_guid, player_state, time_ms, class_name,
        lane, region_en FROM tactic_utility WHERE round_number=?
        AND kind IN ('smoke','flash','molly','stun','wall','recon','trap')""", [rn]).fetchall()
    assert sorted(actual) == sorted(expected), "Raw utility does not reconcile"
    result = {"game_round": rn + 1, "barrier_ms": r["buy_end_ms"],
            "end_ms": r["end_ms"], "matched_rows": len(actual),
            "utility": sorted(projected, key=lambda u: (u["time_ms"], u["player"], u["class_name"]))}
    if include_internal:
        # Local verification only; callers must never serialize these join keys.
        result["internal"] = actual
    return result


def raw_lifecycle(con, export, actor, opened):
    """Read raw open/close evidence independently of the replay lifetime tables."""
    events = con.execute("""SELECT event, time_ms FROM read_parquet(?)
        WHERE actor_net_guid=? ORDER BY time_ms""",
        [str(export / "actors.parquet"), actor]).fetchall()
    assert ("open", opened) in events, "Missing raw entity open"
    return next((t for event, t in events if event == "close" and t >= opened), None)


def trap_check(con, export):
    """Check the four known placements before any other resumed prerequisite."""
    raw = raw_round(con, export, 0)
    selected = run.rows(con, """SELECT s.actor_net_guid, s.time_ms, s.end_t,
        s.util_seq, s.lane, s.region_en, r.buy_end_ms, r.end_ms, r.t1
        FROM replay_utility_source s JOIN players p USING(player_state)
        JOIN replay_rounds r USING(round_number)
        WHERE s.round_number=0 AND p.team='Blue' AND p.agent_en='Killjoy'
          AND s.class_name='Projectile_Killjoy_4_RemoteBees_MultiDetonate_C'
        ORDER BY s.time_ms""")
    assert [s["time_ms"] for s in selected] == [22902, 25450, 28945, 43115]
    evidence = []
    for row in selected:
        actor = row.pop("actor_net_guid")
        seq = row.pop("util_seq")
        row["raw_first_close_ms"] = raw_lifecycle(con, export, actor, row["time_ms"])
        actual = con.execute("""SELECT on_t, off_t FROM replay_utility_active
            WHERE round_number=0 AND util_seq=? ORDER BY on_t""", [seq]).fetchall()
        # An independent check, not a new lifetime definition for production.
        expected_end = min(row["raw_first_close_ms"] or row["t1"], row["t1"])
        assert row["end_t"] == expected_end
        assert actual == [(row["time_ms"], row["end_t"])]
        row["active_intervals"] = [list(span) for span in actual]
        row["present_at_barrier"] = any(a <= row["buy_end_ms"] < b for a, b in actual)
        evidence.append(row)
    passed = ([r["present_at_barrier"] for r in evidence] == [False, False, True, True]
              and all(r["end_t"] < evidence[2]["time_ms"] for r in evidence[:2]))
    return {"replay": "03a473ff", "game_round": 1, "player": "Blue Killjoy",
            "status": "passed" if passed else "blocked", "entities": evidence,
            "raw_utility_rows_matched": raw["matched_rows"]}


def audit():
    exports = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach/exports"))
    files = sorted((ROOT / "tests/golden/tactics").glob("*.json"))
    assert len(files) == 13
    assert files[0].stem == "03a473ff", "The recalled-swarm check must run first"
    report = {"status": "prerequisites_passed", "matches": [], "stop_reason": None}
    for f in files:
        export = exports / f.stem
        assert (export / "manifest.json").is_file(), f"Missing export {f.stem}"
        con = run.run_sql(export, only_prefixes={"60", "65", "75", "80"})
        try:
            if f.stem == "03a473ff":
                report["trap_check"] = trap_check(con, export)
                if report["trap_check"]["status"] == "blocked":
                    report.update(status="blocked", stop_reason="recalled_trap_still_present")
                    return report
                print("03a473ff round 1: earlier swarms closed; two entities present at barrier", flush=True)
            missing = run.rows(con, """SELECT u.actor_net_guid,
                u.round_number+1 AS game_round, p.team||' '||p.agent_en AS player,
                u.class_name, u.kind, u.phase, u.time_ms, r.end_ms AS round_end_ms, r.t1
                FROM tactic_utility u JOIN players p USING(player_state)
                JOIN replay_rounds r USING(round_number)
                WHERE u.time_ms < r.end_ms AND NOT EXISTS (SELECT 1 FROM replay_utility_source s
                    WHERE s.round_number=u.round_number AND s.actor_net_guid=u.actor_net_guid
                      AND s.time_ms=u.time_ms)
                ORDER BY u.round_number,u.time_ms,u.class_name""")
            for row in missing:
                actor = row.pop("actor_net_guid")
                row["raw_first_close_ms"] = raw_lifecycle(con, export, actor, row["time_ms"])
                row["after_replay_window_ms"] = row["time_ms"] - row["t1"]
                # Verify raw phase boundaries as well as the raw entity lifecycle.
                phases = con.execute("""SELECT time_ms FROM read_parquet(?)
                    WHERE field_name='MulticastSetPhase.NewPhase' AND value_i64=5
                      AND time_ms=?""", [str(export / "fields.parquet"), row["round_end_ms"]]).fetchall()
                assert phases, "Round end does not reconcile with raw phase writes"
            excluded = con.sql("""SELECT count(*), count(*) FILTER (WHERE u.time_ms>=r.t1)
                FROM tactic_utility u JOIN replay_rounds r USING(round_number)
                WHERE u.time_ms>=r.end_ms""").fetchone()
            counts = con.sql("""SELECT (SELECT count(*) FROM tactic_utility u
                JOIN rounds r USING(round_number) WHERE u.time_ms<r.end_ms),
                (SELECT count(*) FROM replay_utility),
                (SELECT count(*) FROM replay_utility WHERE end_t<t)""").fetchone()
            report["matches"].append({"replay": f.stem, "effect_entity_rows": counts[0],
                "replay_lifetime_rows": counts[1], "negative_replay_intervals": counts[2],
                "excluded_after_round_end": excluded[0], "excluded_after_t1": excluded[1],
                "missing_lifetimes": missing})
            if missing or counts[2]:
                report.update(status="blocked", stop_reason="effect_entity_lifetime_coverage_mismatch")
                print(f"{f.stem}: {counts[0]} effect entities, {counts[1]} replay lifetimes; "
                      f"{len(missing)} rows have no accepted lifetime", flush=True)
                return report
            # Preserve the original lane/anchor checks after the new lifetime gate.
            n, nulls = con.sql("""SELECT count(*), count(*) FILTER (WHERE lane IS NULL)
                FROM tactic_utility u JOIN rounds r USING(round_number)
                WHERE u.time_ms<r.end_ms AND kind IN
                ('smoke','flash','molly','stun','wall','recon','trap')""").fetchone()
            anchors = con.sql("""SELECT count(*) FROM round_tactics WHERE
                (side='attack' AND exec_class <> 'none' AND exec_ms IS NULL)
                OR (exec_site IS NOT NULL AND exec_ms IS NULL)
                OR (plant_site IS NOT NULL AND plant_ms IS NULL)""").fetchone()[0]
            report["matches"][-1].update(counted_entity_rows=n, null_lanes=nulls,
                                         missing_anchors=anchors)
            if nulls > .05 * n or anchors:
                report.update(status="blocked", stop_reason="missing_lane_or_anchor")
                return report
            print(f"{f.stem}: prerequisites passed; {excluded[0]} post-round entities excluded", flush=True)
        finally:
            con.close()
    return report


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path)
    args = ap.parse_args()
    report = audit()
    if args.out:
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if report["status"] == "blocked":
        print(f"BLOCKED: {report['stop_reason']}. No final player-facts tables were generated.")
        return 2
    print("Prerequisites passed; this is not final player-facts acceptance.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
