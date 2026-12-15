"""Lint test for the drill catalog (docs/LLM_DESIGN.md 6.1, handoff/P4-4c-drill-catalog.md)."""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "llm" / "drills.json"
I18N = ROOT / "i18n"

FAMILIES = ["position", "awareness", "support", "movement", "crosshair", "first_shot",
            "spray", "headshot", "recovery", "gunfight", "opening", "economy"]
TOPICS = ["utility", "teamwork", "rotation", "role"]
IN_GAME_TOOLS = {"range", "deathmatch", "custom_game", "replay_review"}
TOPIC_TOOLS = {"replay_review", "custom_game"}
EXTERNAL_TOOLS = {"aim_lab", "kovaaks"}
MECHANICAL = {"crosshair", "first_shot", "headshot", "recovery", "spray", "movement", "gunfight"}
MAX_EXTERNAL_PER_FAMILY = 4
ID_RE = re.compile(r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
HAN = re.compile(r"[一-鿿]")
TEXT_FIELDS = ["short", "title", "summary", "steps", "record"]


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


class DrillCatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalog = load(CATALOG)
        cls.drills = cls.catalog["drills"]
        cls.text = {"zh": load(I18N / "drills.zh-CN.json")["drill"],
                    "en": load(I18N / "drills.en.json")["drill"]}

    def external(self):
        return [d for d in self.drills if d["tool"] in EXTERNAL_TOOLS]

    def test_header(self):
        self.assertRegex(self.catalog["catalog_version"], DATE_RE)
        self.assertTrue(self.drills)

    def test_unique_snake_case_ids(self):
        ids = [d["drill_id"] for d in self.drills]
        self.assertEqual(len(ids), len(set(ids)), "duplicate drill_id")
        for i in ids:
            self.assertRegex(i, ID_RE)

    def test_field_shapes(self):
        keys = {"drill_id", "tool", "kind", "name", "families", "minutes", "cost", "source", "verified", "in_app_checked"}
        for d in self.drills:
            self.assertEqual(set(d), keys, d["drill_id"])
            self.assertIn(d["tool"], IN_GAME_TOOLS | EXTERNAL_TOOLS, d["drill_id"])
            self.assertIn(d["kind"], {"drill", "task", "playlist"}, d["drill_id"])
            self.assertIn(d["cost"], {"free", "paid"}, d["drill_id"])
            self.assertTrue(d["families"], d["drill_id"])
            self.assertEqual(len(d["families"]), len(set(d["families"])), d["drill_id"])
            for f in d["families"]:
                self.assertIn(f, FAMILIES + TOPICS, f"{d['drill_id']}: {f}")

    def test_source_and_verified_on_every_entry(self):
        for d in self.drills:
            self.assertIsInstance(d["source"], str, d["drill_id"])
            self.assertTrue(d["source"].strip(), d["drill_id"])
            self.assertRegex(d["verified"], DATE_RE, d["drill_id"])

    def test_minutes_bounds(self):
        for d in self.drills:
            self.assertIsInstance(d["minutes"], int, d["drill_id"])
            self.assertTrue(3 <= d["minutes"] <= 25, f"{d['drill_id']}: {d['minutes']}")

    def test_in_game_entries(self):
        for d in self.drills:
            if d["tool"] in IN_GAME_TOOLS:
                self.assertEqual(d["kind"], "drill", d["drill_id"])
                self.assertIsNone(d["name"], d["drill_id"])
                self.assertEqual(d["cost"], "free", d["drill_id"])
                self.assertIsNone(d["in_app_checked"], d["drill_id"])

    def test_every_family_has_an_in_game_drill(self):
        for fam in FAMILIES:
            hits = [d for d in self.drills if fam in d["families"] and d["tool"] in IN_GAME_TOOLS]
            self.assertTrue(hits, f"no in-game drill for {fam}")

    def test_every_topic_has_a_replay_or_custom_game_drill(self):
        for topic in TOPICS:
            hits = [d for d in self.drills if topic in d["families"] and d["tool"] in TOPIC_TOOLS]
            self.assertTrue(hits, f"no replay_review / custom_game drill for {topic}")
            # topics never get an aim trainer
            self.assertFalse([d for d in self.external() if topic in d["families"]], topic)

    def test_one_or_two_in_game_drills_per_family(self):
        for fam in FAMILIES + TOPICS:
            n = len([d for d in self.drills if fam in d["families"] and d["tool"] in IN_GAME_TOOLS])
            self.assertTrue(1 <= n <= 2, f"{fam}: {n} in-game drills")

    def test_external_entries_complete(self):
        for d in self.external():
            self.assertIn(d["kind"], {"task", "playlist"}, d["drill_id"])
            self.assertTrue(d["name"] and d["name"].strip(), d["drill_id"])
            self.assertEqual(d["name"], d["name"].strip(), d["drill_id"])
            self.assertTrue(d["source"].startswith("https://"), d["drill_id"])
            self.assertIsNone(d["in_app_checked"], f"{d['drill_id']}: in_app_checked is filled in by step AIM-V")

    def test_external_default_catalog_rules(self):
        for d in self.external():
            self.assertEqual(d["tool"], "aim_lab", f"{d['drill_id']}: only Aimlabs in the default catalog")
            self.assertEqual(d["cost"], "free", d["drill_id"])
            self.assertIn("aimlabs.com", d["source"], d["drill_id"])
            for f in d["families"]:
                self.assertIn(f, MECHANICAL, f"{d['drill_id']}: external trainer for {f}")

    def test_external_names_are_unique_and_not_excluded(self):
        names = [d["name"] for d in self.external()]
        self.assertEqual(len(names), len(set(names)))
        for banned in ("Skirmish", "Ascension", "GG VALORANT Small Flicks"):
            for n in names:
                self.assertNotIn(banned, n)

    def test_external_cap_per_family(self):
        for fam in FAMILIES:
            n = len([d for d in self.external() if fam in d["families"]])
            self.assertLessEqual(n, MAX_EXTERNAL_PER_FAMILY, fam)

    def test_no_paid_entry_is_a_familys_only_option(self):
        for fam in FAMILIES + TOPICS:
            options = [d for d in self.drills if fam in d["families"]]
            if any(d["cost"] == "paid" for d in options):
                self.assertTrue(any(d["cost"] == "free" for d in options), fam)

    def test_i18n_keys_match_catalog_and_each_other(self):
        ids = {d["drill_id"] for d in self.drills}
        for lang, texts in self.text.items():
            self.assertEqual(set(texts), ids, f"{lang}: ids differ from catalog")
        for i in ids:
            self.assertEqual(set(self.text["zh"][i]), set(self.text["en"][i]), f"key sets differ for {i}")
            self.assertEqual(len(self.text["zh"][i]["steps"]), len(self.text["en"][i]["steps"]), f"step count differs for {i}")

    def test_text_fields(self):
        external_ids = {d["drill_id"] for d in self.external()}
        for lang, texts in self.text.items():
            for i, t in texts.items():
                expected = set(TEXT_FIELDS) | ({"where"} if i in external_ids else set())
                self.assertEqual(set(t), expected, f"{lang} {i}")
                for key in ("short", "title", "summary", "record") + (("where",) if i in external_ids else ()):
                    self.assertIsInstance(t[key], str)
                    self.assertTrue(t[key].strip(), f"{lang} {i}.{key}")
                self.assertIsInstance(t["steps"], list)
                self.assertTrue(1 <= len(t["steps"]) <= 4, f"{lang} {i}: {len(t['steps'])} steps")
                for s in t["steps"]:
                    self.assertTrue(s.strip(), f"{lang} {i} empty step")

    def test_short_labels(self):
        for i, t in self.text["zh"].items():
            self.assertLessEqual(len(t["short"]), 8, f"zh {i}.short")
        for i, t in self.text["en"].items():
            self.assertLessEqual(len(t["short"].split()), 3, f"en {i}.short")
        for lang, texts in self.text.items():
            shorts = [t["short"] for t in texts.values()]
            self.assertEqual(len(shorts), len(set(shorts)), f"{lang}: duplicate short labels")

    def test_summary_is_one_sentence(self):
        for lang, texts in self.text.items():
            for i, t in texts.items():
                body = t["summary"].rstrip("。.")
                self.assertNotRegex(body, r"[。.]\s*[A-Z一-鿿]", f"{lang} {i}: summary has two sentences")

    def test_external_names_shown_verbatim_and_untranslated(self):
        for d in self.external():
            for lang, texts in self.text.items():
                self.assertIn(d["name"], texts[d["drill_id"]]["title"], f"{lang} {d['drill_id']}")
        # the zh text outside the exact name is Chinese, the en text has no Chinese characters
        for texts in (self.text["en"],):
            for i, t in texts.items():
                blob = json.dumps(t, ensure_ascii=False)
                self.assertIsNone(HAN.search(blob), f"en {i} contains Chinese")

    def test_zh_texts_are_chinese(self):
        for i, t in self.text["zh"].items():
            for key in ("title", "summary", "record"):
                self.assertRegex(t[key], HAN, f"zh {i}.{key}")
            for s in t["steps"]:
                self.assertRegex(s, HAN, f"zh {i} step")

    def test_no_forbidden_advice(self):
        # no sensitivity / hardware advice, no promised results, no lineups
        banned_zh = ["灵敏度", "DPI", "鼠标垫", "显示器", "保证", "一定会", "必定", "提升段位", "上分", "点位", "架点位置", "站位图"]
        banned_en = ["sensitivity", "dpi", "mousepad", "mouse pad", "monitor", "guarantee", "rank up", "rank gain", "lineup", "line-up"]
        for i, t in self.text["zh"].items():
            blob = json.dumps(t, ensure_ascii=False)
            for w in banned_zh:
                self.assertNotIn(w, blob, f"zh {i}: {w}")
        for i, t in self.text["en"].items():
            blob = json.dumps(t, ensure_ascii=False).lower()
            for w in banned_en:
                self.assertNotIn(w, blob, f"en {i}: {w}")


if __name__ == "__main__":
    unittest.main()
