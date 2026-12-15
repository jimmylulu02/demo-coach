"""Local team assessment from one selected team's coach DTO.

The DTO builder must compare the original millisecond timestamps before
formatting them. An execute withheld by that guard already has exec=null.
"""
from collections import Counter
from fractions import Fraction
import json
from pathlib import Path

from coach import reference

RULES_FILE = Path(__file__).resolve().parents[1] / "team_assessment.json"


def load_rules():
    return json.loads(RULES_FILE.read_text(encoding="utf-8"))


def entry_after_plant(entry_ms, plant_ms):
    return entry_ms is not None and plant_ms is not None and entry_ms > plant_ms


def shipped_rates(rules):
    return {key: (rule["reference"]["bad"], rule["reference"]["good"])
            if rule["reference"] else (None, None)
            for key, rule in rules["principles"].items()}


def unit_evidence(principle, match):
    """Return 7.5 verdicts and eligible 7.4 evidence, keyed by round (null for composition)."""
    match_unit = principle["min_evidence"]["unit"] == "matches"
    rounds = [None] if match_unit else sorted(match["rounds"], key=lambda rnd: rnd["r"])
    keys = reference.judged_keys(principle)
    units, not_done, done = {}, {}, {}
    for rnd in rounds:
        votes = {key: reference.verdict(principle, match, rnd, key) for key in keys
                 if reference.judgeable(principle, match, rnd, key)}
        if not votes:
            continue
        number = None if rnd is None else rnd["r"]
        if "not_done" in votes.values():
            units[number] = "not_done"
            for key, vote in votes.items():
                if vote == "not_done":
                    not_done.setdefault(key, []).append(number)
        elif "done" in votes.values():
            units[number] = "done"
            for key, vote in votes.items():
                if vote == "done":
                    done.setdefault(key, []).append(number)
        else:
            units[number] = "neither"
    return units, {key: values for key, values in (("not_done", not_done), ("done", done)) if values}


def unit_verdicts(principle, match):
    return unit_evidence(principle, match)[0]


def measure_match(principle, aggregate, match, rule, units):
    alias = match["match"]
    bad = [(alias, rnd) for rnd, vote in units.items() if vote == "not_done"]
    good = [(alias, rnd) for rnd, vote in units.items() if vote == "done"]
    assert (len(units), len(bad), len(good)) == (
        aggregate["of"], aggregate["not_done"], aggregate["done"] or 0
    ), (principle["id"], alias, "differs from 7.5")
    detail = {"not_done_75": len(bad), "done_75": len(good)}
    untraded = []
    if rule["unit"] == "matches":
        detail = {"matches_lacking": len(bad), "matches": len(units)}
    elif rule["unit"] == "collapse_rounds":
        collapse = rule["collapse"]
        collapsed = []
        rounds = {rnd["r"]: rnd for rnd in match["rounds"]}
        for number in units:
            rnd = rounds[number]
            deaths = rnd["deaths"]
            if (deaths["us"] >= collapse["min_deaths"]
                    and deaths["us_traded_3s"] <= collapse["max_traded_3s"]):
                collapsed.append((alias, number))
            execute = rnd["exec"]
            entry = execute["entry"] if execute and execute["team"] == "us" else None
            if entry and entry["died_s"] is not None and entry["traded_3s"] is False:
                untraded.append((alias, number))
        assert set(collapsed) <= set(bad) and set(untraded) <= set(bad), (alias, "outside 7.5 not_done")
        bad, good = collapsed, []
        detail["collapse"] = len(collapsed)
    count_names = {
        "entry_trade_spacing": ("deaths", "deaths_traded_3s"),
        "def_rotate_on_signals": ("events", "events_not_done"),
    }.get(principle["id"], ())
    detail.update({row["name"]: row["value"] for row in aggregate["counts"] if row["name"] in count_names})
    return {"of": len(units), "bad_units": bad, "good_units": good, "detail": detail, "untraded_entry": untraded}


def holds(n, of, side, k=1):
    if side is None:
        return False
    rate = side["rate"]
    if rate is None:
        return n >= k * side["min_n"]
    return n >= side["min_n"] and n * rate[1] >= rate[0] * of


def judge(item, rule, rules):
    of, k, bad, good = item["of"], item["k"], len(item["bad_units"]), len(item["good_units"])
    if rule["unit"] == "matches":
        return ("bad", bad) if holds(bad, of, rule["bad"]) else ("none", 0)
    if not of:
        return "na", 0
    if of < rules["min_of"]:
        return "thin", 0
    if holds(bad, of, rule["bad"], k):
        return "bad", bad
    if holds(good, of, rule["good"], k):
        return "good", good
    return "none", 0


def label_item(item, labels, overflow=False):
    verdict = item["verdict"]
    if verdict in ("thin", "na"):
        item["label_key"] = labels[verdict]
    elif item["place"] and item["place"] != "trend":
        if overflow:
            item["label_prefix_key"] = labels["cards_full"]
        if item["reference"] is not None and (overflow or
                (item["tier"] == "B" and (verdict == "bad" or item["place"] == "card")) or
                (verdict == "bad" and item["universal"])):
            label = "trade_collapse" if item["unit"] == "collapse_rounds" else f"{verdict}_opportunities"
            item["label_key"] = labels[label]


def select_rounds(item, schematic_modes):
    candidates = item[f'{item["verdict"]}_units']
    if not candidates:
        return
    if candidates[0][1] is None:
        item["cited_rounds"] = candidates[:]
        return
    quality = {"position": 3, "timing": 2, "actual": 1}
    lead = 0
    if item["verdict"] == "bad":
        lead = max(range(len(candidates)),
                   key=lambda i: quality.get(schematic_modes.get((item["principle"], *candidates[i])), 0))
    item["lead_round"] = candidates[lead]
    remaining = [i for i in range(len(candidates)) if i != lead]
    if len(remaining) > 2:
        remaining = [remaining[len(remaining) // 2], remaining[-1]]
    item["cited_rounds"] = [candidates[i] for i in sorted([lead, *remaining])]


def summarize(items, rules, catalog, modes):
    def rank(item):
        excess = item["excess"]
        return (item["tier"] != "A", excess is None, -(excess or 0), -item["n"], item["catalog_index"])

    labels = rules["labels"]
    sections = {}
    for verdict, fill in (("bad", rules["fill_bad"]), ("good", rules["fill_good"])):
        ranked = sorted((item for item in items if item["verdict"] == verdict), key=rank)
        trend = [item for item in ranked if item["trend"]]
        listed = [item for item in ranked if not item["trend"]]
        cardable = [item for item in listed if verdict == "good" or not item["universal"]]
        cards = [item for item in cardable if item["tier"] == "A"][:rules["card_cap"]]
        cards.extend([item for item in cardable if item["tier"] == "B"][:max(0, fill - len(cards))])
        for item in cards:
            item["place"] = "card"
        rest = [item for item in listed if item["place"] is None]
        for index, item in enumerate(rest):
            item["place"] = "list" if index < rules["list_visible"] else "list_hidden"
        for item in trend:
            item["place"] = "trend"
        for item in cards + rest + trend:
            overflow = (item["tier"] == "A" and item in rest and
                        (verdict == "good" or not item["universal"]))
            label_item(item, labels, overflow)
            select_rounds(item, modes)
        sections[verdict] = cards + rest + trend
    for item in items:
        if item["verdict"] in ("thin", "na"):
            label_item(item, labels)

    next_groups = rules["next_groups"]
    groups = {pid: i for i, group in enumerate(next_groups["groups"]) for pid in group}

    def next_rank(good, bad):
        p, q = good["principle"], bad["principle"]
        same_group = p in groups and groups[p] == groups.get(q)
        sides = catalog[good["catalog_index"]]["sides"]
        same_side = any(side in sides for side in catalog[bad["catalog_index"]]["sides"])
        placement = "list" if bad["place"] == "list_hidden" else bad["place"]
        return (not same_group, not same_side, next_groups["placement_order"].index(placement), rank(bad))

    if sections["bad"]:
        for good in sections["good"]:
            if good["place"] == "card":
                good["next"] = min(sections["bad"], key=lambda bad: next_rank(good, bad))["principle"]
    return sections


def assess_request(request, scope, *, rules=None, rates=None, schematic_modes=None):
    """Assess a match alias or the pooled 'all' scope.

    schematic_modes: {(principle, match alias, round): "position" / "timing" / "actual"}, from the drawn rows of
    team_schematics. Without modes the interim rule holds: a bad principle leads with its earliest candidate round.
    """
    rules = load_rules() if rules is None else rules
    rates = shipped_rates(rules) if rates is None else rates
    matches = [match for match in request["matches"] if scope in ("all", match["match"])]
    if not matches:
        raise ValueError(f"Unknown assessment scope: {scope}")
    assert len({match["match"] for match in matches}) == len(matches)
    aggregates = {(row["principle"], row["scope"]): row for row in request["aggregates"]}
    catalog = request["catalog"]
    items, verdicts = [], []
    for position, principle in enumerate(catalog):
        pid = principle["id"]
        rule = rules["principles"][pid]
        item = {"principle": pid, "catalog_index": position, "unit": rule["unit"], "trend": rule["placement"] == "trend",
                "of": 0, "k": 0, "bad_units": [], "good_units": [], "untraded_entry": [], "detail": Counter(),
                "place": None, "label_key": None, "label_prefix_key": None, "lead_round": None,
                "cited_rounds": [], "next": None}
        for match in matches:
            alias = match["match"]
            units, evidence = unit_evidence(principle, match)
            verdicts.append({"principle": pid, "scope": alias, **evidence})
            measured = measure_match(principle, aggregates[pid, alias], match, rule, units)
            item["of"] += measured["of"]
            item["k"] += bool(measured["of"])
            for key in ("bad_units", "good_units", "untraded_entry"):
                item[key].extend(measured[key])
            item["detail"].update(measured["detail"])
        if scope == "all" and len(matches) > 1:
            total = aggregates[pid, scope]
            assert item["of"] == total["of"], (pid, "pooled of")
            if rule["unit"] != "collapse_rounds":
                assert len(item["bad_units"]) == total["not_done"], (pid, "pooled not_done")
        bad_rate, good_rate = rates.get(pid, (None, None))
        universal = bad_rate is not None and Fraction(*bad_rate) >= Fraction(*rules["universal_bad_rate"])
        verdict, n = judge(item, rule, rules)
        rate = bad_rate if verdict == "bad" else good_rate if verdict == "good" else None
        expected = Fraction(*rate) * item["of"] if rate is not None else None
        excess, tier = None, None
        if verdict in ("bad", "good"):
            if rule["unit"] == "matches":
                excess, tier = Fraction(n), "A"
            else:
                excess = n - expected if expected is not None else None
                tier = "A" if excess is None or excess >= rules["tier_a_excess"] else "B"
        item.update(verdict=verdict, n=n, tier=tier, excess=excess, universal=universal, reference=rate,
                    expected=None if expected is None else int(expected + Fraction(1, 2)))
        items.append(item)

    sections = summarize(items, rules, catalog, schematic_modes or {})

    def eligible(verdict):
        return [[item["principle"], item["tier"], "list" if item["place"] == "list_hidden" else item["place"]]
                for item in sections[verdict]]

    return {"scope": scope, "rules_version": rules["version"], "issues": eligible("bad"), "strengths": eligible("good"),
            "thin": [item["principle"] for item in items if item["verdict"] == "thin"],
            "na": [item["principle"] for item in items if item["verdict"] == "na"],
            "items": [to_output(item) for item in items], "verdicts": verdicts}


def to_output(item):
    out = {key: value for key, value in item.items() if key not in ("catalog_index", "trend", "unit", "universal")}
    excess = out["excess"]
    out["excess"] = None if excess is None else [excess.numerator, excess.denominator]
    return out
