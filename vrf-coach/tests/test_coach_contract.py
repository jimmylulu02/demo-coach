"""Contract 2.0 offline checks (docs/LLM_DESIGN.md section 7): schemas, examples, vectors, fact-key mapping.

Contract 2.0 is frozen by TA-5 (test_coach_freeze.py): these run the frozen 2.0 files with the frozen 2.0 validator.

Needs no local export, network or key: everything runs on committed files.
"""
import importlib.util
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COACH = ROOT / "llm" / "coach"
sys.path.insert(0, str(COACH))
sys.path.insert(0, str(ROOT / "research" / "ai2"))
import check_vectors  # noqa: E402
import coach_schemas  # noqa: E402
import reference  # noqa: E402

FORBIDDEN_KEYS = {"x", "y", "z", "subject", "puuid", "account", "match_id", "player_state", "net_guid",
                  "actor_net_guid", "time_ms", "tick", "timestamp", "file", "replay"}


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def keys_of(value):
    if isinstance(value, dict):
        for k, v in value.items():
            yield k
            yield from keys_of(v)
    elif isinstance(value, list):
        for v in value:
            yield from keys_of(v)


class CoachContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = json.loads(check_vectors.VECTORS.read_text(encoding="utf-8"))
        cls.requests = check_vectors.check_requests(cls.spec, log=lambda *_: None)
        cls.catalog = json.loads((ROOT / "llm" / "tactics.json").read_text(encoding="utf-8"))

    def test_schemas_equal_generator(self):
        # The frozen 2.0 copies (llm/coach/v2.0/); 2.1 is checked in test_coach_contract21.py.
        for name, schema in (("input", coach_schemas.input_schema("2.0")), ("output", coach_schemas.output_schema("2.0"))):
            body = json.dumps(schema, ensure_ascii=False, indent=2) + "\n"
            self.assertEqual((COACH / "v2.0" / f"{name}.schema.json").read_text(encoding="utf-8"), body, name)

    def test_output_schema_fits_every_provider(self):
        # 7.11: strict mode needs every key required and no extra keys; no conditionals or bounds anywhere.
        schema = reference.schema("output")
        def walk(node):
            self.assertFalse({"if", "then", "else", "contains"} & set(node))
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

    def test_vectors(self):
        for v in self.spec["vectors"]:
            with self.subTest(v["name"]):
                self.assertEqual(check_vectors.run_vector(v, self.requests, self.spec["outputs"]), v["expected"])

    def test_every_code_has_a_vector(self):
        fails = {v["expected"]["code"] for v in self.spec["vectors"] if v["expected"]["verdict"] == "invalid"}
        repairs = {c for v in self.spec["vectors"] if v["expected"]["verdict"] == "valid" for c in v["expected"]["repairs"]}
        self.assertEqual(fails, set(check_vectors.FAILURES))
        self.assertEqual(repairs, set(check_vectors.REPAIRS))

    def test_every_catalog_fact_is_mapped(self):
        mapped = set(reference.ROUND_KEYS) | set(reference.MATCH_KEYS)
        for p in self.catalog["principles"]:
            for f in p["facts"]:
                self.assertIn(f["key"], mapped, p["id"])
                for c in f.get("only_if", []):
                    self.assertIn(c["key"], mapped, p["id"])
                for leaf in reference.leaves(f.get("when") or {}):
                    if leaf.get("op") == "contains_value_of":
                        self.assertIn(leaf["value"], mapped, p["id"])
            for t in p["thresholds"]:
                self.assertTrue(t["fact"] is None or t["fact"] in mapped, p["id"])
        lint = load_module(ROOT / "tests" / "test_tactics_catalog.py", "tactics_catalog_lint")
        self.assertEqual(lint.ALLOWED_FACTS, mapped)

    def test_examples_carry_no_private_shapes(self):
        for name, rel in self.spec["requests"].items():
            text = (COACH / rel).read_text(encoding="utf-8")
            reference.scan_private(text)  # full UUID patterns; real accounts are scanned locally (7.15)
            self.assertFalse(FORBIDDEN_KEYS & set(keys_of(json.loads(text))), rel)


if __name__ == "__main__":
    unittest.main()
