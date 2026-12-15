"""Ranking goldens, independent arithmetic and SQL contract checks (all 13 local exports)."""
from __future__ import annotations

import csv
import json
import os
import sys
import unittest
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

import duckdb

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import rank  # noqa: E402
import run  # noqa: E402

GOLDEN = HERE / "golden/ranking"
EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach/exports"))


def records(con, query):
    cursor = con.execute(query)
    names = [column[0] for column in cursor.description]
    return [dict(zip(names, row)) for row in cursor.fetchall()]


class RankingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        paths = sorted((HERE / "golden/detectors").glob("*.json"))
        if not any((EXPORTS / path.stem / "manifest.json").exists() for path in paths):
            raise unittest.SkipTest("no local replay exports available")
        if len(paths) != 13 or not all((EXPORTS / path.stem / "manifest.json").exists() for path in paths):
            raise AssertionError("ranking checks require all 13 local replay exports")
        cls.con = duckdb.connect()
        cls.addClassCleanup(cls.con.close)
        cls.raw, cls.match_docs, cls.match_scores, cls.match_families = [], {}, {}, {}
        cls.observed_metrics, cls.identities = set(), set()
        cls.cautions, cls.flagged_aim_eligible = set(), 0
        cls.me = os.environ.get("VRF_COACH_ME")
        with (run.REF_DIR / "problem_catalog.csv").open(encoding="utf-8") as stream:
            cls.catalog = list(csv.DictReader(stream))
        with (run.REF_DIR / "metric_scales.csv").open(encoding="utf-8") as stream:
            cls.scales = {row["metric_id"]: row for row in csv.DictReader(stream)}
        for path in paths:
            with run.run_sql(EXPORTS / path.stem) as source:
                match_id, caution = source.execute(
                    "SELECT match_id::VARCHAR, list_contains(flags, 'kill_outlier') FROM match"
                ).fetchone()
                if caution:
                    cls.cautions.add(match_id)
                # Read directly from detector_compare, independently of the ranking input join.
                raw = records(source, """
                    SELECT d.*, p.subject::VARCHAR AS player_key, f.view_hit_mismatch AS flagged
                    FROM detector_compare d JOIN players p USING (player_state)
                    JOIN detector_flags f USING (player_state)
                """)
                for row in raw:
                    row.update(match_id=match_id, caution=caution)
                cls.raw.extend(raw)
                cls.observed_metrics.update(row["metric_id"] for row in raw)
                cls.identities.update(row["player_key"] for row in raw if row["player_key"])
                if source.execute("SELECT count(*) FROM ranking_inputs").fetchone()[0] != len(raw):
                    raise AssertionError("catalog/scales join changed detector row count")
                source.execute("CREATE TABLE ranking_inputs_all AS SELECT * FROM ranking_inputs")
                source.execute("CREATE TABLE ranking_events_all AS SELECT * FROM ranking_events")
                rank.evaluate(source, "match")
                cls.match_docs[path.stem] = rank.redacted(source)
                cls.match_scores[path.stem] = records(source, "SELECT * FROM problem_scores")
                cls.match_families[path.stem] = records(source, "SELECT * FROM _ranking_families")
                cls.flagged_aim_eligible += source.execute("""
                    SELECT count(*) FROM problem_scores
                    WHERE flagged AND group_id IN ('aim', 'trigger') AND eligible
                """).fetchone()[0]
                rank.append_match(cls.con, source)
        rank.evaluate(cls.con, "combined")
        cls.combined_scores = records(cls.con, "SELECT * FROM problem_scores")
        cls.combined_families = records(cls.con, "SELECT * FROM _ranking_families")
        cls.combined_doc = rank.redacted(cls.con, cls.me) if cls.me else None

    def test_match_goldens(self):
        self.assertEqual(len(self.match_docs), 13)
        self.assertEqual(len(list(GOLDEN.glob("*.json"))), 14)
        for replay, actual in self.match_docs.items():
            with self.subTest(replay=replay):
                self.assertEqual(len(actual["players"]), 10)
                self.assertEqual(actual, json.loads((GOLDEN / f"{replay}.json").read_text(encoding="utf-8")))

    def test_combined_golden(self):
        if not self.me:
            self.skipTest("VRF_COACH_ME is unset")
        self.assertTrue(self.combined_doc["players"])
        self.assertEqual(self.combined_doc, json.loads((GOLDEN / "combined_me.json").read_text(encoding="utf-8")))

    def test_catalog_and_scales(self):
        counts = Counter(row["metric_id"] for row in self.catalog)
        self.assertEqual(set(counts), self.observed_metrics)
        self.assertTrue(all(count == 1 for count in counts.values()))
        self.assertEqual(len({row["family"] for row in self.catalog}), 12)
        self.assertTrue(all(row["role"] == "context" for row in self.catalog
                            if row["metric_id"].startswith("aim.accuracy.")))
        # Independently recompute the reference file from raw reportable, normal-match values.
        values = defaultdict(list)
        for row in self.raw:
            if not row["caution"] and row["reportable"]:
                values[row["metric_id"]].append(row["value"])
        expected = {}
        for metric, samples in values.items():
            ordered = sorted(samples)

            def percentile(fraction):
                position = (len(ordered) - 1) * fraction
                left = int(position)
                right = min(left + 1, len(ordered) - 1)
                return ordered[left] * (right - position) + ordered[right] * (position - left) if right != left else ordered[left]

            scale = (percentile(0.75) - percentile(0.25)) / 1.349
            if len(samples) < 20 or scale <= 0:
                center = median(samples)
                scale = median([abs(value - center) for value in samples]) * 1.4826
            if len(samples) >= 5 and scale > 0:
                expected[metric] = {"metric_id": metric, "scale": format(scale, ".4g"), "n_rows": str(len(samples))}
        self.assertEqual(self.scales, expected)
        self.assertEqual(self.con.execute("""
            SELECT count(*) FROM ranking_inputs_all
            WHERE catalog_role = 'rank' AND scale IS NULL AND role <> 'context'
        """).fetchone()[0], 0)

    def test_independent_scoring(self):
        # Use the locally selected account, or the most repeated account when it is unset.
        player = self.me or Counter(row["player_key"] for row in self.raw if not row["caution"]).most_common(1)[0][0]
        catalog = {row["metric_id"]: row for row in self.catalog}
        scores = {(row["player_key"], row["metric_id"]): row for row in self.combined_scores}
        metrics = ("duels.no_return_fire_pct", "aim.first_bullet_pct.rifle",
                   "aim.crosshair_angle", "trigger.moving_first_shot_pct.rifle")
        for metric in metrics:
            with self.subTest(metric=metric):
                samples = [row for row in self.raw if row["player_key"] == player
                           and row["metric_id"] == metric and not row["caution"]
                           and row["value"] is not None and row["n"] > 0 and row["peer_n"] >= 3]
                self.assertGreaterEqual(len(samples), 3)
                n_total = sum(row["n"] for row in samples)
                value = sum(row["value"] * row["n"] for row in samples) / n_total
                peer = sum(row["peer_median"] * row["n"] for row in samples) / n_total
                sign = 1 if samples[0]["better"] == "lower" else -1
                gap = sign * (value - peer)
                recurrence = sum(sign * (row["value"] - row["peer_median"]) > 0 for row in samples) / len(samples)
                scale = float(self.scales[metric]["scale"])
                minimum = samples[0]["min_n"]
                score = gap / scale * n_total / (n_total + minimum)
                severity = float(catalog[metric]["weight"]) * score * (0.5 + recurrence / 2)
                actual = scores[player, metric]
                self.assertTrue(actual["eligible"])
                self.assertEqual(actual["n_total"], n_total)
                self.assertEqual(actual["matches"], len(samples))
                for key, expected in (("value", value), ("peer", peer), ("g", gap), ("s", score),
                                      ("recurrence", recurrence), ("severity", severity)):
                    self.assertAlmostEqual(actual[key], expected, places=10, msg=f"{metric}: {key}")

    def test_independent_strength_rule(self):
        catalog = {row["metric_id"]: row for row in self.catalog}
        batches = [("match", [row for row in self.raw if row["match_id"].startswith(replay)], families)
                   for replay, families in self.match_families.items()]
        batches.append(("combined", [row for row in self.raw if not row["caution"]], self.combined_families))
        coverage = {scope: Counter() for scope in ("match", "combined")}
        for scope, raw, actual in batches:
            # Recompute eligible scores from detector rows, without SQL ranking intermediates.
            grouped = defaultdict(list)
            for row in raw:
                grouped[row["player_key"], row["metric_id"]].append(row)
            families = defaultdict(list)
            for (player, metric), rows in grouped.items():
                entry = catalog[metric]
                if entry["role"] != "rank" or metric not in self.scales:
                    continue
                if metric.split(".")[0] in ("aim", "trigger") and any(row["flagged"] for row in rows):
                    continue
                samples = [row for row in rows if row["value"] is not None and row["n"] > 0 and row["peer_n"] >= 3]
                n_total = sum(row["n"] for row in samples)
                minimum = max(row["min_n"] for row in rows)
                if not samples or n_total < minimum:
                    continue
                value = sum(row["value"] * row["n"] for row in samples) / n_total
                peer = sum(row["peer_median"] * row["n"] for row in samples) / n_total
                sign = 1 if rows[0]["better"] == "lower" else -1
                score = sign * (value - peer) / float(self.scales[metric]["scale"]) * n_total / (n_total + minimum)
                recurrence = sum(sign * (row["value"] - row["peer_median"]) > 0 for row in samples) / len(samples)
                matches = len({row["match_id"] for row in samples})
                severity = float(entry["weight"]) * score * (0.5 + 0.5 * recurrence if matches >= 3 else 1)
                families[player, entry["family"]].append(dict(
                    metric_id=metric, s=score, severity=severity, value=value, peer=peer,
                    n_total=n_total, matches=matches, recurrence=recurrence,
                    match_ids=sorted({row["match_id"] for row in samples})))
            self.assertEqual(len(actual), len(families))
            for observed in actual:
                metrics = families[observed["player_key"], observed["family"]]
                worst = min(metrics, key=lambda row: (-row["severity"], row["metric_id"]))
                best = min(metrics, key=lambda row: (row["s"], row["metric_id"]))
                kind, primary = None, worst
                if worst["s"] >= 0.5:
                    kind = "problem"
                elif best["s"] <= -0.5 and worst["s"] < 0.25:
                    kind, primary = "strength", best
                    coverage[scope]["strength"] += 1
                    coverage[scope]["best_differs"] += best["metric_id"] != worst["metric_id"]
                elif worst["s"] > 0:
                    kind = "weak"
                if best["s"] <= -0.5 and worst["s"] >= 0.25:
                    coverage[scope]["blocked"] += 1
                    self.assertNotEqual(observed["kind"], "strength")
                self.assertEqual(observed["kind"], kind)
                self.assertEqual(observed["metric_id"], primary["metric_id"])
                for key in ("s", "value", "peer", "recurrence", "severity"):
                    self.assertAlmostEqual(observed[key], primary[key], places=10, msg=key)
                for key in ("n_total", "matches", "match_ids"):
                    self.assertEqual(observed[key], primary[key])
                supporting = [row for row in metrics if row["metric_id"] != primary["metric_id"]
                              and (row["s"] < 0 if kind == "strength" else row["s"] > 0 and kind is not None)]
                supporting.sort(key=lambda row: (row["s"] if kind == "strength" else -row["severity"], row["metric_id"]))
                self.assertEqual([row["metric_id"] for row in observed["supporting"]],
                                 [row["metric_id"] for row in supporting])
                for found, expected in zip(observed["supporting"], supporting):
                    for key in ("value", "peer", "s"):
                        self.assertAlmostEqual(found[key], expected[key], places=10, msg=key)
        for scope, counts in coverage.items():
            for scenario in ("strength", "best_differs", "blocked"):
                self.assertGreater(counts[scenario], 0, f"missing real {scope} coverage: {scenario}")

    def check_document(self, document):
        event_types = defaultdict(set)
        for row in self.catalog:
            event_types[row["family"]].update(filter(None, row["event_types"].split("|")))
        for player in document["players"].values():
            ranked = player["ranked"]
            problems = [row for row in ranked if row["kind"] == "problem"]
            weak = [row for row in ranked if row["kind"] == "weak"]
            strengths = [row for row in ranked if row["kind"] == "strength"]
            self.assertLessEqual(len(problems) + len(weak), 3)
            self.assertLessEqual(len(strengths), 3)
            self.assertEqual(len({row["family"] for row in ranked}), len(ranked))
            if weak:
                self.assertLess(len(problems), 3)
            self.assertTrue(all(row["s"] > 0 for row in problems))
            self.assertTrue(all(row["s"] >= 0.5 for row in problems))
            # Goldens round s to two decimals; raw SQL boundary checks below are exact.
            self.assertTrue(all(0 <= row["s"] <= 0.5 for row in weak))
            self.assertTrue(all(row["s"] <= -0.5 for row in strengths))
            self.assertEqual([row["rank"] for row in problems + weak], list(range(1, len(problems + weak) + 1)))
            self.assertEqual([row["rank"] for row in strengths], list(range(1, len(strengths) + 1)))
            for row in ranked:
                self.assertEqual(row["message_key"], "problem." + row["family"])
                self.assertFalse(set(row["match_ids"]) & set(row["excluded_match_ids"]))
            counts = Counter(row["family"] for row in player["examples"])
            self.assertTrue(all(count <= 5 for count in counts.values()))
            for example in player["examples"]:
                self.assertIn(example["event_type"], event_types[example["family"]])
                self.assertIn(example["family"], {row["family"] for row in problems + weak})
                self.assertNotIn(example["match_id"], player["excluded_match_ids"])

    def test_output_invariants(self):
        for replay, document in self.match_docs.items():
            with self.subTest(replay=replay):
                self.check_document(document)
        if self.combined_doc:
            self.check_document(self.combined_doc)
        self.assertEqual(self.flagged_aim_eligible, 0)
        self.assertEqual(self.con.execute("""
            SELECT count(*) FROM ranked_problems
            WHERE (kind IN ('problem', 'weak') AND s <= 0)
               OR (kind = 'problem' AND s < 0.5)
               OR (kind = 'weak' AND s >= 0.5)
               OR (kind = 'strength' AND s > -0.5)
        """).fetchone()[0], 0)
        self.assertEqual(self.con.execute("""
            SELECT count(*) FROM (
                SELECT player_key, count(*) FILTER (WHERE kind <> 'strength') AS problems,
                       count(*) FILTER (WHERE kind = 'strength') AS strengths,
                       count(*) - count(DISTINCT family) AS duplicates
                FROM ranked_problems GROUP BY player_key
            ) WHERE problems > 3 OR strengths > 3 OR duplicates > 0
        """).fetchone()[0], 0)

    def test_excluded_matches(self):
        self.assertEqual(len(self.cautions), 1)
        for row in self.combined_scores:
            self.assertFalse(set(row["match_ids"]) & self.cautions)
        if self.combined_doc:
            self.assertEqual(set(self.combined_doc["players"]["me"]["excluded_match_ids"]), self.cautions)

    def test_golden_privacy(self):
        content = "\n".join(path.read_text(encoding="utf-8").lower() for path in GOLDEN.glob("*.json"))
        self.assertNotIn('"player_key"', content)
        self.assertNotIn('"player_state"', content)
        for identity in self.identities:
            for form in (identity.lower(), identity.lower().replace("-", "")):
                # Do not include the private fragment in a failure message.
                self.assertFalse(any(form[index:index + 8] in content for index in range(len(form) - 7)),
                                 "account fragment found in golden files")

    def test_sql_contract_edges(self):
        with duckdb.connect() as con:
            con.execute("""
                CREATE TABLE ranking_inputs_all (
                    match_id VARCHAR, player_key VARCHAR, label VARCHAR, match_caution BOOLEAN, flagged BOOLEAN,
                    group_id VARCHAR, metric_id VARCHAR, value DOUBLE, n INTEGER, min_n INTEGER, better VARCHAR,
                    peer_n INTEGER, peer_median DOUBLE, family VARCHAR, catalog_role VARCHAR, role VARCHAR,
                    weight DOUBLE, scale DOUBLE
                );
                CREATE TABLE ranking_events_all (
                    match_id VARCHAR, player_key VARCHAR, family VARCHAR, round_number INTEGER, time_ms BIGINT,
                    event_type VARCHAR, other_player BIGINT, value DOUBLE
                );
            """)
            data = []

            def add(metric, family, values, *, samples=None, minimum=8, scale=10, better="lower",
                    weight=1, flagged=False, caution=False, player="test-player", peers=3):
                for index, value in enumerate(values):
                    data.append((f"sample-{index}", player, "Test Agent", caution, flagged,
                                 metric.split(".")[0], metric, value, samples[index] if samples else 8,
                                 minimum, better, peers, 40, family, "rank", "rank", weight, scale))

            # Below-threshold individual matches become eligible after pooling; strict gap > 0.
            add("duels.no_return_fire_pct", "awareness", [60, 40, 50], samples=[2, 3, 3])
            add("positioning.isolated_death_pct", "position", [50])  # exactly s = 0.5
            add("aim.first_bullet_pct.rifle", "first_shot", [80], minimum=20,
                samples=[20], scale=20, better="higher", weight=0.8)
            add("aim.crosshair_angle", "crosshair", [100], flagged=True, weight=0.8)
            add("trigger.long_spray_pct", "spray", [100], peers=2, weight=0.6)
            add("duels.ttk_ms", "gunfight", [None], samples=[0], weight=0.6)
            add("economy.desync_pct", "economy", [100], caution=True, weight=0.4, player="only-caution")
            con.executemany("INSERT INTO ranking_inputs_all VALUES (" + ",".join(["?"] * 18) + ")", data)
            con.execute("ALTER TABLE ranking_inputs_all ADD COLUMN player_state BIGINT DEFAULT 1")
            rank.evaluate(con, "combined")
            scores = {row["family"]: row for row in records(con, "SELECT * FROM problem_scores")}
            awareness = scores["awareness"]
            self.assertTrue(awareness["eligible"])
            self.assertEqual(awareness["n_total"], 8)
            self.assertEqual(awareness["matches"], 3)
            self.assertAlmostEqual(awareness["value"], 48.75)
            self.assertAlmostEqual(awareness["s"], 0.4375)
            self.assertAlmostEqual(awareness["recurrence"], 2 / 3)
            self.assertAlmostEqual(awareness["severity"], 0.4375 * 5 / 6)
            self.assertAlmostEqual(scores["position"]["s"], 0.5)
            self.assertFalse(scores["crosshair"]["eligible"])
            self.assertFalse(scores["spray"]["eligible"])
            self.assertFalse(scores["gunfight"]["eligible"])
            self.assertEqual(con.execute("SELECT family, kind, rank FROM ranked_problems ORDER BY kind, rank").fetchall(),
                             [("position", "problem", 1), ("first_shot", "strength", 1), ("awareness", "weak", 2)])
            self.assertEqual(rank.redacted(con, "only-caution")["players"]["me"],
                             {"ranked": [], "examples": [], "excluded_match_ids": ["sample-0"]})
            # A flagged player's match can still be shown, with aim/trigger scores suppressed.
            con.execute("DELETE FROM ranking_inputs_all WHERE match_id <> 'sample-0'")
            rank.evaluate(con, "match")
            self.assertFalse(con.execute("SELECT eligible FROM problem_scores WHERE family = 'crosshair'").fetchone()[0])

            # Exact strength boundaries, deterministic ties, eligibility and problem precedence.
            con.execute("DELETE FROM ranking_inputs_all")
            data.clear()
            for player, worst_value in (("below-gate", 44.999), ("at-gate", 45),
                                        ("above-gate", 45.001), ("problem-first", 50)):
                add("duels.best", "gunfight", [30], player=player)
                add("duels.worst", "gunfight", [worst_value], player=player)
            add("duels.best", "gunfight", [30.001], player="above-best-boundary")
            # Best is chosen by s even when weight gives it a higher severity than another negative metric.
            add("duels.b", "gunfight", [20], player="ties", weight=0.2)
            add("duels.a", "gunfight", [20], player="ties", weight=0.2)
            add("duels.c", "gunfight", [25], player="ties")
            add("duels.d", "gunfight", [25], player="ties")
            add("duels.zero", "gunfight", [40], player="ties")
            add("duels.positive", "gunfight", [42], player="ties")
            add("duels.ineligible", "gunfight", [0], player="ties", peers=2)
            # A worst-severity tie also uses metric_id.
            add("duels.b", "gunfight", [45], player="worst-tie")
            add("duels.a", "gunfight", [45], player="worst-tie")
            add("duels.best", "gunfight", [20], player="worst-tie")
            con.executemany("INSERT INTO ranking_inputs_all VALUES (" + ",".join(["?"] * 19) + ")",
                            [row + (1,) for row in data])
            for scope in ("match", "combined"):
                rank.evaluate(con, scope)
                families = {row["player_key"]: row for row in records(con, "SELECT * FROM _ranking_families")}
                for player, kind, metric in (("below-gate", "strength", "duels.best"),
                                             ("at-gate", "weak", "duels.worst"),
                                             ("above-gate", "weak", "duels.worst"),
                                             ("problem-first", "problem", "duels.worst"),
                                             ("above-best-boundary", None, "duels.best"),
                                             ("ties", "strength", "duels.a"),
                                             ("worst-tie", "weak", "duels.a")):
                    with self.subTest(scope=scope, scenario=player):
                        self.assertEqual(families[player]["kind"], kind)
                        self.assertEqual(families[player]["metric_id"], metric)
                self.assertEqual([row["metric_id"] for row in families["ties"]["supporting"]],
                                 ["duels.b", "duels.c", "duels.d"])
                self.assertEqual([row["metric_id"] for row in families["worst-tie"]["supporting"]], ["duels.b"])


if __name__ == "__main__":
    unittest.main()
