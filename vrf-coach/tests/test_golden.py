"""Golden test: the pipeline SQL must reproduce tests/golden/<replay>.json exactly.

Needs the 13 test exports in $VRF_COACH_EXPORTS (vrfkit export of each replay in "Valorant Demo/",
directory named by the first 8 characters of the file name). Missing exports are skipped.

  python -m unittest vrf-coach/tests/test_golden.py      (from the repo root, env.sh loaded)

The golden files were written with
  python pipeline/run.py --export ... --out tests/golden --golden --me <user's account UUID>
and the test regenerates them the same way. Because `--me` is not stored, the test passes it
through VRF_COACH_ME when set; without it the is_me flags are not compared.
To accept an intended change, regenerate the golden files and review the diff.
"""
import json
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

GOLDEN = HERE / "golden"
EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach" / "exports"))


def strip_is_me(doc):
    for p in doc["players"]:
        p.pop("is_me", None)
    return doc


class GoldenTest(unittest.TestCase):
    def test_golden(self):
        files = sorted(GOLDEN.glob("*.json"))
        self.assertEqual(len(files), 13, "expected 13 golden files")
        me = os.environ.get("VRF_COACH_ME")
        ran = 0
        for path in files:
            export = EXPORTS / path.stem
            if not (export / "manifest.json").exists():
                continue
            with self.subTest(replay=path.stem):
                expected = json.loads(path.read_text(encoding="utf-8"))
                derived = EXPORTS if (EXPORTS / f"{path.stem}.rounds.parquet").exists() else None
                actual = json.loads(json.dumps(run.build(export, True, me, derived), ensure_ascii=False, default=str))
                if me is None:
                    expected, actual = strip_is_me(expected), strip_is_me(actual)
                if derived is None:  # external checks only run with vrfkit's derived files
                    expected["checks"] = actual["checks"]
                self.assertEqual(actual, expected)
                self.assertEqual(actual["checks"]["summary"]["fail"], 0)
                ran += 1
        if ran == 0:
            self.skipTest(f"no exports under {EXPORTS}")


if __name__ == "__main__":
    unittest.main()
