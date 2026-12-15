"""P6-0b: the cross-check rules game build 13.11 needed, on the two local Abyss replays.

  python -m unittest vrf-coach/tests/test_checks_1311.py      (from the repo root, env.sh loaded)

The replays are not goldens: each test exports its replay from $VRF_COACH_REPLAYS with $VRFKIT_BIN into a
temporary folder under $VRF_COACH_HOME (deleted afterwards). Without the replay or the reader it is skipped.

- Void deaths (32_kills.sql): falling off Abyss is a self-kill in the feed, but a death for the game, and the
  enemy who dealt the killing blow gets the kill. K1 / K2 pass with no exception.
- R2 (90_checks.sql): the last round's Wins write is missing when the recording stops within 2 s of the end, and
  only when RoundResults is a finished match and the other team's Wins agrees (P6-0b-fix); R0 fails with no round.
- S2 (90_checks.sql): hits in the same millisecond as an Owner change on their weapon are ambiguous; at most
  max(3, 1 % of the gun hits) may be left out.
P6-0b-fix also pins: void deaths out of the engagement diagnostics, in the team death count and drawn as a fall in
the replay; the hardened void pairing (fresh position, one killing RPC per death, KillData first); one path for the
combat report's two region array names (H0).
The synthetic cases change one input of a real replay and re-run the checks, to pin each limit.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

HOME = Path(os.environ.get("VRF_COACH_HOME", Path.home() / ".vrf-coach"))
REPLAYS = os.environ.get("VRF_COACH_REPLAYS")
VRFKIT = os.environ.get("VRFKIT_BIN")
CHECKS = (run.SQL_DIR / "90_checks.sql").read_text(encoding="utf-8")
KILLS = (run.SQL_DIR / "32_kills.sql").read_text(encoding="utf-8")


def sql(text, export):
    return text.replace("{export_dir}", export.resolve().as_posix()).replace("{ref_dir}", run.REF_DIR.as_posix())


class Replay:
    """One exported replay, phase 1 and the checks; `tmp` is removed by the caller."""

    def __init__(self, test, replay_id, full=False):
        if not (REPLAYS and VRFKIT and Path(VRFKIT).exists()):
            test.skipTest("needs VRF_COACH_REPLAYS and VRFKIT_BIN (env.sh)")
        files = sorted(Path(REPLAYS).glob(f"{replay_id}*.vrf"))
        if not files:
            test.skipTest(f"replay {replay_id} not in {REPLAYS}")
        HOME.mkdir(parents=True, exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(prefix="checks-1311-", dir=HOME))
        test.addCleanup(shutil.rmtree, self.tmp, True)
        self.export = self.tmp / replay_id
        subprocess.run([VRFKIT, "export", str(files[0]), "--out", str(self.export)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.con = run.run_sql(self.export, only_prefixes=None if full else {"90"})
        test.addCleanup(self.con.close)

    def checks(self, check_id):
        return self.con.execute("SELECT item, expected, actual, status FROM checks WHERE check_id = ? ORDER BY item",
                                [check_id]).fetchall()

    def rerun_checks(self):
        self.con.execute(sql(CHECKS, self.export))

    def rerun(self, name, start=None):
        """Re-run one pipeline file, or its part from the first statement that contains `start`."""
        text = (run.SQL_DIR / name).read_text(encoding="utf-8")
        if start is not None:
            text = text[text.index(start):]
        self.con.execute(sql(text, self.export))

    def one(self, query, params=()):
        return self.con.execute(query, list(params)).fetchone()[0]


class VoidDeaths(unittest.TestCase):
    def test_both_abyss_replays(self):
        for replay_id, credited, uncredited in (("1b289330", 1, 0), ("c504feee", 0, 2)):
            with self.subTest(replay=replay_id):
                r = Replay(self, replay_id)
                rows = r.con.execute("""SELECT is_suicide, killer_player_state = victim_player_state,
                        killer_team <> victim_team FROM kills WHERE is_void_death""").fetchall()
                self.assertEqual(rows.count((False, False, True)), credited)
                self.assertEqual(rows.count((True, True, None)) + rows.count((True, True, False)), uncredited)
                self.assertEqual(len(rows), credited + uncredited)
                k = r.checks("K1_kills") + r.checks("K2_deaths")
                self.assertEqual([x for x in k if x[3] == "fail"], [])
                # the only accepted K2 difference left is Clove's ultimate (agent codename Smonk)
                self.assertEqual([x[0] for x in k if x[3] == "known"],
                                 ["Blue Clove"] if replay_id == "1b289330" else [])

    def test_above_the_kill_plane_is_no_void_death(self):
        """Lift every position by 5 km: the same fall-damage blows are ordinary self-kills and K2 fails."""
        r = Replay(self, "c504feee")
        r.con.execute(f"""CREATE OR REPLACE VIEW movement AS
            SELECT * REPLACE (CASE WHEN pos_z > -40000 THEN pos_z + 5000 ELSE pos_z END AS pos_z)
            FROM read_parquet('{r.export.resolve().as_posix()}/movement.parquet')""")
        r.con.execute(sql(KILLS, r.export))
        self.assertEqual(r.con.execute("SELECT count(*) FROM kills WHERE is_void_death").fetchone()[0], 0)
        r.con.execute(sql((run.SQL_DIR / "40_player_stats.sql").read_text(encoding="utf-8"), r.export))
        r.rerun_checks()
        self.assertEqual(sorted(x[0] for x in r.checks("K2_deaths") if x[3] == "fail"), ["Red Deadlock", "Red Neon"])


class ShortRecording(unittest.TestCase):
    def test_r2_last_wins_write_missing(self):
        r = Replay(self, "1b289330")
        self.assertEqual(r.checks("R2_score"), [
            ("Blue", "6", "6", "ok"),
            ("Red", "13", "12 (last round's write not recorded: recording ends 446 ms after the round)", "known")])
        end = r.con.execute("SELECT end_ms FROM rounds ORDER BY round_number DESC LIMIT 1").fetchone()[0]
        for tail, status in ((2000, "known"), (2001, "fail")):
            with self.subTest(tail=tail):
                r.con.execute("UPDATE match SET duration_ms = ?", [end + tail])
                r.rerun_checks()
                self.assertEqual([x[3] for x in r.checks("R2_score")], ["ok", status])

    def test_s2_ambiguous_hits(self):
        r = Replay(self, "c504feee")
        self.assertEqual(r.checks("S2_shooter"), [
            ("match", ">= 99.5% of gun hits", "253/255; 253/253 without 2 hit(s) in the same ms as an Owner change",
             "known")])
        hits = r.con.execute("""SELECT count(*) FROM player_hits
            WHERE weapon_category IN (SELECT category FROM gun_categories)""").fetchone()[0]
        self.assertEqual(hits, 255)  # max(3, 1 % of 255) = 3 ambiguous hits allowed
        # mark more correctly attributed gun hits as ambiguous: an Owner change (to 0) in the hit's own millisecond
        # (one gun hit on that weapon in that millisecond, so each write marks exactly one hit)
        candidates = r.con.execute("""SELECT min(p.file_row_number), h.weapon_net_guid
            FROM player_hits h JOIN damage_params p ON p.time_ms = h.time_ms
            WHERE h.weapon_category IN (SELECT category FROM gun_categories)
              AND NOT EXISTS (SELECT 1 FROM weapon_owner_writes w JOIN fields f USING (file_row_number)
                              WHERE w.weapon_net_guid = h.weapon_net_guid AND f.time_ms = h.time_ms)
            GROUP BY h.weapon_net_guid, h.time_ms HAVING count(DISTINCT h.invocation) = 1
            ORDER BY 1 LIMIT 2""").fetchall()
        for added, status in ((1, "known"), (2, "fail")):
            with self.subTest(ambiguous=2 + added):
                frn, weapon = candidates[added - 1]
                r.con.execute("INSERT INTO weapon_owner_writes VALUES (?, ?, 0)", [frn, weapon])
                r.rerun_checks()
                self.assertEqual(r.checks("S2_shooter")[0][3], status)


    def test_r2_flipped_last_winner_fails(self):
        """Sol's counterexample: the last round's winner flipped (attackers unchanged) gives 12:7, no finished match."""
        r = Replay(self, "1b289330")
        r.con.execute("""UPDATE rounds SET winning_team = 'Blue',
                winning_role = CASE winning_role WHEN 'attacker' THEN 'defender' ELSE 'attacker' END
            WHERE round_number = (SELECT max(round_number) FROM rounds)""")
        r.rerun_checks()
        self.assertEqual(r.checks("R2_score"), [("Blue", "7", "6", "fail"), ("Red", "12", "12", "ok")])

    def test_r2_needs_the_other_team_to_agree(self):
        """One Blue round less in RoundResults: Blue fails, and Red's short last write is no longer accepted."""
        r = Replay(self, "1b289330")
        r.con.execute("""DELETE FROM rounds WHERE round_number = (SELECT min(round_number) FROM rounds
                                                                  WHERE winning_team = 'Blue')""")
        r.rerun_checks()
        self.assertEqual([x[3] for x in r.checks("R2_score")], ["fail", "fail"])

    def test_no_round_fails(self):
        """Sol's case: no roundStarted, the raw Wins kept. R2 keeps one row per team and R0 fails."""
        r = Replay(self, "1b289330")
        self.assertEqual(r.checks("R0_rounds_played"), [])
        r.con.execute(f"""CREATE OR REPLACE VIEW events AS SELECT * FROM read_parquet(
            '{r.export.resolve().as_posix()}/events.parquet') WHERE "group" <> 'roundStarted'""")
        r.rerun("20_rounds.sql")
        self.assertEqual(r.one("SELECT count(*) FROM rounds"), 0)
        r.rerun_checks()
        self.assertEqual(r.checks("R2_score"), [("Blue", "0", "6", "fail"), ("Red", "0", "12", "fail")])
        self.assertEqual(r.checks("R0_rounds_played"),
                         [("match", ">= 1 round with a result", "0 rounds, 0 with a result", "fail")])

    def wrong_shooter_hits(self, r, n):
        """n correctly attributed gun hits, each the only hit of its shot and of its weapon in its millisecond:
        (damage param row, weapon, shot row, owner before the hit)."""
        return r.con.execute("""WITH h AS (
                SELECT h.invocation, h.time_ms, h.weapon_net_guid, h.damager_player_state, s.player_state AS shooter,
                       s.file_row_number AS shot_row
                FROM player_hits h ASOF JOIN shots s ON s.weapon_net_guid = h.weapon_net_guid AND h.time_ms + 50 >= s.time_ms
                WHERE h.weapon_category IN (SELECT category FROM gun_categories))
            SELECT (SELECT min(p.file_row_number) FROM damage_params p WHERE p.invocation = h.invocation) AS frn,
                   h.weapon_net_guid, h.shot_row,
                   (SELECT arg_max(w.owner, w.file_row_number) FROM weapon_owner_writes w
                    WHERE w.weapon_net_guid = h.weapon_net_guid AND w.file_row_number < (
                        SELECT min(p.file_row_number) FROM damage_params p WHERE p.invocation = h.invocation)) AS owner
            FROM h WHERE h.shooter = h.damager_player_state
              AND (SELECT count(*) FROM h h2 WHERE h2.shot_row = h.shot_row) = 1
              AND (SELECT count(*) FROM h h2 WHERE h2.weapon_net_guid = h.weapon_net_guid AND h2.time_ms = h.time_ms) = 1
              AND NOT EXISTS (SELECT 1 FROM weapon_owner_writes w JOIN fields f USING (file_row_number)
                              WHERE w.weapon_net_guid = h.weapon_net_guid AND f.time_ms = h.time_ms)
            ORDER BY 1 LIMIT ?""", [n]).fetchall()

    def test_s2_same_value_owner_write_is_no_change(self):
        """Sol's case on 1b289330: two hits given to a wrong shooter fail S2; an Owner write with the same value in
        their millisecond does not explain them (fail), a real change of hands does (known)."""
        r = Replay(self, "1b289330")
        hits = self.wrong_shooter_hits(r, 2)
        self.assertEqual(len(hits), 2)
        for _, _, shot_row, _ in hits:
            r.con.execute("""UPDATE shots SET player_state = (SELECT min(player_state) FROM players
                    WHERE player_state <> shots.player_state) WHERE file_row_number = ?""", [shot_row])
        r.rerun_checks()
        self.assertEqual(r.checks("S2_shooter")[0][3], "fail")
        for frn, weapon, _, owner in hits:
            self.assertIsNotNone(owner)
            r.con.execute("INSERT INTO weapon_owner_writes VALUES (?, ?, ?)", [frn, weapon, owner])
        r.rerun_checks()
        self.assertEqual(r.checks("S2_shooter")[0][3], "fail")
        r.con.execute("UPDATE weapon_owner_writes SET owner = 0 WHERE file_row_number IN (?, ?)", [hits[0][0], hits[1][0]])
        r.rerun_checks()
        self.assertEqual(r.checks("S2_shooter")[0][3], "known")


class VoidDiagnostics(unittest.TestCase):
    """P6-0b-fix ruling 4: the scoreboard keeps a void death; nothing that reads a death as a fight does."""

    def test_credited_fall_is_no_fight(self):
        r = Replay(self, "1b289330", full=True)
        fade = r.one("SELECT player_state FROM player_labels WHERE label = 'Red Fade'")
        metric = lambda m: r.con.execute("SELECT round(value, 1), n FROM detector_metrics WHERE player_state = ? "
                                         "AND metric_id = ?", [fade, m]).fetchone()
        self.assertEqual(metric("duels.untraded_death_pct"), (87.5, 8))  # 7/8 (8/9 with the fall)
        self.assertEqual(metric("positioning.isolated_death_pct"), (50.0, 8))  # 4/8 (5/9 with the fall)
        self.assertEqual(r.one("SELECT count(*) FROM kill_events k JOIN kills USING (time_ms) WHERE is_void_death"), 0)
        self.assertEqual(r.one("SELECT count(*) FROM death_context WHERE player_state = ? AND round_number = 9", [fade]), 0)
        # the scoreboard keeps Gekko's kill and Fade's death
        self.assertEqual([x[3] for x in r.checks("K1_kills") + r.checks("K2_deaths") if x[0] in ("Blue Gekko", "Red Fade")],
                         ["ok"] * 4)
        # the replay draws a fall credited to Gekko, without a killer position
        self.assertEqual(r.con.execute("""SELECT l.label, k.killer_u IS NULL, k.victim_u IS NOT NULL FROM replay_kills k
                JOIN player_labels l ON l.player_state = k.killer WHERE k.weapon = 'fall'""").fetchall(),
                         [("Blue Gekko", True, True)])

    def test_team_deaths_count_uncredited_falls(self):
        """c504feee round 7 (0-based 6): Red Neon's uncredited fall is a team death, as on the scoreboard."""
        r = Replay(self, "c504feee", full=True)
        team = r.one("SELECT deaths FROM team_round_facts WHERE team = 'Red' AND round_number = 6")
        players = r.one("""SELECT sum(pr.deaths) FROM player_rounds pr JOIN players p USING (player_state)
                           WHERE p.team = 'Red' AND pr.round_number = 6""")
        self.assertEqual((team, players), (3, 3))
        self.assertEqual(r.con.execute("SELECT killer IS NULL, killer_u IS NULL FROM replay_kills WHERE weapon = 'fall'"
                                       ).fetchall(), [(True, True), (True, True)])


class VoidPairing(unittest.TestCase):
    """P6-0b-fix suggestion 6: the hardened void rule (32_kills.sql), on synthetic changes of the real deaths."""

    def voids(self, r):
        r.rerun("32_kills.sql")
        return r.con.execute("SELECT time_ms, victim_player_state, killer_player_state, is_suicide FROM kills "
                             "WHERE is_void_death ORDER BY time_ms").fetchall()

    def test_stale_low_position_is_no_void_death(self):
        """The victim's samples in the last second removed, the low one kept 1,001 ms before the death: not a void
        death (the old rule took any earlier sample)."""
        r = Replay(self, "c504feee")
        t, pawn = r.con.execute("SELECT time_ms, victim_pawn FROM kills WHERE is_void_death ORDER BY 1 LIMIT 1").fetchone()
        src = f"read_parquet('{r.export.resolve().as_posix()}/movement.parquet')"
        r.con.execute(f"""CREATE OR REPLACE VIEW movement AS
            SELECT * FROM {src} WHERE NOT (character_net_guid = {pawn} AND time_ms >= {t - 1001} AND time_ms <= {t})
            UNION ALL
            SELECT * REPLACE ({t - 1001} AS time_ms) FROM (
                SELECT * FROM {src} WHERE character_net_guid = {pawn} AND time_ms <= {t} AND pos_z > -40000
                ORDER BY time_ms DESC LIMIT 1)""")
        self.assertLess(r.one(f"SELECT pos_z FROM movement WHERE character_net_guid = {pawn} AND time_ms = {t - 1001}"), -3000)
        self.assertEqual([v[0] for v in self.voids(r)], [x for x in (615611, 926680) if x != t])

    def test_two_enemy_candidates(self):
        """Two enemy killing blows of fall damage on one fall (no KillData for it): the earlier in file order is
        credited whatever the table order."""
        r = Replay(self, "c504feee")
        t, pawn, victim = r.con.execute("SELECT time_ms, victim_pawn, victim_player_state FROM kills WHERE is_void_death "
                                        "ORDER BY 1 LIMIT 1").fetchone()
        own = r.one("""SELECT invocation FROM damage_events WHERE victim_actor = ? AND killed
                       AND damage_type = 'DmgType_FallDamage' AND abs(time_ms - ?) <= 200""", [pawn, t])
        a, b = [x[0] for x in r.con.execute("SELECT player_state FROM players WHERE team = 'Blue' ORDER BY 1 LIMIT 2").fetchall()]
        r.con.execute("CREATE TEMP TABLE own_blow AS SELECT * FROM damage_events WHERE invocation = ?", [own])
        r.con.execute("DELETE FROM damage_events WHERE invocation = ?", [own])
        for first, second in ((a, b), (b, a)):
            with self.subTest(first=first):
                r.con.execute("DELETE FROM damage_events WHERE invocation < 0")
                for inv, ps in ((-2, second), (-3, first)):  # -3 sorts first in file order; inserted second
                    r.con.execute("""INSERT INTO damage_events SELECT * REPLACE (? AS invocation,
                        ? AS damager_player_state, 'Blue' AS damager_team) FROM own_blow""", [inv, ps])
                v = [x for x in self.voids(r) if x[0] == t]
                self.assertEqual(v, [(t, victim, first, False)])

    def test_killdata_credit_wins(self):
        """Blue Gekko's KillData lists Red Fade in round 9 on 1b289330: a rival blow earlier in file order loses."""
        r = Replay(self, "1b289330")
        t, pawn, gekko = r.con.execute("SELECT time_ms, victim_pawn, killer_player_state FROM kills WHERE is_void_death"
                                       ).fetchone()
        rival = r.one("SELECT min(player_state) FROM players WHERE team = 'Blue' AND player_state <> ?", [gekko])
        r.con.execute("""INSERT INTO damage_events SELECT * REPLACE (-1 AS invocation, ? AS damager_player_state)
            FROM damage_events WHERE victim_actor = ? AND killed AND damage_type = 'DmgType_FallDamage'
              AND abs(time_ms - ?) <= 200""", [rival, pawn, t])
        self.assertEqual([x[2] for x in self.voids(r)], [gekko])

    def test_two_deaths_of_one_pawn_share_no_rpc(self):
        """A second feed death of the same pawn 150 ms after the fall: the one killing RPC pairs with one death."""
        r = Replay(self, "c504feee")
        t, pawn = r.con.execute("SELECT time_ms, victim_pawn FROM kills WHERE is_void_death ORDER BY 1 LIMIT 1").fetchone()
        src = f"read_parquet('{r.export.resolve().as_posix()}/events.parquet')"
        r.con.execute(f"""CREATE OR REPLACE VIEW events AS SELECT * FROM {src}
            UNION ALL SELECT * REPLACE (time1 + 150 AS time1) FROM {src}
            WHERE "group" = 'characterDeath' AND time1 = {t} AND word1 = {pawn}""")
        self.assertEqual(r.one(f"SELECT count(*) FROM kills WHERE victim_pawn = {pawn}") + 1,
                         r.one(f"SELECT count(*) FROM events WHERE \"group\" = 'characterDeath' AND word1 = {pawn}"))
        self.assertEqual([v[0] for v in self.voids(r) if v[0] in (t, t + 150)], [t])


class RegionNames(unittest.TestCase):
    """P6-0b-fix suggestion 7: Regions and RegionalDamageInteractions on one path."""

    def copy_as_old_name(self, r, change):
        r.con.execute(f"""INSERT INTO combat_report_values
            SELECT player_state, replace(field_name, '.RegionalDamageInteractions[', '.Regions['),
                   CASE WHEN {change} AND field_name LIKE '%.Hits' THEN v + 1 ELSE v END, s
            FROM combat_report_values WHERE field_name LIKE '%.RegionalDamageInteractions[%'""")
        r.rerun("33_combat_report.sql", "CREATE OR REPLACE TABLE combat_report_interactions")
        r.rerun_checks()

    def test_equal_copies_count_once(self):
        r = Replay(self, "c504feee")
        before = r.checks("H1_hit_regions")
        self.copy_as_old_name(r, "false")
        self.assertEqual(r.checks("H1_hit_regions"), before)
        self.assertEqual(r.checks("H0_region_names"), [])
        self.assertTrue(all(x[3] == "ok" for x in before))

    def test_different_copies_fail(self):
        r = Replay(self, "c504feee")
        self.copy_as_old_name(r, "true")
        h0 = r.checks("H0_region_names")
        self.assertEqual(len(h0), 10)
        self.assertTrue(all(x[3] == "fail" for x in h0))


if __name__ == "__main__":
    unittest.main()
