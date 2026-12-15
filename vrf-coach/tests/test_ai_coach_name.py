"""TA-6w fix 1: the AI feature has one Chinese name, "AI 教练". "AI 诊断" (its pre-2.0 name) must not come back in the
zh UI strings or the public documents a player reads."""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OLD = re.compile(r'AI\s*诊断')


class AiCoachName(unittest.TestCase):
    def test_no_old_name(self):
        files = [ROOT / 'i18n' / 'ui.zh-CN.json',
                 *(f for f in sorted((ROOT / 'docs' / 'public').glob('*.md')) if not f.name.endswith('.en.md'))]
        self.assertGreaterEqual(len(files), 8)
        for f in files:
            with self.subTest(file=f.name):
                self.assertIsNone(OLD.search(f.read_text(encoding='utf-8')), f'"AI 诊断" in {f.name}: the name is "AI 教练"')


if __name__ == '__main__':
    unittest.main()
