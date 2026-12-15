"""AI2-D cross-checks for the prototype team facts (team_facts.py must run first).

Independent recomputation from the raw vrfkit exports (movement, events, actors,
fields) in Python. Only identity (body_owner, players), round boundaries, the
execute / plant anchors and the accepted map cells (map_callouts + callout_zones)
are taken from pipeline tables, as in research/player_facts/checks.py.

  1  entrants: raw 128 Hz positions vs team_facts (1 Hz + refinement)
  2  support utility before the entry and flash/stun for the entry: raw actors
     (preflight.raw_round, which itself asserts equality with tactic_utility)
  3  entrant death and trade (3 s / 5 s): raw characterDeath events
  4  retake arrivals: superset of the accepted retake detector, never later
  5  defender occupancy at 15 s: vs the accepted tactic_formations label
  6  team post-plant utility: vs the accepted player fact att_postplant_util
  7  execute utility contributors: vs the accepted att_exec_util hits
  8  buy tier at the barrier: vs money (spent / start money / survival)

Writes out/crosscheck.txt (counts only, players as team + agent, no IDs).
"""
from __future__ import annotations

import os
import pickle
import sys
from bisect import bisect_right
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import team_facts as tf  # noqa: E402

SUPPORT = set(tf.SUPPORT_KINDS)
KIND = {}
REF = {}


def load_kinds():
    import csv
    for x in csv.DictReader((tf.run.REF_DIR / "utility_classes.csv").read_text().splitlines()):
        KIND[x["class_name"]] = x["kind"]
        REF[x["class_name"]] = x


def raw_round(con, export: Path, rn, R):
    """Utility entities of one round rebuilt from raw actors / fields (owner from Instigator,
    landing point from the last ReplicatedMovement for path_end classes, lane from the
    nearest accepted map cell). Asserts equality with the accepted tactic_utility, like
    research/player_facts/preflight.raw_round, but also handles the last round."""
    import json
    r = tf.rows(con, f"SELECT * FROM rounds WHERE round_number = {rn}")[0]
    hi = r["next_start_ms"] if r["next_start_ms"] is not None else r["end_ms"] + 60000
    actors = tf.rows(con, f"""SELECT actor_net_guid, time_ms, class_path, spawn_x, spawn_y
        FROM read_parquet('{export.as_posix()}/actors.parquet') WHERE event = 'open'
        AND time_ms >= {r['start_ms']} AND time_ms < {hi}""")
    actors = [a for a in actors if (a["class_path"] or "").split(".")[-1] in REF
              and REF[(a["class_path"] or "").split(".")[-1]]["kind"] in tf.COUNTED_KINDS]
    ids = ",".join(str(a["actor_net_guid"]) for a in actors) or "0"
    grouped = defaultdict(list)
    for f in tf.rows(con, f"""SELECT actor_net_guid, field_name, value_i64, value_str
            FROM read_parquet('{export.as_posix()}/fields.parquet', file_row_number=true)
            WHERE actor_net_guid IN ({ids}) AND field_name IN ('Instigator','ReplicatedMovement')
            ORDER BY file_row_number"""):
        grouped[f["actor_net_guid"]].append(f)
    out, keys = [], []
    for a in actors:
        cls = a["class_path"].split(".")[-1]
        ff = grouped[a["actor_net_guid"]]
        inst = next((f["value_i64"] for f in ff if f["field_name"] == "Instigator" and f["value_i64"] is not None), None)
        ps = R.bodies.get(inst)
        assert ps is not None, "counted raw actor without owner"
        x, y = a["spawn_x"], a["spawn_y"]
        locs = [f["value_str"] for f in ff if f["field_name"] == "ReplicatedMovement" and f["value_str"] is not None]
        if REF[cls]["loc"] == "path_end" and locs:
            loc = json.loads(locs[-1])["location"]
            x, y = loc["x"], loc["y"]
        c = int((((R.cxy - np.array([x, y])) ** 2).sum(1)).argmin())
        lane = R.clane[c]
        out.append({"player": R.label(ps), "team": R.players[ps]["team"], "time_ms": a["time_ms"],
                    "class_name": cls, "lane": lane})
        keys.append((a["actor_net_guid"], ps, a["time_ms"], cls, lane))
    exp = con.execute(f"""SELECT actor_net_guid, player_state, time_ms, class_name, lane FROM tactic_utility
        WHERE round_number=? AND kind IN {tf.kinds_sql(tf.COUNTED_KINDS)}""", [rn]).fetchall()
    assert sorted(keys) == sorted(exp), f"raw utility does not reconcile in round {rn}"
    return out


class Raw:
    """Raw positions, alive state and deaths for one replay."""

    def __init__(self, con, export: Path):
        self.con = con
        self.export = export.as_posix()
        self.bodies = dict(con.sql("SELECT character, player_state FROM body_owner").fetchall())
        self.players = {p["player_state"]: p for p in tf.rows(con, "SELECT player_state, team, agent_en FROM players")}
        cells = tf.rows(con, "SELECT c.x, c.y, z.lane, z.zone FROM map_callouts c JOIN callout_zones z USING(callout_id) ORDER BY callout_id")
        self.cxy = np.array([[c["x"], c["y"]] for c in cells], dtype=float)
        self.clane = [c["lane"] for c in cells]
        self.czone = [c["zone"] for c in cells]
        ids = ",".join(map(str, self.bodies))
        mv = defaultdict(dict)
        for pawn, t, x, y, z in con.sql(f"""SELECT character_net_guid, time_ms, pos_x, pos_y, pos_z
                FROM read_parquet('{self.export}/movement.parquet')
                WHERE character_net_guid IN ({ids}) AND pos_x > -40000 AND pos_z > -40000
                ORDER BY packet_id, timestamp""").fetchall():
            mv[self.bodies[pawn]][t] = (x, y, z)
        self.t = {ps: np.array(sorted(mv[ps])) for ps in self.players}
        self.xyz = {ps: np.array([mv[ps][t] for t in self.t[ps]]) for ps in self.players}
        self.cell = {}
        for ps in self.players:
            xy = self.xyz[ps][:, :2]
            d = ((xy[:, None, :] - self.cxy[None, :, :]) ** 2).sum(-1)
            self.cell[ps] = d.argmin(1)
        self.runs = {}
        for ps, tt in self.t.items():
            runs = []
            for t in tt:
                if not runs or t - (runs[-1][1] - 1) > 500:
                    runs.append([t, t + 1])
                else:
                    runs[-1][1] = t + 1
            self.runs[ps] = runs
        ev = con.sql(f"""SELECT "group", time1, word0, word1 FROM read_parquet('{self.export}/events.parquet')
            WHERE "group" IN ('characterDeath','characterUltimateUsed') ORDER BY time1""").fetchall()
        ults = defaultdict(list)
        for g, t, pawn, _ in ev:
            if g == "characterUltimateUsed" and pawn in self.bodies:
                ults[self.bodies[pawn]].append(t)
        self.dead = defaultdict(list)
        self.deaths = []    # (t, killer_ps, victim_ps)
        for g, t, kpawn, vpawn in ev:
            if g == "characterDeath" and vpawn in self.bodies:
                v = self.bodies[vpawn]
                end = next((u for u in ults[v] if t < u <= t + 5000), t + 3000)
                self.dead[v].append((t + 50, end))
                self.deaths.append((t, self.bodies.get(kpawn), v))

    def alive(self, ps, t):
        return any(a <= t < b for a, b in self.runs[ps]) and not any(a <= t < b for a, b in self.dead[ps])

    def inside(self, ps, i, lane):
        c = self.cell[ps][i]
        return self.clane[c] == lane and self.czone[c] == "defense"

    def lane_at(self, ps, t, max_age=1000):
        i = bisect_right(self.t[ps], t) - 1
        if i < 0 or t - self.t[ps][i] > max_age:
            return None
        return self.clane[self.cell[ps][i]], self.czone[self.cell[ps][i]]

    def pos(self, ps, t, max_age=200):
        i = bisect_right(self.t[ps], t) - 1
        if i < 0 or t - self.t[ps][i] > max_age:
            return None
        return self.xyz[ps][i]

    def label(self, ps):
        return f"{self.players[ps]['team']} {self.players[ps]['agent_en']}"


def raw_entries(R, team, site, w0, w1):
    out, before = [], []
    for ps, p in R.players.items():
        if p["team"] != team:
            continue
        tt = R.t[ps]
        i0 = bisect_right(tt, w0) - 1
        if i0 >= 0 and w0 - tt[i0] <= 1000 and R.inside(ps, i0, site) and R.alive(ps, int(tt[i0])):
            before.append(ps)
            continue
        lo, hi = bisect_right(tt, w0), bisect_right(tt, w1)
        for i in range(lo, hi):
            if R.inside(ps, i, site) and R.alive(ps, int(tt[i])):
                out.append((int(tt[i]), ps))
                break
    out.sort()
    return out, before


def main():
    load_kinds()
    allm = pickle.loads((tf.DB_DIR / "team_facts.pkl").read_bytes())
    C = defaultdict(Counter)
    notes = []
    for mid, m in allm.items():
        if not m["supported"]:
            continue
        con = tf.connect(mid)
        R = Raw(con, tf.EXPORTS / mid)
        rnd = {r["round_number"]: r for r in tf.rows(con, "SELECT * FROM rounds")}
        rex = {r["round_number"]: r for r in tf.rows(con, "SELECT * FROM round_execute")}
        form = {(f["round_number"], f["team"]): f for f in tf.rows(
            con, "SELECT * FROM tactic_formations WHERE t_s = 15")}
        pfr = defaultdict(set)
        for f in tf.rows(con, """SELECT f.key, f.round_number, f.player_state FROM player_fact_rounds f
                WHERE f.hit AND f.key IN ('att_postplant_util','att_exec_util')"""):
            pfr[(f["key"], f["round_number"])].add(f["player_state"])
        # ---- 8 economy
        econ = tf.rows(con, """SELECT l.round_number, l.player_state, l.buy_tier, e.spent, e.start_money
            FROM loadout_at_barrier l JOIN player_round_economy e USING(round_number, player_state)""")
        died = {(rn, ps) for rn, ps in con.sql("SELECT round_number, victim_player_state FROM kills").fetchall()}
        for e in econ:
            rn = e["round_number"]
            if rn in (0, 12):
                continue
            if e["buy_tier"] == "full":
                C["8 econ"]["full tier"] += 1
                if e["spent"] >= 2900:
                    C["8 econ"]["full: spent >= 2900"] += 1
                elif (rn - 1, e["player_state"]) not in died and rn not in (0, 12):
                    C["8 econ"]["full: survived previous round (kept)"] += 1
                else:
                    C["8 econ"]["full: neither (drop or pick-up)"] += 1
            if e["buy_tier"] == "pistol":
                C["8 econ"]["pistol tier"] += 1
                if e["spent"] >= 2900:
                    C["8 econ"]["pistol tier but spent >= 2900 (contradiction?)"] += 1
        for row in m["rounds"]:
            rn = row["round"] - 1
            r = rnd[rn]
            # ---- 1-3 entries, support, trades
            if row.get("entrants") is not None:
                ex = rex[rn]
                group_t = r["buy_end_ms"] + ex["t_entry"] * 1000
                w0, w1 = row["exec_ms"] - tf.ENTRY_BEFORE_MS, group_t + tf.ENTRY_AFTER_MS
                ent, before = raw_entries(R, row["att"], row["exec_site"], w0, w1)
                C["1 entrants"]["executes"] += 1
                first_tf = row.get("entry1")
                first_raw = R.label(ent[0][1]) if ent else None
                C["1 entrants"]["same first entrant"] += first_tf == first_raw
                if first_tf != first_raw:
                    tf_e = row.get("_entry_ms") or []
                    raw_e = [(t, R.label(ps)) for t, ps in ent]
                    notes.append(f"1 {mid} R{row['round']}: first entrant team_facts={tf_e[:2]} raw={raw_e[:2]}")
                elif first_tf:
                    dt = abs(row["_entry_ms"][0][0] - ent[0][0])
                    C["1 entrants"]["same first: |entry time diff| <= 200 ms"] += dt <= 200
                    C["1 entrants"]["same first: |entry time diff| <= 1000 ms"] += dt <= 1000
                if not ent or not first_tf:
                    continue
                t1, p1 = ent[0]
                tf_t1 = None
                # team_facts keeps no ms; recompute its time from the clock string is too coarse,
                # so compare via the second-entrant gap and the boolean facts instead.
                gap_raw = round((ent[1][0] - t1) / 1000, 1) if len(ent) > 1 else None
                g_tf = row.get("second_gap_s")
                if first_tf == first_raw:
                    C["1 entrants"]["second gap both null or |diff|<=1 s"] += (
                        (gap_raw is None and g_tf is None) or (gap_raw is not None and g_tf is not None and abs(gap_raw - g_tf) <= 1.0))
                    C["1 entrants"]["same-first cases"] += 1
                util = raw_round(con, tf.EXPORTS / mid, rn, R)
                C["2 support"]["rounds whose raw utility reconciled with tactic_utility"] += 1
                site_u = [u for u in util if u["lane"] == row["exec_site"] and u["team"] == row["att"]
                          and u["time_ms"] < r["end_ms"] and KIND[u["class_name"]] in SUPPORT]
                me = R.label(p1)
                sup = [u for u in site_u if u["player"] != me and t1 - tf.ENTRY_LEAD_MS <= u["time_ms"] <= t1]
                own = [u for u in site_u if u["player"] == me and t1 - tf.ENTRY_LEAD_MS <= u["time_ms"] <= t1 + tf.FLASH_AFTER_MS]
                cc = [u for u in site_u if u["player"] != me and KIND[u["class_name"]] in ("flash", "stun")
                      and t1 - tf.FLASH_BEFORE_MS <= u["time_ms"] <= t1 + tf.FLASH_AFTER_MS]
                if first_tf == first_raw:
                    for name, raw_v, tf_v in (("dry entry", not sup and not own, row["dry_entry"]),
                                              ("flash/stun for the entry", bool(cc), row["flash_for_entry"]),
                                              ("support present", bool(sup), row["support_lead_s"] is not None)):
                        C["2 support"][f"{name}: agree"] += raw_v == tf_v
                        C["2 support"][f"{name}: n"] += 1
                        if raw_v != tf_v:
                            notes.append(f"2 {mid} R{row['round']} {name}: team_facts={tf_v} raw={raw_v}")
                    # 3 death + trade
                    d = next((x for x in R.deaths if x[2] == p1 and x[1] != p1 and x[0] >= t1 - 500), None)
                    died5 = d is not None and d[0] - t1 <= tf.ENTRY_DUEL_MS
                    C["3 trade"]["entrant died within 5 s: agree"] += died5 == (row.get("entry1_died_s") is not None)
                    C["3 trade"]["n"] += 1
                    if died5 and row.get("entry1_died_s") is not None:
                        killer = d[1]
                        rev = next((x for x in R.deaths if x[2] == killer and x[1] is not None and x[1] != killer
                                    and R.players[x[1]]["team"] == row["att"] and d[0] < x[0] <= d[0] + 5000), None)
                        C["3 trade"]["traded 3 s: agree"] += bool(rev and rev[0] - d[0] <= 3000) == row["entry1_traded_3s"]
                        C["3 trade"]["traded 5 s: agree"] += bool(rev) == row["entry1_traded_5s"]
                        C["3 trade"]["deaths compared"] += 1
            # ---- 4 retakes
            if "rt_alive" in row:
                mine = {lab: t for t, lab in row["_rt_arrivals_list"]}
                for t_acc, lab in row["_acc_rt_list"]:
                    C["4 retake"]["accepted retake rotations"] += 1
                    if lab in mine:
                        C["4 retake"]["  ... found as retaker, arrival not later"] += mine[lab] <= t_acc + 0.05
                        C["4 retake"]["  ... found as retaker"] += 1
                    elif lab in row["_rt_anchor_list"]:
                        C["4 retake"]["  ... in the plant lane at the plant (anchor by AI2 definition)"] += 1
                    else:
                        C["4 retake"]["  ... missing"] += 1
                        notes.append(f"4m {mid} R{row['round']}: accepted retaker {lab} at {t_acc}s missing; mine {row['_rt_arrivals_list']} anchors {row['_rt_anchor_list']}")
            if False:
                C["4 retake"]["planted rounds"] += 1
                ok_n = row["rt_arrivals"] >= row["_acc_rt_arrivals"]
                C["4 retake"]["arrivals >= accepted retake_arrivals"] += ok_n
                if not ok_n:
                    notes.append(f"4n {mid} R{row['round']}: arrivals {row['_rt_arrivals_list']} anchors {row['rt_anchors']} vs accepted n={row['_acc_rt_arrivals']} first={row['_acc_rt_first_s']}")
                if row["_acc_rt_first_s"] is not None:
                    C["4 retake"]["rounds with accepted retake"] += 1
                    ok = row["rt_first_s"] is not None and row["rt_first_s"] <= row["_acc_rt_first_s"] + 0.05
                    C["4 retake"]["first arrival not later than accepted"] += ok
                    if not ok:
                        notes.append(f"4 {mid} R{row['round']}: first arrival {row['rt_first_s']} vs accepted {row['_acc_rt_first_s']}")
            # ---- 5 occupancy at 15 s
            if "def_occ_15" in row:
                f = form.get((rn, row["def"]))
                if f:
                    labels = f["label_lanes"].split("-")
                    counts = [int(x) for x in f["label"].split("-")]
                    occ = row["def_occ_15"]
                    agree = all(occ.get(l, 0) == c for l, c in zip(labels, counts) if l in occ)
                    C["5 occupancy"]["agree"] += agree
                    C["5 occupancy"]["n"] += 1
                    if not agree:
                        notes.append(f"5 {mid} R{row['round']}: occ {occ} vs formation {f['label_lanes']} {f['label']}")
            # ---- 6 post-plant utility
            if "pp_util" in row:
                acc = bool(pfr[("att_postplant_util", rn)])
                C["6 postplant"]["n"] += 1
                C["6 postplant"]["team fact == any player fact"] += acc == row["pp_util"]
                if acc != row["pp_util"]:
                    notes.append(f"6 {mid} R{row['round']}: team pp_util={row['pp_util']} any player fact={acc}")
            # ---- 7 contributors
            if "exec_contributors" in row:
                acc = len(pfr[("att_exec_util", rn)])
                C["7 contributors"]["n"] += 1
                c = row["_exec_contributors_with_traps"]
                C["7 contributors"]["contributors (traps included) >= alive-at-execute player hits"] += c >= acc
                C["7 contributors"]["equal"] += c == acc
                if c < acc:
                    notes.append(f"7 {mid} R{row['round']}: contributors {c} < att_exec_util hits {acc}")
        con.close()
        print(mid, "checked", flush=True)
    lines = ["# AI2-D cross-checks (crosscheck.py)", ""]
    for k in sorted(C):
        lines.append(f"## {k}")
        for kk, v in C[k].items():
            lines.append(f"  {kk}: {v}")
    lines += ["", "## Disagreements (all listed)"] + [f"  {n}" for n in notes]
    (tf.OUT / "crosscheck.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines[:60]))


if __name__ == "__main__":
    main()
