"""Verify team facts against the reference prototype and independent vrfkit data."""

from collections import Counter, defaultdict
import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "research/ai2"))
import crosscheck as raw  # noqa: E402
import team_facts as prototype  # noqa: E402

GOLDEN = HERE / "golden/team_facts"
TABLES = (
    "team_exec_facts", "team_entrants", "team_round_facts", "team_left_early",
    "team_retake_facts", "team_retake_arrivals", "team_comp",
)
BOUNDARIES = {
    ("1a35fead", 15, "Blue Phoenix", "Blue Miks"),
    ("1c6279a5", 8, "Red Reyna", "Red Gekko"),
    ("4a1fad2d", 3, "Red Phoenix", "Red Skye"),
    ("4a1fad2d", 6, "Red Phoenix", "Red Reyna"),
    ("e79d7399", 13, "Blue Phoenix", "Blue Jett"),
    ("e79d7399", 15, "Blue Jett", "Blue Gekko"),
}
RETAKE_FIX = ("1a35fead", 17)
COVERAGE = {
    "executes": 213, "first": 211, "support": 115, "dry": 75, "own_only": 21,
    "flash": 20, "flash_3s": 23, "flash_5s": 33, "self_flash": 12, "second": 204,
    "died": 24, "traded_3s": 2, "traded_5s": 3, "smoke_flash": 58,
    "plants": 138, "post_util": 88, "defense_rounds": 249, "empty_site": 55,
    "left_rounds": 13, "left_events": 20, "retakes": 138, "arrivals": 71,
    "util_before": 16, "first_alone": 29, "defused": 41, "comp_missing": 4,
    "own_attack_deaths": 436, "own_attack_traded": 74,
    "other_attack_deaths": 451, "other_attack_traded": 72,
    "buy_partial": 222, "buy_full": 166, "buy_pistol": 52, "buy_eco": 27,
    "buy_split": 23, "buy_overtime": 12,
}


def snapshot(con):
    result = {}
    for table in TABLES:
        query = f"SELECT * REPLACE (left(match_id::VARCHAR, 8) AS match_id) FROM {table} ORDER BY ALL"
        result[table] = [json.loads(value, parse_float=lambda x: round(float(x), 1))
                         for value, in con.execute(f"SELECT to_json(r) FROM ({query}) r").fetchall()]
    return result


def by_round(rows):
    grouped = defaultdict(list)
    for row in rows:
        grouped[row["round_number"]].append(row)
    return grouped


def fields(row, keys):
    return {k: row.get(k) for k in keys}


class TeamFactsTest(unittest.TestCase):
    write_golden = False

    def test_all_replays(self):
        raw.load_kinds()
        matches = prototype.me_teams()
        self.assertEqual(len(matches), 13)
        self.assertEqual({p.stem for p in (HERE / "golden").glob("*.json")}, set(matches))
        if not any((prototype.EXPORTS / mid / "manifest.json").is_file() for mid in matches):
            self.skipTest("needs local replays (the 13 exports in VRF_COACH_EXPORTS)")
        coverage = Counter()
        checked = Counter()
        boundaries = set()
        retake_differences = set()
        for mid, own_team in matches.items():
            with self.subTest(replay=mid):
                export = prototype.EXPORTS / mid
                self.assertTrue((export / "manifest.json").is_file())
                with prototype.run.run_sql(export) as con:
                    facts = snapshot(con)
                    for entries in facts.values():
                        self.assertTrue(all(r["match_id"] == mid for r in entries))
                    reference = prototype.match_facts(con)
                    facts["flash_sensitivity"] = self.compare_prototype(mid, con, facts, reference)
                    raw_counts, raw_boundaries = self.crosscheck(mid, con, facts, export)
                    if self.write_golden:
                        GOLDEN.mkdir(exist_ok=True)
                        (GOLDEN / f"{mid}.json").write_text(
                            json.dumps(facts, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
                        )
                    self.assertEqual(facts, json.loads((GOLDEN / f"{mid}.json").read_text()))
                    if mid == "bb7cd1af":
                        self.hand_checks(facts)
                    coverage.update(self.coverage(facts, own_team))
                    checked.update(raw_counts)
                    boundaries.update(raw_boundaries)
                    retake_differences.update(
                        (mid, r["round"]) for r in reference["rounds"]
                        if "rt_util_before" in r and r["rt_util_before"] !=
                        next(x["util_before"] for x in facts["team_retake_facts"] if x["round_number"] == r["round"] - 1)
                    )
                print(f"{mid}: team facts verified", flush=True)
        self.assertDictEqual(dict(coverage), COVERAGE)
        self.assertEqual(boundaries, BOUNDARIES)
        self.assertEqual(retake_differences, {RETAKE_FIX})
        self.assertDictEqual(dict(checked), {
            "first": 207, "first_within_200_ms": 203, "second_gap": 199,
            "utility_actors": 211, "flash_sensitivity": 211, "support": 205,
            "entrant_death": 205, "entrant_trade": 24,
            "retake_rotation": 98, "retaker": 77, "anchor": 21, "prototype_retake_rotation": 97,
            "occupancy": 249, "prototype_occupancy": 247, "postplant": 138,
            "prototype_postplant": 137, "contributors": 211, "contributors_equal": 208,
        })

    def compare_prototype(self, mid, con, facts, reference):
        """Check every output row against the prototype or its accepted input."""
        rounds = {r["round_number"]: r for r in prototype.rows(con, "SELECT * FROM rounds")}
        tactics = {(r["round_number"], r["team"]): r for r in prototype.rows(con, "SELECT * FROM round_tactics")}
        afk = set(con.execute("""
            SELECT DISTINCT a.round_number, p.team FROM player_round_afk a
            JOIN players p USING (player_state) WHERE a.afk_penalized
        """).fetchall())
        deaths = {(rn, team): (n, traded) for rn, team, n, traded in con.execute("""
            SELECT round_number, victim_team, count(*), count(*) FILTER (traded)
            FROM kill_events WHERE NOT post_round GROUP BY 1, 2
        """).fetchall()}
        rotations = by_round(prototype.rows(con, """
            SELECT o.*, p.team || ' ' || p.agent_en AS defender FROM tactic_def_rotations o
            JOIN players p USING (player_state) ORDER BY arrived_ms, defender
        """))
        pre_in = by_round(prototype.rows(con, """
            SELECT r.round_number, p.team || ' ' || p.agent_en AS player
            FROM round_execute r JOIN players p ON p.team = r.attacker_team
            ASOF LEFT JOIN tactic_pos s ON r.round_number = s.round_number AND p.player_state = s.player_state
                AND r.exec_ms - 5000 >= s.t_ms
            WHERE s.t_ms > r.exec_ms - 6000 AND s.lane = r.exec_site AND s.zone = 'defense'
        """))
        tables = {name: by_round(facts[name]) for name in TABLES if name != "team_comp"}
        sensitivity = []
        for expected in reference["rounds"]:
            rn = expected["round"] - 1
            r = rounds[rn]
            attack, defense = expected["att"], expected["def"]
            buy_end = r["buy_end_ms"]

            def single(name, available, value):
                self.assertEqual(
                    tables[name].pop(rn, []),
                    [{"match_id": mid, "round_number": rn, **value}] if available else [],
                    (mid, rn + 1, name),
                )

            entries = expected.get("_entry_ms", [])
            first_ms = entries[0][0] if entries else None
            exec_ms = expected["exec_ms"]
            entry_keys = {
                "entry_first": "entry1", "entry_role": "entry1_role",
                "entry_support_s": "support_lead_s", "entry_support_last_s": "support_last_gap_s",
                "entry_support_kinds": "support_kinds", "entry_support_by": "support_players",
                "entry_dry": "dry_entry", "entry_self_only": "self_only",
                "entry_flash_for": "flash_for_entry_2s", "entry_self_flash": "self_flash",
                "entry_second_s": "second_gap_s", "entry_mate_m": "mate_dist_at_entry_m",
                "entry_died_s": "entry1_died_s", "entry_traded_3s": "entry1_traded_detector",
                "entry_traded_5s": "entry1_traded_5s", "entry_kill": "entry1_kill",
            }
            single("team_exec_facts", "entrants" in expected, {
                "team": attack, "site": expected["exec_site"], "class": expected["exec_class"],
                "exec_ms": exec_ms, "exec_clock": tactics[rn, attack]["exec_clock"], "fake_site": expected["fake_site"],
                "exec_kinds": expected.get("exec_kinds"), "exec_util_players": expected.get("exec_contributors"),
                "entry_ms": first_ms,
                "entry_clock_ms": None if first_ms is None else max(0, 100000 - first_ms + buy_end),
                **{key: expected.get(old) for key, old in entry_keys.items()},
            })
            entrant_rows = tables["team_entrants"].pop(rn, [])
            before = [e["player"] for e in pre_in[rn]]
            self.assertEqual(len(before), expected.get("pre_in", 0))
            self.assertCountEqual(entrant_rows, [
                {"match_id": mid, "round_number": rn, "team": attack, "entry_order": i, "player": player,
                 "pre_in": False, "entry_ms": t, "entry_clock": prototype.clock(t, buy_end)}
                for i, (t, player) in enumerate(entries, 1)
            ] + [
                {"match_id": mid, "round_number": rn, "team": attack, "entry_order": None, "player": player,
                 "pre_in": True, "entry_ms": None, "entry_clock": None}
                for player in before
            ])
            if entries:
                sensitivity.append({
                    "round_number": rn, "flash_3s": expected["flash_for_entry"],
                    "flash_5s": expected["flash_for_entry_5s"],
                })

            team_rounds = tables["team_round_facts"].pop(rn, [])
            self.assertEqual(len(team_rounds), 2)
            for row in team_rounds:
                team = row["team"]
                is_attack = team == attack
                short_round = r["end_ms"] < buy_end + 15000
                if not is_attack and short_round:
                    self.assertEqual((row["def_at15"], row["def_empty15"]), (None, None), (mid, rn + 1))
                n, traded = deaths.get((rn, team), (0, 0))
                rt = tactics[rn, team]
                self.assertEqual(row, {
                    "match_id": mid, "round_number": rn, "team": team, "side": rt["side"],
                    "won": rt["won"], "result": rt["result"],
                    "buy_label": expected["att_buy_label" if is_attack else "def_buy_label"],
                    "plant_post_util": expected.get("pp_util") if is_attack else None,
                    "def_at15": None if is_attack or short_round else expected.get("def_occ_15"),
                    "def_empty15": None if is_attack or short_round else expected.get("def_empty_15"),
                    "def_on_site": None if is_attack else expected.get("def_on_site_at_exec"),
                    "def_util": None if is_attack else expected.get("def_util_at_exec"),
                    "deaths": n, "deaths_traded_3s": traded, "afk": (rn, team) in afk,
                }, (mid, rn + 1, team))

            early = [x for x in rotations[rn] if exec_ms is not None and not x["after_plant"]
                     and x["arrived_ms"] < exec_ms and x["from_lane"] == expected["exec_site"]]
            self.assertEqual(len(early), expected.get("def_left_site_early", 0))
            signals = expected.get("def_left_signals", [])
            self.assertEqual(len(early), len(signals))
            self.assertCountEqual(tables["team_left_early"].pop(rn, []), [
                {"match_id": mid, "round_number": rn, "team": defense, "defender": rot["defender"],
                 "from_lane": rot["from_lane"], "to_lane": sig["to"], "left_ms": buy_end + rot["left_s"] * 1000,
                 "arrived_ms": rot["arrived_ms"], **fields(sig, ("attackers_seen", "att_util_there"))}
                for rot, sig in zip(early, signals)
            ])
            retake_fix = (mid, rn + 1) == RETAKE_FIX
            if retake_fix:
                self.assertTrue(expected["rt_util_before"])
            single("team_retake_facts", bool(expected.get("rt_alive")), {
                "team": defense, "plant_site": expected["plant_site"], "plant_ms": expected["plant_ms"],
                "alive": expected.get("rt_alive"), "anchors": expected.get("rt_anchors"),
                "anchor_players": sorted(expected.get("_rt_anchor_list", [])),
                "util_before": False if retake_fix else expected.get("rt_util_before"),
                "first_alone": expected.get("rt_first_died_alone"), "defused": expected.get("rt_defused"),
            })
            arrivals = tables["team_retake_arrivals"].pop(rn, [])
            self.assertEqual(
                [(x["arrival_s"], x["player"]) for x in arrivals], expected.get("_rt_arrivals_list", []),
            )
            for order, x in enumerate(arrivals, 1):
                self.assertEqual(x["arrival_order"], order)
                self.assertEqual(x["team"], defense)
                self.assertEqual(x["arrival_s"], round((x["arrival_ms"] - expected["plant_ms"]) / 1000, 1))

        self.assertTrue(all(not table for table in tables.values()))
        comp = defaultdict(Counter)
        for x in facts["team_comp"]:
            self.assertEqual(x["player"], f"{x['team']} {x['agent']}")
            comp[x["team"]][x["role"]] += 1
        self.assertEqual(comp, reference["roles"])
        self.assertCountEqual(facts["team_comp"], prototype.rows(con, """
            SELECT left(match_id::VARCHAR, 8) AS match_id, team, team || ' ' || agent_en AS player,
                   agent_en AS agent, agent_role AS role FROM players, match
        """))
        return sensitivity

    def crosscheck(self, mid, con, facts, export):
        """Reuse the raw verifier's coordinate, effect actor and death reconstruction."""
        source = raw.Raw(con, export)
        rounds = {r["round_number"]: r for r in prototype.rows(con, "SELECT * FROM round_execute")}
        hits = defaultdict(set)
        for rn, key, ps in con.execute("""
            SELECT round_number, key, player_state FROM player_fact_rounds
            WHERE hit AND key IN ('att_exec_util', 'att_postplant_util')
        """).fetchall():
            hits[rn, key].add(ps)
        checked = Counter()
        boundaries = set()
        sensitivity = {x["round_number"]: x for x in facts["flash_sensitivity"]}
        skipped_by_prototype = set()
        for row in facts["team_exec_facts"]:
            rn = row["round_number"]
            r = rounds[rn]
            w0 = row["exec_ms"] - 5000
            w1 = r["buy_end_ms"] + r["t_entry"] * 1000 + 10000
            entrants, _ = raw.raw_entries(source, row["team"], row["site"], w0, w1)
            first = source.label(entrants[0][1]) if entrants else None
            same_first = first == row["entry_first"]
            checked["first"] += same_first
            if not same_first:
                boundaries.add((mid, rn + 1, row["entry_first"], first))
            if not entrants or row["entry_first"] is None:
                skipped_by_prototype.add(rn)
                continue
            t, ps = entrants[0]
            util = raw.raw_round(con, export, rn, source)
            checked["utility_actors"] += 1
            lane = [u for u in util if u["team"] == row["team"] and u["lane"] == row["site"]
                    and u["time_ms"] < r["end_ms"]]
            entry_ms = row["entry_ms"]
            close_effects = [u["time_ms"] for u in lane if u["player"] != row["entry_first"]
                             and raw.KIND[u["class_name"]] in ("flash", "stun")]
            for seconds in (3, 5):
                self.assertEqual(sensitivity[rn][f"flash_{seconds}s"], any(
                    entry_ms - seconds * 1000 <= t <= entry_ms + 1000 for t in close_effects
                ), (mid, rn + 1, seconds))
            checked["flash_sensitivity"] += 1
            contributors = {u["player"] for u in lane
                            if row["exec_ms"] - 8000 <= u["time_ms"] <= row["exec_ms"] + 10000}
            accepted = {source.label(ps) for ps in hits[rn, "att_exec_util"]}
            self.assertLessEqual(accepted, contributors, (mid, rn + 1))
            checked["contributors"] += 1
            checked["contributors_equal"] += contributors == accepted

            if not same_first:
                continue
            checked["first_within_200_ms"] += abs(row["entry_ms"] - t) <= 200
            gap = None if len(entrants) < 2 else round((entrants[1][0] - t) / 1000, 1)
            other = row["entry_second_s"]
            checked["second_gap"] += (gap is None and other is None) or (
                gap is not None and other is not None and abs(gap - other) <= 1.0
            )
            lane = [u for u in lane if raw.KIND[u["class_name"]] in raw.SUPPORT]
            support = any(u["player"] != first and t - 15000 <= u["time_ms"] <= t for u in lane)
            own = any(u["player"] == first and t - 15000 <= u["time_ms"] <= t + 1000 for u in lane)
            flash = any(u["player"] != first and raw.KIND[u["class_name"]] in ("flash", "stun")
                        and t - 2000 <= u["time_ms"] <= t + 1000 for u in lane)
            self.assertEqual(
                (row["entry_support_s"] is not None, row["entry_dry"], row["entry_flash_for"]),
                (support, not (support or own), flash), (mid, rn + 1),
            )
            checked["support"] += 1
            death = next((x for x in source.deaths if x[2] == ps and x[1] != ps and x[0] >= t - 500), None)
            died = death is not None and death[0] <= t + 5000
            self.assertEqual(row["entry_died_s"] is not None, died, (mid, rn + 1))
            checked["entrant_death"] += 1
            if died:
                when, killer, _ = death
                trade = next((x[0] for x in source.deaths if x[2] == killer and x[1] in source.players
                              and x[1] != killer and source.players[x[1]]["team"] == row["team"]
                              and when < x[0] <= when + 5000), None)
                self.assertEqual((row["entry_traded_3s"], row["entry_traded_5s"]),
                                 (trade is not None and trade <= when + 3000, trade is not None), (mid, rn + 1))
                checked["entrant_trade"] += 1

        arrivals = {(x["round_number"], x["player"]): x["arrival_ms"] for x in facts["team_retake_arrivals"]}
        anchors = {x["round_number"]: x["anchor_players"] for x in facts["team_retake_facts"]}
        for rn, ps, when in con.execute("""
            SELECT o.round_number, o.player_state, o.arrived_ms
            FROM tactic_def_rotations o JOIN round_execute r USING (round_number)
            WHERE o.after_plant AND o.to_lane = r.plant_site
        """).fetchall():
            player = source.label(ps)
            t = arrivals.get((rn, player))
            if t is not None:
                self.assertLessEqual(t, when, (mid, rn + 1, player))
                checked["retaker"] += 1
            else:
                self.assertIn(player, anchors.get(rn, []), (mid, rn + 1, player))
                checked["anchor"] += 1
            checked["retake_rotation"] += 1
            checked["prototype_retake_rotation"] += rn not in skipped_by_prototype

        formations = {(rn, team): dict(zip(lanes.split("-"), map(int, counts.split("-"))))
                      for rn, team, lanes, counts in con.execute("""
                          SELECT round_number, team, label_lanes, label FROM tactic_formations WHERE t_s = 15
                      """).fetchall()}
        for row in facts["team_round_facts"]:
            rn = row["round_number"]
            if row["plant_post_util"] is not None:
                self.assertEqual(row["plant_post_util"], bool(hits[rn, "att_postplant_util"]), (mid, rn + 1))
                checked["postplant"] += 1
                checked["prototype_postplant"] += rn not in skipped_by_prototype
            formation = formations.get((rn, row["team"]))
            if row["def_at15"] is not None and formation:
                self.assertEqual(row["def_at15"], {k: formation[k] for k in row["def_at15"]}, (mid, rn + 1))
                checked["occupancy"] += 1
                checked["prototype_occupancy"] += rn not in skipped_by_prototype
        return checked, boundaries

    @staticmethod
    def coverage(facts, own):
        c = Counter()
        for x in facts["team_exec_facts"]:
            c.update({
                "executes": 1, "first": x["entry_first"] is not None, "support": x["entry_support_s"] is not None,
                "dry": bool(x["entry_dry"]), "own_only": bool(x["entry_self_only"]),
                "flash": bool(x["entry_flash_for"]), "self_flash": bool(x["entry_self_flash"]),
                "second": x["entry_second_s"] is not None, "died": x["entry_died_s"] is not None,
                "traded_3s": bool(x["entry_traded_3s"]), "traded_5s": bool(x["entry_traded_5s"]),
                "smoke_flash": {"smoke", "flash"}.issubset(x["exec_kinds"]),
            })
        for x in facts["flash_sensitivity"]:
            c.update(fields(x, ("flash_3s", "flash_5s")))
        for x in facts["team_round_facts"]:
            c[f"buy_{x['buy_label']}"] += 1
            if x["side"] == "attack":
                team = "own" if x["team"] == own else "other"
                c[f"{team}_attack_deaths"] += x["deaths"]
                c[f"{team}_attack_traded"] += x["deaths_traded_3s"]
            c.update({"plants": x["plant_post_util"] is not None, "post_util": bool(x["plant_post_util"]),
                      "defense_rounds": x["def_at15"] is not None, "empty_site": bool(x["def_empty15"])})
        c["left_rounds"] = len({r["round_number"] for r in facts["team_left_early"]})
        c["left_events"] = len(facts["team_left_early"])
        for x in facts["team_retake_facts"]:
            c.update({"retakes": 1, "arrivals": x["util_before"] is not None, "util_before": bool(x["util_before"]),
                      "first_alone": bool(x["first_alone"]), "defused": x["defused"]})
        roles = defaultdict(set)
        for x in facts["team_comp"]:
            roles[x["team"]].add(x["role"])
        c["comp_missing"] = sum(not {"controller", "initiator"}.issubset(x) for x in roles.values())
        return c

    def hand_checks(self, facts):
        execute = {x["round_number"] + 1: x for x in facts["team_exec_facts"]}
        e = execute[18]
        self.assertEqual((e["entry_first"], e["entry_clock_ms"], e["entry_dry"], e["entry_second_s"]),
                         ("Blue Phoenix", 89111, True, 3.6))
        e = execute[20]
        self.assertEqual((e["entry_first"], e["entry_flash_for"], e["entry_support_by"], e["entry_support_last_s"]),
                         ("Blue Phoenix", True, ["Blue Omen"], 1.5))
        r = next(x for x in facts["team_retake_facts"] if x["round_number"] + 1 == 27)
        self.assertEqual((r["alive"], r["util_before"], r["first_alone"], r["defused"]), (4, False, False, False))
        arrivals = [(x["arrival_s"], x["player"]) for x in facts["team_retake_arrivals"] if x["round_number"] + 1 == 27]
        self.assertEqual(arrivals, [(1.2, "Blue Killjoy"), (9.2, "Blue Phoenix"), (15.2, "Blue Sova")])


if __name__ == "__main__":
    if "--write-golden" in sys.argv:
        sys.argv.remove("--write-golden")
        TeamFactsTest.write_golden = True
    unittest.main()
