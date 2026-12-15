"""TA-2a: the Python reference of team_schematics, its committed goldens and the structure check.

Run: python -B -m unittest -v vrf-coach/tests/test_team_schematics.py
The engine compares its rows with the same goldens (engine/tests/schematics.rs).
"""
import copy
import json
import os
import re
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "research/ai2"))
import team_assessment  # noqa: E402
import team_schematics as reference  # noqa: E402
import team_schematics_mutations as mutations  # noqa: E402
from coach import assessment  # noqa: E402

GOLDEN = ROOT / "tests/golden/team_schematics"
EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach/exports"))
MATCHES = sorted(p.stem for p in (GOLDEN / "inputs").glob("*.json"))
LABELS = {"Blue Sage": "Blue", "Blue Omen": "Blue", "Red Jett": "Red"}


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def local(test):
    """Skip without the local replay data (a clean checkout, CI): the 13 exports and the AI2-9 request cache built
    from them. With both present every assertion runs."""
    if any(not (EXPORTS / m / "manifest.json").is_file() for m in MATCHES):
        test.skipTest("needs local replays (the 13 exports in VRF_COACH_EXPORTS)")
    if not reference.REQUESTS:
        if not any(team_assessment.CACHE.glob("*.zh-CN.json")):
            test.skipTest("needs local replays (the AI2-9 request cache; run research/ai2/team_assessment.py --build)")
        reference.REQUESTS.update(team_assessment.load())


def sample():
    """A drawn trade row with a simulation, invented positions."""
    element = {"type": "marker", "layer": "actual", "role": "us", "uv": [0.5, 0.5], "r_m": None,
               "label": ["near", {"who": "Blue Omen", "m": 9}], "req": True, "label_req": True, "actor": "Blue Omen"}
    ghost = {**element, "type": "ghost", "layer": "fix", "role": "fix", "label": ["ghost", None], "actor": None}
    row = dict.fromkeys(reference.COLUMNS)
    row.update(
        schema_version=1, status="drawn", team="Blue", round=3, principle="entry_trade_spacing", kind="trade",
        mode="position", coverage={"ghost": True}, subject={"kill_id": 4}, replay_fact="round.deaths_traded",
        anchor_ms=9000, elements=[element, ghost], near=[0], rules_version=reference.RULES_VERSION,
        checks=[["T1", None, "PP", "pass", True], ["S1", 0, "SV", "pass", True], ["S5", 1, "SV", "pass", True],
                ["S13", "death", "SV", "pass", True], ["S13", "util", "AV", "unavailable", True],
                ["S15", None, "INV", "pass", True]],
        script={"v": 1, "sim_unavailable": None, "checks": {"S13": True, "S15": True},
                "actual": {"t0": 4000, "t1": 12500, "moments": [
                    {"t": 9000, "kind": "death", "actors": ["Blue Sage", "Red Jett"], "slot": "observed", "ref": {"kill_id": 4}}]},
                "sim": {"t0": 4000, "t1": 10500, "diverge": 8000, "cast": [{"actor": "Blue Sage", "until": None}],
                        "edits": [{"actor": "Blue Omen", "hold": 8000, "go": None, "until": 8000}],
                        "freeze_ours_at": 8000, "enemies_at": 9000, "enemy_kill": 4, "kills": [4],
                        "overlays": [{"el": 1, "from": 4000, "to": 10500}], "timeline": {"band": None, "bars": []},
                        "moments": [
                            {"t": 8000, "kind": "hold", "actors": ["Blue Omen"], "slot": "fix", "f": {"d_m": 0.4}},
                            {"t": 9000, "kind": "death", "actors": ["Blue Sage", "Blue Omen"], "slot": "fix",
                             "ref": {"kill_id": 4}, "f": {"z_m": 6}}]}})
    return row


def retake_sample():
    """A drawn retake row with a simulation: the budget moments carry their f."""
    ghost = {"type": "ghost", "layer": "fix", "role": "fix", "uv": [0.4, 0.6], "r_m": None, "label": ["wait", {"who": "Blue Omen"}],
             "req": True, "label_req": True, "actor": None}
    row = dict.fromkeys(reference.COLUMNS)
    row.update(
        schema_version=1, status="drawn", team="Blue", round=7, principle="retake_together", kind="retake",
        mode="position", coverage={"wait": True}, subject={"arrivals": ["Blue Omen", "Blue Sage"]},
        replay_fact="round.retake", anchor_ms=20000, elements=[ghost], near=[0], rules_version=reference.RULES_VERSION,
        inputs={"window": [20000, 30000], "site": "A", "effects": [], "reason": "no_counted_effect_recorded",
                "util_before": False, "first_alone": False},
        checks=[["R1", None, "PP", "pass", True], ["S5", 0, "SV", "pass", True], ["S11", "Blue Omen", "SV", "pass", True]],
        script={"v": 1, "sim_unavailable": None, "checks": {"S11": True},
                "actual": {"t0": 17000, "t1": 40000, "moments": [
                    {"t": 20000, "kind": "plant", "actors": [], "slot": "observed", "ref": {"plant_round": 7}},
                    {"t": 29000, "kind": "could_group", "actors": ["Blue Omen", "Blue Sage"], "slot": "budget",
                     "ref": {"go": "last_arrival-1s"}, "f": {"status": "ok", "spare_ms": 9100, "last": "Blue Sage"}}]},
                "sim": {"t0": 17000, "t1": 38000, "diverge": 24000, "cast": [],
                        "edits": [{"actor": "Blue Omen", "hold": 24000, "go": 29000, "until": 31000}],
                        "freeze_ours_at": 24000, "enemies_at": 24000, "enemy_kill": None, "kills": [],
                        "overlays": [{"el": 0, "from": 17000, "to": 38000}],
                        "timeline": {"band": None, "bars": [[29000, 33000, "transit"], [33000, 40000, "defuse"]]},
                        "moments": [
                            {"t": 20000, "kind": "plant", "actors": [], "slot": "observed", "ref": {"plant_round": 7}},
                            {"t": 24000, "kind": "hold", "actors": ["Blue Omen"], "slot": "fix"},
                            {"t": 29000, "kind": "go", "actors": ["Blue Omen", "Blue Sage"], "slot": "fix"},
                            {"t": 31000, "kind": "together", "actors": ["Blue Omen", "Blue Sage"], "slot": "budget",
                             "f": {"transit_ms": 4000, "spare_ms": 9100}}]}})
    return row


def changed(row, path, value):
    at = row
    for key in path[:-1]:
        at = at[key]
    at[path[-1]] = value
    return row


class Structure(unittest.TestCase):
    def test_a_good_row_passes(self):
        self.assertEqual(reference.structure(sample(), LABELS), [])
        self.assertEqual(reference.structure(retake_sample(), LABELS), [])

    def test_review_counterexamples(self):
        """F3 (review abedee9): four broken rows the old check let through, and its positive control."""
        hold = ["script", "sim", "moments", 0]
        for path, value in (
            (hold + ["slot"], "observed"),                      # a simulated trade hold is a fix step (3.10)
            (hold + ["f", "d_m"], 0.41237),                     # d_m has one decimal
            (["script", "checks", "S13"], False),               # the summary is the AND of the S13 rows, which pass
            (["checks"], sample()["checks"] + [["ROLL", None, "INV", "fail", True]]),  # drawn with a failed hard check
            (hold + ["f", "e_m"], 1),                           # positive control: a key off the whitelist
        ):
            with self.subTest(path=path, value=value):
                self.assertNotEqual(reference.structure(changed(sample(), path, value), LABELS), [])

    def test_slots_and_fact_precision(self):
        """F3: the 3.9 / 3.10 slot of every moment kind, and the type and precision of every f value."""
        actual, sim = ["script", "actual", "moments"], ["script", "sim", "moments"]
        for make, path, value in (
            (sample, actual + [0, "slot"], "fix"),
            (sample, sim + [1, "slot"], "observed"),           # the simulated trade death
            (sample, sim + [1, "f", "z_m"], 6.0),               # an integer
            (sample, sim + [0, "f", "d_m"], 1),                 # a float
            (retake_sample, actual + [1, "slot"], "observed"),  # could_group is a budget line
            (retake_sample, actual + [1, "f", "spare_ms"], 9100.5),
            (retake_sample, sim + [3, "f", "transit_ms"], 4000.0),
            (retake_sample, sim + [3, "slot"], "fix"),
            (retake_sample, sim + [1, "slot"], "budget"),
            (retake_sample, sim + [1, "kind"], "band"),         # an execute moment in a retake
            (retake_sample, sim + [2, "f"], {"transit_ms": 4000, "spare_ms": 9100}),  # f on a moment without one
        ):
            with self.subTest(make=make.__name__, path=path, value=value):
                self.assertNotEqual(reference.structure(changed(make(), path, value), LABELS), [])
        row = retake_sample()
        del row["script"]["sim"]["moments"][3]["f"]
        self.assertNotEqual(reference.structure(row, LABELS), [], "together without its f")

    def test_moment_kind_belongs_to_its_view(self):
        """Fix round 2, F3b: a moment kind the view cannot hold is rejected whatever its slot says, and the slot is the
        table's non-empty string."""
        actual, sim = ["script", "actual", "moments", 0], ["script", "sim", "moments", 0]
        for path, kind, slot in (
            (actual, "hold", None),    # the re-check's case: the view has no slot for it, and none is given
            (actual, "hold", "fix"),   # a fix step, but not in the actual view
            (actual, "band", None),
            (actual, "death", ""),     # the engine never writes an empty slot
            (actual, "death", None),
            (sim, "hold", ""),
            (sim, "exec", None),       # an execute moment in a trade simulation
        ):
            with self.subTest(path=path, kind=kind, slot=slot):
                row = sample()
                changed(row, path + ["kind"], kind)
                changed(row, path + ["slot"], slot)
                self.assertNotEqual(reference.structure(row, LABELS), [])

    def test_script_checks_follow_the_rows(self):
        """F3: a failed S10-S16 row is allowed in a drawn row, but the summary must say so; AV rows are left out."""
        row = changed(sample(), ["checks", 5, 3], "fail")   # S15 failed ...
        self.assertNotEqual(reference.structure(row, LABELS), [])
        row["script"]["checks"]["S15"] = False              # ... and the summary says so, and the simulation is gone
        row["script"]["sim"], row["script"]["sim_unavailable"] = None, "check_failed"
        self.assertEqual(reference.structure(row, LABELS), [])
        row = sample()
        row["checks"].append(["S14", None, "AV", "unavailable", True])
        self.assertEqual(reference.structure(row, LABELS), [], "an AV row is not in the summary")
        row["script"]["checks"]["S14"] = True
        self.assertNotEqual(reference.structure(row, LABELS), [])

    def test_every_broken_row_fails(self):
        hold = ["script", "sim", "moments", 0]
        for path, value in (
            (["schema_version"], 2),
            (["rules_version"], "other"),
            (["checks", 0, 2], "AV"),                      # a pass without anything to check
            (["checks", 4, 3], "pass"),                    # AV is unavailable, never a pass
            (["checks", 1, 3], "fail"),                    # drawn with a failed hard source check
            (["checks", 1, 1], "Blue Omen"),               # S1-S9 target an element index
            (["checks", 3, 1], 0),                         # S13 targets a moment kind
            (["checks", 0, 0], "T9"),
            (["elements", 0, "uv"], None),
            (["elements", 0, "actor"], "us:Omen"),         # engine labels only
            (["elements", 0, "label", 1, "who"], "Blue Reyna"),
            (["elements", 0, "x"], 3),
            (["near"], [7]),
            (["script", "v"], 2),
            (["script", "extra"], 1),
            (["script", "sim_unavailable"], "track_gap"),  # sim xor the reason
            (["script", "checks"], {"S13": True}),         # every code that is not AV
            (["script_reason"], "moment_check_failed"),
            (["script", "sim", "t0"], 5000),
            (["script", "sim", "diverge"], 3000),
            (["script", "sim", "edits", 0, "actor"], "Red Jett"),
            (["script", "sim", "edits", 0, "go"], 7000),
            (["script", "sim", "overlays", 0, "el"], 0),   # not a correction element
            (["script", "sim", "timeline", "band"], [9000, 12000]),
            (["script", "actual", "moments", 0, "t"], 13000),
            (["script", "actual", "moments", 0, "slot"], "guess"),
            (["script", "actual", "moments", 0, "actors"], ["us:Sage"]),
            (["script", "actual", "moments", 0, "ref"], {"kill": 4}),
            (["script", "actual", "moments", 0, "f"], {"z_m": 6}),    # f on any other moment
            (hold + ["f"], {"d_m": 0.4, "z_m": 6}),                   # any other key
            (hold + ["f"], {"d_m": "0.4"}),
            (hold + ["f"], {}),
            (hold + ["uv"], [0.1, 0.2]),
            (["inputs"], {"effects": [{"u": 0.1}]}),
            (["subject"], {"kill_id": 4, "xy": [1, 2]}),
        ):
            with self.subTest(path=path, value=value):
                row = sample()
                at = row
                for key in path[:-1]:
                    at = at[key]
                at[path[-1]] = value
                self.assertNotEqual(reference.structure(row, LABELS), [])
        row = sample()
        del row["script"]["sim"]["moments"][0]["f"]
        self.assertNotEqual(reference.structure(row, LABELS), [], "a missing f")

    def test_dropped_and_lost_rows(self):
        row = dict.fromkeys(reference.COLUMNS)
        row.update(schema_version=1, status="dropped", team="Blue", round=3, principle="entry_trade_spacing",
                   rules_version=reference.RULES_VERSION, checks=[["T1", None, "PP", "pass", True], ["T3", None, "SV", "fail", True]])
        self.assertEqual(reference.structure(row, LABELS), [])
        for column, value in (("mode", "actual"), ("elements", []), ("inputs", {}), ("script_reason", "x"),
                              ("checks", [["T3", None, "SV", "pass", True]])):
            broken = {**copy.deepcopy(row), column: value}
            self.assertNotEqual(reference.structure(broken, LABELS), [], column)
        row = {**sample(), "script": None, "script_reason": "moment_check_failed"}
        self.assertEqual(reference.structure(row, LABELS), [])
        self.assertNotEqual(reference.structure({**row, "script_reason": None}, LABELS), [])


class Goldens(unittest.TestCase):
    def test_goldens_hold_no_coordinates_and_no_accounts(self):
        files = sorted(GOLDEN.rglob("*.json"))
        self.assertEqual(len(files), 13 + 13 + 1)
        for path in files:
            text = path.read_text(encoding="utf-8")
            self.assertEqual(list(reference.no_coordinates(load(path))), [], path.name)
            # an account form is at least eight hex digits with a letter; checksums and match names are not accounts
            plain = re.sub(r'"sha256": ?(\{[^}]*\}|"[0-9a-f]{64}")|"replay": ?"[0-9a-f]{8}"', "", text)
            self.assertEqual(re.findall(r"\b(?=[0-9]*[a-f])[0-9a-f]{8,}\b", plain), [], path.name)
            # positions have five decimals; the scene facts have none
            self.assertEqual(re.findall(r"\d\.\d{4,}", plain), [], path.name)

    def test_rows_and_inputs_agree(self):
        rows = [(m, r) for m in MATCHES for r in load(GOLDEN / f"{m}.json")["rows"]]
        self.assertEqual(len(MATCHES), 13)
        self.assertEqual(len(rows), 373)
        self.assertEqual(sum(r["status"] == "drawn" for _, r in rows), 370)
        skipped = [load(GOLDEN / f"{m}.json")["not_applicable"] for m in MATCHES]
        self.assertEqual(sum(x.get("retake", 0) for x in skipped), 37)
        self.assertEqual(sum(x.get("exec", 0) for x in skipped), 1)
        candidates = 0
        for m in MATCHES:
            data = load(GOLDEN / "inputs" / f"{m}.json")
            self.assertEqual([t["team"] for t in data["teams"]], ["Blue", "Red"])
            for team in data["teams"]:
                candidates += len(team["candidates"])
                wanted = {c["round"] for c in team["candidates"]}
                self.assertEqual({r["round"] for r in team["rounds"]}, wanted)
                keys = {(team["team"], c["principle"], c["round"]) for c in team["candidates"]}
                stored = {(r["team"], r["principle"], r["round"]) for x, r in rows if x == m and r["team"] == team["team"]}
                self.assertLessEqual(stored, keys)
        self.assertEqual(candidates, 373 + 38)

    def test_mutations_cover_every_source_check(self):
        data = load(GOLDEN / "mutations.json")
        self.assertEqual((data["ops"], data["probes"]), (mutations.OPS, mutations.PROBES))
        names = [c["name"] for c in data["cases"]]
        self.assertGreater(len(names), 1000)
        for code in [f"S{i}" for i in (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 14)]:
            self.assertTrue(any(code in n.split(":")[0].split() for n in names), code)
        # S1, S3, S4, S5, S7: the frame and the movement side; the others: each of their own sources
        for code in ("S1", "S3", "S4", "S5", "S7", "S10", "S11", "S14"):
            mine = [n for n in names if code in n.split(":")[0].split()]
            for side in ("frame 1 m", "frame 3 m", "movement 3 m", "no_moves", "copied_only"):
                self.assertTrue(any(n.endswith(side) for n in mine), (code, side))
        # fix round 2: one coordinate cleared (F1b) and the designated witness rows without a position (F4b)
        frame = ("frame_v_blank", "witness_blank")
        kill = ("kill_v_blank", "witness_blank")
        for code, sides in (("S1", frame), ("S3", frame), ("S4", frame), ("S5", frame), ("S7", frame), ("S2", kill),
                            ("S9", kill), ("S6", ("spike_v_blank",)), ("S8", ("util_v_blank",)),
                            ("S10", ("witness_blank",)), ("S14", ("witness_blank",)),
                            ("S11", ("witness_blank", "frame_u_blank", "frame_v_blank", "no u inside", "no v inside",
                                     "witness rows without a position"))):
            mine = [n for n in names if code in n.split(":")[0].split()]
            for side in sides:
                self.assertTrue(any(n.endswith(side) for n in mine), (code, side))
        self.assertTrue(any(n.startswith("S2 review") for n in names))
        # the position is read before the ops only where an op clears it
        for c in data["cases"]:
            if "probe_first" in c:
                self.assertIs(c["probe_first"], True)
                self.assertTrue(c["ops"][0][0].endswith("_v_blank"), c["name"])


class Local(unittest.TestCase):
    def test_reference_equals_the_goldens(self):
        local(self)
        for mid in MATCHES:
            with self.subTest(match=mid):
                keep = []
                rows, skipped = reference.match_rows(mid, keep)
                labels = reference.labels_of(mid)
                self.assertEqual(reference.golden(mid, rows, skipped), load(GOLDEN / f"{mid}.json"))
                self.assertEqual(reference.scene_input(mid), load(GOLDEN / "inputs" / f"{mid}.json"))
                for row in rows:
                    self.assertEqual(reference.structure(row, labels), [])
                    self.assertTrue(reference.flags_agree(row))

    def test_simulation_faults_give_check_failed(self):
        """S15 and S16 cannot fail on tampered data; the engine injects the same faults (script.rs)."""
        local(self)
        mid, row = next((m, r) for m in MATCHES for r in load(GOLDEN / f"{m}.json")["rows"]
                        if r["kind"] == "trade" and r["sim_unavailable"] is None)
        keep = []
        reference.match_rows(mid, keep)
        sc = next(sc for x, sc, b in keep if b and (x["team"], x["principle"], x["round"]) == (row["team"], row["principle"], row["round"]))
        A = reference.A
        nothing_after = A.Built.nothing_after
        good = A.BUILD["trade"](sc)
        self.assertIsNotNone(good.sim)
        for code, patch in (
            ("S15", mock.patch.object(A.Built, "nothing_after", lambda b, at, kills, cast: nothing_after(b, at, [-1], cast))),
            ("S16", mock.patch.object(A, "track_time", lambda edit, tau: -500)),
        ):
            with patch:
                b = A.BUILD["trade"](sc)
            script = b.script()
            self.assertIs(script["checks"][code], False)
            self.assertEqual((script["sim"], script["sim_unavailable"], b.script_reason), (None, "check_failed", None))
            self.assertEqual([o["el"] for o in script["actual"]["overlays"]],
                             [i for i, e in enumerate(sc.elements) if e["type"] == "ghost"])

    def test_recheck_moment_kind(self):
        """Fix round 2, F3b, the re-check's row: 03a473ff Blue R14, the actual entry moment."""
        local(self)
        rows, _ = reference.match_rows("03a473ff")
        labels = reference.labels_of("03a473ff")
        row = next(r for r in rows if (r["team"], r["kind"], r["round"]) == ("Blue", "exec", 14))
        self.assertEqual(reference.structure(row, labels), [])
        moments = row["script"]["actual"]["moments"]
        i = next(i for i, m in enumerate(moments) if (m["kind"], m["slot"]) == ("entry", "observed"))
        for kind, slot in (("hold", None), ("hold", "fix"), ("entry", ""), ("entry", None)):
            broken = copy.deepcopy(row)
            broken["script"]["actual"]["moments"][i].update(kind=kind, slot=slot)
            self.assertNotEqual(reference.structure(broken, labels), [], (kind, slot))

    def test_supported_map_comes_from_the_reference(self):
        """Fix round 2, F2b on 03a473ff (supported, 35 rows): only the shipped reference says whether a map is
        supported. When the import's own tables lost the map's metadata, the reference raises; it never reads the
        match as unsupported."""
        local(self)
        S = reference.S
        con = S.connect("03a473ff")
        self.assertIs(S.supported_map(con), True)

        def inside(sql, check):
            con.execute("BEGIN TRANSACTION")
            try:
                con.execute(sql)
                check()
            finally:
                con.execute("ROLLBACK")
        for sql in ("DELETE FROM tactic_meta", "ALTER TABLE tactic_meta DROP COLUMN supported",
                    "UPDATE tactic_meta SET supported = false", "INSERT INTO tactic_meta SELECT * FROM tactic_meta",
                    "DELETE FROM replay_transform", "UPDATE replay_transform SET x_multiplier = NULL",
                    "DELETE FROM replay_meta", "UPDATE replay_meta SET supported = false",
                    "UPDATE match SET map_codename = NULL",
                    # re-check 2: every metadata row names the match's map, and the match has one
                    "ALTER TABLE replay_transform DROP COLUMN map_codename",
                    "UPDATE replay_transform SET map_codename = 'Ascent'", "UPDATE replay_meta SET map = NULL",
                    "UPDATE tactic_meta SET map_codename = 'Ascent'", "UPDATE match SET map_codename = ''",
                    "UPDATE match SET map_codename = '  '"):
            with self.subTest(sql=sql):
                def broken():
                    self.assertRaises(ValueError, S.supported_map, con)
                    self.assertRaises(ValueError, reference.match_rows, "03a473ff")
                inside(sql, broken)

        def unsupported():
            self.assertIs(S.supported_map(con), False)
            self.assertEqual(reference.match_rows("03a473ff"), ([], {}))
        # a map the reference does not have, whatever the import's tables say
        inside("UPDATE match SET map_codename = 'Nowhere'", unsupported)
        inside("UPDATE match SET map_codename = 'Nowhere'; DELETE FROM replay_transform; DELETE FROM tactic_meta",
               unsupported)
        self.assertIs(S.supported_map(con), True)

    def test_recheck_position_cases(self):
        """Fix round 2, F1b and F4b: the re-check's counterexamples, run again from the committed cases. One
        coordinate cleared inside the used track gives track_gap; the designated witness rows without a position fail
        S11 and S2, and the S2 scene is dropped. The reference never raises and stores the committed row."""
        local(self)
        data = load(GOLDEN / "mutations.json")
        cases = [c for c in data["cases"] if c["name"].startswith(("S11 review", "S2 review"))
                 and c["name"].endswith(("no u inside", "no v inside", "witness rows without a position"))]
        self.assertGreaterEqual(len(cases), 7)
        self.assertIn(("03a473ff", "S2 review"), {(c["replay"], c["name"][:9]) for c in cases})
        kinds = {p: k for k, p in reference.S.PRINCIPLE.items()}
        for mid in sorted({c["replay"] for c in cases}):
            keep = []
            reference.match_rows(mid, keep)
            base = {(r["team"], kinds[r["principle"]], r["round"]): r for r, _, _ in keep}
            con = reference.S.connect(mid)
            for case in (c for c in cases if c["replay"] == mid):
                with self.subTest(match=mid, case=case["name"]):
                    team, kind, r = case["scene"]
                    con.execute("BEGIN TRANSACTION")
                    try:
                        for op, args in case["ops"]:
                            self.assertGreater(con.execute(mutations.OPS[op].format(**args)).fetchone()[0], 0)
                        row = reference.scene(reference.S.Replay(mid, team), kind, r)[0]
                    finally:
                        con.execute("ROLLBACK")
                    self.assertIsNone(mutations.caught(case, row, base[team, kind, r], None))
                    self.assertEqual(reference.digest(row), case["sha256"])

    def test_lead_round_follows_the_modes(self):
        """F3: the modes of the stored rows (the app test checks that they are these) decide the lead round."""
        local(self)
        request = reference.REQUESTS[("03a473ff", "Blue")]
        rows = [r for r in load(GOLDEN / "03a473ff.json")["rows"] if r["team"] == "Blue" and r["status"] == "drawn"]
        modes = {(r["principle"], "M1", r["round"]): r["mode"] for r in rows}

        def retake(**kw):
            result = assessment.assess_request(request, "M1", **kw)
            return next(x for x in result["items"] if x["principle"] == "retake_together")
        cited = [("M1", 5), ("M1", 9), ("M1", 12)]
        for kw, lead in (({"schematic_modes": modes}, ("M1", 9)), ({}, ("M1", 5)), ({"schematic_modes": {}}, ("M1", 5))):
            item = retake(**kw)
            self.assertEqual(tuple(item["lead_round"]), lead)
            self.assertEqual([tuple(x) for x in item["cited_rounds"]], cited)

    def test_rules_have_one_copy(self):
        """F1: the research script reads the shipped rules; there is no second file."""
        self.assertFalse((ROOT / "research/ai2/team_assessment_rules.json").exists())
        shipped = load(ROOT / "llm/team_assessment.json")
        self.assertEqual(json.loads(json.dumps(assessment.load_rules())), shipped)
        self.assertEqual(team_assessment.RULES_FILE.resolve(), (ROOT / "llm/team_assessment.json").resolve())


if __name__ == "__main__":
    unittest.main()
