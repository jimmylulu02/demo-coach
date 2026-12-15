"""Contract 2.1 offline checks (TEAM_ASSESSMENT part 5, TA-5 phase 1): schemas, requests, vectors, carry-overs.

Phase 1 staged 2.1 next to the frozen 2.0 files (examples-2.1/, eval-2.1/); phase 3 made the live schemas 2.1
(llm/coach/*.schema.json, the App embeds them). Needs no local export, network or key: everything runs on committed files.

Carry-over tests (TA-5 brief), each fails when its change is reverted:
  (c) test_guard_* : the 2.1 eval inputs were rebuilt with the TA-1 entry-after-plant guard;
  (d) test_paired_references_* and the pair_* vectors: the 2.1 (match, round) pair rule (LLM_DESIGN 7.8);
  (e) test_transport_limit_matches_rust: MAX_TRANSPORT_BYTES equals Rust transport.rs MAX_TRANSPORT.
  (a) lives in tests/test_teamwork_texts.py (no "道具" in principles / drills).
"""
import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COACH = ROOT / "llm" / "coach"
sys.path.insert(0, str(COACH))
sys.path.insert(0, str(ROOT / "llm"))
sys.path.insert(0, str(ROOT / "research" / "ai2"))
import check_vectors  # noqa: E402
import coach_schemas  # noqa: E402
import reference  # noqa: E402
from coach import assessment  # noqa: E402

INPUTS_21 = sorted((COACH / "eval-2.1" / "inputs").glob("*.input.json"))
EXAMPLES_21 = sorted((COACH / "examples-2.1").glob("*.input.json"))
REFERENCES_21 = sorted((COACH / "eval-2.1" / "reference").glob("*.json"))
TRANSPORT_RS = ROOT / "app" / "src-tauri" / "src" / "coach" / "transport.rs"

# Keys that would carry a position, an identity or engine time (7.3 plus TA-5: no coordinates in requests).
POSITION_KEYS = {"x", "y", "z", "pos", "position", "positions", "loc", "location", "coord", "coords", "xy", "xyz",
                 "angle", "yaw", "pitch", "track", "path", "points", "spot", "spots"}
FORBIDDEN_KEYS = POSITION_KEYS | {"subject", "puuid", "account", "match_id", "player_state", "net_guid",
                                  "actor_net_guid", "time_ms", "tick", "timestamp", "file", "replay"}
# Rounds the TA-1 guard empties (entry later than the raw round_tactics.plant_ms): (match alias, round).
GUARDED = {
    "03-nofocus-zh": {("M1", 12)},   # 9cf73d54
    "04-afk-zh": {("M1", 3)},        # 1c6279a5
    "06-three-en": {("M3", 3)},      # 1c6279a5
    "08-five-zh": {("M5", 12)},      # 9cf73d54
    "10-pooled-zh": {("M1", 12), ("M2", 3)},
}


def load(path):
    return reference.load_json(path.read_text(encoding="utf-8"))


def keys_of(value):
    if isinstance(value, dict):
        for k, v in value.items():
            yield k
            yield from keys_of(v)
    elif isinstance(value, list):
        for v in value:
            yield from keys_of(v)


def numbers_of(value, path=()):
    if isinstance(value, dict):
        for k, v in value.items():
            yield from numbers_of(v, path + (k,))
    elif isinstance(value, list):
        for v in value:
            yield from numbers_of(v, path)
    elif isinstance(value, (int, float)) and not isinstance(value, bool):
        yield path, value


def schema_property_names(node):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "properties":
                yield from v
            yield from schema_property_names(v)
    elif isinstance(node, list):
        for v in node:
            yield from schema_property_names(v)


def expected_verdicts(req):
    """5.2 `verdicts` recomputed here from the 7.4 tuple verdicts and the 7.5 unit rule, independently of
    reference.verdict_rows: per principle (catalog order) and match, every judged fact key's not_done rounds, and its
    done rounds inside a round where no judged key is not_done and at least one is done."""
    rows = []
    for p in req["catalog"]:
        keys = []
        for f in p["facts"]:
            if f["polarity"] != "context" and f["key"] not in keys:
                keys.append(f["key"])
        for m in req["matches"]:
            rounds = [None] if p["min_evidence"]["unit"] == "matches" else sorted(m["rounds"], key=lambda r: r["r"])
            nd, dn = {}, {}
            for rnd in rounds:
                votes = {k: reference.verdict(p, m, rnd, k) for k in keys if reference.judgeable(p, m, rnd, k)}
                number = None if rnd is None else rnd["r"]
                unit_done = "not_done" not in votes.values() and "done" in votes.values()
                for k in keys:
                    if votes.get(k) == "not_done":
                        nd.setdefault(k, []).append(number)
                    elif votes.get(k) == "done" and unit_done:
                        dn.setdefault(k, []).append(number)
            row = {"principle": p["id"], "scope": m["match"]}
            if nd:
                row["not_done"] = {k: nd[k] for k in keys if k in nd}
            if dn:
                row["done"] = {k: dn[k] for k in keys if k in dn}
            rows.append(row)
    return rows


class Contract21SchemaTest(unittest.TestCase):
    def test_schemas_equal_generator(self):
        for contract, folder in (("2.1", coach_schemas.TARGET), ("2.0", coach_schemas.FROZEN_2_0)):
            for name, schema in (("input", coach_schemas.input_schema(contract)),
                                 ("output", coach_schemas.output_schema(contract))):
                with self.subTest(contract=contract, name=name):
                    body = json.dumps(schema, ensure_ascii=False, indent=2) + "\n"
                    self.assertEqual((folder / f"{name}.schema.json").read_text(encoding="utf-8"), body)

    def test_output_schema_fits_every_provider(self):
        # 7.11: strict mode needs every key required and no extra keys; no conditionals or bounds anywhere.
        schema = reference.schema("output", "2.1")

        def walk(node):
            self.assertFalse({"if", "then", "else", "contains", "minItems", "maxItems", "maxLength"} & set(node))
            if "properties" in node:
                self.assertEqual(set(node["required"]), set(node["properties"]))
                self.assertIs(node["additionalProperties"], False)
                for child in node["properties"].values():
                    walk(child)
            if "items" in node:
                walk(node["items"])
        walk(schema)
        for d in schema["$defs"].values():
            walk(d)

    def test_output_schema_shape(self):
        """5.1: a strength has no replay; an issue has steps, why and fix_you; 2.0's fix_team is gone."""
        props = reference.schema("output", "2.1")["properties"]
        issue = set(props["issues"]["items"]["properties"])
        strength = set(props["strengths"]["items"]["properties"])
        self.assertEqual(issue, {"principle", "title", "observed", "why", "steps", "fix_you", "evidence", "replay",
                                 "confidence"})
        self.assertEqual(strength, {"principle", "title", "observed", "why", "keep", "you", "evidence"})

    def test_input_schema_has_no_position_field(self):
        names = set(schema_property_names(reference.schema("input", "2.1")))
        self.assertFalse(FORBIDDEN_KEYS & names, sorted(FORBIDDEN_KEYS & names))
        self.assertIn("assessment", names)
        self.assertIn("verdicts", names)


class Contract21RequestTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = INPUTS_21 + EXAMPLES_21
        cls.requests = {p: load(p) for p in cls.files}
        cls.version = json.loads((ROOT / "llm" / "tactics.json").read_text(encoding="utf-8"))["catalog_version"]

    def test_ten_inputs_and_two_examples(self):
        self.assertEqual([p.name.split("-")[0] for p in INPUTS_21], [f"{i:02d}" for i in range(1, 11)])
        self.assertEqual(len(EXAMPLES_21), 2)
        # the two examples are byte-identical to the eval inputs that reuse them
        self.assertEqual((COACH / "examples-2.1" / "bb7cd1af.zh-CN.input.json").read_bytes(),
                         (COACH / "eval-2.1" / "inputs" / "01-lotus-zh.input.json").read_bytes())
        self.assertEqual((COACH / "examples-2.1" / "three.en.input.json").read_bytes(),
                         (COACH / "eval-2.1" / "inputs" / "06-three-en.input.json").read_bytes())

    def test_requests_are_closed_2_1_and_self_consistent(self):
        schema = reference.schema("input", "2.1")
        for path, req in self.requests.items():
            with self.subTest(path.name):
                reference.check_schema(req, schema)
                self.assertEqual(list(req), list(reference.REQUEST_KEYS_21))
                self.assertEqual(req["contract"], "2.1")
                self.assertEqual(req["catalog_version"], self.version)
                self.assertEqual(reference.build_aggregates(req), req["aggregates"])
                self.assertEqual(reference.assessment_rows(req), req["assessment"])
                self.assertEqual(reference.verdict_rows(req), req["verdicts"])

    def test_verdicts_match_reference(self):
        """5.11 `verdicts_match_reference`: the committed verdict lists equal an independent recomputation from
        reference.verdict / judgeable (key order and round order included), and every row equals TA-1's
        assessment.unit_evidence for that principle and match."""
        for path, req in self.requests.items():
            with self.subTest(path.name):
                want = expected_verdicts(req)
                self.assertEqual(json.dumps(req["verdicts"]), json.dumps(want))
                self.assertEqual(len(req["verdicts"]), len(req["catalog"]) * len(req["matches"]))
                catalog = {p["id"]: p for p in req["catalog"]}
                matches = {m["match"]: m for m in req["matches"]}
                for row in req["verdicts"]:
                    _, evidence = assessment.unit_evidence(catalog[row["principle"]], matches[row["scope"]])
                    self.assertEqual({k: row[k] for k in ("not_done", "done") if k in row}, evidence, row["principle"])

    def test_assessment_scopes(self):
        for path, req in self.requests.items():
            with self.subTest(path.name):
                scopes = [m["match"] for m in req["matches"]] + (["all"] if len(req["matches"]) > 1 else [])
                self.assertEqual([a["scope"] for a in req["assessment"]], scopes)

    def test_no_coordinate_like_value(self):
        """No position key anywhere, and no number that could be a map coordinate: every value is below 1000 in
        magnitude except catalog thresholds (credits, e.g. 3300). Engine coordinates are thousands of units."""
        for path, req in self.requests.items():
            with self.subTest(path.name):
                self.assertFalse(FORBIDDEN_KEYS & set(keys_of(req)), path.name)
                reference.scan_private(path.read_text(encoding="utf-8"))
                big = [(p, v) for p, v in numbers_of(req) if abs(v) >= 1000 and p[:2] != ("catalog", "thresholds")]
                self.assertEqual(big, [], path.name)

    # ---- carry-over (c): the TA-1 guard ------------------------------------------------------------------------
    def test_guard_empties_exactly_the_guarded_rounds(self):
        """01-08 equal their frozen 2.0 inputs match for match, except the guarded rounds, whose exec is null in 2.1
        and present in 2.0; nothing else in those rounds changes (left_early stays, as in Rust)."""
        for path in INPUTS_21:
            stem = path.name.removesuffix(".input.json")
            frozen = COACH / "eval" / "inputs" / path.name
            if not frozen.exists():
                continue
            with self.subTest(stem):
                new, old = self.requests[path]["matches"], load(frozen)["matches"]
                changed = set()
                self.assertEqual(len(new), len(old))
                for mn, mo in zip(new, old):
                    self.assertEqual({k: v for k, v in mn.items() if k != "rounds"},
                                     {k: v for k, v in mo.items() if k != "rounds"})
                    self.assertEqual(len(mn["rounds"]), len(mo["rounds"]))
                    for rn, ro in zip(mn["rounds"], mo["rounds"]):
                        if rn != ro:
                            changed.add((mn["match"], rn["r"]))
                            self.assertIsNone(rn["exec"])
                            self.assertIsNotNone(ro["exec"])
                            self.assertEqual(dict(rn, exec=None), dict(ro, exec=None))
                self.assertEqual(changed, GUARDED.get(stem, set()))

    def test_guard_in_pooled_case(self):
        req = self.requests[COACH / "eval-2.1" / "inputs" / "10-pooled-zh.input.json"]
        for alias, number in GUARDED["10-pooled-zh"]:
            m = next(m for m in req["matches"] if m["match"] == alias)
            self.assertIsNone(next(r for r in m["rounds"] if r["r"] == number)["exec"], (alias, number))

    # ---- 09 and 10 reference answers ---------------------------------------------------------------------------
    def test_ten_references_valid_without_repairs(self):
        # TA-5 phase 2: 01-08 rewritten to 2.1, 09 and 10 kept
        self.assertEqual([p.stem for p in REFERENCES_21], [p.name.split(".")[0] for p in INPUTS_21])
        for path in REFERENCES_21:
            with self.subTest(path.name):
                req = load(COACH / "eval-2.1" / "inputs" / f"{path.stem}.input.json")
                out, repairs, _ = reference.validate_21(req, load(path))
                self.assertEqual(repairs, [])
                self.assertEqual(out["contract"], "2.1")


class Contract21VectorTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = json.loads(check_vectors.VECTORS_21.read_text(encoding="utf-8"))
        cls.lines = []
        cls.n, cls.failed, cls.missing = check_vectors.run_21(cls.spec, log=cls.lines.append)

    def test_vectors(self):
        self.assertEqual(self.failed, 0, [l for l in self.lines if not l.startswith("ok ")])
        self.assertEqual(self.n, len(self.spec["vectors"]))

    def test_every_code_has_a_vector(self):
        self.assertEqual(self.missing, [])
        fails = {v["expected"]["code"] for v in self.spec["vectors"]
                 if "expected" in v and v["expected"]["verdict"] == "invalid"}
        repairs = {r["code"] for v in self.spec["vectors"]
                   if "expected" in v and v["expected"]["verdict"] == "valid" for r in v["expected"]["repairs"]}
        self.assertEqual(fails, set(check_vectors.FAILURES_21))
        self.assertEqual(repairs, set(check_vectors.REPAIRS_21))

    def test_listed_vectors_present(self):
        names = {v["name"] for v in self.spec["vectors"]}
        draft = json.loads((ROOT / "research" / "ai2" / "eval21" / "vectors-2.1-draft.json").read_text(encoding="utf-8"))
        self.assertLessEqual({d["id"] for d in draft["vectors"]}, names)
        for listed in ("valid_strength_sections", "valid_issues_zero_without_local_bad", "valid_match_unit_composition",
                       "valid_trend_issue", "valid_list_only_synthetic", "issues_zero_with_local_bad",
                       "repair_issue_not_local", "consistency_all_issues_not_local", "unknown_id_before_consistency",
                       "repair_next_match_to_removed_issue", "repair_evidence_polarity_dropped",
                       "repair_evidence_unknown_dropped", "evidence_polarity_dropped_round_in_text",
                       "evidence_unknown_dropped_round_in_next_match", "evidence_min_lost_after_drop",
                       "evidence_context_only_after_drop", "evidence_priority_across_issues",
                       "strength_mixed_round_rejected", "repair_replay_replaced_stable", "replay_none_left",
                       "digits_step_no_repair", "digits_paired_reference_wrong_match", "digits_summary_dropped_issue",
                       "digits_reference_estimate", "length_why", "length_step", "length_keep_missing",
                       "length_strength_observed", "repair_steps_trimmed", "privacy_repair_record", "length_no_issue",
                       "evidence_wrong_polarity", "evidence_round_not_in_request", "evidence_fact_not_in_principle",
                       "evidence_match_not_in_request", "repair_next_match_bad_index_dropped",
                       "repair_failing_strength_dropped"):
            self.assertIn(listed, names)
        pairs = [n for n in names if n.startswith("order_")]
        self.assertGreaterEqual(len(pairs), 10)
        for n in pairs:
            self.assertIn(n[:-1] + ("b" if n.endswith("a") else "a"), names)

    def test_order_pairs_are_identical(self):
        by_name = {v["name"]: v for v in self.spec["vectors"]}
        for v in self.spec["vectors"]:
            if "same_as" in v:
                with self.subTest(v["name"]):
                    self.assertIn(v["same_as"], by_name)
                    self.assertNotIn("same_as", by_name[v["same_as"]])

    # ---- AI2-7f: the two limits that sat exactly at what models write -------------------------------------------
    def test_ai2_7f_limit_boundaries(self):
        """6 observed lines and 10 en title words are valid, 7 lines and 11 words fail with length; 2.0 unchanged."""
        names = {v["name"]: v for v in self.spec["vectors"]}
        for n in ("valid_observed_six_lines", "valid_title_ten_words", "valid_strength_title_ten_words"):
            self.assertEqual(names[n]["expected"]["verdict"], "valid", n)
        for n in ("length_observed_lines", "length_title_eleven_words", "length_strength_title_eleven_words"):
            self.assertEqual(names[n]["expected"], {"verdict": "invalid", "code": "length"}, n)
        self.assertEqual(names["valid_observed_six_lines"]["patch"][0]["value"].count("\n"), 5)
        self.assertEqual(names["length_observed_lines"]["patch"][0]["value"].count("\n"), 6)
        for n, words in (("valid_title_ten_words", 10), ("length_title_eleven_words", 11),
                         ("valid_strength_title_ten_words", 10), ("length_strength_title_eleven_words", 11)):
            self.assertEqual(len(names[n]["patch"][0]["value"].split()), words, n)
        self.assertEqual(reference.OBSERVED_MAX_LINES_21, 6)
        self.assertEqual(reference.TEXT_LIMITS_21["issue.title"], (16, 10))
        self.assertEqual(reference.TEXT_LIMITS_21["strength.title"], (16, 10))
        # the frozen 2.0 validator keeps its limits
        self.assertEqual(reference.OBSERVED_MAX_LINES, 5)
        self.assertEqual(reference.TEXT_LIMITS["issue.title"], (16, 8))
        self.assertEqual(reference.TEXT_LIMITS["strength.title"], (16, 8))

    # ---- carry-over (d): 2.1 paired references ------------------------------------------------------------------
    def test_paired_reference_vectors(self):
        """Every pair form is tested twice: the cited match passes, the other match fails with digits."""
        names = {v["name"]: v for v in self.spec["vectors"]}
        zh = sorted(n for n in names if re.fullmatch(r"pair_zh_\d+_m2", n))
        en = sorted(n for n in names if re.fullmatch(r"pair_en_\d+_m3", n))
        self.assertGreaterEqual(len(zh), 8)
        self.assertGreaterEqual(len(en), 8)
        for n in zh + en + ["pair_zh_partial_list"]:
            self.assertEqual(names[n]["expected"], {"verdict": "invalid", "code": "digits"}, n)
        self.assertEqual(names["pair_only_from_dropped_tuple"]["expected"]["code"], "evidence_polarity")

    def test_paired_references_grammar(self):
        cases = {
            "M1 第 13 回合": [(1, 13)], "M1第13回合": [(1, 13)], "M1 的第 13 回合": [(1, 13)],
            "第 1 场第 13 回合": [(1, 13)], "第 1 场比赛的第 13 回合": [(1, 13)], "M1：第 13 回合": [(1, 13)],
            "M1 第 13、14 回合": [(1, 13), (1, 14)], "M2 R13": [(2, 13)], "Match 2 round 13": [(2, 13)],
            "Match 2, round 13": [(2, 13)], "round 13 of Match 2": [(2, 13)], "R13 in M2": [(2, 13)],
            "Match 2's round 13": [(2, 13)], "Match 2 rounds 13 and 14": [(2, 13), (2, 14)],
            "Ｍ２ Ｒ１３": [(2, 13)],                       # NFKC
            "Match 3’s round 13": [(3, 13)], "M1’s 第 13 回合": [(1, 13)],   # curly apostrophe (phase 1 ruling 4)
            "第 13 回合": [], "R13": [], "M2": [],                                # unpaired
            "M2 then R13": [], "M2 和第 13 回合": [],       # words between: two unpaired tokens
            "R13 and R14 of Match 2": [(2, 14)],            # the reverse form pairs the list it ends, as ruled
        }
        for text, want in cases.items():
            with self.subTest(text):
                self.assertEqual(reference.paired_references(text), want)

    def test_pair_violations_only_add(self):
        pairs = {("M1", 13)}
        self.assertEqual(reference.pair_violations("M1 第 13 回合", pairs), [])
        self.assertEqual(reference.pair_violations("M2 第 13 回合", pairs), ["pair M2 R13"])
        self.assertEqual(reference.pair_violations("第 13 回合，M2", pairs), [])


class TransportLimitTest(unittest.TestCase):
    # ---- carry-over (e) ---------------------------------------------------------------------------------------
    def test_transport_limit_matches_rust(self):
        text = TRANSPORT_RS.read_text(encoding="utf-8")
        found = re.search(r"const MAX_TRANSPORT: usize = ([0-9_ *]+);", text)
        self.assertIsNotNone(found)
        value = 1
        for factor in found.group(1).replace("_", "").split("*"):
            value *= int(factor)
        self.assertEqual(reference.MAX_TRANSPORT_BYTES, value)
        self.assertEqual(value, 32 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
