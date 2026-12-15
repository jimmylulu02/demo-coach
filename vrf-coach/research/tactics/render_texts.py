"""Reference renderer for the round review texts (P2-7b). The app ports this to TypeScript (P3 / P5).

Reads a golden file (tests/golden/tactics/<replay>.json) and i18n/tactics.<lang>.json and prints the round table
(one row per round and team) plus the `notable` pattern lines. Every phrase comes from the i18n files; nothing
here is language specific except choosing the agent name column.

    python research/tactics/render_texts.py bb7cd1af --lang zh --round 2 --round 19
    python research/tactics/render_texts.py ddbfe841 --lang en
"""
import argparse
import csv
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
I18N = ROOT / "i18n"
GOLDEN = ROOT / "tests" / "golden" / "tactics"
AGENTS = ROOT / "pipeline" / "ref" / "agents.csv"
FILES = {"zh": "tactics.zh-CN.json", "en": "tactics.en.json"}
PLACEHOLDER = re.compile(r"\{\{\s*(\w+)\s*\}\}")
COLUMNS = ["round", "score", "setup", "execute", "site", "plant", "result", "defense"]


class Texts:
    """Template lookup by dotted key, strict: unknown keys, missing variables and leftovers raise."""

    def __init__(self, lang, map_codename=None):
        self.lang = lang
        self.map = map_codename
        with open(I18N / FILES[lang], encoding="utf-8") as f:
            self.data = json.load(f)
        name_col = "name_zh" if lang == "zh" else "name_en"
        with open(AGENTS, encoding="utf-8") as f:
            self.agents = {r["name_en"]: r[name_col] for r in csv.DictReader(f)}

    def t(self, key, /, **kw):
        node = self.data
        for part in key.split("."):
            if not isinstance(node, dict) or part not in node:
                raise KeyError(f"missing text key: {key}")
            node = node[part]
        if not isinstance(node, str):
            raise KeyError(f"text key is not a template: {key}")

        def sub(m):
            if m.group(1) not in kw:
                raise KeyError(f"{key}: no value for {{{{{m.group(1)}}}}}")
            return str(kw[m.group(1)])

        out = PLACEHOLDER.sub(sub, node)
        if "{{" in out or "}}" in out:
            raise ValueError(f"{key}: leftover placeholder in {out!r}")
        return out

    def agent(self, player):
        """'Red Reyna' -> localized agent name (the team word comes first)."""
        name = player.split(" ", 1)[1]
        if name not in self.agents:
            raise KeyError(f"unknown agent: {name}")
        return self.agents[name]

    def region(self, region):
        """Map specific name (region_map.<map>.<region>) first, then the default (region.<region>)."""
        if self.map and region in self.data.get("region_map", {}).get(self.map, {}):
            return self.t(f"region_map.{self.map}.{region}")
        return self.t(f"region.{region}")

    def place(self, lane, region):
        lane_t = self.t(f"lane.{lane}")
        if region is None:
            return self.t("place_lane", lane=lane_t)
        if region == "Site":
            return self.t("place_site", lane=lane_t)
        return self.t("place", lane=lane_t, region=self.region(region))

    def site(self, letter):
        return self.t("place_site", lane=self.t(f"lane.{letter}"))


def num(x):
    """1 decimal at most, no trailing .0."""
    x = round(float(x), 1)
    return str(int(x)) if x == int(x) else str(x)


def load_golden(name):
    path = Path(name)
    if not path.exists():
        path = GOLDEN / f"{name}.json"
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def records(g, cols, rows):
    return [dict(zip(g[cols], r)) for r in g[rows]]


def item_text(tx, it):
    kind = it["item"]
    if kind == "utility":
        key = "item.utility.one" if (it["n"] or 1) <= 1 else "item.utility.many"
        return tx.t(key, agent=tx.agent(it["player"]), kind=tx.t(f"kind.{it['detail']}"), n=it["n"],
                    place=tx.place(it["lane"], it["region_en"]))
    if kind == "fake":
        out = tx.t(f"item.fake.{it['detail']}", site=tx.site(it["lane"]))
        if it["n"]:
            out += tx.t("item.fake.pulled", n=it["n"])
        return out
    if kind == "mid_control":
        return tx.t("item.mid_control", seconds=it["n"])
    if kind == "lurk":
        place = tx.place(it["lane"], it["region_en"])
        if it["n"]:
            return tx.t("item.lurk.kills", agent=tx.agent(it["player"]), place=place, kills=it["n"])
        return tx.t("item.lurk.alone", agent=tx.agent(it["player"]), place=place)
    if kind == "opening":
        return tx.t(f"item.opening.{it['detail']}", agent=tx.agent(it["player"]), other=tx.agent(it["ref"]),
                    place=tx.place(it["lane"], it["region_en"]))
    if kind == "push":
        return tx.t("item.push", agent=tx.agent(it["player"]), place=tx.place(it["lane"], it["region_en"]))
    raise KeyError(f"unknown setup item: {kind}")


def execute_cell(tx, r):
    if r["side"] != "attack":
        return tx.t("empty")
    if r["exec_class"] == "none":
        return tx.t("execute.none", reason=tx.t(f"no_exec.{r['no_exec_reason'] or 'no_commit'}"))
    return tx.t("execute.done", clock=r["exec_clock"], players=r["exec_players"],
                **{"class": tx.t(f"class.{r['exec_class']}")})


def site_cell(tx, r):
    if r["side"] != "attack" or not r["exec_site"]:
        return tx.t("empty")
    if r["rotated_from"]:
        return tx.t("site_cell.rotated", **{"from": r["rotated_from"]}, site=r["exec_site"])
    return tx.t("site_cell.plain", site=r["exec_site"])


def plant_cell(tx, r):
    if not r["plant_site"]:
        return tx.t("plant_cell.none")
    if r["plant_clock"] is None:  # planted after the round was already decided (26 of 502 golden rows)
        return tx.t("plant_cell.after_end", site=r["plant_site"])
    out = tx.t("plant_cell.planted", clock=r["plant_clock"], site=r["plant_site"])
    if r["side"] == "attack" and r["post_plant_att"] is not None:
        out += tx.t("plant_cell.numbers", own=r["post_plant_att"], opp=r["post_plant_def"])
    return out


def result_cell(tx, r):
    how = tx.t(f"result.{r['result']}.{'won' if r['won'] else 'lost'}")
    return tx.t(f"result_cell.{'won' if r['won'] else 'lost'}", how=how)


def defense_cell(tx, r):
    if r["side"] != "defense":
        return tx.t("empty")
    parts = []
    if r["formation_15"]:
        lanes = "-".join(tx.t(f"lane_short.{x}") for x in r["label_lanes"].split("-"))
        parts.append(tx.t("defense.spread", formation=r["formation_15"], lanes=lanes))
    if r["mid_extra_15"]:
        parts.append(tx.t("defense.mid_extra", n=r["mid_extra_15"]))
    if r["spawn_15"]:
        parts.append(tx.t("defense.spawn", n=r["spawn_15"]))
    if r["stack_15"]:
        parts.append(tx.t("defense.stack", lane=tx.t(f"lane.{r['stack_15']}")))
    if r["rotations_pre_plant"]:
        parts.append(tx.t("defense.rotations", n=r["rotations_pre_plant"]))
    if r["retake_arrivals"]:
        parts.append(tx.t("defense.retake", n=r["retake_arrivals"], seconds=num(r["retake_first_s"])))
    if r["post_plant_att"] is not None:
        parts.append(tx.t("defense.post_plant", own=r["post_plant_def"], opp=r["post_plant_att"]))
    return tx.t("sep").join(parts) if parts else tx.t("empty")


def render_row(tx, r, items):
    own, opp = r["score_own"], r["score_opp"]
    setup = tx.t("sep").join(item_text(tx, it) for it in items) or tx.t("empty")
    return {
        "round": f"{r['round_number'] + 1} {tx.t('team.' + r['team'])} {tx.t('side.' + r['side'])}",
        "score": tx.t("score_cell", own=own, opp=opp),
        "setup": setup,
        "execute": execute_cell(tx, r),
        "site": site_cell(tx, r),
        "plant": plant_cell(tx, r),
        "result": result_cell(tx, r),
        "defense": defense_cell(tx, r),
    }


def render_rounds(g, lang, rounds=None):
    """-> list of (round_index, team, cells) for the (optionally filtered) rounds of a golden file."""
    tx = Texts(lang, g.get("map"))
    items = {}
    for it in sorted(records(g, "item_columns", "setup_items"), key=lambda i: (i["round"], i["team"], i["order"])):
        items.setdefault((it["round"], it["team"]), []).append(it)
    out = []
    for r in records(g, "round_columns", "rounds"):
        if rounds is not None and r["round_number"] not in rounds:
            continue
        out.append((r["round_number"], r["team"], render_row(tx, r, items.get((r["round_number"], r["team"]), []))))
    return out


def pattern_key(tx, p):
    if p["pattern"] == "exec_class":
        return tx.t(f"class.{p['key']}")
    if p["pattern"] == "exec_site":
        return tx.t("pattern_key.none") if p["key"] == "none" else p["key"]
    if p["pattern"] == "stack_15":
        return tx.t(f"lane.{p['key']}")
    return p["key"]


def pattern_line(tx, p):
    kw = {"n": p["n"], "of_n": p["of_n"], "won": p["won"], "key": pattern_key(tx, p)}
    if p["pattern"] == "setup_to_site":
        setup, site = p["key"].split(">")
        name, _, where = setup.partition(":")
        kw["setup"] = tx.t(f"pattern_setup.{name}", **({"site": tx.site(where)} if where else {}))
        kw["key"] = tx.t("pattern_key.none") if site == "none" else tx.site(site)
    return tx.t(f"pattern.{p['pattern']}", **kw)


def render_patterns(g, lang):
    """-> list of (team, side, sentence) for the notable rows."""
    tx = Texts(lang, g.get("map"))
    return [(p["team"], p["side"], pattern_line(tx, p)) for p in records(g, "pattern_columns", "patterns")
            if p["notable"]]


def render_text(g, lang, rounds=None):
    tx = Texts(lang, g.get("map"))
    lines = [" | ".join(tx.t(f"column.{c}") for c in COLUMNS)]
    for _, _, cells in render_rounds(g, lang, rounds):
        lines.append(" | ".join(cells[c] for c in COLUMNS))
    if rounds is None:
        for team, side, sentence in render_patterns(g, lang):
            lines.append(f"{tx.t('team.' + team)} {tx.t('side.' + side)}: {sentence}")
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("replay", help="replay id (tests/golden/tactics/<id>.json) or a path")
    ap.add_argument("--lang", choices=sorted(FILES), default="zh")
    ap.add_argument("--round", type=int, action="append",
                    help="round index as in the golden file (game round number - 1); repeatable; default all")
    a = ap.parse_args()
    g = load_golden(a.replay)
    print(render_text(g, a.lang, set(a.round) if a.round else None))
    if a.round:
        tx = Texts(a.lang, g.get("map"))
        for team, side, sentence in render_patterns(g, a.lang):
            print(f"{tx.t('team.' + team)} {tx.t('side.' + side)}: {sentence}")


if __name__ == "__main__":
    main()
