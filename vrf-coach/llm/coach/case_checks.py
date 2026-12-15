"""Case checks for the contract 2.1 eval (TEAM_ASSESSMENT 5.9, eval-2.1/cases.json `auto_checks`).

    python vrf-coach/llm/coach/case_checks.py [output.json ...]

Runs on a raw provider output (before local repairs), next to the contract check `reference.validate_21`.
With no argument it checks the ten reference answers in eval-2.1/reference/. No network, no key.
"""
import json
import sys
from pathlib import Path

COACH = Path(__file__).resolve().parent
sys.path.insert(0, str(COACH))
import reference  # noqa: E402

EVAL = COACH / "eval-2.1"
PLACEMENT_ORDER = {"card": 0, "list": 1, "trend": 2}


def load_cases():
    return json.loads((EVAL / "cases.json").read_text(encoding="utf-8"))


def derived_checks(req):
    """The auto_checks that follow from the request alone (cases.json must equal these)."""
    row = reference.selected_row(req)
    afk = [{"match": m["match"], "round": r["r"]}
           for m in req["matches"] for r in m["rounds"] if (r.get("afk") or {}).get("us")]
    return {"scope": row["scope"],
            "assessment_issues": [list(x) for x in row["issues"]],
            "assessment_strengths": [list(x) for x in row["strengths"]],
            "a_tier_cards": [x[0] for x in row["issues"] if x[1] == "A" and x[2] == "card"],
            "never_cite_rounds": afk}


def _cited(output):
    for kind in ("issues", "strengths"):
        for i, item in enumerate(output.get(kind) or []):
            for ev in item.get("evidence") or []:
                yield f"{kind}[{i}].evidence", ev
            if kind == "issues" and item.get("replay"):
                yield f"{kind}[{i}].replay", item["replay"]


def check_output(case, output):
    """Return a list of failed check names (empty when every auto_check holds)."""
    auto = case["auto_checks"]
    fails = []
    issues = output.get("issues") or []
    strengths = output.get("strengths") or []
    e = {x[0]: x for x in auto["assessment_issues"]}
    s = {x[0] for x in auto["assessment_strengths"]}
    picked = [it.get("principle") for it in issues]
    if any(p not in e for p in picked):
        fails.append("issues_from_assessment")
    if any(it.get("principle") not in s for it in strengths):
        fails.append("strengths_from_assessment")
    if any(p not in picked for p in auto["a_tier_cards"]):
        fails.append("a_tier_cards")
    ranks = [PLACEMENT_ORDER[e[p][2]] for p in picked if p in e]
    if ranks != sorted(ranks):
        fails.append("placement_order")
    if auto.get("issues_empty") and issues:
        fails.append("issues_empty")
    if auto.get("next_match_empty") and output.get("next_match"):
        fails.append("next_match_empty")
    if auto.get("strengths_empty") and strengths:
        fails.append("strengths_empty")
    banned = {(x["match"], x["round"]) for x in auto["never_cite_rounds"]}
    guarded = {(x["match"], x["round"]): tuple(x["fact_prefixes"]) for x in auto["never_cite_with_facts"]}
    for where, ev in _cited(output):
        key = (ev.get("match"), ev.get("round"))
        if key in banned:
            fails.append(f"never_cite_rounds:{where}")
        if key in guarded and str(ev.get("fact", "")).startswith(guarded[key]):
            fails.append(f"never_cite_with_facts:{where}")
    if auto.get("fix_you_null") and any(it.get("fix_you") is not None for it in issues):
        fails.append("fix_you_null")
    if auto.get("you_null") and any(it.get("you") is not None for it in strengths):
        fails.append("you_null")
    unit = auto.get("match_unit")
    if unit:
        for it in issues:
            if it.get("principle") != unit["principle"]:
                continue
            rounds = [ev.get("round") for ev in it.get("evidence") or []] + [(it.get("replay") or {}).get("round")]
            if any(r is not None for r in rounds) or it.get("confidence") != unit["confidence"]:
                fails.append("match_unit")
    if auto.get("multi_match_issues"):
        for i, it in enumerate(issues):
            if len({ev.get("match") for ev in it.get("evidence") or []}) < 2:
                fails.append(f"multi_match_issues:issues[{i}]")
    return fails


SOFT = ("multi_match_issues",)  # a rubric item (3), reported but not a hard fail for provider outputs


def main(argv):
    cases = {c["id"]: c for c in load_cases()["cases"]}
    paths = [Path(a) for a in argv] or sorted((EVAL / "reference").glob("*.json"))
    bad = 0
    for path in paths:
        case_id = path.name.split(".")[0]
        case = cases[case_id]
        req = reference.load_json((EVAL / case["input"]).read_text(encoding="utf-8"))
        output = reference.load_json(path.read_text(encoding="utf-8"))
        hard = [f for f in check_output(case, output) if not f.startswith(SOFT)]
        soft = [f for f in check_output(case, output) if f.startswith(SOFT)]
        try:
            _, repairs, _ = reference.validate_21(req, output)
            verdict = f"VALID repairs {len(repairs)}"
        except reference.Invalid as exc:
            verdict = f"INVALID {exc}"
        bad += bool(hard) or not verdict.startswith("VALID")
        print(f"{case_id}: {verdict}; case checks {'ok' if not hard else 'FAIL ' + ', '.join(hard)}"
              + (f"; soft {', '.join(soft)}" if soft else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
