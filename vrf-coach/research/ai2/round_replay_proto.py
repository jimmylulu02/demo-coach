"""AI2-9b per-round dual replay prototype (docs/ROUND_REPLAY.md), fix round 8 (re-check d74362c).

The pipeline below is the one production follows (ROUND_REPLAY A.4, F.1-F.3):

  1 facts     RoundData + Life: the raw round timeline of one round, read once from the engine tables while
              they exist (before export removal and compact()), shared by both teams. Life is the replay's own
              alive-at-event projection (M2: exact death / revive order, tie rule in Life).
  2 registry  one validated event registry per round (K1-K12). Every check row is classed SV (source
              verification against an independent input, witness required), PP (projection parity: engine row
              vs coach DTO or scene), INV (arithmetic / structural invariant) or AV (availability: present /
              absent with a reason code). One claim validity test (`claim_ok` over complete prerequisite keys)
              gates general moments, scene moments, pane selection and fallbacks (H2).
  3 views     one candidate view per TA-1 bad unit of the round, each with its own fallback chain
              (sim -> separately validated cue -> text, H2/H4), its own correction anchor and its own capped
              moment selection (M1). Rounds with no bad unit get `none`; unassessed rounds get `not_assessed`.
  4 row       team_round_replay v3: the versioned, account-free projection (H1, C1). Moments are stored once per
              round with every component's key and timestamp; views carry coordinate-free simulation metadata
              (enemy/reference timestamps, overlay types, objective state) and reference team_schematics once
              under its declared owner (L1). team_schematics holds the scene (both element layers, coordinates
              at 5 decimals, local only) and its script.
  5 render    render_round(row, cx): pure zh-CN / en render from the JSON-round-tripped row plus the named
              report projection and referenced scripts only — never from the builder's drawing payloads (H1).
  6 assemble  assemble_team(store, team, lang): the reader-side assembler (round 8, H1). Its only inputs are the
              persisted store (team_round_replay rows, team_schematics scenes and scripts, the round's replay
              tracks, the match's player / map metadata), the coach report it names and the static map reference.
              It derives every drawing payload (simulation, cue, static fallback), clock and evidence at read time.
              The page loads its output; the builder-present response is only the parity oracle.

and writes a self-contained site (HTML, per-round JSON, real agent icons and minimaps) to
$VRF_COACH_HOME/qa/AI2-9b/, served over http on 127.0.0.1. That folder holds coordinates and stays outside
OneDrive. This file holds none.

Usage (env loaded, request cache from team_assessment.py --build):
    python research/ai2/round_replay_proto.py             # build the site, print the per-round survey
    python research/ai2/round_replay_proto.py --serve     # build, then serve on http://127.0.0.1:8779/
    python research/ai2/round_replay_proto.py --selftest  # headless Chrome drives the site (needs a build)
    python research/ai2/round_replay_proto.py --shots     # headless Chrome screenshots into the QA folder
    python research/ai2/round_replay_proto.py --survey    # every match in the request cache: states, checks,
                                                          # bytes, narration bodies, real-data fixtures
    python research/ai2/round_replay_proto.py --fixtures  # synthetic fixtures only (no replay data)
    python research/ai2/round_replay_proto.py --diff      # visible changes against the signed-off site copy
"""
import argparse
import collections
import contextlib
import copy
import csv
import gzip
import http.server
import json
import re
import shutil
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from functools import partial
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'llm'))
import schematics as S  # noqa: E402
import animated_proto as A  # noqa: E402
import team_assessment as TA  # noqa: E402
from coach import assessment  # noqa: E402

OUT = S.HOME / 'qa' / 'AI2-9b'
FIX_QA = S.HOME / 'qa' / 'AI2-9b-fix'
TEMPLATE = HERE / 'round_replay_proto.html'
LANG = 'zh-CN'
LANGS = ('zh-CN', 'en')
MATCHES = ('03a473ff', '1a35fead')       # listed on the index page
SITE_EXTRA = ('4a1fad2d',)               # built for the self-test only (death / revive before D), not listed
NOTRACKS = ('03a473ff', 'Blue', 13)       # round 8: the assembler-only response with replay tracks withheld
PORT = 8779
STEP_MS = 200
DRAW = True        # --survey turns off the static SVGs (no site is written)
WRITE_GOLDENS = False   # --write-goldens (TA-2b)

PROJ_V = 3                     # team_round_replay projection version (H1, C1): the round-7 shape (sm, star_to, S17)
                               # with the round-8 rules (C2 utility witness, C3 S13 classes); a reader shows the
                               # "old data, re-import" state for any other version (in practice 1 and 2)
RULES_V = 'round-replay/8'     # the rule set PROJ_V 3 stands for (documentation; not stored per row)
COORD_DP = 5                   # 3.6: map coordinates are persisted and compared at 5 decimals
S17_STREAM_ONLY = False        # fixture control only: the round-7 S17 rule (replay stream alone), never set in a build
CAP, CAP_HARD = 6, 8           # M1: reserved + general moments up to 6; the view's scene moments up to 8
MERGE_EXEC_MS = 1500           # an execute and its entry this close are one moment (both components kept)
CUE_TAIL_MS = 6000             # a static ghost / generic flash cue stays this long after its moment in the round view
END_TOL_MS = 100               # K10/K11: a terminal defuse / detonation lies in [end - 100 ms, end]
WITNESS_MS = 100               # K1w: a kill's lethal damage RPC lies in [t, t + 100 ms]
GRACE_MS = 50                  # the detector's alive grace (player_alive_spans end 50 ms after a death): PP only
MATE_TOL_M = 2.7               # K5: DTO nearest-teammate distance (1 s samples) vs frames, 2 steps at 6.75 m/s
RETAKE_MIN_DELAY_MS = 1000     # S17: a retake simulation delays the first arrival by at least 1 s
RETAKE_TOGETHER_MS = 1000      # S17 first_alone (TA-2b ruling 5): the first two corrected arrivals within 1 s
TRADE_GAIN_M = 2.0             # S17: the held trader is at least 2 m nearer the victim than in the replay
SIM_SPAN_MAX_MS = 60000        # M4: a simulation script spans at most 60 s from its fork
COUNTED = {'smoke', 'flash', 'molly', 'stun', 'wall', 'recon', 'trap'}   # pf_counted (81_player_facts.sql)
SV, PP, INV, AV = 'SV', 'PP', 'INV', 'AV'

# M1 priority (lower first). Reserved moments (round end, first blood, the view's anchor, a verified plant) are
# admitted before everything else; scene secondaries come after the general fill and give way first.
PRIO = {'clutch': 4, 'entry': 5, 'exec': 5.5, 'untraded': 6, 'trade_kill': 6, 'arrival': 7, 'left_early': 7,
        'setup15': 7}
SCENE_PRIO = {'arrival_n': 6.5, 'death': 6.6, 'anchor_death': 6.6, 'kill_exec': 6.6, 'death_trade': 6.6,
              'untraded3': 6.7, 'util': 6.8}
KIND_ORDER = ['end', 'first_blood', 'exec', 'entry', 'plant', 'clutch', 'untraded', 'trade_kill', 'left_early',
              'arrival', 'setup15', 'death_trade', 'death', 'anchor_death', 'kill_exec', 'arrival_n', 'util',
              'untraded3']
STATE_RANK = {'sim': 0, 'cue': 1, 'text': 2}
PLACE_RANK = {'card': 0, 'list': 1, 'list_hidden': 1, 'trend': 2}


def other_team(team):
    return 'Blue' if team == 'Red' else 'Red'


def korder(kind):
    return KIND_ORDER.index(kind) if kind in KIND_ORDER else 99


# ---- checks -----------------------------------------------------------------------------------------------
class Chk:
    """Check rows (code, class, ok, what, detail). Class: SV source verification, PP projection parity,
    AV availability (never a failure; it records why something is absent)."""

    def __init__(self):
        self.rows = []

    def __call__(self, code, cls, ok, what, detail=''):
        self.rows.append((code, cls, bool(ok), what, str(detail)))
        return bool(ok)

    def failed(self):
        return [r for r in self.rows if r[1] != AV and not r[2]]


# ---- M2: the replay's alive-at-event projection ------------------------------------------------------------
NOT_REVIVE_GAP_MS = 3000       # 60_detector_base.sql: dead_until = death + 3000 without the player's own ultimate
SELF_REVIVE_ULT_MS = 15000     # Phoenix / KAY/O: their own ultimate this long before the death keeps a span a revive
SELF_REVIVE_AGENTS = ('Phoenix', 'KAY/O')


def not_a_revive(team_of, agent_of, ults, ps, death, start):
    """LIFE-3i: the span of ps starting at `start` after the death at `death` is not a revive (Life's exception).
    ults: (player, time) characterUltimateUsed casts."""
    if start - death != NOT_REVIVE_GAP_MS or ps not in team_of:
        return False

    def cast(who, lo_t, hi_t):
        return any(p == who and lo_t <= t <= hi_t for p, t in ults)
    mates = [p for p, tm in team_of.items() if p != ps and tm == team_of[ps] and agent_of.get(p) == 'Sage']
    if cast(ps, death, start) or any(cast(p, death, start) for p in mates):
        return False
    return not (agent_of.get(ps) in SELF_REVIVE_AGENTS and cast(ps, death - SELF_REVIVE_ULT_MS, death - 1))


class Life:
    """Who is alive at a time t, for one round.

    Deaths: every kill_events row of the round with time <= round end (enemy kills only: kill_events drops suicides
    and team kills).
    Revive: the next player_alive_spans span of the same player that starts after the death and at or before the
    round end. Exception (LIFE-3s, LIFE-3i): a span that starts exactly 3,000 ms after the death (the detector's
    default dead_until, no tolerance) is not a revive when neither the player nor a teammate Sage has a
    characterUltimateUsed in [death, span start], and the player is not Phoenix or KAY/O with their own
    characterUltimateUsed in the 15,000 ms before the death; the player stays dead until the next qualifying span.
    Replay frames inside that span, within the round's window (to round end + 3 s), are dead with no position
    (pipeline/sql/80_replay.sql replay_not_revived).
    Presence: a player counts only while a player_alive_spans span covers t (a disconnected player has none).
    Tie rule: at time t every death with t_death <= t is applied, then every revive with start <= t (a death and
    a revive at the same millisecond leave the player alive). A player killed at exactly t is dead at t: the
    kill that triggers a moment is part of the state at that moment.
    The detector's 50 ms grace (player_alive_spans end 50 ms after a death, pf_alive) is NOT used here; it is
    reconciled separately in the K9 projection-parity row."""

    def __init__(self, team_of, deaths, spans, lo, end, ults=(), agent_of=None):
        self.team_of = team_of
        agent_of = agent_of or {}
        self.spans = collections.defaultdict(list)      # ps -> [(alive_from, alive_until)]: present in the round at all
        for ps, a, b in spans:
            self.spans[ps].append((a, b))
        self.events = collections.defaultdict(list)     # ps -> [(t, 0 death | 1 revive)]
        for t, ps in deaths:
            if t <= end:
                self.events[ps].append((t, 0))
        for ps in self.events:
            dts = sorted(t for t, k in self.events[ps] if k == 0)
            for d in dts:
                nxt = [a for p2, a, b in spans if p2 == ps and d <= a <= end and a >= lo
                       and not not_a_revive(team_of, agent_of, ults, ps, d, a)]
                if nxt and not any(d < d2 < min(nxt) for d2 in dts):
                    self.events[ps].append((min(nxt), 1))
        for ps in self.events:
            self.events[ps] = sorted(set(self.events[ps]))

    @classmethod
    def of(cls, inp):
        deaths = [(k['time_ms'], k['victim']) for k in inp.kills if not k['post_round']]
        return cls(inp.team_of, deaths, inp.spans, inp.start, inp.end, inp.ults, inp.agent_of)

    def alive_ps(self, ps, t):
        if not any(a <= t < b for a, b in self.spans.get(ps, ())):
            return False      # not in the game at t (disconnected, or after a death's span end)
        state = True
        for tt, kind in self.events.get(ps, ()):
            if tt > t:
                break
            state = kind == 1
        return state

    def alive(self, team, t):
        return sorted(ps for ps, tm in self.team_of.items() if tm == team and self.alive_ps(ps, t))

    def revived(self, ps):
        return [t for t, k in self.events.get(ps, ()) if k == 1]


# ---- 1 facts: raw round inputs (pre-compact, shared by both teams) ------------------------------------------
KILL_COLS = ['kill_id', 'time_ms', 'killer', 'killer_team', 'victim', 'victim_team', 'opening', 'traded', 'traded_ms',
             'trade_kill', 'victim_teammates_alive', 'killer_team_alive', 'post_plant', 'post_round']


def table_dict(rp, sql, args):
    cur = rp.con.execute(sql, args)
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


class RoundData:
    """Everything the registry and the player read about one round. `inp` holds plain data only (so fixtures
    can deep-copy and mutate it); geometry goes through `geo`."""

    def __init__(self, rp, r):
        self.rp, self.r = rp, r
        q = rp.con.execute
        self.rr = dict(rp.rounds[r])
        ro = table_dict(rp, 'SELECT * FROM rounds WHERE round_number = ?', [r - 1])[0]
        lo, hi = ro['start_ms'], ro['next_start_ms'] or 10 ** 15
        frames = collections.defaultdict(list)
        for ps, t, u, v, a, al in q('SELECT player_state, t, u, v, angle, alive FROM replay_frames WHERE round_number = ? '
                                    'ORDER BY player_state, t', [r - 1]).fetchall():
            frames[ps].append((t, u, v, a, bool(al)))
        teams = sorted({p['team'] for p in rp.players.values()})
        rf = {row['team']: row for row in table_dict(rp, 'SELECT * FROM team_retake_facts WHERE round_number = ?', [r - 1])}
        self.inp = SimpleNamespace(
            r=r, start=lo, next_start=hi, buy_end=self.rr['buy_end_ms'], end=self.rr['end_ms'],
            attacker=self.rr['attacker_team'], winner=ro['winning_team'], result=ro['result'], result_ms=ro['result_ms'],
            defuse_ms=ro['defuse_ms'], explode_ms=ro['explode_ms'],
            plant=rp.plant.get(r), plant_replay=self.rr['plant_ms'], plant_site=self.rr['plant_site'],
            plant_uv=(self.rr['plant_u'], self.rr['plant_v']),
            team_of={ps: p['team'] for ps, p in rp.players.items()},
            agent_of={ps: p['agent'] for ps, p in rp.players.items()},
            eng={ps: p['eng'] for ps, p in rp.players.items()},
            frames=dict(frames),
            kills=[dict(zip(KILL_COLS, row)) for row in q(
                f"SELECT {', '.join(KILL_COLS)} FROM kill_events WHERE round_number = ? ORDER BY time_ms, kill_id", [r - 1]).fetchall()],
            rkills=rp.replay_kills(r),
            witness=q('SELECT time_ms, damager_player_state, victim_player_state FROM damage_events WHERE killed '
                      'AND time_ms >= ? AND time_ms < ? ORDER BY time_ms', [lo, hi]).fetchall(),
            spans=q('SELECT player_state, alive_from, alive_until FROM player_alive_spans WHERE alive_from < ? '
                    'AND alive_until > ? ORDER BY player_state, alive_from', [hi, lo]).fetchall(),
            spike=q('SELECT kind, t FROM spike_events WHERE t >= ? AND t < ? ORDER BY t', [lo, hi]).fetchall(),
            # LIFE-3i: Life's revive exception (no account IDs)
            ults=q('SELECT player_state, time_ms FROM player_ult_casts WHERE time_ms >= ? AND time_ms < ? '
                   'ORDER BY time_ms, player_state', [lo - SELF_REVIVE_ULT_MS, hi]).fetchall(),
            util=q('SELECT util_seq, t, player_state, kind, lane FROM replay_utility WHERE round_number = ? ORDER BY t, util_seq',
                   [r - 1]).fetchall(),
            util_uv={seq: (u, v) for seq, u, v in q('SELECT util_seq, u, v FROM replay_utility WHERE round_number = ?',
                                                     [r - 1]).fetchall()},
            # C2: the independent side of a utility effect (the tactical record S8 matches on actor, time, kind,
            # lane and position); the replay stream alone is at most PP
            tutil=q('SELECT player_state, time_ms, kind, lane, x, y FROM tactic_utility WHERE round_number = ? '
                    'ORDER BY time_ms, player_state', [r - 1]).fetchall(),
            active={seq: (a, b) for seq, a, b in q('SELECT util_seq, min(on_t), max(off_t) FROM replay_utility_active '
                                                   'WHERE round_number = ? GROUP BY 1', [r - 1]).fetchall()},
            active_rows=q('SELECT util_seq, on_t, off_t FROM replay_utility_active WHERE round_number = ?', [r - 1]).fetchall(),
            tpos=q('SELECT t_ms, player_state, lane FROM tactic_pos WHERE round_number = ? ORDER BY player_state, t_ms',
                   [r - 1]).fetchall(),
            exec={t: exec_row(rp, r, t) for t in teams},
            entrants=q('SELECT team, entry_order, player, entry_ms FROM team_entrants WHERE round_number = ? '
                       'ORDER BY team, entry_order', [r - 1]).fetchall(),
            arrivals=q('SELECT team, arrival_order, player, arrival_ms FROM team_retake_arrivals WHERE round_number = ? '
                       'ORDER BY team, arrival_order', [r - 1]).fetchall(),
            retake={t: {k: rf[t][k] for k in ('plant_site', 'plant_ms', 'alive', 'anchor_players', 'util_before', 'first_alone')}
                    for t in rf},
            left=q('SELECT team, defender, from_lane, to_lane, left_ms, arrived_ms, attackers_seen, att_util_there '
                   'FROM team_left_early WHERE round_number = ?', [r - 1]).fetchall(),
            empty15={t: (list(e) if e is not None else None) for t, e in q(
                'SELECT team, def_empty15 FROM team_round_facts WHERE round_number = ?', [r - 1]).fetchall()},
            lanes=sorted({c['lane'] for c in rp.callouts if c['lane'] in ('A', 'B', 'C')}),
        )
        self._geo = {}
        self.reg = None

    def geo(self, uv):
        key = (round(uv[0], 6), round(uv[1], 6))
        if key not in self._geo:
            c = self.rp.callout_at(uv)
            self._geo[key] = (c['lane'], c['zone'])
        return self._geo[key]

    def registry(self):
        if self.reg is None:
            self.reg = build_registry(self.inp, self.geo)
        return self.reg

    def payload(self):
        """Drawing data for the page (coordinates: QA folder only). Production reads replay_* tables."""
        rp, rr = self.rp, self.rr
        lo = rr['buy_end_ms'] - 2000
        tracks = {ps: [[t, None if u is None else round(u, 5), None if v is None else round(v, 5),
                        None if a is None else round(a), bool(al)] for t, u, v, a, al in fr if t >= lo]
                  for ps, fr in self.inp.frames.items()}
        kidx = A.kill_index(rp, self.r)
        kills = [{'id': kidx.get((t, k, v)), 't': t, 'killer': k, 'victim': v, 'ku': ku, 'kv': kv, 'vu': vu, 'vv': vv}
                 for t, k, v, ku, kv, vu, vv in self.inp.rkills]
        util = []
        for seq, t, end_t, ps, kind, u, v, shape, rad, ang, length in rp.con.execute(
                'SELECT util_seq, t, end_t, player_state, kind, u, v, shape, radius_m, angle, length_m FROM replay_utility '
                'WHERE round_number = ? ORDER BY t', [self.r - 1]).fetchall():
            on = sorted([a, b] for s2, a, b in self.inp.active_rows if s2 == seq)
            util.append({'seq': seq, 't': t, 'player': ps, 'kind': kind, 'u': u, 'v': v, 'shape': shape,
                         'r': None if rad is None else rp.m_to_u(rad), 'angle': ang,
                         'len': None if length is None else rp.m_to_u(length), 'on': on})
        plant = self.inp.plant if self.inp.plant is not None and self.inp.plant < rr['end_ms'] else None
        return {'r': self.r, 'step': STEP_MS, 'tracks': tracks, 'kills': kills, 'utility': util,
                'round': {'buy_end': rr['buy_end_ms'], 'end': rr['end_ms'], 'plant': plant,
                          'pu': rr['plant_u'], 'pv': rr['plant_v'], 'defuse': rr['defuse_ms'], 'explode': rr['explode_ms']}}


def exec_row(rp, r, team):
    rows = table_dict(rp, 'SELECT * FROM team_exec_facts WHERE round_number = ? AND team = ?', [r - 1, team])
    return rows[0] if rows else None


# frame helpers over inp (plain data)
def frame_at(inp, ps, t, max_age=STEP_MS):
    """Latest alive frame at or before t, at most max_age old, with a position."""
    best = None
    for f in inp.frames.get(ps, ()):
        if f[0] > t:
            break
        best = f
    if best and best[4] and best[1] is not None and t - best[0] <= max_age:
        return best
    return None


def frames_in(inp, ps, t0, t1):
    return [f for f in inp.frames.get(ps, ()) if t0 <= f[0] <= t1 and f[4] and f[1] is not None]


def in_zone(geo, f, lane, zone=None):
    ln, zn = geo(f[1:3])
    return ln == lane and (zone is None or zn == zone)


# ---- 2 registry (K1-K12) ------------------------------------------------------------------------------------
class Registry:
    def __init__(self, r):
        self.r = r
        self.ev = {}
        self.first = None
        self.life = None
        self.missing = []        # (code, what): AV rows for events that are absent

    def add(self, eid, kind, t, actors, f=None):
        e = {'id': eid, 'kind': kind, 't': int(t), 'actors': list(actors), 'f': dict(f or {}), 'rows': []}
        self.ev[eid] = e
        return e

    @staticmethod
    def chk(e, code, cls, ok, what, detail=''):
        e['rows'].append((code, cls, bool(ok), what, str(detail)))
        return bool(ok)

    def ok(self, eid):
        e = self.ev.get(eid)
        return e is not None and all(r[2] for r in e['rows'] if r[1] != AV)

    def rows(self):
        return [r for e in self.ev.values() for r in e['rows']]


def result_key_engine(res):
    s = (res or '').lower()
    if 'defus' in s:
        return 'defuse'
    if 'deton' in s or 'explo' in s or 'bomb' in s:
        return 'detonate'
    if 'elim' in s:
        return 'elimination'
    if 'time' in s:
        return 'time'
    return s or 'unknown'


def build_registry(inp, geo):
    """K1-K12 over plain inputs. SV rows compare against an input the engine row was not derived from (damage
    RPCs, replay frames, the spike enum vs geometry, the round-result RPC, raw tactical samples, active effects);
    PP rows (coach DTO parity) are added per view in `parity`."""
    R = Registry(inp.r)
    life = R.life = Life.of(inp)
    end, buy, att = inp.end, inp.buy_end, inp.attacker
    dfn = other_team(att) if att else None
    team_of, eng = inp.team_of, inp.eng
    by_eng = {v: k for k, v in eng.items()}
    elig = [k for k in inp.kills if not k['post_round'] and k['killer'] is not None and k['killer'] != k['victim']
            and k['time_ms'] <= end]
    elig.sort(key=lambda k: (k['time_ms'], k['kill_id']))
    # kills: witness (K1w), untraded recompute (K5), trade pair (K6)
    for k in elig:
        t = k['time_ms']
        e = R.add(f"kill:{k['kill_id']}", 'kill', t, [eng[k['killer']], eng[k['victim']]], {'kid': k['kill_id']})
        w = [x for x in inp.witness if x[2] == k['victim'] and x[1] == k['killer'] and t <= x[0] <= t + WITNESS_MS]
        R.chk(e, 'K1w', SV, bool(w), 'lethal damage RPC by the killer on the victim within 100 ms (damage_events)',
              f'{len(w)} RPC')
        rk = [x for x in inp.rkills if x[0] == t and x[1] == k['killer'] and x[2] == k['victim']]
        e['f']['drawable'] = len(rk) == 1 and None not in rk[0][3:7]
        vt = team_of[k['victim']]
        raw_trade = [x for x in inp.kills if x['victim'] == k['killer'] and x['killer'] is not None
                     and team_of.get(x['killer']) == vt and t < x['time_ms'] <= t + S.TRADE_WINDOW_MS]
        rpc = [x[0] for x in inp.witness if x[2] == k['killer'] and x[1] is not None and team_of.get(x[1]) == vt
               and t < x[0] <= t + S.TRADE_WINDOW_MS + WITNESS_MS]
        strict = any(x <= t + S.TRADE_WINDOW_MS for x in rpc)     # an RPC lags its kill by 0-100 ms: at the 3 s edge
        u = R.add(f"untraded:{k['kill_id']}", 'claim', t, [])      # the raw kill may fall either side of it
        R.chk(u, 'K5', SV, bool(raw_trade) == bool(k['traded']) and strict <= bool(raw_trade) <= bool(rpc),
              'traded within 3 s: raw kills and kill_events.traded agree, damage RPCs agree up to their 100 ms lag',
              f"raw {len(raw_trade)} rpc {len(rpc)} (strict {strict}) flag {k['traded']}")
        u['f']['untraded'] = not raw_trade
        av = [x for x in elig if x['killer'] == k['victim'] and team_of[x['victim']] == team_of[k['killer']]
              and t - S.TRADE_WINDOW_MS <= x['time_ms'] < t]
        av.sort(key=lambda x: (x['time_ms'], x['kill_id']))
        tr = R.add(f"trade:{k['kill_id']}", 'claim', t, [])
        tr['f']['avenged'] = av[-1]['kill_id'] if av else None
        R.chk(tr, 'K6', SV, bool(av) == bool(k['trade_kill']),
              'trading kill: the latest avenged death in [t-3 s, t) re-derived from raw kills agrees with trade_kill',
              f"{len(av)} candidates, flag {k['trade_kill']}")
        if av:
            R.chk(tr, 'K6', SV, any(x[2] == av[-1]['victim'] and x[1] == av[-1]['killer']
                                    and av[-1]['time_ms'] <= x[0] <= av[-1]['time_ms'] + WITNESS_MS for x in inp.witness),
                  'the avenged death has its own damage RPC witness')
    # K1 first kill
    if elig:
        k = elig[0]
        R.first = k['kill_id']
        fb = R.add(f'fb:{inp.r}', 'claim', k['time_ms'], [])
        opp = [x for x in inp.witness if x[0] <= end + WITNESS_MS and x[1] in team_of and x[2] in team_of
               and team_of[x[1]] != team_of[x[2]]]
        e0 = min(opp, default=None)
        R.chk(fb, 'K1', SV, e0 is not None and e0[2] == k['victim'] and e0[1] == k['killer']
              and k['time_ms'] <= e0[0] <= k['time_ms'] + WITNESS_MS,
              'first kill: the earliest opposing lethal RPC of the round is this kill', f'{e0 and e0[0] - k["time_ms"]} ms')
    else:
        R.missing.append(('K1', 'no eligible kill'))
    # K2 / K3 execute and entry (attacking team)
    ex = inp.exec.get(att) if att else None
    if ex and ex['exec_ms'] is not None:
        t, site = ex['exec_ms'], ex['site']
        e = R.add(f'exec:{inp.r}', 'exec', t, [], {'site': site, 'kinds': sorted(ex['exec_kinds'] or []), 'team': att})
        # engine (75_tactics_2_rounds.sql): group entry = the first second at which >= min(3, alive) attackers are in
        # the site defense zone within 10 s; execute = that second, pulled back <= 8 s to the first attacking smoke /
        # flash / molly / stun / wall in the site. Re-checked on 200 ms frames and the replay utility stream.
        alive_t = life.alive(att, t)
        alive_late = life.alive(att, min(t + 8000, end))
        need = max(2, min(3, len(alive_late)))     # the group entry lies in [exec, exec + 8 s]: its alive count is between
        in_site, near = set(), False
        for ps in [p2 for p2, tm in team_of.items() if tm == att]:
            for f in frames_in(inp, ps, t - 1000, min(t + 20000, end)):
                if life.alive_ps(ps, f[0]) and in_zone(geo, f, site, 'defense'):
                    in_site.add(ps)
                    near = near or f[0] <= t + 1200
        R.chk(e, 'K2', SV, len(alive_t) >= 2 and need >= 2 and len(in_site) >= need,
              'group presence: 2+ attackers alive and >= min(3, alive) of them in the site defense zone within 20 s (frames)',
              f"alive {len(alive_t)}/{len(alive_late)}, in {site} {len(in_site)}")
        util_t = any(team_of.get(p2) == att and ln == site and kd in ('smoke', 'flash', 'molly', 'stun', 'wall')
                     and t - 1000 <= tt <= t + 1000 for _, tt, p2, kd, ln in inp.util)
        R.chk(e, 'K2', SV, near or util_t,
              'execute time: an attacker in the site defense zone (frames, -1 s .. +1.2 s) or an attacking smoke / flash / '
              'molly / stun / wall in the site lane within 1 s (replay utility stream)', f'frames {near}, utility {util_t}')
        if ex['entry_ms'] is not None and ex['entry_first'] in by_eng:
            ps, te = by_eng[ex['entry_first']], ex['entry_ms']
            kills_e = [x for x in elig if x['killer'] == ps and te - 2000 <= x['time_ms'] <= te + 5000]
            en = R.add(f'entry:{inp.r}', 'entry', te, [ex['entry_first']],
                       {'site': site, 'team': att, 'dry': bool(ex['entry_dry']), 'died_s': ex['entry_died_s'],
                        'traded': ex['entry_traded_3s'],
                        'kill_off': (kills_e[0]['time_ms'] - te) if kills_e else None,
                        'support_last_s': ex['entry_support_last_s']})
            R.chk(en, 'K3', SV, te < end and any(in_zone(geo, f, site, 'defense') and life.alive_ps(ps, f[0])
                                                 for f in frames_in(inp, ps, te - 1000, te + 1200)),
                  'entrant in the site defense zone while alive (frames, -1 s .. +1.2 s: the engine time is a tactical second), '
                  'before the round end')
            first = [x for x in inp.entrants if x[0] == att and x[1] == 1]
            R.chk(en, 'K3', PP, len(first) == 1 and first[0][2] == ex['entry_first'] and first[0][3] == te,
                  'entrant = the team_entrants first row (deterministic order by entry_order)')
            if kills_e:
                R.chk(en, 'K3', SV, R.ok(f"kill:{kills_e[0]['kill_id']}"), 'the entry kill is a witnessed kill')
    elif att:
        R.missing.append(('K2', 'no execute row'))
    # K4 plant
    p = inp.plant
    if p is not None and p < end:
        e = R.add(f'plant:{inp.r}', 'plant', p, [], {'site': inp.plant_site,
                                                       'alive': {tm: len(life.alive(tm, p)) for tm in set(team_of.values())},
                                                       'team': att})
        R.chk(e, 'K4', SV, inp.plant_replay is not None and abs(inp.plant_replay - p) <= 50,
              'plant time: spikePlanted (engine) vs TimedBomb spawn (replay) within 50 ms',
              f'{None if inp.plant_replay is None else inp.plant_replay - p} ms')
        R.chk(e, 'K4', SV, inp.plant_uv[0] is not None and geo(inp.plant_uv)[0] == inp.plant_site,
              'plant site: the PlantedAtSite enum agrees with the callout under the spike position')
    # K10 terminal events
    n_def = sum(1 for k, _ in inp.spike if k == 'spikeDefused')
    n_exp = sum(1 for k, _ in inp.spike if k == 'spikeExploded')
    if inp.defuse_ms is not None:
        e = R.add(f'defuse:{inp.r}', 'defuse', inp.defuse_ms, [])
        R.chk(e, 'K10', SV, n_def == 1, 'one spikeDefused event in the round window', n_def)
        R.chk(e, 'K10', SV, end - END_TOL_MS <= inp.defuse_ms <= end, 'defuse in [end - 100 ms, end] (phase stream)',
              f'{inp.defuse_ms - end} ms')
        R.chk(e, 'K10', SV, p is not None and p < inp.defuse_ms, 'defuse after the plant')
    if inp.explode_ms is not None:
        if inp.explode_ms > end + END_TOL_MS:
            R.missing.append(('K10', f'detonation {inp.explode_ms - end} ms after the round end: not terminal'))
        else:
            e = R.add(f'explode:{inp.r}', 'explode', inp.explode_ms, [])
            R.chk(e, 'K10', SV, n_exp == 1, 'one spikeExploded event in the round window', n_exp)
            R.chk(e, 'K10', SV, end - END_TOL_MS <= inp.explode_ms <= end, 'detonation in [end - 100 ms, end]',
                  f'{inp.explode_ms - end} ms')
            R.chk(e, 'K10', SV, p is not None and abs(inp.explode_ms - p - S.SPIKE_S * 1000) <= 300,
                  'detonation 45 s after the plant (within 300 ms)')
    # K11 round end
    res = result_key_engine(inp.result)
    e = R.add(f'end:{inp.r}', 'end', end, [], {'res': res, 'winner': inp.winner})
    if res == 'elimination':
        loser = other_team(inp.winner)
        ev_ok = not life.alive(loser, end) and bool(life.alive(inp.winner, end))
        R.chk(e, 'K11', SV, ev_ok, 'elimination: the loser has nobody alive at the end, the winner somebody (Life)',
              f"loser {len(life.alive(loser, end))} winner {len(life.alive(inp.winner, end))}")
    elif res == 'defuse':
        R.chk(e, 'K11', SV, R.ok(f'defuse:{inp.r}') and inp.winner != att, 'defuse: a verified terminal defuse, defenders win')
    elif res == 'detonate':
        R.chk(e, 'K11', SV, R.ok(f'explode:{inp.r}') and inp.winner == att, 'detonation: a verified terminal detonation, attackers win')
    elif res == 'time':
        R.chk(e, 'K11', SV, (p is None or p >= end) and end - buy >= 99000 and inp.winner != att,
              'time: no plant, the round ran >= 99 s, defenders win')
    else:
        R.chk(e, 'K11', SV, False, f'unknown round result {inp.result!r}')
    R.chk(e, 'K11', SV, inp.result_ms is not None and abs(inp.result_ms - end) <= 1000,
          'the round-result RPC lies within 1 s of the phase change', f'{None if inp.result_ms is None else inp.result_ms - end} ms')
    term = 'defuse' if res == 'defuse' else 'explode' if res == 'detonate' else None
    if term and R.ok(f'{term}:{inp.r}'):
        e['f'].update(term=term, term_t=R.ev[f'{term}:{inp.r}']['t'])
    # K9 clutch start (Life), first per team
    done = set()
    for k in sorted([k for k in inp.kills if not k['post_round'] and k['time_ms'] <= end], key=lambda k: (k['time_ms'], k['kill_id'])):
        vt, tk = team_of[k['victim']], k['time_ms']
        if vt in done:
            continue
        left = life.alive(vt, tk)
        if len(left) != 1:
            continue
        done.add(vt)
        kt = other_team(vt)
        opp = life.alive(kt, tk)
        e = R.add(f"clutch:{k['kill_id']}", 'clutch', tk, [eng[left[0]]], {'team': vt, 'n_opp': len(opp), 'kid': k['kill_id']})
        bad = seen = 0
        for ps in team_of:
            f = next((f for f in inp.frames.get(ps, ()) if tk < f[0] <= tk + STEP_MS + 20), None)
            if f is None:
                continue
            seen += 1
            bad += f[4] != life.alive_ps(ps, f[0])
        R.chk(e, 'K9', SV, seen > 0 and bad == 0 and bool(opp), 'alive states: at least one post-kill frame witness and every first '
              'frame after the kill agrees with Life at its own timestamp; the other side has someone alive',
              f'{seen} frames, {bad} disagree, {len(left)}v{len(opp)}')
        if k['killer'] is not None and k['killer'] != k['victim'] and k['victim_teammates_alive'] is not None:
            grace = lambda tm: sum(1 for x in inp.kills if x['victim'] != k['victim'] and team_of[x['victim']] == tm  # noqa: E731
                                   and tk - GRACE_MS < x['time_ms'] <= tk)
            R.chk(e, 'K9', PP, k['victim_teammates_alive'] == len(left) + grace(vt) and k['killer_team_alive'] == len(opp) + grace(kt),
                  "engine counts = Life counts + deaths inside the detector's 50 ms grace",
                  f"engine {k['victim_teammates_alive']}v{k['killer_team_alive']}, life {len(left)}v{len(opp)}, "
                  f"grace {grace(vt)}/{grace(kt)}")
        else:
            R.chk(e, 'K9', AV, True, 'no engine count for a suicide or world death')
    # K8 retake arrivals (defending team)
    rt = inp.retake.get(dfn) if dfn else None
    arrs = [x for x in inp.arrivals if x[0] == dfn]
    if arrs and rt and p is not None:
        anchors = set(rt['anchor_players'] or [])
        for _, order, player, ms in arrs:
            ps = by_eng.get(player)
            e = R.add(f'arrival:{order}', 'arrival', ms, [player], {'n': order, 'site': rt['plant_site']})
            R.chk(e, 'K8', SV, ps is not None and ms > p and player not in anchors
                  and any(in_zone(geo, f, rt['plant_site'], 'defense') and life.alive_ps(ps, f[0]) and f[0] > p
                          for f in frames_in(inp, ps, ms - 1000, ms + 1200)),
                  'arrival: after the plant, in the plant-site defense zone while alive (frames, -1 s .. +1.2 s), not an anchor')
        first = by_eng.get(arrs[0][2])
        second = arrs[1][3] if len(arrs) > 1 else None
        d = next((x['time_ms'] for x in sorted(inp.kills, key=lambda x: x['time_ms'])
                  if x['victim'] == first and arrs[0][3] - 1000 <= x['time_ms'] < (second or end)), None)
        e1 = R.ev['arrival:1']
        e1['f'].update(util_before=rt['util_before'], first_alone=rt['first_alone'], died=d, second=second)
        R.chk(e1, 'K8', SV, bool(rt['first_alone']) == (d is not None),
              'first_alone re-derived from raw kills: the first arriver died in [first - 1 s, second arrival or end)')
    # K7 departures (defending team), total order (left_ms, defender)
    for team, who, fl, tl, lm, am, seen, util in sorted([x for x in inp.left if x[0] == dfn], key=lambda x: (x[4], x[1])):
        ps = by_eng.get(who)
        e = R.add(f'left:{who}:{lm}', 'left_early', lm, [who], {'from': fl, 'to': tl, 'seen': seen, 'util': bool(util), 'arr': am})
        fr = frame_at(inp, ps, lm, 1000) if ps else None
        fa = [f for f in frames_in(inp, ps, am - 1000, am + 1200) if in_zone(geo, f, tl)] if ps else []
        R.chk(e, 'K7', SV, fr is not None and in_zone(geo, fr, fl) and bool(fa),
              'departure: frames put the defender in the source lane at left_ms and in the target lane at arrival')
        rec = 0
        for ap in [x for x, tm in team_of.items() if tm == att]:
            smp = [s for s in inp.tpos if s[1] == ap and s[0] <= lm]
            if smp and lm - smp[-1][0] <= 1000 and smp[-1][2] == tl and life.alive_ps(ap, lm):
                rec += 1
        R.chk(e, 'K7', SV, rec == seen, 'attackers recorded in the target lane (raw tactical samples, alive by Life) '
              're-counted', f'recount {rec}, row {seen}')
        u_rec = any(team_of.get(pp) == att and ln == tl and lm - 10000 <= tt <= lm and kd in COUNTED
                    for _, tt, pp, kd, ln in inp.util)
        R.chk(e, 'K7', SV, u_rec == bool(util), 'counted enemy effect in the target lane in the previous 10 s '
              '(replay utility stream) re-counted', f'recount {u_rec}, row {util}')
    # K12 empty site at 15 s (defending team)
    t15 = buy + 15000
    if dfn is not None:
        lst = inp.empty15.get(dfn)
        if end < t15:
            R.missing.append(('K12', 'round shorter than 15 s'))
        elif not lst:
            R.missing.append(('K12', 'no empty site at 15 s'))
        elif not any(tm == dfn and life.alive_ps(ps, t15) for ps, tm in team_of.items()):
            # TA-2b ruling 10 (gap 4): with no defender alive there is nobody to witness the setup: AV, not a pass
            R.missing.append(('K12', 'no defender alive at 15 s'))
        else:
            e = R.add(f'setup15:{dfn}', 'setup15', t15, [], {'lanes': list(lst)})
            empty = []
            for lane in inp.lanes:
                occ = any(life.alive_ps(ps, t15) and (f := frame_at(inp, ps, t15, 1000)) is not None and in_zone(geo, f, lane)
                          for ps, tm in team_of.items() if tm == dfn)
                eff = any(team_of.get(pp) == dfn and ln == lane and kd in COUNTED and tt <= t15
                          and any(s2 == seq and a <= t15 < b for s2, a, b in inp.active_rows)
                          for seq, tt, pp, kd, ln in inp.util)
                if not occ and not eff:
                    empty.append(lane)
            alive_def = [ps for ps, tm in team_of.items() if tm == dfn and life.alive_ps(ps, t15)]
            def_witness = sum(1 for ps in alive_def if frame_at(inp, ps, t15, 1000) is not None)
            R.chk(e, 'K12', SV, def_witness > 0 and empty == sorted(lst),
                  'empty sites re-counted from replay frames (latest <= 1 s, witness required) and active defender effects at buy + 15 s',
                  f'recount {empty}, row {lst}, witnesses {def_witness}/{len(alive_def)}')
    # utility events (scene moments)
    post = 0
    for seq, tt, pp, kd, ln in inp.util:
        if tt > end:
            post += 1
            continue
        e = R.add(f'util:{seq}', 'util', tt, [eng[pp]] if pp in eng else [], {'kind': kd, 'lane': ln})
        R.chk(e, 'U', PP, pp in eng, 'utility row in the replay utility stream, before the round end, thrown by a known player '
              '(stream record only: at most PP; C2)')
    if post:
        R.missing.append(('U', 'utility after the round end (not a moment)'))
    return R


# ---- PP: per view parity with the coach DTO -----------------------------------------------------------------
def dto_kill(rp, r, dto, kid_row):
    want = (rp.players[kid_row['killer']]['label'], rp.players[kid_row['victim']]['label'], rp.dto_time(r, kid_row['time_ms']))
    rows = [x for x in dto['kills'] if (x['killer'], x['victim'], x['t']) == want]
    return rows[0] if len(rows) == 1 else None


def result_key(dto):
    res = dto['result']
    if res in ('detonate', 'defuse'):
        return res
    if res == 'elimination':
        return 'elim_won' if dto['won'] else 'elim_lost'
    return 'time'


class View:
    """Per (round, team) PP rows and one shared validity test (`claim_ok`) over complete prerequisite keys (H2)."""

    def __init__(self, rp, rd, dto):
        self.rp, self.rd, self.dto = rp, rd, dto
        self.R = rd.registry()
        self.pp = collections.defaultdict(list)    # event id -> rows
        self.chk = Chk()

    def p(self, eid, code, ok, what, detail=''):
        self.pp[eid].append((code, PP, bool(ok), what, str(detail)))
        self.chk(code, PP, ok, what, detail)
        return bool(ok)

    def ok(self, *eids):
        return all(self.R.ok(e) and all(r[2] for r in self.pp.get(e, ())) for e in eids)

    def claim_keys(self, eid):
        """H2: complete prerequisite registry keys for a claim, moment or pane anchor."""
        R, r = self.R, self.rd.r
        if eid == f'fb:{r}':
            return [f'kill:{R.first}', eid] if R.first is not None else [eid]
        if eid.startswith('untraded:'):
            kid = eid.split(':', 1)[1]
            return [f'kill:{kid}', eid]
        if eid.startswith('trade:'):
            kid = eid.split(':', 1)[1]
            e = R.ev.get(eid)
            av = e['f'].get('avenged') if e else None
            keys = [f'kill:{kid}', eid]
            if av is not None:
                keys.append(f'kill:{av}')
            return keys
        if eid == f'entry:{r}':
            return [f'entry:{r}', f'exec:{r}']
        if eid.startswith('arrival:'):
            return [eid, f'plant:{r}']
        if eid in (f'defuse:{r}', f'explode:{r}'):
            return [eid, f'plant:{r}']
        if eid.startswith('clutch:'):        # TA-2b ruling 10 (gap 6): the clutch stands on its kill
            return [f"kill:{eid.split(':', 1)[1]}", eid]
        return [eid]

    def arrivals_ok(self):
        """TA-2b fix F1: every retake fact taken from the arrivals (who, when, the order, first_alone, the first
        arriver's death and the second arrival) holds in this view only if each arrival the DTO claims and each the
        registry has passes `claim_ok` (K8 and the plant)."""
        ids = [f'arrival:{i + 1}' for i in range(len((self.dto.get('retake') or {}).get('arrivals') or []))]
        ids += [e['id'] for e in self.R.ev.values() if e['kind'] == 'arrival' and e['id'] not in ids]
        return all(self.claim_ok(i) for i in ids)

    def claim_ok(self, *eids):
        """Single validity gate shared by general moments, scene moments, pane selection and fallbacks (H2)."""
        keys = []
        for eid in eids:
            if eid is None:
                return False
            for k in self.claim_keys(eid):
                if k not in keys:
                    keys.append(k)
        return self.ok(*keys)


def parity(v):
    rp, rd, dto, R = v.rp, v.rd, v.dto, v.R
    r, inp, team = rd.r, rd.inp, rp.team
    buy = inp.buy_end
    kills = {k['kill_id']: k for k in inp.kills}
    if R.first is not None:
        k = kills[R.first]
        row = dto_kill(rp, r, dto, k)
        opening = [x for x in inp.kills if x['opening']]
        v.p(f'fb:{r}', 'K1', row is not None and len(opening) == 1 and opening[0]['kill_id'] == R.first,
            'first kill: the DTO kill row and the single kill_events opening flag')
    for eid, e in R.ev.items():
        if e['kind'] == 'claim' and eid.startswith('untraded:'):
            k = kills[e['f'] and int(eid.split(':')[1])]
            if rp.ours(k['victim']):
                row = dto_kill(rp, r, dto, k)
                v.p(eid, 'K5', row is not None and row['traded_3s'] == (not e['f']['untraded']),
                    'untraded: DTO traded_3s agrees')
        if e['kind'] == 'claim' and eid.startswith('trade:') and e['f']['avenged'] is not None:
            k = kills[int(eid.split(':')[1])]
            if rp.ours(k['killer']):
                mrow = dto_kill(rp, r, dto, kills[e['f']['avenged']])
                v.p(eid, 'K6', mrow is not None and mrow['traded_3s'] is True, 'the avenged death is traded_3s in the DTO')
    dex = dto.get('exec')
    if f'exec:{r}' in R.ev:
        e = R.ev[f'exec:{r}']
        v.p(f'exec:{r}', 'K2', dex is not None and S.clock(e['t'], buy) == dex['clock'] and dex['site'] == e['f']['site']
            and (dex['team'] == 'us') == (e['f']['team'] == team), 'execute: DTO clock, site, team')
    elif dex:
        v.p(f'exec:{r}', 'K2', False, 'execute: the DTO claims an execute the engine does not have')
    if f'entry:{r}' in R.ev:
        e = R.ev[f'entry:{r}']
        en = (dex or {}).get('entry')
        v.p(f'entry:{r}', 'K3', en is not None and S.clock(e['t'], buy) == en['clock']
            and rp.players[rp.by_eng[e['actors'][0]]]['label'] == en['who'], 'entry: DTO clock and entrant')
    if f'plant:{r}' in R.ev:
        e, pl = R.ev[f'plant:{r}'], dto.get('plant')
        v.p(f'plant:{r}', 'K4', pl is not None and S.clock(e['t'], buy) == pl['clock'] and pl['site'] == e['f']['site'],
            'plant: DTO clock and site')
    elif dto.get('plant'):
        v.p(f'plant:{r}', 'K4', False, 'plant: the DTO claims a plant the engine does not have')
    rk = result_key(dto)
    v.p(f'end:{r}', 'K11', (inp.winner == team) == bool(dto['won'])
        and {'elim_won': 'elimination', 'elim_lost': 'elimination'}.get(rk, rk) == R.ev[f'end:{r}']['f']['res'],
        'round end: DTO winner and result agree')
    for term in ('defuse', 'explode'):
        if f'{term}:{r}' in R.ev:
            v.p(f'{term}:{r}', 'K10', dto['result'] == {'defuse': 'defuse', 'explode': 'detonate'}[term],
                f'{term}: DTO result')
    rt = dto.get('retake')
    arrs = sorted([e for e in R.ev.values() if e['kind'] == 'arrival'], key=lambda e: e['f']['n'])
    if rt and rt.get('team') == 'us':
        claimed = rt.get('arrivals') or []
        for i, a in enumerate(claimed):
            eid = f'arrival:{i + 1}'
            if eid not in R.ev:
                v.p(eid, 'K8', False, 'arrival: the DTO claims an arrival the engine does not have')
                continue
            e = R.ev[eid]
            v.p(eid, 'K8', rp.players[rp.by_eng[e['actors'][0]]]['label'] == a['who']
                and inp.plant is not None and '+' + S.tenths(e['t'] - inp.plant) == a['t'], 'arrival: DTO player and +N.N')
        for e in arrs[len(claimed):]:
            v.p(e['id'], 'K8', False, 'arrival: the engine has an arrival the DTO does not list')
    d = dto.get('def')
    for e in [e for e in R.ev.values() if e['kind'] == 'left_early']:
        if d and d.get('team') == 'us':
            ps = rp.by_eng[e['actors'][0]]
            row = [x for x in d.get('left_early') or [] if x['who'] == rp.players[ps]['label'] and x['left'] == S.clock(e['t'], buy)
                   and x['from'] == e['f']['from'] and x['to'] == e['f']['to']]
            v.p(e['id'], 'K7', len(row) == 1 and row[0]['attackers_seen'] == e['f']['seen'], 'departure: DTO def.left_early row')
    for e in [e for e in R.ev.values() if e['kind'] == 'setup15']:
        if d and d.get('team') == 'us':
            v.p(e['id'], 'K12', list(d.get('empty15') or []) == e['f']['lanes'], 'empty sites: DTO def.empty15')


# ---- general moments per view ---------------------------------------------------------------------------------
ARRIVAL_DERIVED = ('first_alone', 'died', 'second')


def arrival_facts(v, kind, f):
    """TA-2b fix F1: an arrival moment keeps the facts derived from the arrivals (first_alone, the death, the second
    arrival) only while every arrival claim holds in this view (`View.arrivals_ok`)."""
    if kind == 'arrival' and not v.arrivals_ok():
        return {k: x for k, x in f.items() if k not in ARRIVAL_DERIVED}
    return f


def mom(eid, kind, t, comps, actors, f=None, spike=False):
    return {'id': eid, 'kind': kind, 't': int(t), 'c': [list(c) for c in comps], 'a': list(actors), 'f': dict(f or {}),
            'spike': spike}


# M3 / H1: the stored fields each moment template reads (TA-3's per-template manifest, verified inputs). Nothing
# else is stored; render reads only these, the row's clock fields and the named report projection.
MANIFEST = {
    'first_blood': ('ours', 'un', 'mate_m'), 'exec': ('site', 'kinds', 'ours'),
    'entry': ('site', 'kinds', 'ours', 'merged', 'dry', 'died_s', 'traded', 'kill_off'),
    'plant': ('site', 'ours', 'a_us', 'a_them'), 'untraded': ('mate_m',), 'trade_kill': (),
    'left_early': ('from', 'to', 'seen', 'util', 'arr'), 'setup15': ('lanes',),
    'arrival': ('site', 'util_before', 'first_alone', 'died', 'second'), 'clutch': ('ours', 'n_opp'),
    'end': ('res', 'won', 'term', 'by_us'), 'death': (), 'anchor_death': (), 'kill_exec': ('entrant', 'ref_t'),
    'arrival_n': (), 'util': ('kind', 'site', 'ref_t'), 'untraded3': (), 'death_trade': ('near',),
}


def store_moment(mm):
    """Compact stored form: c only when it is not just (id, t); f only the manifest fields; sp only when true."""
    x = {'id': mm['id'], 'k': mm['kind'], 't': mm['t']}
    c = [list(c) for c in mm['c']]
    if not (len(c) == 1 and c[0][1] == mm['id'] and c[0][2] == mm['t']):
        x['c'] = c
    if mm['a']:
        x['a'] = list(mm['a'])
    f = {k: mm['f'][k] for k in MANIFEST[mm['kind']] if mm['f'].get(k) is not None}
    if f:
        x['f'] = f
    if mm.get('spike'):
        x['sp'] = 1
    return x


def load_moment(x):
    return {'id': x['id'], 'kind': x['k'], 't': x['t'], 'c': x.get('c') or [[x['id'].split(':')[0], x['id'], x['t']]],
            'a': x.get('a', []), 'f': x.get('f', {}), 'spike': bool(x.get('sp'))}


def mate_verified(rp, rd, k, row):
    """K5: the DTO nearest-teammate distance (1 s samples) against the replay frames at the death; None when
    it cannot be confirmed (the clause is then dropped)."""
    if not row or row.get('mate_m') is None:
        return None
    inp = rd.inp
    rk = [x for x in inp.rkills if x[0] == k['time_ms'] and x[1] == k['killer'] and x[2] == k['victim']]
    if len(rk) != 1 or rk[0][5] is None:
        return None
    vt = inp.team_of[k['victim']]
    ds = [rp.meters(f[1:3], rk[0][5:7]) for ps, tm in inp.team_of.items() if tm == vt and ps != k['victim']
          and rd.registry().life.alive_ps(ps, k['time_ms']) and (f := frame_at(inp, ps, k['time_ms'])) is not None]
    if not ds:
        return None
    return row['mate_m'] if abs(min(ds) - row['mate_m']) <= MATE_TOL_M else None


def general_moments(v):
    rp, rd, dto, R = v.rp, v.rd, v.dto, v.R
    r, inp, team = rd.r, rd.inp, rp.team
    eng = inp.eng
    kills = {k['kill_id']: k for k in inp.kills}
    out = []
    elig = sorted([kills[e['f']['kid']] for e in R.ev.values() if e['kind'] == 'kill'], key=lambda k: (k['time_ms'], k['kill_id']))
    mine = [k for k in elig if rp.ours(k['victim'])]
    first_un = next((k for k in mine if R.ev[f"untraded:{k['kill_id']}"]['f']['untraded']), None)
    if first_un and not v.claim_ok(f"untraded:{first_un['kill_id']}"):
        first_un = None
    if R.first is not None and v.claim_ok(f'fb:{r}'):
        k = kills[R.first]
        f = {'ours': rp.ours(k['killer'])}
        if first_un is k:      # the same kill is the first death and the first untraded death: one moment
            f.update(un=True, mate_m=mate_verified(rp, rd, k, dto_kill(rp, r, dto, k)))
            first_un = None
        out.append(mom(f'kill:{R.first}', 'first_blood', k['time_ms'], [('kill', f'kill:{R.first}', k['time_ms'])],
                       [eng[k['killer']], eng[k['victim']]], f))
    ex, en = R.ev.get(f'exec:{r}'), R.ev.get(f'entry:{r}')
    ok_ex = ex is not None and v.claim_ok(ex['id'])
    ok_en = en is not None and v.claim_ok(en['id'])
    if ok_en and ok_ex and abs(en['t'] - ex['t']) <= MERGE_EXEC_MS:
        out.append(mom(en['id'], 'entry', en['t'], [('exec', ex['id'], ex['t']), ('entry', en['id'], en['t'])], en['actors'],
                       dict(en['f'], kinds=ex['f']['kinds'], merged=True, ours=ex['f']['team'] == team)))
    else:
        if ok_ex:
            out.append(mom(ex['id'], 'exec', ex['t'], [('exec', ex['id'], ex['t'])], [],
                           dict(ex['f'], ours=ex['f']['team'] == team)))
        if ok_en:
            out.append(mom(en['id'], 'entry', en['t'], [('entry', en['id'], en['t'])], en['actors'],
                           dict(en['f'], ours=en['f']['team'] == team)))
    if f'plant:{r}' in R.ev and v.claim_ok(f'plant:{r}'):
        e = R.ev[f'plant:{r}']
        out.append(mom(e['id'], 'plant', e['t'], [('plant', e['id'], e['t'])], [],
                       {'site': e['f']['site'], 'ours': e['f']['team'] == team, 'a_us': e['f']['alive'].get(team, 0),
                        'a_them': e['f']['alive'].get(other_team(team), 0)}, spike=True))
    if first_un:
        k = first_un
        row = dto_kill(rp, r, dto, k)
        out.append(mom(f"kill:{k['kill_id']}", 'untraded', k['time_ms'], [('kill', f"kill:{k['kill_id']}", k['time_ms'])],
                       [eng[k['victim']], eng[k['killer']]], {'mate_m': mate_verified(rp, rd, k, row)}))
    tk = next((k for k in elig if rp.ours(k['killer']) and R.ev[f"trade:{k['kill_id']}"]['f']['avenged'] is not None), None)
    if tk:
        aid = R.ev[f"trade:{tk['kill_id']}"]['f']['avenged']
        a = kills[aid]
        if v.claim_ok(f"trade:{tk['kill_id']}"):
            out.append(mom(f"kill:{tk['kill_id']}", 'trade_kill', tk['time_ms'],
                           [('kill', f"kill:{tk['kill_id']}", tk['time_ms']), ('avenged', f'kill:{aid}', a['time_ms'])],
                           [eng[tk['killer']], eng[tk['victim']], eng[a['victim']]]))
    d = dto.get('def')
    if d and d.get('team') == 'us':
        for e in sorted([e for e in R.ev.values() if e['kind'] == 'left_early'], key=lambda e: (e['t'], e['actors'][0])):
            if v.claim_ok(e['id']):
                out.append(mom(e['id'], 'left_early', e['t'], [('left', e['id'], e['t'])], e['actors'], e['f']))
        for e in [e for e in R.ev.values() if e['kind'] == 'setup15']:
            if v.claim_ok(e['id']):
                out.append(mom(e['id'], 'setup15', e['t'], [('setup15', e['id'], e['t'])], [], e['f']))
    rt = dto.get('retake')
    if rt and rt.get('team') == 'us' and 'arrival:1' in R.ev and v.claim_ok('arrival:1'):
        e = R.ev['arrival:1']
        out.append(mom('arrival:1', 'arrival', e['t'], [('arrival', 'arrival:1', e['t'])], e['actors'], arrival_facts(v, 'arrival', e['f'])))
    for e in sorted([e for e in R.ev.values() if e['kind'] == 'clutch'], key=lambda e: e['t']):
        vt = e['f']['team']
        if vt != team and inp.winner != vt:
            continue      # the enemy's last player matters only when they win the round (a clutch against us)
        if v.claim_ok(e['id']):
            out.append(mom(e['id'], 'clutch', e['t'], [('clutch', e['id'], e['t']), ('kill', f"kill:{e['f']['kid']}", e['t'])],
                           e['actors'], {'ours': vt == team, 'n_opp': e['f']['n_opp']}))
    e = R.ev[f'end:{r}']
    if v.claim_ok(e['id']):
        comps = [('end', e['id'], e['t'])]
        t = e['t']
        f = {'res': result_key(dto), 'won': bool(dto['won'])}
        term = e['f'].get('term')
        if term and v.claim_ok(f'{term}:{r}'):
            comps.insert(0, (term, f'{term}:{r}', e['f']['term_t']))
            t = e['f']['term_t']
            f.update(term=term, by_us=(term == 'defuse') == (inp.attacker != team))
        out.append(mom(e['id'], 'end', t, comps, [], f, spike=bool(term)))
    return out


# ---- scene moments through the registry -----------------------------------------------------------------------
def scene_moments(b, v, view):
    """The AI2-9a scene's observed moments, mapped to registry ids and gated by `v.claim_ok` (H2). A moment
    whose claim or any prerequisite key failed is dropped: it cannot come back through a scene."""
    rp, R, r = v.rp, v.R, v.rd.r
    out, rejected = [], []
    kind_of = {'death': 'death', 'anchor_death': 'anchor_death', 'kill': 'kill_exec'}
    for m in b.actual['moments']:
        if m['slot'] != 'observed':
            continue
        ref, kind = m.get('ref') or {}, m['kind']
        f, eid, need, primary = {}, None, [], None
        if 'kill_id' in ref:
            kid = ref['kill_id']
            primary = f'kill:{kid}'
            eid = primary
            if kind == 'untraded':
                eid, need = primary + '+3s', [f'untraded:{kid}']
                mk = 'untraded3'
            elif getattr(b.sc, 'kind', None) == 'trade':
                mk, need = 'death_trade', [f'untraded:{kid}']
                f = {'near': m['actors'][2] if len(m['actors']) > 2 else None}
            else:
                mk = kind_of.get(kind, 'death')
                if mk == 'kill_exec':
                    need = [primary, f'entry:{r}']
                    en = R.ev.get(f'entry:{r}')
                    f = {'entrant': bool(en and en['actors'][0] == m['actors'][0]), 'ref_t': en['t'] if en else None}
                else:
                    need = [primary, f'plant:{r}'] if getattr(b.sc, 'kind', None) == 'retake' else [primary]
        elif kind in ('exec', 'entry'):
            eid = primary = f'{kind}:{r}'
            mk, need = kind, [eid]
        elif kind == 'plant':
            eid = primary = f'plant:{r}'
            mk, need = 'plant', [eid]
        elif kind == 'arrival':
            eid = primary = f"arrival:{ref['arrival']}"
            mk, need = ('arrival' if ref['arrival'] == 1 else 'arrival_n'), [eid]
        elif kind == 'outcome':
            eid = primary = f'end:{r}'
            mk, need = 'end', [eid]
        elif kind == 'util':
            eid = primary = f"util:{ref['util_seq']}"
            mk = 'util'
            need = [eid, f'entry:{r}'] if getattr(b.sc, 'kind', None) == 'exec' else [eid]
            en = R.ev.get(f'entry:{r}')
            f = {'site': (R.ev.get(f'exec:{r}') or {'f': {}})['f'].get('site'), 'ref_t': en['t'] if en else None}
        else:
            rejected.append((kind, 'unmapped'))
            continue
        if primary not in R.ev or not v.claim_ok(*need):
            rejected.append((eid, 'registry'))
            continue
        e = R.ev[primary]
        if mk in ('exec', 'entry'):
            f['ours'] = e['f'].get('team') == rp.team
        t = e['t'] + (S.TRADE_WINDOW_MS if mk == 'untraded3' else 0)
        actors = [e['actors'][0]] if mk == 'untraded3' and e['actors'] else (list(e['actors']) or list(m['actors']))
        out.append({'id': eid, 'kind': mk, 't': int(t), 'c': [[e['kind'], primary, e['t']]], 'a': actors,
                    'f': arrival_facts(v, mk, dict(e['f'], **f)), 'spike': mk in ('plant', 'end'), 'link': link_store(m.get('_link'))})
    return out, rejected


def link_store(link):
    """A scene link [victim, nearest, '<n> 米'] (animated_proto builds the label from a number) -> language-free
    [victim, nearest, n]; the page label is rendered per language."""
    if not link:
        return None
    m = re.match(r'\s*([\d.]+)', str(link[2]))
    return [link[0], link[1], float(m.group(1)) if m else None]


# ---- M1 selection -----------------------------------------------------------------------------------------------
def sort_key(m):
    return (m['t'], korder(m['kind']), m['id'])


def select(general, scene, anchor=None):
    """Union by event id, then cap. Reserved: the round end, first blood, the view's anchor, a verified plant.
    Then general moments by (priority, t, kind, id) up to CAP; then the view's scene secondaries by the same key
    up to CAP_HARD (they give way first). Returns (ids in display order, capped ids, merged moment dicts)."""
    by, comp = {}, {}
    for m in general:
        by[m['id']] = dict(m, scene=False)
        for c in m['c']:
            comp.setdefault(c[1], m['id'])
    for m in scene:
        gid = m['id'] if m['id'] in by else comp.get(m['id'])
        if anchor == m['id'] and gid:
            anchor = gid
        if gid in by:
            g = by[gid]
            g['scene'] = True
            g['link'] = g.get('link') or m.get('link')
            g['spike'] = bool(g.get('spike') or m.get('spike'))
        else:
            by[m['id']] = dict(m, scene=True, scene_only=True)
    reserved = [m for m in by.values() if m['kind'] in ('end', 'first_blood', 'plant') or m['id'] == anchor]
    rest_g = sorted([m for m in by.values() if m not in reserved and not m.get('scene_only')],
                    key=lambda m: (PRIO.get(m['kind'], 9), m['t'], korder(m['kind']), m['id']))
    rest_s = sorted([m for m in by.values() if m not in reserved and m.get('scene_only')],
                    key=lambda m: (SCENE_PRIO.get(m['kind'], 7), m['t'], korder(m['kind']), m['id']))
    chosen = list(reserved)
    for m in rest_g:
        if len(chosen) < CAP:
            chosen.append(m)
    for m in rest_s:
        if len(chosen) < CAP_HARD:
            chosen.append(m)
    chosen.sort(key=sort_key)
    capped = [m['id'] for m in by.values() if m not in chosen]
    return [m['id'] for m in chosen], capped, by


# ---- right pane: validation (M4, S17) and candidates (H2, H3, H4) -----------------------------------------------
def validate_script(sim, buy_end, end, life, actors_ps):
    """M4. Returns (ok, rule). actors_ps: edit index -> player_state."""
    D = sim['diverge']
    if not (buy_end <= D < end):
        return False, 'fork outside [buy_end, end)'
    if sim['t0'] > D or sim['t1'] < D or sim['t1'] - D > SIM_SPAN_MAX_MS:
        return False, 'script span'
    for i, e in enumerate(sim['edits']):
        if not (D <= e['hold'] <= e['until']):
            return False, 'hold outside [D, until]'
        if e['go'] is not None and e['go'] < e['hold']:
            return False, 'go before hold'
        if life is not None and not life.alive_ps(actors_ps[i], e['hold']):
            return False, 'edited actor not alive at the hold'
    return True, ''


def s17(kind, b, v):
    """The time map changes the actual TA-1 failed fact (H4). Returns (ok, fail_code, detail)."""
    sim, rp, inp = b.sim, v.rp, v.rd.inp
    if kind == 'retake':
        first = min(sim['edits'], key=lambda e: e['until'])
        delay = (first['go'] - first['hold']) if first['go'] is not None else 0
        if delay < RETAKE_MIN_DELAY_MS:
            return False, 'no_time_change', f'first arrival delayed {delay} ms'
        rf = inp.retake.get(rp.team) or {}
        failed_alone = bool(rf.get('first_alone'))
        failed_util = rf.get('util_before') is False
        if failed_util:
            plant = inp.plant
            stream, qual, sim_first_arr, site = retake_util_effects(v, sim)
            if not qual:
                return (False, 'no_util_change',
                        f'first arrival delayed {delay} ms to +{S.tenths(sim_first_arr - plant)} s, '
                        f'0 source-verified counted defender effects in {site} ({len(stream)} in the replay stream)')
            return (True, '',
                    f'first arrival delayed {delay} ms; {len(qual)} source-verified counted defender effect(s) in {site} '
                    f'by +{S.tenths(sim_first_arr - plant)} s ({len(stream)} in the replay stream)')
        if failed_alone:
            # TA-2b ruling 5 (H4): the lone first arrival is addressed only if the corrected arrivals
            # A_i = go_i + (until_i - hold_i) bring the first two within 1 s of each other
            arr = sorted(corrected_arrival(e) for e in sim['edits'])
            if len(arr) < 2 or arr[1] - arr[0] > RETAKE_TOGETHER_MS:
                gap = f'{arr[1] - arr[0]} ms apart' if len(arr) >= 2 else 'one corrected arrival'
                return False, 'no_time_change', f'first arrival delayed {delay} ms, corrected arrivals {gap}'
            return True, '', f'first arrival delayed {delay} ms (first_alone addressed, {arr[1] - arr[0]} ms apart)'
        return False, 'no_time_change', f'no failed retake fact addressed (delay {delay} ms)'
    if kind == 'exec':
        e = sim['edits'][0]
        delay = (e['go'] - e['hold']) if e['go'] is not None else 0
        ok = delay > 0 and bool(b.sc.coverage.get('ring'))
        return ok, ('' if ok else 'no_time_change'), f'entry delayed {delay} ms, smoke ring {b.sc.coverage.get("ring")}'
    if kind == 'trade':
        e = sim['edits'][0]
        near = rp.by_eng[e['actor']]
        kid = sim['kills'][0]
        k = next(x for x in inp.kills if x['kill_id'] == kid)
        rk = [x for x in inp.rkills if x[0] == k['time_ms'] and x[2] == k['victim']]
        hold_f = next((f for f in inp.frames[near] if f[0] == e['hold']), None)
        act_f = frame_at(inp, near, k['time_ms'])
        if not rk or rk[0][5] is None or hold_f is None:
            return False, 'no_time_change', 'positions missing'
        z = rp.meters(hold_f[1:3], rk[0][5:7])
        actual = rp.meters(act_f[1:3], rk[0][5:7]) if act_f else None
        if actual is None:
            return False, 'no_time_change', 'trader not sampled at the death'
        b.gain_m = actual - z
        ok = z <= actual - TRADE_GAIN_M
        return ok, ('' if ok else 'no_time_change'), f'held {z:.1f} m vs actual {actual:.1f} m'
    if kind == 'rotate':
        e = sim['edits'][0]
        ps = rp.by_eng[e['actor']]
        t_ex = b.rotate_exec
        f = frame_at(inp, ps, t_ex)
        if f is not None:
            ln = v.rd.geo(f[1:3])[0]
            ok = bool(ln) and ln != b.rotate_from
            return ok, ('' if ok else 'no_time_change'), f'actual lane at the execute {ln}'
        if v.R.life.alive_ps(ps, t_ex):
            return False, 'no_time_change', 'defender alive but location unknown at the execute (no frame)'
        dk = [x for x in inp.rkills if x[2] == ps and x[0] <= t_ex and x[5] is not None]
        if not dk:
            return False, 'no_time_change', 'defender dead at the execute but death location unknown'
        ln = v.rd.geo(dk[-1][5:7])[0]
        ok = bool(ln) and ln != b.rotate_from
        return ok, ('' if ok else 'no_time_change'), f'defender died before execute in lane {ln}'
    return False, 'no_time_change', 'unknown kind'


def corrected_arrival(e):
    """A retaker's arrival in the simulation: the held track resumes at `go` and runs `until - hold` more."""
    return (e['go'] if e['go'] is not None else e['hold']) + (e['until'] - e['hold'])


def retake_util_effects(v, sim):
    """S17 retake, util branch: the team's counted effects in the plant lane between the plant and the simulated
    first arrival. `stream` = replay-stream records with a valid registry claim (PP at most); `qual` = those the
    independent scene verifier also matches to a tactical record (C2: only these are source-verified)."""
    rp, inp = v.rp, v.rd.inp
    rf = inp.retake.get(rp.team) or {}
    plant, site = inp.plant, rf.get('plant_site')
    sim_first_arr = min(e['go'] + (e['until'] - e['hold']) for e in sim['edits'])
    stream = [(seq, tt, pp, kd, ln) for seq, tt, pp, kd, ln in inp.util
              if inp.team_of.get(pp) == rp.team and ln == site and kd in COUNTED
              and plant is not None and plant <= tt <= sim_first_arr and tt < inp.end
              and v.claim_ok(f'util:{seq}')]
    qual = [x for x in stream if S17_STREAM_ONLY or util_witnessed(inp, rp, *x)]
    return stream, qual, sim_first_arr, site


def util_witnessed(inp, rp, seq, tt, pp, kd, ln):
    """C2: the replay-stream effect `seq` is source-verified only if exactly one tactical record of the same
    actor, time, kind and lane lies within 5 cm of it (the S8 scene verifier, schematics.tactic_util_witness)."""
    uv = inp.util_uv.get(seq)
    if uv is None or uv[0] is None:
        return False
    return S.tactic_util_witness(inp.tutil, pp, tt, kd, ln, uv, rp.engine_pos, rp.meters)[0]


def sim_ok(kind, b, v, anchor):
    """A simulation is offered only if every S10-S16 row passed, its claim and prerequisites are valid in this
    view (`claim_ok`), the script passes M4 and the time map changes the failed TA-1 fact (S17)."""
    if not all(ok for _, ok, _, _ in b.chk.rows):
        return False, 'check_failed'
    anchors = [anchor] if isinstance(anchor, str) else list(anchor or ())
    if not anchors or not v.claim_ok(*anchors):
        return False, 'anchor_rejected'
    km = kill_marker_rows(b, v)
    if km is not None:
        v.chk('KM', INV, km == 1, "the kill marker resolves to exactly one replay kill row by (t, killer, victim)", f'{km} rows')
        if km != 1:
            return False, 'kill_marker'
    actors = [v.rp.by_eng[e['actor']] for e in b.sim['edits']]
    ok, rule = validate_script(b.sim, v.rd.inp.buy_end, v.rd.inp.end, v.R.life, actors)
    v.chk('M4', INV, ok, 'script: buy_end <= D < end, D <= hold <= until, go null or >= hold, edited actor alive at hold', rule)
    if not ok:
        return False, 'script_invalid'
    ok17, fail_code, det = s17(kind, b, v)
    v.chk('S17', SV, ok17, 'the time map changes the actual failed TA-1 fact', det)
    if not ok17:
        return False, fail_code or 'no_time_change'
    return True, ''


def kill_ref_moment(script_like, kill_id):
    """The scene moment that names the simulation's enemy kill: its actors are [victim, killer, ...]."""
    if kill_id is None:
        return None
    return next((m for m in script_like['actual']['moments'] if (m.get('ref') or {}).get('kill_id') == kill_id
                 and len(m['actors']) >= 2), None)


def kill_marker_rows(b, v):
    """TA-2b ruling 7: the reader finds the killer's marker by (t, killer, victim) from the moment that names
    `sim.enemy_kill` and `sm.kr`. None when the simulation draws no kill marker; else the number of replay_kills
    rows that lookup matches (it must be exactly one, never a guess)."""
    marks = b.pay['enemy_marks']
    kr = next((m for _, m in sorted(marks.items()) if m.get('at') == 'kill'), None)
    if kr is None:
        return None
    rp, inp = v.rp, v.rd.inp
    mm = kill_ref_moment({'actual': b.actual}, b.sim.get('enemy_kill'))
    killer_eng = next(rp.players[ps]['eng'] for ps, m in marks.items() if m is kr)
    if mm is None or mm['actors'][1] != killer_eng:
        return 0
    killer, victim = rp.by_eng[mm['actors'][1]], rp.by_eng[mm['actors'][0]]
    return sum(1 for x in inp.rkills if x[0] == kr['t'] and x[1] == killer and x[2] == victim)


def timing_cue(v, pid, missing=None, star_to=None):
    """A timing cue validated on its own via `claim_ok`: entry + exec are valid in this view, the entrant is
    drawable at the entry (star only then), and the band is clamped to the live round."""
    R, r, inp = v.R, v.rd.r, v.rd.inp
    en = R.ev.get(f'entry:{r}')
    if en is None or not v.claim_ok(en['id']):
        return None
    e = en['t']
    ps = v.rp.by_eng[en['actors'][0]]
    lo = e - 2000 if pid == 'entry_flash_timing' else e - A.CHAIN_WINDOW_MS
    hi = e + 1000 if pid == 'entry_flash_timing' else e
    band = [max(lo, inp.buy_end), min(hi, inp.end)]
    drawable = frame_at(inp, ps, e) is not None
    star = drawable and (pid == 'entry_flash_timing' or (missing is not None and 'flash' in missing))
    v.chk('C', INV, band[0] < band[1], 'cue band inside the live round', band)
    out = {'band': band, 'clamped': band != [lo, hi], 'entrant': en['actors'][0], 'entry': e, 'star': star,
           'anchor': en['id']}
    if star and star_to is not None:
        out['star_to'] = int(star_to)
    return out if band[0] < band[1] else None


def sim_meta(b, rd, scene_kind):
    """H1/H4 coordinate-free simulation metadata stored in the retained row so rendering never needs `draw`."""
    s, rp = b.sim, b.rp
    D = s['diverge']
    plant = rd.inp.plant if rd.inp.plant is not None and rd.inp.plant < rd.inp.end else None
    obj = {'plant': ('before' if plant < D else ('ref' if scene_kind == 'retake' else None)) if plant is not None else None,
           'plant_t': plant}
    marks = b.pay['enemy_marks']
    kill_ref, snaps = None, []
    for ps, m in sorted(marks.items()):
        eng = rp.players[ps]['eng']
        if m.get('at') == 'kill':
            kill_ref = [eng, int(m['t'])]
        elif m.get('at') == 'snap':
            snaps.append([eng, int(m['t'])])
    ov = sorted({o['type'] for o in b.pay['sim_overlays']})
    meta = {'et': s.get('enemies_at'), 'ov': ov, 'obj': obj}
    if kill_ref:
        meta['kr'] = kill_ref
    if snaps:
        meta['sn'] = snaps
    return meta


def text_facts(pid, dto, rp, v=None):
    """Language-independent facts a text pane needs (from the coach DTO round, a named report projection). A fact
    taken from the DTO execute is stored only if the registry execute (and entry) is valid in this view (TA-2b
    ruling 10, gap 9: a rejected event never comes back through the fallback copy)."""
    f = {}
    r = v.rd.r if v is not None else None
    ok_exec = v is not None and v.claim_ok(f'exec:{r}')
    ok_entry = v is not None and v.claim_ok(f'entry:{r}')
    if pid == 'econ_buy_together':
        f['buy'] = dto['buy']['us']
    elif pid == 'def_setup_cover':
        f['lanes'] = list((dto.get('def') or {}).get('empty15') or [])
    elif pid == 'retake_together':
        # TA-2b fix F1: the people, the times, the order and first_alone come from the arrivals: stored only while every
        # arrival claim holds in this view (fewer facts otherwise; the candidate stays)
        rt = dto.get('retake') or {}
        f['alive'] = rt.get('alive', 0)
        if v is not None and v.arrivals_ok():
            f['arrivals'] = [[rp.players[rp.by_label[a['who']]]['eng'], a['t']] for a in rt.get('arrivals') or []]
            alone = bool(rt.get('first_alone'))
            if not alone or v.claim_ok('arrival:1'):
                f['first_alone'] = alone
        f['util_before'] = rt.get('util_before')       # key order as before the fix (the stored rows' bytes)
    elif pid == 'exec_chain_tight':
        # TA-2b ruling 10 (gap 8): `s` split in two names; the chain's last support gap is `support_last_s`
        f['support_last_s'] = ((dto.get('exec') or {}).get('entry') or {}).get('support_last_s') if ok_entry else None
    elif pid in ('entry_not_dry',):
        f['site'] = (dto.get('exec') or {}).get('site') if ok_exec else None
    return f


def build_rotate(v):
    """H3: the departure hold as one conditional example. Candidates are the defending team's departures that
    the local rule flags (attackers_seen <= 1, no counted effect), in total order (left_ms, defender); the first
    one that passes every eligibility check AND the final M4/S17 gate is used, otherwise try the next or text."""
    rp, rd, R = v.rp, v.rd, v.R
    r, inp = rd.r, rd.inp
    ex = R.ev.get(f'exec:{r}')
    if ex is None or not v.claim_ok(ex['id']):
        return None, 'rotate:no_guarded_exec'
    if ex['f']['team'] == rp.team:
        return None, 'rotate:not_defending'
    notes = []
    cands = sorted([e for e in R.ev.values() if e['kind'] == 'left_early' and e['f']['seen'] <= 1 and not e['f']['util']],
                   key=lambda e: (e['t'], e['actors'][0]))
    for e in cands:
        who = e['actors'][0]
        ps, fl, tl, left, arr = rp.by_eng[who], e['f']['from'], e['f']['to'], e['t'], e['f']['arr']
        if not v.claim_ok(e['id']):
            notes.append('departure_rejected')
            continue
        if ex['f']['site'] != fl:
            notes.append('exec_elsewhere')
            continue
        f = frame_at(inp, ps, left)
        if not f:
            notes.append('no_frame')
            continue
        hold = f[0]
        lane, zone = rd.geo(f[1:3])
        t_ex = ex['t']
        if not (lane == fl and zone == 'defense' and R.life.alive_ps(ps, hold)
                and inp.buy_end <= hold <= left < arr < t_ex < inp.end):
            notes.append('eligibility')
            continue
        sc = SimpleNamespace(rp=rp, r=r, subject=None, elements=[], kind='rotate', mode='position', coverage={})
        b = A.Built(sc)
        b.actual = {'t0': inp.buy_end, 't1': inp.end, 'moments': []}
        edit = {'actor': A.lab(rp, ps), 'hold': hold, 'go': None, 'until': hold}
        if not b.check_edit(ps, edit, True, f'the departure frame is in lane {fl}, defense zone'):
            notes.append('track')
            continue
        t1 = t_ex + A.SIM_TAIL_MS
        smom = [A.M(hold, 'hold', [A.lab(rp, ps)], slot='fix', real=False, f={'from': fl}),
                A.M(t_ex, 'exec', [A.lab(rp, ps)], slot='fix', real=False, f={'site': ex['f']['site'], 'from': fl})]
        b.sim = {'t0': max(inp.buy_end, hold - A.SIM_LEAD_MS), 't1': t1, 'diverge': hold, 'cast': [], 'edits': [edit],
                 'freeze_ours_at': hold, 'enemies_at': hold, 'enemy_kill': None, 'kills': [], 'overlays': [],
                 'timeline': {'band': None, 'bars': []}, 'moments': smom}
        b.pay['sim_overlays'].append({'type': 'hold', 'actor': A.lab(rp, ps), 'from': hold, 'to': t1, 'label': '留在点里'})
        b.check('INV', 'S13 hold = the departure (own frame at or before left_ms, source lane and defense zone); execute = the '
                'guarded registry execute', hold <= left and left - hold <= STEP_MS and t_ex > hold,
                f'hold {hold - left:+d} ms, execute +{(t_ex - hold) / 1000:.1f} s')
        marks = b.enemy_marks(hold)          # H3: anchored at the fork
        for eps, tm in inp.team_of.items():  # alive enemies without a contemporary sample: own snapshot time
            if tm != rp.team and eps not in marks and R.life.alive_ps(eps, hold):
                g = frame_at(inp, eps, hold, 3000)
                if g:
                    marks[eps] = {'u': g[1], 'v': g[2], 'at': 'snap', 't': g[0]}
        b.nothing_after(hold, [], [])
        b.own_track_sampling()
        b.rotate_exec, b.rotate_from = t_ex, fl
        ok, why = sim_ok('rotate', b, v, [e['id'], ex['id']])
        if not ok:
            notes.append(why)
            continue
        info = {'who': who, 'from': fl, 'to': tl, 'left': left, 'arr': arr, 'seen': e['f']['seen'], 'exec': t_ex,
                'site': ex['f']['site'], 'eid': e['id']}
        return b, info
    return None, 'rotate:' + (notes[0] if notes else 'no_candidate')


def candidates(v, bad_pids, items, built):
    """One view per TA-1 bad unit of the round, best first: (state, placement, catalog order)."""
    rp, rd, dto, R = v.rp, v.rd, v.dto, v.R
    r = rd.r
    cat = {p['id']: i for i, p in enumerate(rp.catalog.values())}
    out = []

    def scene(kind):
        if kind not in built and getattr(rp, 'ta2a_units', None) is not None and (kind, r) not in rp.ta2a_units:
            # TA-2b ruling 9: a unit with no TA-2a scene fails this view's check only (INV) and falls back
            v.chk('SC', INV, False, 'the unit has a TA-2a scene (team_schematics candidate)', f'{kind} R{r}')
            built[kind] = (None, 'no_scene', None)
        if kind not in built:
            sc = S.KINDS[kind](rp, r)
            oc = S.outcome(sc)
            built[kind] = (sc, oc, None if oc in ('dropped', 'not_applicable') else A.BUILD[kind](sc))
        return built[kind]

    for pid in bad_pids:
        c = {'p': pid, 'state': 'text', 'cue': None, 'why': None, 'b': None, 'sc': None, 'anchor': None,
             'f': text_facts(pid, dto, rp, v), 'scene_kind': None}
        if pid == 'retake_together':
            sc, oc, b = scene('retake')
            c.update(sc=sc if b else None, b=b, scene_kind='retake')
            if b and b.sim:
                anchors = [f'arrival:{i + 1}' for i in range(len(b.sim['edits']))]
                ok, why = sim_ok('retake', b, v, anchors)
                c.update(state='sim', anchor='arrival:1') if ok else c.update(why=why)
            elif b and b.unavailable:
                code = b.unavailable[0]
                c['why'] = f"no_correction:{b.unavailable[1].get('code')}" if code == 'no_correction' else code
            elif oc == 'dropped':
                c['why'] = 'scene_dropped'
            elif oc == 'no_scene':
                c['why'] = 'no_scene'
            if c['state'] == 'text' and 'arrival:1' in R.ev and v.claim_ok('arrival:1'):
                c['anchor'] = 'arrival:1'
        elif pid == 'exec_smoke_and_flash':
            sc, oc, b = scene('exec')
            c.update(sc=sc if b else None, b=b, scene_kind='exec')
            missing = None
            if b:
                kinds = set((dto.get('exec') or {}).get('kinds') or [])
                missing = [k for k, ok in (('smoke', 'smoke' in kinds), ('flash', bool(kinds & {'flash', 'stun'}))) if not ok]
            if b and b.sim and b.sim['edits']:
                anchors = [f'entry:{r}'] + ([f"kill:{b.sim['enemy_kill']}"] if b.sim.get('enemy_kill') is not None else [])
                ok, why = sim_ok('exec', b, v, anchors)
                if ok:
                    c.update(state='sim', anchor=f'entry:{r}')
                else:
                    c['why'] = why
            if c['state'] != 'sim' and b and b.sim is not None:
                cue = timing_cue(v, pid, missing, star_to=b.sim['t1'])
                if cue:
                    cue.update(missing=missing, ring=bool(b.sc.coverage.get('ring')))
                    c.update(state='cue', cue='timing', cuedata=cue, anchor=cue['anchor'])
            if oc == 'no_scene':
                c['why'] = 'no_scene'
        elif pid == 'entry_trade_spacing':
            sc, oc, b = scene('trade')
            c.update(sc=sc if b else None, b=b, scene_kind='trade')
            kid = (sc.subject or {}).get('kill_id') if b else None
            anchor = f'kill:{kid}' if kid is not None else None
            claim = f'untraded:{kid}' if kid is not None else None
            if b and b.sim:
                ok, why = sim_ok('trade', b, v, claim)
                if ok:
                    c.update(state='sim', anchor=anchor, f=dict(c['f'], gain_m=round(getattr(b, 'gain_m', 0), 1)))
                else:
                    c['why'] = why
            elif b and b.unavailable:
                c['why'] = {'spot_not_on_track': 'not_on_track'}.get(b.unavailable[0], b.unavailable[0])
                # TA-2b ruling 10 (gap 8): one name, one type: the trader's last time on the spot before the death,
                # seconds (number); the distance `d` stays a number in metres
                u = b.unavailable[1]
                if 'd' in u:
                    c['f']['d'] = u['d']
                if 's' in u:
                    c['f']['back_s'] = float(u['s'])
                if b.unavailable[0] in ('spot_not_on_track', 'hold_before_window', 'track_gap'):
                    c['f']['trader'] = next(e['label'][1] for e in sc.elements if e['label'] and e['label'][0] == 'near')
                    c['f']['trader'] = rp.players[c['f']['trader']]['eng']
            if c['state'] != 'sim' and b:
                ghost = next((i for i, e in enumerate(sc.elements) if e['type'] == 'ghost'), None)
                ok = False
                if ghost is not None and anchor and claim:
                    # TA-2b ruling 10 (gap 5): the ghost cue's own check, written whether or not the cue is offered.
                    # INV, not SV: the ghost element (TA-2a S rows) and the kill (K1 / K5) are source-verified where
                    # they are made; this row checks that the cue joins them consistently, so it can fail.
                    k = R.ev.get(anchor)
                    to = min(k['t'] + CUE_TAIL_MS, rd.inp.end + 1500) if k else None
                    ok = (k is not None and v.claim_ok(claim) and sc.elements[ghost]['type'] == 'ghost'
                          and (sc.subject or {}).get('kill_id') == kid and k['t'] < to)
                    v.chk('C', INV, ok, 'ghost cue: the static scene ghost element, its subject kill valid in this view, '
                          'a non-empty window', f"el {ghost}, {kid}")
                    if ok:
                        c.update(state='cue', cue='ghost', cuedata={'el': ghost, 't': k['t'], 'to': to}, anchor=anchor)
                if not ok and c['why'] is None:
                    c['why'] = 'no_ghost'
            if oc == 'no_scene':
                c['why'] = 'no_scene'
        elif pid == 'def_rotate_on_signals':
            b, info = build_rotate(v)
            if b:
                c.update(state='sim', b=b, rotate=info, anchor=info['eid'], scene_kind='rotate')
            else:
                c['why'] = info
        elif pid in ('entry_not_dry', 'exec_chain_tight', 'entry_flash_timing'):
            ex = R.ev.get(f'exec:{r}')
            if ex and ex['f']['team'] == rp.team:
                cue = timing_cue(v, pid)
                if cue:
                    c.update(state='cue', cue='timing_generic', cuedata=cue, anchor=cue['anchor'])
        it = items.get(pid)
        place = PLACE_RANK.get(it['place'], 3) if it and it['verdict'] == 'bad' else 4
        c['rank'] = (STATE_RANK[c['state']], place, cat.get(pid, 99))
        out.append(c)
    out.sort(key=lambda c: c['rank'])
    return out


# ---- 4 the stored row (team_round_replay v3) ----------------------------------------------------------------------
def stored_view(c, rp, rd, sel, scene_idx, links):
    sv = {'p': c['p'], 'st': c['state'], 'sel': sel}
    if scene_idx:
        sv['scene'] = scene_idx
    if c.get('cue'):
        sv['cue'] = c['cue']
        cd = dict(c['cuedata'])
        sv['cd'] = {k: cd[k] for k in cd if k in ('band', 'clamped', 'entrant', 'entry', 'star', 'star_to', 'missing', 'ring', 'el', 't', 'to')
                    and cd[k] is not None and cd[k] is not False}   # round 8: keep 0 (an element index or a time)
    if c.get('why'):
        sv['why'] = c['why']
    if c.get('anchor'):
        sv['anchor'] = c['anchor']
    if c.get('f'):
        sv['f'] = c['f']
    if c['state'] == 'sim' and c.get('b') is not None:
        sv['sm'] = sim_meta(c['b'], rd, c.get('scene_kind'))
    if c.get('rotate'):
        sv['src'] = 'rotate'
        sv['script'] = c['b'].script()
        sv['rotate'] = {k: c['rotate'][k] for k in ('who', 'from', 'to', 'left', 'arr', 'seen', 'exec', 'site')}
    elif c.get('scene_kind') and c.get('sc') is not None:
        sv['src'] = 'team_schematics'          # row key (replay, team, round) + view principle; L1: stored once there
    if links:
        sv['links'] = links
    return sv


def read_state(row, *, expected_v=PROJ_V, map_supported=True):
    """H1 read states, in this order: missing, old_version, unsupported_map, not_assessed, nothing, ok."""
    if row is None:
        return 'missing'
    if row.get('v') != expected_v:
        return 'old_version'
    if not map_supported:
        return 'unsupported_map'
    if row.get('state') == 'not_assessed':
        return 'not_assessed'
    if not row.get('views'):
        return 'nothing'
    return 'ok'


# ---- 5 render (zh-CN / en) ----------------------------------------------------------------------------------------
TX = {
    'zh-CN': {
        'fb_us': '{c} {k}在{place}拿下首杀（{v}）。', 'fb_us_np': '{c} {k}拿下首杀（{v}）。',
        'fb_them': '{c} {v}在{place}被{k}击杀，我们先倒一个{un}。', 'fb_them_np': '{c} {v}被{k}击杀，我们先倒一个{un}。',
        'fb_un': '，3 秒内没人补回{mate}',
        'exec_us': '我们打 {site} 点{kinds}', 'exec_them': '对面打 {site} 点{kinds}',
        'kinds': '（打点前 8 秒到后 10 秒交了{list}）', 'kinds_none': '（打点前 8 秒到后 10 秒这条路没有记录到算数技能效果）',
        'entry_us': '{who}第一个进 {site} 点{tail}', 'entry_them': '对面{who}第一个进 {site} 点',
        'join': '，', 'stop': '。', 'list_sep': '、',
        'dry': '进点前 15 秒内 {site} 点没有记录到队友的算数技能效果', 'died': '{s} 秒后倒下', 'traded': '，3 秒内被补回',
        'kill_after': '进点后 {s} 秒拿到击杀', 'kill_before': '进点前 {s} 秒拿到击杀', 'kill_at': '进点那一刻拿到击杀',
        'plant_us': '{c} 我们在 {site} 下包，{a} 打 {b}。', 'plant_them': '{c} 对面在 {site} 下包，我们 {a} 人对 {b} 人。',
        'untraded': '{c} {v}在{place}倒下，3 秒内没人补回{mate}。', 'untraded_np': '{c} {v}倒下，3 秒内没人补回{mate}。',
        'mate': '，最近的队友在 {m} 米外',
        'trade_kill': '{c} {k}补掉{v}，3 秒内补回了倒下的{a}。',
        'left': '{c} {who}离开 {from} 点去 {to}（离开前 1 秒回放里那边记录到 {seen} 个对手；前 10 秒那边{util}），{arr} 到。',
        'util_yes': '记录到对方的算数技能效果', 'util_no': '没有记录到对方的算数技能效果',
        'setup15': '开局 15 秒，{lanes} 点没有人守。',
        'arrival1': '{plus} 秒 {who}第一个回到点里{bits}。',
        'arr_util': '（下包后到这时，{site} 点没有记录到我方的算数技能效果）',
        'arr_alone2': '，{d} 秒倒下，那时第二个人还没到（{s2} 秒到）', 'arr_alone0': '，{d} 秒倒下，之后也没有第二个人到点',
        'clutch_us': '{c} 只剩{who}一个人，对面还有 {n} 人。', 'clutch_them': '{c} 对面只剩{who}一个人，我们还有 {n} 人。',
        'end': '回合结束：{res}（{wl}）。', 'end_defuse': '{c} {by}拆掉了包，回合结束：{res}（{wl}）。',
        'end_explode': '{c} 包爆了，回合结束：{res}（{wl}）。', 'us': '我们', 'them': '对面', 'won': '赢', 'lost': '输',
        'death': '{who}{anchor} {c} 倒下。', 'anchor': '（已在点里）',
        'kill_exec': '{v}{ent}在进点 {off} 秒倒下，击杀者 {k}。', 'ent': '（第一个进点的人）',
        'arrival_n': '{who} {plus} 秒到点。', 'util': '{who} 在 {site} 交了{kind}（进点 {off} 秒）。',
        'untraded3': '3 秒过去，没人打死{k}，这次死亡没补上。这回合我方倒下 {us} 人，补回 {tr} 人。',
        'death_trade': '{v} {c} 倒在 {place}；最近的队友{near}在 {m} 米外。',
        # right pane moments
        'hold_trade': '从这里开始是模拟：{near}停在虚线圈旁等。这是{near}自己 {s} 秒前走过的位置（离补枪位 {d} 米）。',
        'death_fix_trade': '如果这样站：{v}倒下的那一刻，{near}离倒地点约 {z} 米，比实际近 {gain} 米。'
                           '（只表示更近：看不看得到凶手、补不补得上不模拟。）',
        'hold_retake': '{lead}{who}停在虚线圈等：自己到点前 {s} 秒、还在点外的位置。', 'sim_from': '从这里开始是模拟：',
        'go': '如果先到的人在点外等：+{go} 秒人齐了，一起进{anch}。{util}{alone}',
        'go_anch': '；已经在点里的人先藏好拖时间，别单独打', 'go_util': '等的这 {delay} 秒里先往包点交技能（图上不画技能位置）。',
        'go_alone': '这样第一个人不会在第二个人到之前先进点。',
        'together': '{c} {n} 人一起到点。时间估计：+{go} 秒集合，按直线、跑步速度到包约 {tr} 秒（没算绕路、走路和被拦），'
                    '全拆 7 秒：45 秒里约剩 {sp} 秒。不代表一定拆得下。',
        'cg_ok': '+{go} 秒：最后一个人（{who}）到了点外。如果先到的人在点外等，这时可以一起进。',
        'cg_short': '+{go} 秒才能等齐：按直线、跑步速度估计只剩约 {sp} 秒，不到安全拆包需要的 3 秒余量。',
        'cg_late': '+{go} 秒才能等齐：按直线、跑步速度估计已经来不及拆包。',
        'smoke_hold': '从这里开始是模拟：{who}在门口等（自己进点前 {s} 秒走过的位置）。{smoke}',
        'smoke_ring': '烟位这时交烟：虚线圈是这回合打死我们的人当时站的位置（事后看到的），不是烟的落点。',
        'entry_fix': '{s} 秒后{who}沿原路进点。{flash}（只画到进点：之后的对枪不模拟。）',
        'flash_star': '露头那一刻给闪光或控制（星号只表示时机，不是落点）。',
        'band_exec': '提示（不是模拟）：进点前 3 秒。{smoke}{flash}', 'band_smoke': '烟应该在这时之后、进点之前交出。',
        'band_nopos': '这回合没有可核实的击杀位置，图上不画烟。', 'band_flash': '闪光或控制要跟着进点交出。',
        'entry_exec': '{who}按原来的时间进点。{f}（只画到进点：之后的对枪不模拟。）', 'only_smoke': '（控制已经交了，这回合只缺烟。）',
        'band_generic': '提示（不是模拟）：{win}是该交技能的时间窗。{fix}', 'win_flash': '进点前 2 秒到进点后 1 秒', 'win_chain': '进点前 3 秒',
        'entry_generic': '{who}按原来的时间进点。{fix}',
        'ghost': '补枪位（静态示意）：倒下的人自己 1.5 秒前站过的位置，比最近的队友近 2 米以上。{reason}',
        'hold_rotate': '从这里开始是模拟（按规则的一个例子）：{who}留在 {from} 点不走（用的是{who}离开那一刻自己站的位置，{c}）。',
        'exec_rotate': '{c} 对面打 {site} 点：如果留下，这时{who}还在 {from} 点。（只画到这一刻：守不守得住不模拟。）',
        # reasons
        'r_not_on_track': '这回合模拟不了：补枪位不在{trader}自己走过的路上（{trader}离它最近 {d} 米）。右边的实际回放里叠加了静态补枪位。',
        'r_hold_before_window': '这回合模拟不了：{trader}最后一次到补枪位是在倒下前 {s} 秒，早于这段的开头（倒下前 5 秒）。右边的实际回放里叠加了静态补枪位。',
        'r_track_gap': '这回合模拟不了：要用的那段路线有缺帧。',
        'r_check_failed': '这回合的模拟没通过核对，改给提示或文字。', 'r_anchor_rejected': '这一段的关键事件没通过来源核对，不画图。',
        'r_script_invalid': '这回合的模拟时间不合规则，改给提示或文字。',
        'r_no_time_change': '这回合模拟不了“一起进”：等齐也改不了到点的时间（先到的人和最后一人几乎同时到）。',
        'r_no_util_change': '这回合模拟不了“一起进”：判坏的原因是到点前没往包点交技能，推迟到点后在原回放里也没有记录到包点的算数技能效果，模拟改不了这条事实；下面给条件性建议。',
        'r_no_correction:nosample': '这回合模拟不了“一起进”：等待位置没有采样。',
        'r_no_correction:short': '这回合模拟不了“一起进”：等齐后余量不到 3 秒。',
        'r_no_correction:late': '这回合模拟不了“一起进”：等齐后已经来不及拆包。',
        'r_scene_dropped': '这回合的回防数据没通过核对，只给文字。', 'r_no_ghost': '',
        # panes
        'pp_postplant_keep_util': ('下包后到回合结束，没有记录到我方的算数技能效果。', '下包前说好谁留一件技能，下包后再用。'),
        'pp_econ_buy_together': ('这回合我们{buy}：有人起枪、有人没起。', '购买阶段先看队友的钱，一起起或者一起存。'),
        'pp_def_setup_cover': ('开局 15 秒 {lanes} 点没有人守，对面正好打这里。', '开局先说好谁看哪个点；要故意放空，提前说。'),
        'pp_def_rotate_on_signals': ('有人在规则的信号出现以前就离开了自己的点（离开前回放里那边不到 2 个对手，前 10 秒也没有记录到对方的算数技能效果）。',
                                     '按规则：那边至少有 2 个对手、或者记录到对方的算数技能效果，再离开自己的点。'),
        'rot_what': '{left} {who}离开 {from} 点去 {to}：离开前 1 秒回放里那边记录到 {seen} 个对手，前 10 秒那边没有记录到对方的算数技能效果；'
                    '{exec} 对面打 {site} 点。',
        'rt_one': '下包后我们 {alive} 人活着，只有 {n} 人回到点里{who}，没有“一起”可画。',
        'rt_one_fix': '回防先在点外集合，等最后一个人到位再一起进；人不够就别一个一个送。',
        'rt_unverified': '下包后我们 {alive} 人活着；谁先到点没能和回放核对上，这里不列。',
        'rt_seq': '下包后我们 {alive} 人活着，回防的人先后到点（{seq} 秒）{lone}{util}。',
        'rt_lone': '，第一个人在第二个人到之前就倒下了', 'rt_util': '，到点前包点没有记录到我方的算数技能效果',
        'rt_fix': '回防先在点外集合，等最后一个人到位再一起进{util}。', 'rt_fix_util': '；进点前先往包点交技能',
        'pp_entry_trade_spacing': ('这回合我们倒下 3 人以上，没有一个在 3 秒内被补回。',
                                   '第二个人跟近一点，站在离第一个人更近的位置，听到交火就补（没有墙体数据：具体角度不知道）。'),
        'pp_exec_smoke_and_flash': ('打点没有带齐烟和闪光或控制。', '进点前 3 秒内让队里的烟位先交烟，闪光或控制跟着进点。'),
        'pp_entry_not_dry': ('进点前 15 秒内 {site} 点没有记录到队友的算数技能效果，一突自己到进点后 1 秒也没记录到。', '进点前先让队友交一件技能，再进。'),
        'chain_what': '最后一件技能在进点前 {s} 秒，离进点超过 3 秒。', 'chain_what0': '技能和进点隔得太久。',
        'chain_fix': '技能在进点前 3 秒内交完，交完马上进。',
        'pp_entry_flash_timing': ('进点前 2 秒到进点后 1 秒，打点路线上没有队友的闪光或控制。', '闪光或控制跟着一突露头交{star}。'),
        'star_note': '（星号只表示时机，不是落点）',
        'none_title': '这回合没有明确要改的', 'none_what': '本地规则在这回合没有查出问题。',
        'none_note': '不代表这回合打得完美：数据里没有视线和交流，规则只看得到这几条。',
        'na_title': '这回合没有评估', 'na_what': '本地规则在这回合没有可以评估的内容（比如没有打点、没有下包），右边不给结论。',
        'sim_label': A.SIM_LABEL, 'cue_ghost_label': '右边是实际回放加一个静态补枪位，不是模拟',
        'cue_timing_label': '右边是实际回放加时机提示（时间窗{star}），人和动作都没改', 'cue_timing_star': '、星号',
        'sim_note': '淡色、不动的是对方（{c} 时的真实位置）和没被调整的队友；“模拟开始”之前和左边完全一样。',
        'sim_note_kill': '淡色、不动的是对方（{c} 时的真实位置；击杀者{killer}标的是击杀时 {kc} 的位置）和没被调整的队友；“模拟开始”之前和左边完全一样。',
        'buy': {'pistol': '手枪局', 'eco': '经济局', 'full': '长枪', 'split': '一半起一半存', 'partial': '半起', 'overtime': '加时'},
        'sum_att': '我方进攻', 'sum_def': '我方防守', 'sum_exec_us': '打 {site} 点{kinds}', 'sum_exec_them': '对面打 {site} 点',
        'sum_kinds': '，交了{list}', 'sum_kinds_none': '，打点前后没有记录到算数技能效果',
        'sum_fb_us': '首杀是我们', 'sum_fb_them': '我们先倒一个', 'sum_plant_us': '我们下了包', 'sum_plant_them': '对面下了包',
        'sum_fix': '要改：{title}。', 'sum_none': '没有明确要改的。', 'sum_na': '这回合没有评估。',
        'proof': {
            'hold': ('停的位置', '这个人这回合真的站过这里（本人的一帧，{c}）', '站在这里安全；看得到或看不到谁'),
            'go': ('出发时间', '按规则该什么时候走（等最后一人 / 烟后 2 秒）', '照这个时间走一定赢'),
            'route': ('停之后的路线', '每一步都是本人这回合录下的路、录下的速度', '路上会不会被打；对方会怎么反应'),
            'stay': ('一直停着', '模拟里这个人不再走，停在本人这一帧的位置', '留下来守不守得住；对方会不会换打法'),
            'enemy': ('对方的淡色标记', '对方在 {c} 真实站在哪', '对方会一直留在那里'),
            'enemy_kill': ('凶手位置（击杀时）', '{killer}在击杀那一刻（{c}）真实站在哪', '凶手会一直留在那里'),
            'enemy_snap': ('对方快照标记', '{who}在 {c} 真实站在哪', '对方会一直留在那里'),
            'ring': ('虚线圈（危险位置）', '这回合打死我们的人当时站的位置（事后看到的）', '烟的落点；对方会不会换位置'),
            'star': ('星号', '闪光或控制应该在一突露头那一刻', '落点；闪到了谁'),
            'ref_plant': ('虚线三角（下包）', '实际下包的位置和时间（{c}，在模拟开始之后）', '—'),
            'end': ('停在改正时刻后 1.5 秒', '—', '结果：补没补上、拆没拆下、对枪谁赢'),
            'ghost': ('虚线圈（补枪位）', '倒下的人自己 1.5 秒前站过这里，比最近的队友近 2 米以上', '站在这里一定看得到凶手、一定补得上'),
            'same': ('右边的人和动作', '和左边完全一样，是实际回放', '换个站位或时机以后对方会怎么反应'),
            'band': ('时间窗', '技能应该在哪个时间段交', '交了一定有用'),
        },
        'proof_head': ('元素', '来自这回合的真实数据', '没有模拟 / 不知道'),
        'read_missing': '这场比赛还没有生成回合复盘数据。重新导入这场回放后再看。',
        'read_old': '这场比赛的回合复盘数据是旧版本，重新导入后才能看。',
        'read_unsupported': '这张地图还不支持回合复盘（没有小地图校准）。', 'm_label': '{m} 米',
    },
    'en': {
        'fb_us': '{c} {k} got the first kill at {place} ({v}).', 'fb_us_np': '{c} {k} got the first kill ({v}).',
        'fb_them': '{c} {v} was killed by {k} at {place}; we went a player down first{un}.',
        'fb_them_np': '{c} {v} was killed by {k}; we went a player down first{un}.',
        'fb_un': ' and nobody traded within 3 s{mate}',
        'exec_us': 'we hit {site}{kinds}', 'exec_them': 'they hit {site}{kinds}',
        'kinds': ' (utility recorded from 8 s before to 10 s after: {list})', 'kinds_none': ' (no recorded counted effects on this lane from 8 s before to 10 s after)',
        'entry_us': '{who} entered {site} first{tail}', 'entry_them': '{who} entered {site} first for them',
        'join': ', ', 'stop': '.', 'list_sep': ', ',
        'dry': 'no recorded counted teammate effects on {site} in the 15 s before', 'died': 'died {s} s later', 'traded': ', traded within 3 s',
        'kill_after': 'got a kill {s} s after entering', 'kill_before': 'got a kill {s} s before entering', 'kill_at': 'got a kill as they entered',
        'plant_us': '{c} We planted on {site}, {a}v{b}.', 'plant_them': '{c} They planted on {site}; we were {a}v{b}.',
        'untraded': '{c} {v} died at {place} and nobody traded within 3 s{mate}.', 'untraded_np': '{c} {v} died and nobody traded within 3 s{mate}.',
        'mate': '; the nearest teammate was {m} m away',
        'trade_kill': '{c} {k} killed {v}, trading {a} within 3 s.',
        'left': '{c} {who} left {from} for {to} (in the second before, the replay recorded {seen} attackers in that lane; {util} in the '
                'previous 10 s), arriving {arr}.',
        'util_yes': 'a recorded counted enemy effect there', 'util_no': 'no recorded counted enemy effect there',
        'setup15': 'At 15 s nobody held {lanes}.',
        'arrival1': '{plus} s {who} was first back on site{bits}.',
        'arr_util': ' (no recorded counted team effects on {site} between the plant and this arrival)',
        'arr_alone2': ', died at {d} before the second player arrived ({s2})', 'arr_alone0': ', died at {d}; no second player arrived',
        'clutch_us': '{c} Only {who} left; they still had {n}.', 'clutch_them': '{c} Only {who} left for them; we still had {n}.',
        'end': 'Round over: {res} ({wl}).', 'end_defuse': '{c} {by} defused. Round over: {res} ({wl}).',
        'end_explode': '{c} The spike detonated. Round over: {res} ({wl}).', 'us': 'We', 'them': 'They', 'won': 'won', 'lost': 'lost',
        'death': '{who}{anchor} died at {c}.', 'anchor': ' (already on site)',
        'kill_exec': '{v}{ent} died {off} s from the entry; killed by {k}.', 'ent': ' (first in)',
        'arrival_n': '{who} reached the site at {plus} s.', 'util': '{who} used {kind} on {site} ({off} s from the entry).',
        'untraded3': '3 s passed and nobody killed {k}: the death was not traded. We lost {us} players this round and traded {tr}.',
        'death_trade': '{v} died at {place} at {c}; the nearest teammate, {near}, was {m} m away.',
        'hold_trade': 'Simulation from here: {near} waits by the dashed ring, a spot {near} actually passed {s} s earlier ({d} m from the trade spot).',
        'death_fix_trade': 'If they stood there: when {v} drops, {near} is about {z} m from the body, {gain} m closer than in the replay. '
                           '(Closer only: whether the killer is visible and whether the trade lands is not simulated.)',
        'hold_retake': '{lead}{who} waits on the dashed ring: their own spot {s} s before reaching the site, still outside.',
        'sim_from': 'Simulation from here: ',
        'go': 'If the first players wait outside: everyone is there at +{go} s and you go in together{anch}.{util}{alone}',
        'go_anch': '; players already on site hide and stall instead of fighting alone',
        'go_util': ' Use the {delay} s of waiting to throw utility onto the spike first (not drawn).',
        'go_alone': ' This way the first player does not enter before the second arrives.',
        'together': '{c} {n} players reach the site together. Estimate: regroup at +{go} s, about {tr} s to the spike in a straight line at '
                    'running speed (no detours, walking or contact), 7 s full defuse: about {sp} s of the 45 s left. Not a promise the defuse lands.',
        'cg_ok': '+{go} s: the last player ({who}) is outside the site. If the first players had waited outside, you could go in together now.',
        'cg_short': 'Regrouping takes until +{go} s: at running speed in a straight line only about {sp} s would be left, under the 3 s a safe defuse needs.',
        'cg_late': 'Regrouping takes until +{go} s: at running speed in a straight line the defuse would come too late.',
        'smoke_hold': 'Simulation from here: {who} waits at the doorstep (their own spot {s} s before entering).{smoke}',
        'smoke_ring': ' The smoker smokes now: the dashed ring is where the player who killed us stood (seen afterwards), not a smoke landing spot.',
        'entry_fix': '{s} s later {who} enters on their own route.{flash} (Drawn up to the entry only: the duel after it is not simulated.)',
        'flash_star': ' Flash or stun as they peek (the star marks timing, not a landing spot).',
        'band_exec': 'Cue (not a simulation): the 3 s before the entry.{smoke}{flash}', 'band_smoke': ' Smoke should go out after this and before the entry.',
        'band_nopos': ' No kill position could be verified this round, so no smoke is drawn.', 'band_flash': ' Flash or stun should go in with the entry.',
        'entry_exec': '{who} enters at the original time.{f} (Drawn up to the entry only: the duel after it is not simulated.)',
        'only_smoke': ' (Flash or stun was already used; only the smoke was missing.)',
        'band_generic': 'Cue (not a simulation): {win} is the window for utility. {fix}', 'win_flash': 'from 2 s before to 1 s after the entry',
        'win_chain': 'the 3 s before the entry', 'entry_generic': '{who} enters at the original time. {fix}',
        'ghost': 'Trade spot (static illustration): where the player who died stood 1.5 s earlier, more than 2 m closer than the nearest teammate.{reason}',
        'hold_rotate': 'Simulation from here (one example of the rule): {who} stays on {from} (their own position at the moment they left, {c}).',
        'exec_rotate': '{c} They hit {site}: had they stayed, {who} would still be on {from}. (Drawn up to this moment: whether the site holds is not simulated.)',
        'r_not_on_track': " No simulation this round: the trade spot is not on {trader}'s own path ({trader} came within {d} m of it). The replay on the right carries the static trade spot.",
        'r_hold_before_window': ' No simulation this round: {trader} was last on the trade spot {s} s before the death, before this clip starts (5 s before the death). The replay on the right carries the static trade spot.',
        'r_track_gap': ' No simulation this round: the part of the path it needs has missing frames.',
        'r_check_failed': 'The simulation did not pass its checks this round, so a cue or text is shown.',
        'r_anchor_rejected': 'The key event of this scene did not pass its source check, so nothing is drawn.',
        'r_script_invalid': "The simulation's timing breaks the playback rules this round, so a cue or text is shown.",
        'r_no_time_change': 'No "go in together" simulation this round: waiting would not change when anyone reaches the site (the first and last arrivals were practically simultaneous).',
        'r_no_util_change': 'No "go in together" simulation this round: the failed check is missing utility before arrival, and no recorded counted defender effect lands on the plant lane even by the delayed arrival; conditional advice is given below.',
        'r_no_correction:nosample': 'No "go in together" simulation this round: the waiting spots have no samples.',
        'r_no_correction:short': 'No "go in together" simulation this round: regrouping leaves less than 3 s to spare.',
        'r_no_correction:late': 'No "go in together" simulation this round: after regrouping the defuse would be too late.',
        'r_scene_dropped': 'The retake data of this round did not pass its checks, so only text is given.', 'r_no_ghost': '',
        'pp_postplant_keep_util': ('From the plant to the round end, no recorded counted team effects.', 'Before planting, agree who keeps one piece of utility for after the plant.'),
        'pp_econ_buy_together': ('This round was {buy} for us: some bought, some did not.', "In the buy phase, check your teammates' money and buy or save together."),
        'pp_def_setup_cover': ('At 15 s nobody held {lanes}, and they hit exactly there.', 'Agree at the start who watches which site; if you leave one open on purpose, say so.'),
        'pp_def_rotate_on_signals': ("Someone left their site before the rule's signal (in the second before leaving, the replay recorded fewer than 2 attackers "
                                     'in that lane, and no recorded counted enemy effect there in the previous 10 s).',
                                     'Rule: leave your site once at least 2 attackers are recorded in the other lane or a recorded counted enemy effect lands there.'),
        'rot_what': '{left} {who} left {from} for {to}: in the second before, the replay recorded {seen} attackers in that lane and no recorded counted enemy effect there '
                    'in the previous 10 s; at {exec} they hit {site}.',
        'rt_one': 'After the plant we had {alive} alive and only {n} reached the site{who}: nothing to show "together".',
        'rt_one_fix': 'Regroup outside the site and go in once the last player is there; if you are short, do not trickle in one by one.',
        'rt_unverified': 'After the plant we had {alive} alive; who reached the site first could not be checked against the replay, so it is not listed.',
        'rt_seq': 'After the plant we had {alive} alive and they reached the site one after another ({seq} s){lone}{util}.',
        'rt_lone': ', and the first died before the second arrived', 'rt_util': ', with no recorded counted team effects on the site before the first arrival',
        'rt_fix': 'Regroup outside the site and go in together once the last player is there{util}.', 'rt_fix_util': '; throw utility onto the spike before going in',
        'pp_entry_trade_spacing': ('This round we lost 3 or more players and none was traded within 3 s.',
                                   'The second player stays closer to the first and trades as soon as the fight starts '
                                   '(no wall data: the exact angle is not known).'),
        'pp_exec_smoke_and_flash': ('The hit went in without both smoke and flash or stun.',
                                    'In the 3 s before the entry, let the smoker smoke first and send the flash or stun in with the entry.'),
        'pp_entry_not_dry': ('In the 15 s before the entry no recorded counted teammate effects on {site}, and none from the entrant up to 1 s after.',
                             'Let a teammate use one piece of utility before you enter.'),
        'chain_what': 'The last utility came {s} s before the entry, more than 3 s.', 'chain_what0': 'Too long between utility and entry.',
        'chain_fix': 'Finish utility within 3 s of the entry and go right after.',
        'pp_entry_flash_timing': ('From 2 s before to 1 s after the entry, no teammate flash or stun on the hit route.', 'Flash or stun as the entrant peeks{star}.'),
        'star_note': ' (the star marks timing, not a landing spot)',
        'none_title': 'Nothing clear to fix this round', 'none_what': 'The local rules found no problem this round.',
        'none_note': 'This does not mean the round was perfect: there is no line-of-sight or comms data, and the rules see only these few things.',
        'na_title': 'This round was not assessed', 'na_what': 'The local rules had nothing to assess this round (for example no hit and no plant), so the right side gives no verdict.',
        'sim_label': 'Simulation: only waiting spots and timing change, every route was really walked this round; enemy reactions and results are not simulated',
        'cue_ghost_label': 'The right side is the actual replay plus a static trade spot, not a simulation',
        'cue_timing_label': 'The right side is the actual replay plus timing cues (window{star}); people and actions are unchanged', 'cue_timing_star': ', star',
        'sim_note': 'Faded, still icons are the enemies (their real positions at {c}) and teammates who were not re-timed; before "simulation starts" it equals the left side.',
        'sim_note_kill': 'Faded, still icons are the enemies (their real positions at {c}; the killer {killer} is marked at their kill-time position, {kc}) and teammates who were not re-timed; before "simulation starts" it equals the left side.',
        'buy': {'pistol': 'a pistol round', 'eco': 'an eco', 'full': 'a full buy', 'split': 'a split buy', 'partial': 'a partial buy', 'overtime': 'overtime'},
        'sum_att': 'We attack', 'sum_def': 'We defend', 'sum_exec_us': 'hit {site}{kinds}', 'sum_exec_them': 'they hit {site}',
        'sum_kinds': ' with {list}', 'sum_kinds_none': ' with no recorded counted effects around the hit',
        'sum_fb_us': 'we got the first kill', 'sum_fb_them': 'we went a player down first', 'sum_plant_us': 'we planted', 'sum_plant_them': 'they planted',
        'sum_fix': 'To fix: {title}.', 'sum_none': 'Nothing clear to fix.', 'sum_na': 'Not assessed.',
        'proof': {
            'hold': ('Waiting spot', 'This player really stood here this round (their own frame, {c})', 'That it was safe; who they could or could not see'),
            'go': ('Start time', 'When the rule says to go (wait for the last player / 2 s after the smoke)', 'That going then wins'),
            'route': ('Route after the wait', 'Every step is their own recorded route at their recorded speed', 'Whether they get shot on the way; how the enemy reacts'),
            'stay': ('Stays put', 'The player stops moving in the simulation, at their own frame', 'Whether staying holds the site; whether the enemy changes plan'),
            'enemy': ('Faded enemy markers', 'Where the enemies really stood at {c}', 'That they would stay there'),
            'enemy_kill': ('Killer marker (kill time)', 'Where {killer} really stood at the kill ({c})', 'That they would stay there'),
            'enemy_snap': ('Enemy snapshot marker', 'Where {who} really stood at {c}', 'That they would stay there'),
            'ring': ('Dashed ring (danger)', 'Where the player who killed us stood (seen afterwards)', 'The smoke landing spot; whether the enemy moves'),
            'star': ('Star', 'Flash or stun belongs at the moment the entrant peeks', 'Landing spot; who gets flashed'),
            'ref_plant': ('Dashed triangle (plant)', 'Where and when the spike was actually planted ({c}, after the simulation starts)', '—'),
            'end': ('Stops 1.5 s after the correction', '—', 'The result: whether the trade, defuse or duel works'),
            'ghost': ('Dashed ring (trade spot)', 'The player who died stood here 1.5 s earlier, more than 2 m closer than the nearest teammate', 'That standing here sees the killer or lands the trade'),
            'same': ('People and actions on the right', 'Exactly the left side: the actual replay', 'How the enemy would react to another spot or timing'),
            'band': ('Time window', 'When the utility belongs', 'That using it then works'),
        },
        'proof_head': ('Element', 'Real data from this round', 'Not simulated / not known'),
        'read_missing': 'No round review data yet for this match. Re-import the replay to see it.',
        'read_old': 'The round review data of this match is an older version; re-import the replay to see it.',
        'read_unsupported': 'Round review does not support this map yet (no minimap calibration).', 'm_label': '{m} m',
    },
}


def tok(label):
    """Name token: the page renders it as the agent name in the team colour of this perspective."""
    return f'⟦{label}⟧'


def plain(text, names):
    return re.sub(r'⟦([^⟧]+)⟧', lambda m: names.get(m.group(1), m.group(1)), text)


class Ctx:
    """The render inputs: the stored row's clock fields plus the named report projection of one language
    (coach report round, catalog short names, agent names) and the referenced team_schematics scripts."""

    def __init__(self, lang, report_round, shorts, names, scripts, team, kinds_names, result_names):
        self.lang, self.rep, self.shorts, self.names, self.scripts, self.team = lang, report_round, shorts, names, scripts, team
        self.kinds_names, self.result_names = kinds_names, result_names
        self.T = TX[lang]
        self.missing = []

    def clock(self, row, ms):
        buy, plant = row['clk'][0], row['clk'][1]
        if plant is not None and ms >= plant:
            return '+' + S.tenths(ms - plant)
        return S.clock(ms, buy)

    def plus(self, row, ms):
        return '+' + S.tenths(ms - row['clk'][1]) if row['clk'][1] is not None else S.clock(ms, row['clk'][0])

    def place(self, row, killer, victim, t):
        """The DTO kill row's place (language-specific region name) for this kill, or None (missing-fact variant)."""
        lab = {tok_label: lab for tok_label, lab in self.rep['_labels'].items()}
        want = (lab.get(killer), lab.get(victim), self.clock(row, t))
        rows = [x for x in self.rep['kills'] if (x['killer'], x['victim'], x['t']) == want]
        return rows[0] if len(rows) == 1 else None


def fmt_m(x):
    return '?' if x is None else (str(int(x)) if float(x).is_integer() else f'{x:.1f}')


def sec(ms):
    return S.tenths(ms)


def signed(ms):
    return ('+' if ms >= 0 else '-') + S.tenths(abs(ms))


def render_moment(m, row, cx):
    T, f, c = cx.T, m['f'], cx.clock(row, m['t'])
    a = [tok(x) for x in m['a']]
    k = m['kind']
    if k == 'first_blood':
        kl, vl = m['a'][0], m['a'][1]
        pr = cx.place(row, kl, vl, m['t'])
        key = ('fb_us' if f['ours'] else 'fb_them') + ('' if pr and pr.get('place') else '_np')
        un = (T['fb_un'].format(mate=T['mate'].format(m=f['mate_m']) if f.get('mate_m') is not None else '')
              if f.get('un') else '')
        return T[key].format(c=c, k=a[0], v=a[1], place=pr['place'] if pr else '', un=un)
    if k in ('exec', 'entry'):
        site = f['site']
        kinds = f.get('kinds') or []
        kl = T['kinds'].format(list=T['list_sep'].join(cx.kinds_names[x] for x in kinds)) if kinds else T['kinds_none']
        parts = []
        if k == 'exec' or f.get('merged'):
            parts.append(T['exec_us' if f['ours'] else 'exec_them'].format(site=site, kinds=kl))
        if k == 'entry':
            bits = []
            if f['ours']:
                if f.get('dry') and (f.get('kinds') or not f.get('merged')):
                    bits.append(T['dry'].format(site=site))
                if f.get('died_s') is not None:
                    bits.append(T['died'].format(s=f['died_s']) + (T['traded'] if f.get('traded') else ''))
                elif f.get('kill_off') is not None:
                    o = f['kill_off']
                    bits.append(T['kill_at'] if o == 0 else T['kill_after' if o > 0 else 'kill_before'].format(s=sec(abs(o))))
            tail = (T['join'] + T['join'].join(bits)) if bits else ''
            parts.append(T['entry_us' if f['ours'] else 'entry_them'].format(who=a[0], site=site, tail=tail))
        text = T['join'].join(parts)
        text = text[0].upper() + text[1:] if cx.lang == 'en' else text
        return f'{c} {text}{T["stop"]}'
    if k == 'plant':      # the plant itself keeps the round clock (it is the zero of the +N.N clock)
        return T['plant_us' if f['ours'] else 'plant_them'].format(c=S.clock(m['t'], row['clk'][0]), site=f['site'],
                                                                    a=f['a_us'], b=f['a_them'])
    if k == 'untraded':
        pr = cx.place(row, m['a'][1], m['a'][0], m['t'])
        mate = T['mate'].format(m=f['mate_m']) if f.get('mate_m') is not None else ''
        key = 'untraded' if pr and pr.get('place') else 'untraded_np'
        return T[key].format(c=c, v=a[0], place=pr['place'] if pr else '', mate=mate)
    if k == 'trade_kill':
        return T['trade_kill'].format(c=c, k=a[0], v=a[1], a=a[2])
    if k == 'left_early':
        return T['left'].format(c=c, who=a[0], **{'from': f['from']}, to=f['to'], seen=f['seen'],
                                util=T['util_yes' if f['util'] else 'util_no'], arr=cx.clock(row, f['arr']))
    if k == 'setup15':
        return T['setup15'].format(lanes=T['list_sep'].join(f['lanes']))
    if k == 'arrival':
        bits = ''
        if f.get('util_before') is False:
            bits += T['arr_util'].format(site=f['site'])
        if f.get('first_alone') and f.get('died') is not None:
            bits += (T['arr_alone2'].format(d=cx.plus(row, f['died']), s2=cx.plus(row, f['second'])) if f.get('second')
                     else T['arr_alone0'].format(d=cx.plus(row, f['died'])))
        return T['arrival1'].format(plus=cx.plus(row, m['t']), who=a[0], bits=bits)
    if k == 'clutch':
        return T['clutch_us' if f['ours'] else 'clutch_them'].format(c=c, who=a[0], n=f['n_opp'])
    if k == 'end':
        res, wl = cx.result_names[f['res']], T['won' if f['won'] else 'lost']
        if f.get('term') == 'defuse':
            return T['end_defuse'].format(c=c, by=T['us' if f['by_us'] else 'them'], res=res, wl=wl)
        if f.get('term') == 'explode':
            return T['end_explode'].format(c=c, res=res, wl=wl)
        return T['end'].format(res=res, wl=wl)
    if k in ('death', 'anchor_death'):
        return T['death'].format(who=a[1], anchor=T['anchor'] if k == 'anchor_death' else '', c=c)
    if k == 'kill_exec':
        off = signed(m['t'] - f['ref_t']) if f.get('ref_t') is not None else '?'
        return T['kill_exec'].format(v=a[1], ent=T['ent'] if f.get('entrant') else '', off=off, k=a[0])
    if k == 'arrival_n':
        return T['arrival_n'].format(who=a[0], plus=cx.plus(row, m['t']))
    if k == 'util':
        off = signed(m['t'] - f['ref_t']) if f.get('ref_t') is not None else '?'
        return T['util'].format(who=a[0], site=f.get('site') or '', kind=cx.kinds_names.get(f['kind'], f['kind']), off=off)
    if k == 'untraded3':
        d = cx.rep['deaths']
        return T['untraded3'].format(k=a[0], us=d['us'], tr=d['us_traded_3s'])
    if k == 'death_trade':
        pr = cx.place(row, m['a'][0], m['a'][1], m['t'])
        if not pr:
            cx.missing.append(('death_trade', 'no DTO kill row'))
            return T['death'].format(who=a[1], anchor='', c=c)
        return T['death_trade'].format(v=a[1], c=c, place=pr.get('place') or '?', near=tok(f['near']) if f.get('near') else '',
                                       m=pr.get('mate_m'))
    cx.missing.append((k, 'no template'))
    return ''


def render_fix_moment(m, row, cx, script, view, p_lab):
    """Right-pane moments of a stored script (fix / budget slots); numbers from the script itself or its f."""
    T, f = cx.T, m.get('f') or {}
    a = [tok(x) for x in m['actors']]
    c = cx.clock(row, m['t'])
    sim = script.get('sim') or {}
    acts = script['actual']['moments']
    k, slot = m['kind'], m['slot']
    if view.get('src') == 'rotate':
        if k == 'hold':
            return T['hold_rotate'].format(who=a[0], **{'from': f['from']}, c=c)
        return T['exec_rotate'].format(c=c, site=f['site'], who=a[0], **{'from': f['from']})
    if p_lab == 'trade':
        death = next(x for x in acts if x['kind'] == 'death')
        if k == 'hold':
            return T['hold_trade'].format(near=a[0], s=sec(death['t'] - m['t']), d=f['d_m'])
        if k == 'death':
            return T['death_fix_trade'].format(v=a[0], near=a[1], z=f['z_m'], gain=(view.get('f') or {}).get('gain_m', '?'))
    if p_lab == 'retake':
        plant = row['clk'][1]
        if k == 'hold':
            first_hold = min(x['t'] for x in sim['moments'] if x['kind'] == 'hold')
            e = next(x for x in sim['edits'] if x['actor'] == m['actors'][0])
            return T['hold_retake'].format(lead=T['sim_from'] if m['t'] == first_hold else '', who=a[0], s=sec(e['until'] - e['hold']))
        if k == 'go':
            rf = view.get('rt') or {}
            first = min(sim['edits'], key=lambda e: e['until'])
            delay = (first['go'] - first['hold']) / 1000
            anch = T['go_anch'] if rf.get('anchors') else ''
            return T['go'].format(go=f"{(m['t'] - plant) / 1000:.1f}", anch=anch,
                                  util=T['go_util'].format(delay=f'{delay:.0f}') if rf.get('util_before') is False else '',
                                  alone=T['go_alone'] if rf.get('first_alone') else '')
        if k == 'together':
            go = next(x for x in sim['moments'] if x['kind'] == 'go')
            return T['together'].format(c=cx.plus(row, m['t']), n=len(m['actors']), go=f"{(go['t'] - plant) / 1000:.1f}",
                                        tr=f"{f['transit_ms'] / 1000:.0f}", sp=f"{f['spare_ms'] / 1000:.0f}")
        if k == 'could_group':
            key = {'ok': 'cg_ok', 'short': 'cg_short', 'late': 'cg_late'}[f['status']]
            return T[key].format(go=f"{(m['t'] - plant) / 1000:.1f}", who=tok(f['last']),
                                 sp=S.tenths(max(100, f['spare_ms'])))
    if p_lab == 'exec':
        e = sim['edits'][0] if sim.get('edits') else None
        missing = (view.get('cd') or {}).get('missing') or []
        if k == 'smoke_hold':
            entry = next(x for x in acts if x['kind'] == 'entry')
            return T['smoke_hold'].format(who=a[0], s=sec(entry['t'] - m['t']), smoke=T['smoke_ring'] if 'smoke' in missing else '')
        if k == 'entry' and e is not None:
            return T['entry_fix'].format(s=sec(m['t'] - e['hold']), who=a[0], flash=T['flash_star'] if 'flash' in missing else '')
    cx.missing.append((f'{p_lab}:{k}:{slot}', 'no template'))
    return ''


def what_fix(view, row, cx):
    T, p, f = cx.T, view['p'], view.get('f') or {}
    if view.get('src') == 'rotate':
        ri = view['rotate']
        return (T['rot_what'].format(left=cx.clock(row, ri['left']), who=tok(ri['who']), **{'from': ri['from']}, to=ri['to'],
                                     seen=ri['seen'], exec=cx.clock(row, ri['exec']), site=ri['site']),
                T['pp_def_rotate_on_signals'][1])
    if p == 'retake_together':
        fx = T['rt_fix'].format(util=T['rt_fix_util'] if f.get('util_before') is False else '')
        why = view.get('why')
        if why and why not in ('no_util_change', 'no_time_change') and T.get(f'r_{why}'):
            return T[f'r_{why}'], fx
        if 'arrivals' not in f:      # TA-2b fix F1: the arrivals did not hold in this view; no names, times or order
            return T['rt_unverified'].format(alive=f.get('alive', 0)), fx
        arr = f.get('arrivals') or []
        if len(arr) <= 1:
            who = f"（{tok(arr[0][0])} {arr[0][1]} 秒）" if arr and cx.lang == 'zh-CN' else (f' ({tok(arr[0][0])} {arr[0][1]} s)' if arr else '')
            return T['rt_one'].format(alive=f.get('alive', 0), n=len(arr), who=who), T['rt_one_fix']
        seq = T['list_sep'].join(f'{tok(x)} {t}' for x, t in arr)
        return (T['rt_seq'].format(alive=f.get('alive', 0), seq=seq, lone=T['rt_lone'] if f.get('first_alone') else '',
                                   util=T['rt_util'] if f.get('util_before') is False else ''), fx)
    if p == 'exec_chain_tight':
        return ((T['chain_what'].format(s=f['support_last_s']) if f.get('support_last_s') is not None else T['chain_what0']),
                T['chain_fix'])
    pair = T.get(f'pp_{p}')
    if not pair:
        cx.missing.append((p, 'no pane template'))
        return '', ''
    what, fix = pair
    star = view.get('cue') in ('timing', 'timing_generic') and (view.get('cd') or {}).get('star')
    if p == 'econ_buy_together':
        what = what.format(buy=T['buy'].get(f.get('buy'), f.get('buy')))
    elif p == 'def_setup_cover':
        what = what.format(lanes=T['list_sep'].join(f.get('lanes') or []))
    elif p == 'entry_not_dry':
        what = what.format(site=f.get('site') or '')
    elif p == 'entry_flash_timing':
        fix = fix.format(star=T['star_note'] if star else '')
    return what, fix


def proof_rows(view, script, row, cx):
    """H1/H4: pure retained-only proof rows from the stored row (`sm`), script and named report projection."""
    T, P = cx.T, cx.T['proof']
    st = view['st']
    if st == 'sim':
        sim = script['sim']
        sm = view.get('sm') or {}
        rows = []
        hold = min(e['hold'] for e in sim['edits'])
        rows.append([P['hold'][0], P['hold'][1].format(c=cx.clock(row, hold)), P['hold'][2]])
        if any(e['go'] is not None for e in sim['edits']):
            rows += [list(P['go']), list(P['route'])]
        else:
            rows.append(list(P['stay']))
        et = sm.get('et', sim.get('enemies_at'))
        rows.append([P['enemy'][0], P['enemy'][1].format(c=cx.clock(row, et) if et is not None else '?'), P['enemy'][2]])
        kr = sm.get('kr')
        if kr:
            rows.append([P['enemy_kill'][0], P['enemy_kill'][1].format(
                killer=cx.names.get(kr[0], kr[0]), c=cx.clock(row, kr[1])), P['enemy_kill'][2]])
        for who_eng, snap_t in sm.get('sn') or ():
            rows.append([P['enemy_snap'][0], P['enemy_snap'][1].format(
                who=cx.names.get(who_eng, who_eng), c=cx.clock(row, snap_t)), P['enemy_snap'][2]])
        types = set(sm.get('ov') or ())
        if 'ring' in types:
            rows.append(list(P['ring']))
        if 'star' in types:
            rows.append(list(P['star']))
        ref = sm.get('obj') or {}
        if ref.get('plant') == 'ref':
            rows.append([P['ref_plant'][0], P['ref_plant'][1].format(c=cx.clock(row, ref['plant_t'])), P['ref_plant'][2]])
        rows.append(list(P['end']))
        return rows
    if view.get('cue') == 'ghost':
        return [list(P['ghost']), list(P['same'])]
    if view.get('cue') in ('timing', 'timing_generic'):
        rows = [list(P['band'])]
        if (view.get('cd') or {}).get('star'):
            rows.append(list(P['star']))
        rows.append(list(P['same']))
        return rows
    return []


def local_moments(view, row, cx):
    """Right-pane moments of cue views (built from the view's own facts, not from a failed simulation)."""
    T, cd, p = cx.T, view.get('cd') or {}, view['p']
    who = tok(cd['entrant']) if cd.get('entrant') else ''
    if view.get('cue') == 'ghost':
        f = view.get('f') or {}
        reason = ''
        if view.get('why') and T.get(f"r_{view['why']}"):
            reason = T[f"r_{view['why']}"].format(trader=tok(f['trader']) if f.get('trader') else '', d=f.get('d', '?'),
                                                   s=f.get('back_s', '?'))
        return [{'t': cd['t'], 'kind': 'ghost', 'slot': 'fix', 'a': [], 'text': T['ghost'].format(reason=reason)}]
    if view.get('cue') == 'timing':
        missing = cd.get('missing') or []
        smoke = (T['band_smoke'] + ('' if cd.get('ring') else T['band_nopos'])) if 'smoke' in missing else ''
        flash = T['band_flash'] if 'flash' in missing else ''
        return [{'t': cd['band'][0], 'kind': 'band', 'slot': 'fix', 'a': [], 'text': T['band_exec'].format(smoke=smoke, flash=flash)},
                {'t': cd['entry'], 'kind': 'entry', 'slot': 'fix', 'a': [cd['entrant']],
                 'text': T['entry_exec'].format(who=who, f=T['flash_star'] if 'flash' in missing else T['only_smoke'])}]
    if view.get('cue') == 'timing_generic':
        _, fix = what_fix(view, row, cx)
        win = T['win_flash'] if p == 'entry_flash_timing' else T['win_chain']
        return [{'t': cd['band'][0], 'kind': 'band', 'slot': 'fix', 'a': [], 'text': T['band_generic'].format(win=win, fix=fix)},
                {'t': cd['entry'], 'kind': 'entry', 'slot': 'fix', 'a': [cd['entrant']], 'text': T['entry_generic'].format(who=who, fix=fix)}]
    return []


def highlight_actors(rms, vw, script):
    """Signed-off highlight actor sets per moment index (kept separate from evidence actors `a`), derived purely
    from the retained row and referenced script (H1)."""
    hl = {}
    scene = set(vw.get('scene') or ())
    links = vw.get('links') or {}
    exec_ent = (vw.get('cd') or {}).get('entrant')
    if not exec_ent and script:
        ex_m = next((m for m in script['actual']['moments'] if m['kind'] == 'exec' and m.get('actors')), None)
        if ex_m:
            exec_ent = ex_m['actors'][0]
    for i in vw['sel']:
        m = rms[i]
        k = m['kind']
        actors = list(m['a'])
        if k == 'trade_kill':
            actors = actors[:2]
        elif k == 'untraded3':
            actors = actors[:1]
        elif k in ('first_blood', 'untraded') and str(i) in links:
            near = links[str(i)][1]
            if near and near not in actors:
                actors.append(near)
        elif k == 'exec' and i in scene and exec_ent and not actors:
            actors = [exec_ent]
        if actors != m['a']:
            hl[str(i)] = actors
    return hl


def render_round(row, cx):
    """Pure render (H1): the stored row + named report projection + referenced scripts ONLY. Never touches `draw`."""
    T = cx.T
    rep = cx.rep
    rms = [load_moment(x) for x in row['moments']]
    moments = [{'t': m['t'], 'kind': m['kind'], 'a': m['a'], 'c': m['c'], 'text': render_moment(m, row, cx),
                'spike': m['spike'], 'id': m['id']} for m in rms]
    views = []
    for vw in row['views'] or [None]:
        if vw is None:
            st = 'not_assessed' if row['state'] == 'not_assessed' else 'none'
            key = 'na' if st == 'not_assessed' else 'none'
            hl0 = {}
            for i in row['sel']:
                m = rms[i]
                if m['kind'] == 'trade_kill' and len(m['a']) > 2:
                    hl0[str(i)] = list(m['a'][:2])
            views.append({'p': None, 'state': 'none', 'read': st, 'title': T[f'{key}_title'], 'what': T[f'{key}_what'],
                          'fix': '', 'note': T['none_note'] if key == 'none' else '', 'moments': [], 'proof': [],
                          'sel': row['sel'], 'scene': [], 'links': {}, 'hl': hl0})
            continue
        script = None
        if vw.get('src') == 'rotate':
            script = vw['script']
        elif vw.get('src'):
            script = cx.scripts.get((row['r'], vw['p']))
        what, fix = what_fix(vw, row, cx)
        out = {'p': vw['p'], 'state': vw['st'], 'title': cx.shorts.get(vw['p'], vw['p']), 'what': what, 'fix': fix,
               'reason': None, 'note': None, 'label': None, 'moments': [], 'proof': [], 'sel': vw['sel'],
               'scene': vw.get('scene', []), 'anchor': vw.get('anchor'),
               'links': {i: [l2[0], l2[1], T['m_label'].format(m=fmt_m(l2[2]))] for i, l2 in (vw.get('links') or {}).items()},
               'hl': highlight_actors(rms, vw, script)}
        p_lab = {'retake_together': 'retake', 'exec_smoke_and_flash': 'exec', 'entry_trade_spacing': 'trade'}.get(vw['p'])
        if vw['st'] == 'sim':
            sm = vw.get('sm') or {}
            rmoms = []
            for m in script['sim']['moments']:
                if m['slot'] == 'observed' or m.get('_real', False) or m['slot'] not in ('fix', 'budget'):
                    continue
                rm = {'t': m['t'], 'kind': m['kind'], 'slot': m['slot'], 'a': m['actors'],
                      'text': render_fix_moment(m, row, cx, script, vw, p_lab)}
                # Signed-off right-pane drawing hints reconstructed purely from retained script
                if p_lab == 'trade' and m['kind'] == 'death' and m['slot'] == 'fix' and len(m['actors']) >= 2:
                    z_m = (m.get('f') or {}).get('z_m')
                    if z_m is not None:
                        rm['link'] = [m['actors'][0], m['actors'][1], T['m_label'].format(m=fmt_m(z_m))]
                if p_lab == 'retake' and m['kind'] == 'together':
                    rm['spike'] = True
                rmoms.append(rm)
            out['moments'] = rmoms
            out['label'] = T['sim_label']
            et = sm.get('et', script['sim'].get('enemies_at'))
            kr = sm.get('kr')
            if kr and et is not None and kr[1] != et:
                out['note'] = T['sim_note_kill'].format(c=cx.clock(row, et), killer=tok(kr[0]), kc=cx.clock(row, kr[1]))
            else:
                out['note'] = T['sim_note'].format(c=cx.clock(row, et) if et is not None else '?')
        elif vw['st'] == 'cue':
            out['moments'] = local_moments(vw, row, cx)
            out['label'] = T['cue_ghost_label'] if vw['cue'] == 'ghost' else T['cue_timing_label'].format(
                star=T['cue_timing_star'] if (vw.get('cd') or {}).get('star') else '')
            if vw['cue'] != 'ghost' and vw.get('why') and T.get(f"r_{vw['why']}"):
                out['reason'] = T[f"r_{vw['why']}"]
        else:
            if vw.get('why') and T.get(f"r_{vw['why']}") and (vw['p'] != 'retake_together' or vw['why'] in ('no_util_change', 'no_time_change')):
                out['reason'] = T[f"r_{vw['why']}"].format(trader=tok((vw.get('f') or {}).get('trader', '')), d=(vw.get('f') or {}).get('d', '?'),
                                                         s=(vw.get('f') or {}).get('back_s', '?'))
        if script is not None and p_lab == 'retake' and vw['st'] != 'sim':
            out['moments'] += [{'t': m['t'], 'kind': m['kind'], 'slot': 'budget', 'a': m['actors'],
                                'text': render_fix_moment(m, row, cx, script, vw, p_lab)}
                               for m in script['actual']['moments'] if m['slot'] == 'budget']
        out['proof'] = proof_rows(vw, script, row, cx)
        views.append(out)
    # summary (report projection + the default view)
    bits = [T['sum_att'] if rep['side'] == 'attack' else T['sum_def']]
    rej = row.get('rej') or ()
    ex = rep.get('exec') if 'exec' not in rej else None
    if ex:
        kinds = ex.get('kinds') or []
        if ex['team'] == 'us':
            kl = T['sum_kinds'].format(list=T['list_sep'].join(cx.kinds_names[x] for x in sorted(kinds))) if kinds else T['sum_kinds_none']
            bits.append(T['sum_exec_us'].format(site=ex['site'], kinds=kl))
        else:
            bits.append(T['sum_exec_them'].format(site=ex['site']))
    fb = next((m for m in rms if m['kind'] == 'first_blood'), None)
    if fb:
        bits.append(T['sum_fb_us'] if fb['f']['ours'] else T['sum_fb_them'])
    if rep.get('plant') and 'plant' not in rej:
        bits.append(T['sum_plant_us'] if rep['plant']['team'] == 'us' else T['sum_plant_them'])
    bits.append(cx.result_names[result_key(rep)])
    v0 = views[0]
    tail = (T['sum_fix'].format(title=v0['title']) if v0['state'] != 'none' else
            T['sum_na'] if v0.get('read') == 'not_assessed' else T['sum_none'])
    sep = '，' if cx.lang == 'zh-CN' else ', '
    summary = sep.join(bits) + T['stop'] + ('' if cx.lang == 'zh-CN' else ' ') + tail
    return {'moments': moments, 'views': views, 'summary': summary}


# ---- drawing payloads (QA folder only) ----------------------------------------------------------------------
# Round 8 (H1): two producers, one output format. The builder-present path (`sim_payload`, `cue_payload`,
# `static_svgs` on the builder's scene) is only the parity oracle; the page loads what `assemble_team` derives
# from the persisted store. Both go through the same canonical helpers: map coordinates at 5 decimals (3.6),
# fixed key order, enemy markers sorted by player id, overlay labels from one table per language.
OV_LABEL = {
    'zh-CN': {'ghost': '补枪位', 'ring': '危险来自这里（事后看到的）', 'hold_exec': '等烟', 'star': '闪光时机',
              'hold_rotate': '留在点里', 'ghost_cue': '补枪位（静态示意，模拟不了）'},
    'en': {'ghost': 'Trade spot', 'ring': 'Danger came from here (seen afterwards)', 'hold_exec': 'Wait for the smoke',
           'star': 'Flash timing', 'hold_rotate': 'Stay on site', 'ghost_cue': 'Trade spot (static sketch, cannot be simulated)'},
}


def r5(x):
    return None if x is None else round(x, COORD_DP)


def ov_out(typ, frm, to, label, uv=None, r=None, actor=None):
    o = {'type': typ, 'from': frm, 'to': to, 'label': label}
    if uv is not None:
        o.update(u=r5(uv[0]), v=r5(uv[1]), r=r5(r))
    if actor is not None:
        o['actor'] = actor
    return o


def obj_state(plant, D, scene_kind):
    """H4: the spike is drawn solid only if planted before D; a plant after D is an observed reference only in a
    retake scene (the plant is that scene's input); defuse / detonation never advance the simulated objective."""
    obj = {'plant': None, 'plant_t': plant}
    if plant is not None:
        obj['plant'] = 'before' if plant < D else ('ref' if scene_kind == 'retake' else None)
    return obj


def sim_out(s, by_eng, enemies, overlays, obj):
    return {'t0': s['t0'], 't1': s['t1'], 'diverge': s['diverge'],
            'edits': {by_eng[e['actor']]: {k: e[k] for k in ('hold', 'go', 'until')} for e in s['edits']},
            'cast': {by_eng[c['actor']]: {'until': c['until']} for c in s['cast']},
            'freeze': s['freeze_ours_at'], 'kills': s['kills'],
            'enemies': {ps: enemies[ps] for ps in sorted(enemies)}, 'enemies_t': s.get('enemies_at'),
            'overlays': overlays, 'band': s['timeline']['band'], 'bars': s['timeline']['bars'], 'obj': obj}


def ov_key(typ, scene_kind):
    return {'hold': 'hold_rotate' if scene_kind == 'rotate' else 'hold_exec'}.get(typ, typ)


def sim_payload(b, rd, scene_kind, lang):
    """Builder-present oracle: the simulation payload from the builder's script, its enemy marks and overlays.
    Every enemy marker carries its own source timestamp and kind ('frame', 'kill', or 'snap')."""
    s, rp, sc = b.sim, b.rp, b.sc
    plant = rd.inp.plant if rd.inp.plant is not None and rd.inp.plant < rd.inp.end else None
    # TA-2b ruling 6: every marker carries its own sample time (kill row, snapshot or frame)
    enemies = {ps: [r5(m['u']), r5(m['v']), m['t'], m.get('at', 'frame')] for ps, m in b.pay['enemy_marks'].items()}
    ovs = []
    for o in b.pay['sim_overlays']:
        typ = o['type']
        if typ == 'wait':
            who = sc.elements[o['el']]['label'][1]['ps']
            label = S.S[lang]['r_l_wait'].format(agent=rp.name(who, lang))
            zh = S.S['zh-CN']['r_l_wait'].format(agent=rp.name(who, 'zh-CN'))
        else:
            label, zh = OV_LABEL[lang][ov_key(typ, scene_kind)], OV_LABEL['zh-CN'][ov_key(typ, scene_kind)]
        assert o['label'] == zh, (o['label'], zh)          # the table says what the builder said
        if 'el' in o:
            e = sc.elements[o['el']]
            ovs.append(ov_out(typ, o['from'], o['to'], label, uv=e['uv'], r=rp.m_to_u(e['r_m']) if e['r_m'] else None))
        else:
            ovs.append(ov_out(typ, o['from'], o['to'], label, actor=rp.by_eng[o['actor']]))
    return sim_out(s, rp.by_eng, enemies, ovs, obj_state(plant, s['diverge'], scene_kind))


def cue_payload(c, rp, rd, lang):
    """Builder-present oracle: a ghost cue from the builder's scene element, a timing cue from the cue data."""
    cd = c['cuedata']
    T = OV_LABEL[lang]
    if c['cue'] == 'ghost':
        e = c['sc'].elements[cd['el']]
        return {'overlays': [ov_out('ghost', cd['t'], cd['t'] + CUE_TAIL_MS, T['ghost_cue'], uv=e['uv'],
                                    r=rp.m_to_u(e['r_m']) if e['r_m'] else None)], 'band': None}
    star_to = cd.get('star_to', cd['entry'] + CUE_TAIL_MS)
    ov = [ov_out('star', cd['entry'], star_to, T['star'], actor=rp.by_eng[cd['entrant']])] if cd['star'] else []
    return {'overlays': ov, 'band': cd['band']}


def static_view(sc):
    """The static fallback's scene: drawn elements only (round 8: no header lines, timeline or trails, which the
    retained store does not keep), map coordinates at 5 decimals. Labels still come from the builder's closures."""
    sc2 = copy.copy(sc)
    sc2.elements = [dict(e, uv=None if e['uv'] is None else (r5(e['uv'][0]), r5(e['uv'][1])), pts=None) for e in sc.elements]
    sc2.text = {lang: [] for lang in LANGS}
    sc2.timeline = None
    sc2.named = set()
    sc2.callout_near = [(r5(p[0]), r5(p[1])) for p in sc.callout_near]
    return sc2


def static_svgs(sc, lang):
    href = sc.rp.png.as_uri()
    out = {}
    for theme in ('dark', 'light'):
        svg, _ = S.render(sc, lang, theme, S.WIDTHS['desktop'], embed=False, state='fix')
        out[theme] = svg.replace(href, f'assets/maps/{sc.rp.png.name}')
    return out


# ---- team_schematics scene record (local only) -----------------------------------------------------------------
def eng_name(names, eng):
    return names.get(eng, eng.split(' ', 1)[1])


def label_text(scene_kind, kind, arg, lang, nm):
    """The scene's element label from its persisted, language-independent argument (players by engine name)."""
    T = S.S[lang]
    if kind == 'agent':
        return nm(arg['who'])
    if kind == 'kind':
        return T['kind'][arg]
    if scene_kind == 'trade':
        return {'victim': lambda: T['t_l_victim'].format(victim=nm(arg['who'])),
                'killer': lambda: T['t_l_killer'].format(killer=nm(arg['who'])),
                'near': lambda: T['t_l_near'].format(near=nm(arg['who']), m=arg['m']),
                'ghost': lambda: T['t_l_ghost']}[kind]()
    if scene_kind == 'retake':
        return {'spike': lambda: T['r_l_spike'],
                'arr': lambda: T['r_l_arr'].format(agent=nm(arg['who']), t=arg['t'][1:]),
                'wait': lambda: T['r_l_wait'].format(agent=nm(arg['who'])),
                'anchor': lambda: T['r_l_anchor'].format(agent=nm(arg['who']), site=arg['site']),
                'dead': lambda: T['r_l_dead'].format(agent=nm(arg['who']), t=arg['clock'])}[kind]()
    if scene_kind == 'exec':
        return {'entrant': lambda: T['e_l_entrant'].format(agent=nm(arg['who'])),
                'killer': lambda: T['e_l_killer'].format(agent=nm(arg['who'])),
                'ring': lambda: T['e_l_ring'], 'star': lambda: T['e_l_star'],
                'dead': lambda: T['e_l_dead'].format(agent=nm(arg['who']))}[kind]()
    raise KeyError((scene_kind, kind))


def label_arg(sc, rp, kind, arg):
    """Persisted label argument: engine names instead of player ids, the closure's other inputs made explicit."""
    eng = lambda ps: rp.players[ps]['eng']  # noqa: E731
    if arg is None:
        return None
    if kind == 'kind':
        return arg
    if kind in ('arr', 'wait'):
        out = {'who': eng(arg['ps'])}
        if kind == 'arr':
            out['t'] = arg['fact_t']
        return out
    if kind == 'dead' and sc.kind == 'retake':
        return {'who': eng(arg[0]), 'clock': rp.dto_time(sc.r, arg[1])}
    out = {'who': eng(arg)}
    if kind == 'anchor':
        out['site'] = next(e['src']['site'] for e in sc.elements if e['type'] == 'spike')
    if kind == 'near':
        k = next(x for x in rp.kill_events(sc.r) if x['kill_id'] == sc.subject['kill_id'])
        vl, kl = rp.players[k['victim']]['label'], rp.players[k['killer']]['label']
        dk = [x for x in rp.dto_round(sc.r)['kills'] if x['victim'] == vl and x['killer'] == kl
              and x['t'] == rp.dto_time(sc.r, k['time_ms'])]
        out['m'] = dk[0]['mate_m']
    return out


def scene_record(sc, rp):
    """team_schematics scene (3.6, local only): both element layers at 5 decimals with language-independent label
    arguments and actors by engine name; trails stay as placeholders without points so element indices (script
    overlays, cue `el`) keep their meaning; the callout context as element indices. Every label is re-rendered
    from the record and compared with the builder's own closure, both languages."""
    els = []
    for e in sc.elements:
        lab = None
        if e['label']:
            kind, arg = e['label']
            lab = [kind, label_arg(sc, rp, kind, arg)]
            for lang in LANGS:
                want = sc.labels[kind](lang, arg)
                got = label_text(sc.kind, kind, lab[1], lang, lambda x, _l=lang: rp.name(rp.by_eng[x], _l))
                assert got == want, (sc.kind, kind, lang, got, want)
        els.append({'type': e['type'], 'layer': e['layer'], 'role': e['role'],
                    'uv': None if e['uv'] is None else [r5(e['uv'][0]), r5(e['uv'][1])], 'r_m': e['r_m'], 'label': lab,
                    'req': e['req'], 'label_req': e['label_req'],
                    'actor': rp.players[rp.by_label[e['actor']]]['eng'] if e['actor'] else None})
    near = []
    for p in sc.callout_near:
        i = next(i for i, e in enumerate(sc.elements) if e['uv'] is not None and tuple(e['uv']) == tuple(p))
        near.append(i)
    return {'kind': sc.kind, 'mode': sc.mode, 'coverage': dict(sc.coverage), 'elements': els, 'near': near}


class MapRef:
    """Static app reference for one map (pipeline/ref, shipped with the app): minimap calibration, callouts in the
    engine's callout_id order, the minimap image. Not replay data and not builder state."""

    def __init__(self, map_codename):
        tf = next(x for x in csv.DictReader(open(ROOT / 'pipeline/ref/map_minimap.csv', encoding='utf-8'))
                  if x['map_codename'] == map_codename)
        self.xm, self.ym = float(tf['x_multiplier']), float(tf['y_multiplier'])
        self.xa, self.ya = float(tf['x_scalar_add']), float(tf['y_scalar_add'])
        rows = sorted((x for x in csv.DictReader(open(ROOT / 'pipeline/ref/map_callouts.csv', encoding='utf-8'))
                       if x['map_codename'] == map_codename), key=lambda x: (x['super_region'], x['region_en']))
        self.callouts = []
        for x in rows:
            fx, fy = float(x['x']), float(x['y'])
            self.callouts.append({'u': fy * self.xm + self.xa, 'v': fx * self.ym + self.ya,
                                  'zh': x['region_zh'] if x['super_zh'] in x['region_zh'] else x['super_zh'] + x['region_zh'],
                                  'en': x['region_en'] if x['region_en'].startswith(x['super_en']) else f"{x['super_en']} {x['region_en']}"})
        self.png = S.MAPS / f'{map_codename}.png'

    def m_to_u(self, m):
        return m * 100 * abs(self.xm)


class Labels:
    def __init__(self, scene_kind, lang, names):
        self.kind, self.lang, self.names = scene_kind, lang, names

    def __getitem__(self, kind):
        return lambda lang, arg: label_text(self.kind, kind, arg, lang, lambda x: eng_name(self.names, x))


def record_scene(rec, mref, mid, team, r, lang, names):
    """A renderable scene from the team_schematics record alone (the static fallback, round 8)."""
    def actor_label(eng):
        tm, agent = eng.split(' ', 1)
        return f"{'us' if tm == team else 'them'}:{agent}"
    els = [{'type': e['type'], 'layer': e['layer'], 'role': e['role'], 'uv': None if e['uv'] is None else tuple(e['uv']),
            'pts': None, 'r_m': e['r_m'], 'label': tuple(e['label']) if e['label'] else None, 'req': e['req'],
            'label_req': e['label_req'], 'key': None, 'src': None, 'actor': actor_label(e['actor']) if e['actor'] else None}
           for e in rec['elements']]
    sc = SimpleNamespace(rp=SimpleNamespace(mid=mid, team=team, png=mref.png, callouts=mref.callouts, m_to_u=mref.m_to_u),
                         kind=rec['kind'], r=r, elements=els, text={lang: []}, timeline=None, named=set(),
                         coverage=rec['coverage'], mode=rec['mode'], callout_near=[els[i]['uv'] for i in rec['near']],
                         labels=Labels(rec['kind'], lang, names))
    sc.needs = lambda state: S.Scene.needs(sc, state)
    return sc


# ---- 6 the reader-side assembler (round 8, H1) --------------------------------------------------------------------
def track_rows(tracks, ps):
    return tracks.get(str(ps)) or tracks.get(ps) or []


def derive_enemies(script, sm, tracks, kills, players, team, issues=None):
    """Enemy markers at read time from the round's replay tracks: the scene's own kill row for the killer named in
    `sm.kr`, an exact sample for each `sm.sn` snapshot, else the latest alive sample at most one replay step before
    `enemies_at` (S14). No tracks -> no markers (the page shows the static fallback then)."""
    if tracks is None:
        return {}
    script_sim = script['sim']
    by_eng = {p['eng']: p['id'] for p in players}
    at, out = script_sim.get('enemies_at'), {}
    kr = sm.get('kr')
    snaps = {eng: t for eng, t in sm.get('sn') or []}
    for p in players:
        if p['team'] == team:
            continue
        ps, eng = p['id'], p['eng']
        if kr and kr[0] == eng:
            # TA-2b ruling 7: the kill row by (t, killer, victim); the victim is named by the script moment that
            # references sim.enemy_kill. Rows are counted on that identity triple first (fix F2); not exactly one row,
            # or the one row without the killer's position: no marker (never a guess) and an issue (the reader's
            # fallback, `derive_view_data`).
            mm = kill_ref_moment(script, script_sim.get('enemy_kill'))
            victim = by_eng.get(mm['actors'][0]) if mm and mm['actors'][1] == eng else None
            ks = [k for k in kills if k['t'] == kr[1] and k['killer'] == ps and k['victim'] == victim and victim is not None]
            if len(ks) == 1 and ks[0]['ku'] is not None and ks[0]['kv'] is not None:
                out[ps] = [r5(ks[0]['ku']), r5(ks[0]['kv']), kr[1], 'kill']
            elif issues is not None:
                issues.append(('kr', len(ks)))
            continue
        fr = track_rows(tracks, ps)
        if eng in snaps:
            f = [x for x in fr if x[0] == snaps[eng]]
            if len(f) != 1 or f[0][1] is None or f[0][2] is None:
                if issues is not None:
                    issues.append(('sn', eng))
                continue
            out[ps] = [f[0][1], f[0][2], snaps[eng], 'snap']
            continue
        prev = [x for x in fr if x[0] <= at]
        if prev and prev[-1][1] is not None and prev[-1][2] is not None and prev[-1][4] and at - prev[-1][0] <= S.FRESH_MS:
            out[ps] = [prev[-1][1], prev[-1][2], prev[-1][0], 'frame']      # TA-2b ruling 6: its own sample time
    return out


def derive_overlays(scene_kind, s, rec, lang, names, by_eng, m_to_u):
    T, out = OV_LABEL[lang], []
    els = rec['elements'] if rec else []
    elu = lambda e: (e['uv'], m_to_u(e['r_m']) if e['r_m'] else None)  # noqa: E731
    if scene_kind == 'trade':
        for o in s['overlays']:
            uv, rr = elu(els[o['el']])
            out.append(ov_out('ghost', o['from'], o['to'], T['ghost'], uv=uv, r=rr))
    elif scene_kind == 'retake':
        for o in s['overlays']:
            e = els[o['el']]
            uv, rr = elu(e)
            out.append(ov_out('wait', o['from'], o['to'], S.S[lang]['r_l_wait'].format(agent=eng_name(names, e['label'][1]['who'])),
                              uv=uv, r=rr))
    elif scene_kind == 'exec':
        ent = by_eng[next(e['label'][1]['who'] for e in els if e['label'] and e['label'][0] == 'entrant')]
        for o in s['overlays']:
            e = els[o['el']]
            if e['type'] == 'ring':
                uv, rr = elu(e)
                ed = s['edits'][0]
                out.append(ov_out('ring', o['from'], o['to'], T['ring'], uv=uv, r=rr))
                out.append(ov_out('hold', ed['hold'], ed['go'], T['hold_exec'], actor=by_eng[ed['actor']]))
        for o in s['overlays']:
            if els[o['el']]['type'] == 'star':
                out.append(ov_out('star', o['from'], o['to'], T['star'], actor=ent))
    elif scene_kind == 'rotate':
        ed = s['edits'][0]
        out.append(ov_out('hold', ed['hold'], s['t1'], T['hold_rotate'], actor=by_eng[ed['actor']]))
    return out


def derive_view(sv, row, entry, tracks, ctx, lang):
    """Every drawing payload of one stored view, at read time. Inputs: the stored view and its row, the
    team_schematics entry it references (script + scene), the round's replay tracks (or None), the match's player
    list, the static map reference and the report's names. Returns ({sim, cue, static}, [inconsistencies])."""
    out, issues = {}, []
    src = sv.get('src')
    script = sv.get('script') if src == 'rotate' else (entry or {}).get('script')
    rec = (entry or {}).get('scene') if src == 'team_schematics' else None
    scene_kind = 'rotate' if src == 'rotate' else (rec or {}).get('kind')
    if sv['st'] == 'sim':
        s, sm = script['sim'], sv.get('sm') or {}
        obj = obj_state(row['clk'][1], s['diverge'], scene_kind)
        if sm.get('obj') != obj or sm.get('et') != s.get('enemies_at'):
            issues.append(('sm', row['r'], sv['p']))
        iss = []
        enemies = derive_enemies(script, sm, tracks, (ctx['kills'] or {}).get(row['r'], []), ctx['players'], ctx['team'], iss)
        issues += [(x[0], row['r'], sv['p']) for x in iss]
        out['sim'] = sim_out(s, ctx['by_eng'], enemies,
                             derive_overlays(scene_kind, s, rec, lang, ctx['names'], ctx['by_eng'], ctx['mref'].m_to_u), obj)
        if sorted({o['type'] for o in out['sim']['overlays']}) != sm.get('ov'):
            issues.append(('ov', row['r'], sv['p']))
    elif sv['st'] == 'cue':
        cd, T = sv.get('cd') or {}, OV_LABEL[lang]
        if sv['cue'] == 'ghost':
            e = rec['elements'][cd['el']]
            out['cue'] = {'overlays': [ov_out('ghost', cd['t'], cd['t'] + CUE_TAIL_MS, T['ghost_cue'], uv=e['uv'],
                                              r=ctx['mref'].m_to_u(e['r_m']) if e['r_m'] else None)], 'band': None}
        else:
            star_to = cd.get('star_to', cd['entry'] + CUE_TAIL_MS)
            ov = [ov_out('star', cd['entry'], star_to, T['star'], actor=ctx['by_eng'][cd['entrant']])] if cd.get('star') else []
            out['cue'] = {'overlays': ov, 'band': cd['band']}
    if rec and rec['elements'] and ctx['draw']:
        sc = record_scene(rec, ctx['mref'], ctx['mid'], ctx['team'], row['r'], lang, ctx['names'])
        out['static'] = static_svgs(sc, lang)
    return out, issues


def round_response(row, page, dto, bad_r, lang, dp, score):
    """One round of the page's team response (both producers): rendered text plus drawing payloads."""
    t0 = row['clk'][0] - 500
    pviews = []
    for vw in page['views']:
        d = dp.get(vw['p'], {}) if vw['p'] else {}
        tt = [row['clk'][2]] + [page['moments'][i]['t'] for i in vw['sel']] + [x['t'] for x in vw['moments']]
        if d.get('sim'):
            tt.append(d['sim']['t1'])
        pviews.append(dict(vw, t0=t0, t1=max(tt) + 1500, sim=d.get('sim'), cue=d.get('cue'), static=d.get('static'),
                           others=[x['p'] for x in page['views'] if x['p'] and x['p'] != vw['p']]))
    return {'r': row['r'], 'v': row['v'], 'side': dto['side'], 'won': dto['won'], 'result': S.S[lang]['result'][result_key(dto)],
            'score': list(score), 'buy': {k: TX[lang]['buy'].get(x, x) for k, x in dto['buy'].items()},
            'moments': page['moments'], 'views': pviews, 'summary': page['summary'], 'read': row['state'],
            'bad': bad_r, 'checks': row['chk']}


def team_response(req, res, rounds, team):
    m = req['matches'][0]
    return {'team': team, 'focus': m['focus'] is not None, 'score': m['score'], 'first_side': m['first_side_us'],
            'issues': res['issues'], 'rounds': rounds, 'v': PROJ_V}


def bad_by_round(res):
    bad = collections.defaultdict(list)
    for it in res['items']:
        for _, r in it['bad_units']:
            if r is not None:
                bad[r].append(it['principle'])
    return bad


def load_report(mid, team, lang):
    return json.loads((TA.CACHE / f'{mid}.{team}.{lang}.json').read_text(encoding='utf-8'))


def persist_store(store, folder=None, tracks_dir=None):
    """Write the retained store and read it back: the assembler sees only what was persisted. team_round_replay
    (rows, account-free), team_schematics (scripts + scenes, coordinates: local only), the match's player list and
    map; the round's replay tracks are the files the page already loads (data/<mid>/r<r>.json). Without a folder
    (the 13-match survey) a JSON round trip stands in for the files."""
    blob = {k: store[k] for k in ('mid', 'rows', 'schematics', 'match')}
    if folder is not None:
        folder.mkdir(parents=True, exist_ok=True)
        for k in ('rows', 'schematics', 'match'):
            name = {'rows': 'team_round_replay', 'schematics': 'team_schematics', 'match': 'match'}[k]
            (folder / f'{name}.json').write_text(json.dumps(blob[k], ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        out = {'mid': store['mid']}
        for k in ('rows', 'schematics', 'match'):
            name = {'rows': 'team_round_replay', 'schematics': 'team_schematics', 'match': 'match'}[k]
            out[k] = json.loads((folder / f'{name}.json').read_text(encoding='utf-8'))
        out['tracks'] = lambda r: (json.loads((tracks_dir / f'r{r}.json').read_text(encoding='utf-8'))
                                   if (tracks_dir / f'r{r}.json').exists() else None)
        return out
    out = json.loads(json.dumps(blob, ensure_ascii=False))
    tr = {r: json.dumps(p, separators=(',', ':')) for r, p in store['tracks'].items()}
    out['tracks'] = lambda r: json.loads(tr[r]) if r in tr else None
    return out


def assemble_team(store, team, lang, tracks_ok=True, draw=True):
    """H1 (round 8): the reader-side assembler. Its only inputs are the retained team_round_replay rows, the
    team_schematics scripts and scenes they reference, the coach report they name (request cache and its TA-1
    result) and the round's replay tracks with the match's player list, plus the static map reference. It derives
    every drawing payload (simulation, cue, static fallback), clock and evidence at read time; nothing from the
    builder. Returns (response, inconsistencies)."""
    mid = store['mid']
    req = load_report(mid, team, lang)
    res = assessment.assess_request(req, 'M1')
    bad = bad_by_round(res)
    players = store['match']['players']
    names = report_ctx(None, mid, team, lang, {}, {}).names
    ctx = {'mid': mid, 'team': team, 'players': players, 'by_eng': {p['eng']: p['id'] for p in players},
           'names': names, 'mref': MapRef(store['match']['map']), 'kills': {}, 'draw': draw}
    sch = store['schematics'][team]
    dtos = {x['r']: x for x in req['matches'][0]['rounds']}
    rounds, score, issues = [], [0, 0], []
    for row in sorted(store['rows'][team], key=lambda x: x['r']):
        r = row['r']
        dto = dtos[r]
        scripts = {(r, k.split(':', 1)[1]): x['script'] for k, x in sch.items() if int(k.split(':', 1)[0]) == r}
        page = render_round(row, report_ctx(None, mid, team, lang, dto, scripts))
        tracks = store['tracks'](r) if tracks_ok else None
        ctx['kills'] = {r: (tracks or {}).get('kills', [])}
        dp = {}
        for sv in row['views']:
            dp[sv['p']], iss = derive_view(sv, row, sch.get(f"{r}:{sv['p']}"), (tracks or {}).get('tracks') if tracks else None, ctx, lang)
            issues += iss
        rounds.append(round_response(row, page, dto, bad[r], lang, dp, score))
        score[0 if dto['won'] else 1] += 1
    return team_response(req, res, rounds, team), issues


# ---- 6b the language-free reader response (TA-2b ruling 2: the Rust reader's target) ----------------------------
def ov_data(typ, frm, to, uv=None, r=None, actor=None, who=None):
    """A language-free overlay: type, time span, map position (5 decimals) or the player it follows; the copy
    (labels) is TA-4b's, from the frozen TA-3 templates."""
    o = {'type': typ, 'from': frm, 'to': to}
    if uv is not None:
        o.update(u=r5(uv[0]), v=r5(uv[1]), r=r5(r))
    if actor is not None:
        o['actor'] = actor
    if who is not None:
        o['who'] = who
    return o


def derive_overlays_data(scene_kind, s, rec, by_eng, m_to_u):
    """derive_overlays without labels (same order, same geometry)."""
    out = []
    els = rec['elements'] if rec else []
    elu = lambda e: (e['uv'], m_to_u(e['r_m']) if e['r_m'] else None)  # noqa: E731
    if scene_kind == 'trade':
        for o in s['overlays']:
            uv, rr = elu(els[o['el']])
            out.append(ov_data('ghost', o['from'], o['to'], uv=uv, r=rr))
    elif scene_kind == 'retake':
        for o in s['overlays']:
            e = els[o['el']]
            uv, rr = elu(e)
            out.append(ov_data('wait', o['from'], o['to'], uv=uv, r=rr, who=e['label'][1]['who']))
    elif scene_kind == 'exec':
        for o in s['overlays']:
            e = els[o['el']]
            if e['type'] == 'ring':
                uv, rr = elu(e)
                ed = s['edits'][0]
                out.append(ov_data('ring', o['from'], o['to'], uv=uv, r=rr))
                out.append(ov_data('hold', ed['hold'], ed['go'], actor=by_eng[ed['actor']]))
        ent = next((by_eng[e['label'][1]['who']] for e in els if e['label'] and e['label'][0] == 'entrant'), None)
        for o in s['overlays']:
            if els[o['el']]['type'] == 'star':
                out.append(ov_data('star', o['from'], o['to'], actor=ent))
    elif scene_kind == 'rotate':
        ed = s['edits'][0]
        out.append(ov_data('hold', ed['hold'], s['t1'], actor=by_eng[ed['actor']]))
    return out


def right_moments_data(vw, script):
    """The right pane's moments without text: the same selection as render_round / local_moments."""
    p_lab = {'retake_together': 'retake', 'exec_smoke_and_flash': 'exec', 'entry_trade_spacing': 'trade'}.get(vw['p'])
    cd, out = vw.get('cd') or {}, []
    if vw['st'] == 'sim':
        for m in script['sim']['moments']:
            if m['slot'] == 'observed' or m.get('_real', False) or m['slot'] not in ('fix', 'budget'):
                continue
            rm = {'t': m['t'], 'kind': m['kind'], 'slot': m['slot'], 'a': m['actors']}
            if m.get('f'):
                rm['f'] = m['f']
            if p_lab == 'trade' and m['kind'] == 'death' and m['slot'] == 'fix' and len(m['actors']) >= 2:
                z_m = (m.get('f') or {}).get('z_m')
                if z_m is not None:
                    rm['link'] = [m['actors'][0], m['actors'][1], z_m]
            if p_lab == 'retake' and m['kind'] == 'together':
                rm['spike'] = True
            out.append(rm)
    elif vw['st'] == 'cue':
        if vw.get('cue') == 'ghost':
            out = [{'t': cd['t'], 'kind': 'ghost', 'slot': 'fix', 'a': []}]
        elif vw.get('cue') in ('timing', 'timing_generic'):
            out = [{'t': cd['band'][0], 'kind': 'band', 'slot': 'fix', 'a': []},
                   {'t': cd['entry'], 'kind': 'entry', 'slot': 'fix', 'a': [cd['entrant']]}]
    if script is not None and p_lab == 'retake' and vw['st'] != 'sim':
        for m in script['actual']['moments']:
            if m['slot'] != 'budget':
                continue
            rm = {'t': m['t'], 'kind': m['kind'], 'slot': 'budget', 'a': m['actors']}
            # TA-4b carry-over (a), NAV_EXPORT_SPEC 2.1: replay.fix.could_group_* need these three facts; only
            # these keys, only on could_group (the Rust reader's could_group_facts)
            if m['kind'] == 'could_group':
                f = {k: m['f'][k] for k in COULD_GROUP_FACTS if k in (m.get('f') or {})}
                if f:
                    rm['f'] = f
            out.append(rm)
    return out


COULD_GROUP_FACTS = ('status', 'last', 'spare_ms')


def frames_whole(s, tracks, by_eng):
    """TA-2b fix F4: every kept frame a simulation plays for an edited player, the hold frame (exactly one) through
    the frame at `until`, is alive with both coordinates."""
    for e in s.get('edits') or []:
        ps = by_eng.get(e.get('actor'))
        hold, until = e.get('hold'), e.get('until')
        if ps is None or not isinstance(hold, int) or not isinstance(until, int):
            return False
        fr = track_rows(tracks, ps)
        used = [x for x in fr if hold <= x[0] <= until]
        if sum(1 for x in fr if x[0] == hold) != 1 or not used or used[-1][0] != until:
            return False
        if not all(x[1] is not None and x[2] is not None and x[4] for x in used):
            return False
    return True


def derive_view_data(sv, row, entry, tracks, ctx):
    """derive_view without text: ({sim, cue, static, fb}, [inconsistencies]). With the round's tracks, a simulation
    whose killer marker does not resolve (ruling 7) or whose kept frames are not whole (fix F4) is not returned: the
    view takes its static fallback (`fb`: kill_marker / no_position)."""
    out, issues = {}, []
    src = sv.get('src')
    script = sv.get('script') if src == 'rotate' else (entry or {}).get('script')
    rec = (entry or {}).get('scene') if src == 'team_schematics' else None
    scene_kind = 'rotate' if src == 'rotate' else (rec or {}).get('kind')
    if sv['st'] == 'sim':
        s, sm = script['sim'], sv.get('sm') or {}
        obj = obj_state(row['clk'][1], s['diverge'], scene_kind)
        if sm.get('obj') != obj or sm.get('et') != s.get('enemies_at'):
            issues.append(('sm', row['r'], sv['p']))
        iss = []
        enemies = derive_enemies(script, sm, tracks, (ctx['kills'] or {}).get(row['r'], []), ctx['players'], ctx['team'], iss)
        issues += [(x[0], row['r'], sv['p']) for x in iss]
        if tracks is not None and any(x[0] == 'kr' for x in iss):
            out['fb'] = 'kill_marker'
        elif tracks is not None and not frames_whole(s, tracks, ctx['by_eng']):
            out['fb'] = 'no_position'
            issues.append(('frames', row['r'], sv['p']))
        else:
            out['sim'] = sim_out(s, ctx['by_eng'], enemies, derive_overlays_data(scene_kind, s, rec, ctx['by_eng'], ctx['mref'].m_to_u), obj)
            if sorted({o['type'] for o in out['sim']['overlays']}) != sm.get('ov'):
                issues.append(('ov', row['r'], sv['p']))
    elif sv['st'] == 'cue':
        cd = sv.get('cd') or {}
        if sv['cue'] == 'ghost':
            e = rec['elements'][cd['el']]
            out['cue'] = {'overlays': [ov_data('ghost', cd['t'], cd['t'] + CUE_TAIL_MS, uv=e['uv'],
                                               r=ctx['mref'].m_to_u(e['r_m']) if e['r_m'] else None)], 'band': None}
        else:
            star_to = cd.get('star_to', cd['entry'] + CUE_TAIL_MS)
            ov = [ov_data('star', cd['entry'], star_to, actor=ctx['by_eng'][cd['entrant']])] if cd.get('star') else []
            out['cue'] = {'overlays': ov, 'band': cd['band']}
    if rec and rec['elements']:
        out['static'] = rec
    return out, issues, script


def round_data_response(row, dto, bad_r, dp, score, tracks_ok, tracks_why=None):
    """One round of the language-free team response: the stored row's facts, the report fields it names and the
    drawing payloads derived at read time. No text. Without the round's tracks, `tracks_why` says why (fix F3:
    no_replay / no_frames; the App also no_table); a view that takes its static fallback names it in `fb` (F2, F4)."""
    rms = [load_moment(x) for x in row['moments']]
    t0 = row['clk'][0] - 500
    views = []
    if not row['views']:
        hl0 = {str(i): list(rms[i]['a'][:2]) for i in row['sel'] if rms[i]['kind'] == 'trade_kill' and len(rms[i]['a']) > 2}
        tt = [row['clk'][2]] + [rms[i]['t'] for i in row['sel']]
        views.append({'p': None, 'st': 'none', 'read': 'not_assessed' if row['state'] == 'not_assessed' else 'nothing',
                      'sel': row['sel'], 'scene': [], 'links': {}, 'hl': hl0, 't0': t0, 't1': max(tt) + 1500, 'others': []})
    for vw in row['views']:
        d, script = dp.get(vw['p'], ({}, None))
        rm = right_moments_data(vw, script)
        tt = [row['clk'][2]] + [rms[i]['t'] for i in vw['sel']] + [x['t'] for x in rm]
        if d.get('sim'):
            tt.append(d['sim']['t1'])
        x = {'p': vw['p'], 'st': vw['st'], 'read': 'ok', 'sel': vw['sel'], 'scene': vw.get('scene', []),
             'links': vw.get('links') or {}, 'hl': highlight_actors(rms, vw, script), 't0': t0, 't1': max(tt) + 1500,
             'others': [y['p'] for y in row['views'] if y['p'] != vw['p']], 'rm': rm,
             'sim': d.get('sim'), 'cue_draw': d.get('cue'), 'static': d.get('static')}
        for k in ('anchor', 'why', 'f', 'rt', 'cue', 'cd', 'sm', 'src', 'rotate'):
            if vw.get(k) is not None:
                x[k] = vw[k]
        if d.get('fb'):
            x['fb'] = d['fb']
        views.append(x)
    rej = row.get('rej') or ()
    ex, pl = dto.get('exec'), dto.get('plant')
    summ = {'exec': {'team': ex['team'], 'site': ex['site'], 'kinds': sorted(ex.get('kinds') or [])} if ex and 'exec' not in rej else None,
            'plant': {'team': pl['team'], 'site': pl['site']} if pl and 'plant' not in rej else None}
    out = {'r': row['r'], 'v': row['v'], 'read': row['state'], 'side': dto['side'], 'won': dto['won'], 'res': result_key(dto),
           'score': list(score), 'buy': dto['buy'], 'deaths': dto['deaths'], 'clk': row['clk'], 'moments': row['moments'],
           'sel': row['sel'], 'views': views, 'sum': summ, 'bad': bad_r, 'chk': row['chk'], 'tracks': tracks_ok}
    if not tracks_ok:
        out['tracks_why'] = tracks_why
    return out


def assemble_team_data(store, team, tracks_ok=True):
    """TA-2b ruling 2: the language-free team response from the persisted store only (rows, the team_schematics
    entries they reference, the English coach request of this team and its TA-1 result, the round's replay tracks,
    the player list and the map reference). The Rust reader must produce it byte for byte (canonical JSON).
    Returns (response, inconsistencies)."""
    mid = store['mid']
    req = load_report(mid, team, 'en')
    res = assessment.assess_request(req, 'M1')
    bad = bad_by_round(res)
    players = store['match']['players']
    ctx = {'mid': mid, 'team': team, 'players': players, 'by_eng': {p['eng']: p['id'] for p in players},
           'mref': MapRef(store['match']['map']), 'kills': {}}
    sch = store['schematics'][team]
    m = req['matches'][0]
    dtos = {x['r']: x for x in m['rounds']}
    rounds, score, issues = [], [0, 0], []
    for row in sorted(store['rows'][team], key=lambda x: x['r']):
        r = row['r']
        dto = dtos[r]
        tracks = store['tracks'](r) if tracks_ok else None
        why = None if tracks is not None else 'no_replay'
        if tracks is not None and not any(tracks.get('tracks', {}).values()):
            tracks, why = None, 'no_frames'      # TA-2b fix F3: a round without frames has no tracks
        ctx['kills'] = {r: (tracks or {}).get('kills', [])}
        dp = {}
        for sv in row['views']:
            d, iss, script = derive_view_data(sv, row, sch.get(f"{r}:{sv['p']}"), (tracks or {}).get('tracks') if tracks else None, ctx)
            dp[sv['p']] = (d, script)
            issues += iss
        rounds.append(round_data_response(row, dto, bad[r], dp, score, tracks is not None, why))
        score[0 if dto['won'] else 1] += 1
    # no `focus`: the reader is the same with and without a focus player (TA-2b phase 1)
    return {'v': PROJ_V, 'read': 'ok', 'team': team, 'score': m['score'],
            'first_side': m['first_side_us'], 'issues': res['issues'], 'rounds': rounds}, issues


def canon(x):
    """Canonical JSON (the TA-1 / TA-2a golden digest form)."""
    return json.dumps(x, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def sha(x):
    import hashlib
    return hashlib.sha256(canon(x).encode('utf-8')).hexdigest()


GOLDEN_RR = ROOT / 'tests' / 'golden' / 'team_round_replay'
QA_RR = S.HOME / 'qa' / 'TA-2b' / 'golden'       # full rows and responses (coordinates: local only)


def golden_round_replay(mid, store, data):
    """Committed golden (no coordinates, no account IDs): per (team, round) the row's keys and one SHA-256 for the
    stored row and one for the language-free response round; per team one for the response head. Digests are of the
    JSON form (player-state keys are strings, sorted as text, as any JSON reader sees them)."""
    out = {'schema_version': 1, 'v': PROJ_V, 'teams': {}}
    for team in ('Red', 'Blue'):
        resp = json.loads(json.dumps(data[team]))
        rows = sorted(store['rows'][team], key=lambda x: x['r'])
        out['teams'][team] = {
            'head': sha({k: v for k, v in resp.items() if k != 'rounds'}),
            'rows': [{'r': row['r'], 'state': row['state'], 'views': [[x['p'], x['st'], x.get('why')] for x in row['views']],
                      'fail': row['chk']['fail'], 'row': sha(row), 'resp': sha(rr)} for row, rr in zip(rows, resp['rounds'])]}
    return out


def dump_golden_rr(g):
    lines = ['{', f' "schema_version": {g["schema_version"]},', f' "v": {g["v"]},', ' "teams": {']
    teams = []
    for team, t in g['teams'].items():
        rows = ',\n'.join('   ' + json.dumps(x, ensure_ascii=False) for x in t['rows'])
        teams.append(f'  {json.dumps(team)}: {{\n   "head": {json.dumps(t["head"])},\n   "rows": [\n{rows}\n   ]\n  }}')
    return '\n'.join(lines) + '\n' + ',\n'.join(teams) + '\n }\n}\n'


def ser(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))


def compare_responses(a, b):
    """H1 parity on the final serialised team response. Returns (identical, candidates compared, differing
    candidates [(round, principle, field)], other differing fields)."""
    same = ser(a) == ser(b)
    cand, diffs, other = 0, [], []
    for k in a:
        if k != 'rounds' and ser(a[k]) != ser(b.get(k)):
            other.append(k)
    if len(a['rounds']) != len(b['rounds']):
        other.append('rounds')
    for ra, rb in zip(a['rounds'], b['rounds']):
        for k in ra:
            if k != 'views' and ser(ra[k]) != ser(rb.get(k)):
                other.append((ra['r'], k))
        for va, vb in zip(ra['views'], rb['views']):
            if va['p']:
                cand += 1
            fs = [f for f in va if ser(va[f]) != ser(vb.get(f))]
            if fs:
                diffs.append((ra['r'], va['p'], fs))
        if len(ra['views']) != len(rb['views']):
            other.append((ra['r'], 'views'))
    return same, cand, diffs, other


# ---- per match ------------------------------------------------------------------------------------------------
def report_ctx(rp, mid, team, lang, dto_round, scripts):
    req = json.loads((TA.CACHE / f'{mid}.{team}.{lang}.json').read_text(encoding='utf-8'))
    shorts = {p['id']: p['short'] for p in req['catalog']}
    names = {}
    labels = {}
    for p in req['matches'][0]['players']:
        side, agent = p['player'].split(':', 1)
        engl = f"{team if side == 'us' else other_team(team)} {agent}"
        names[engl] = p['name']
        labels[engl] = p['player']
    rep = dict(dto_round, _labels=labels)
    T = S.S[lang]
    return Ctx(lang, rep, shorts, names, scripts, team, T['kind'], T['result'])


def assessed_rounds(req):
    """Rounds where at least one round-unit principle has a TA-1 unit (7.5 votes): the rest are `not_assessed`."""
    m = req['matches'][0]
    out = set()
    for pr in req['catalog']:
        if pr['min_evidence']['unit'] == 'matches':
            continue
        units, _ = assessment.unit_evidence(pr, m)
        out.update(r for r in units if r is not None)
    return out


def ta2a_units(req):
    """{(kind, round)}: the TA-2a candidates of one team (7.5 not_done units of the three scene principles), the
    only units that have a team_schematics scene (TA-2b ruling 9)."""
    m = req['matches'][0]
    out = set()
    for kind, pid in S.PRINCIPLE.items():
        p = next(x for x in req['catalog'] if x['id'] == pid)
        out |= {(kind, r) for r, vd in TA.unit_verdicts(p, m).items() if vd == 'not_done'}
    return out


def summary_rejected(v, dto):
    """TA-2b ruling 10 (gap 9): the one-line summary reads the DTO execute and plant only if their registry event
    is valid in this view (`claim_ok`); the row lists the rejected ones (absent when none)."""
    r = v.rd.r
    return [k for k in ('exec', 'plant') if dto.get(k) and not v.claim_ok(f'{k}:{r}')]


def build_round_row(rp, rd, dto, bad_r, items, assessed, draw=False):
    """Build one (team, round) projection v3 row + the builder-present drawing payloads (per language; the parity
    oracle) + team_schematics scripts and scene records. Reused by build_match and the H2 two-sided mutation
    matrix so every mutation is exercised through the final selected view (static SVGs only with `draw`)."""
    r, team = rd.r, rp.team
    v = View(rp, rd, dto)
    parity(v)
    general = general_moments(v)
    built = {}
    cands = candidates(v, bad_r, items, built)
    union, views_st, draws, scripts, records, rejected_all = {}, [], {}, {}, {}, []
    capped_by_view, capped_kinds_by_view = {}, {}
    for c in cands:
        scene, rejected = ([], [])
        if c.get('b') is not None and c.get('sc') is not None:
            scene, rejected = scene_moments(c['b'], v, c)
        rejected_all += rejected
        if c.get('rotate'):
            e = v.R.ev[c['anchor']]
            scene = [{'id': e['id'], 'kind': 'left_early', 't': e['t'], 'c': [['left', e['id'], e['t']]], 'a': e['actors'],
                      'f': e['f'], 'spike': False}] if v.claim_ok(e['id'], f'exec:{r}') else []
        anchor = c.get('anchor')
        if anchor and not any(mm['id'] == anchor for mm in general + scene):
            e = v.R.ev.get(anchor)
            if e and v.claim_ok(anchor) and e['kind'] in ('kill', 'arrival', 'entry', 'left_early'):
                kind = {'kill': 'death_trade' if c.get('scene_kind') == 'trade' else 'death', 'arrival': 'arrival',
                        'entry': 'entry', 'left_early': 'left_early'}[e['kind']]
                scene.append({'id': anchor, 'kind': kind, 't': e['t'], 'c': [[e['kind'], anchor, e['t']]], 'a': e['actors'],
                              'f': dict(e['f'], ours=e['f'].get('team') == team) if kind == 'entry' else arrival_facts(v, kind, e['f']),
                              'spike': False})
        ids, capped, by = select(general, scene, anchor)
        capped_by_view[c['p']] = capped
        capped_kinds_by_view[c['p']] = [by[i]['kind'] for i in capped]
        for i in ids:
            union.setdefault(i, by[i])
        links = {i: by[i]['link'] for i in ids if by[i].get('link') and by[i].get('scene')}
        scene_ids = [i for i in ids if by[i].get('scene')]
        c['_ids'], c['_scene'], c['_links'] = ids, scene_ids, links
    ids0, capped0, by0 = select(general, [], None)
    for i in ids0:
        union.setdefault(i, by0[i])
    order = sorted(union.values(), key=sort_key)
    index = {mm['id']: n for n, mm in enumerate(order)}
    for c in cands:
        # L1: store only team_schematics-owned scripts here; rotation scripts live inside the row (`src == 'rotate'`)
        if not c.get('rotate') and c.get('scene_kind') and c.get('sc') is not None and c.get('b') is not None:
            scripts[(r, c['p'])] = c['b'].script()
            records[(r, c['p'])] = scene_record(c['sc'], rp)
        rt_facts = None
        if c['p'] == 'retake_together':
            rf = rd.inp.retake.get(team) or {}
            alone = rf.get('first_alone')
            ok_alone = v.arrivals_ok() and (not alone or v.claim_ok('arrival:1'))      # TA-2b fix F1
            rt_facts = {'util_before': rf.get('util_before'), 'first_alone': alone if ok_alone else None,
                        'anchors': len(rf.get('anchor_players') or [])}
        sv = stored_view(c, rp, rd, sorted(index[i] for i in c['_ids']), sorted(index[i] for i in c['_scene']),
                         {str(index[i]): l for i, l in c['_links'].items()})
        if rt_facts:
            sv['rt'] = rt_facts
        views_st.append(sv)
        dp = {}
        for lang in LANGS:
            d = {}
            if c['state'] == 'sim':
                d['sim'] = sim_payload(c['b'], rd, c.get('scene_kind'), lang)
            elif c['state'] == 'cue':
                d['cue'] = cue_payload(c, rp, rd, lang)
            if draw and c.get('sc') is not None and getattr(c['sc'], 'elements', None):
                d['static'] = static_svgs(static_view(c['sc']), lang)
            dp[lang] = d
        draws[c['p']] = dp
    state = 'ok' if cands else ('nothing' if r in assessed else 'not_assessed')
    # H1: include both view failures and registry failures (such as the two R11 K11 rows) in stored `chk.fail`
    reg_fail = [x[0] for x in v.R.rows() if x[1] != AV and not x[2]]
    row = {'v': PROJ_V, 'team': team, 'r': r, 'state': state,
           'clk': [rd.inp.buy_end, rd.inp.plant if rd.inp.plant is not None and rd.inp.plant < rd.inp.end else None, rd.inp.end],
           'moments': [store_moment(mm) for mm in order],
           'sel': sorted(index[i] for i in ids0), 'views': views_st,
           'chk': {'n': len(v.chk.rows) + len(v.R.rows()),
                   'fail': sorted({x[0] for x in v.chk.failed()} | set(reg_fail))}}
    rej = summary_rejected(v, dto)
    if rej:
        row['rej'] = rej
    return SimpleNamespace(v=v, row=row, views_st=views_st, draws=draws, scripts=scripts, records=records, cands=cands, built=built,
                           rejected=rejected_all, capped_by_view=capped_by_view, capped_kinds_by_view=capped_kinds_by_view,
                           capped0=capped0, capped0_kinds=[by0[i]['kind'] for i in capped0], state=state)


def build_match(mid, reqs, survey, write=True, fixtures=None):
    """Build every (team, round) row, persist the store, then let the reader-side assembler produce the page's
    team responses (round 8, H1). The builder-present responses (zh-CN and en) are the parity oracle only."""
    out = OUT / 'data' / mid
    if write:
        out.mkdir(parents=True, exist_ok=True)
    round_data, match_meta, payloads = {}, None, {}
    store = {'mid': mid, 'rows': {}, 'schematics': {}, 'match': None, 'tracks': payloads}
    oracle, oracle_cut, focus_of = {}, {}, {}
    for team in ('Red', 'Blue'):
        req = reqs[(mid, team)]
        m = req['matches'][0]
        rp = S.Replay(mid, team)
        rp.ta2a_units = ta2a_units(req)
        res = assessment.assess_request(req, 'M1')
        items = {it['principle']: it for it in res['items']}
        bad = bad_by_round(res)
        assessed = assessed_rounds(req)
        if match_meta is None:
            match_meta = meta(rp)
            mref = MapRef(rp.map)
            assert [(c['u'], c['v'], c['zh'], c['en']) for c in mref.callouts] == \
                   [(c['u'], c['v'], c['zh'], c['en']) for c in rp.callouts], 'map reference callouts differ from the engine table'
            assert mref.m_to_u(1.0) == rp.m_to_u(1.0)
        rows, modes, per_round = [], {}, []
        sch = store['schematics'].setdefault(team, {})
        reqs_l = {LANG: req, 'en': load_report(mid, team, 'en')}
        dtos_l = {lang: {x['r']: x for x in reqs_l[lang]['matches'][0]['rounds']} for lang in LANGS}
        for dto in sorted(m['rounds'], key=lambda x: x['r']):
            r = dto['r']
            if r not in round_data:
                round_data[r] = RoundData(rp, r)
                payloads[r] = round_data[r].payload()
                if write:
                    (out / f'r{r}.json').write_text(json.dumps(payloads[r], separators=(',', ':')), encoding='utf-8')
            rd = round_data[r]
            rd.rp = rp
            br = build_round_row(rp, rd, dto, bad[r], items, assessed, draw=DRAW)
            v, cands, built, views_st, draws, scripts, state = br.v, br.cands, br.built, br.views_st, br.draws, br.scripts, br.state
            for kind, (sc, oc, b) in built.items():
                if oc not in ('dropped', 'not_applicable'):
                    modes[(sc.principle, 'M1', r)] = sc.mode
            row = json.loads(json.dumps(br.row))       # the page and the survey read the JSON-round-tripped row only
            rows.append(row)
            for (r2, p2), s2 in scripts.items():
                sch[f'{r2}:{p2}'] = {'script': s2, 'scene': br.records[(r2, p2)]}
            texts = {}
            parity_diffs = []
            for lang in LANGS:
                dto_lang = dtos_l[lang][r]
                scr_live = {k2: s2 for k2, s2 in scripts.items()}
                cx_live = report_ctx(rp, mid, team, lang, dto_lang, scr_live)
                page_live = render_round(br.row, cx_live)
                # H1 full-page retained-only parity: JSON-round-tripped row + scripts, builder & draw completely absent
                scr_ret = {k2: json.loads(json.dumps(s2)) for k2, s2 in scripts.items()}
                cx_ret = report_ctx(None, mid, team, lang, json.loads(json.dumps(dto_lang)), scr_ret)
                page_ret = render_round(row, cx_ret)
                if page_live != page_ret:
                    parity_diffs.append((mid, team, r, lang))
                texts[lang] = (page_ret, cx_ret)
            per_round.append((row, {lang: texts[lang][0] for lang in LANGS}, {lang: dtos_l[lang][r] for lang in LANGS}, bad[r],
                              {p: d for p, d in draws.items()}))
            page, cx_zh = texts[LANG]
            _, cx_en = texts['en']
            main = cands[0] if cands else None
            survey['rounds'].append({
                'mid': mid, 'team': team, 'r': r, 'state': main['state'] if main else 'none', 'principle': main['p'] if main else None,
                'why': main.get('why') if main else None, 'read': state,
                'views': [(c['p'], c['state'], c.get('cue'), c.get('why')) for c in cands],
                'moments': len(row['sel'] if not views_st else views_st[0]['sel']),
                'kinds': [row['moments'][i]['k'] for i in (row['sel'] if not views_st else views_st[0]['sel'])],
                'ids': [(row['moments'][i]['id'], row['moments'][i]['t']) for i in (row['sel'] if not views_st else views_st[0]['sel'])],
                'capped': br.capped_by_view.get(main['p'], []) if main else br.capped0,
                'capped_kinds': br.capped_kinds_by_view.get(main['p'], []) if main else br.capped0_kinds,
                'reg_rows': [(x[0], x[1], x[2]) for x in v.R.rows()], 'pp_rows': [(x[0], x[2]) for x in v.chk.rows if x[1] == PP],
                'other_rows': [(x[0], x[1], x[2], x[4]) for x in v.chk.rows if x[1] != PP],
                'fail_detail': [(x[0], x[1], x[3], x[4]) for x in v.R.rows() + v.chk.rows if x[1] != AV and not x[2]],
                'missing': v.R.missing, 'rejected': br.rejected,
                'sim_checks': (main['b'].script()['checks'] if main and main['state'] == 'sim' else None),
                'row': row, 'scripts': {f'{k2[0]}:{k2[1]}': s2 for k2, s2 in scripts.items()},
                'parity_diffs': parity_diffs,
                'render_missing': {'zh-CN': cx_zh.missing, 'en': cx_en.missing},
                'texts_en': [plain(x['text'], cx_en.names) for x in texts['en'][0]['moments']],
                'en_views': [(x['what'], x['fix']) for x in texts['en'][0]['views']],
                'summary_en': plain(texts['en'][0]['summary'], cx_en.names),
                'dto_round_bytes': len(json.dumps(dto, ensure_ascii=False, separators=(',', ':')).encode()),
                'narr': {lang: narration_payload(texts[lang][0], texts[lang][1], dto if lang == LANG else None) for lang in LANGS},
                'bad': bad[r]})
            if fixtures is not None:
                fixtures(mid, team, r, rp, rd, v, dto, bad[r], items, assessed, row, cands)
        store['rows'][team] = rows
        # the builder-present responses (parity oracle), and the same with the builder's drawing payloads deleted
        for lang in LANGS:
            res_l = res if lang == LANG else assessment.assess_request(reqs_l[lang], 'M1')
            for cut, dst in ((False, oracle), (True, oracle_cut)):
                rounds, score = [], [0, 0]
                for row, pages, dtos, bad_r, draws in per_round:
                    dp = {} if cut else {p: d[lang] for p, d in draws.items()}
                    rounds.append(round_response(row, pages[lang], dtos[lang], bad_r, lang, dp, score))
                    score[0 if dtos[lang]['won'] else 1] += 1
                dst[(team, lang)] = team_response(reqs_l[lang], res_l, rounds, team)
        focus_of[team] = m['focus'] is not None
        # H5: card links with schematic modes (the per-principle lead of TA-1 F3)
        res2 = assessment.assess_request(req, 'M1', schematic_modes=modes)
        leads = []
        for it in res2['items']:
            if it['verdict'] == 'bad' and it.get('lead_round') and it['lead_round'][1] is not None:
                lr = it['lead_round'][1]
                prow = next(x for x in oracle[(team, LANG)]['rounds'] if x['r'] == lr)
                leads.append({'p': it['principle'], 'r': lr, 'default': prow['views'][0]['p'],
                              'has_view': any(x['p'] == it['principle'] for x in prow['views']),
                              'mode': modes.get((it['principle'], 'M1', lr))})
        survey.setdefault('leads', []).append({'mid': mid, 'team': team, 'leads': leads})
    default = next(t for t, f in focus_of.items() if f)
    match_meta.update({'default_team': default, 'rounds': len(store['rows'][default])})
    store['match'] = match_meta
    if write:
        (out / 'match.json').write_text(json.dumps(match_meta, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    # ---- the reader: persisted store only -> team responses; parity against the oracle (H1, round 8)
    kept = persist_store(store, OUT / 'store' / mid if write else None, out if write else None)
    par = survey.setdefault('parity', [])
    for team in ('Red', 'Blue'):
        for lang in LANGS:
            resp, issues = assemble_team(kept, team, lang, draw=DRAW)
            same, cand, diffs, other = compare_responses(oracle[(team, lang)], resp)
            cut_same, _, cut_diffs, cut_other = compare_responses(oracle_cut[(team, lang)], resp)
            drawn = sum(1 for rr in resp['rounds'] for vw in rr['views'] if vw['p'] and (vw['sim'] or vw['cue'] or vw['static']))
            entry = {'mid': mid, 'team': team, 'lang': lang, 'same': same, 'cand': cand, 'diffs': diffs, 'other': other,
                     'issues': issues, 'cut_same': cut_same, 'cut_diffs': len(cut_diffs), 'drawn': drawn,
                     'views': sum(len(rr['views']) for rr in resp['rounds'])}
            # tracks withheld: the static fallback must not change (it is drawn from scene elements alone)
            nt, _ = assemble_team(kept, team, lang, tracks_ok=False, draw=DRAW)
            entry['nt_static_diff'] = sum(1 for a, b in zip(resp['rounds'], nt['rounds']) for va, vb in zip(a['views'], b['views'])
                                          if ser(va['static']) != ser(vb['static']))
            entry['nt_static'] = sum(1 for b in nt['rounds'] for vb in b['views'] if vb['static'])
            entry['nt_enemies'] = sum(1 for b in nt['rounds'] for vb in b['views'] if vb['sim'] and vb['sim']['enemies'])
            par.append(entry)
            if write and lang == LANG:
                (out / f'{team}.json').write_text(ser(resp), encoding='utf-8')
                if mid == NOTRACKS[0] and team == NOTRACKS[1]:
                    survey['notracks'] = nt
    # ---- TA-2b ruling 2: the language-free response (the Rust reader's target), goldens and the full QA dump
    data, data_nt, data_issues = {}, {}, []
    for team in ('Red', 'Blue'):
        data[team], iss = assemble_team_data(kept, team)
        data_nt[team], _ = assemble_team_data(kept, team, tracks_ok=False)
        data_issues += [(team,) + tuple(x) for x in iss]
    survey.setdefault('data', {})[mid] = {'golden': golden_round_replay(mid, store, data), 'issues': data_issues,
                                          'cand': sum(1 for t in data.values() for rr in t['rounds'] for vw in rr['views'] if vw['p'])}
    QA_RR.mkdir(parents=True, exist_ok=True)
    (QA_RR / f'{mid}.json').write_text(canon({'mid': mid, 'rows': kept['rows'], 'schematics': kept['schematics'],
                                              'data': data, 'data_nt': data_nt}), encoding='utf-8')
    return match_meta


def meta(rp):
    agents = {r['name_en']: r['agent_id'] for r in csv.DictReader(open(ROOT / 'pipeline/ref/agents.csv', encoding='utf-8'))}
    players = []
    for ps, p in sorted(rp.players.items()):
        icon = agents.get(p['agent'])
        src = S.HOME / 'assets' / 'agents' / f'{icon}.png' if icon else None
        players.append({'id': ps, 'eng': p['eng'], 'team': p['team'], 'agent_en': p['agent'], 'agent_zh': rp.name(ps, LANG),
                        'icon': f'assets/agents/{icon}.png' if src and src.exists() else None,
                        'icon_expected': bool(src and src.exists())})
    cells = set()
    for u, v in rp.con.execute('SELECT u, v FROM replay_frames WHERE u IS NOT NULL AND alive').fetchall():
        if 0 <= u < 1 and 0 <= v < 1:
            cells.add(int(v * 256) * 256 + int(u * 256))
    site_labels = {}
    for c in rp.callouts:
        if c['lane'] in ('A', 'B', 'C'):
            site_labels.setdefault(c['lane'], []).append((c['u'], c['v']))
    labels = [{'u': statistics.mean(x for x, _ in pts), 'v': statistics.mean(y for _, y in pts), 'label': lane}
              for lane, pts in sorted(site_labels.items())]
    return {'mid': rp.mid, 'map': rp.map, 'map_zh': rp.dto[LANG]['map'], 'map_file': f'assets/maps/{rp.png.name}',
            'supported': True, 'players': players, 'outline': sorted(cells), 'sites': labels, 'm_per_u': 1 / (100 * abs(rp.xm)),
            'queue': rp.dto[LANG]['queue'],
            'read_msgs': {'missing': TX[LANG]['read_missing'], 'old': TX[LANG]['read_old'], 'unsupported': TX[LANG]['read_unsupported'],
                          'na_title': TX[LANG]['na_title'], 'na_what': TX[LANG]['na_what']}}


def copy_assets():
    (OUT / 'assets').mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / 'design' / 'tokens.css', OUT / 'assets' / 'tokens.css')
    for kind in ('agents', 'maps'):
        dst = OUT / 'assets' / kind
        dst.mkdir(parents=True, exist_ok=True)
        for f in (S.HOME / 'assets' / kind).glob('*.png'):
            shutil.copy2(f, dst / f.name)


INDEX_CASES = [  # (what the user should see, match, team, round, principle or None)
    ('回防模拟（等齐了一起进，有核实过的包点技能）', '4a1fad2d', 'Blue', 10, None),
    ('回防文字点评（推迟到点也没有记录到包点技能，H4）', '1a35fead', 'Red', 13, None),
    ('进点模拟：门口等烟，烟后 2 秒进（含击杀时凶手位置）', '03a473ff', 'Blue', 13, None),
    ('补枪模拟（7 / 111 里的一张）', '03a473ff', 'Red', 8, None),
    ('补枪：只能叠静态补枪位', '03a473ff', 'Red', 10, None),
    ('进点：只改时机的提示（等烟，没有门口位置）', '1a35fead', 'Red', 3, None),
    ('进点：闪光时机提示（时间窗 + 星号）', '03a473ff', 'Red', 7, None),
    ('转点：留在点里的模拟（按规则的一个例子）', '03a473ff', 'Red', 24, None),
    ('文字点评（下包后留道具）', '03a473ff', 'Red', 4, None),
    ('文字点评（回防只有 1 人到点）', '1a35fead', 'Red', 15, None),
    ('这回合没有明确要改的', '03a473ff', 'Red', 13, None),
]
LINK_CASES = [  # H5: full 5-field card links (match, team, round, principle, evidence anchor)
    ('卡片链接：补枪间距（这回合默认右边是进点模拟）', '03a473ff', 'Blue', 13, 'entry_trade_spacing', 'kill:98'),
    ('卡片链接：合并时刻里的组件锚点（exec:13）', '03a473ff', 'Blue', 13, 'exec_smoke_and_flash', 'exec:13'),
]
READ_CASES = [('missing_team', '读取状态：缺队伍文件（真实 404）'),
              ('missing_round', '读取状态：缺请求回合（真实响应，不跳回 R1）'),
              ('old_v1', '读取状态：旧版本（真实 v=1 响应）'),
              ('old_v2', '读取状态：旧版本（第 7 轮的 v=2 响应，需重新导入）'),
              ('notracks', '没有回放数据：只用读端组装的响应（03a473ff Blue 第 13 回合，静态示意图 + 一行说明）'),
              ('unsupported', '读取状态：地图不支持（真实 supported=false）'),
              ('not_assessed', '读取状态：这回合没有评估（真实 not_assessed 行）')]


def write_read_fixtures(survey):
    """H1: real response-shape fixtures under data/_read/* for the browser reader and self-test."""
    base_meta = json.loads((OUT / 'data' / '03a473ff' / 'match.json').read_text(encoding='utf-8'))
    base_red = json.loads((OUT / 'data' / '03a473ff' / 'Red.json').read_text(encoding='utf-8'))
    base_r1 = json.loads((OUT / 'data' / '03a473ff' / 'r1.json').read_text(encoding='utf-8'))
    root = OUT / 'data' / '_read'
    for name in ('missing_team', 'old_v1', 'old_v2', 'unsupported', 'not_assessed', 'notracks'):
        (root / name).mkdir(parents=True, exist_ok=True)
    # 1. missing_team: match.json exists, Red.json absent -> real 404
    (root / 'missing_team' / 'match.json').write_text(json.dumps(dict(base_meta, mid='_read/missing_team'), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    # 2. old_v1: team response with v=1
    (root / 'old_v1' / 'match.json').write_text(json.dumps(dict(base_meta, mid='_read/old_v1'), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (root / 'old_v1' / 'Red.json').write_text(json.dumps(dict(base_red, v=1), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    # 2b. old_v2 (C1): the round-7 response shape under version 2 -> "old data, re-import", no migration
    (root / 'old_v2' / 'match.json').write_text(json.dumps(dict(base_meta, mid='_read/old_v2'), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (root / 'old_v2' / 'Red.json').write_text(json.dumps(dict(base_red, v=2, rounds=[dict(x, v=2) for x in base_red['rounds']]),
                                                         ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (root / 'old_v2' / 'r1.json').write_text(json.dumps(base_r1, separators=(',', ':')), encoding='utf-8')
    # 5. notracks (round 8, H1): the assembler-only team response with the replay tracks withheld (no r*.json)
    mid_nt, team_nt, _ = NOTRACKS
    meta_nt = json.loads((OUT / 'data' / mid_nt / 'match.json').read_text(encoding='utf-8'))
    (root / 'notracks' / 'match.json').write_text(json.dumps(dict(meta_nt, mid='_read/notracks'), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (root / 'notracks' / f'{team_nt}.json').write_text(ser(survey['notracks']), encoding='utf-8')
    # 3. unsupported: match.json with supported=False
    (root / 'unsupported' / 'match.json').write_text(json.dumps(dict(base_meta, mid='_read/unsupported', supported=False), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    # 4. not_assessed: real round row with read='not_assessed' and state='none'
    (root / 'not_assessed' / 'match.json').write_text(json.dumps(dict(base_meta, mid='_read/not_assessed'), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    r1 = copy.deepcopy(base_red['rounds'][0])
    r1['read'] = 'not_assessed'
    r1['views'] = [{'p': None, 'state': 'none', 'read': 'not_assessed', 'title': TX[LANG]['na_title'],
                    'what': TX[LANG]['na_what'], 'fix': '', 'note': '', 'moments': [], 'proof': [],
                    'sel': r1['views'][0]['sel'], 'scene': [], 'links': {}, 'hl': {},
                    't0': r1['views'][0]['t0'], 't1': r1['views'][0]['t1'], 'sim': None, 'cue': None, 'static': None, 'others': []}]
    (root / 'not_assessed' / 'Red.json').write_text(json.dumps(dict(base_red, rounds=[r1]), ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    (root / 'not_assessed' / 'r1.json').write_text(json.dumps(base_r1, separators=(',', ':')), encoding='utf-8')


def write_index(metas, survey):
    states = collections.Counter((x['mid'], x['team'], x['state']) for x in survey['rounds'])
    rows = []
    for mm in metas:
        if mm['mid'] not in MATCHES:
            continue
        d = mm['default_team']
        cnt = lambda t: '，'.join(f"{n} {states[(mm['mid'], t, s)]}" for s, n in  # noqa: E731
                                 (('sim', '模拟'), ('cue', '提示'), ('text', '文字'), ('none', '没有要改的')))
        rows.append(f"<li><a href=\"replay.html?m={mm['mid']}\">{mm['map_zh']} · {mm['mid']}</a>"
                    f"<span>默认视角：录制者所在队伍（{d}）· {mm['rounds']} 回合 · 右边：{cnt(d)}</span></li>")
    cases = ''.join(f"<li><a href=\"replay.html?m={m}&amp;team={t}&amp;r={r}\">{w}</a><span>{m} · {t} 视角 · 第 {r} 回合</span></li>"
                    for w, m, t, r, _ in INDEX_CASES)
    links = ''.join(f"<li><a href=\"replay.html?m={m}&amp;team={t}&amp;r={r}&amp;p={p}&amp;a={a}\">{w}</a>"
                    f"<span>{m} · {t} 视角 · 第 {r} 回合 · p={p} · a={a}</span></li>"
                    for w, m, t, r, p, a in LINK_CASES)
    read_urls = {'missing_team': 'm=_read/missing_team&amp;team=Red&amp;r=1',
                 'missing_round': 'm=03a473ff&amp;team=Red&amp;r=99',
                 'old_v1': 'm=_read/old_v1&amp;team=Red&amp;r=1',
                 'old_v2': 'm=_read/old_v2&amp;team=Red&amp;r=1',
                 'notracks': f'm=_read/notracks&amp;team={NOTRACKS[1]}&amp;r={NOTRACKS[2]}',
                 'unsupported': 'm=_read/unsupported&amp;team=Red&amp;r=1',
                 'not_assessed': 'm=_read/not_assessed&amp;team=Red&amp;r=1'}
    reads = ''.join(f"<li><a href=\"replay.html?{read_urls[k]}\">{w}</a><span>真实响应：{read_urls[k]}</span></li>"
                    for k, w in READ_CASES)
    (OUT / 'index.html').write_text(
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,'
        ' initial-scale=1"><title>每回合左右对照 · 原型</title><style>body{font:15px/1.7 -apple-system,"PingFang SC",sans-serif;'
        'max-width:760px;margin:24px auto;padding:0 16px;background:#0f1923;color:#ece8e1}a{color:#ece8e1}span{color:#a7adb3;'
        'display:block;font-size:13px}li{margin:10px 0}h2{font-size:16px;margin-top:28px}p{color:#a7adb3}'
        '@media (prefers-color-scheme:light){body{background:#ece8e1;color:#0f1923}a{color:#0f1923}span,p{color:#4a5561}}</style></head>'
        '<body><h1>每回合左右对照（AI2-9b 原型）</h1><p>左边是实际回放，右边是理想情况：能核对的才放模拟，其余是提示、文字点评或“没有明确要改的”。'
        '只用本机导出，只在本机。文字是草稿（TA-3 会改写）。</p>'
        f'<h2>两场比赛（每一回合）</h2><ol>{"".join(rows)}</ol><h2>直接看每种右边状态</h2><ol>{cases}</ol>'
        f'<h2>链接和读取状态（第 7、8 轮）</h2><ol>{links}{reads}</ol></body></html>',
        encoding='utf-8')


def build():
    t_start = time.time()
    if OUT.exists():
        shutil.rmtree(OUT / 'data', ignore_errors=True)
        shutil.rmtree(OUT / 'store', ignore_errors=True)
    OUT.mkdir(parents=True, exist_ok=True)
    copy_assets()
    shutil.copy2(TEMPLATE, OUT / 'replay.html')
    reqs = TA.load()
    survey = {'rounds': []}
    metas = [build_match(mid, reqs, survey) for mid in MATCHES + SITE_EXTRA]
    write_read_fixtures(survey)
    write_index(metas, survey)
    report(survey)
    write_expect(survey)
    (OUT / 'survey.json').write_text(json.dumps(survey, ensure_ascii=False, indent=1, default=str), encoding='utf-8')
    print(f'built in {time.time() - t_start:.0f} s -> {OUT}')
    return survey


def survey_all():
    """Every match in the request cache, both teams; no site (static SVGs are rendered for the H1 parity check
    only). Real-data fixtures run inside."""
    reqs = TA.load()
    survey = {'rounds': []}
    fx = RealFixtures()
    for mid in sorted({m for m, _ in reqs}):
        build_match(mid, reqs, survey, write=False, fixtures=fx)
    report(survey)
    fx.finish(survey)
    narration_estimate(survey)
    FIX_QA.mkdir(parents=True, exist_ok=True)
    slim = {'rounds': [{k: v for k, v in x.items() if k not in ('row', 'scripts', 'narr', 'texts_en')} for x in survey['rounds']],
            'leads': survey.get('leads'), 'bytes': survey.get('bytes'), 'parity': survey.get('parity')}
    (FIX_QA / 'survey13.after.json').write_text(json.dumps(slim, ensure_ascii=False, indent=1, default=str), encoding='utf-8')
    compare_survey(survey)
    report_goldens(survey)
    return survey


def report_goldens(survey, write=False):
    """TA-2b: the language-free response over 13 matches x both teams, and the committed goldens (rows and
    responses by SHA-256). `--write-goldens` rewrites them; otherwise any difference is printed."""
    d = survey.get('data') or {}
    cand = sum(x['cand'] for x in d.values())
    issues = [i for x in d.values() for i in x['issues']]
    print(f"\nTA-2b language-free responses: {len(d)} matches x 2 teams, {cand} candidate views, issues {len(issues)} {issues[:5]}")
    diff = 0
    for mid, x in sorted(d.items()):
        f = GOLDEN_RR / f'{mid}.json'
        text = dump_golden_rr(x['golden'])
        if write or WRITE_GOLDENS:
            GOLDEN_RR.mkdir(parents=True, exist_ok=True)
            f.write_text(text, encoding='utf-8')
        elif not f.exists() or f.read_text(encoding='utf-8') != text:
            diff += 1
            print('  golden differs:', mid)
    print(f"  goldens {'written' if write or WRITE_GOLDENS else 'compared'}: {len(d)} files, {diff} differ")


def report_parity(survey):
    """H1 (round 8): builder-present vs assembler-only final serialised team responses, every candidate, both
    languages; the mutation (builder drawing payloads deleted before serialisation) must make the check fail."""
    par = survey.get('parity') or []
    if not par:
        return
    for lang in LANGS:
        ps = [x for x in par if x['lang'] == lang]
        print(f"H1 parity {lang}: {sum(x['same'] for x in ps)}/{len(ps)} team responses byte-identical; candidates compared "
              f"{sum(x['cand'] for x in ps)} (views {sum(x['views'] for x in ps)}), differing {sum(len(x['diffs']) for x in ps)}, "
              f"other fields differing {sum(len(x['other']) for x in ps)}, assembler inconsistencies {sum(len(x['issues']) for x in ps)}")
        print(f"   mutation (draws deleted in the builder path): {sum(not x['cut_same'] for x in ps)}/{len(ps)} responses fail the "
              f"check; differing candidates {sum(x['cut_diffs'] for x in ps)} (candidates with a drawing payload {sum(x['drawn'] for x in ps)})")
        print(f"   tracks withheld: static fallback changed in {sum(x['nt_static_diff'] for x in ps)} of {sum(x['nt_static'] for x in ps)} "
              f"views with one; simulations still carrying enemy markers {sum(x['nt_enemies'] for x in ps)}")
    for x in par:
        if not x['same']:
            print(f"   DIFF {x['mid']} {x['team']} {x['lang']}: {x['diffs'][:4]} other {x['other'][:4]} issues {x['issues'][:4]}")


def report(survey):
    report_parity(survey)
    rs = survey['rounds']
    print('round views (match x team):', len(rs))
    st = collections.Counter(x['state'] for x in rs)
    print('right pane states (default view):', dict(st))
    by = collections.Counter((x['state'], x['principle']) for x in rs)
    for (s, p), n in sorted(by.items(), key=lambda kv: (STATE_RANK.get(kv[0][0], 9), -kv[1])):
        print(f'   {s:5} {p or "-":24} {n}')
    allv = collections.Counter((s, cue) for x in rs for _, s, cue, _ in x['views'])
    print('all candidate views (every bad unit):', dict(allv))
    whys = collections.Counter(w for x in rs for _, _, _, w in x['views'] if w)
    print('fallback / text reason codes:', dict(whys))
    reads = collections.Counter(x['read'] for x in rs)
    print('read states:', dict(reads))
    gate = [x for x in rs if x['bad'] and x['state'] == 'none']
    print('GATE bad rounds showing none:', len(gate))
    mc = [x['moments'] for x in rs]
    print(f'moments per round: min {min(mc)} median {statistics.median(mc)} max {max(mc)}; distribution '
          f'{dict(sorted(collections.Counter(mc).items()))}; capped: {sum(len(x["capped"]) for x in rs)} in '
          f'{sum(1 for x in rs if x["capped"])} views')
    capped_k = collections.Counter(k for x in rs for k in x['capped_kinds'])
    bad_ck = [k for k in capped_k if k not in KIND_ORDER]
    assert not bad_ck, f'M1 capped_kinds contains non-kind ID prefixes: {bad_ck}'
    print('capped by kind:', dict(capped_k.most_common()))
    kinds = collections.Counter(k for x in rs for k in x['kinds'])
    print('moment kinds shown:', dict(kinds.most_common()))
    reg = collections.Counter((code, cls, ok) for x in rs for code, cls, ok in x['reg_rows'])
    pp = collections.Counter((c, ok) for x in rs for c, ok in x['pp_rows'])
    # the round registry is shared by both team views, so each registry row is counted once per view (twice per round)
    for cls in (SV, PP, INV, AV):
        codes = sorted({c for c, k, _ in reg if k == cls})
        if not codes:
            continue
        tot_p = sum(reg[(c, cls, True)] for c in codes)
        tot_f = sum(reg[(c, cls, False)] for c in codes)
        print(f'registry {cls} rows per view (passed={tot_p}, failed={tot_f}, total={tot_p + tot_f}; code: pass/fail):',
              {c: f"{reg[(c, cls, True)]}/{reg[(c, cls, False)]}" for c in codes})
    pp_p = sum(v for (_, ok), v in pp.items() if ok)
    pp_f = sum(v for (_, ok), v in pp.items() if not ok)
    print(f"view PP rows (passed={pp_p}, failed={pp_f}, total={pp_p + pp_f}; code: pass/fail):",
          {c: f"{pp[(c, True)]}/{pp[(c, False)]}" for c in sorted({c for c, _ in pp})})
    oth = collections.Counter((c, cls, ok) for x in rs for c, cls, ok, _ in x['other_rows'])
    print('view other rows (SV/INV: M4, S17, cue checks; code/class: pass/fail):',
          {f'{c}/{cls}': f"{oth[(c, cls, True)]}/{oth[(c, cls, False)]}" for c, cls, _ in sorted(oth)})
    fails = collections.Counter((c, cls, w) for x in rs for c, cls, w, _ in x['fail_detail'])
    for (c, cls, w), n in fails.most_common(30):
        print(f'   FAIL {n:4} x {c} {cls} {w}')
    av = collections.Counter(f'{c}: {w}' for x in rs for c, w in x['missing'])
    print('AV (absent, with reason):', dict(av))
    rej = collections.Counter(w for x in rs for _, w in x['rejected'])
    print('scene moments rejected by the registry:', dict(rej))
    simfail = [x for x in rs if x['sim_checks'] and not all(x['sim_checks'].values())]
    print('simulation views with a failed S10-S16 row:', len(simfail))
    pdiffs = [d for x in rs for d in x.get('parity_diffs', ())]
    print('H1 retained-only full-page parity differences (both languages, all candidates):', len(pdiffs), pdiffs[:5])
    assert not pdiffs, f'H1 retained-only parity failed on {len(pdiffs)} views: {pdiffs[:5]}'
    miss = [(x['mid'], x['team'], x['r'], m) for x in rs for lang in LANGS for m in x['render_missing'][lang]]
    print('render: missing template inputs (both languages, every view):', len(miss), miss[:5])
    left = [(x['mid'], x['r'], t) for x in rs for t in x['texts_en'] if re.search(r'\{|\}|⟦|None', t)]
    print('render: en texts with a leftover placeholder:', len(left), left[:3])
    # bytes (L1): team_round_replay rows; team_schematics scripts counted ONCE under src='team_schematics' only
    per = collections.defaultdict(list)
    scr = collections.defaultdict(dict)
    for x in rs:
        per[x['mid']].append(x['row'])
        ts_owned = {f"{x['r']}:{vw['p']}" for vw in x['row']['views'] if vw.get('src') == 'team_schematics'}
        for k2, s2 in x['scripts'].items():
            assert k2 in ts_owned, f'L1 script {k2} is not owned by team_schematics'
            scr[x['mid']][(x['team'], k2)] = s2
    sizes = []
    for mid, rows in per.items():
        raw = len(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode())
        sraw = len(json.dumps(list(scr[mid].values()), ensure_ascii=False, separators=(',', ':')).encode())
        gz = len(gzip.compress(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode(), 9))
        sgz = len(gzip.compress(json.dumps(list(scr[mid].values()), ensure_ascii=False, separators=(',', ':')).encode(), 9))
        sizes.append((raw, sraw, raw + sraw, gz, gz + sgz))
    for i, name in ((0, 'team_round_replay v3 rows'), (1, 'team_schematics scripts used'), (2, 'combined'), (3, 'rows gzip -9'),
                    (4, 'combined gzip -9')):
        vv = sorted(x[i] for x in sizes)
        print(f'per match ({len(vv)} matches, both teams) {name}: min {vv[0]:,} median {statistics.median(vv):,.0f} max {vv[-1]:,} B')
    print(f'matches over 64 KiB combined (compact JSON): {sum(1 for x in sizes if x[2] > 65536)} of {len(sizes)} '
          '(the budget is DuckDB bytes, measured by TA-2a/2b with the AI2-1 paired method)')
    survey['bytes'] = {'rows': sorted(x[0] for x in sizes), 'scripts': sorted(x[1] for x in sizes), 'combined': sorted(x[2] for x in sizes),
                       'combined_gz': sorted(x[4] for x in sizes)}
    # H5 leads
    leads = [l2 for t in survey.get('leads', []) for l2 in t['leads']]
    diff = [l2 for l2 in leads if l2['default'] != l2['p']]
    print(f"card links (bad leads with schematic modes): {len(leads)}; default view differs: {len(diff)} "
          f"(with a mode for the card's principle: {sum(1 for l2 in diff if l2['mode'])}); every link has its view: "
          f"{all(l2['has_view'] for l2 in leads)}")
    # shared identity across views (M1): first blood, plant, end keep one id and one time in both teams' views
    by_round = collections.defaultdict(dict)
    for x in rs:
        by_round[(x['mid'], x['r'])][x['team']] = {i: t for i, t in x['ids']}
    asym = 0
    for k2, tv in by_round.items():
        if len(tv) == 2:
            a, b = tv['Red'], tv['Blue']
            for i in set(a) & set(b):
                asym += a[i] != b[i]
            for pre in ('end:', 'plant:'):
                ia = {i for i in a if i.startswith(pre)}
                ib = {i for i in b if i.startswith(pre)}
                asym += ia != ib
    print('shared events with a different id/time across the two views:', asym)


def compare_survey(survey):
    """Old (signed-off) vs new counts, 13 matches."""
    p = FIX_QA / 'survey13.before.json'
    if not p.exists():
        return
    old = json.loads(p.read_text(encoding='utf-8'))['rounds']
    new = survey['rounds']
    print('\n== old vs new (13 matches, 502 views)')
    print('states old:', dict(collections.Counter(x['state'] for x in old)), 'new:', dict(collections.Counter(x['state'] for x in new)))
    ok = collections.Counter(k for x in old for k in x['kinds'])
    nk = collections.Counter(k for x in new for k in x['kinds'])
    print('moment kinds old:', dict(ok.most_common()))
    print('moment kinds new:', dict(nk.most_common()))
    print('capped old:', sum(x['dropped'] for x in old), 'new:', sum(len(x['capped']) for x in new))
    om = {(x['mid'], x['team'], x['r']): x for x in old}
    changed = collections.Counter()
    for x in new:
        o = om.get((x['mid'], x['team'], x['r']))
        if o and (o['state'], o['principle']) != (x['state'], x['principle']):
            changed[(o['state'], o['principle'], '->', x['state'], x['principle'])] += 1
    for k2, n in changed.most_common():
        print('   pane change', n, k2)


# ---- L2: narration (optional, TA-8) ---------------------------------------------------------------------------
NARR_ALLOW = {'r', 'side', 'won', 'result', 'moments', 'clock', 'kind', 'text', 'pane', 'principle', 'state', 'title',
              'what', 'fix', 'actors', 'lang'}
NARR_PROMPT = {
    'zh-CN': ('你是 VALORANT 教练。下面是一回合的本地分析：关键时刻（时间、类型、草稿句子）和右边的改正。'
              '只用给出的事实，把每个关键时刻改写成一句自然的中文解说，再写一句这回合最该改的地方。'
              '不要编造时间、人名、位置或数字；没给出的就不说。不要说“看到”“安全”“应该早就”。'
              '输出 JSON：{"moments":[{"clock":"0:42","text":"..."}],"summary":"..."}，clock 必须是输入里的时间。'),
    'en': ('You are a VALORANT coach. Below is the local analysis of one round: key moments (clock, kind, draft sentence) and the '
           'correction on the right. Use only the given facts. Rewrite each key moment as one natural English sentence, then '
           'write one sentence on what most needs fixing. Do not invent clocks, names, positions or numbers; leave out what is '
           'not given. Never say "saw", "safe" or "should have". Output JSON: {"moments":[{"clock":"0:42","text":"..."}],'
           '"summary":"..."}; every clock must appear in the input.'),
}
NARR_SCHEMA = {'type': 'object', 'additionalProperties': False, 'required': ['moments', 'summary'],
               'properties': {'moments': {'type': 'array', 'items': {'type': 'object', 'additionalProperties': False,
                                                                     'required': ['clock', 'text'],
                                                                     'properties': {'clock': {'type': 'string'}, 'text': {'type': 'string'}}}},
                              'summary': {'type': 'string'}}}
NARR_MAX_OUT = 2048


def narration_payload(page, cx, dto_unused=None):
    """The allowlisted per-round payload (no coordinates, no account, no stored script, no pane object)."""
    v0 = page['views'][0]
    sel = v0['sel']
    clock_re = re.compile(r'^\s*(\+\d+\.\d|\d+:\d{2})')
    ms = []
    for i in sel:
        m = page['moments'][i]
        t = plain(m['text'], cx.names)
        mm = clock_re.match(t)
        ms.append({'clock': mm.group(1) if mm else '', 'kind': m['kind'], 'text': t})
    names = sorted({cx.names.get(a, a) for i in sel for a in page['moments'][i]['a']})
    return {'lang': cx.lang, 'r': cx.rep['r'], 'side': cx.rep['side'], 'won': cx.rep['won'], 'result': cx.rep['result'],
            'moments': ms, 'actors': names,
            'pane': {'principle': v0['p'], 'state': v0['state'], 'title': v0['title'], 'what': plain(v0['what'], cx.names),
                     'fix': plain(v0['fix'], cx.names)}}


CLOCK_TOKEN_RE = re.compile(r'(?<![\d.])\+\d+(?:\.\d+)?(?![\d.])|(?<!\d)\d{1,2}:\d{2}(?!\d)')
NARR_TOP_KEYS = {'lang', 'r', 'side', 'won', 'result', 'moments', 'actors', 'pane'}
NARR_MOM_KEYS = {'clock', 'kind', 'text'}
NARR_PANE_KEYS = {'principle', 'state', 'title', 'what', 'fix'}


def validate_narration_payload(payload):
    """L2: strict allowlist and field-type enforcement at the serializer boundary (raises ValueError on violation)."""
    if not isinstance(payload, dict) or set(payload) != NARR_TOP_KEYS:
        extra = sorted(set(payload) - NARR_TOP_KEYS) if isinstance(payload, dict) else []
        missing = sorted(NARR_TOP_KEYS - set(payload)) if isinstance(payload, dict) else []
        raise ValueError(f'narration payload keys invalid (extra={extra}, missing={missing})')
    if not isinstance(payload['lang'], str) or payload['lang'] not in LANGS:
        raise ValueError(f"narration lang invalid: {payload['lang']!r}")
    if type(payload['r']) is not int or payload['r'] < 1:
        raise ValueError(f"narration r invalid: {payload['r']!r}")
    if payload['side'] not in ('attack', 'defense'):
        raise ValueError(f"narration side invalid: {payload['side']!r}")
    if type(payload['won']) is not bool:
        raise ValueError(f"narration won invalid: {payload['won']!r}")
    if not isinstance(payload['result'], str):
        raise ValueError('narration result must be str')
    if not isinstance(payload['actors'], list) or not all(isinstance(a, str) for a in payload['actors']):
        raise ValueError('narration actors must be list[str]')
    if not isinstance(payload['moments'], list):
        raise ValueError('narration moments must be list')
    for m in payload['moments']:
        if not isinstance(m, dict) or set(m) != NARR_MOM_KEYS or not all(isinstance(m[k], str) for k in NARR_MOM_KEYS):
            raise ValueError(f'narration moment invalid: {m!r}')
    p = payload['pane']
    if not isinstance(p, dict) or set(p) != NARR_PANE_KEYS:
        raise ValueError(f'narration pane keys invalid: {p!r}')
    if p['principle'] is not None and not isinstance(p['principle'], str):
        raise ValueError('narration pane.principle must be str or None')
    for k in ('state', 'title', 'what', 'fix'):
        if not isinstance(p[k], str):
            raise ValueError(f'narration pane.{k} must be str')
    return True


def allowlisted(obj):
    if isinstance(obj, dict):
        return all(k in NARR_ALLOW and allowlisted(v) for k, v in obj.items())
    if isinstance(obj, list):
        return all(allowlisted(v) for v in obj)
    return isinstance(obj, (str, int, float, bool)) or obj is None


def validate_narration(payload, out, all_names):
    """Semantic validation of a model answer: every complete clock token in every output field is an input clock,
    and every agent name it mentions is in the payload's actor list or pane text. Fails -> local draft shown."""
    clocks = {m['clock'] for m in payload['moments'] if m['clock']}
    pane_clocks = set(CLOCK_TOKEN_RE.findall(payload['pane']['what'] + ' ' + payload['pane']['fix']))
    allowed_clocks = clocks | pane_clocks
    if not isinstance(out, dict) or set(out) != {'moments', 'summary'}:
        return False, 'shape'
    if not isinstance(out['moments'], list) or not isinstance(out['summary'], str):
        return False, 'shape'
    for m in out['moments']:
        if not isinstance(m, dict) or not isinstance(m.get('clock'), str) or not isinstance(m.get('text'), str):
            return False, 'moment shape'
        if m['clock'] not in clocks:
            return False, f"clock {m['clock']}"
    fields = [m['clock'] for m in out['moments']] + [m['text'] for m in out['moments']] + [out['summary']]
    text = ' '.join(fields)
    for n in all_names:
        if n in text and n not in payload['actors'] and n not in payload['pane']['what'] + payload['pane']['fix']:
            return False, f'name {n}'
    for field in fields:
        for c in CLOCK_TOKEN_RE.findall(field):
            if c not in allowed_clocks:
                return False, f'clock in text {c}'
    return True, ''


def narration_body(provider, lang, payload):
    validate_narration_payload(payload)
    import coach_size as CS
    model = CS.PROVIDERS[provider]['model']
    data = {'role': 'user', 'content': json.dumps(payload, ensure_ascii=False, separators=(',', ':'))}
    prompt = NARR_PROMPT[lang]
    if provider == 'anthropic':
        b = {'model': model, 'max_tokens': NARR_MAX_OUT, 'stream': True, 'system': prompt, 'messages': [data],
             'output_config': {'effort': 'low', 'format': {'type': 'json_schema', 'schema': NARR_SCHEMA}}}
    elif provider == 'openai':
        b = {'model': model, 'max_output_tokens': NARR_MAX_OUT, 'stream': True, 'store': False, 'reasoning': {'effort': 'low'},
             'instructions': prompt, 'input': [data],
             'text': {'format': {'type': 'json_schema', 'name': 'round_narration', 'strict': True, 'schema': NARR_SCHEMA}}}
    else:
        b = {'model': model, 'max_tokens': NARR_MAX_OUT, 'stream': True, 'stream_options': {'include_usage': True},
             'messages': [{'role': 'system', 'content': f'{prompt}\nRequired JSON schema: {json.dumps(NARR_SCHEMA, separators=(",", ":"))}'}, data],
             'response_format': {'type': 'json_object'}}
    return json.dumps(b, ensure_ascii=False, separators=(',', ':')).encode()


def narration_estimate(survey):
    """L2: exact request bodies for every round view, 3 providers x 2 languages; §7.12 envelope (max_body + 2048
    input tokens, the output limit); typical = median body / 3.5. Stops immediately on any invalid input."""
    import coach_size as CS
    bodies = collections.defaultdict(list)
    bad = 0
    for x in survey['rounds']:
        for lang in LANGS:
            pl = x['narr'][lang]
            labels = {a for m in x['row']['moments'] for a in m.get('a', [])}
            blob = json.dumps(pl, ensure_ascii=False)
            leak = [lb for lb in labels if lb in blob] + (['⟦'] if '⟦' in blob else [])
            if not allowlisted(pl) or leak:
                bad += 1
                raise ValueError(f"invalid narration payload {x['mid']} {x['team']} R{x['r']} {lang}: leak={leak}")
            for prov in ('anthropic', 'openai', 'deepseek'):
                bodies[(prov, lang)].append(len(narration_body(prov, lang, pl)))
    print(f'\nnarration payloads failing the allowlist / leaking an engine label: {bad}')
    allb = []
    for k2, v in sorted(bodies.items()):
        v.sort()
        allb += v
        print(f'   body {k2[0]:9} {k2[1]:5}: median {statistics.median(v):,.0f} B, max {v[-1]:,} B')
    med, mx = statistics.median(allb), max(allb)
    print(f'narration body over all: median {med:,.0f} B, max {mx:,} B')
    for name in CS.PRICES:
        prov = name.split(' ')[0]
        bm = statistics.median(sorted(b for (p2, _), v in bodies.items() if p2 == prov for b in v))
        bx = max(b for (p2, _), v in bodies.items() if p2 == prov for b in v)
        typ, _ = CS.cost(name, bm / 3.5, 1200)
        env, _ = CS.cost(name, bx + 2048, NARR_MAX_OUT)
        print(f'   {name:36} typical ${typ:.4f}   envelope (§7.12, {bx:,} + 2048 in, {NARR_MAX_OUT} out) ${env:.4f}')
    survey['narration'] = {'median': med, 'max': mx}
    return med, mx


# ---- fixtures -----------------------------------------------------------------------------------------------------
class FixtureLog:
    def __init__(self):
        self.rows = []

    def __call__(self, ok, what):
        self.rows.append((bool(ok), what))
        print(f"   {'ok  ' if ok else 'FAIL'} {what}")
        return ok


def synthetic_fixtures():
    """No replay data: M1 boundaries, M4 validation, Life tie rule, read states, atomic replace, render variants,
    narration validation, S17 negatives."""
    F = FixtureLog()
    print('== synthetic fixtures')
    # M1: merge boundary at exactly 1.5 s, exercising general_moments itself (1500 -> one moment, 1501 -> two)
    for gap, merged in ((1500, True), (1501, False)):
        syn_rp = SimpleNamespace(team='Red', ours=lambda ps: ps == 1, players={1: {'label': 'us:Jett'}, 2: {'label': 'them:Sova'}},
                                 by_eng={'Red Jett': 1, 'Blue Sova': 2}, dto_time=lambda r, t: S.clock(t, 0))
        syn_R = Registry(1)
        syn_R.life = Life({1: 'Red', 2: 'Blue'}, [], [(1, 0, 100000), (2, 0, 100000)], 0, 100000)
        syn_R.add('exec:1', 'exec', 20000, [], {'site': 'A', 'kinds': ['smoke'], 'team': 'Red'})
        syn_R.add('entry:1', 'entry', 20000 + gap, ['Red Jett'], {'site': 'A', 'team': 'Red', 'dry': False, 'died_s': None, 'traded': None, 'kill_off': None})
        syn_R.add('end:1', 'end', 90000, [], {'res': 'elimination', 'winner': 'Red'})
        syn_inp = SimpleNamespace(r=1, end=90000, buy_end=0, attacker='Red', winner='Red', kills=[], eng={1: 'Red Jett', 2: 'Blue Sova'})
        syn_rd = SimpleNamespace(r=1, inp=syn_inp, registry=lambda R=syn_R: R)
        syn_v = View(syn_rp, syn_rd, {'result': 'elimination', 'won': True, 'kills': []})
        gms = [m for m in general_moments(syn_v) if m['kind'] in ('exec', 'entry')]
        ok_m = (len(gms) == 1 and gms[0]['kind'] == 'entry' and len(gms[0]['c']) == 2) if merged else (len(gms) == 2)
        F(ok_m, f'M1 general_moments execute/entry merge at {gap} ms -> {"one" if merged else "two"} moments')
    # M1: two departures in the same millisecond keep two identities and a stable order
    a = mom('left:Red Sova:5000', 'left_early', 5000, [('left', 'left:Red Sova:5000', 5000)], ['Red Sova'])
    b = mom('left:Red Jett:5000', 'left_early', 5000, [('left', 'left:Red Jett:5000', 5000)], ['Red Jett'])
    ids, _, _ = select([a, b], [])
    F(ids == ['left:Red Jett:5000', 'left:Red Sova:5000'], 'M1 same-ms departures: two ids, ordered by (t, kind, id)')
    ids2, _, _ = select([b, a], [])
    F(ids2 == ids, 'M1 order does not depend on input order')
    # M1: cap overflow keeps the reserved moments
    gen = [mom('end:1', 'end', 90000, [], []), mom('kill:1', 'first_blood', 10000, [], []), mom('plant:1', 'plant', 50000, [], [])]
    gen += [mom(f'clutch:{i}', 'clutch', 20000 + i, [], []) for i in range(3)]
    gen += [mom(f'left:X:{i}', 'left_early', 30000 + i, [], []) for i in range(4)]
    sc = [dict(mom(f'util:{i}', 'util', 40000 + i, [], []), scene=True) for i in range(5)] + [dict(mom('arrival:1', 'arrival', 60000, [], []))]
    ids, capped, _ = select(gen, sc, 'arrival:1')
    F({'end:1', 'kill:1', 'plant:1', 'arrival:1'} <= set(ids) and len(ids) == CAP_HARD and
      sum(1 for i in ids if not i.startswith('util:')) <= CAP and len(capped) == len(gen) + len(sc) - CAP_HARD,
      f'M1 cap overflow: reserved kept, {len(ids)} shown, general <= {CAP}, {len(capped)} capped')
    # M4 validate_script
    base = {'t0': 1000, 't1': 9000, 'diverge': 2000, 'edits': [{'hold': 2000, 'go': None, 'until': 2000}]}
    life = Life({1: 'Red'}, [(1500, 1)], [(1, 0, 1550), (1, 1800, 99999)], 0, 10000)      # death at 1.5 s, revive at 1.8 s
    cases = [('D = buy_end - 1', dict(base, diverge=999), False), ('D = end', dict(base, diverge=10000, t1=10000, edits=[{'hold': 10000, 'go': None, 'until': 10000}]), False),
             ('D = end - 1', dict(base, diverge=9999, t0=9000, t1=9999, edits=[{'hold': 9999, 'go': None, 'until': 9999}]), True),
             ('hold < D', dict(base, edits=[{'hold': 1999, 'go': None, 'until': 2500}]), False),
             ('until < hold', dict(base, edits=[{'hold': 2500, 'go': None, 'until': 2400}]), False),
             ('go < hold', dict(base, edits=[{'hold': 2500, 'go': 2400, 'until': 3000}]), False),
             ('go null = hold indefinitely', base, True), ('death before D then revive', base, True)]
    for name, sim, want in cases:
        ok, rule = validate_script(sim, 1000, 10000, life, [1])
        F(ok == want, f'M4 {name}: {"accepted" if want else "rejected"} ({rule or "ok"})')
    dead = Life({1: 'Red'}, [(1500, 1)], [(1, 0, 1550)], 0, 10000)
    F(not validate_script(base, 1000, 10000, dead, [1])[0], 'M4 death before D without a revive: the actor cannot be edited')
    # M2 Life tie rule
    L = Life({1: 'Red', 2: 'Red', 3: 'Blue'}, [(5000, 1), (5000, 2)], [(1, 0, 5050), (2, 0, 5050), (3, 0, 9000)], 0, 9000)
    F(L.alive('Red', 4999) == [1, 2] and L.alive('Red', 5000) == [], 'M2 tie rule: deaths at t are applied at t')
    L2 = Life({1: 'Red'}, [(5000, 1)], [(1, 0, 5050), (1, 5000, 9000)], 0, 9000)
    F(L2.alive_ps(1, 5000), 'M2 tie rule: a revive at the same ms as the death leaves the player alive')
    L3 = Life({1: 'Red', 2: 'Red'}, [], [(1, 0, 9000)], 0, 9000)
    F(L3.alive('Red', 4000) == [1], 'M2 presence: a player with no alive span (disconnected) is not alive')
    # H1 read states
    V = PROJ_V
    for row, kw, want in ((None, {}, 'missing'), ({'v': 1}, {}, 'old_version'), ({'v': V, 'views': [1]}, {'map_supported': False}, 'unsupported_map'),
                          ({'v': V, 'state': 'not_assessed', 'views': []}, {}, 'not_assessed'), ({'v': V, 'state': 'nothing', 'views': []}, {}, 'nothing'),
                          ({'v': V, 'state': 'ok', 'views': [{}]}, {}, 'ok')):
        F(read_state(row, **kw) == want, f'H1 read state {want}')
    # C1: a version-2 row (the round-7 rules under the old number) is old data: re-import, no migration
    F(PROJ_V == 3 and read_state({'v': 2, 'state': 'ok', 'views': [{}]}) == 'old_version',
      f'C1 a version-2 row reads as old_version (projection v{PROJ_V})')
    # H1 atomic replace (DuckDB transaction)
    import duckdb
    con = duckdb.connect()
    con.execute('CREATE TABLE team_round_replay (replay VARCHAR, team VARCHAR, r INTEGER, v INTEGER, row VARCHAR)')
    con.execute("INSERT INTO team_round_replay VALUES ('m', 'Red', 1, 1, '{}'), ('m', 'Red', 2, 1, '{}')")
    try:
        con.execute('BEGIN TRANSACTION')
        con.execute("DELETE FROM team_round_replay WHERE replay = 'm'")
        con.execute("INSERT INTO team_round_replay VALUES ('m', 'Red', 1, 2, '{}')")
        raise RuntimeError('import fails half-way')
    except RuntimeError:
        con.execute('ROLLBACK')
    F(con.execute("SELECT count(*), max(v) FROM team_round_replay WHERE replay = 'm'").fetchone() == (2, 1),
      'H1 re-import is atomic: a failure half-way leaves the old rows')
    con.execute('BEGIN TRANSACTION')
    con.execute("DELETE FROM team_round_replay WHERE replay = 'm'")
    con.execute("INSERT INTO team_round_replay VALUES ('m', 'Red', 1, 2, '{}'), ('m', 'Red', 2, 2, '{}')")
    con.execute('COMMIT')
    F(con.execute("SELECT count(*), min(v) FROM team_round_replay WHERE replay = 'm'").fetchone() == (2, 2),
      'H1 re-import replaces every row of the replay in one commit')
    # H1 render missing-fact variant (no DTO kill row -> no place clause), both languages
    row = {'clk': [0, None, 100000], 'r': 1}
    for lang in LANGS:
        cx = Ctx(lang, {'kills': [], '_labels': {}, 'deaths': {'us': 0, 'us_traded_3s': 0}}, {}, {}, {}, 'Red', S.S[lang]['kind'], S.S[lang]['result'])
        m = mom('kill:1', 'first_blood', 20000, [], ['Red Jett', 'Blue Sova'], {'ours': True})
        t = render_moment(m, row, cx)
        F(t and '{' not in t and '在' not in t.split('拿下')[0][-2:] if lang == 'zh-CN' else ' at ' not in t,
          f'H1 render {lang}: first blood without a DTO kill row uses the no-place variant ({plain(t, {})})')
        m2 = mom('kill:2', 'untraded', 30000, [], ['Red Jett', 'Blue Sova'], {'mate_m': None})
        t2 = render_moment(m2, row, cx)
        F('米外' not in t2 and ' m away' not in t2, f'H1 render {lang}: an unverified mate distance is dropped')
    # L2 narration validation & serializer boundary
    pl = {'lang': 'zh-CN', 'r': 1, 'side': 'attack', 'won': True, 'result': 'elimination',
          'moments': [{'clock': '0:42', 'kind': 'entry', 'text': '0:42 捷风进点。'}],
          'actors': ['捷风'], 'pane': {'principle': 'exec_smoke_and_flash', 'state': 'text', 'title': 't', 'what': '', 'fix': ''}}
    F(validate_narration(pl, {'moments': [{'clock': '0:42', 'text': '捷风进点。'}], 'summary': '要改。'}, ['捷风', '猎枭'])[0],
      'L2 narration: an answer using only input clocks and names passes')
    F(not validate_narration(pl, {'moments': [{'clock': '0:41', 'text': '捷风进点。'}], 'summary': '要改。'}, ['捷风', '猎枭'])[0],
      'L2 narration: an invented clock is rejected')
    F(not validate_narration(pl, {'moments': [{'clock': '0:42', 'text': '12:34 捷风进点。'}], 'summary': '要改。'}, ['捷风', '猎枭'])[0],
      'L2 narration: an invented two-digit clock (12:34) in moment text is rejected')
    F(not validate_narration(pl, {'moments': [{'clock': '0:42', 'text': '捷风进点。'}], 'summary': '在 12:34 进点。'}, ['捷风', '猎枭'])[0],
      'L2 narration: an invented two-digit clock (12:34) in summary is rejected')
    F(not validate_narration(pl, {'moments': [{'clock': '0:42', 'text': '猎枭进点。'}], 'summary': '要改。'}, ['捷风', '猎枭'])[0],
      'L2 narration: a name outside the payload is rejected')
    F(not allowlisted({'moments': [], 'u': 0.5}), 'L2 narration: a coordinate field fails the allowlist')
    bad_u_rejected = False
    try:
        narration_body('anthropic', 'zh-CN', dict(pl, u=0.5))
    except ValueError:
        bad_u_rejected = True
    F(bad_u_rejected, 'L2 serializer boundary: narration_body rejects extra coordinate field u')
    bad_type_rejected = False
    try:
        narration_body('anthropic', 'zh-CN', dict(pl, r='1'))
    except ValueError:
        bad_type_rejected = True
    F(bad_type_rejected, 'L2 serializer boundary: narration_body rejects wrong field type (r as str)')
    # H4 synthetic proof row for dashed plant reference after D (retained-only)
    ref_row = {'clk': [0, 50000, 90000], 'r': 1}
    ref_vw = {'p': 'retake_together', 'st': 'sim', 'sm': {'et': 49000, 'ov': ['wait'], 'obj': {'plant': 'ref', 'plant_t': 50000}}}
    ref_scr = {'sim': {'edits': [{'actor': 'Red Sage', 'hold': 49000, 'go': 52000, 'until': 53000}], 'enemies_at': 49000}}
    for lang in LANGS:
        cx_ref = Ctx(lang, {'kills': [], '_labels': {}, 'deaths': {'us': 0, 'us_traded_3s': 0}}, {}, {'Red Sage': '贤者'}, {}, 'Red', S.S[lang]['kind'], S.S[lang]['result'])
        pr_ref = proof_rows(ref_vw, ref_scr, ref_row, cx_ref)
        F(any('虚线三角' in x[0] or 'Dashed triangle' in x[0] for x in pr_ref),
          f'H4/H1 {lang}: retained-only proof_rows renders dashed plant reference after D without draw')
    print(f'synthetic fixtures: {sum(1 for ok, _ in F.rows if ok)} ok, {sum(1 for ok, _ in F.rows if not ok)} failed')
    return F


class RealFixtures:
    """Real-data fixtures, run inside --survey while each replay's tables exist."""
    M2 = {('03a473ff', 'Blue', 22): (1, 2), ('9cf73d54', 'Red', 8): (1, 1), ('9cf73d54', 'Blue', 8): (1, 1),
          ('bfd96ba4', 'Red', 8): (1, 1), ('bfd96ba4', 'Blue', 8): (1, 1)}
    H4_NO_TIME = {('4a1fad2d', 'Blue', 9), ('b4bb658f', 'Blue', 10)}
    H4_NO_UTIL = {('03a473ff', 'Red', 14), ('03a473ff', 'Blue', 9), ('1a35fead', 'Red', 13)}
    H4_KEEP_SIM = {('4a1fad2d', 'Blue', 10)}
    ROTATE = {('03a473ff', 'Red', 24), ('bb7cd1af', 'Red', 30), ('e79d7399', 'Blue', 5)}
    MUTATE = {('03a473ff', 'Red', 4), ('1a35fead', 'Red', 13), ('03a473ff', 'Blue', 13), ('03a473ff', 'Red', 24)}
    SCENE = ('4a1fad2d', 'Blue', 10)
    R11_K11 = {('f951cd7b', 'Red', 11), ('f951cd7b', 'Blue', 11)}

    C2_INSERT = ('03a473ff', 'Red', 14)

    def __init__(self):
        self.F = FixtureLog()
        self._done_matrix = set()
        self.c2 = collections.Counter()

    @staticmethod
    def _retake_after(rp, rd, dto, bad, items, assessed, mut):
        """The retake view's (state, why) after mutating a copy of the round inputs (full final view)."""
        inp2 = copy.deepcopy(rd.inp)
        mut(inp2)
        rd2 = SimpleNamespace(r=rd.r, inp=inp2, rp=rp, geo=rd.geo, _reg=None)
        rd2.registry = lambda _r=rd2: (_r._reg if _r._reg is not None else setattr(_r, '_reg', build_registry(_r.inp, _r.geo)) or _r._reg)
        br2 = build_round_row(rp, rd2, dto, bad, items, assessed)
        c = next((c for c in br2.cands if c['p'] == 'retake_together'), None)
        return (c['state'], c['why']) if c else (None, None)

    def c2_checks(self, key, rp, rd, v, dto, bad, items, assessed, cands):
        """C2: a replay-stream utility record alone cannot turn a retake text into a simulation; a kept retake
        simulation needs its tactical witness on both sides."""
        global S17_STREAM_ONLY
        F, mid, team, r = self.F, *key
        c = next((c for c in cands if c['p'] == 'retake_together'), None)
        if c is None or c.get('b') is None or not c['b'].sim or (rd.inp.retake.get(team) or {}).get('util_before') is not False:
            return
        stream, qual, first_arr, site = retake_util_effects(v, c['b'].sim)
        if c['state'] == 'sim':
            self.c2['kept_sim'] += 1
            seqs = {x[0] for x in qual}
            witnesses = [(x[2], x[1], x[3], x[4]) for x in qual]
            st_t, why_t = self._retake_after(rp, rd, dto, bad, items, assessed, lambda i, _w=witnesses: setattr(
                i, 'tutil', [x for x in i.tutil if (x[0], x[1], x[2], x[3]) not in _w]))
            st_s, why_s = self._retake_after(rp, rd, dto, bad, items, assessed, lambda i, _s=seqs: setattr(
                i, 'util', [x for x in i.util if x[0] not in _s]))
            self.c2['tactical_removed_text'] += st_t == 'text'
            self.c2['stream_removed_text'] += st_s == 'text'
            F(st_t == 'text' and why_t == 'no_util_change' and st_s == 'text' and why_s == 'no_util_change',
              f'C2 {mid} {team} R{r}: kept retake simulation ({len(qual)} witnessed effect(s), {len(stream)} in the stream); '
              f'tactical record removed -> {st_t}/{why_t}; stream record removed -> {st_s}/{why_s}')
        if key == self.C2_INSERT:
            F(c['state'] == 'text' and c['why'] == 'no_util_change',
              f"C2 {mid} {team} R{r} unmodified: text / no_util_change ({c['state']}, {c['why']})")
            seq = max([x[0] for x in rd.inp.util], default=0) + 1
            ps = next(p for p, tm in sorted(rd.inp.team_of.items()) if tm == team)
            t_ins = rd.inp.plant + (first_arr - rd.inp.plant) // 2

            def insert(i, _seq=seq, _ps=ps, _t=t_ins):
                i.util = sorted(i.util + [(_seq, _t, _ps, 'flash', site)], key=lambda x: (x[1], x[0]))
                i.util_uv[_seq] = tuple(i.plant_uv)
            st, why = self._retake_after(rp, rd, dto, bad, items, assessed, insert)
            F(st == 'text' and why == 'no_util_change',
              f'C2 {mid} {team} R{r}: one in-window flash inserted into the replay stream only (+{S.tenths(t_ins - rd.inp.plant)} s, '
              f'lane {site}) -> {st}/{why} (stays text: no tactical record)')
            S17_STREAM_ONLY = True
            try:
                st0, why0 = self._retake_after(rp, rd, dto, bad, items, assessed, insert)
            finally:
                S17_STREAM_ONLY = False
            F(st0 == 'sim', f'C2 control: under the round-7 rule (stream alone) the same insertion would simulate ({st0}, {why0})')

    def __call__(self, mid, team, r, rp, rd, v, dto, bad, items, assessed, row, cands):
        F, key = self.F, (mid, team, r)
        if key in self.R11_K11:
            F('K11' in row['chk']['fail'], f"H1 {mid} {team} R{r}: registry K11 failure stored in row['chk']['fail'] ({row['chk']['fail']})")
        if key in self.M2:
            want = self.M2[key]
            rms = [load_moment(x) for x in row['moments']]
            cl = [m for m in rms if m['kind'] == 'clutch']
            sel = set(row['views'][0]['sel'] if row['views'] else row['sel'])
            got = [(1, m['f']['n_opp']) for i, m in enumerate(rms) if m['kind'] == 'clutch' and i in sel]
            ok = any(1 == w0 and m['f']['n_opp'] == want[1] for m in cl for w0 in [1]) if cl else False
            F(ok, f'M2 {mid} {team} R{r}: clutch moment {want[0]}v{want[1]} present (got {[(1, m["f"]["n_opp"]) for m in cl]}; shown {got})')
        if key in self.H4_NO_TIME:
            c = next((c for c in cands if c['p'] == 'retake_together'), None)
            F(c is not None and c['state'] != 'sim' and c['why'] == 'no_time_change',
              f"H4 {mid} {team} R{r}: no-op retake is not a simulation ({c and c['state']}, {c and c['why']}); bad unit kept {c is not None}")
        if key in self.H4_NO_UTIL:
            c = next((c for c in cands if c['p'] == 'retake_together'), None)
            F(c is not None and c['state'] == 'text' and c['why'] == 'no_util_change',
              f"H4 {mid} {team} R{r}: retake with missing util and 0 qualifying effects falls back to text ({c and c['state']}, {c and c['why']}); bad unit kept")
        if key in self.H4_KEEP_SIM:
            c = next((c for c in cands if c['p'] == 'retake_together'), None)
            F(c is not None and c['state'] == 'sim',
              f"H4 {mid} {team} R{r}: retake with verified qualifying defender effect stays sim ({c and c['state']})")
        if key == ('03a473ff', 'Blue', 13):
            vw_ex = next((x for x in row['views'] if x['p'] == 'exec_smoke_and_flash'), None)
            sm = (vw_ex or {}).get('sm') or {}
            kr = sm.get('kr')
            F(bool(kr) and sm.get('et') is not None and kr[1] - sm['et'] == 2503,
              f"H4 03a473ff Blue R13: killer marker keeps kill-time source timestamp (+{kr[1] - sm['et'] if kr and sm.get('et') else '?'} ms after entry)")
            # H2 exact repro: mutate ONLY the DTO execute clock -> execute sim removed, entry absent from scene & final view, bad unit kept
            dto2 = copy.deepcopy(dto)
            dto2['exec']['clock'] = '9:99'
            br2 = build_round_row(rp, rd, dto2, bad, items, assessed)
            vw2 = next((x for x in br2.row['views'] if x['p'] == 'exec_smoke_and_flash'), None)
            mids2 = {m['id'] for m in br2.row['moments']}
            F(vw2 is not None and vw2['st'] == 'text' and f'exec:{r}' not in mids2 and f'entry:{r}' not in mids2,
              f"H2 03a473ff Blue R13 DTO execute clock mutated: exec sim removed ({vw2 and vw2['st']}), exec/entry absent from final view, bad unit kept")
        if key in self.ROTATE:
            c = next((c for c in cands if c['p'] == 'def_rotate_on_signals'), None)
            F(c is not None, f"H3 {mid} {team} R{r}: rotation candidate kept ({c and c['state']}, {c and c['why']})")
            if c and c['state'] == 'sim':
                b = c['b']
                F(b.sim['enemies_at'] == b.sim['diverge'], f'H3 {mid} {team} R{r}: enemy markers anchored at the fork')
                inp2 = copy.deepcopy(rd.inp)
                inp2.left = [tuple(list(x[:6]) + [2] + [x[7]]) if x[1] == c['rotate']['who'] and x[4] == c['rotate']['left'] else x
                             for x in inp2.left]
                R2 = build_registry(inp2, rd.geo)
                e2 = R2.ev[c['anchor']]
                F(e2['f']['seen'] == 2 and not R2.ok(c['anchor']), f'H3 {mid} {team} R{r}: mutating attackers_seen to 2 rejects '
                  'the departure (recount disagrees) and makes it ineligible')
                if key == ('03a473ff', 'Red', 24):
                    # H3 unknown location at execute for still-alive defender must FAIL S17 and fall back to text
                    inp3 = copy.deepcopy(rd.inp)
                    dps = rp.by_eng[c['rotate']['who']]
                    t_ex = c['rotate']['exec']
                    inp3.frames[dps] = [f for f in inp3.frames[dps] if not (t_ex - STEP_MS <= f[0] <= t_ex)]
                    rd3 = SimpleNamespace(r=r, inp=inp3, rp=rp, geo=rd.geo, _reg=None)
                    rd3.registry = lambda _r=rd3: build_registry(_r.inp, _r.geo)
                    br3 = build_round_row(rp, rd3, dto, bad, items, assessed)
                    vw3 = next((x for x in br3.row['views'] if x['p'] == 'def_rotate_on_signals'), None)
                    F(vw3 is not None and vw3['st'] == 'text',
                      f"H3 03a473ff Red R24 unknown location at execute: S17 rejects alive defender without frame ({vw3 and vw3['st']}, {vw3 and vw3.get('why')})")
                    # H3 (review 1 F6): an earlier departure of another defender, its frames copied from the real one
                    # and its hold frame kept and witnessed by a raw movement row, passes every eligibility check and
                    # reaches the final gate, where S17 fails (alive, no position at the execute): S17 [fail, pass]
                    # selects the real departure. With the real defender's frames at the execute gone too, S17 is
                    # [fail, fail] and the view is text. (The App's fixture copies the same frames in its loaded inputs;
                    # S10/S11 here read replay_frames, so the copied hold frame goes into the table for the run.)
                    inp4 = copy.deepcopy(rd.inp)
                    first_left = next(x for x in inp4.left if x[1] == c['rotate']['who'] and x[4] == c['rotate']['left'])
                    f_other = min(ps for ps, tm in inp4.team_of.items() if tm == team and ps != dps)
                    lm0, am0 = first_left[4] - 2000, first_left[5] - 2000
                    f_hold = frame_at(inp4, dps, first_left[4])
                    f_arr = frame_at(inp4, dps, first_left[5])
                    inp4.frames[f_other] = [(lm0, f_hold[1], f_hold[2], f_hold[3], True), (am0, f_arr[1], f_arr[2], f_arr[3], True)]
                    inp4.spans = [x for x in inp4.spans if x[0] != f_other] + [(f_other, inp4.start, inp4.end + 1000)]
                    inp4.kills = [k for k in inp4.kills if k['victim'] != f_other]
                    inp4.left = list(inp4.left) + [(first_left[0], inp4.eng[f_other], first_left[2], first_left[3], lm0, am0, 0, False)]
                    dto4 = copy.deepcopy(dto)
                    dto4['def']['left_early'] = list(dto4['def']['left_early']) + [{
                        'who': rp.players[f_other]['label'], 'left': S.clock(lm0, inp4.buy_end),
                        'from': first_left[2], 'to': first_left[3], 'attackers_seen': 0}]
                    q = rp.con.execute
                    at_hold = f'round_number = {r - 1} AND player_state = {f_other} AND t = {lm0}'
                    q(f'CREATE TEMP TABLE f6_saved AS SELECT * FROM replay_frames WHERE {at_hold}')
                    q(f'DELETE FROM replay_frames WHERE {at_hold}')
                    q(f'INSERT INTO replay_frames SELECT * REPLACE ({f_other} AS player_state, {lm0} AS t, true AS alive) '
                      f'FROM replay_frames WHERE round_number = {r - 1} AND player_state = {dps} AND t = {f_hold[0]}')
                    q(f"""INSERT INTO player_movement
                          SELECT pm.* REPLACE ({lm0} + 1 AS time_ms, {f_other} AS player_state,
                                 (f.v - k.y_scalar_add) / k.y_multiplier AS pos_x, (f.u - k.x_scalar_add) / k.x_multiplier AS pos_y)
                          FROM (SELECT * FROM player_movement WHERE player_state = {dps} AND time_ms <= {first_left[4]}
                                ORDER BY time_ms DESC LIMIT 1) pm
                          CROSS JOIN (SELECT u, v FROM replay_frames WHERE round_number = {r - 1} AND player_state = {dps}
                                      AND t <= {first_left[4]} AND t > {first_left[4]} - {STEP_MS} AND u IS NOT NULL
                                      AND v IS NOT NULL AND alive ORDER BY t DESC LIMIT 1) f
                          CROSS JOIN replay_transform k""")
                    seqs, picked, both_st = [], None, None
                    try:
                        for both_fail in (False, True):
                            inp5 = copy.deepcopy(inp4)
                            if both_fail:
                                inp5.frames[dps] = [f for f in inp5.frames[dps] if not (t_ex - STEP_MS <= f[0] <= t_ex)]
                            rd5 = SimpleNamespace(r=r, inp=inp5, rp=rp, geo=rd.geo, _reg=None)
                            rd5.registry = lambda _r=rd5: build_registry(_r.inp, _r.geo)
                            v5 = View(rp, rd5, dto4)
                            parity(v5)
                            b5, info5 = build_rotate(v5)
                            seqs.append([x[2] for x in v5.chk.rows if x[0] == 'S17'])
                            if both_fail:
                                br5 = build_round_row(rp, rd5, dto4, bad, items, assessed)
                                both_st = next((x['st'] for x in br5.row['views'] if x['p'] == 'def_rotate_on_signals'), None)
                            else:
                                picked = info5['who'] if b5 is not None else None
                    finally:
                        q(f'DELETE FROM replay_frames WHERE {at_hold}')
                        q('INSERT INTO replay_frames SELECT * FROM f6_saved')
                        q('DROP TABLE f6_saved')
                        q(f'DELETE FROM player_movement WHERE player_state = {f_other} AND time_ms = {lm0} + 1')
                    F(seqs == [[False, True], [False, False]] and picked == c['rotate']['who'] and both_st == 'text',
                      f"H3 candidate loop: S17 {seqs[0]} -> second departure ({picked}) selected; both fail {seqs[1]} -> {both_st}")
        if key in self.MUTATE:
            self.mutations(key, rp, rd, v, dto, bad, items, assessed)
        self.c2_checks(key, rp, rd, v, dto, bad, items, assessed, cands)
        # Ensure K5, K6, K12 paired mutations run through final selected view on the first qualifying round in the cohort
        self.matrix_extras(key, rp, rd, v, dto, bad, items, assessed)
        if key == self.SCENE:
            c = next((c for c in cands if c['p'] == 'retake_together'), None)
            if c and c['state'] == 'sim':
                R = v.R
                saved = R.ev['arrival:1']['rows']
                R.ev['arrival:1']['rows'] = saved + [('K8', SV, False, 'fixture: forced rejection', '')]
                scene, rejected = scene_moments(c['b'], v, c)
                ok_sim, why = sim_ok('retake', c['b'], v, ['arrival:1'])
                R.ev['arrival:1']['rows'] = saved
                F(all(m['id'] != 'arrival:1' for m in scene) and ('arrival:1', 'registry') in rejected,
                  'H2 a rejected registry event cannot come back through a scene')
                F(not ok_sim and why == 'anchor_rejected', 'H2 a rejected anchor turns the simulation into a fallback')

    def _run_view_mut(self, key, rp, rd, dto, bad, items, assessed, name, eid, mut, dto_mut=None, check_absent=None):
        """H2: run a mutation through the FULL final selected view (`build_round_row`), asserting rejection and
        absence from the final selected view (no scene comeback, no bad round turning into `none`)."""
        base = rd.registry()
        if eid not in base.ev or not base.ok(eid):
            return False
        inp2 = copy.deepcopy(rd.inp)
        if mut:
            mut(inp2)
        dto2 = copy.deepcopy(dto)
        if dto_mut:
            dto_mut(dto2)
        rd2 = SimpleNamespace(r=rd.r, inp=inp2, rp=rp, geo=rd.geo, _reg=None)
        rd2.registry = lambda _r=rd2: (_r._reg if _r._reg is not None else setattr(_r, '_reg', build_registry(_r.inp, _r.geo)) or _r._reg)
        br2 = build_round_row(rp, rd2, dto2, bad, items, assessed)
        mids = {m['id'] for m in br2.row['moments']}
        comp_ids = {c[1] for m in br2.row['moments'] for c in (m.get('c') or [])}
        target_ids = check_absent if check_absent is not None else [eid]
        # Verify the mutated claim is rejected AND absent from final moments (and bad units never turn into none)
        rejected = not br2.v.claim_ok(eid)
        absent = all(tid not in mids and tid not in comp_ids for tid in target_ids)
        gate_ok = (not bad) or (br2.row['state'] != 'none' and bool(br2.row['views']))
        self.F(rejected and absent and gate_ok,
               f'H2 {key[0]} {key[1]} R{key[2]} {name}: {eid} rejected={rejected}, absent={absent}, gate={gate_ok}')
        return True

    def matrix_extras(self, key, rp, rd, v, dto, bad, items, assessed):
        """Run two-sided mutations for K5, K6 and K12 through the final selected view on the first matching round."""
        base = rd.registry()
        r = rd.r
        # K5 (untraded): engine side + independent side
        if 'K5' not in self._done_matrix:
            k_un = next((k for k in rd.inp.kills if not k['post_round'] and k['killer'] is not None and k['killer'] != k['victim']
                         and rp.ours(k['victim']) and not k['traded'] and f"untraded:{k['kill_id']}" in base.ev
                         and v.claim_ok(f"untraded:{k['kill_id']}")), None)
            if k_un:
                kid = k_un['kill_id']
                self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K5 engine side (traded flag flipped)', f'untraded:{kid}',
                                   lambda i, _kid=kid: [k.update(traded=True) for k in i.kills if k['kill_id'] == _kid],
                                   check_absent=[])
                # Independent side: add a trading damage RPC on the killer within 3 s
                t_tr = k_un['time_ms'] + 1000
                mate = next((ps for ps, tm in rd.inp.team_of.items() if tm == rp.team and ps != k_un['victim']), None)
                if mate is not None:
                    self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K5 independent side (trading damage RPC added)', f'untraded:{kid}',
                                       lambda i, _t=t_tr, _m=mate, _kl=k_un['killer']: setattr(i, 'witness', sorted(i.witness + [(_t, _m, _kl)])),
                                       check_absent=[])
                    self._done_matrix.add('K5')
        # K6 (trade_kill): engine side + independent side
        if 'K6' not in self._done_matrix:
            k_tr = next((k for k in rd.inp.kills if not k['post_round'] and k['killer'] is not None and k['killer'] != k['victim']
                         and rp.ours(k['killer']) and k['trade_kill'] and f"trade:{k['kill_id']}" in base.ev
                         and base.ev[f"trade:{k['kill_id']}"]['f']['avenged'] is not None
                         and v.claim_ok(f"trade:{k['kill_id']}")), None)
            if k_tr:
                kid = k_tr['kill_id']
                aid = base.ev[f'trade:{kid}']['f']['avenged']
                ak = next(k for k in rd.inp.kills if k['kill_id'] == aid)
                self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K6 engine side (trade_kill flag flipped)', f'trade:{kid}',
                                   lambda i, _kid=kid: [k.update(trade_kill=False) for k in i.kills if k['kill_id'] == _kid],
                                   check_absent=[f'kill:{kid}'] if base.first != kid else [])
                self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K6 independent side (avenged death RPC removed)', f'trade:{kid}',
                                   lambda i, _ak=ak: setattr(i, 'witness', [x for x in i.witness if not (x[2] == _ak['victim'] and x[1] == _ak['killer'])]),
                                   check_absent=[f'kill:{kid}'] if base.first != kid else [])
                self._done_matrix.add('K6')
        # K12 (setup15): engine side + independent side
        if 'K12' not in self._done_matrix:
            e12 = next((e for e in base.ev.values() if e['kind'] == 'setup15' and v.claim_ok(e['id'])), None)
            if e12:
                dfn = other_team(rd.inp.attacker)
                self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K12 engine side (def_empty15 changed)', e12['id'],
                                   lambda i, _d=dfn: i.empty15.update({_d: ['Z']}), check_absent=[e12['id']])
                # Independent side: remove all defender frames -> 0 witnesses -> K12 fails!
                self._run_view_mut(key, rp, rd, dto, bad, items, assessed, 'K12 independent side (defender frames removed)', e12['id'],
                                   lambda i, _d=dfn: [i.frames.update({ps: []}) for ps, tm in i.team_of.items() if tm == _d],
                                   check_absent=[e12['id']])
                self._done_matrix.add('K12')

    def mutations(self, key, rp, rd, v, dto, bad, items, assessed):
        base = rd.registry()
        r = rd.r
        run = lambda name, eid, mut, **kw: self._run_view_mut(key, rp, rd, dto, bad, items, assessed, name, eid, mut, **kw)  # noqa: E731
        if base.first is not None:
            k0 = next(k for k in rd.inp.kills if k['kill_id'] == base.first)
            run('K1w independent side (damage RPC removed)', f'kill:{base.first}',
                lambda i: setattr(i, 'witness', [x for x in i.witness if not (x[2] == k0['victim'] and x[1] == k0['killer'])]),
                check_absent=[f'kill:{base.first}'])
            run('K1w engine side (kill time +500 ms)', f'kill:{base.first}',
                lambda i: [k.update(time_ms=k['time_ms'] + 500) for k in i.kills if k['kill_id'] == base.first],
                check_absent=[f'kill:{base.first}'])
            run('K1 engine side (another kill moved first)', f'fb:{r}',
                lambda i: [k.update(time_ms=k0['time_ms'] - 3000) for k in i.kills if k['kill_id'] != base.first and not k['post_round']
                           and k['killer'] is not None and k['killer'] != k['victim']][:1],
                check_absent=[])
        if f'exec:{r}' in base.ev:
            site = base.ev[f'exec:{r}']['f']['site']
            other = next(l for l in rd.inp.lanes if l != site)
            run('K2 engine side (site changed)', f'exec:{r}', lambda i: i.exec[i.attacker].update(site=other),
                check_absent=[f'exec:{r}', f'entry:{r}'])
            run('K2 independent side (attacker frames removed)', f'exec:{r}',
                lambda i: [i.frames.update({ps: []}) for ps, tm in i.team_of.items() if tm == i.attacker],
                check_absent=[f'exec:{r}', f'entry:{r}'])
        if f'entry:{r}' in base.ev:
            run('K3 engine side (entry_ms shifted +10 s)', f'entry:{r}',
                lambda i: i.exec[i.attacker].update(entry_ms=i.exec[i.attacker]['entry_ms'] + 10000),
                check_absent=[f'entry:{r}'])
            run('K3 independent side (entrant frames removed)', f'entry:{r}',
                lambda i: i.frames.update({next(ps for ps, e in i.eng.items() if e == base.ev[f'entry:{r}']['actors'][0]): []}),
                check_absent=[f'entry:{r}'])
        if f'plant:{r}' in base.ev:
            ps_site = rd.inp.plant_site
            run('K4 engine side (site enum changed)', f'plant:{r}', lambda i: setattr(i, 'plant_site', next(l for l in i.lanes if l != ps_site)),
                check_absent=[f'plant:{r}'])
            run('K4 independent side (replay plant 200 ms later)', f'plant:{r}', lambda i: setattr(i, 'plant_replay', i.plant_replay + 200),
                check_absent=[f'plant:{r}'])
        if f'defuse:{r}' in base.ev:
            run('K10 independent side (duplicate spikeDefused)', f'defuse:{r}', lambda i: setattr(i, 'spike', i.spike + [('spikeDefused', i.defuse_ms - 5)]),
                check_absent=[f'defuse:{r}'])
            run('K10 engine side (defuse 500 ms early)', f'defuse:{r}', lambda i: setattr(i, 'defuse_ms', i.defuse_ms - 500),
                check_absent=[f'defuse:{r}'])
        run('K11 engine side (result changed)', f'end:{r}',
            lambda i: setattr(i, 'result', 'time_expired' if result_key_engine(i.result) != 'time' else 'elimination'),
            check_absent=[f'end:{r}'])
        run('K11 independent side (result RPC 5 s off)', f'end:{r}', lambda i: setattr(i, 'result_ms', (i.result_ms or 0) + 5000),
            check_absent=[f'end:{r}'])
        for e in [e for e in base.ev.values() if e['kind'] == 'clutch'][:1]:
            run('K9 engine side (count +1)', e['id'], lambda i, _e=e: [k.update(victim_teammates_alive=k['victim_teammates_alive'] + 1)
                                                                      for k in i.kills if k['kill_id'] == _e['f']['kid']],
                check_absent=[e['id']])
            run('K9 independent side (a frame alive flag flipped)', e['id'], lambda i, _e=e: self._flip(i, _e['t']),
                check_absent=[e['id']])
            run('K9 independent side (all frames removed -> 0 witnesses must fail)', e['id'],
                lambda i: [i.frames.update({ps: []}) for ps in list(i.frames)],
                check_absent=[e['id']])
        for e in [e for e in base.ev.values() if e['kind'] == 'arrival'][:1]:
            run('K8 independent side (arrival frames removed)', e['id'],
                lambda i, _e=e: i.frames.update({next(ps for ps, x in i.eng.items() if x == _e['actors'][0]): []}),
                check_absent=[e['id']])
            run('K8 engine side (arrival is an anchor)', e['id'],
                lambda i, _e=e: i.retake[other_team(i.attacker)].update(anchor_players=[_e['actors'][0]]),
                check_absent=[e['id']])
        for e in [e for e in base.ev.values() if e['kind'] == 'left_early'][:1]:
            run('K7 engine side (attackers_seen +1)', e['id'],
                lambda i, _e=e: setattr(i, 'left', [tuple(list(x[:6]) + [x[6] + 1, x[7]]) if f'left:{x[1]}:{x[4]}' == _e['id'] else x for x in i.left]),
                check_absent=[e['id']])
            run('K7 independent side (tactical samples changed)', e['id'], lambda i, _e=e: self._tpos(i, _e),
                check_absent=[e['id']])
        # PP: mutate the DTO clock of the execute on the view's own DTO
        if f'exec:{r}' in base.ev and dto.get('exec'):
            run('PP DTO side (execute clock changed)', f'exec:{r}', None,
                dto_mut=lambda d: d['exec'].update(clock='9:99'),
                check_absent=[f'exec:{r}', f'entry:{r}'])

    @staticmethod
    def _tpos(i, e):
        """Independent side of K7: drop the attackers' tactical samples when the row counted some, otherwise add a
        contemporary sample of an attacker alive by Life in the target lane."""
        if e['f']['seen']:
            i.tpos = []
            return
        life = Life.of(i)
        ap = next(ps for ps, tm in sorted(i.team_of.items()) if tm == i.attacker and life.alive_ps(ps, e['t']))
        i.tpos = sorted(i.tpos + [(e['t'], ap, e['f']['to'])], key=lambda x: (x[1], x[0]))

    @staticmethod
    def _flip(i, t):
        for ps, fr in i.frames.items():
            for n, f in enumerate(fr):
                if t < f[0] <= t + STEP_MS + 20:
                    fr[n] = (f[0], f[1], f[2], f[3], not f[4])
                    return

    def finish(self, survey):
        print(f"C2 retakes: kept simulations {self.c2['kept_sim']}, text after the tactical record is removed "
              f"{self.c2['tactical_removed_text']}, text after the stream record is removed {self.c2['stream_removed_text']}")
        print(f"real-data fixtures: {sum(1 for ok, _ in self.F.rows if ok)} ok, {sum(1 for ok, _ in self.F.rows if not ok)} failed")
        survey['fixtures'] = self.F.rows


# ---- expected values for the browser (computed in Python, independent of the renderer) ---------------------------
def expect_view(rd, rp, R, vw, team):
    """Python expectation of the right pane at D-1, D, D+1, mid, t1, t1 + 1 s (and post_obj when an objective
    event occurs after D) and after a backward seek (stateless). Asserts players, spike, kills, highlights,
    links and spike pulses (M4). Uses animated_proto.interp and the replay kills, not the page code."""
    sim = vw['sim']
    D, t1 = sim['diverge'], sim['t1']
    kills = [k for k in rd.payload_kills]
    deaths = collections.defaultdict(list)
    for k in kills:
        deaths[k['victim']].append(k)
    fr = {ps: [(t, u, v, a, al) for t, u, v, a, al in rd.inp.frames.get(ps, [])] for ps in rd.inp.team_of}
    edits = {int(k): x for k, x in sim['edits'].items()}
    cast = {int(k): x for k, x in sim['cast'].items()}
    enemies = {int(k): x for k, x in sim['enemies'].items()}

    lm = []
    for idx in vw['sel']:
        m = dict(R['moments'][idx])
        hl_labels = (vw.get('hl') or {}).get(str(idx), m['a'])
        m['hl_ids'] = [rp.by_eng[x] for x in hl_labels if x in rp.by_eng]
        lnk = (vw.get('links') or {}).get(str(idx))
        if lnk:
            m['link_ids'] = [rp.by_eng[lnk[0]], rp.by_eng[lnk[1]], lnk[2]]
        lm.append(m)
    rm = []
    for m in vw['moments']:
        m2 = dict(m)
        m2['hl_ids'] = [rp.by_eng[x] for x in m.get('a', []) if x in rp.by_eng]
        if m.get('link'):
            m2['link_ids'] = [rp.by_eng[m['link'][0]], rp.by_eng[m['link'][1]], m['link'][2]]
        rm.append(m2)

    def pos(ps, t, cutoff=None):
        ds = [k['t'] for k in deaths[ps] if cutoff is None or k['t'] < cutoff]
        p = A.interp(fr[ps], t, ds)
        return None if p is None else [round(p[0], 6), round(p[1], 6)]

    def dead(ps, t, allowed, cutoff=None):
        """The last death at or before t (before cutoff when given) marks the player only if it is allowed."""
        ks = [k for k in deaths[ps] if k['t'] <= t and (cutoff is None or k['t'] < cutoff)]
        if not ks or not allowed(ks[-1]) or ks[-1]['vu'] is None:
            return None
        return [round(ks[-1]['vu'], 6), round(ks[-1]['vv'], 6)]

    def state(t):
        out = {}
        if t < D:
            for ps in fr:
                p = pos(ps, t)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, t, lambda k: True)) else ['none'])
            return out
        tc = min(t, t1)
        allowed = lambda k: k['t'] < D or k['id'] in sim['kills']  # noqa: E731
        for ps in fr:
            if ps in edits or ps in cast:
                tt = A.track_time(edits[ps], tc) if ps in edits else (min(tc, cast[ps]['until']) if cast[ps]['until'] is not None else tc)
                p = pos(ps, tt)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, tt, allowed)) else ['none'])
            elif rp.players[ps]['team'] == team:
                F = min(tc, sim['freeze'])
                p = pos(ps, F, cutoff=D)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, F, lambda k: True, cutoff=D)) else ['none'])
            else:
                m = enemies.get(ps)
                out[ps] = ['still', [round(m[0], 6), round(m[1], 6)]] if m else ['none']
        return out

    def spike(t):
        obj = sim['obj']
        if t < D:
            pl = rd.payload_round['plant']
            if pl is None or t < pl:
                return 'none'
            done = (rd.payload_round['defuse'] is not None and t >= rd.payload_round['defuse']) or \
                   (rd.payload_round['explode'] is not None and t >= rd.payload_round['explode'])
            return 'done' if done else 'planted'
        if obj['plant'] == 'before':
            return 'planted'
        if obj['plant'] == 'ref' and min(t, t1) >= obj['plant_t']:
            return 'ref'
        return 'none'

    def killset(t):
        if t < D:
            return sorted(k['id'] for k in kills if k['t'] <= t and t - k['t'] <= 1800 and k['ku'] is not None and k['vu'] is not None)
        tc = min(t, t1)
        return sorted(k['id'] for k in kills if k['t'] <= tc and tc - k['t'] <= 1800 and (k['t'] < D or k['id'] in sim['kills'])
                      and k['ku'] is not None and k['vu'] is not None)

    def active_right(t):
        tc = min(t, t1) if t >= D else t
        lst = [m for m in lm if m['t'] < D] + (rm if t >= D else [])
        am = None
        for m in lst:
            if m['t'] <= tc and (am is None or m['t'] >= am['t']):
                am = m
        return am, tc

    def snap(t):
        st = state(t)
        sp = spike(t)
        am, tc = active_right(t)
        fresh = am is not None and tc - am['t'] <= 2200
        hot = sorted(am['hl_ids']) if fresh else []
        lnk = None
        if fresh and am.get('link_ids'):
            a_id, b_id, lab = am['link_ids']
            if st.get(a_id, ['none'])[0] != 'none' and st.get(b_id, ['none'])[0] != 'none':
                lnk = [a_id, b_id, lab]
        spike_hl = bool(fresh and am.get('spike') and rd.payload_round['pu'] is not None and sp != 'none')
        return {'t': t, 'players': {str(k): x for k, x in st.items()}, 'spike': sp, 'kills': killset(t),
                'hot': hot, 'link': lnk, 'spike_hl': spike_hl}

    pts = {'D-1': D - 1, 'D': D, 'D+1': D + 1, 'mid': (D + t1) // 2, 't1': t1, 'tail': t1 + 1000}
    pl = rd.payload_round['plant']
    if pl is not None and pl >= D:
        pts['post_obj'] = min(vw['t1'], pl + 500)
    return {name: snap(t) for name, t in pts.items()}


def write_expect(survey):
    """Expected stops, anchor seek targets, and right-pane snapshots for the self-test, from the stored data."""
    exp = {}
    cases = ([(m, t, r, None, None) for _, m, t, r, _ in INDEX_CASES]
             + [(m, t, r, p, a) for _, m, t, r, p, a in LINK_CASES]
             + [(m, t, r, p, None) for m, t, r, p in EXTRA_SIM_CASES])
    for mid, team, r, p, a in cases:
        tdata = json.loads((OUT / 'data' / mid / f'{team}.json').read_text(encoding='utf-8'))
        R = next(x for x in tdata['rounds'] if x['r'] == r)
        vi = next((i for i, x in enumerate(R['views']) if x['p'] == p), 0) if p else 0
        vw = R['views'][vi]
        stops = sorted({R['moments'][i]['t'] for i in vw['sel']} | {m['t'] for m in vw['moments']})
        stops = [t for t in stops if vw['t0'] < t <= vw['t1']]
        if not stops or stops[-1] != vw['t1']:
            stops.append(vw['t1'])
        e = {'stops': stops, 'principle': vw['p'], 'state': vw['state']}
        if a:
            at = None
            for m in R['moments']:
                if m['id'] == a:
                    at = m['t']
                    break
                for comp in m.get('c') or ():
                    if comp[1] == a:
                        at = comp[2]
                        break
                if at is not None:
                    break
            if at is not None:
                e['anchor_seek'] = max(vw['t0'], min(vw['t1'], at - 2000))
        if vw.get('sim'):
            rp = S.Replay(mid, team)
            rd = RoundData(rp, r)
            pay = rd.payload()
            rd.payload_kills, rd.payload_round = pay['kills'], pay['round']
            e['snap'] = expect_view(rd, rp, R, vw, team)
        exp[f'{mid}|{team}|{r}|{p or ""}|{a or ""}'] = e
    (OUT / '_expect.json').write_text(json.dumps(exp, separators=(',', ':')), encoding='utf-8')


EXTRA_SIM_CASES = [('4a1fad2d', 'Blue', 17, None)]   # death 2.2 s before D, revived, edited (M4 death/revive)


# ---- TA-4b phase 2: independent expectations for the App's page --------------------------------------------------
# The App's browser test (app/tests/round-dual-replay.browser.js) compares what the page draws with these numbers.
# They are computed here, in Python, from the App's own command output only: the reader response (`round_replay`,
# <dump>/<mid8>/<team>.json) and the round's tracks (`replay_round`, <dump>/<mid8>/r<round from 1>.json, 0-based
# round_number inside). Nothing comes from the page's renderer, its stop list or its draw clock; the rules are the
# spec the prototype's self-test used (expect_view above, ROUND_REPLAY B.5 / B.6), with the replay interpolation of
# animated_proto.interp. Written with coordinates to ~/.vrf-coach/qa/TA-4b/expect/ (never into the repository).
APP_DUMP = S.HOME / 'qa' / 'TA-4b' / 'dump'
APP_EXPECT = S.HOME / 'qa' / 'TA-4b' / 'expect'
APP_SIM_CASES = [('4a1fad2d', 'Blue', 10), ('03a473ff', 'Blue', 13), ('03a473ff', 'Red', 8), ('03a473ff', 'Red', 24),
                 ('4a1fad2d', 'Blue', 17)]
APP_PAGE_CASES = [('1a35fead', 'Red', 13), ('03a473ff', 'Red', 14), ('03a473ff', 'Red', 10), ('1a35fead', 'Red', 3),
                  ('03a473ff', 'Red', 7), ('03a473ff', 'Red', 4), ('03a473ff', 'Red', 13)]
APP_SAMPLE_MS = 20
APP_KILL_FADE_MS = 1800        # a kill line fades over 1.8 s (visible while its age is in [0, 1.8 s))
APP_FRESH_MS = 2200            # a key moment stays highlighted 2.2 s


def app_stops(R, vw):
    """Autopause stops: the union of the left moments (sel) and the right moments (rm) in (t0, t1], and the end."""
    ts = sorted({R['moments'][i]['t'] for i in vw['sel']} | {m['t'] for m in vw.get('rm') or []})
    ts = [t for t in ts if vw['t0'] < t <= vw['t1']]
    if not ts or ts[-1] != vw['t1']:
        ts.append(vw['t1'])
    return ts


def app_expect_view(R, vw, team, rr):
    """The right pane of a simulation view from the response and the tracks: the state of every player every 20 ms
    from D to t1, and the snapshots at D-1, D, D+1, mid, t1, tail (and post_obj after a later plant)."""
    sim = vw['sim']
    D, t1 = sim['diverge'], sim['t1']
    by_eng = {f"{p['team']} {p['agent_en']}": p['player_state'] for p in rr['players']}
    team_of = {p['player_state']: p['team'] for p in rr['players']}
    fr = collections.defaultdict(list)
    for f in rr['frames']:
        fr[f['player_state']].append((f['t'], f['u'], f['v'], f['angle'], f['alive']))
    for ps in fr:
        fr[ps].sort(key=lambda x: x[0])
    kills = [{'t': k['t'], 'victim': k['victim'], 'vu': k['victim_u'], 'vv': k['victim_v'], 'ku': k['killer_u']}
             for k in rr['kills']]
    deaths = collections.defaultdict(list)
    for k in kills:
        deaths[k['victim']].append(k)
    # the whitelist (A.7 sim.kills ids) by time: the response names kills by "kill:<id>" moments and components
    kill_t = {}
    for m in R['moments']:
        for key, t in [(m['id'], m['t'])] + [(c[1], c[2]) for c in m.get('c') or []]:
            if key.startswith('kill:') and key[5:].isdigit():
                kill_t[int(key[5:])] = t
    white = {kill_t[i] for i in sim['kills'] if i in kill_t}
    rnd = rr['round']
    edits = {int(k): x for k, x in sim['edits'].items()}
    cast = {int(k): x for k, x in sim['cast'].items()}
    enemies = {int(k): x for k, x in sim['enemies'].items()}

    def pos(ps, t, cutoff=None):
        ds = [k['t'] for k in deaths[ps] if cutoff is None or k['t'] < cutoff]
        p = A.interp(fr.get(ps, []), t, ds)
        return None if p is None else [round(p[0], 6), round(p[1], 6)]

    def dead(ps, t, allowed, cutoff=None):
        ks = [k for k in deaths[ps] if k['t'] <= t and (cutoff is None or k['t'] < cutoff)]
        if not ks or not allowed(ks[-1]) or ks[-1]['vu'] is None or ks[-1]['vv'] is None:
            return None
        return [round(ks[-1]['vu'], 6), round(ks[-1]['vv'], 6)]

    def state(t):
        out = {}
        if t < D:
            for ps in team_of:
                p = pos(ps, t)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, t, lambda k: True)) else ['none'])
            return out
        tc = min(t, t1)
        allowed = lambda k: k['t'] < D or k['t'] in white  # noqa: E731
        for ps in team_of:
            if ps in edits or ps in cast:
                tt = A.track_time(edits[ps], tc) if ps in edits else (min(tc, cast[ps]['until']) if cast[ps]['until'] is not None else tc)
                p = pos(ps, tt)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, tt, allowed)) else ['none'])
            elif team_of[ps] == team:
                F = min(tc, sim['freeze'])
                p = pos(ps, F, cutoff=D)
                out[ps] = ['pos', p] if p else (['dead', d] if (d := dead(ps, F, lambda k: True, cutoff=D)) else ['none'])
            else:
                m = enemies.get(ps)
                out[ps] = ['still', [round(m[0], 6), round(m[1], 6)]] if m else ['none']
        return out

    def spike(t):
        obj = sim['obj']
        if t < D:
            pl = rnd['plant_ms']
            if pl is None or t < pl:
                return 'none'
            done = (rnd['defuse_ms'] is not None and t >= rnd['defuse_ms']) or (rnd['explode_ms'] is not None and t >= rnd['explode_ms'])
            return 'done' if done else 'planted'
        if obj['plant'] == 'before':
            return 'planted'
        if obj['plant'] == 'ref' and obj['plant_t'] is not None and min(t, t1) >= obj['plant_t']:
            return 'ref'
        return 'none'

    def killset(t):
        tc = min(t, t1) if t >= D else t
        return sorted([k['t'], k['victim']] for k in kills
                      if 0 <= tc - k['t'] < APP_KILL_FADE_MS and k['ku'] is not None and k['vu'] is not None
                      and (t < D or k['t'] < D or k['t'] in white))

    lm = []
    for idx in vw['sel']:
        m = R['moments'][idx]
        hl = (vw.get('hl') or {}).get(str(idx), m.get('a') or [])
        lnk = (vw.get('links') or {}).get(str(idx))
        lm.append({'t': m['t'], 'hl': [by_eng[x] for x in hl if x in by_eng], 'spike': bool(m.get('sp')),
                   'link': [by_eng.get(lnk[0]), by_eng.get(lnk[1]), lnk[2]] if lnk else None})
    rm = [{'t': m['t'], 'hl': [by_eng[x] for x in m.get('a') or [] if x in by_eng], 'spike': bool(m.get('spike')),
           'link': [by_eng.get(m['link'][0]), by_eng.get(m['link'][1]), m['link'][2]] if m.get('link') else None}
          for m in vw.get('rm') or []]

    def snap(t):
        st = state(t)
        sp = spike(t)
        tc = min(t, t1) if t >= D else t
        am = None
        for m in [m for m in lm if m['t'] < D] + (rm if t >= D else []):
            if m['t'] <= tc and (am is None or m['t'] >= am['t']):
                am = m
        fresh = am is not None and tc - am['t'] <= APP_FRESH_MS
        lnk = None
        if fresh and am['link'] and None not in am['link'][:2]:
            a_id, b_id, lab = am['link']
            if st.get(a_id, ['none'])[0] != 'none' and st.get(b_id, ['none'])[0] != 'none':
                lnk = [a_id, b_id, lab]
        return {'t': t, 'players': {str(k): x for k, x in st.items()}, 'spike': sp, 'kills': killset(t),
                'hot': sorted(am['hl']) if fresh else [], 'link': lnk,
                'spike_hl': bool(fresh and am['spike'] and rnd['plant_u'] is not None and sp != 'none')}

    pts = {'D-1': D - 1, 'D': D, 'D+1': D + 1, 'mid': (D + t1) // 2, 't1': t1, 'tail': min(vw['t1'], t1 + 1000)}
    if rnd['plant_ms'] is not None and rnd['plant_ms'] >= D:
        pts['post_obj'] = min(vw['t1'], rnd['plant_ms'] + 500)
    series = []
    t = D
    while t <= t1:
        series.append([t, {str(k): x for k, x in state(t).items()}])
        t += APP_SAMPLE_MS
    return {'D': D, 't1': t1, 'edited': sorted(int(k) for k in list(edits) + list(cast)),
            'enemies': {str(k): [round(m[0], 6), round(m[1], 6)] for k, m in enemies.items()},
            'white': sorted(white), 'x_multiplier': (rr.get('minimap') or {}).get('x_multiplier'),
            'snap': {name: snap(t) for name, t in pts.items()}, 'series': series}


def app_expect(dump=APP_DUMP, out=APP_EXPECT):
    """Write <out>/<mid8>-<team>-<r>-<p>.json for the simulation and page cases (stops, anchor seeks, sim)."""
    dump, out = Path(dump), Path(out)
    out.mkdir(parents=True, exist_ok=True)
    index = {}
    for mid, team, r in APP_SIM_CASES + APP_PAGE_CASES:
        tdata = json.loads((dump / mid / f'{team}.json').read_text(encoding='utf-8'))
        R = next(x for x in tdata['rounds'] if x['r'] == r)
        views = R['views'] if mid != '03a473ff' or (team, r) != ('Blue', 13) else R['views']
        for vw in views:
            if (mid, team, r) in APP_SIM_CASES and vw['st'] != 'sim':
                continue
            if (mid, team, r) in APP_PAGE_CASES and vw is not R['views'][0]:
                continue
            e = {'mid': mid, 'team': team, 'r': r, 'p': vw['p'], 'st': vw['st'], 't0': vw['t0'], 't1': vw['t1'],
                 'stops': app_stops(R, vw), 'default': vw is R['views'][0]}
            if vw.get('sim') and not vw.get('fb'):
                rr = json.loads((dump / mid / f'r{r}.json').read_text(encoding='utf-8'))
                assert rr['round']['round_number'] == r - 1, (mid, r, rr['round']['round_number'])
                e['sim'] = app_expect_view(R, vw, team, rr)
            name = f"{mid}-{team}-{r}-{vw['p'] or 'none'}.json"
            (out / name).write_text(json.dumps(e, separators=(',', ':')), encoding='utf-8')
            index[name] = {k: e[k] for k in ('mid', 'team', 'r', 'p', 'st', 'default')} | {'sim': 'sim' in e, 'stops': len(e['stops'])}
    (out / 'index.json').write_text(json.dumps(index, indent=1), encoding='utf-8')
    # the browser test reads these through the dump server (app/tests/round_review_server.py serves <dump>/_expect)
    # and saves its screenshots next to them (local paths only, outside the repository)
    shots = out.parent / 'phase2' / 'shots'
    shots.mkdir(parents=True, exist_ok=True)
    (out / 'config.json').write_text(json.dumps({'shots': str(shots)}), encoding='utf-8')
    link = dump / '_expect'
    if not link.exists():
        link.symlink_to(out, target_is_directory=True)
    print(f'wrote {len(index)} expectations to {out}')
    for k, v in index.items():
        print(f"  {k}: {v['st']}{' (sim series)' if v['sim'] else ''}, {v['stops']} stops")
    return index


# ---- visible changes against the signed-off site -------------------------------------------------------------------
def visible_changes():
    """Compare the signed-off site data (copied before this round) with the new build, default view by default view,
    and classify every change by the ruling that causes it."""
    before = FIX_QA / 'before-site'
    out = collections.Counter()
    detail = collections.defaultdict(list)
    rows = collections.Counter()      # proof-table rows and labels added / removed (row name | what it does not prove)
    strip = lambda s: re.sub(r'⟦[^⟧]+⟧', '⟦⟧', re.sub(r'^\s*(?:\d+:\d{2}|\+\d+\.\d)(\s*秒)?\s*', '', s or ''))  # noqa: E731
    TERM = ('defuse', 'explode')
    for mid in MATCHES:
        for team in ('Red', 'Blue'):
            old = json.loads((before / mid / f'{team}.json').read_text(encoding='utf-8'))
            new = json.loads((OUT / 'data' / mid / f'{team}.json').read_text(encoding='utf-8'))
            om = {x['r']: x for x in old['rounds']}
            for R in new['rounds']:
                o = om[R['r']]
                v0 = R['views'][0]
                tag = f"{mid} {team} R{R['r']}"
                out['views compared'] += 1
                if (o['right']['state'], o['right'].get('principle')) != (v0['state'], v0['p']):
                    out['H2/H4 pane state or principle changed'] += 1
                    detail['pane'].append(f"{tag}: {o['right']['state']}/{o['right'].get('principle')} -> {v0['state']}/{v0['p']}")
                nm = [R['moments'][i] for i in v0['sel']]
                ok_ = collections.defaultdict(list)
                for m in o['moments']:
                    ok_[m['t']].append(m['kind'])
                nk_ = collections.defaultdict(list)
                RENAME = {'arrival_n': 'arrival', 'kill_exec': 'kill', 'death_trade': 'death'}   # same moment, new kind name
                for m in nm:
                    nk_[m['t']].append(RENAME.get(m['kind'], m['kind']))
                o_end = [m for m in o['moments'] if m['kind'] in ('end',) + TERM]
                n_end = [m for m in nm if m['kind'] == 'end']
                handled_t = set()
                if n_end and (len(o_end) > 1 or (o_end and o_end[0]['t'] != n_end[0]['t'])):
                    out['M1 compound end (end at the defuse / detonation time, one line)'] += 1
                    handled_t |= {m['t'] for m in o_end} | {n_end[0]['t']}
                if o_end and not n_end:
                    out['K11 end rejected (source check failed)'] += 1
                    detail['end_rejected'].append(tag)
                    handled_t |= {m['t'] for m in o_end}
                added = [(t, k) for t, ks in nk_.items() for k in ks if t not in handled_t and k not in ok_.get(t, [])
                         and not (k == 'untraded3' and 'untraded' in ok_.get(t, []))]
                removed = [(t, k) for t, ks in ok_.items() for k in ks if t not in handled_t and k not in nk_.get(t, [])
                           and not (k == 'untraded' and 'untraded3' in nk_.get(t, []))
                           and not (k == 'untraded' and 'first_blood' in nk_.get(t, []))]
                folded = [t for t, ks in ok_.items() if 'untraded' in ks and 'first_blood' in nk_.get(t, []) and 'untraded' not in nk_.get(t, [])]
                if folded:
                    out['M1 one identity: first death and first untraded death are one line'] += 1
                for t, k in added:
                    key = ('M2 clutch restored by the alive-at-event projection' if k == 'clutch' else
                           'M1 reserved moment (first blood / plant) now always shown' if k in ('plant', 'first_blood') else
                           'M1 cap: moment now shown')
                    out[key] += 1
                for t, k in removed:
                    out['M1 cap / H2 registry: moment no longer shown'] += 1
                if added or removed:
                    out['views whose left list changed'] += 1
                    detail['moments'].append(f"{tag}: +{[k for _, k in sorted(added)]} -{[k for _, k in sorted(removed)]}")
                old_text = {m['t']: strip(m['text']) for m in o['moments']}
                for m in nm:
                    if m['t'] in old_text and old_text[m['t']] != strip(m['text']):
                        out['M3 moment line reworded'] += 1
                if o['summary'] != R['summary']:
                    out['M3 summary reworded'] += 1
                if (o['right'].get('what'), o['right'].get('fix')) != (v0['what'], v0['fix']):
                    out['M3/H3 pane what/fix reworded'] += 1
                if [strip(m['text']) for m in o['right']['moments']] != [strip(m['text']) for m in v0['moments']]:
                    out['M3/H3 right-pane line reworded'] += 1
                op = {tuple(x) for x in o['right'].get('proof') or []}
                np_ = {tuple(x) for x in v0.get('proof') or []}
                if op != np_:
                    out['M3/H3/H4 proof table changed (rows listed below)'] += 1
                    for x in op - np_:
                        rows[f'- {x[0]} | {x[2]}'] += 1
                    for x in np_ - op:
                        rows[f'+ {x[0]} | {x[2]}'] += 1
                if o['right'].get('label') != v0.get('label'):
                    out['M3 pane label reworded (star only where it is drawn)'] += 1
                    rows[f"label: {o['right'].get('label')} -> {v0.get('label')}"] += 1
                if len(o['right']['moments']) != len(v0['moments']):
                    out['right-pane line count changed'] += 1
                    detail['right_count'].append(f"{tag}: {len(o['right']['moments'])} -> {len(v0['moments'])}")
                if len(R['views']) > 1:
                    out['H5 "这回合还有" rows that now carry a switch button'] += len(R['views']) - 1
                sim = v0.get('sim')
                if sim:
                    obj = sim['obj']
                    if obj['plant'] is None and obj['plant_t'] is not None and sim['diverge'] < obj['plant_t'] <= sim['t1']:
                        out['H4 simulated side no longer shows a plant after the fork'] += 1
                    if obj['plant'] == 'ref':
                        out['H4 dashed plant reference drawn'] += 1
                    if any(e[2] is not None for e in sim['enemies'].values()):
                        out['H3 enemy markers labelled with their snapshot time'] += 1
                    rnd = json.loads((OUT / 'data' / mid / f"r{R['r']}.json").read_text(encoding='utf-8'))['round']
                    if any(rnd[k] is not None and sim['diverge'] <= rnd[k] <= sim['t1'] for k in ('defuse', 'explode')):
                        out['H4 simulated side no longer fades the spike at a defuse / detonation'] += 1
    detail['proof_rows'] = [f'{n} x {k}' for k, n in sorted(rows.items(), key=lambda kv: (-kv[1], kv[0]))]
    res = {'counts': dict(out), 'detail': {k: v for k, v in detail.items()}}
    (FIX_QA / 'visible_changes.json').write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding='utf-8')
    print('visible changes on the two prototype matches (82 default views):')
    for k, v in out.items():
        print(f'   {k}: {v}')
    for k, v in detail.items():
        for line in v:
            print(f'   {k}: {line}')
    return res


# ---- serving and browser checks ---------------------------------------------------------------------------------
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class DeepHTTPServer(http.server.ThreadingHTTPServer):
    request_queue_size = 128
    allow_reuse_address = True


@contextlib.contextmanager
def server(port=0):
    handler = partial(Quiet, directory=str(OUT))
    httpd = DeepHTTPServer(('127.0.0.1', port), handler)
    th = threading.Thread(target=httpd.serve_forever, daemon=True)
    th.start()
    try:
        yield f'http://127.0.0.1:{httpd.server_address[1]}'
    finally:
        httpd.shutdown()


SHIM = ('<script>window.__selftestMode = true; window.__errs = [];'
        'addEventListener("error", (e) => window.__errs.push(String(e.message)));'
        'addEventListener("unhandledrejection", (e) => window.__errs.push(String(e.reason)));'
        'window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);</script>')

SELFTEST_JS = r"""
<script>
window.__selftestRun = async () => {
  const P = window.__proto, out = {}, sleep = (n) => new Promise((r) => setTimeout(r, n));
  await P.ready();
  const q = new URLSearchParams(location.search);
  out.start = P.state();
  out.overflow = document.documentElement.scrollWidth - innerWidth; out.innerWidth = innerWidth;
  out.right = P.rightState();
  out.rpill = document.getElementById('rpill')?.textContent?.trim() || '';
  if (q.get('mode') === 'full') {
    P.setAutoPause(true); P.seek(P.state().t0); P.setSpeed(4);
    const n = P.stops().length, stops = [], sync = [];
    for (let i = 0; i < n + 3; i++) {
      P.play(); let w = 0; await sleep(16);
      while (P.state().playing && w < 60000) { await sleep(16); w++; }
      const s = P.state(); stops.push(s.T); sync.push(s.leftT === s.T && s.rightT === s.T); if (s.T >= s.t1) break;
    }
    out.stops = stops; out.sync = sync.every(Boolean);
    P.setAutoPause(false); P.seek(P.state().t0); P.play(); let w = 0; await sleep(16);
    let pauses = 0, was = true;
    while (P.state().T < P.state().t1 && w < 80000) { await sleep(16); w++; const p = P.state().playing; if (was && !p && P.state().T < P.state().t1) pauses++; was = p; }
    out.noAutoPauses = pauses; out.noAutoEnd = P.state().T;
    const sc = document.getElementById('scrub'), mid = Math.round((P.state().t0 + P.state().t1) / 2);
    sc.value = String(mid); sc.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(40);
    out.scrub = { mid, T: P.state().T, left: P.state().leftT, right: P.state().rightT };
    out.clicks = [];
    for (const b of document.querySelectorAll('.mlist button[data-t]')) { b.click(); await sleep(30); out.clicks.push([Number(b.dataset.t), P.state().T, P.state().leftT, P.state().rightT]); }
    P.seek(P.state().t0); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    out.keyNext = [P.state().T, P.state().leftT, P.state().rightT];
    out.own = P.checkOwnTracks();
    out.icons = await P.iconAudit();
    const snap = P.simWindow();
    if (snap) {
      out.snap = {};
      for (const [name, t] of Object.entries(snap)) out.snap[name] = P.rightSnapshot(t);
      P.seek(snap.tail); P.seek(snap['D-1']); out.backward = P.rightSnapshot(P.state().T);
    }
    if (q.get('switch') === '1') {
      const before = P.state().team, other = before === 'Red' ? 'Blue' : 'Red';
      P.seek(P.state().t0 + 2000); P.play();
      const tBefore = P.state().T;
      P.setFetchDelay(400); P.switchTeam(other);
      const pausedOnReq = !P.state().playing;
      await sleep(80);
      const tPending = P.state().T;
      P.setFetchDelay(0); P.switchTeam(before);
      await sleep(1200);
      out.switch = { want: before, team: P.state().team, rowsTeam: P.rowsTeam(), stale: P.staleDropped(),
                     pausedOnReq, stayedStill: tPending === tBefore, afterT: P.state().T, afterT0: P.state().t0 };
    }
    if (q.get('views') === '1') {
      const vs = P.views(); out.viewSwitch = [];
      const targetT = Math.min(P.state().t1, P.state().t0 + 5500);
      P.seek(targetT); P.play();
      for (const p of vs) {
        const beforeT = P.state().T;
        P.selectView(p); await sleep(30);
        out.viewSwitch.push([p, P.rightState().principle, beforeT, P.state().T, P.state().playing]);
      }
    }
  }
  out.pulses = P.pulseSample();
  out.noReplayNote = document.getElementById('noreplay')?.hidden === false ? document.getElementById('noreplay').textContent : '';
  out.cardText = document.getElementById('cardR')?.hidden === false ? document.getElementById('cardR').textContent.trim() : '';
  out.readCard = document.getElementById('readcard')?.hidden === false ? document.getElementById('readcard').textContent.trim() : '';
  out.staticSvg = !!document.querySelector('#cardR .static svg');
  out.errs = window.__errs.slice();
  return out;
};
(async () => {
  let out;
  try { out = await window.__selftestRun(); } catch (e) { out = { crash: String(e), errs: window.__errs.slice() }; }
  const pre = document.createElement('pre'); pre.id = 'selftest'; pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
  if (parent !== window) parent.postMessage({ selftest: out }, '*');
  window.__proto && window.__proto.stopLoop();
})();
</script>
"""

FRAME_HTML = ('<!doctype html><html><head><meta charset="utf-8"><style>body{{margin:0}}iframe{{border:0;display:block}}</style>'
              '</head><body><iframe src="{src}" width="{w}" height="{h}"></iframe><script>addEventListener("message",e=>{{'
              'const p=document.createElement("pre");p.id="selftest";p.textContent=JSON.stringify(e.data.selftest);'
              'document.body.appendChild(p)}})</script></body></html>')


def chrome(args):
    import layout_audit
    return layout_audit._chrome(args)


HARNESS = {'recovered': [], 'app_failures': [], 'mutation_failures': []}


def run_page(base, query, extra=(), width=1280, height=1000, attempts=4):
    """Load replay.html with the self-test. A dump without a result is a harness race only when the page reported
    no error and never reached the ready phase (headless Chrome spent its virtual-time budget on a pending fetch);
    that is retried and logged as a harness recovery. A page error is an application failure: no retry."""
    for i in range(attempts):
        res, dom = _run_page_once(base, query, extra, width, height)
        if res is not None:
            if i:
                HARNESS['recovered'].append((query, i + 1))
            return res
        errs = re.search(r'<pre id="__errors">(.*?)</pre>', dom or '', re.S)
        phase = re.search(r'data-phase="(\w+)"', dom or '')
        if (errs and errs.group(1).strip()) or (phase and phase.group(1) == 'ready'):
            # a page broken on purpose by a negative mutation is expected to fail; it is not an application failure
            HARNESS['mutation_failures' if '__mut=' in query else 'app_failures'].append(
                (query, (errs.group(1)[:200] if errs else 'ready without a result')))
            return None
    HARNESS['app_failures'].append((query, 'never ready'))
    return None


def _run_page_once(base, query, extra, width, height):
    test = OUT / '_selftest.html'
    html = (OUT / 'replay.html').read_text(encoding='utf-8').replace('<head>', '<head>' + SHIM, 1)
    test.write_text(html.replace('</body>', SELFTEST_JS + '</body>', 1), encoding='utf-8')
    url = f'{base}/_selftest.html?{query}'
    with tempfile.TemporaryDirectory() as td:
        win = width
        if width < 600:
            frame = OUT / '_frame.html'
            frame.write_text(FRAME_HTML.format(src=url, w=width, h=height), encoding='utf-8')
            url, win = f'{base}/_frame.html', 800
        r = chrome([f'--user-data-dir={td}', f'--window-size={win},{height}', '--virtual-time-budget=400000', *extra,
                    '--dump-dom', url])
    m = re.search(r'<pre id="selftest">(.*?)</pre>', r.stdout, re.S)
    if not m:
        return None, r.stdout
    return json.loads(m.group(1).replace('&quot;', '"').replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>')), r.stdout


def near(a, b, tol=1e-5):
    if a == b:
        return True
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return all(near(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return abs(a - b) <= tol
    return False


def snap_equal(got, want):
    bad = []
    if got['spike'] != want['spike']:
        bad.append(f"spike {got['spike']} != {want['spike']}")
    if sorted(got['kills']) != sorted(want['kills']):
        bad.append(f"kills {got['kills']} != {want['kills']}")
    if sorted(got.get('hot', [])) != sorted(want.get('hot', [])):
        bad.append(f"hot {got.get('hot')} != {want.get('hot')}")
    if got.get('link') != want.get('link'):
        bad.append(f"link {got.get('link')} != {want.get('link')}")
    if bool(got.get('spike_hl')) != bool(want.get('spike_hl')):
        bad.append(f"spike_hl {got.get('spike_hl')} != {want.get('spike_hl')}")
    for ps, w in want['players'].items():
        g = got['players'].get(ps, ['none'])
        if g[0] != w[0] or (len(w) > 1 and not near(g[1], w[1])):
            bad.append(f'player {ps}: {g} != {w}')
    return bad


def selftest():
    fails = []
    exp = json.loads((OUT / '_expect.json').read_text(encoding='utf-8'))

    def expect(ok, what):
        print(f"   {'ok  ' if ok else 'FAIL'} {what}")
        if not ok:
            fails.append(what)

    cases = ([(m, t, r, None, None) for _, m, t, r, _ in INDEX_CASES]
             + [(m, t, r, p, a) for _, m, t, r, p, a in LINK_CASES]
             + [(m, t, r, p, None) for m, t, r, p in EXTRA_SIM_CASES])
    with server() as base:
        for mid, team, r, p, a in cases:
            q = f'm={mid}&team={team}&r={r}' + (f'&p={p}' if p else '') + (f'&a={a}' if a else '')
            e = exp[f'{mid}|{team}|{r}|{p or ""}|{a or ""}']
            print(f'== {mid} {team} R{r}' + (f' p={p}' if p else '') + (f' a={a}' if a else ''))
            res = run_page(base, q + '&mode=full&views=1' + ('&switch=1' if (mid, team, r) == ('03a473ff', 'Red', 8) else ''))
            expect(res is not None and not res.get('crash') and not res.get('errs'), f"page ran the self-test without errors {res and (res.get('crash') or res.get('errs'))}")
            if not res or res.get('crash'):
                continue
            expect(res['right']['principle'] == e['principle'] and res['right']['state'] == e['state'],
                   f"right pane principle {res['right']['principle']} / {res['right']['state']} (expected {e['principle']} / {e['state']})")
            if 'anchor_seek' in e:
                expect(res['start']['T'] == e['anchor_seek'],
                       f"H5 5-field link anchor {a} sought to {res['start']['T']} (expected {e['anchor_seek']})")
            expect(res['stops'] == e['stops'], f"auto-pause stops = the expected stops computed from the stored moments ({len(e['stops'])})")
            expect(res['sync'], 'both panes drew the same clock at every stop')
            expect(res['noAutoPauses'] == 0 and res['noAutoEnd'] >= res['start']['t1'], 'auto-pause off: one run to the end')
            s = res['scrub']
            expect(abs(s['T'] - s['mid']) <= 10 and s['left'] == s['T'] and s['right'] == s['T'], f"scrubber seeks both panes ({s['T'] - s['mid']} ms)")
            expect(all(c[0] == c[1] == c[2] == c[3] for c in res['clicks']) and res['clicks'],
                   f"clicking each of {len(res['clicks'])} listed moments seeks both panes")
            nxt = next((t for t in e['stops'] if t > res['start']['t0'] + 1), None)
            expect(res['keyNext'] == [nxt, nxt, nxt], 'arrow key jumps both panes to the next expected stop')
            ic = res['icons']
            expect(ic['fallbackWithAsset'] == 0 and not ic.get('assetFailures') and ic['iconDraws'] > 0,
                   f"real agent icons: {ic['iconDraws']} draws, {ic['fallbackWithAsset']} letter fallbacks, failures={ic.get('assetFailures')}")
            if e.get('snap'):
                o = res['own']
                expect(o and o['maxOffTrackMeters'] <= 0.01 and o['enemyMoves'] == 0 and o['badKills'] == 0 and o['missingEdited'] == 0,
                       f"simulation: {o and o['samples']} samples, max {o and o['maxOffTrackMeters']:.2e} m off track, "
                       f"{o and o['enemyMoves']} enemy moves, {o and o['badKills']} leaked kills, {o and o['missingEdited']} edited actor gaps")
                for name, want in e['snap'].items():
                    bad = snap_equal(res['snap'][name], want)
                    expect(not bad, f'right pane at {name} equals the Python expectation {bad[:2]}')
                bad = snap_equal(res['backward'], e['snap']['D-1'])
                expect(not bad, f'backward seek (tail -> D-1) re-evaluates without state {bad[:2]}')
            if res.get('switch'):
                sw = res['switch']
                expect(sw['team'] == sw['want'] == sw['rowsTeam'] and sw['stale'] >= 1 and sw['pausedOnReq'] and sw['stayedStill'],
                       f"rapid perspective switch pauses on request & is atomic: team {sw['team']}, rows {sw['rowsTeam']}, "
                       f"stale {sw['stale']}, pausedOnReq={sw['pausedOnReq']}, stayedStill={sw['stayedStill']}")
            if res.get('viewSwitch'):
                ok_vs = all(a2 == b2 and t_in == t_out and not pl for a2, b2, t_in, t_out, pl in res['viewSwitch'])
                expect(ok_vs, f"H5/M4 in-round principle switch keeps clock & pauses ({len(res['viewSwitch'])} views)")
            nr = run_page(base, q + '&noreplay=1')
            expect(nr is not None and bool(nr['noReplayNote']) and nr['start']['animated'] is False and bool(nr['cardText'])
                   and '左边照常看实际回放' not in nr['cardText'],
                   "?noreplay=1: no animation, one line why, a non-empty card that does not promise a left replay")
            rm = run_page(base, q, ['--force-prefers-reduced-motion'])
            if 'anchor_seek' not in e:
                first = rm and (rm['start']['stops'] or [None])[0]
                expect(rm is not None and rm['start']['playing'] is False and rm['start']['T'] == first and len(set(rm['pulses'])) == 1,
                       f"reduced motion: starts paused on the first stop, pulse constant ({rm and sorted(set(rm['pulses']))[:3]})")
            else:
                expect(rm is not None and rm['start']['playing'] is False and len(set(rm['pulses'])) == 1,
                       f"reduced motion (anchor link): starts paused, pulse constant")
            ph = run_page(base, q, width=375, height=1400)
            expect(ph is not None and ph['innerWidth'] == 375 and ph['overflow'] <= 0, f"phone 375: no horizontal scroll ({ph and ph['overflow']})")
        # H1 real read states (real response shapes, no ?read= shortcut)
        print('== H1 real read states (real response shapes)')
        for label, rq in (('missing team (404)', 'm=_read/missing_team&team=Red&r=1'),
                          ('missing requested round (r=99, never R1)', 'm=03a473ff&team=Red&r=99'),
                          ('old version (v=1)', 'm=_read/old_v1&team=Red&r=1'),
                          ('old version (v=2, the round-7 shape; C1)', 'm=_read/old_v2&team=Red&r=1'),
                          ('unsupported map (supported=false)', 'm=_read/unsupported&team=Red&r=1')):
            rr = run_page(base, rq)
            expect(rr is not None and len(rr['readCard']) > 10 and rr['start']['animated'] is False and not rr.get('errs'),
                   f'H1 real read state {label}: explicit card, no replay, 0 errors')
        # round 8 (H1): the assembler-only response with the replay tracks withheld -> static fallback + one-line notice
        mid_nt, team_nt, r_nt = NOTRACKS
        nt = run_page(base, f'm=_read/notracks&team={team_nt}&r={r_nt}')
        expect(nt is not None and not nt.get('crash') and not nt.get('errs') and nt['start']['animated'] is False
               and bool(nt['noReplayNote']) and nt['staticSvg'] and bool(nt['cardText']),
               f"H1 tracks withheld ({mid_nt} {team_nt} R{r_nt}, assembler only): static fallback {nt and nt['staticSvg']}, "
               f"notice {nt and nt['noReplayNote']!r}, errors {nt and (nt.get('crash') or nt.get('errs'))}")
        na = run_page(base, 'm=_read/not_assessed&team=Red&r=1')
        expect(na is not None and '没有评估' in na['cardText'] and na['rpill'] != '没有要改的' and not na.get('errs'),
               f"H1 real not_assessed view: title shown, pill is {na and na['rpill']!r} (not '没有要改的')")
        # negative mutations: the harness must catch each one
        print('== negative mutations (each must be caught)')
        # leakkill needs a kill inside [D, t1] that is not allow-listed (03a473ff Blue R13);
        # spikeleak needs a plant after D (03a473ff Red R24 post_obj snapshot)
        target = {'leakkill': ('03a473ff', 'Blue', 13), 'spikeleak': ('03a473ff', 'Red', 24)}
        for mut, check in (('dropstop', 'stops'), ('noactor', 'own'), ('leakkill', 'own'), ('moveenemy', 'own'), ('throw', 'errs'),
                           ('spikeleak', 'snap')):
            mid, team, r = target.get(mut, ('4a1fad2d', 'Blue', 10))
            e = exp[f'{mid}|{team}|{r}||']
            res = run_page(base, f'm={mid}&team={team}&r={r}&mode=full&__mut={mut}')
            caught = res is None or bool(res.get('errs')) or bool(res.get('crash'))
            if res and not caught:
                o = res.get('own') or {}
                if check == 'stops':
                    caught = res['stops'] != e['stops']
                elif check == 'own':
                    caught = not (o.get('maxOffTrackMeters', 1) <= 0.01 and o.get('enemyMoves', 1) == 0 and o.get('badKills', 1) == 0
                                  and o.get('missingEdited', 1) == 0) or any(snap_equal(res['snap'][n], e['snap'][n]) for n in e['snap'])
                elif check == 'snap':
                    caught = any(snap_equal(res['snap'][n], e['snap'][n]) for n in e['snap'])
            expect(caught, f'mutation {mut} is caught')
    for f in ('_selftest.html', '_frame.html'):
        (OUT / f).unlink(missing_ok=True)
    print(f"harness recoveries (no result, no page error, never ready): {len(HARNESS['recovered'])}"
          + ''.join(f'\n   {q} ({n} attempts)' for q, n in HARNESS['recovered']))
    print(f"application failures: {len(HARNESS['app_failures'])}" + ''.join(f'\n   {q}: {w}' for q, w in HARNESS['app_failures']))
    print(f"pages broken on purpose by a mutation (expected): {len(HARNESS['mutation_failures'])}"
          + ''.join(f'\n   {q}: {w}' for q, w in HARNESS['mutation_failures']))
    print('self-test failures:', len(fails))
    (OUT / 'selftest.log').write_text('\n'.join(fails) or 'ok', encoding='utf-8')
    return len(fails)


SHOTS = [('4a1fad2d', 'Blue', 10, 'dark', 1280, 'sim'), ('4a1fad2d', 'Blue', 10, 'light', 1280, 'sim'),
         ('03a473ff', 'Blue', 13, 'dark', 1280, 'sim'), ('03a473ff', 'Red', 10, 'dark', 1280, 'cue'),
         ('03a473ff', 'Red', 7, 'light', 1280, 'cue'), ('03a473ff', 'Red', 4, 'dark', 1280, 'text'),
         ('03a473ff', 'Red', 13, 'dark', 1280, 'none'), ('4a1fad2d', 'Blue', 10, 'dark', 375, 'sim'),
         ('03a473ff', 'Red', 8, 'dark', 1280, 'sim'), ('03a473ff', 'Red', 24, 'dark', 1280, 'sim')]


def shots():
    shot_dir = OUT / 'shots'
    shot_dir.mkdir(exist_ok=True)
    with server() as base:
        for mid, team, r, theme, w, tag in SHOTS:
            q = f'm={mid}&team={team}&r={r}&theme={theme}&at=fix'
            target = shot_dir / f'{mid}.{team}.R{r}.{tag}.{theme}.{"phone" if w < 600 else "desktop"}.png'
            if w < 600:
                frame = OUT / '_frame.html'
                frame.write_text(FRAME_HTML.format(src=f'{base}/replay.html?{q}', w=w, h=2200), encoding='utf-8')
                chrome([f'--window-size={w + 10},2200', '--virtual-time-budget=6000', f'--screenshot={target}', f'{base}/_frame.html'])
            else:
                chrome([f'--window-size={w},1500', '--virtual-time-budget=6000', f'--screenshot={target}', f'{base}/replay.html?{q}'])
            print('  ', target.name, target.exists())
    (OUT / '_frame.html').unlink(missing_ok=True)


def serve():
    with socket.socket() as s:
        busy = s.connect_ex(('127.0.0.1', PORT)) == 0
    if busy:
        print(f'port {PORT} busy: open http://127.0.0.1:{PORT}/index.html')
        return
    print(f'serving {OUT} at http://127.0.0.1:{PORT}/index.html (Ctrl+C to stop)')
    subprocess.run([sys.executable, '-m', 'http.server', str(PORT), '--bind', '127.0.0.1', '--directory', str(OUT)])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--serve', action='store_true')
    ap.add_argument('--selftest', action='store_true')
    ap.add_argument('--shots', action='store_true')
    ap.add_argument('--no-build', action='store_true')
    ap.add_argument('--survey', action='store_true', help='all matches in the request cache, no site')
    ap.add_argument('--fixtures', action='store_true', help='synthetic fixtures only')
    ap.add_argument('--diff', action='store_true', help='visible changes against the signed-off site copy')
    ap.add_argument('--write-goldens', action='store_true', help='with --survey: rewrite tests/golden/team_round_replay')
    ap.add_argument('--app-expect', action='store_true', help='TA-4b: expectations for the App page from its dumps')
    args = ap.parse_args()
    if args.app_expect:
        app_expect()
        return
    global WRITE_GOLDENS
    WRITE_GOLDENS = args.write_goldens
    if args.fixtures:
        F = synthetic_fixtures()
        sys.exit(1 if any(not ok for ok, _ in F.rows) else 0)
    if args.survey:
        F = synthetic_fixtures()
        survey_all()
        return
    if args.selftest:
        sys.exit(1 if selftest() else 0)
    if args.shots:
        shots()
        return
    if args.diff:
        visible_changes()
        return
    if not args.no_build:
        build()
        visible_changes()
    if args.serve:
        serve()


if __name__ == '__main__':
    main()
