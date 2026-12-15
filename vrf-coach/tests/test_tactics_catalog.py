"""Lint test for the tactics principle catalog (research/ai2/AI2-design.md section 2, handoff/AI2-2-tactics-catalog.md)."""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG = ROOT / "llm" / "tactics.json"
I18N = ROOT / "i18n"

# Fact keys of AI2-design 3.2 / 4.2 (produced by AI2-1 under these names), plus the
# accepted facts of 3.1 that the 2.2 table cites (economy.desync, death_context.nearest_teammate_m).
# Kept equal to the request mapping of LLM_DESIGN 7.3 (llm/coach/reference.py ROUND_KEYS + MATCH_KEYS).
ALLOWED_FACTS = {
    "exec.site", "exec.class", "exec.fake_site", "exec.kinds", "exec.util_players",
    "entry.first", "entry.who", "entry.role", "entry.clock", "entrants",
    "entry.support_s", "entry.support_last_s", "entry.support_kinds", "entry.support_by",
    "entry.dry", "entry.self_only", "entry.flash_for", "entry.self_flash",
    "entry.second_s", "entry.mate_m", "entry.died_s", "entry.traded_3s", "entry.traded_5s", "entry.kill",
    "round.deaths_traded",
    "plant.site", "plant.post_util",
    "def.at15", "def.empty15", "def.on_site", "def.util", "def.left_early",
    "retake.alive", "retake.arrivals", "retake.anchors", "retake.util_before", "retake.first_alone", "retake.defused",
    "buy.label", "economy.desync",
    "comp.us", "comp.them",
    "death_context.nearest_teammate_m",
}
TOPICS = {"execute", "entry", "trade", "post_plant", "defense_setup", "rotation", "retake", "economy", "composition"}
SCOPES = {"pro", "high_rank", "both"}
SIDES = {"attack", "defense"}
ROLES = {"duelist", "initiator", "controller", "sentinel"}
POLARITIES = {"not_done", "done", "context"}
SOURCE_KINDS = {"pro_data", "pro_coach", "coaching_guide", "game_rule", "definition"}
THRESHOLD_KINDS = {"definition", "game_rule", "measured", "coaching_rule_of_thumb"}
CONFIDENCE = {"medium", "low"}
SOURCE_KEYS = {"url", "title", "author_or_site", "date", "date_note", "kind", "checked_on", "what_it_supports"}
ENTRY_KEYS = {"id", "topic", "scope", "applies", "facts", "thresholds", "confidence", "sources", "patch_range", "min_evidence"}
THRESHOLD_KEYS = {"id", "value", "unit", "kind", "source", "fact"}
BANNED_HOSTS = ("reddit.com", "scribd.com")
ID_RE = re.compile(r"^[a-z][a-z0-9]*(_[a-z0-9]+)*$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
VERSION_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\.\d+$")
PATCH_RE = re.compile(r"^\d+\.\d+$")
URL_RE = re.compile(r"https?://|www\.|\.(com|gg|org|net)\b", re.I)
HAN = re.compile(r"[一-鿿]")
NUMBER_RE = re.compile(r"\d+(?:\.\d+)?")


def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def iter_conditions(cond):
    """Yields every leaf condition of a `when` / `only_if` tree."""
    if isinstance(cond, list):
        for c in cond:
            yield from iter_conditions(c)
    elif "all" in cond or "any" in cond:
        for c in cond.get("all", []) + cond.get("any", []):
            yield from iter_conditions(c)
    else:
        yield cond


def flat_values(v):
    return v if isinstance(v, list) else [v]


class TacticsCatalogTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalog = load(CATALOG)
        cls.entries = cls.catalog["principles"]
        cls.ids = [e["id"] for e in cls.entries]
        cls.text = {"zh": load(I18N / "principles.zh-CN.json"), "en": load(I18N / "principles.en.json")}

    def test_header(self):
        c = self.catalog
        self.assertEqual(set(c), {"catalog_version", "patch_from", "source", "condition_ops", "principles", "rules"})
        self.assertRegex(c["catalog_version"], VERSION_RE)
        self.assertRegex(c["patch_from"], PATCH_RE)
        self.assertTrue(self.entries)
        self.assertTrue(c["rules"])

    def test_v1_list(self):
        # AI2-design 2.2; no map-specific principles in V1.0 (2.5)
        self.assertEqual(len(self.entries), 11)
        for e in self.entries:
            self.assertEqual(e["applies"]["maps"], "all", e["id"])

    def test_unique_snake_case_ids(self):
        self.assertEqual(len(self.ids), len(set(self.ids)))
        for i in self.ids:
            self.assertRegex(i, ID_RE)
        rule_ids = [r["id"] for r in self.catalog["rules"]]
        self.assertEqual(len(rule_ids), len(set(rule_ids)))
        for i in rule_ids:
            self.assertRegex(i, ID_RE)

    def test_field_shapes(self):
        for e in self.entries:
            i = e["id"]
            self.assertEqual(set(e), ENTRY_KEYS, i)
            self.assertIn(e["topic"], TOPICS, i)
            self.assertIn(e["scope"], SCOPES, i)
            self.assertEqual(set(e["applies"]), {"maps", "sides", "roles"}, i)
            self.assertTrue(e["applies"]["sides"] and set(e["applies"]["sides"]) <= SIDES, i)
            self.assertTrue(e["applies"]["roles"] and set(e["applies"]["roles"]) <= ROLES, i)
            self.assertIn(e["confidence"], CONFIDENCE, i)
            self.assertRegex(e["patch_range"]["from"], PATCH_RE)
            self.assertEqual(e["patch_range"]["from"], self.catalog["patch_from"], i)
            self.assertTrue(e["patch_range"]["review_by"], i)
            self.assertIn(e["min_evidence"]["unit"], {"rounds", "matches"}, i)
            self.assertIsInstance(e["min_evidence"]["n"], int)
            self.assertGreaterEqual(e["min_evidence"]["n"], 1, i)
            self.assertIsInstance(e["thresholds"], list, i)

    def test_no_high_confidence(self):
        for e in self.entries:
            self.assertNotEqual(e["confidence"], "high", e["id"])

    def check_source(self, src, where):
        self.assertEqual(set(src), SOURCE_KEYS, where)
        self.assertTrue(src["url"].startswith("https://"), where)
        for host in BANNED_HOSTS:
            self.assertNotIn(host, src["url"], where)
        self.assertTrue(src["title"].strip() and src["author_or_site"].strip(), where)
        self.assertIn(src["kind"], SOURCE_KINDS, where)
        self.assertRegex(src["checked_on"], DATE_RE, where)
        self.assertTrue(src["date"] is None or DATE_RE.match(src["date"]), where)
        if src["date"] is None:
            self.assertTrue(src["date_note"], f"{where}: undated source needs a date_note")
        self.assertTrue(src["what_it_supports"].strip(), where)

    def test_every_entry_has_checked_sources(self):
        for e in self.entries:
            self.assertTrue(e["sources"], e["id"])
            for n, src in enumerate(e["sources"]):
                self.check_source(src, f"{e['id']} source {n}")

    def test_thresholds_have_own_source_and_kind(self):
        for e in self.entries:
            for t in e["thresholds"]:
                where = f"{e['id']}.{t.get('id')}"
                self.assertEqual(set(t), THRESHOLD_KEYS, where)
                self.assertRegex(t["id"], ID_RE)
                self.assertIn(t["kind"], THRESHOLD_KINDS, where)
                self.assertIsInstance(t["source"], int, where)
                self.assertTrue(0 <= t["source"] < len(e["sources"]), where)
                src_kind = e["sources"][t["source"]]["kind"]
                # coaching numbers are rules of thumb; measured numbers only from pro data
                if src_kind == "coaching_guide":
                    self.assertEqual(t["kind"], "coaching_rule_of_thumb", where)
                if t["kind"] == "measured":
                    self.assertEqual(src_kind, "pro_data", where)
                if t["kind"] == "definition":
                    self.assertEqual(src_kind, "definition", where)
                if t["fact"] is not None:
                    self.assertIn(t["fact"], {f["key"] for f in e["facts"]}, where)

    def test_rules_block(self):
        for r in self.catalog["rules"]:
            self.assertEqual(set(r), {"id", "value", "unit", "kind", "sources", "patch_range"}, r["id"])
            self.assertIn(r["kind"], {"game_rule", "definition"}, r["id"])
            self.assertTrue(r["sources"], r["id"])
            for v in flat_values(r["value"]):
                self.assertIsInstance(v, (int, float), r["id"])
            for n, src in enumerate(r["sources"]):
                self.check_source(src, f"rule {r['id']} source {n}")
                self.assertEqual(src["kind"], r["kind"], r["id"])

    def test_threshold_values_match_rules(self):
        rules = {r["id"]: r["value"] for r in self.catalog["rules"]}
        for e in self.entries:
            for t in e["thresholds"]:
                if t["kind"] in ("game_rule", "definition") and t["id"] in rules:
                    self.assertEqual(t["value"], rules[t["id"]], f"{e['id']}.{t['id']}")

    def test_fact_keys_and_polarity(self):
        ops = set(self.catalog["condition_ops"])
        for e in self.entries:
            for f in e["facts"]:
                where = f"{e['id']} {f.get('key')}"
                self.assertLessEqual(set(f), {"key", "polarity", "when", "only_if"}, where)
                self.assertIn(f["key"], ALLOWED_FACTS, where)
                self.assertIn(f["polarity"], POLARITIES, where)
                if f["polarity"] == "context":
                    self.assertNotIn("when", f, f"{where}: context facts are never judged")
                else:
                    self.assertIn("when", f, f"{where}: judged facts need a condition")
                for leaf in iter_conditions([f.get("when", {"op": "present"})] + f.get("only_if", [])):
                    self.assertIn(leaf["op"], ops, where)
                    if "key" in leaf:
                        self.assertIn(leaf["key"], ALLOWED_FACTS, where)
                    if leaf["op"] == "contains_value_of":
                        self.assertIn(leaf["value"], ALLOWED_FACTS, where)

    def test_every_principle_has_a_not_done_fact(self):
        for e in self.entries:
            self.assertTrue([f for f in e["facts"] if f["polarity"] == "not_done"], e["id"])

    def test_i18n_keys_match_catalog_and_each_other(self):
        zh, en = self.text["zh"], self.text["en"]
        self.assertEqual(set(zh), set(en))
        self.assertEqual(set(zh["principle"]), set(self.ids))
        self.assertEqual(set(en["principle"]), set(self.ids))
        for i in self.ids:
            self.assertEqual(set(zh["principle"][i]), set(en["principle"][i]), i)
            self.assertLessEqual(set(zh["principle"][i]), {"short", "text", "solo_queue_note"}, i)
            self.assertTrue({"short", "text"} <= set(zh["principle"][i]), i)
        for group, keys in (("source_kind", SOURCE_KINDS), ("threshold_kind", THRESHOLD_KINDS),
                            ("topic", TOPICS), ("confidence", CONFIDENCE)):
            self.assertEqual(set(zh[group]), keys, group)
            self.assertEqual(set(en[group]), keys, group)
        self.assertEqual(zh["source_kind"]["coaching_guide"], "教练常用的经验值")
        self.assertEqual(zh["source_kind"]["pro_data"], "职业比赛数据")
        self.assertEqual(zh["source_kind"]["pro_coach"], "职业教练")
        self.assertEqual(zh["source_kind"]["game_rule"], "游戏规则")

    def test_text_lengths_and_language(self):
        for i in self.ids:
            z, e = self.text["zh"]["principle"][i], self.text["en"]["principle"][i]
            for key, val in z.items():
                self.assertRegex(val, HAN, f"zh {i}.{key}")
            for key, val in e.items():
                self.assertIsNone(HAN.search(val), f"en {i}.{key}")
            self.assertLessEqual(len(z["short"]), 10, i)
            self.assertLessEqual(len(e["short"].split()), 5, i)
            # one or two sentences
            self.assertLessEqual(len(re.findall(r"[。！？]", z["text"])), 2, f"zh {i}")
            self.assertLessEqual(len(re.findall(r"[.!?](?:\s|$)", e["text"])), 2, f"en {i}")

    def test_no_urls_in_texts(self):
        for lang, t in self.text.items():
            blob = json.dumps(t, ensure_ascii=False)
            self.assertIsNone(URL_RE.search(blob), lang)

    def test_numbers_in_texts_come_from_the_entry(self):
        # same idea as the model's digit rule (AI2-design 4.4): every number in a text is a threshold of that entry
        for e in self.entries:
            allowed = {str(v) for t in e["thresholds"] for v in flat_values(t["value"])}
            for lang in self.text:
                for key, val in self.text[lang]["principle"][e["id"]].items():
                    for num in NUMBER_RE.findall(val):
                        self.assertIn(num, allowed, f"{lang} {e['id']}.{key}: {num}")

    def test_pro_average_only_with_pro_data(self):
        for e in self.entries:
            has_pro_data = any(s["kind"] == "pro_data" for s in e["sources"])
            if has_pro_data:
                continue
            for key, val in self.text["zh"]["principle"][e["id"]].items():
                for w in ("职业选手平均", "职业平均", "职业比赛", "职业选手"):
                    self.assertNotIn(w, val, f"zh {e['id']}.{key}")
            for key, val in self.text["en"]["principle"][e["id"]].items():
                for w in ("pro average", "pros average", "pro level", "pro player", "pro team"):
                    self.assertNotIn(w, val.lower(), f"en {e['id']}.{key}")

    def test_no_forbidden_claims(self):
        banned_zh = ["保证", "一定会", "必定", "上分", "胜率提高", "多赢"]
        banned_en = ["guarantee", "rank up", "win rate", "you will win"]
        for i in self.ids:
            blob = json.dumps(self.text["zh"]["principle"][i], ensure_ascii=False)
            for w in banned_zh:
                self.assertNotIn(w, blob, f"zh {i}: {w}")
            blob = json.dumps(self.text["en"]["principle"][i], ensure_ascii=False).lower()
            for w in banned_en:
                self.assertNotIn(w, blob, f"en {i}: {w}")


    def test_us_spelling(self):
        # Contract 2.0 (LLM_DESIGN 7) uses US spelling in ids and English text: defense, not defence.
        for path in (CATALOG, I18N / "principles.en.json"):
            self.assertNotIn("defence", path.read_text(encoding="utf-8").lower(), path.name)


if __name__ == "__main__":
    unittest.main()
