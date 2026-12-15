"""TA-3f: the teamwork copy is frozen (i18n/teamwork.freeze.json, written by research/ai2/teamwork_freeze.py).

A frozen key that disappears, or whose zh-CN or en text changes, fails here until the manifest is rewritten with
`python research/ai2/teamwork_freeze.py --write` and PROGRESS.md says why. So does a new teamwork key.
"""
import importlib.util
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("teamwork_freeze", ROOT / "research" / "ai2" / "teamwork_freeze.py")
F = importlib.util.module_from_spec(spec)
spec.loader.exec_module(F)


class FreezeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.manifest = json.loads(F.MANIFEST.read_text(encoding="utf-8"))

    def test_header_says_how_to_update(self):
        self.assertIn("teamwork_freeze.py --write", self.manifest["_header"]["update"])
        self.assertIn("PROGRESS.md", self.manifest["_header"]["update"])

    def test_scope(self):
        """Every teamwork key and exactly the TA-3-owned ui / tactics keys, both languages each."""
        now = F.current()
        self.assertEqual(sorted(self.manifest["teamwork"]), sorted(now["teamwork"]))
        for name in ("ui", "tactics"):
            self.assertEqual(sorted(self.manifest[name]), sorted(F.OWNED[name]), name)
        for name in ("teamwork", "ui", "tactics"):
            for k, h in self.manifest[name].items():
                self.assertEqual(sorted(h), sorted(F.LANGS), f"{name}.{k}")
                self.assertTrue(all(h.values()), f"{name}.{k}: a language is missing in the manifest")
        self.assertGreater(len(self.manifest["teamwork"]), 500)

    def test_texts_match_the_manifest(self):
        self.assertEqual(F.differences(self.manifest, F.current()), [])

    def test_a_change_is_caught(self):
        """The check itself: one changed text, one removed key and one new key are each reported."""
        now = F.current()
        key = sorted(now["teamwork"])[0]
        changed = json.loads(json.dumps(now))
        changed["teamwork"][key]["en"] = "0" * 16
        self.assertEqual(F.differences(self.manifest, changed), [f"teamwork.{key} [en]: text changed"])
        gone = json.loads(json.dumps(now))
        del gone["ui"]["coach.departure"]
        self.assertEqual(F.differences(self.manifest, gone), ["ui.coach.departure [zh-CN]: missing", "ui.coach.departure [en]: missing"])
        new = json.loads(json.dumps(now))
        new["teamwork"]["replay.zz_new"] = {"zh-CN": "1", "en": "1"}
        self.assertEqual(F.differences(self.manifest, new), ["teamwork.replay.zz_new: new key, not in the manifest"])


if __name__ == "__main__":
    unittest.main()
