"""Offline assessment regression tests and the local Rust parity input generator."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "llm"))
from coach import assessment, reference  # noqa: E402

GOLDENS = ROOT / "tests/golden/team_assessment"
EVAL_GOLDEN = GOLDENS.parent / "team_assessment_eval/checksums.json"


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(result):
    data = json.dumps(result, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(data.encode()).hexdigest()


def scopes(request):
    aliases = [match["match"] for match in request["matches"]]
    return aliases + (["all"] if len(aliases) > 1 else [])


def evaluation_paths():
    for directory in ("llm/coach/eval/inputs", "research/ai2/eval21"):
        yield from sorted((ROOT / directory).glob("*.input.json"))


def expected_evidence(principle, match):
    """Independent tuple checks using the frozen contract evaluator."""
    keys = reference.judged_keys(principle)
    match_unit = principle["min_evidence"]["unit"] == "matches"
    rounds = [(None, None)] if match_unit else [(r["r"], r) for r in match["rounds"]]
    bad, good = {}, {}
    for key in keys:
        for number, rnd in rounds:
            if not reference.judgeable(principle, match, rnd, key):
                continue
            verdict = reference.verdict(principle, match, rnd, key)
            if verdict == "not_done":
                bad.setdefault(key, []).append(number)
            elif verdict == "done" and not any(
                reference.judgeable(principle, match, rnd, other)
                and reference.verdict(principle, match, rnd, other) == "not_done"
                for other in keys
            ):
                good.setdefault(key, []).append(number)
    row = {"principle": principle["id"], "scope": match["match"]}
    for name, verdicts in (("not_done", bad), ("done", good)):
        if verdicts:
            row[name] = {k: sorted(v) if not match_unit else v for k, v in verdicts.items()}
    return row


def check_evidence(request, scope, result):
    matches = [m for m in request["matches"] if scope in ("all", m["match"])]
    expected = [expected_evidence(p, m) for p in request["catalog"] for m in matches]
    if result["verdicts"] != expected:
        raise AssertionError(f"Evidence differs from reference.verdict in {scope}")


class TeamAssessmentTest(unittest.TestCase):
    def test_committed_eval_inputs(self):
        expected = load(EVAL_GOLDEN)
        self.assertEqual(len(expected), 10)
        for path in evaluation_paths():
            with self.subTest(case=path.name):
                req = load(path)
                actual = {}
                for scope in scopes(req):
                    result = assessment.assess_request(req, scope)
                    check_evidence(req, scope, result)
                    actual[scope] = digest(result)
                self.assertEqual(actual, expected[path.name])

    def test_millisecond_guard(self):
        self.assertTrue(assessment.entry_after_plant(1001, 1000))
        self.assertFalse(assessment.entry_after_plant(1000, 1000))
        self.assertFalse(assessment.entry_after_plant(999, 1000))
        self.assertFalse(assessment.entry_after_plant(None, 1000))
        self.assertFalse(assessment.entry_after_plant(1001, None))

    def test_bad_lead_prefers_schematic_then_round_order(self):
        req = load(next(evaluation_paths()))
        pid = "entry_trade_spacing"
        case = assessment.assess_request(req, "M1")
        trade = next(row for row in case["items"] if row["principle"] == pid)
        units = trade["bad_units"]
        self.assertGreater(len(units), 3)
        self.assertEqual(trade["lead_round"], units[0])
        first, last = units[-2:]
        modes = {(pid, *units[0]): "timing", (pid, *first): "position", (pid, *last): "position"}
        with_modes = assessment.assess_request(req, "M1", schematic_modes=modes)
        trade = next(row for row in with_modes["items"] if row["principle"] == pid)
        self.assertEqual(trade["lead_round"], first)
        self.assertEqual(trade["cited_rounds"], sorted(trade["cited_rounds"]))
        self.assertEqual(trade["cited_rounds"][-1], last)


def local_cases(research):
    for language in research.LANGS:
        for (mid, team), req in research.load(language).items():
            yield f"{mid}.{team}.{language}", req
    for case in load(research.EVAL / "cases.json")["cases"]:
        yield case["id"], research.eval_input(case)[0]
    for index, (_, req) in enumerate(research.window_requests(research.load()), 1):
        yield f"window-{index}", req


def prepare_local(path):
    sys.path.insert(0, str(ROOT / "research/ai2"))
    import team_assessment as research

    results = []
    for label, req in local_cases(research):
        actual = {}
        for scope in scopes(req):
            actual[scope] = assessment.assess_request(req, scope)
            check_evidence(req, scope, actual[scope])
        results.append({"label": label, "request": req, "expected": actual})
    assert len(results) == 52 + 8 + 20
    by_replay = {}
    for case in results[:52]:
        replay, team, language = case["label"].split(".")
        rows = case["expected"]["M1"]["items"]
        compact = [
            {"principle": row["principle"], "verdict": row["verdict"], "tier": row["tier"],
             "placement": row["place"], "rounds": [r for _, r in row.get(row["verdict"] + "_units", []) if r is not None]}
            for row in rows
        ]
        cached = by_replay.setdefault(replay, {}).setdefault(team, compact)
        assert compact == cached, (replay, team, language)
    for mid, data in by_replay.items():
        assert data == load(GOLDENS / f"{mid}.json"), mid
    path.write_text(json.dumps(results, ensure_ascii=False), encoding="utf-8")
    print(f"{len(results)} requests prepared for Rust parity ({sum(len(c['expected']) for c in results)} scopes)")


if __name__ == "__main__":
    if "--prepare-local" in sys.argv:
        parser = argparse.ArgumentParser()
        parser.add_argument("--prepare-local", type=Path, required=True)
        prepare_local(parser.parse_args().prepare_local)
    else:
        unittest.main()
