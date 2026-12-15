"""Golden checks for positioning and economy on the 13 local replay exports."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from detector_golden import check_group  # noqa: E402


class PositioningTest(unittest.TestCase):
    def test_golden(self):
        check_group(self, "positioning", {"64"})


class EconomyTest(unittest.TestCase):
    def test_golden(self):
        check_group(self, "economy", {"65"})


if __name__ == "__main__":
    unittest.main()
