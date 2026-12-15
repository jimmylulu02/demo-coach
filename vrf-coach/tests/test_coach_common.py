"""Offline regression tests for the coach contract's shared validators."""
import sys
import unittest
from pathlib import Path

LLM = Path(__file__).resolve().parents[1] / "llm"
COACH = LLM / "coach"
sys.path.insert(0, str(LLM))
from coach.common import check_schema, load_json, scan_private  # noqa: E402


def fixture(path):
    return load_json((COACH / path).read_text(encoding="utf-8"))


class CoachCommonTest(unittest.TestCase):
    def test_uuid_and_any_fragment_privacy(self):
        identity = "01234567-89ab-cdef-0123-456789abcdef"
        with self.assertRaisesRegex(ValueError, "^uuid_not_allowed$"):
            scan_private(identity.upper())
        for form in (identity, identity.replace("-", "")):
            for start in range(len(form) - 7):
                with self.subTest(compact="-" not in form, start=start):
                    with self.assertRaisesRegex(ValueError, "^account_fragment$"):
                        scan_private("value " + form[start:start + 8].upper(), [identity])

    def test_json_duplicates_nan_and_fences(self):
        for body, message in (
            ('{"x":1,"x":2}', "^duplicate_json_key$"),
            ('{"x":NaN}', "^nonfinite_json$"),
            ('```json\n{}\n```', "^Expecting value"),
        ):
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValueError, message):
                    load_json(body)

    def test_schema_keywords_fail_closed_where_data_never_reaches(self):
        zh = fixture("examples/bb7cd1af.zh-CN.input.json")
        en = fixture("examples/three.en.input.json")
        bad_keyword = {"unknown_review_keyword": True}
        for branch, value in (("then", en), ("else", zh)):
            schema = fixture("v2.0/input.schema.json")
            schema["if"] = {"properties": {"language": {"const": zh["language"]}}}
            schema[branch] = bad_keyword
            with self.subTest(branch=branch):
                with self.assertRaisesRegex(ValueError, "^unsupported_schema_keyword$"):
                    check_schema(value, schema)

        self.assertEqual(zh["matches"][0]["flags"], [])
        for field, change in (
            ("items", {"items": bad_keyword}),
            ("contains", {"contains": bad_keyword}),
            ("additionalProperties", {"additionalProperties": {}}),
            ("$ref", {"$ref": "#/$defs/missing"}),
        ):
            schema = fixture("v2.0/input.schema.json")
            match = schema["properties"]["matches"]["items"]
            match["properties"]["flags"].update(change)
            with self.subTest(field=field):
                with self.assertRaisesRegex(ValueError, "^unsupported_schema_keyword$"):
                    check_schema(zh, schema)

        output_schema = fixture("v2.0/output.schema.json")
        output_schema["$defs"]["evidence"].update(bad_keyword)
        with self.assertRaisesRegex(ValueError, "^unsupported_schema_keyword$"):
            check_schema({}, output_schema)
        check_schema(zh, fixture("v2.0/input.schema.json"))
        check_schema(en, fixture("v2.0/input.schema.json"))

    def test_schema_property_names_and_literal_values_are_not_keywords(self):
        schema = fixture("v2.0/input.schema.json")
        payload = fixture("examples/bb7cd1af.zh-CN.input.json")
        literal = {"anyOf": [], "not": 1}
        schema["properties"]["oneOf"] = {
            "type": "object",
            "required": [],
            "additionalProperties": False,
            "properties": {"anyOf": {"type": "array", "items": {"type": "string"}},
                           "not": {"type": "integer"}},
            "const": literal,
            "enum": [literal],
        }
        payload["oneOf"] = literal
        check_schema(payload, schema)
        with self.assertRaisesRegex(ValueError, "^schema_enum$"):
            check_schema({**payload, "oneOf": {}}, schema)
