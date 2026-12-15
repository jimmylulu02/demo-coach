"""TA-5 phase 1: contract 2.0 is frozen (TEAM_ASSESSMENT 5.8, 5.11; TA-5 orchestrator ruling 1).

Every file the App, the saved 2.0 reports and the 2.0 validator read stays byte-identical: the 2.0 vectors, the two
examples, the eight eval inputs and their README, the eight 2.0 reference answers, cases.json, and the frozen copies of
the 2.0 schemas in llm/coach/v2.0/. The list is closed: a file added to or removed from a frozen folder fails too.
No local export, network or key needed.
"""
import hashlib
import shutil
import tempfile
import unittest
from pathlib import Path

COACH = Path(__file__).resolve().parent.parent / "llm" / "coach"

# Folders whose whole content is frozen, and single frozen files (relative to llm/coach).
FROZEN_DIRS = ("examples", "eval/inputs", "eval/reference")
FROZEN_FILES = ("vectors/contract-2.0.json", "eval/cases.json", "v2.0/input.schema.json", "v2.0/output.schema.json")
FROZEN = {
    "vectors/contract-2.0.json": "c8a59cdeab925bd8ce8958d53dab3055d19c90dee63e2fdefa8410be79d9355f",
    "eval/cases.json": "045bc2c6efd6d3e02d020befc5a2f2caad559494afc752801d06e25160b03bb0",
    "examples/bb7cd1af.zh-CN.input.json": "cae37aa3a7a9b69d89e850d8596c1c55058d400086347398a8966e97dd9ac431",
    "examples/three.en.input.json": "ba5d51a15543b77b42a384b624725d263c0d4360685d80a2f2006ee6271fe900",
    "eval/inputs/01-lotus-zh.input.json": "cae37aa3a7a9b69d89e850d8596c1c55058d400086347398a8966e97dd9ac431",
    "eval/inputs/02-single-en.input.json": "ce1c87a44dab70e312c4fb6d39bc1c63953dffc78159281770af9e453b9fa4f5",
    "eval/inputs/03-nofocus-zh.input.json": "e698ddca9f45092aa174b78d7301c71d16055cb263baa9e9a5477553900c675d",
    "eval/inputs/04-afk-zh.input.json": "a8a8e18274b11bbdafb4d11afd215e978bb16711e5c7e9a7cd78acada1c049a9",
    "eval/inputs/05-comp-en.input.json": "c11b2f4914eab9e644d28e86dd3a4c198321b8d49e6bba5b6aff809eaf434837",
    "eval/inputs/06-three-en.input.json": "ba5d51a15543b77b42a384b624725d263c0d4360685d80a2f2006ee6271fe900",
    "eval/inputs/07-three-zh.input.json": "a9af1a266bb36bba6877725e3707775ef6c2a47dc65840b80dd4894c4a2c7a74",
    "eval/inputs/08-five-zh.input.json": "7217c17ec925a09615bd9f4d79990535273d99b0e347757d75b32c6ccddc2e9f",
    "eval/inputs/README.md": "d912165e5257d81baab2f570913df40776bcba226feb68c6b613e902b35639ea",
    "eval/reference/01-lotus-zh.json": "135a28fec09c6c4b880f0f1635661205214e042a2f7233d82d9c849fb0f2f5f5",
    "eval/reference/02-single-en.json": "ecd566f7c5e95a19491a6d46f8ec9e55d8d0a60727e6bb71a18e397ea8d20cab",
    "eval/reference/03-nofocus-zh.json": "a20dee60a68515c31c7c4134098a72f53b1ce273a73fac2c1e016ab4aa84bbbb",
    "eval/reference/04-afk-zh.json": "6db6355fb036d5d241fb974825f70479ef804e8953d1546517dfaf08563e1e8e",
    "eval/reference/05-comp-en.json": "40610a12c27ff4af05d7ec79e305a3f724080f673539d2ad216fa013d30c1009",
    "eval/reference/06-three-en.json": "0e7dd522a38921116898e06b721c0f347c5002be7e3b4ce344f52c5ccaa12c95",
    "eval/reference/07-three-zh.json": "d43097db3ccd70598c3341a80769422a587f672d52ca291432215d2752efebf5",
    "eval/reference/08-five-zh.json": "c4ea600a0321ee2fc1bbc0eb32f10c1b45cc7e809adc489c09d91730785875ca",
    "v2.0/input.schema.json": "87cc843a6eb986c9f2d7a6c49607019e78c55a1d3b683f182c24de15c2ed7113",
    "v2.0/output.schema.json": "bc9a42b6710e94803b45cd405d370ac04e3d5811b8b2e00f50dc4efdbfacbba6",
}


def frozen_mismatches(root):
    """Every frozen path that is missing, changed or new under root (a copy of llm/coach)."""
    present = {p.relative_to(root).as_posix() for d in FROZEN_DIRS for p in (root / d).iterdir() if p.is_file()}
    present |= {f for f in FROZEN_FILES if (root / f).is_file()}
    bad = sorted(present ^ set(FROZEN))
    for rel in sorted(present & set(FROZEN)):
        if hashlib.sha256((root / rel).read_bytes()).hexdigest() != FROZEN[rel]:
            bad.append(rel)
    return bad


class CoachFreezeTest(unittest.TestCase):
    def test_contract_2_0_files_are_byte_identical(self):
        self.assertEqual(frozen_mismatches(COACH), [])

    def test_one_changed_byte_fails(self):
        """The check itself: flipping one byte of any frozen file, or adding a file to a frozen folder, is caught."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in FROZEN:
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(COACH / rel, root / rel)
            self.assertEqual(frozen_mismatches(root), [])
            for rel in FROZEN:
                with self.subTest(rel):
                    data = bytearray((root / rel).read_bytes())
                    data[len(data) // 2] ^= 0x01
                    (root / rel).write_bytes(bytes(data))
                    self.assertEqual(frozen_mismatches(root), [rel])
                    shutil.copyfile(COACH / rel, root / rel)
            (root / "eval" / "reference" / "09-new.json").write_text("{}", encoding="utf-8")
            self.assertEqual(frozen_mismatches(root), ["eval/reference/09-new.json"])


if __name__ == "__main__":
    unittest.main()
