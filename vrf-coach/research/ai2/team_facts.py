"""AI2-D prototype: team-level tactical facts for the redesigned AI coach.

Reads only accepted pipeline tables (rounds, round_tactics, round_execute, pf_entry,
tactic_utility, tactic_pos, tactic_def_rotations, kill_events, kills, death_context,
player_movement, player_alive_spans, replay_utility_active, loadout_at_barrier,
player_round_afk, players). Writes nothing into the pipeline and changes no SQL.

Outputs (small text, no account IDs, players as "team agent"):
  out/team_facts_summary.txt   definitions + coverage + distributions over 13 matches
  out/match_<id8>.txt          per-round facts for one match (--detail <id8>)

The pipeline is materialised once per replay into $VRF_COACH_HOME/research/ai2/db
(outside OneDrive). Rule 6.8 of LLM_DESIGN holds: no fact counts basic-ability uses;
every utility fact is an existence test over effect entities, or a count of players.

  source vrf-coach/scripts/env.sh
  python -B vrf-coach/research/ai2/team_facts.py [--detail bb7cd1af]
"""
from __future__ import annotations

import argparse
import os
import sys
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

import duckdb

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "pipeline"))
import run  # noqa: E402

EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach/exports"))
DB_DIR = Path(os.environ.get("VRF_COACH_HOME", Path.home() / ".vrf-coach")) / "research/ai2/db"
OUT = Path(__file__).resolve().parent / "out"

SUPPORT_KINDS = ("smoke", "flash", "stun", "molly", "recon", "wall")   # execute support
COUNTED_KINDS = SUPPORT_KINDS + ("trap",)                               # = pf_counted in 81
ENTRY_LEAD_MS = 15000      # look-back for support utility before the first entry
FLASH_BEFORE_MS = 3000     # "flash for the entry": teammate flash/stun from 3 s before ...
FLASH_AFTER_MS = 1000      # ... to 1 s after the first entry (thrown flashes pop later)
ENTRY_DUEL_MS = 5000       # entrant died within 5 s of entering = entry death
TRADE_STRICT_MS = 3000     # VLR (3 s); same as the accepted kill_events.traded
TRADE_LOOSE_MS = 5000      # RIB KAST (5 s)
PP_SPREAD_MS = 5000        # spread of the attackers 5 s after the plant
FULL_DEFUSE_MS = 7000
SPIKE_MS = 45000


def connect(replay: str) -> duckdb.DuckDBPyConnection:
    path = DB_DIR / f"{replay}.duckdb"
    if not path.exists():
        DB_DIR.mkdir(parents=True, exist_ok=True)
        con = duckdb.connect(str(path))
        export = EXPORTS / replay
        for sql_path in run.sql_files(None):
            sql = sql_path.read_text(encoding="utf-8")
            con.execute(sql.replace("{export_dir}", export.resolve().as_posix())
                        .replace("{ref_dir}", run.REF_DIR.as_posix()))
        con.close()
    return duckdb.connect(str(path), read_only=True)


def rows(con, sql, params=None):
    cur = con.execute(sql, params or [])
    names = [d[0] for d in cur.description]
    return [dict(zip(names, r)) for r in cur.fetchall()]


def kinds_sql(kinds):
    return "(" + ",".join(f"'{k}'" for k in kinds) + ")"


# ---------------------------------------------------------------- per match
def match_facts(con):
    m = rows(con, "SELECT map_en, map_codename, red_score, blue_score, rounds_played FROM match")[0]
    supported = con.execute("SELECT supported FROM tactic_meta").fetchone()[0]
    players = {p["player_state"]: p for p in rows(
        con, "SELECT player_state, team, agent_en, agent_role FROM players")}
    label = lambda ps: None if ps is None else f"{players[ps]['team']} {players[ps]['agent_en']}"
    rnd = {r["round_number"]: r for r in rows(con, "SELECT * FROM rounds")}
    rt = rows(con, "SELECT * FROM round_tactics ORDER BY round_number, team")
    att = {r["round_number"]: r for r in rt if r["side"] == "attack"}
    dfn = {r["round_number"]: r for r in rt if r["side"] == "defense"}
    rex = {r["round_number"]: r for r in rows(con, "SELECT * FROM round_execute")}
    entries = defaultdict(list)
    for e in rows(con, "SELECT round_number, player_state, entry_ms FROM pf_entry ORDER BY entry_ms"):
        entries[e["round_number"]].append(e)
    util = defaultdict(list)
    for u in rows(con, f"""SELECT u.round_number, u.time_ms, u.player_state, u.team, u.kind,
            u.lane, u.region_en, u.ult FROM tactic_utility u JOIN rounds r USING(round_number)
            WHERE u.kind IN {kinds_sql(COUNTED_KINDS)} AND u.time_ms < r.end_ms ORDER BY u.time_ms"""):
        util[u["round_number"]].append(u)
    kills = defaultdict(list)
    for k in rows(con, """SELECT round_number, time_ms, killer, victim, killer_team, victim_team,
            traded, traded_ms, post_round FROM kill_events ORDER BY time_ms"""):
        kills[k["round_number"]].append(k)
    all_deaths = defaultdict(list)   # includes suicides (spike), for the save fact
    for k in rows(con, """SELECT round_number, time_ms, killer_player_state AS killer,
            victim_player_state AS victim, is_suicide FROM kills ORDER BY time_ms"""):
        all_deaths[k["round_number"]].append(k)
    afk = {(a["round_number"], a["player_state"]) for a in rows(
        con, "SELECT round_number, player_state FROM player_round_afk WHERE afk_penalized")}
    loadout = defaultdict(dict)
    for l in rows(con, "SELECT round_number, player_state, buy_tier, primary_weapon FROM loadout_at_barrier"):
        loadout[l["round_number"]][l["player_state"]] = l
    rotations = defaultdict(list)
    for r in rows(con, "SELECT * FROM tactic_def_rotations ORDER BY arrived_ms"):
        rotations[r["round_number"]].append(r)
    # positions: 1 Hz tactic_pos (accepted) for lanes/regions; movement for distances
    pos = defaultdict(list)
    for p in rows(con, "SELECT round_number, t_ms, player_state, lane, zone, region_en, x, y, z FROM tactic_pos"):
        pos[(p["round_number"], p["player_state"])].append(p)
    for v in pos.values():
        v.sort(key=lambda p: p["t_ms"])

    def pos_at(rn, ps, t, max_age=1000):
        best = None
        for p in pos[(rn, ps)]:
            if p["t_ms"] <= t:
                best = p
            else:
                break
        return best if best and t - best["t_ms"] <= max_age else None

    def alive(ps, t):
        return con.execute("SELECT count(*) FROM player_alive_spans WHERE player_state=? AND alive_from<=? AND ?<alive_until",
                           [ps, t, t]).fetchone()[0] > 0

    def xyz(ps, t):
        r = con.execute("""SELECT pos_x, pos_y, pos_z, time_ms FROM player_movement
            WHERE player_state=? AND time_ms<=? ORDER BY time_ms DESC LIMIT 1""", [ps, t]).fetchone()
        return None if r is None or t - r[3] > 200 else r[:3]

    def dist(a, b):
        return None if a is None or b is None else round(sum((i - j) ** 2 for i, j in zip(a, b)) ** 0.5 / 100, 1)

    def present(rn, team, lane, t):
        """Presence test of 6.8 over replay_utility_active: entity created before t, active at t."""
        return con.execute(f"""SELECT count(*) FROM replay_utility r JOIN replay_utility_active a
              USING(round_number, util_seq) JOIN players p USING(player_state)
            WHERE r.round_number=? AND p.team=? AND r.lane=? AND r.t<=? AND a.on_t<=? AND ?<a.off_t
              AND r.kind IN {kinds_sql(COUNTED_KINDS)}""", [rn, team, lane, t, t, t]).fetchone()[0] > 0

    out = {"meta": m, "supported": supported, "roles": defaultdict(Counter), "rounds": []}
    for ps, p in players.items():
        out["roles"][p["team"]][p["agent_role"]] += 1

    for rn in sorted(rnd):
        r = rnd[rn]
        a = att.get(rn)
        d = dfn.get(rn)
        if a is None or d is None:
            continue
        at, dt = a["team"], d["team"]
        row = {"round": rn + 1, "att": at, "def": dt, "att_won": a["won"],
               "exec_site": a["exec_site"], "exec_class": a["exec_class"], "exec_ms": a["exec_ms"],
               "plant_site": a["plant_site"], "plant_ms": a["plant_ms"], "end_ms": r["end_ms"],
               "buy_end_ms": r["buy_end_ms"], "fake_site": a["fake_site"]}
        ex = rex.get(rn)
        # ---------------- execute: entrants, support, flash for entry, trades
        if supported and a["exec_ms"] is not None and ex and ex["t_entry"] is not None:
            site, xm = a["exec_site"], a["exec_ms"]
            group_t = r["buy_end_ms"] + ex["t_entry"] * 1000
            ent_x, pre_in = execute_entries(con, rn, at, site, xm, group_t, players, pos, alive)
            row["pre_in"] = len(pre_in)
            row["entrants"] = len(ent_x)
            # accepted pf_entry (first entry of the whole round) for the cross-check
            row["_pf_first"] = next((label(e["player_state"]) for e in entries[rn]
                                     if players[e["player_state"]]["team"] == at), None)
            zone_util = [u for u in util[rn] if u["team"] == at and u["lane"] == site]
            # kinds present and contributors in the att_exec_util window [exec-8s, exec+10s]
            w = [u for u in zone_util if xm - 8000 <= u["time_ms"] <= xm + 10000 and u["kind"] in SUPPORT_KINDS]
            row["exec_kinds"] = sorted({u["kind"] for u in w})
            row["exec_contributors"] = len({u["player_state"] for u in w})
            row["_exec_contributors_with_traps"] = len({u["player_state"] for u in zone_util if xm - 8000 <= u["time_ms"] <= xm + 10000})
            if ent_x:
                e1 = ent_x[0]
                p1, t1 = e1["player_state"], e1["entry_ms"]
                row["entry1"] = label(p1)
                row["entry1_role"] = players[p1]["agent_role"]
                row["entry1_clock"] = clock(t1, r["buy_end_ms"])
                row["_entry_ms"] = [(e["entry_ms"], label(e["player_state"])) for e in ent_x]
                sup = [u for u in zone_util if u["player_state"] != p1 and u["kind"] in SUPPORT_KINDS
                       and t1 - ENTRY_LEAD_MS <= u["time_ms"] <= t1]
                own = [u for u in zone_util if u["player_state"] == p1 and u["kind"] in SUPPORT_KINDS
                       and t1 - ENTRY_LEAD_MS <= u["time_ms"] <= t1 + FLASH_AFTER_MS]
                row["support_lead_s"] = round((t1 - sup[0]["time_ms"]) / 1000, 1) if sup else None
                row["support_last_gap_s"] = round((t1 - sup[-1]["time_ms"]) / 1000, 1) if sup else None
                row["support_kinds"] = sorted({u["kind"] for u in sup})
                row["support_players"] = sorted({label(u["player_state"]) for u in sup})
                row["dry_entry"] = not sup and not own
                row["self_only"] = not sup and bool(own)
                cc = [u for u in zone_util if u["player_state"] != p1 and u["kind"] in ("flash", "stun")
                      and t1 - FLASH_BEFORE_MS <= u["time_ms"] <= t1 + FLASH_AFTER_MS]
                row["flash_for_entry"] = bool(cc)
                row["flash_for_entry_by"] = sorted({label(u["player_state"]) for u in cc})
                for lo, key in ((2000, "flash_for_entry_2s"), (5000, "flash_for_entry_5s")):
                    row[key] = any(u for u in zone_util if u["player_state"] != p1 and u["kind"] in ("flash", "stun")
                                   and t1 - lo <= u["time_ms"] <= t1 + FLASH_AFTER_MS)
                row["self_flash"] = any(u["kind"] in ("flash", "stun") and t1 - FLASH_BEFORE_MS <= u["time_ms"] <= t1 + FLASH_AFTER_MS
                                        for u in own)
                row["second_gap_s"] = round((ent_x[1]["entry_ms"] - t1) / 1000, 1) if len(ent_x) > 1 else None
                mates = [ps for ps in players if players[ps]["team"] == at and ps != p1 and alive(ps, t1)]
                here = xyz(p1, t1)
                dd = [x for x in (dist(here, xyz(ps, t1)) for ps in mates) if x is not None]
                row["mate_dist_at_entry_m"] = min(dd) if dd else None
                # entrant's fate
                death = next((k for k in kills[rn] if k["victim"] == p1 and k["time_ms"] >= t1 - 500), None)
                kill1 = next((k for k in kills[rn] if k["killer"] == p1 and t1 - 2000 <= k["time_ms"] <= t1 + ENTRY_DUEL_MS), None)
                row["entry1_kill"] = kill1 is not None
                if death and death["time_ms"] - t1 <= ENTRY_DUEL_MS:
                    row["entry1_died_s"] = round((death["time_ms"] - t1) / 1000, 1)
                    killer = death["killer"]
                    rev = next((k for k in kills[rn] if k["victim"] == killer and k["killer_team"] == at
                                and death["time_ms"] < k["time_ms"] <= death["time_ms"] + TRADE_LOOSE_MS), None)
                    row["entry1_traded_3s"] = bool(rev and rev["time_ms"] - death["time_ms"] <= TRADE_STRICT_MS)
                    row["entry1_traded_5s"] = bool(rev)
                    row["entry1_trade_s"] = round((rev["time_ms"] - death["time_ms"]) / 1000, 1) if rev else None
                    row["entry1_traded_detector"] = bool(death["traded"])
                    nd = con.execute("SELECT nearest_teammate_m FROM death_context WHERE player_state=? AND time_ms=?",
                                     [p1, death["time_ms"]]).fetchone()
                    row["entry1_death_mate_m"] = None if nd is None or nd[0] is None else round(nd[0], 1)
                else:
                    row["entry1_died_s"] = None
        # attack deaths around the execute (team trade discipline)
        if a["exec_ms"] is not None:
            xm = a["exec_ms"]
            ad = [k for k in kills[rn] if k["victim_team"] == at and xm - 10000 <= k["time_ms"] <= xm + 20000 and not k["post_round"]]
            row["exec_deaths"] = len(ad)
            row["exec_deaths_traded3"] = sum(1 for k in ad if k["traded"])
        # ---------------- post-plant (attack)
        if supported and a["plant_ms"] is not None and a["plant_ms"] < r["end_ms"]:
            pm = a["plant_ms"]
            row["pp_util"] = any(u for u in util[rn] if u["team"] == at and pm <= u["time_ms"] < r["end_ms"])
            alive_att = [ps for ps in players if players[ps]["team"] == at and alive(ps, pm + PP_SPREAD_MS)]
            spots = [pos_at(rn, ps, pm + PP_SPREAD_MS) for ps in alive_att]
            spots = [s for s in spots if s]
            row["pp_alive5"] = len(alive_att)
            row["pp_regions5"] = len({(s["lane"], s["region_en"]) for s in spots})
            row["pp_lanes5"] = len({s["lane"] for s in spots})
            xs = [xyz(ps, pm + PP_SPREAD_MS) for ps in alive_att]
            xs = [x for x in xs if x]
            row["pp_max_spread_m"] = max((dist(i, j) for i in xs for j in xs), default=None)
            chase = []
            for k in kills[rn]:
                if k["victim_team"] == at and pm < k["time_ms"] < r["end_ms"]:
                    s = pos_at(rn, k["victim"], k["time_ms"])
                    if s and s["lane"] == "DefenderSide":
                        chase.append(label(k["victim"]))
            row["pp_chase_deaths"] = len(chase)
        # ---------------- defence: setup, presence at the execute, early rotations
        if supported:
            t15 = r["buy_end_ms"] + 15000
            sites = sorted({u for u in con.execute("SELECT DISTINCT lane FROM callout_zones WHERE lane IN ('A','B','C')").fetchall()})
            sites = [s[0] for s in sites]
            occ = Counter()
            for ps in players:
                if players[ps]["team"] == dt and alive(ps, t15):
                    s = pos_at(rn, ps, t15)
                    if s:
                        occ[s["lane"]] += 1
            empty = [s for s in sites if occ[s] == 0 and not present(rn, dt, s, t15)]
            row["def_empty_15"] = empty
            row["def_occ_15"] = {s: occ[s] for s in sites}
            if a["exec_ms"] is not None:
                xm, site = a["exec_ms"], a["exec_site"]
                row["exec_into_empty15"] = site in empty
                n_on = 0
                for ps in players:
                    if players[ps]["team"] == dt and alive(ps, xm):
                        s = pos_at(rn, ps, xm)
                        if s and s["lane"] == site:
                            n_on += 1
                row["def_on_site_at_exec"] = n_on
                row["def_util_at_exec"] = present(rn, dt, site, xm) or any(
                    u for u in util[rn] if u["team"] == dt and u["lane"] == site and xm - 10000 <= u["time_ms"] <= xm + 10000)
                early = [o for o in rotations[rn] if not o["after_plant"] and o["arrived_ms"] < xm and o["from_lane"] == site]
                row["def_left_site_early"] = len(early)
                sig = []
                for o in early:
                    left_ms = r["buy_end_ms"] + int(o["left_s"] * 1000)
                    n_att = sum(1 for ps in players if players[ps]["team"] == at and alive(ps, left_ms)
                                and (pos_at(rn, ps, left_ms) or {}).get("lane") == o["to_lane"])
                    u_att = any(u for u in util[rn] if u["team"] == at and u["lane"] == o["to_lane"]
                                and left_ms - 10000 <= u["time_ms"] <= left_ms)
                    sig.append({"to": o["to_lane"], "attackers_seen": n_att, "att_util_there": u_att})
                row["def_left_signals"] = sig
        # ---------------- retake (defence, planted rounds)
        if supported and a["plant_ms"] is not None and a["plant_ms"] < r["end_ms"]:
            pm, ps_site = a["plant_ms"], a["plant_site"]
            alive_def = [ps for ps in players if players[ps]["team"] == dt and alive(ps, pm)]
            anchors, arrivals = [], []
            for ps in alive_def:
                s = pos_at(rn, ps, pm)
                if s and s["lane"] == ps_site:
                    anchors.append(ps)
                    continue
                arr = next((p for p in pos[(rn, ps)] if pm < p["t_ms"] < r["end_ms"] and p["lane"] == ps_site
                            and p["zone"] == "defense" and alive(ps, p["t_ms"])), None)
                if arr:
                    arrivals.append((arr["t_ms"], ps))
            arrivals.sort()
            row["rt_alive"] = len(alive_def)
            row["rt_anchors"] = len(anchors)
            row["rt_arrivals"] = len(arrivals)
            row["rt_first_s"] = round((arrivals[0][0] - pm) / 1000, 1) if arrivals else None
            row["rt_gap12_s"] = round((arrivals[1][0] - arrivals[0][0]) / 1000, 1) if len(arrivals) > 1 else None
            if arrivals:
                first_t, first_ps = arrivals[0]
                second_t = arrivals[1][0] if len(arrivals) > 1 else r["end_ms"]
                fd = next((k for k in kills[rn] if k["victim"] == first_ps and first_t - 1000 <= k["time_ms"] < second_t), None)
                row["rt_first_died_alone"] = fd is not None
                row["rt_util_before"] = any(u for u in util[rn] if u["team"] == dt and u["lane"] == ps_site
                                            and pm <= u["time_ms"] <= first_t + 1000)
            row["rt_defused"] = r["defuse_ms"] is not None
            row["_acc_rt_arrivals"] = d["retake_arrivals"]
            row["_acc_rt_first_s"] = d["retake_first_s"]
            row["_rt_arrivals_list"] = [(round((t - pm) / 1000, 1), label(ps)) for t, ps in arrivals]
            row["_rt_anchor_list"] = [label(ps) for ps in anchors]
            row["_acc_rt_list"] = [(round((o["arrived_ms"] - pm) / 1000, 3), label(o["player_state"])) for o in rotations[rn]
                                   if o["after_plant"] and o["to_lane"] == ps_site]
            spike = [k for k in all_deaths[rn] if k["is_suicide"] and r["explode_ms"] is not None
                     and -200 <= k["time_ms"] - r["explode_ms"] <= 1500  # one spike death is logged +947 ms after the explosion
                     and players.get(k["victim"], {}).get("team") == dt]
            row["spike_deaths_def"] = [(label(k["victim"]), (loadout[rn].get(k["victim"]) or {}).get("buy_tier")) for k in spike]
            late = [k for k in kills[rn] if k["victim_team"] == dt and pm + SPIKE_MS - FULL_DEFUSE_MS < k["time_ms"] < r["end_ms"]]
            row["late_def_deaths"] = [(label(k["victim"]), (loadout[rn].get(k["victim"]) or {}).get("buy_tier")) for k in late]
        # ---------------- economy (both teams)
        for side_key, team in (("att", at), ("def", dt)):
            tiers = Counter()
            for ps in players:
                if players[ps]["team"] != team or (rn, ps) in afk:
                    continue
                l = loadout[rn].get(ps)
                tiers[l["buy_tier"] if l else "none"] += 1
            row[f"{side_key}_buy"] = dict(tiers)
            row[f"{side_key}_buy_label"] = buy_label(tiers, rn, m["rounds_played"])
        out["rounds"].append(row)
    return out


ENTRY_BEFORE_MS = 5000   # entries are looked for from 5 s before the execute ...
ENTRY_AFTER_MS = 10000   # ... to 10 s after the group-entry second


def execute_entries(con, rn, team, site, exec_ms, group_t, players, pos, alive):
    """Entrants of one main execute.

    A player enters when his 1 Hz accepted position (tactic_pos) goes from outside to
    inside the executed site's defense zone inside W = [exec_ms - 5 s, group_t + 10 s];
    the time is refined to the first 128 Hz movement sample inside that zone in the
    preceding second. Players already inside at the start of W are 'inside before'
    and get no entry order (they did not enter with this execute)."""
    w0, w1 = exec_ms - ENTRY_BEFORE_MS, group_t + ENTRY_AFTER_MS
    out, before = [], []
    for ps, p in players.items():
        if p["team"] != team:
            continue
        samples = pos[(rn, ps)]
        prior = [s for s in samples if s["t_ms"] <= w0]
        if prior and prior[-1]["t_ms"] > w0 - 1000 and prior[-1]["lane"] == site and prior[-1]["zone"] == "defense":
            before.append(ps)
            continue
        first = next((s for s in samples if w0 < s["t_ms"] <= w1 and s["lane"] == site and s["zone"] == "defense"), None)
        if first is None:
            continue
        hf = con.execute("""SELECT m.time_ms FROM player_movement m
                JOIN callout_zones z ON z.callout_id = nearest_callout(m.pos_x, m.pos_y)
            WHERE m.player_state=? AND m.time_ms > ? AND m.time_ms <= ? AND z.lane=? AND z.zone='defense'
            ORDER BY m.time_ms LIMIT 1""", [ps, first["t_ms"] - 1000, first["t_ms"], site]).fetchone()
        t = hf[0] if hf else first["t_ms"]
        if alive(ps, t):
            out.append({"player_state": ps, "entry_ms": t, "entry_s1hz": first["t_ms"]})
    out.sort(key=lambda e: e["entry_ms"])
    return out, before


def buy_label(t, rn, rounds_played):
    if rn in (0, 12):
        return "pistol"
    if rn >= 24:
        return "overtime"
    full, light, pistol = t.get("full", 0), t.get("light", 0), t.get("pistol", 0)
    if full >= 4:
        return "full"
    if full >= 2 and pistol >= 2:
        return "split"
    if full == 0 and light <= 1:
        return "eco"
    return "partial"


def clock(t, buy_end):
    s = max(0, -(-(100000 - (t - buy_end)) // 1000))
    return f"{s // 60}:{s % 60:02d}"


# ---------------------------------------------------------------- reporting
def pct(n, d):
    return "—" if not d else f"{n}/{d} ({100 * n / d:.0f}%)"


def summarise(all_matches, me_team):
    L = []
    w = L.append
    rounds = [(mid, r) for mid, m in all_matches.items() if m["supported"] for r in m["rounds"]]
    w("# AI2-D team facts prototype — 13 test replays\n")
    w("Generated by team_facts.py. Counts are rounds (or executes), never ability uses.")
    w("Teams are 'my team' (the team of the 'me' mark in the accepted goldens) and 'opponent'.\n")
    ex = [(mid, r) for mid, r in rounds if r.get("entrants") is not None]
    ent = [(mid, r) for mid, r in ex if r.get("entry1")]
    w(f"## Executes\nmain executes with a group entry: {len(ex)}; with a first entrant inside the window: {len(ent)}")
    w(f"  first entrant already inside before the window (pre_in>0): {sum(1 for _, r in ex if r['pre_in'])}")
    w(f"  entrants inside the window: " + ", ".join(f"{k}: {v}" for k, v in sorted(Counter(r['entrants'] for _, r in ex).items())))
    roles = Counter(r["entry1_role"] for _, r in ent)
    w("  first entrant role: " + ", ".join(f"{k} {v}" for k, v in roles.most_common()))
    leads = [r["support_lead_s"] for _, r in ent if r["support_lead_s"] is not None]
    gaps = [r["support_last_gap_s"] for _, r in ent if r["support_last_gap_s"] is not None]
    w(f"  teammate support utility within 15 s before the first entry: {pct(len(leads), len(ent))}")
    if leads:
        w(f"    first support -> entry, s: median {median(leads):.1f}, p25 {q(leads,.25):.1f}, p75 {q(leads,.75):.1f}")
        w(f"    last support -> entry, s: median {median(gaps):.1f}, p25 {q(gaps,.25):.1f}, p75 {q(gaps,.75):.1f}")
    w(f"  dry entry (no utility at all): {pct(sum(r['dry_entry'] for _, r in ent), len(ent))}; "
      f"entrant's own utility only: {pct(sum(r['self_only'] for _, r in ent), len(ent))}")
    for k, t in (("flash_for_entry_2s", "2 s"), ("flash_for_entry", "3 s"), ("flash_for_entry_5s", "5 s")):
        w(f"  teammate flash/stun from {t} before to 1 s after the entry: {pct(sum(r[k] for _, r in ent), len(ent))}")
    w(f"  entrant's own flash/stun around the entry: {pct(sum(r['self_flash'] for _, r in ent), len(ent))}")
    g2 = [r["second_gap_s"] for _, r in ent if r["second_gap_s"] is not None]
    w(f"  second entrant within the window: {pct(len(g2), len(ent))}; gap s median {median(g2):.1f}, p25 {q(g2,.25):.1f}, p75 {q(g2,.75):.1f}, >3 s {sum(g>3 for g in g2)}")
    md = [r["mate_dist_at_entry_m"] for _, r in ent if r["mate_dist_at_entry_m"] is not None]
    w(f"  nearest alive teammate at the entry, m: median {median(md):.1f}, p25 {q(md,.25):.1f}, p75 {q(md,.75):.1f}, >15 m {sum(x>15 for x in md)}")
    died = [(mid, r) for mid, r in ent if r.get("entry1_died_s") is not None]
    w(f"  entrant died within 5 s of entering: {pct(len(died), len(ent))}; got a kill (−2..+5 s): {pct(sum(r['entry1_kill'] for _, r in ent), len(ent))}")
    if died:
        w(f"    traded within 3 s: {pct(sum(r['entry1_traded_3s'] for _, r in died), len(died))}; within 5 s: {pct(sum(r['entry1_traded_5s'] for _, r in died), len(died))}")
        agree = sum(r["entry1_traded_3s"] == r["entry1_traded_detector"] for _, r in died)
        w(f"    cross-check own 3 s trade vs accepted kill_events.traded: {agree}/{len(died)} agree")
        dm = [r["entry1_death_mate_m"] for _, r in died if r["entry1_death_mate_m"] is not None]
        if dm:
            w(f"    nearest teammate at the entrant's death, m: median {median(dm):.1f}")
    # win rates by support (correlation only)
    for key, txt in (("flash_for_entry", "flash for the entry"), ("dry_entry", "dry entry")):
        a = [r for _, r in ent if r[key]]
        b = [r for _, r in ent if not r[key]]
        w(f"  att win when {txt}: {pct(sum(r['att_won'] for r in a), len(a))} vs not: {pct(sum(r['att_won'] for r in b), len(b))}")
    kinds = Counter()
    for _, r in ex:
        for k in r["exec_kinds"]:
            kinds[k] += 1
    w("  execute window kinds present (rounds): " + ", ".join(f"{k} {v}" for k, v in kinds.most_common()))
    both = sum(1 for _, r in ex if "smoke" in r["exec_kinds"] and "flash" in r["exec_kinds"])
    w(f"  smoke AND flash present: {pct(both, len(ex))}; no smoke: {pct(sum('smoke' not in r['exec_kinds'] for _, r in ex), len(ex))}")
    w("  utility contributors (players) per execute: " + ", ".join(f"{k}: {v}" for k, v in sorted(Counter(r['exec_contributors'] for _, r in ex).items())))
    ed = sum(r.get("exec_deaths", 0) for _, r in rounds)
    et = sum(r.get("exec_deaths_traded3", 0) for _, r in rounds)
    w(f"  attacker deaths −10..+20 s around executes traded within 3 s: {pct(et, ed)}\n")

    pp = [(mid, r) for mid, r in rounds if "pp_util" in r]
    w(f"## Post-plant (attack)\nplanted rounds (plant before round end): {len(pp)}")
    w(f"  any attacker utility after the plant: {pct(sum(r['pp_util'] for _, r in pp), len(pp))}")
    multi = [r for _, r in pp if r["pp_alive5"] >= 3]
    w(f"  >=3 attackers alive 5 s after the plant: {len(multi)}; all in one region: {sum(r['pp_regions5'] == 1 for r in multi)}; one lane: {sum(r['pp_lanes5'] == 1 for r in multi)}")
    sp = [r["pp_max_spread_m"] for r in multi if r["pp_max_spread_m"] is not None]
    if sp:
        w(f"    widest pair distance, m: median {median(sp):.1f}, p25 {q(sp,.25):.1f}, p75 {q(sp,.75):.1f}")
    w(f"  rounds with an attacker death in DefenderSide after the plant: {sum(r['pp_chase_deaths'] > 0 for _, r in pp)}")
    a = [r for _, r in pp if r["pp_util"]]
    b = [r for _, r in pp if not r["pp_util"]]
    w(f"  att win with post-plant utility: {pct(sum(r['att_won'] for r in a), len(a))} vs without: {pct(sum(r['att_won'] for r in b), len(b))}\n")

    w("## Defence setup and rotations")
    dr = [(mid, r) for mid, r in rounds if "def_empty_15" in r]
    w(f"defence rounds: {len(dr)}; with a site empty at 15 s (no defender, no defender utility present): {pct(sum(bool(r['def_empty_15']) for _, r in dr), len(dr))}")
    de = [(mid, r) for mid, r in dr if "exec_into_empty15" in r]
    w(f"  executes that went into a site empty at 15 s: {pct(sum(r['exec_into_empty15'] for _, r in de), len(de))}")
    w("  defenders on the executed site at the execute: " + ", ".join(f"{k}: {v}" for k, v in sorted(Counter(r['def_on_site_at_exec'] for _, r in de).items())))
    w(f"  defender utility in the executed site at the execute (presence or ±10 s): {pct(sum(r['def_util_at_exec'] for _, r in de), len(de))}")
    left = [(mid, r) for mid, r in de if r["def_left_site_early"]]
    w(f"  rounds where a defender left the later-executed site early (rotation detector): {pct(len(left), len(de))}")
    sigs = [s for _, r in left for s in r["def_left_signals"]]
    if sigs:
        w("    attackers seen in the destination lane when leaving: " + ", ".join(f"{k}: {v}" for k, v in sorted(Counter(s['attackers_seen'] for s in sigs).items())))
        w(f"    attacker utility in the destination lane in the 10 s before leaving: {pct(sum(s['att_util_there'] for s in sigs), len(sigs))}")
    w("")
    rt = [(mid, r) for mid, r in rounds if "rt_alive" in r]
    w(f"## Retakes\nplanted rounds: {len(rt)}; with at least one retaker arrival: {pct(sum(r['rt_arrivals'] > 0 for _, r in rt), len(rt))}")
    two = [r for _, r in rt if r["rt_arrivals"] >= 2]
    g = [r["rt_gap12_s"] for r in two]
    if g:
        w(f"  >=2 retakers: {len(two)}; gap between first and second arrival s: median {median(g):.1f}, p25 {q(g,.25):.1f}, p75 {q(g,.75):.1f}, >3 s {sum(x>3 for x in g)}")
    one = [r for _, r in rt if r["rt_arrivals"] >= 1]
    w(f"  first retaker died before the second arrived: {pct(sum(r['rt_first_died_alone'] for r in one), len(one))}")
    w(f"  defender utility in the plant lane before the first arrival: {pct(sum(r['rt_util_before'] for r in one), len(one))}")
    w(f"  defused: {pct(sum(r['rt_defused'] for _, r in rt), len(rt))}")
    sd = [x for _, r in rt for x in r["spike_deaths_def"]]
    ld = [x for _, r in rt for x in r["late_def_deaths"]]
    w(f"  defenders killed by the spike: {len(sd)} (tiers {Counter(t for _, t in sd)}); killed after plant+38 s: {len(ld)} (tiers {Counter(t for _, t in ld)})\n")

    w("## Economy (buy tier at the barrier, AFK-penalised players left out)")
    lab = Counter()
    for _, r in rounds:
        lab[r["att_buy_label"]] += 1
        lab[r["def_buy_label"]] += 1
    w("team-rounds by label: " + ", ".join(f"{k} {v}" for k, v in lab.most_common()))
    sp_r = [(mid, r) for mid, r in rounds if "split" in (r["att_buy_label"], r["def_buy_label"])]
    w(f"rounds with a split buy on either side: {len(sp_r)}")
    w("")
    w("## Composition (roles per team)")
    for mid, m in all_matches.items():
        mine = me_team.get(mid)
        teams = sorted(m["roles"])
        w(f"  {mid} {m['meta']['map_en']}: " + "; ".join(
            f"{'my team' if t == mine else 'opponent'} " + ", ".join(f"{k} {v}" for k, v in sorted(m['roles'][t].items())) for t in teams))
    return "\n".join(L) + "\n"


def q(xs, p):
    xs = sorted(xs)
    i = (len(xs) - 1) * p
    lo = int(i)
    hi = min(lo + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (i - lo)


def me_teams():
    import json
    out = {}
    for f in sorted((ROOT / "tests/golden").glob("*.json")):
        g = json.loads(f.read_text())
        me = [p["key"] for p in g["players"] if p.get("is_me")]
        if me:
            out[f.stem] = me[0].split()[0]
    return out


def detail(mid, m, me):
    L = [f"# {mid} {m['meta']['map_en']} — per-round team facts (my team = {me})", ""]
    for r in m["rounds"]:
        side = "my attack" if r["att"] == me else "my defence"
        L.append(f"R{r['round']:>2} {side:<10} att_won={r['att_won']} exec={r['exec_site']}/{r['exec_class']} plant={r['plant_site']} fake={r['fake_site']}")
        keys = [k for k in r if k not in ("round", "att", "def", "att_won", "exec_site", "exec_class", "plant_site", "fake_site",
                                          "end_ms", "buy_end_ms", "exec_ms", "plant_ms")]
        L.append("    " + "; ".join(f"{k}={r[k]}" for k in keys))
    return "\n".join(L) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--detail", action="append", default=[])
    args = ap.parse_args()
    OUT.mkdir(exist_ok=True)
    replays = sorted(p.name for p in EXPORTS.iterdir() if p.is_dir() and len(p.name) == 8)
    me = me_teams()
    allm = {}
    for rp in replays:
        con = connect(rp)
        allm[rp] = match_facts(con)
        con.close()
        print(rp, "done", flush=True)
    (OUT / "team_facts_summary.txt").write_text(summarise(allm, me), encoding="utf-8")
    for d in args.detail:
        (OUT / f"match_{d}.txt").write_text(detail(d, allm[d], me[d]), encoding="utf-8")
    import pickle
    with open(DB_DIR / "team_facts.pkl", "wb") as f:   # outside OneDrive, for crosscheck.py
        pickle.dump(allm, f)


if __name__ == "__main__":
    main()
