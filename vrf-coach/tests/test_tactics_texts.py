"""Checks for the round review texts (handoff/P2-7b-tactics-texts.md)."""
import csv
import importlib.util
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
I18N = ROOT / "i18n"
GOLDEN = sorted((ROOT / "tests" / "golden" / "tactics").glob("*.json"))
REF = ROOT / "pipeline" / "ref"
PLACEHOLDER = re.compile(r"\{\{\s*(\w+)\s*\}\}")
HAN = re.compile(r"[一-鿿]")
# TACTICS.md section 10.1: a rendered setup cell stays short for typical rounds.
SETUP_MAX = {"zh": 40, "en": 90}
SETUP_TYPICAL_SHARE = 0.5  # share of attack setup cells that must fit

spec = importlib.util.spec_from_file_location("render_texts", ROOT / "research" / "tactics" / "render_texts.py")
render_texts = importlib.util.module_from_spec(spec)
spec.loader.exec_module(render_texts)


def load(name):
    with open(I18N / name, encoding="utf-8") as f:
        return json.load(f)


def flatten(obj, prefix=""):
    out = {}
    for k, v in obj.items():
        path = f"{prefix}.{k}" if prefix else k
        if isinstance(v, dict):
            out.update(flatten(v, path))
        else:
            out[path] = v
    return out


def csv_column(name, col):
    with open(REF / name, encoding="utf-8") as f:
        return {r[col] for r in csv.DictReader(f)}


def golden_values():
    """Every category value the golden files use, per kind of key."""
    seen = {"exec_class": set(), "no_exec": set(), "item": set(), "fake": set(), "opening": set(),
            "pattern": set(), "lane": set(), "region": set(), "kind": set(), "result": set()}
    for path in GOLDEN:
        with open(path, encoding="utf-8") as f:
            g = json.load(f)
        for r in render_texts.records(g, "round_columns", "rounds"):
            if r["exec_class"]:
                seen["exec_class"].add(r["exec_class"])
            if r["no_exec_reason"]:
                seen["no_exec"].add(r["no_exec_reason"])
            seen["result"].add(r["result"])
            for k in ("stack_15", "exec_site", "opening_lane"):
                if r[k]:
                    seen["lane"].add(r[k])
        for it in render_texts.records(g, "item_columns", "setup_items"):
            seen["item"].add(it["item"])
            if it["item"] == "fake":
                seen["fake"].add(it["detail"])
            if it["item"] == "opening":
                seen["opening"].add(it["detail"])
            if it["item"] == "utility":
                seen["kind"].add(it["detail"])
            if it["lane"]:
                seen["lane"].add(it["lane"])
            if it["region_en"]:
                seen["region"].add(it["region_en"])
        for p in render_texts.records(g, "pattern_columns", "patterns"):
            if p["notable"]:
                seen["pattern"].add(p["pattern"])
    return seen


class TacticsTextsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = {"zh": load("tactics.zh-CN.json"), "en": load("tactics.en.json")}
        cls.flat = {k: flatten(v) for k, v in cls.raw.items()}

    def test_files_parse_and_have_identical_keys(self):
        self.assertEqual(set(self.flat["zh"]), set(self.flat["en"]))
        for lang, flat in self.flat.items():
            for key, value in flat.items():
                self.assertIsInstance(value, str, f"{lang}:{key}")
                self.assertTrue(value, f"{lang}:{key} is empty")

    def test_placeholders_match(self):
        for key, zh in self.flat["zh"].items():
            self.assertEqual(set(PLACEHOLDER.findall(zh)), set(PLACEHOLDER.findall(self.flat["en"][key])), key)

    def test_english_has_no_han_and_chinese_has_text(self):
        for key, value in self.flat["en"].items():
            if key.startswith("region."):
                continue
            self.assertFalse(HAN.search(value), f"en:{key} contains Chinese: {value}")
        for key, value in self.flat["zh"].items():
            self.assertNotRegex(value, r"[\U0001F300-\U0001FAFF☀-➿]", f"zh:{key} has an emoji")

    def test_every_map_region_has_a_text(self):
        for lang, raw in self.raw.items():
            for region in csv_column("map_callouts.csv", "region_en"):
                self.assertIn(region, raw["region"], f"{lang}: region.{region}")
        for lang, raw in self.raw.items():
            self.assertEqual(set(raw["lane"]), {"A", "B", "C", "Mid", "AttackerSide", "DefenderSide"})
            self.assertEqual(set(raw["region"]), csv_column("map_callouts.csv", "region_en"))

    def test_region_map_overrides(self):
        with open(REF / "map_callouts.csv", encoding="utf-8") as f:
            callouts = {(r["map_codename"], r["region_en"]) for r in csv.DictReader(f)}
        for lang, raw in self.raw.items():
            for codename, names in raw["region_map"].items():
                for region, text in names.items():
                    self.assertIn((codename, region), callouts, f"{lang}: region_map.{codename}.{region}")
                    default = raw["region"][region]
                    if lang == "zh":
                        self.assertNotEqual(text, default, f"zh: region_map.{codename}.{region} repeats the default")
                    else:
                        self.assertEqual(text, region)

    def test_region_lookup_prefers_the_map(self):
        zh = lambda m: render_texts.Texts("zh", m)
        self.assertEqual(zh("Jam").region("Top"), "高地")
        self.assertEqual(zh("Bonsai").region("Top"), "坡顶")
        self.assertEqual(zh(None).region("Top"), "坡顶")
        self.assertEqual(zh("Pitt").region("Main"), "主门")
        self.assertEqual(zh("Jam").region("Main"), "大")
        self.assertEqual(zh("NoSuchMap").region("Top"), "坡顶")
        self.assertEqual(zh("Jam").place("A", "Top"), "A 高地")
        self.assertEqual(render_texts.Texts("en", "Jam").place("A", "Top"), "A Top")

    def test_every_utility_kind_has_a_text(self):
        kinds = csv_column("utility_classes.csv", "kind")
        for lang, raw in self.raw.items():
            self.assertTrue(kinds <= set(raw["kind"]), f"{lang}: {kinds - set(raw['kind'])}")
            self.assertEqual(set(raw["kind"]), {"smoke", "wall", "flash", "molly", "stun", "recon", "trap",
                                                "heal", "move", "decoy", "other"})

    def test_agents_have_both_names(self):
        with open(REF / "agents.csv", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                self.assertTrue(r["name_en"] and r["name_zh"], r)

    def test_golden_categories_have_keys(self):
        seen = golden_values()
        for lang, raw in self.raw.items():
            self.assertEqual(set(raw["class"]), {"rush", "default", "late", "none"})
            self.assertEqual(set(raw["no_exec"]),
                             {"lost_players", "small_plant", "eco", "won_on_picks", "no_commit"})
            self.assertTrue(seen["exec_class"] <= set(raw["class"]), lang)
            self.assertTrue(seen["no_exec"] <= set(raw["no_exec"]), lang)
            self.assertTrue(seen["item"] <= set(raw["item"]), f"{lang}: {seen['item'] - set(raw['item'])}")
            self.assertEqual(set(raw["item"]), {"utility", "fake", "mid_control", "lurk", "opening", "push"})
            self.assertEqual(set(raw["item"]["fake"]), {"utility", "players", "utility_players", "pulled"})
            self.assertTrue(seen["fake"] <= set(raw["item"]["fake"]), lang)
            self.assertTrue(seen["opening"] <= set(raw["item"]["opening"]), lang)
            self.assertTrue(seen["kind"] <= set(raw["kind"]), lang)
            self.assertTrue(seen["lane"] <= set(raw["lane"]), lang)
            self.assertTrue(seen["region"] <= set(raw["region"]), lang)
            self.assertTrue(seen["result"] <= set(raw["result"]), lang)
            # exec_none / setup_to_none: the App's line for a "none" site (TA-4); the Python reference has none yet.
            self.assertEqual(set(raw["pattern"]),
                             {"exec_site", "exec_class", "setup_to_site", "formation_15", "stack_15",
                              "exec_none", "setup_to_none"})
            self.assertTrue(seen["pattern"] <= set(raw["pattern"]), lang)
            for key in ("column", "execute", "site_cell", "plant_cell", "defense", "unsupported_map", "place"):
                self.assertIn(key, raw)

    def test_zh_agent_names_are_localized(self):
        tx = render_texts.Texts("zh")
        self.assertEqual(tx.agent("Red Omen"), "幽影")
        self.assertEqual(render_texts.Texts("en").agent("Blue Omen"), "Omen")

    def test_render_all_golden_files_in_both_languages(self):
        self.assertEqual(len(GOLDEN), 13)
        for path in GOLDEN:
            with open(path, encoding="utf-8") as f:
                g = json.load(f)
            for lang in ("zh", "en"):
                with self.subTest(replay=path.stem, lang=lang):
                    rows = render_texts.render_rounds(g, lang)
                    self.assertEqual(len(rows), len(g["rounds"]))
                    for _, _, cells in rows:
                        for cell in cells.values():
                            self.assertNotIn("{{", cell)
                            self.assertNotIn("}}", cell)
                            self.assertTrue(cell.strip())
                    text = render_texts.render_text(g, lang)
                    self.assertNotIn("{{", text)
                    patterns = render_texts.render_patterns(g, lang)
                    self.assertEqual(len(patterns), sum(1 for p in g["patterns"] if p[-1]))

    def test_texts_hold_no_account_ids(self):
        uuid = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        for lang in ("zh", "en"):
            for flat in self.flat[lang].values():
                self.assertIsNone(uuid.search(flat))

    def test_setup_cells_stay_short_for_typical_rounds(self):
        for lang in ("zh", "en"):
            lengths = []
            for path in GOLDEN:
                with open(path, encoding="utf-8") as f:
                    g = json.load(f)
                for rnd, team, cells in render_texts.render_rounds(g, lang):
                    lengths.append(len(cells["setup"]))
            fits = sum(1 for n in lengths if n <= SETUP_MAX[lang]) / len(lengths)
            self.assertGreaterEqual(fits, SETUP_TYPICAL_SHARE, f"{lang}: only {fits:.0%} fit {SETUP_MAX[lang]}")

    def test_unsupported_map_text(self):
        for lang in ("zh", "en"):
            self.assertTrue(render_texts.Texts(lang).t("unsupported_map"))

    def test_renderer_is_strict(self):
        tx = render_texts.Texts("zh")
        with self.assertRaises(KeyError):
            tx.t("class.nope")
        with self.assertRaises(KeyError):
            tx.t("execute.done", clock="1:00")
        with self.assertRaises(KeyError):
            tx.t("item.fake")


if __name__ == "__main__":
    unittest.main()
