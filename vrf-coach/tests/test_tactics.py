"""P2-7: all 13 tactics goldens, per-replay invariants, and maps without callouts.

Run from the repo root with env.sh loaded:
  python -B -m unittest -v vrf-coach/tests/test_tactics.py
"""
import json
import shutil
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from tactics_golden import EXPORTS, assert_sections, available, check, run, snapshot  # noqa: E402


class TacticsTest(unittest.TestCase):
    def test_golden(self):
        check(self)

    def test_invariants(self):
        files = available(self)
        started = perf_counter()
        for path in files:
            with self.subTest(replay=path.stem):
                con = run.run_sql(EXPORTS / path.stem, only_prefixes={"60", "65", "75"})
                try:
                    self.assertEqual(con.sql("""
                        SELECT count(*) FROM (
                            SELECT r.round_number FROM rounds r LEFT JOIN round_tactics t USING (round_number)
                            GROUP BY r.round_number
                            HAVING count(t.team) <> 2 OR count(DISTINCT t.team) <> 2
                                OR count(*) FILTER (WHERE t.side = 'attack') <> 1
                                OR count(*) FILTER (WHERE t.side = 'defense') <> 1
                        )""").fetchone()[0], 0)
                    self.assertEqual(*con.sql("""
                        SELECT (SELECT count(*) FROM round_tactics), 2 * count(*) FROM rounds""").fetchone())
                    self.assertEqual(con.sql("""
                        SELECT count(*) FROM round_tactics
                        WHERE (exec_clock IS NOT NULL AND NOT regexp_full_match(exec_clock, '^[0-1]:[0-5][0-9]$'))
                           OR (plant_clock IS NOT NULL AND NOT regexp_full_match(plant_clock, '^[0-1]:[0-5][0-9]$'))
                           OR (side = 'attack' AND ((exec_class = 'none') IS DISTINCT FROM (exec_ms IS NULL)
                                                    OR exec_class IS NULL))""").fetchone()[0], 0)
                    self.assertEqual(con.sql("""
                        SELECT count(*) FROM tactic_utility u
                        LEFT JOIN players p USING (player_state)
                        LEFT JOIN utility_classes c USING (class_name)
                        WHERE p.agent_en IS DISTINCT FROM c.agent_en OR c.class_name IS NULL""").fetchone()[0], 0)
                    meta = con.sql("SELECT * FROM tactic_meta").fetchall()
                    self.assertEqual(len(meta), 1)
                    codename, n_callouts, n_ref, n_replay, supported = meta[0]
                    self.assertTrue(supported)
                    self.assertGreater(n_callouts, 0)
                    self.assertEqual(n_ref + n_replay, n_callouts)
                    self.assertEqual(codename, con.sql("SELECT map_codename FROM match").fetchone()[0])
                    # Exercise same-ms casts through a second execution of all three SQL files.
                    if path.stem == "bb7cd1af":
                        before = snapshot(con)
                        for sql_path in run.sql_files({"75"}):
                            if sql_path.name.startswith("75"):
                                con.execute(sql_path.read_text(encoding="utf-8")
                                            .replace("{ref_dir}", run.REF_DIR.as_posix()))
                        assert_sections(self, snapshot(con), before)
                finally:
                    con.close()
        print(f"Tactics invariants: {len(files)} replays checked in {perf_counter() - started:.3f}s", flush=True)

    def test_no_callouts(self):
        path = available(self)[0]
        expected = json.loads(path.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory(prefix="vrf-tactics-") as temp:
            refs = Path(temp) / "ref"
            shutil.copytree(run.REF_DIR, refs)
            callouts = refs / "map_callouts.csv"
            header = callouts.read_text(encoding="utf-8").splitlines()[0]
            callouts.write_text(header + "\n", encoding="utf-8")
            with patch.object(run, "REF_DIR", refs):
                con = run.run_sql(EXPORTS / path.stem, only_prefixes={"60", "65", "75"})
                try:
                    self.assertEqual(con.sql("""
                        SELECT n_callouts, n_zones_ref, n_zones_replay, supported FROM tactic_meta
                        """).fetchall(), [(0, 0, 0, False)])
                    self.assertEqual(con.sql("SELECT count(*) FROM tactic_pos").fetchone()[0], 0)
                    self.assertEqual(con.sql("SELECT count(*) FROM callout_zones").fetchone()[0], 0)
                    self.assertEqual(con.sql("SELECT count(*) FROM round_execute WHERE exec_ms IS NOT NULL")
                                     .fetchone()[0], 0)
                    self.assertEqual(*con.sql("""
                        SELECT (SELECT count(*) FROM round_execute), count(*) FROM rounds""").fetchone())
                    self.assertEqual(con.sql("SELECT count(*) FROM round_tactics").fetchone()[0],
                                     len(expected["rounds"]))
                    # Utility, kills and plants survive with the same counts even without mapped regions.
                    counts = Counter(row[0] for row in expected["events"])
                    for event in ("utility", "kill", "plant"):
                        self.assertGreater(counts[event], 0)
                        self.assertEqual(con.execute("SELECT count(*) FROM tactic_events WHERE event_type = ?",
                                                     [event]).fetchone()[0], counts[event])
                    self.assertEqual(con.sql("""
                        SELECT count(*) FROM tactic_events
                        WHERE event_type IN ('utility', 'kill')
                          AND (lane IS NOT NULL OR region_en IS NOT NULL OR region_zh IS NOT NULL)
                        """).fetchone()[0], 0)
                    self.assertEqual(con.sql("""
                        SELECT count(*) FROM tactic_utility
                        WHERE lane IS NOT NULL OR region_en IS NOT NULL OR region_zh IS NOT NULL
                        """).fetchone()[0], 0)
                finally:
                    con.close()


if __name__ == "__main__":
    unittest.main()
