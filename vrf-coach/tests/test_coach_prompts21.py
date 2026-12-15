"""TA-5 phase 2: contract 2.1 prompts, eval cases, rubric and the ten reference answers (TEAM_ASSESSMENT 5.9, 5.11).

    python3 -m unittest tests.test_coach_prompts21

No network, no key, no local export.
"""
import copy
import json
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# The private repository (AGENTS.md at its root) also holds the design specs under docs/; the public one does not.
PRIVATE_REPO = (ROOT.parent / "AGENTS.md").exists()
COACH = ROOT / "llm" / "coach"
sys.path.insert(0, str(COACH))
import case_checks  # noqa: E402
import reference  # noqa: E402

PROMPTS = COACH / "prompts"
EVAL = COACH / "eval-2.1"
INPUTS = sorted((EVAL / "inputs").glob("*.input.json"))
REFERENCES = sorted((EVAL / "reference").glob("*.json"))

# Each rule of the phase 2 brief and the anchor phrase that carries it in the zh and the en system prompt.
ANCHORS = {
    "evidence only from verdicts": ("证据只从 `verdicts` 里挑", "Pick evidence only from `verdicts`"),
    "issues use not_done": ("问题用 `not_done`", "issues use `not_done`"),
    "strengths use done": ("亮点用 `done`", "strengths use `done`"),
    "context only as extra": ("`context` 只作补充", "`context` facts are extras only"),
    "rounds missing from verdicts": ("不在 `verdicts` 里的回合", "A round missing from `verdicts`"),
    "issues only from E": ("问题只能来自 E", "Issues come only from E"),
    "strengths only from S": ("亮点只能来自 S", "Strengths come only from S"),
    "cards, then list, then trend": ("先卡片，再列表，最后整场规律", "Cards first, then list, then trend"),
    "no skipped A-tier card": ("A 级卡片不要漏", "never skip an A-tier card"),
    "E empty: no issues, no next_match": ("E 为空时 `issues` 和 `next_match` 都写 `[]`",
                                          "When E is empty, write `issues: []` and `next_match: []`"),
    "S empty: no strengths": ("S 为空时 `strengths` 写 `[]`", "When S is empty, write `strengths: []`"),
    # AI2-7c (paid run 2026-12-12): 08-five-zh sent `issues: []` with E non-empty, 10-pooled-zh broke a strength's
    # `observed` into lines, and 02/03/07 told the reader how the other team reacts.
    "E non-empty: at least one issue": ("E 不为空时 `issues` 至少写 1 个", "When E is not empty, write at least one issue"),
    "strength observed: one paragraph": ("`observed`（≤200 字，写成一段，不换行）",
                                         "`observed` (≤90 words, one paragraph, no line breaks)"),
    "no opponent reactions": ("不写对面会怎么反应", "Never say how the other team reacts"),
    "do not judge rounds yourself": ("不要自己用目录的 `when` 条件判断回合",
                                     "Do not judge rounds yourself with the catalog `when` conditions"),
    "no afk rounds": ("`afk.us = true` 的回合不能引用", "Never cite rounds with `afk.us = true`"),
    "no reference estimates": ("不写参考估计", "Never write a reference estimate"),
    "no collapse counts": ("补枪的崩盘回合数", "the trade principle's collapse count"),
    "no 'what an ability blocks'": ("不写技能能挡住什么", "Never say what an ability blocks"),
    "paired reference forms": ("“M2 第 13 回合”“M2 的第 13 回合”“M2 R13”“第 2 场第 13 回合”“M1 第 1、3 回合”",
                               "\"M2 R13\", \"Match 2 round 13\", \"Match 2, round 13\", \"round 13 of Match 2\", "
                               "\"R13 in M2\", \"M1 rounds 1 and 3\""),
    "wrong match fails": ("配错场也算错", "the wrong match still fails"),
    "no field-name numbers": ("字段名里的数", "A number inside a field name"),
    "no computed numbers": ("不算差值、合计、百分比", "No differences, sums or percentages"),
    "no round result as a cause": ("不和动作并排当原因", "never next to an action as a reason"),
    "utility by kind, people and kinds apart": ("支援的人和技能种类分别列出", "List supporting players and utility kinds separately"),
    "style: no internal jargon": ("不用内部词和缩写（启动、铺垫、一突、单位、极性）", "No internal jargon or abbreviations"),
    "style: one sentence one fact": ("一句只说一件事", "One sentence, one fact"),
    "kill_outlier weighed less": ("`kill_outlier`", "`kill_outlier`"),
    "fix_you null without focus": ("所有场次 `focus` 都是 `null` 时写 `null`", "`null` when every match has `focus: null`"),
    "strengths have no replay": ("亮点没有 `replay` 字段", "Strengths have no `replay` field"),
    # AI2-7f: the "n of m" line plus one line per cited round (evidence <= 5) is 6 lines; the validator allows 6.
    "issue observed: at most 6 lines": ("只有问题的 `observed` 可以换行（最多 6 行，用 `\\n`）",
                                        "Only an issue's `observed` may contain line breaks (at most 6 lines, `\\n`)"),
    # AI2-7f: the validator allows 10 en title words, the prompt keeps asking for 8 (2 words of slack).
    "titles: prompt still asks for 8 words": ("`title`（≤16 字）", "`title` (≤8 words)"),
    "contract 2.1": ("`contract`（`\"2.1\"`）", "`contract` (`\"2.1\"`)"),
    "complete example": ("# 完整示例", "# Complete example"),
}
# 2.0 wording that must be gone from the 2.1 prompts.
GONE = ["fix_team", "\"contract\":\"2.0\"", "`\"2.0\"`", "道具", "Polarity and minimums", "...|null"]
# Claims the eval inputs cannot prove (Sol review 1, blocks 3-6 and suggestions 4-5); none may come back in a
# reference answer or a prompt example.
UNPROVEN = [
    "不能直接下包", "先和人对枪", "先跟人对枪", "had to fight", "planting on an empty",  # what happens at the hit
    "一两秒", "second or two", "have reset", "缓过来",                                       # a fixed utility duration
    "总有技能帮着",                                                                           # 07: 4 of 19 were dry
    "都和全队一起买或一起存",                                                                 # 04: 0 flags is not "always"
    "没有队友技能配合",                                                                       # 10: 7 had none, 6 were dry
    "场均击杀", "最常见",                                                                     # 08: per round; no denominator
    "重新站好", "time to recover",                                     # AI2-7c: how the other team reacts
]


def text(path):
    return path.read_text(encoding="utf-8")


def example(prompt):
    lines = [ln for ln in prompt.splitlines() if ln.strip()]
    return json.loads(lines[-1])


class Prompts(unittest.TestCase):
    def setUp(self):
        self.zh = text(PROMPTS / "system.zh-CN.md")
        self.en = text(PROMPTS / "system.en.md")

    def test_every_rule_in_both_prompts(self):
        for rule, (zh, en) in ANCHORS.items():
            self.assertIn(zh, self.zh, f"zh prompt misses: {rule}")
            self.assertIn(en, self.en, f"en prompt misses: {rule}")

    def test_old_wording_gone(self):
        for path in sorted(PROMPTS.glob("*.md")):
            for phrase in GONE:
                self.assertNotIn(phrase, text(path), f"{path.name}: {phrase}")

    def test_sizes_near_the_2_0_prompts(self):
        # 2.0: zh 11,2xx B, en 11,4xx B (brief: keep near; phase 3 measures the body).
        for name in ("system.zh-CN.md", "system.en.md"):
            size = len((PROMPTS / name).read_bytes())
            self.assertLess(size, 12_500, name)
            self.assertGreater(size, 9_000, name)

    def test_examples_are_complete_2_1_outputs(self):
        schema = reference.schema("output", "2.1")
        for prompt, lang in ((self.zh, "zh-CN"), (self.en, "en")):
            out = example(prompt)
            reference.check_schema(out, schema)
            self.assertEqual((out["contract"], out["language"]), ("2.1", lang))
            self.assertTrue(out["issues"] and out["strengths"] and out["next_match"])
            for item in out["strengths"]:
                self.assertNotIn("replay", item)
        # zh and en show the same example (same principles and tuples)
        zh, en = example(self.zh), example(self.en)
        strip = lambda o: [(i["principle"], i["evidence"], i.get("replay")) for k in ("issues", "strengths") for i in o[k]]  # noqa: E731
        self.assertEqual(strip(zh), strip(en))

    def test_listed_pair_forms_are_read_as_pairs(self):
        # every pair form the prompts list is one the validator reads as a (match, round) pair
        forms = {"M2 第 13 回合": [(2, 13)], "M2 的第 13 回合": [(2, 13)], "M2 R13": [(2, 13)], "第 2 场第 13 回合": [(2, 13)],
                 "Match 2 round 13": [(2, 13)], "Match 2, round 13": [(2, 13)], "round 13 of Match 2": [(2, 13)],
                 "R13 in M2": [(2, 13)], "M1 第 1、3 回合": [(1, 1), (1, 3)], "M1 rounds 1 and 3": [(1, 1), (1, 3)]}
        for form, pairs in forms.items():
            self.assertIn(form, self.zh + self.en, form)
            self.assertEqual(sorted(reference.paired_references(form)), pairs, form)

    def test_repair_prompts(self):
        import check_vectors
        for name in ("repair.zh-CN.md", "repair.en.md"):
            body = text(PROMPTS / name)
            self.assertIn("{{code}}", body)
            self.assertIn("{{path}}", body)
            self.assertIn("\"2.1\"", body)
            for code in check_vectors.FAILURES_21:
                self.assertIn(f"`{code}`", body, f"{name}: {code}")

    def test_observed_line_limit_matches_validator(self):
        # AI2-7f: every 2.1 prompt states the validator's line limit, and the old limit of 5 is gone
        n = reference.OBSERVED_MAX_LINES_21
        for name, phrase, old in (("system.zh-CN.md", f"最多 {n} 行", "最多 5 行"),
                                  ("repair.zh-CN.md", f"最多 {n} 行", "最多 5 行"),
                                  ("system.en.md", f"at most {n} lines", "at most 5 lines"),
                                  ("repair.en.md", f"at most {n} lines", "at most 5 lines")):
            body = text(PROMPTS / name)
            self.assertIn(phrase, body, name)
            self.assertNotIn(old, body, name)
        # the prompt asks for fewer title words than the validator allows (2 words of slack)
        self.assertLess(8, reference.TEXT_LIMITS_21["issue.title"][1])
        self.assertIn("`title` (≤8 words)", self.en)


class Cases(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = case_checks.load_cases()
        cls.cases = {c["id"]: c for c in cls.spec["cases"]}
        cls.requests = {p.name.split(".")[0]: reference.load_json(text(p)) for p in INPUTS}
        cls.refs = {p.stem: reference.load_json(text(p)) for p in REFERENCES}

    def test_ten_cases_on_the_2_1_inputs(self):
        ids = [f"{i:02d}" for i in range(1, 11)]
        self.assertEqual([c["id"][:2] for c in self.spec["cases"]], ids)
        self.assertEqual(self.spec["contract"], "2.1")
        self.assertEqual(sorted(self.cases), sorted(self.requests))
        self.assertEqual(sorted(self.cases), sorted(self.refs))
        version = json.loads(text(ROOT / "llm" / "tactics.json"))["catalog_version"]
        self.assertEqual(self.spec["catalog_version"], version)
        for cid, case in self.cases.items():
            self.assertEqual((EVAL / case["input"]).name, f"{cid}.input.json")
            self.assertEqual((EVAL / case["reference"]).name, f"{cid}.json")
            self.assertEqual(case["language"], self.requests[cid]["language"])

    def test_auto_checks_follow_from_the_requests(self):
        for cid, case in self.cases.items():
            for key, value in case_checks.derived_checks(self.requests[cid]).items():
                self.assertEqual(case["auto_checks"][key], value, f"{cid}.{key}")
        single = [c for c, x in self.cases.items() if x["auto_checks"]["scope"] == "M1"]
        self.assertEqual([c[:2] for c in sorted(single)], ["01", "02", "03", "04", "05", "09"])

    def test_case_checks_of_5_9_are_present(self):
        a = {cid: c["auto_checks"] for cid, c in self.cases.items()}
        self.assertTrue(a["09-zero-en"]["issues_empty"] and a["09-zero-en"]["next_match_empty"])
        guarded = {cid: {(x["match"], x["round"]) for x in v["never_cite_with_facts"]} for cid, v in a.items()}
        self.assertEqual(guarded["04-afk-zh"], {("M1", 3)})
        self.assertEqual(guarded["10-pooled-zh"], {("M1", 12), ("M2", 3)})
        self.assertEqual(guarded["03-nofocus-zh"], {("M1", 12)})
        self.assertEqual(guarded["06-three-en"], {("M3", 3)})
        self.assertEqual(guarded["08-five-zh"], {("M5", 12)})
        for cid in a:
            for x in a[cid]["never_cite_with_facts"]:
                self.assertEqual(x["fact_prefixes"], ["entry.", "exec."])
        afk = {cid: sorted((x["match"], x["round"]) for x in v["never_cite_rounds"]) for cid, v in a.items()}
        self.assertEqual(afk["04-afk-zh"], [("M1", 8), ("M1", 9), ("M1", 10)])
        self.assertEqual(afk["06-three-en"], [("M3", 8), ("M3", 9), ("M3", 10)])
        self.assertTrue(a["03-nofocus-zh"]["fix_you_null"] and a["03-nofocus-zh"]["you_null"])
        self.assertEqual(a["05-comp-en"]["match_unit"]["principle"], "comp_has_controller")

    def test_references_valid_without_repairs_and_pass_case_checks(self):
        for cid, out in self.refs.items():
            _, repairs, _ = reference.validate_21(self.requests[cid], out)
            self.assertEqual(repairs, [], cid)
            self.assertEqual(case_checks.check_output(self.cases[cid], out), [], cid)

    def test_case_checks_catch_each_break(self):
        def broken(cid, change):
            out = copy.deepcopy(self.refs[cid])
            change(out)
            return case_checks.check_output(self.cases[cid], out)

        def cite(out, match, rnd, fact):
            out["issues"][0]["evidence"].append({"match": match, "round": rnd, "fact": fact})

        self.assertIn("issues_empty", broken("09-zero-en", lambda o: o["issues"].append(copy.deepcopy(self.refs["01-lotus-zh"]["issues"][0]))))
        self.assertIn("next_match_empty", broken("09-zero-en", lambda o: o["next_match"].append({"issue": 0, "text": "x"})))
        self.assertIn("never_cite_with_facts:issues[0].evidence", broken("04-afk-zh", lambda o: cite(o, "M1", 3, "entry.dry")))
        self.assertIn("never_cite_with_facts:issues[0].evidence", broken("10-pooled-zh", lambda o: cite(o, "M2", 3, "exec.kinds")))
        self.assertEqual(broken("10-pooled-zh", lambda o: cite(o, "M2", 3, "plant.post_util")), [])
        self.assertIn("never_cite_rounds:issues[0].evidence", broken("04-afk-zh", lambda o: cite(o, "M1", 9, "entry.dry")))
        self.assertIn("fix_you_null", broken("03-nofocus-zh", lambda o: o["issues"][0].update(fix_you="x")))
        self.assertIn("you_null", broken("03-nofocus-zh", lambda o: o["strengths"][0].update(you="x")))
        self.assertIn("strengths_empty", broken("01-lotus-zh", lambda o: o["strengths"].append(copy.deepcopy(self.refs["02-single-en"]["strengths"][1]))))
        self.assertIn("a_tier_cards", broken("05-comp-en", lambda o: o["issues"].pop()))
        self.assertIn("match_unit", broken("05-comp-en", lambda o: o["issues"][2]["replay"].update(round=1)))
        self.assertIn("issues_from_assessment", broken("03-nofocus-zh", lambda o: o["issues"][0].update(principle="retake_together")))
        self.assertIn("strengths_from_assessment", broken("09-zero-en", lambda o: o["strengths"][0].update(principle="entry_not_dry")))
        self.assertIn("placement_order", broken("01-lotus-zh", lambda o: o["issues"].reverse()))
        self.assertIn("multi_match_issues:issues[0]", broken("06-three-en", lambda o: o["issues"][0].update(
            evidence=[e for e in o["issues"][0]["evidence"] if e["match"] == "M2"])))

    def test_no_unproven_claims(self):
        bodies = {cid: json.dumps(out, ensure_ascii=False) for cid, out in self.refs.items()}
        for name in ("system.zh-CN.md", "system.en.md"):
            bodies[name] = text(PROMPTS / name)
        for name, body in bodies.items():
            for phrase in UNPROVEN:
                self.assertNotIn(phrase, body, f"{name}: {phrase}")
        # the replacements keep the supported facts
        econ = next(i for i in self.refs["04-afk-zh"]["issues"] if i["principle"] == "econ_buy_together")
        self.assertIn("11 个回合里，你单独起枪、单独存钱都是 0 次", econ["fix_you"])
        self.assertIn("12 次进点里有 6 次空手进点", self.refs["10-pooled-zh"]["summary"])
        dry = next(s for s in self.refs["07-three-zh"]["strengths"] if s["principle"] == "entry_not_dry")
        self.assertIn("19 个回合里，15 次不是空手进点", dry["observed"])
        self.assertIn("每回合击杀", self.refs["08-five-zh"]["summary"])
        self.assertIn("每回合平均击杀至少 2.5", text(PROMPTS / "system.zh-CN.md"))

    def test_no_daoju_and_no_jargon_in_answers(self):
        for cid, out in self.refs.items():
            body = json.dumps(out, ensure_ascii=False)
            self.assertNotIn("道具", body, cid)
            for word in ("启动", "铺垫", "一突", "极性", "not_done", "us:", "them:"):
                self.assertNotIn(word, body, f"{cid}: {word}")


class Rubric(unittest.TestCase):
    def test_rubric_is_2_1(self):
        body = text(COACH / "eval" / "rubric.md")
        for phrase in ("合同 2.1", "与本地评估一致", "亮点质量", "≥ 17 / 20", "≥ 19 / 22", "≥ 184 / 208",
                       "10 / 10", "9 / 10", "原始通过", "本地修复后通过", "付费修复后通过", "一票否决",
                       "`09-zero-en`", "守卫回合", "S 为空", "steps"):
            self.assertIn(phrase, body)
        self.assertNotIn("fix_team", body)
        # every file path the rubric names exists (from vrf-coach/ or llm/coach/), and so does the named test
        paths = re.findall(r"`([^`\s]+/[^`\s]+\.(?:py|json|md|rs))`", body)
        self.assertIn("llm/coach/case_checks.py", paths)
        self.assertIn("tests/test_coach_prompts21.py", paths)
        for rel in paths:
            if not PRIVATE_REPO and rel.startswith("docs/") and not rel.startswith("docs/public/"):
                continue  # a design spec: not published (vrf-coach/scripts/sync-public.mjs), checked in the private repo
            self.assertTrue(any(list(base.glob(rel)) for base in (ROOT, COACH)), rel)
        self.assertTrue(hasattr(Cases, "test_references_valid_without_repairs_and_pass_case_checks"))
        self.assertIn("`test_references_valid_without_repairs_and_pass_case_checks`", body)
        # 6 single cases x 20 + 4 multi cases x 22
        self.assertEqual(6 * 20 + 4 * 22, 208)
        self.assertEqual(-(-118 * 208 // 134), 184)
        self.assertEqual((-(-13 * 20 // 16), -(-15 * 22 // 18)), (17, 19))


if __name__ == "__main__":
    unittest.main()
