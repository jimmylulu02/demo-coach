"""Checks for the zh / en problem and metric texts (handoff/P2-5b-problem-texts.md)."""
import csv
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
I18N = ROOT / "i18n"
GOLDEN = ROOT / "tests" / "golden" / "detectors"
CATALOG = ROOT / "pipeline" / "ref" / "problem_catalog.csv"

# D1 of handoff/P2-5-problem-ranking.md
FAMILIES = ["position", "awareness", "support", "movement", "crosshair", "first_shot",
            "spray", "headshot", "recovery", "gunfight", "opening", "economy"]
# Rank metrics whose unit or meaning differs from the family's default metric get their own
# why text, keyed by the metric id without weapon class and with "." replaced by "_".
VARIANTS = {
    "position": ["positioning_early_death_pct_attack"],
    "movement": ["trigger_decel_first_shot_pct"],
    "first_shot": ["aim_flick_hit_pct", "aim_precise_hit_pct"],
    "crosshair": ["aim_crosshair_pitch_abs"],
    "spray": ["trigger_excess_bullet_pct"],
    "recovery": ["aim_recovery_ms"],
    "gunfight": ["duels_ttk_ms"],
}
MAX_LEN = {"zh": 160, "en": 260}
PLACEHOLDER = re.compile(r"\{\{\s*(\w+)\s*\}\}")
ALLOWED_PLACEHOLDERS = {"value", "peer", "n", "areas"}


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


def detector_metric_ids():
    ids = set()
    for path in sorted(GOLDEN.glob("*.json")):
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        for per_player in data["metrics"].values():
            ids.update(per_player)
    return ids


class ProblemTextsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = {"zh": load("problems.zh-CN.json"), "en": load("problems.en.json")}
        cls.flat = {lang: flatten(obj) for lang, obj in cls.raw.items()}

    def test_same_keys(self):
        zh, en = set(self.flat["zh"]), set(self.flat["en"])
        self.assertEqual(zh - en, set(), "keys only in zh")
        self.assertEqual(en - zh, set(), "keys only in en")

    def test_strings_not_empty(self):
        for lang, flat in self.flat.items():
            for key, text in flat.items():
                self.assertIsInstance(text, str, f"{lang} {key}")
                self.assertTrue(text.strip(), f"{lang} {key} is empty")

    def test_families_complete(self):
        for lang, flat in self.flat.items():
            for fam in FAMILIES:
                for key in (f"problem.{fam}.title", f"problem.{fam}.why", f"problem.{fam}.fix",
                            f"weak.{fam}.title", f"strength.{fam}.title", f"strength.{fam}.why",
                            f"family.{fam}"):
                    self.assertIn(key, flat, f"{lang} missing {key}")
                for variant in VARIANTS.get(fam, []):
                    for kind in ("problem", "strength"):
                        key = f"{kind}.{fam}.why_by_metric.{variant}"
                        self.assertIn(key, flat, f"{lang} missing {key}")
            self.assertIn("summary.no_clear_problem", flat)

    def test_no_unknown_families(self):
        for lang, flat in self.flat.items():
            for key in flat:
                head, _, rest = key.partition(".")
                if head in ("problem", "weak", "strength", "family"):
                    self.assertIn(rest.split(".")[0], FAMILIES, f"{lang} {key}")

    def test_catalog_families_have_texts(self):
        if not CATALOG.exists():
            self.skipTest("problem_catalog.csv not present")
        with open(CATALOG, encoding="utf-8", newline="") as f:
            fams = {row["family"] for row in csv.DictReader(f)}
        self.assertEqual(fams - set(FAMILIES), set(), "catalog family without texts")

    def test_every_rank_metric_has_a_why(self):
        # Any rank metric can become a family's primary metric; all but one (the default `why`) need a variant.
        if not CATALOG.exists():
            self.skipTest("problem_catalog.csv not present")
        weapon = re.compile(r"\.(rifle|sidearm|smg|sniper_rifle|machine_gun|shotgun)$")
        metrics = {}
        with open(CATALOG, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f):
                if row["role"] == "rank":
                    metrics.setdefault(row["family"], set()).add(weapon.sub("", row["metric_id"]).replace(".", "_"))
        for fam, ids in metrics.items():
            uncovered = ids - set(VARIANTS.get(fam, []))
            self.assertLessEqual(len(uncovered), 1, f"{fam}: no why variant for {sorted(uncovered)}")

    def test_metric_labels(self):
        ids = detector_metric_ids()
        self.assertTrue(ids, "no detector golden files found")
        keys = {mid: mid.replace(".", "_") for mid in ids}
        self.assertEqual(len(set(keys.values())), len(keys), "metric key collision")
        for lang, flat in self.flat.items():
            for mid, key in keys.items():
                self.assertIn(f"metric.{key}", flat, f"{lang} no label for {mid}")
            extra = {k for k in flat if k.startswith("metric.")} - {f"metric.{k}" for k in keys.values()}
            self.assertEqual(extra, set(), f"{lang} labels for metrics the detectors do not produce")

    def test_placeholders_match(self):
        zh, en = self.flat["zh"], self.flat["en"]
        for key in zh:
            pz = set(PLACEHOLDER.findall(zh[key]))
            pe = set(PLACEHOLDER.findall(en[key]))
            self.assertEqual(pz, pe, f"placeholders differ for {key}")
            self.assertLessEqual(pz, ALLOWED_PLACEHOLDERS, f"unknown placeholder in {key}")

    def test_why_has_numbers_and_others_do_not(self):
        for lang, flat in self.flat.items():
            for key, text in flat.items():
                found = set(PLACEHOLDER.findall(text))
                if ".why" in key and key.split(".")[0] in ("problem", "strength"):
                    self.assertEqual(found, {"value", "peer", "n"}, f"{lang} {key}")
                elif key == "summary.no_clear_problem":
                    self.assertEqual(found, {"areas"}, f"{lang} {key}")
                else:
                    self.assertEqual(found, set(), f"{lang} {key} must not have placeholders")

    def test_length(self):
        for lang, flat in self.flat.items():
            for key, text in flat.items():
                self.assertLessEqual(len(text), MAX_LEN[lang], f"{lang} {key} is {len(text)} chars")

    def test_no_ids_or_emoji(self):
        hexish = re.compile(r"[0-9a-fA-F]{8}")
        for lang, flat in self.flat.items():
            for key, text in flat.items():
                self.assertIsNone(hexish.search(text), f"{lang} {key} looks like an id")
                self.assertFalse(any(ord(c) > 0x1F000 for c in text), f"{lang} {key} has emoji")

    def test_language_script(self):
        han = re.compile(r"[一-鿿]")
        for key, text in self.flat["en"].items():
            self.assertIsNone(han.search(text), f"en {key} contains Chinese")
        for key, text in self.flat["zh"].items():
            if key.startswith(("problem.", "weak.", "strength.", "summary.")):
                self.assertIsNotNone(han.search(text), f"zh {key} has no Chinese")


if __name__ == "__main__":
    unittest.main()
