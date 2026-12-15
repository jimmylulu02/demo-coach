import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from detector_golden import check_group  # noqa: E402


class TriggerTest(unittest.TestCase):
    def test_golden(self):
        check_group(self, "trigger", {"62"})


if __name__ == "__main__":
    unittest.main()
