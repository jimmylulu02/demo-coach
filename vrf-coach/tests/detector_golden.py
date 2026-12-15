"""Shared golden check for the phase-2 detector groups (docs/DETECTORS.md section 8).

tests/golden/detectors/<replay>.json holds the reference values written by P2-0's prototype
(research/detectors/prototype.py --expected), hand-checked on bb7cd1af and ddbfe841. A group test runs
phase 1 + 60_detector_base + its own file(s) + 69_detector_compare on every local export and compares
its slice: metrics whose id starts with '<group>.' and events of that group.

  class AimTest(unittest.TestCase):
      def test_golden(self):
          check_group(self, "aim", {"61"})

Values are compared after rounding to 1 decimal, exactly like the golden files.
"""
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

GOLDEN = HERE / "golden" / "detectors"
EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach" / "exports"))


def r1(x):
    return None if x is None or x != x else round(float(x), 1)


def actual(export: Path, group: str, prefixes: set) -> dict:
    con = run.run_sql(export, only_prefixes={"60", "69"} | set(prefixes))
    label = "(p.team || ' ' || p.agent_en)"
    metrics = {}
    for player, metric, value, n, rep, peer, rank in con.execute(f"""
            SELECT {label}, c.metric_id, c.value, c.n, c.reportable, c.peer_median, c.rank_in_match
            FROM detector_compare c JOIN players p USING (player_state)
            WHERE c.group_id = ? ORDER BY 1, 2""", [group]).fetchall():
        metrics.setdefault(player, {})[metric] = {"value": r1(value), "n": n, "reportable": rep,
                                                  "peer_median": r1(peer), "rank": rank}
    events = [[*e[:7], r1(e[7])] for e in con.execute(f"""
            SELECT e.group_id, e.event_type, {label}, e.round_number, e.time_ms,
                   (SELECT q.team || ' ' || q.agent_en FROM players q WHERE q.player_state = e.other_player),
                   e.problem, e.value
            FROM detector_events e JOIN players p USING (player_state)
            WHERE e.group_id = ?""", [group]).fetchall()]
    return {"metrics": metrics, "events": sorted(events, key=json.dumps)}


def expected(path: Path, group: str) -> dict:
    doc = json.loads(path.read_text(encoding="utf-8"))
    metrics = {}
    for player, ms in doc["metrics"].items():
        for metric, v in ms.items():
            if metric.startswith(group + "."):
                metrics.setdefault(player, {})[metric] = v
    events = [e for e in doc["events"] if e[0] == group]
    return {"metrics": metrics, "events": sorted(events, key=json.dumps)}


def check_group(test, group: str, prefixes: set):
    files = sorted(GOLDEN.glob("*.json"))
    test.assertEqual(len(files), 13, "expected 13 golden files")
    ran = 0
    for path in files:
        export = EXPORTS / path.stem
        if not (export / "manifest.json").exists():
            continue
        with test.subTest(replay=path.stem):
            exp, act = expected(path, group), actual(export, group, prefixes)
            test.assertTrue(exp["metrics"], f"no {group} metrics in the golden file")
            test.assertEqual(act["metrics"], exp["metrics"])
            test.assertEqual(act["events"], exp["events"])
            ran += 1
    if ran == 0:
        test.skipTest(f"no exports under {EXPORTS}")
