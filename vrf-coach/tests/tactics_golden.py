"""Compare the pipeline's tactical tables with P2-6's anonymous reference output.

The projection and ordering match research/tactics/prototype.py:expected(). No account IDs or
NetGUIDs are returned, including the other player in kill events and opening setup items.
"""
import json
import os
import sys
from pathlib import Path
from time import perf_counter

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

GOLDEN = HERE / "golden" / "tactics"
EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach" / "exports"))
LABEL = "(SELECT p.team || ' ' || p.agent_en FROM players p WHERE p.player_state = {})"
ROUND_COLS = [
    "round_number", "team", "side", "won", "result", "score_own", "score_opp", "formation_15",
    "label_lanes", "mid_extra_15", "spawn_15", "stack_15", "exec_site", "exec_ms", "exec_clock",
    "exec_class", "exec_players", "no_exec_reason", "plant_site", "plant_ms", "plant_clock",
    "setup_util", "fake_site", "rotated_from", "mid_control", "lurkers", "opening", "opening_lane",
    "opening_ms", "def_pushes", "rotations_pre_plant", "rotations_post_plant", "post_plant_att",
    "post_plant_def", "retake_arrivals", "retake_first_s",
]
ITEM_COLS = [
    "round", "team", "side", "order", "item", "time_ms", "player", "detail", "n", "lane",
    "region_en", "ref",
]
PATTERN_COLS = ["team", "side", "pattern", "key", "n", "of_n", "won", "notable"]
EVENT_COLS = [
    "type", "round", "time_ms", "team", "side", "player", "detail", "lane", "region_en", "value", "ref",
]


def r1(value):
    return None if value is None or value != value else round(float(value), 1)


def snapshot(con) -> dict:
    """Read the same columns and row order as the reference implementation."""
    rounds = con.sql(f"SELECT {', '.join(ROUND_COLS)} FROM round_tactics ORDER BY round_number, side").fetchall()
    events = con.sql(f"""
        SELECT event_type, round_number, time_ms, team, side, {LABEL.format('e.player_state')}, detail, lane, region_en,
               value, CASE WHEN event_type = 'kill' THEN {LABEL.format('TRY_CAST(e.ref AS BIGINT)')} ELSE ref END
        FROM tactic_events e ORDER BY event_id""").fetchall()
    zones = con.sql("SELECT lane || ' ' || region_en, zone FROM callout_zones ORDER BY 1").fetchall()
    items = con.sql(f"""
        SELECT round_number, team, side, item_order, item, time_ms, {LABEL.format('i.player_state')}, detail, n, lane,
               region_en, CASE WHEN item = 'opening' THEN {LABEL.format('TRY_CAST(i.ref AS BIGINT)')} ELSE ref END
        FROM round_setup_items i ORDER BY round_number, team, item_order""").fetchall()
    meta = con.sql("SELECT map_codename, (SELECT count(*) FROM map_callouts) FROM match").fetchone()
    patterns = con.sql("""SELECT team, side, pattern, key, n, of_n::INTEGER, won, notable FROM tactic_patterns
                          ORDER BY team, side, pattern, key""").fetchall()
    return {
        "map": meta[0], "callouts": meta[1], "zones": dict(zones), "round_columns": ROUND_COLS,
        "rounds": [[r1(v) if isinstance(v, float) else v for v in row] for row in rounds],
        "item_columns": ITEM_COLS, "setup_items": [list(row) for row in items],
        "pattern_columns": PATTERN_COLS, "patterns": [list(row) for row in patterns],
        "event_columns": EVENT_COLS,
        "events": [[r1(v) if isinstance(v, float) else v for v in row] for row in events],
    }


def actual(export: Path) -> dict:
    con = run.run_sql(export, only_prefixes={"60", "65", "75"})
    try:
        return snapshot(con)
    finally:
        con.close()


def available(test) -> list[Path]:
    """Skip without any local export (a clean checkout, CI); require all 13 when some are there and the local export
    directory is explicitly configured."""
    files = sorted(GOLDEN.glob("*.json"))
    test.assertEqual(len(files), 13, "expected 13 tactics golden files")
    present = [path for path in files if (EXPORTS / path.stem / "manifest.json").exists()]
    if not present:
        test.skipTest("needs local replays (the 13 exports in VRF_COACH_EXPORTS)")
    if "VRF_COACH_EXPORTS" in os.environ:
        test.assertEqual(len(present), 13, "VRF_COACH_EXPORTS is set; all 13 tactics exports are required")
    return present


def assert_sections(test, act: dict, exp: dict):
    """Report the first differing row of each section instead of dumping a whole replay."""
    test.assertEqual(act.keys(), exp.keys())
    for section in exp:
        with test.subTest(section=section):
            if isinstance(exp[section], list):
                for index, (got, want) in enumerate(zip(act[section], exp[section])):
                    test.assertEqual(got, want, f"{section}: first differing row {index}")
                test.assertEqual(len(act[section]), len(exp[section]), f"{section}: row count")
            else:
                test.assertEqual(act[section], exp[section], section)


def check(test):
    files = available(test)
    started = perf_counter()
    for path in files:
        with test.subTest(replay=path.stem):
            exp = json.loads(path.read_text(encoding="utf-8"))
            exp.pop("replay")
            exp.pop("source")
            assert_sections(test, actual(EXPORTS / path.stem), exp)
    print(f"Tactics golden: {len(files)} replays compared in {perf_counter() - started:.3f}s", flush=True)
