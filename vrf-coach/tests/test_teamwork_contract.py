"""TA-3f input contract: every data slot the teamwork templates read exists, with the same name and type, in what the
App stores (TA-2b `team_round_replay` v3 rows, TA-2a `team_schematics` scripts) and in what its Rust reader returns.

How it works (handoff/TA-3f-copy-freeze.md, work 2):

1. Provenance. The local files are the App's own outputs, pinned by digests committed in this repository:
   - ~/.vrf-coach/qa/TA-2b/phase1/app_rows/<mid>.json: the rows the App's Rust import writes (App test
     `rows_match_the_reference`). Each row's SHA-256 must equal tests/golden/team_round_replay/<mid>.json `row`.
   - ~/.vrf-coach/qa/TA-2b/golden/<mid>.json `data`: the reader response the App test `reader_matches_the_reference`
     pins the Rust reader to, field by field. Each round's SHA-256 must equal the committed `resp`, the rest `head`.
   - the same file's `schematics`: each script's SHA-256 must equal tests/golden/team_schematics/<mid>.json.
2. Reads. research/ai2/teamwork_fixtures.py (the code that fills every template's inputs from the data) runs over
   all 13 matches with the rows and scripts wrapped so that every slot it reads is recorded, with its type.
3. Contract. CONTRACT below lists each slot the templates may read: its C.0 / A.6 source and where the reader
   response carries it. The test fails when
   - the builder reads a slot that is not in CONTRACT, or CONTRACT lists a slot nothing reads (stale);
   - a moment fact (`f`) is not in that kind's C.0 list (C0 below, transcribed from docs/ROUND_REPLAY.md C.0), or a
     view fact is not in the C.0 "text card" / A.6 lists, outside the pinned DOC_GAPS;
   - the slot's response path is missing in the real responses of the 13 matches, or has another type, outside
     the pinned READER_GAPS; a derived slot (DERIVED) does not equal its response source on every instance.
   Both gap lists are pinned exactly: a fixed gap or a new one fails the test until the list is updated.

Coordinates never leave this test (nothing is written); no account IDs are read or printed.
"""
import hashlib
import importlib.util
import json
import os
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# The same local folder research/ai2/teamwork_fixtures.py reads (schematics.HOME): without it (a clean checkout, CI)
# the class is skipped instead of running the fixtures on nothing (P6-1a).
HOME = Path(os.environ.get("VRF_COACH_HOME", Path.home() / ".vrf-coach")) / "qa" / "TA-2b"
APP_ROWS = HOME / "phase1" / "app_rows"
REF_DUMP = HOME / "golden"
GOLD_ROWS = ROOT / "tests" / "golden" / "team_round_replay"
GOLD_SCH = ROOT / "tests" / "golden" / "team_schematics"

# docs/ROUND_REPLAY.md C.0: the facts (`f`) each moment kind may carry for a template.
C0 = {
    "first_blood": {"ours", "un", "mate_m"},
    "exec": {"site", "ours", "kinds"},
    "entry": {"site", "ours", "merged", "kinds", "dry", "died_s", "traded", "kill_off"},
    "plant": {"site", "ours", "a_us", "a_them"},
    "untraded": {"mate_m"},
    "trade_kill": set(),
    "left_early": {"from", "to", "seen", "util", "arr"},
    "setup15": {"lanes"},
    "arrival": {"site", "util_before", "first_alone", "died", "second"},
    "clutch": {"ours", "n_opp"},
    "end": {"res", "won", "term", "by_us"},
    # scene moments
    "kill_exec": {"entrant", "ref_t"},
    "util": {"kind", "site", "ref_t"},
    "death_trade": {"near"},
}
# C.0 "text card": the view facts stored in the row, and A.6 / C.0 for rt, rotate, sm, cd.
C0_VIEW = {
    "f": {"trader", "d", "back_s", "gain_m", "support_last_s", "alive", "arrivals", "first_alone", "util_before", "buy",
          "lanes", "site"},
    "rt": {"anchors", "first_alone", "util_before"},
    "rotate": {"who", "from", "to", "left", "arr", "exec", "site", "seen"},
    "sm": {"et", "ov", "obj", "kr", "sn"},
    "cd": {"band", "star", "star_to", "el", "t", "to"},
}
# C.0 for the simulation moments of the scripts (3.11 / 3.13): the time budget, the trade distances, the rotate `f`.
C0_SCRIPT = {
    "together": {"transit_ms", "spare_ms"},
    "could_group": {"status", "last", "spare_ms"},
    "hold": {"d_m", "from"},
    "death": {"z_m"},
    "exec": {"site", "from"},
}
# Read by the templates, stored by the App and returned by its reader, but not in the C.0 / A.6 lists. Reported to
# the orchestrator as doc gaps (docs/** is outside TA-3f): the timing cue's missing kinds, entrant, ring flag.
DOC_GAPS = {"views[].cd.missing", "views[].cd.entrant", "views[].cd.ring"}
# Slots the templates read that the Rust reader does not return (it returns what the reference returns). Each would
# be an item the App cannot fill from the response alone. Pinned so that a new gap shows up. TA-4b carry-over (a)
# closed the last one: the reader now copies `status`, `last`, `spare_ms` onto the could_group budget moment of a
# text retake view (reader.rs `could_group_facts`, round_replay_proto.py `right_moments_data`; NAV_EXPORT_SPEC 2.1).
READER_GAPS = set()

# Slots no row of the 13 matches carries (they are stored only when true / present), so the responses cannot show
# them: the reader's own validator must accept them (the key list it checks), and it passes cd / sm on unchanged
# (test_derived_slots_match). slot -> (Rust file, the line's anchor, the key literal).
READER_SRC = ROOT / "app" / "src-tauri" / "src" / "coach" / "round_replay" / "reader.rs"
NOT_IN_DATA = {
    "views[].cd.ring": ("let Some(o) = obj_with(cd, &[", '"ring"'),
    "views[].sm.sn": ("let Some(o) = obj_with(sm, &[", '"sn"'),
}

# slot -> (source, response path). Response paths: `round.` = rounds[], `view.` = rounds[].views[] (same p),
# `rm[<kind>].` = the view's right-pane moments, `sim.` = the view's simulation, `=` marks a DERIVED slot and `~` a slot
# the reader reshapes on purpose (only its presence is checked; its fields have their own entries).
R, V = "round.", "view."
CONTRACT = {
    # A.6 row structure
    "r": ("A.6", R + "r"),
    "state": ("A.6 / A.7", R + "read"),
    "v": ("A.6 / A.7", R + "v"),
    "clk": ("A.6", R + "clk"),
    "moments": ("A.6", R + "moments"),
    "moments[].id": ("A.6", R + "moments[].id"),
    "moments[].k": ("A.6", R + "moments[].k"),
    "moments[].t": ("A.6", R + "moments[].t"),
    "moments[].c": ("A.6", R + "moments[].c"),
    "moments[].a": ("A.6", R + "moments[].a"),
    "moments[].f": ("A.6", R + "moments[].f"),
    "moments[].sp": ("A.6", R + "moments[].sp"),
    "views": ("A.6", R + "views"),
    "views[].p": ("A.6", V + "p"),
    "views[].st": ("A.6", V + "st"),
    "views[].src": ("A.6", V + "src"),
    "views[].why": ("A.6", V + "why"),
    "views[].cue": ("A.6", V + "cue"),
    "views[].cd": ("A.6", V + "cd"),
    "views[].f": ("A.6", V + "f"),
    "views[].rt": ("A.6", V + "rt"),
    "views[].rotate": ("A.6", V + "rotate"),
    "views[].sm": ("A.6", V + "sm"),
    "views[].sm.obj.plant": ("A.6 sm.obj", V + "sm.obj.plant"),
    "views[].sm.obj.plant_t": ("A.6 sm.obj", V + "sm.obj.plant_t"),
    "views[].script": ("A.6 (rotate script in the row)", "~" + V + "rm"),
    # scripts (team_schematics, or the rotate script in the row)
    "script.sim": ("3.13", V + "sim"),
    "script.sim.moments": ("3.13", V + "rm"),
    "script.sim.moments[].kind": ("3.13", V + "rm[].kind"),
    "script.sim.moments[].slot": ("3.13", V + "rm[].slot"),
    "script.sim.moments[].t": ("3.13", V + "rm[].t"),
    "script.sim.moments[].actors": ("3.13", V + "rm[].a"),
    "script.sim.moments[].f": ("3.13", V + "rm[].f"),
    "script.sim.moments[]._real": ("3.13 (the reader drops _real moments)", None),
    "script.sim.edits": ("3.11 (a list in the script, keyed by player in the response)", "~" + V + "sim.edits"),
    "script.sim.edits[].hold": ("3.11", V + "sim.edits{}.hold"),
    "script.sim.edits[].until": ("3.11", V + "sim.edits{}.until"),
    "script.sim.edits[].go": ("3.11", V + "sim.edits{}.go"),
    "script.sim.edits[].actor": ("3.11", "=edit_by_hold"),
    "script.sim.enemies_at": ("H1", V + "sim.enemies_t"),
    "script.actual": ("3.13", None),
    "script.actual.moments": ("3.13", None),
    "script.actual.moments[].kind": ("3.13", None),
    "script.actual.moments[].slot": ("3.13", V + "rm[].slot"),
    "script.actual.moments[].actors": ("3.13", V + "rm[].a"),
    "script.actual.moments[death].t": ("3.13", "=anchor_t"),
    "script.actual.moments[entry].t": ("3.13", "=anchor_t"),
    "script.actual.moments[plant].t": ("3.13", "=plant_t"),
    "script.actual.moments[could_group].t": ("3.13", V + "rm[could_group].t"),
    "script.actual.moments[could_group].f": ("3.13", V + "rm[could_group].f"),
}
for _k, _fs in C0.items():
    for _f in _fs:
        CONTRACT[f"moments[{_k}].f.{_f}"] = ("C.0 " + _k, R + f"moments[{_k}].f.{_f}")
for _part, _fs in C0_VIEW.items():
    for _f in _fs:
        CONTRACT[f"views[].{_part}.{_f}"] = ("C.0 / A.6 " + _part, V + f"{_part}.{_f}")
for _f in sorted(DOC_GAPS):
    CONTRACT[_f] = ("doc gap", V + _f[len("views[]."):])
for _k, _fs in C0_SCRIPT.items():
    for _f in _fs:
        place = "actual" if _k == "could_group" else "sim"
        CONTRACT[f"script.{place}.moments[{_k}].f.{_f}"] = ("C.0 sim " + _k, V + f"rm[{_k}].f.{_f}")
# The generated C.0 entries above are the whole lists: a fact no template reads yet is allowed, not stale.
OPTIONAL = {k for k in CONTRACT if CONTRACT[k][0].startswith(("C.0 ", "doc gap"))} | {"views[].sm.obj.plant_t"}


def sha(v):
    return hashlib.sha256(json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def kind_of(v):
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, (int, float)):
        return "num"
    for t, name in ((dict, "dict"), (list, "list"), (str, "str")):
        if isinstance(v, t):
            return name
    return type(v).__name__


class Log:
    def __init__(self):
        self.reads = {}

    def add(self, path, value):
        self.reads.setdefault(path, set()).add(kind_of(value))


def seg(parent, value):
    """The path segment of a list item: moments carry their kind, so C.0 can be checked per kind."""
    if isinstance(value, dict):
        if isinstance(value.get("k"), str) and "id" in value:
            return f"{parent}[{value['k']}]"
        if isinstance(value.get("kind"), str) and "slot" in value:
            return f"{parent}[{value['kind']}]"
    return parent + "[]"


class RDict(dict):
    """A dict that records every key read through it (values are wrapped when the tree is built)."""
    __slots__ = ("_p", "_log")

    def _key(self, k):
        return f"{self._p}.{k}" if self._p else str(k)

    def __getitem__(self, k):
        v = dict.__getitem__(self, k)
        self._log.add(self._key(k), v)
        return v

    def get(self, k, default=None):
        if dict.__contains__(self, k):
            return self[k]
        self._log.add(self._key(k), None)
        return default

    def __contains__(self, k):
        self._log.add(self._key(k), dict.get(self, k))
        return dict.__contains__(self, k)

    def items(self):
        return [(k, self[k]) for k in dict.keys(self)]

    def values(self):
        return [self[k] for k in dict.keys(self)]


class RList(list):
    __slots__ = ("_p", "_log")


def wrap(v, path, log):
    if isinstance(v, dict):
        d = RDict()
        for k, x in v.items():
            dict.__setitem__(d, k, wrap(x, f"{path}.{k}" if path else k, log))
        d._p, d._log = path, log
        return d
    if isinstance(v, list):
        out = RList(wrap(x, seg(path, x), log) for x in v)
        out._p, out._log = path, log
        return out
    return v


def wrap_schematics(sch, log):
    """team -> 'r:principle' -> {script, ...}; the script paths start at `script.` like the rotate script in a row."""
    out = RDict()
    for team, by in sch.items():
        t = RDict()
        for key, z in by.items():
            e = RDict()
            for k, x in z.items():
                dict.__setitem__(e, k, wrap(x, k, log))
            e._p, e._log = "", Log()   # the entry's own keys are the TA-2a store, not a template slot
            dict.__setitem__(t, key, e)
        t._p, t._log = "", Log()
        dict.__setitem__(out, team, t)
    out._p, out._log = "", Log()
    return out


def canonical(path):
    """Row paths start at the row; the rotate script of a row reads like a team_schematics script. A moment keeps its
    kind only where C.0 is per kind (its facts `f.<name>`) and where the response carries a script time elsewhere."""
    path = re.sub(r"^views\[\]\.script\.", "script.", path)
    if re.search(r"\]\.f\.\w+$", path) or re.match(r"script\.actual\.moments\[\w+\]\.(t|f)$", path):
        return path
    return re.sub(r"\[[a-z_0-9]+\]", "[]", path)


def general(path):
    """`moments[arrival].f.died` -> its structural form `moments[].f` and so on, for the A.6 entries."""
    return re.sub(r"\[[a-z_0-9]+\]", "[]", path)


def resp_walk(v, path, out):
    """Every path of the response, both with the moment kinds (`rm[together].f.spare_ms`) and without (`rm[].t`)."""
    out.setdefault(path, set()).add(kind_of(v))
    out.setdefault(general(path), set()).add(kind_of(v))
    if isinstance(v, dict):
        for k, x in v.items():
            resp_walk(x, f"{path}.{k}" if path else k, out)
    elif isinstance(v, list):
        for x in v:
            resp_walk(x, seg(path, x), out)


@unittest.skipUnless(APP_ROWS.exists() and REF_DUMP.exists(), "needs local replays (TA-2b App rows and reader dump under VRF_COACH_HOME)")
class ContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mids = sorted(p.stem for p in APP_ROWS.glob("*.json"))
        cls.rows = {m: json.loads((APP_ROWS / f"{m}.json").read_text(encoding="utf-8")) for m in cls.mids}
        cls.dump = {m: json.loads((REF_DUMP / f"{m}.json").read_text(encoding="utf-8")) for m in cls.mids}
        spec = importlib.util.spec_from_file_location("teamwork_fixtures", ROOT / "research" / "ai2" / "teamwork_fixtures.py")
        T = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(T)
        log = Log()
        T.load_rows = lambda mid: RDict_root(cls.rows[mid], log)
        T.load_schematics = lambda mid: wrap_schematics(cls.dump[mid]["schematics"], log)
        T.REPLAY_MATCHES = tuple(cls.mids)
        T.replay_fixtures()
        T.card_fixtures(T.load_modes())
        cls.reads = {canonical(k): v for k, v in log.reads.items()}
        # the reader response, per slot path (rounds[] and their views, joined by principle)
        cls.resp = {}
        for m in cls.mids:
            for team, d in cls.dump[m]["data"].items():
                for rd in d["rounds"]:
                    resp_walk({k: v for k, v in rd.items() if k != "views"}, "round", cls.resp)
                    cls.resp.setdefault("round.views", set()).add(kind_of(rd["views"]))
                    for vw in rd["views"]:
                        if vw and vw.get("p"):
                            resp_walk(vw, "view", cls.resp)
                            for k, e in (vw.get("sim") or {}).get("edits", {}).items():
                                resp_walk(e, "view.sim.edits{}", cls.resp)

    def test_data_is_the_apps(self):
        """The rows, scripts and responses are the App's: every digest equals the committed goldens."""
        n_rows = n_resp = n_scripts = 0
        for m in self.mids:
            gold = json.loads((GOLD_ROWS / f"{m}.json").read_text(encoding="utf-8"))
            for team, rows in self.rows[m].items():
                want = gold["teams"][team]["rows"]
                self.assertEqual(len(rows), len(want), f"{m} {team}")
                for row, w in zip(rows, want):
                    self.assertEqual(sha(row), w["row"], f"{m} {team} R{row['r']} row")
                    n_rows += 1
                d = self.dump[m]["data"][team]
                for rd, w in zip(d["rounds"], want):
                    self.assertEqual(sha(rd), w["resp"], f"{m} {team} R{rd['r']} response")
                    n_resp += 1
                self.assertEqual(sha({k: v for k, v in d.items() if k != "rounds"}), gold["teams"][team]["head"], f"{m} {team}")
            gs = json.loads((GOLD_SCH / f"{m}.json").read_text(encoding="utf-8"))
            pinned = {(z["team"], z["round"], z["principle"]): z["sha256"]["script"] for z in gs["rows"]}
            for team, by in self.dump[m]["schematics"].items():
                for key, z in by.items():
                    r, p = key.split(":", 1)
                    self.assertEqual(sha(z["script"]), pinned[(team, int(r), p)], f"{m} {team} {key} script")
                    n_scripts += 1
        self.assertEqual((n_rows, n_resp), (502, 502))
        self.assertGreater(n_scripts, 0)

    def test_reads_are_in_the_contract(self):
        """No template reads a slot outside the contract (C.0 / A.6), and the contract has no stale entry."""
        outside = sorted(p for p in self.reads if p not in CONTRACT)
        self.assertEqual(outside, [], "the builder reads slots outside the contract")
        stale = sorted(p for p in CONTRACT if p not in self.reads and p not in OPTIONAL)
        self.assertEqual(stale, [], "contract entries nothing reads")

    def test_contract_follows_c0(self):
        """Every fact slot in the contract comes from its C.0 list; the doc gaps are exactly the ones read."""
        for p in CONTRACT:
            m = re.match(r"moments\[(\w+)\]\.f\.(\w+)$", p)
            if m:
                self.assertIn(m.group(2), C0.get(m.group(1), ()), p)
            m = re.match(r"views\[\]\.(f|rt|rotate|sm|cd)\.(\w+)$", p)
            if m and p not in DOC_GAPS:
                self.assertIn(m.group(2), C0_VIEW[m.group(1)], p)
        self.assertEqual(sorted(p for p in DOC_GAPS if p in self.reads), sorted(DOC_GAPS), "a doc gap is no longer read")

    def test_reader_returns_every_slot(self):
        """Each slot read exists in the real reader responses of the 13 matches, with the type the row has."""
        missing, wrong = [], []
        src_lines = READER_SRC.read_text(encoding="utf-8").splitlines()
        for p, (anchor, lit) in NOT_IN_DATA.items():
            self.assertIn(p, self.reads, f"{p}: no longer read, drop it from NOT_IN_DATA")
            line = next((x for x in src_lines if anchor in x), "")
            self.assertIn(lit, line, f"{p}: the reader's validator does not list {lit}")
        for p, kinds in sorted(self.reads.items()):
            if p in NOT_IN_DATA:
                self.assertNotIn(CONTRACT[p][1], self.resp, f"{p} is in the data now: drop it from NOT_IN_DATA")
                continue
            src, rp = CONTRACT.get(p, (None, None))
            if rp is None or rp.startswith("="):
                continue
            reshaped = rp.startswith("~")
            rp = rp.lstrip("~")
            got = self.resp.get(rp)
            if got is None:
                missing.append(p)
                continue
            real = kinds - {"null"}
            if real and not reshaped and not real & got:
                wrong.append((p, sorted(kinds), sorted(got)))
        self.assertEqual(wrong, [], "type differs between the stored slot and the response")
        self.assertEqual(sorted(missing), sorted(READER_GAPS), "slots the reader does not return (READER_GAPS is pinned)")

    def test_derived_slots_match(self):
        """The slots the response carries in another place equal it on every instance of the 13 matches."""
        n = {"anchor_t": 0, "plant_t": 0, "edit_by_hold": 0, "passed_on": 0}
        for m in self.mids:
            for team, d in self.dump[m]["data"].items():
                rows = {row["r"]: row for row in self.rows[m][team]}
                for rd in d["rounds"]:
                    row = rows[rd["r"]]
                    by_id = {x["id"]: x["t"] for x in rd["moments"]}
                    for vw in rd["views"]:
                        if not vw or not vw.get("p"):
                            continue
                        rv = next(x for x in row["views"] if x["p"] == vw["p"])
                        for k in ("cd", "sm", "f", "rt", "rotate"):   # passed on unchanged (NOT_IN_DATA relies on it)
                            self.assertEqual(vw.get(k), rv.get(k), f"{m} {team} R{rd['r']} {vw['p']} {k}")
                        n["passed_on"] += 1
                        z = (self.dump[m]["schematics"].get(team, {}).get(f"{rd['r']}:{vw['p']}") or {}).get("script")
                        if rv.get("src") != "team_schematics" or not z:
                            continue
                        acts = z["actual"]["moments"]
                        lab = {"entry_trade_spacing": "death", "exec_smoke_and_flash": "entry"}.get(vw["p"])
                        if lab and vw["st"] == "sim":
                            t = next(x["t"] for x in acts if x["kind"] == lab)
                            self.assertEqual(t, by_id[vw["anchor"]], f"{m} {team} R{rd['r']} {vw['p']}")
                            n["anchor_t"] += 1
                        for x in acts:
                            if x["kind"] == "plant":
                                self.assertEqual(x["t"], rd["clk"][1], f"{m} {team} R{rd['r']}")
                                n["plant_t"] += 1
                        if vw["p"] == "retake_together" and vw["st"] == "sim":
                            edits = vw["sim"]["edits"]
                            for x in z["sim"]["moments"]:
                                if x["kind"] == "hold":
                                    e = next(e for e in z["sim"]["edits"] if e["actor"] == x["actors"][0])
                                    # the edit whose hold is this moment's time; two players with the same hold must
                                    # share the rest too, so the text does not depend on which one it is
                                    got = {(y["until"], y["go"]) for y in edits.values() if y["hold"] == x["t"]}
                                    self.assertEqual(got, {(e["until"], e["go"])}, f"{m} {team} R{rd['r']}")
                                    n["edit_by_hold"] += 1
        self.assertTrue(all(n.values()), n)


def RDict_root(rows, log):
    """team -> [row]: each row's paths start at the row itself."""
    out = RDict()
    for team, rs in rows.items():
        lst = RList(wrap(r, "", log) for r in rs)
        lst._p, lst._log = "", log
        dict.__setitem__(out, team, lst)
    out._p, out._log = "", Log()
    return out


if __name__ == "__main__":
    unittest.main()
