"""Invariants of the shared detector base (pipeline/sql/60_detector_base.sql, docs/DETECTORS.md section 0).

  python -m unittest vrf-coach/tests/test_detector_base.py      (repo root, env.sh loaded)

Runs phase 1 + 60 on every local export. Thresholds are the ones measured on the 13 test replays
(P2-0, 2026-11-01); a failure means the base or the data changed, not that a tolerance needs widening.
"""
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach" / "exports"))
REPLAYS = sorted(p.parent.name for p in EXPORTS.glob("*/manifest.json"))


def one(con, sql):
    return con.execute(sql).fetchone()


class DetectorBaseTest(unittest.TestCase):
    def test_invariants(self):
        if not REPLAYS:
            self.skipTest(f"no exports under {EXPORTS}")
        for replay in REPLAYS:
            with self.subTest(replay=replay):
                con = run.run_sql(EXPORTS / replay, only_prefixes={"60"})

                # Every enemy gun hit belongs to a shot (phase-1 S1 measured 99.5%+ per match).
                hits, matched = one(con, """
                    SELECT count(*), count(*) FILTER (WHERE invocation IN (SELECT invocation FROM gun_hit_shot))
                    FROM player_hits WHERE damager_team <> victim_team
                      AND weapon_category IN (SELECT category FROM gun_categories)""")
                self.assertGreaterEqual(matched, 0.995 * hits)

                # Each killed victim is still a target candidate at the lethal shot (alive rule, 50 ms grace).
                kills, cand = one(con, """
                    SELECT count(*), count(*) FILTER (WHERE EXISTS (SELECT 1 FROM shot_candidates c
                                                     WHERE c.shot_id = s.shot_id AND c.enemy = s.hit_victim))
                    FROM shot_events s WHERE s.hit_killed AND s.phase = 'live' AND s.geo_ok""")
                if replay not in ("bfd96ba4", "f951cd7b"):  # Iso arena duels have no positions
                    self.assertGreaterEqual(cand, 0.99 * kills)

                # The nearest enemy to the crosshair is the real victim on hit shots: 96.8-99.2% per normal
                # match (97.8% overall); 92.8% on 1ec8306c's 83 unflagged hits. Floor 95% / 90% there.
                n, agree = one(con, """
                    WITH best AS (SELECT shot_id, arg_min(enemy, angle_body) AS enemy FROM shot_candidates GROUP BY 1)
                    SELECT count(*), count(*) FILTER (WHERE b.enemy = s.hit_victim)
                    FROM shot_events s JOIN best b USING (shot_id) JOIN detector_flags f USING (player_state)
                    WHERE s.hit_victim IS NOT NULL AND NOT f.view_hit_mismatch
                      AND EXISTS (SELECT 1 FROM shot_candidates c WHERE c.shot_id = s.shot_id AND c.enemy = s.hit_victim)""")
                self.assertGreaterEqual(agree, (0.90 if replay == "1ec8306c" else 0.95) * n)

                # Nobody is alive inside a dead window, and every victim was alive 100 ms before dying.
                self.assertEqual(one(con, """
                    SELECT count(*) FROM dead_windows d JOIN player_alive_spans a USING (player_state)
                    WHERE a.alive_from < d.dead_until AND a.alive_until > d.dead_from""")[0], 0)
                self.assertEqual(one(con, """
                    SELECT count(*) FROM kill_events k WHERE NOT EXISTS (SELECT 1 FROM player_alive_spans a
                      WHERE a.player_state = k.victim AND k.time_ms - 100 >= a.alive_from AND k.time_ms - 100 < a.alive_until)
                      AND k.victim_x IS NOT NULL""")[0], 0)

                # Only the kill_outlier's Jett has hits that a real crosshair cannot explain.
                flagged = one(con, """SELECT list(p.agent_en) FROM detector_flags f JOIN players p USING (player_state)
                                      WHERE f.view_hit_mismatch""")[0] or []
                self.assertEqual(flagged, ["Jett"] if replay == "1ec8306c" else [])

                # Opening kills: exactly one per round that has an enemy kill.
                self.assertEqual(*one(con, """SELECT count(*) FILTER (WHERE opening), count(DISTINCT round_number)
                                              FROM kill_events"""))


if __name__ == "__main__":
    unittest.main()
