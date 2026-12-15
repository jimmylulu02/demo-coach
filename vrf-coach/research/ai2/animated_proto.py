"""AI2-9a animated schematics prototype (docs/TEAM_ASSESSMENT.md part 3, round 4: 3.9-3.13).

For every static scene of research/ai2/schematics.py this builds the coordinate-free animation *script* that
team_schematics stores next to the static scene, checks it against the replay tables (S10-S16), and, for the five
checkpoint scenes, writes a self-contained HTML player. The app computes the same scripts in the engine
(engine/src/schematics.rs); this file is the reference (research/ai2/team_schematics.py compares them):

  actual     the round window in replay form, key moments highlighted, auto-pause, side-panel text, scrubber
  simulation our recorded tracks re-timed by holds only (wait at a point the player really stood on, then go on
             at the recorded pace); enemies are faded static markers; no kill or outcome after the divergence
  static     the existing static scene (both states, both themes, desktop and phone width)

Usage (env loaded, request cache from team_assessment.py --build):
    python research/ai2/animated_proto.py            # five checkpoint scenes -> $VRF_COACH_HOME/qa/AI2-9a/*.html
    python research/ai2/animated_proto.py --survey   # scripts for every drawn scene: availability, checks, bytes
    python research/ai2/animated_proto.py --shots    # headless Chrome PNGs next to the HTML files
    python research/ai2/animated_proto.py --selftest # headless Chrome drives every page: auto-pause, seek, toggle, fallbacks

The HTML files hold coordinates and live outside OneDrive. This file holds none; the script rows it measures
hold only engine times, labels ("Blue Waylay") and element indexes.
"""
import argparse
import base64
import collections
import gzip
import json
import math
import statistics
import re
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import schematics as S  # noqa: E402
import team_assessment as TA  # noqa: E402

OUT = S.HOME / 'qa' / 'AI2-9a'
TEMPLATE = HERE / 'animated_proto.html'
LANG = 'zh-CN'

# ---- parameters (3.9-3.11) -------------------------------------------------------------------------------
STEP_MS = 200                 # replay frame step
TRADE_LEAD_MS = 5000          # actual window starts where the static trail starts (5 s before the death)
TRADE_TAIL_MS = S.TRADE_WINDOW_MS + 500   # through the 3 s trade window
RETAKE_LEAD_MS = 3000         # retake window starts 3 s before the plant
RETAKE_AXIS_MS = 46000        # the static retake timeline axis (+0 ... +46 s)
EXEC_AXIS_MS = (-10000, 6000)  # the static execute timeline axis around the entry
SIM_LEAD_MS = 2000            # a simulation starts at least this long before it diverges from the replay
SIM_TAIL_MS = 1500            # and freezes this long after its correction moment
TRACK_TOL_M = 1.35            # 6.75 m/s x 200 ms: a point this close to a recorded frame is on that track
EXEC_SMOKE_LEAD_MS = 2000     # corrected smoke 2 s before the corrected entry, inside chain_window_s (3 s)
CHAIN_WINDOW_MS = 3000        # catalog chain_window_s; also the static band (entry -3 s .. entry)
GAP_TOL_MS = STEP_MS + 20     # consecutive frames of a used track segment are at most one step apart

SIM_LABEL = '模拟：只改等待位置和时机，路线都是这回合真实走过的；不模拟对方反应和结果'

UNAVAILABLE = {  # sim_unavailable codes (3.11) -> prototype text
    'no_correction': '这张图没有改正位置（{why}），只有实际动画。',
    'spot_not_on_track': '这回合模拟不了：补枪位不在{trader}自己走过的路上（{trader}离它最近 {d} 米）。'
                         '实际动画里叠加了静态补枪位，也可以看静态图。',
    'hold_before_window': '这回合模拟不了：{trader}最后一次到补枪位是在倒下前 {s} 秒，早于这段动画的开头（倒下前 5 秒）；'
                          '模拟只改动画里看得到的那一段。实际动画里叠加了静态补枪位，也可以看静态图。',
    'track_gap': '这回合模拟不了：{who}要用的那段路线有缺帧。看实际动画和静态图。',
    'check_failed': '这一回合的模拟没通过核对，只能看实际动画和静态图。',
}
CHECK_FAILED = {'S10', 'S12', 'S14', 'S15', 'S16'}   # 3.3: a failed row of these drops the simulation


def lab(rp, ps):
    """The 3.6 player label: engine team + agent ("Blue Waylay"), never an account."""
    return rp.players[ps]['eng']


def M(t, kind, actors, slot='observed', ref=None, text='', real=True, f=None, **extra):
    """One key moment. Stored: t, kind, actors, slot, ref and f (the model numbers its template needs that the
    script cannot re-derive, AI2-9b round 6 / H1). Prototype only: text, real, extra drawing hints."""
    m = {'t': int(t), 'kind': kind, 'actors': list(actors), 'slot': slot}
    if ref:
        m['ref'] = ref
    if f:
        m['f'] = f
    m['_text'], m['_real'] = text, real
    m.update({f'_{k}': v for k, v in extra.items()})
    return m


def stored(obj):
    """Drop prototype-only keys (leading underscore) recursively: what team_schematics holds."""
    if isinstance(obj, dict):
        return {k: stored(v) for k, v in obj.items() if not k.startswith('_')}
    if isinstance(obj, list):
        return [stored(v) for v in obj]
    return obj


def frames(rp, r, ps, t0=None, t1=None):
    q = 'SELECT t, u, v, angle, alive FROM replay_frames WHERE round_number = ? AND player_state = ?'
    args = [r - 1, ps]
    if t0 is not None:
        q += ' AND t BETWEEN ? AND ?'
        args += [t0, t1]
    return rp.con.execute(q + ' ORDER BY t', args).fetchall()


def kill_index(rp, r):
    return {(k['time_ms'], k['killer'], k['victim']): k['kill_id'] for k in rp.kill_events(r)}


def doorstep(rp, r, ps, t_arr, lane):
    """The R6 waiting-spot rule, reused for the execute hold: own frame 1 s before t_arr, stepping back up to 2 s
    more in 200 ms steps; alive, fresh, strictly before t_arr, outside the lane's defense zone."""
    t = t_arr - S.DOORSTEP_MS
    while t >= t_arr - S.DOORSTEP_MS - S.DOORSTEP_MAX_BACK_MS:
        f = rp.fresh(r, ps, t)
        if f and f[0] < t_arr:
            c = rp.callout_at(f[1:3])
            if not (c['lane'] == lane and c['zone'] == 'defense'):
                return f
        t -= STEP_MS
    return None


# ---- time map and the independent own-track check (mirrors the JS player) ---------------------------------
def track_time(edit, tau):
    """Engine track time shown at simulation time tau for a hold edit {hold, go, until}."""
    if tau < edit['hold']:
        tt = tau
    elif edit['go'] is None or tau < edit['go']:
        tt = edit['hold']
    else:
        tt = edit['hold'] + (tau - edit['go'])
    return min(tt, edit['until']) if edit.get('until') is not None else tt


def interp(fr, t, deaths):
    """positionAt of replay-model.ts: last sample at or before t, interpolated within one step, never across a
    gap, a dead sample or the player's own death."""
    lo, hi = 0, len(fr)
    while lo < hi:
        mid = (lo + hi) // 2
        if fr[mid][0] <= t:
            lo = mid + 1
        else:
            hi = mid
    i = lo - 1
    if i < 0:
        return None
    p = fr[i]
    if not p[4] or not S.pos(p[1], p[2]) or t - p[0] > STEP_MS or any(p[0] < d <= t for d in deaths):
        return None
    q = fr[i + 1] if i + 1 < len(fr) else None
    if not q or not q[4] or not S.pos(q[1], q[2]) or q[0] - p[0] > STEP_MS:
        return p[1], p[2]
    w = (t - p[0]) / (q[0] - p[0])
    return p[1] + (q[1] - p[1]) * w, p[2] + (q[2] - p[2]) * w


def seg_dist(p, a, b):
    ax, ay, bx, by = a[0], a[1], b[0], b[1]
    dx, dy = bx - ax, by - ay
    L = dx * dx + dy * dy
    w = 0.0 if L == 0 else max(0.0, min(1.0, ((p[0] - ax) * dx + (p[1] - ay) * dy) / L))
    return math.hypot(p[0] - ax - w * dx, p[1] - ay - w * dy)


def polyline_dev(fr, p):
    """Distance (map units) from p to the player's recorded polyline: alive frames, segments within one step."""
    best = math.inf
    for a, b in zip(fr, fr[1:]):
        if a[4] and b[4] and S.pos(a[1], a[2]) and S.pos(b[1], b[2]) and b[0] - a[0] <= STEP_MS:
            best = min(best, seg_dist(p, a[1:3], b[1:3]))
    for a in fr:
        if a[4] and S.pos(a[1], a[2]):
            best = min(best, math.hypot(p[0] - a[1], p[1] - a[2]))
    return best


# ---- builder ------------------------------------------------------------------------------------------------
class Built:
    """Script (stored part) + payload (coordinates, HTML only) + checks for one scene."""

    def __init__(self, sc):
        self.sc, self.rp, self.r = sc, sc.rp, sc.r
        self.chk = S.Check()
        self.chk_cls = []            # H2: class per chk row ('SV', 'PP', 'INV', 'AV')
        self.s11_witness_failed = False   # 3.3: a frame of the used track without its movement witness
        self.actual = None
        self.sim = None
        self.unavailable = None      # (code, vars)
        self.pay = {'actual_overlays': [], 'sim_overlays': [], 'enemy_marks': {}, 'extra_tracks': set()}
        self.notes = []
        self.script_reason = None    # why the stored script is empty (settle())
        self.gap_players = []        # the players whose track a track_gap would be about

    def check(self, cls, what, ok, detail='', target=None):
        """One S10-S16 row. `target`: the actor label (S10-S12, S16, when the row is about one player) or the moment
        kind (S13)."""
        self.chk(what, ok, detail, code=what.split(' ')[0], target=target, cls=cls)
        self.chk_cls.append(cls)
        return bool(ok)

    def nm(self, ps):
        return self.rp.name(ps, LANG)

    def el_index(self, el):
        return self.sc.elements.index(el)

    def script(self):
        """The stored script: no coordinates; one flag per check code over the rows that checked something (a code
        with only AV rows is left out)."""
        checks = {}
        for (_, ok, _, _), (code, _, cls) in zip(self.chk.rows, self.chk.meta):
            if cls != 'AV':
                checks[code] = checks.get(code, True) and bool(ok)
        out = {'v': 1, 'actual': stored(self.actual), 'sim': stored(self.sim),
               'sim_unavailable': self.unavailable[0] if self.unavailable else None,
               'checks': checks}
        return out

    # S10-S11: a hold point is the actor's own frame and the used track segment is continuous and alive
    def check_edit(self, ps, e, extra_ok=True, extra=''):
        rp, r, q = self.rp, self.r, self.rp.con.execute
        row = q('SELECT u, v, alive FROM replay_frames WHERE round_number = ? AND player_state = ? AND t = ?',
                [r - 1, ps, e['hold']]).fetchall()
        ok10 = len(row) == 1 and row[0][2] and S.pos(row[0][0], row[0][1]) and extra_ok
        seen10 = ''
        if ok10:
            ok10, seen10 = rp.movement_witness(ps, e['hold'], row[0][:2])
        self.check('SV', f"S10 hold point is {lab(rp, ps)}'s own frame (alive){': ' + extra if extra else ''}", ok10,
                   f"rows={len(row)} {extra} {seen10}", target=lab(rp, ps))
        ok11, seen11 = self.track(ps, e['hold'], e['until'])
        self.check('SV', f'S11 used track of {lab(rp, ps)} is continuous and alive (hold..until)', ok11, seen11,
                   target=lab(rp, ps))
        self.check('INV', f'S12 go is not before the hold ({lab(rp, ps)})', e['go'] is None or e['go'] >= e['hold'],
                   f"hold {e['hold']} go {e['go']}", target=lab(rp, ps))
        return ok10 and ok11

    def track(self, ps, start, end):
        """(ok, detail): S11 over the part of a track the simulation plays on its own, `start` to the frame at `end`
        (TA-2a fix round F1). The first frame is at most one step after `start` and the last is `end`; every frame is
        alive with a position; no step is longer than 220 ms; the player has no death in (start, end]; every frame has
        its movement witness. A missing witness is a failed check (check_failed); anything else is a gap (track_gap)."""
        rp, r = self.rp, self.r
        seg = frames(rp, r, ps, start, end)
        gaps = [b[0] - a[0] for a, b in zip(seg, seg[1:])]
        dead = [k for k in rp.replay_kills(r) if k[2] == ps and start < k[0] <= end]
        ok = (bool(seg) and seg[0][0] - start <= STEP_MS and seg[-1][0] == end
              and all(f[4] and S.pos(f[1], f[2]) for f in seg) and all(g <= GAP_TOL_MS for g in gaps) and not dead)
        ok = self.track_witnessed(ps, seg) and ok
        return ok, f"frames={len(seg)} from +{seg[0][0] - start if seg else '-'} ms, max gap={max(gaps, default=0)} ms deaths={len(dead)}"

    def track_witnessed(self, ps, seg):
        """Every frame of a used track has its movement witness; a missing one is not a gap but a failed check."""
        ok = all([self.rp.movement_witness(ps, t, (u, v))[0] for t, u, v, _, alive in seg if alive and S.pos(u, v)])
        self.s11_witness_failed |= not ok
        return ok

    def settle(self):
        """3.3: what failed rows turn into. A failed S13 row empties the script; a failed S10, S12, S14, S15 or S16
        row, or a movement witness missing in S11, drops the simulation (check_failed); failed S11 rows alone mean
        the used track has a gap (track_gap). The 3.11 reasons come first. Whenever a trade has a drawn trade spot
        and no simulation, the actual view shows the static spot."""
        failed = {code for (_, ok, _, _), (code, _, cls) in zip(self.chk.rows, self.chk.meta) if not ok and cls != 'AV'}
        self.script_reason = 'moment_check_failed' if 'S13' in failed else None
        if self.unavailable is None:
            if failed & CHECK_FAILED or self.s11_witness_failed:
                self.sim, self.unavailable = None, ('check_failed', {})
            elif 'S11' in failed:
                self.sim, self.unavailable = None, ('track_gap', {'who': '、'.join(self.nm(ps) for ps in self.gap_players)})
        ghost = next((e for e in self.sc.elements if e['type'] == 'ghost'), None)
        if self.sc.kind == 'trade' and ghost is not None and self.sim is None:
            t_d, t1 = self.sc.anchor_ms, self.actual['t1']
            self.pay['actual_overlays'].append({'type': 'ghost', 'el': self.el_index(ghost), 'from': t_d, 'to': t1,
                                                'label': '补枪位（静态示意，模拟不了）'})
            self.actual['overlays'] = [{'el': self.el_index(ghost), 'from': t_d, 'to': t1}]
        return self

    # S14: enemy markers are exact recorded positions at their own source time (frame <= 200 ms before `at`, or kill row)
    def enemy_marks(self, at, kill_id=None):
        rp, r, marks = self.rp, self.r, {}
        killer_pos = None
        if kill_id is not None:
            ke = next(k for k in rp.kill_events(r) if k['kill_id'] == kill_id)
            rk = [x for x in rp.replay_kills(r) if x[0] == ke['time_ms'] and x[1] == ke['killer'] and x[2] == ke['victim']]
            if len(rk) == 1 and S.pos(*rk[0][3:5]):
                killer_pos = (ke['killer'], rk[0][3:5], ke['time_ms'], kill_id)
        bad = 0
        for ps in rp.players:
            if rp.ours(ps):
                continue
            if killer_pos and ps == killer_pos[0]:
                # the kill row's position has its movement witness too (TA-2a fix round F4)
                if not rp.movement_witness(ps, killer_pos[2], killer_pos[1])[0]:
                    bad += 1
                    continue
                marks[ps] = {'u': killer_pos[1][0], 'v': killer_pos[1][1], 'at': 'kill', 't': killer_pos[2], 'kill_id': killer_pos[3]}
                continue
            f = rp.fresh(r, ps, at)
            if f:
                row = rp.con.execute('SELECT u, v, alive FROM replay_frames WHERE round_number = ? AND player_state = ? AND t = ?',
                                     [r - 1, ps, f[0]]).fetchone()
                if (not row or not row[2] or (row[0], row[1]) != (f[1], f[2])
                        or not rp.movement_witness(ps, f[0], f[1:3])[0]):
                    bad += 1
                    continue
                marks[ps] = {'u': f[1], 'v': f[2], 'at': 'frame', 't': f[0]}
        self.check('SV', 'S14 enemy markers are recorded positions at their source time (frame <= 200 ms before, or the kill row)',
                   bad == 0 and len(marks) > 0, f'{len(marks)} markers, {bad} bad')
        self.pay['enemy_marks'] = marks
        return marks

    def own_track_sampling(self):
        """Independent of the JS player: every simulated position of an edited actor lies on their own recorded
        polyline, and no edited actor is shown at a track time after their own death."""
        if not self.sim or not self.sim['edits']:
            return
        rp, r = self.rp, self.r
        worst, n, none_after = 0.0, 0, 0
        for e in self.sim['edits']:
            ps = rp.by_eng[e['actor']]
            fr = frames(rp, r, ps)
            deaths = [k[0] for k in rp.replay_kills(r) if k[2] == ps]
            for tau in range(self.sim['t0'], self.sim['t1'] + 1, 50):
                tt = track_time(e, tau)
                p = interp(fr, tt, deaths)
                if p is None:
                    if tau >= e['hold']:
                        none_after += 1
                    continue
                worst = max(worst, polyline_dev(fr, p))
                n += 1
        m_per_u = 1 / (100 * abs(rp.xm))
        actors = [e['actor'] for e in self.sim['edits']]
        self.check('INV', 'S16 sampled simulation positions lie on the actors\' own recorded tracks (every 50 ms)',
                   n > 0 and worst * m_per_u <= 0.01 and none_after == 0,
                   f'{n} samples, max {worst * m_per_u:.4f} m off track, {none_after} missing after the hold',
                   target=actors[0] if len(actors) == 1 else None)

    def nothing_after(self, diverge, allowed_kills, cast_labels):
        """S15: the player shows a kill only if it is before the divergence or allow-listed. An allow-listed kill
        must be the scene's own kill (kill_events row) and its victim an unedited cast member (the trigger)."""
        rp, r = self.rp, self.r
        idx = kill_index(rp, r)
        rows = {k['kill_id']: k for k in rp.kill_events(r)}
        bad = [k for k in allowed_kills if k not in rows or k != (self.sc.subject or {}).get('kill_id')
               or lab(rp, rows[k]['victim']) not in cast_labels]
        hidden = sum(1 for k in rp.replay_kills(r) if k[0] >= diverge and idx.get((k[0], k[1], k[2])) not in allowed_kills
                     and k[0] <= (self.sim or {}).get('t1', k[0]))
        self.check('INV', 'S15 after the divergence no kill is shown except the scene\'s trigger death (unedited cast victim)',
                   not bad, f'allowed {allowed_kills}, {hidden} later kills hidden')
        # 3.10: the simulation changes nothing before the window the user watched in the actual view
        self.check('INV', 'S12 the divergence is not before the actual window start', diverge >= self.actual['t0'],
                   f"{(diverge - self.actual['t0']) / 1000:+.1f} s after the actual start")


# ---- trade ---------------------------------------------------------------------------------------------------
def build_trade(sc):
    b = Built(sc)
    rp, r, chk = b.rp, b.r, b.chk
    kill_id = sc.subject['kill_id']
    ke = next(k for k in rp.kill_events(r) if k['kill_id'] == kill_id)
    t_d, victim, killer = ke['time_ms'], ke['victim'], ke['killer']
    near = next(e['label'][1] for e in sc.elements if e['label'] and e['label'][0] == 'near')
    vl, kl, nl = lab(rp, victim), lab(rp, killer), lab(rp, near)
    dto = rp.dto_round(r, LANG)
    dk = next(x for x in dto['kills'] if x['victim'] == rp.players[victim]['label'] and x['killer'] == rp.players[killer]['label']
              and x['t'] == rp.dto_time(r, t_d))
    t0, t1 = t_d - TRADE_LEAD_MS, t_d + TRADE_TAIL_MS
    mom = []
    ex = rp.fact_row('team_exec_facts', r)
    if ex and ex['entry_first'] == vl and ex['entry_ms'] is not None and t0 <= ex['entry_ms'] < t_d:
        clock = S.clock(ex['entry_ms'], rp.rounds[r]['buy_end_ms'])
        b.check('PP', 'S13 entry moment = team_exec_facts.entry_ms, entrant = the victim, clock = exec.entry.clock',
                ((dto.get('exec') or {}).get('entry') or {}).get('clock') == clock, clock, target='entry')
        mom.append(M(ex['entry_ms'], 'entry', [vl], ref={'exec_round': r},
                     text=f'{b.nm(victim)} {clock} 第一个进点。'))
    rk_match = [x for x in rp.replay_kills(r) if x[0] == t_d and x[1] == killer and x[2] == victim]
    b.check('SV', 'S13 death moment = kill_events.time_ms matched in replay_kills and coach DTO',
            t_d == sc.anchor_ms and len(rk_match) == 1 and dk is not None, f'kill {kill_id}', target='death')
    mom.append(M(t_d, 'death', [vl, kl, nl], ref={'kill_id': kill_id},
                 text=f"{b.nm(victim)} {dk['t']} 倒在 {dk['place']}；最近的队友{b.nm(near)}在 {dk['mate_m']} 米外。",
                 link=[vl, nl, f"{dk['mate_m']} 米"]))
    mom.append(M(t_d + S.TRADE_WINDOW_MS, 'untraded', [kl], ref={'kill_id': kill_id},
                 text=f"3 秒过去，没人打死{b.nm(killer)}，这次死亡没补上。这回合我方倒下 {dto['deaths']['us']} 人，"
                      f"补回 {dto['deaths']['us_traded_3s']} 人。"))
    b.actual = {'t0': t0, 't1': t1, 'moments': mom}
    ghost = next((e for e in sc.elements if e['type'] == 'ghost'), None)
    if ghost is None:
        why = '倒下前 1.5 秒基本没动或没有采样，或者找不到明显更好的补枪位'
        b.unavailable = ('no_correction', {'why': why})
        return b.settle()
    fr = frames(rp, r, near)
    near_pts = [(t, u, v) for t, u, v, a, alive in fr if alive and S.pos(u, v)]
    dist = [(rp.meters((u, v), ghost['uv']), t) for t, u, v in near_pts]
    cand = [(t, u, v) for t, u, v in near_pts if t <= t_d and rp.meters((u, v), ghost['uv']) <= TRACK_TOL_M]
    if not cand:
        dmin, tmin = min(dist)
        b.unavailable = ('spot_not_on_track', {'trader': b.nm(near), 'd': round(dmin, 1)})
        b.notes.append(f'trader closest approach {dmin:.1f} m at {(tmin - t_d) / 1000:+.1f} s')
        return b.settle()
    t_g, gu, gv = cand[-1]   # the latest pass: the simulation equals the replay for as long as possible
    if t_g < t0:
        # 3.11: a trade hold starts inside the actual window (its 5 s lead-in), so nothing changes before what the user watched
        b.unavailable = ('hold_before_window', {'trader': b.nm(near), 's': f'{(t_d - t_g) / 1000:.1f}'})
        b.notes.append(f'trader last on the spot {(t_d - t_g) / 1000:.1f} s before the death (window lead-in 5 s)')
        return b.settle()
    edit = {'actor': nl, 'hold': t_g, 'go': None, 'until': t_g}
    gd = rp.meters((gu, gv), ghost['uv'])
    b.gap_players = [near]
    ok = b.check_edit(near, edit, gd <= TRACK_TOL_M and t_g < t_d, f'{gd:.2f} m from the trade spot, {(t_d - t_g) / 1000:.1f} s before the death')
    if not ok:
        return b.settle()
    vpos = next(e['uv'] for e in sc.elements if e['label'] and e['label'][0] == 'victim')
    z = rp.meters((gu, gv), vpos)
    diverge = t_g
    s0 = min(t0, diverge - SIM_LEAD_MS)
    smom = [dict(m, _real=True) for m in mom if m['t'] < diverge]
    smom.append(M(t_g, 'hold', [nl], slot='fix', real=False, f={'d_m': round(gd, 1)},
                  text=f'从这里开始是模拟：{b.nm(near)}停在虚线圈旁等。这是{b.nm(near)}自己 {(t_d - t_g) / 1000:.1f} 秒前走过的位置'
                       f'（离补枪位 {gd:.1f} 米）。'))
    smom.append(M(t_d, 'death', [vl, nl], slot='fix', ref={'kill_id': kill_id}, real=False, f={'z_m': round(z)},
                  text=f'如果这样站：{b.nm(victim)}倒下的那一刻，{b.nm(near)}离倒地点约 {round(z)} 米'
                       f'（只表示更近：看不看得到凶手、补不补得上不模拟）。（只画到这一刻：补没补上不模拟。）', link=[vl, nl, f'{round(z)} 米']))
    b.sim = {'t0': s0, 't1': t_d + SIM_TAIL_MS, 'diverge': diverge,
             'cast': [{'actor': vl, 'until': None}], 'edits': [edit],
             'freeze_ours_at': diverge, 'enemies_at': t_d, 'enemy_kill': kill_id, 'kills': [kill_id],
             'overlays': [{'el': b.el_index(ghost), 'from': s0, 'to': t_d + SIM_TAIL_MS}],
             'timeline': {'band': None, 'bars': []}, 'moments': smom}
    b.pay['sim_overlays'].append({'type': 'ghost', 'el': b.el_index(ghost), 'from': s0, 'to': t_d + SIM_TAIL_MS,
                                  'label': '补枪位'})
    b.enemy_marks(t_d, kill_id)
    b.nothing_after(diverge, [kill_id], [vl])
    b.own_track_sampling()
    return b.settle()


# ---- retake ---------------------------------------------------------------------------------------------------
def build_retake(sc):
    b = Built(sc)
    rp, r, chk = b.rp, b.r, b.chk
    T = S.S[LANG]
    dto = rp.dto_round(r, LANG)
    rt = dto['retake']
    plant = rp.plant[r]
    rr = rp.rounds[r]
    site = dto['plant']['site']
    rows = [e['label'][1] for e in sc.elements if e['label'] and e['label'][0] == 'arr']
    eng = rp.con.execute('SELECT player, arrival_ms FROM team_retake_arrivals WHERE round_number = ? AND team = ? '
                         'ORDER BY arrival_order', [r - 1, rp.team]).fetchall()
    b.check('PP', 'S13 arrival moments = team_retake_arrivals (same players, order, arrival_ms)',
            [(lab(rp, x['ps']), x['t_ms']) for x in rows] == [(p, t) for p, t in eng], f'{len(rows)} arrivals', target='arrival')
    # C3 (round 8): an arrival is an observed fact, so S13 also checks it against an input it was not derived from:
    # the arriving player's own replay frame (first frame <= 200 ms after arrival_ms, alive, in the plant lane's
    # defense zone). A retake with no arrival to check records the row as unavailable (AV), never as a pass.
    site_ = (dto.get('plant') or {}).get('site')
    seen_ = [x for x in rows if (f_ := rp.frame(r, x['ps'], x['t_ms'], after=True)) and f_[3] and f_[0] - x['t_ms'] <= S.FRESH_MS
             and rp.callout_at(f_[1:3])['lane'] == site_ and rp.callout_at(f_[1:3])['zone'] == 'defense']
    if rows:
        b.check('SV', 'S13 arrival moments are observed: own replay frame <= 200 ms after arrival_ms in the plant lane defense zone',
                len(seen_) == len(rows), f'{len(seen_)}/{len(rows)} arrivals witnessed by a frame', target='arrival')
    else:
        b.check('AV', 'S13 arrival moments: unavailable (no arrival to check)', True, '0 arrivals', target='arrival')
    kidx = kill_index(rp, r)
    fact_anchors = [rp.by_eng.get(a) for a in (rp.fact_row('team_retake_facts', r)['anchor_players'] or [])]
    t_out = rr['defuse_ms'] or rr['explode_ms'] or rr['end_ms']
    res = dto['result']
    res_key = res if res in ('detonate', 'defuse') else ('elim_won' if dto['won'] else 'elim_lost') if res == 'elimination' else 'time'
    t0, t1 = plant - RETAKE_LEAD_MS, min(t_out, plant + RETAKE_AXIS_MS) + 1000
    plus = lambda ms: '+' + S.tenths(ms - plant) + ' 秒'
    mom = []
    anchors_drawn = [e['label'][1] for e in sc.elements if e['label'] and e['label'][0] == 'anchor']
    anch = '，' + '、'.join(b.nm(a) for a in anchors_drawn) + ' 已经在点里' if anchors_drawn else ''
    b.check('SV', 'S13 plant moment = the engine plant (team_retake_facts / round_tactics, the +N.N origin); replay plant within 50 ms',
            rp.fact_row('team_retake_facts', r)['plant_ms'] == plant and abs(rr['plant_ms'] - plant) <= 50,
            f"engine {plant}, replay {rr['plant_ms'] - plant:+d} ms", target='plant')
    mom.append(M(plant, 'plant', [], ref={'plant_round': r},
                 text=f"对面 {dto['plant']['clock']} 在 {site} 下包，我们 {rt['alive']} 人活着{anch}。", spike=True))
    for k in rp.replay_kills(r):
        if not (plant <= k[0] <= t1 and rp.ours(k[2]) and S.pos(*k[5:7])):
            continue
        kid = kidx.get((k[0], k[1], k[2]))
        kind = 'anchor_death' if k[2] in fact_anchors else 'death'
        who = b.nm(k[2]) + ('（已在点里）' if kind == 'anchor_death' else '')
        mom.append(M(k[0], kind, [lab(rp, ps) for ps in (k[2], k[1]) if ps is not None], ref={'kill_id': kid}, text=f'{who} {plus(k[0])} 倒下。'))
    # C3 (round 8): each death moment is a replay_kills row matched to its own kill_events row (two inputs); an
    # empty set has nothing to witness and is recorded as unavailable (AV), not as a pass (formerly all([]) passed)
    dm = [m for m in mom if 'death' in m['kind']]
    if dm:
        b.check('SV', 'S13 death moments are replay_kills rows matched to kill_events (kill_id found for each)',
                all(m['ref']['kill_id'] is not None for m in dm), f'{sum(m["ref"]["kill_id"] is not None for m in dm)}/{len(dm)} deaths witnessed',
                target='death')
    else:
        b.check('AV', 'S13 death moments: unavailable (no death of ours after the plant in the window)', True, '0 deaths',
                target='death')
    for i, x in enumerate(rows):
        extra = ''
        if i == 0:
            extra = '，下包后到这时包点没有记录到我方的算数技能效果' if not rt['util_before'] else ''
            if rt.get('first_alone'):
                t_s2 = rows[1]['t_ms'] if len(rows) > 1 else None
                d_first = next((k[0] for k in sorted(rp.replay_kills(r), key=lambda k: k[0])
                                if k[2] == x['ps'] and x['t_ms'] - 1000 <= k[0] < (t_s2 or rr['end_ms'])), None)
                if d_first is not None:
                    extra += (f'，{plus(d_first)}倒下，那时第二个人还没到（{plus(t_s2)}到）' if t_s2
                              else f'，{plus(d_first)}倒下，之后也没有第二个人到点')
        mom.append(M(x['t_ms'], 'arrival', [lab(rp, x['ps'])], ref={'arrival': i + 1},
                     text=f"{b.nm(x['ps'])} {x['fact_t']} 秒到点{extra}。"))
    waits_ok = all(x['wait'] for x in rows)
    go_ms = max(x['t_ms'] for x in rows) - S.DOORSTEP_MS
    go_s = (go_ms - plant) / 1000
    spike = S.pos(rr['plant_u'], rr['plant_v'])   # the static scene (R2) made sure it has one
    transit = spare = None
    status = 'nosample'
    if waits_ok:
        transit = max(rp.meters(x['wait'][1:3], spike) for x in rows) / S.RUN_M_S
        spare = S.SPIKE_S - (go_s + transit + S.DEFUSE_S)
        status = 'ok' if spare >= S.MIN_SPARE_S else 'short' if spare > 0 else 'late'
    last = max(rows, key=lambda x: x['t_ms'])
    if status != 'nosample':
        txt = {'ok': f'+{go_s:.1f} 秒：最后一个人（{b.nm(last["ps"])}）到了点外。如果先到的人在点外等，这时可以一起进。',
               'short': f'+{go_s:.1f} 秒才能等齐：按估计只剩约 {S.tenths(max(100, round(spare * 1000)))} 秒，不到安全拆包需要的 3 秒余量。',
               'late': f'+{go_s:.1f} 秒才能等齐：按估计已经来不及拆包。'}[status]
        mom.append(M(go_ms, 'could_group', [lab(rp, x['ps']) for x in rows], slot='budget', ref={'go': 'last_arrival-1s'},
                     text=txt, f={'status': status, 'spare_ms': round(spare * 1000), 'last': lab(rp, last['ps'])}))
    if t_out <= t1:
        mom.append(M(t_out, 'outcome', [], ref={'result': res_key}, text=f"结果：{T['result'][res_key]}。", spike=True))
    mom.sort(key=lambda m: (m['t'], m['kind']))
    b.actual = {'t0': t0, 't1': t1, 'moments': mom}
    if not sc.coverage.get('wait'):
        why = {'nosample': '等待位置没有采样', 'short': '等齐后余量不到 3 秒', 'late': '等齐后已经来不及拆包'}[status]
        b.unavailable = ('no_correction', {'why': why, 'code': status})
        return b.settle()
    edits, ok = [], True
    for x in rows:
        e = {'actor': lab(rp, x['ps']), 'hold': x['wait'][0], 'go': go_ms, 'until': x['at'][0]}
        ghost = next(g for g in sc.elements if g['type'] == 'ghost' and g['label'][1] is x)
        ok &= b.check_edit(x['ps'], e, ghost['src']['t'] == x['wait'][0] and x['wait'][0] < x['t_ms'],
                           'the waiting-ring frame (S5), before the arrival')
        edits.append(e)
    b.gap_players = [x['ps'] for x in rows]
    if not ok:
        return b.settle()
    held = [x for x in rows if go_ms > x['wait'][0]]
    diverge = min(x['wait'][0] for x in held) if held else go_ms
    together = max(go_ms + (x['t_ms'] - x['wait'][0]) for x in rows)
    s1 = max(go_ms + (x['at'][0] - x['wait'][0]) for x in rows) + SIM_TAIL_MS
    smom = [dict(m) for m in mom if m['t'] < diverge]
    first = True
    for x in sorted(held, key=lambda x: x['wait'][0]):
        lead = '从这里开始是模拟：' if first else ''
        first = False
        smom.append(M(x['wait'][0], 'hold', [lab(rp, x['ps'])], slot='fix', real=False,
                      text=f"{lead}{b.nm(x['ps'])}停在虚线圈等：自己到点前 {(x['t_ms'] - x['wait'][0]) / 1000:.1f} 秒、还在点外的位置。"))
    anchors_txt = '；已经在点里的人先藏好拖时间，别单独打' if fact_anchors else ''
    util_txt = '进点前先往包点交技能（图上不画技能位置）。' if not rt['util_before'] else ''
    smom.append(M(go_ms, 'go', [lab(rp, x['ps']) for x in rows], slot='fix', real=False,
                  text=f'+{go_s:.1f} 秒人齐了，一起进{anchors_txt}。{util_txt}'))
    smom.append(M(together, 'together', [lab(rp, x['ps']) for x in rows], slot='budget', real=False, spike=True,
                  f={'transit_ms': round(transit * 1000), 'spare_ms': round(spare * 1000)},
                  text=f"{plus(together)} {len(rows)} 人一起到点。时间估计：+{go_s:.1f} 秒集合，按直线、跑步速度到包约 {transit:.0f} 秒"
                       f"（没算绕路、走路和被拦），全拆 7 秒：45 秒里约剩 {spare:.0f} 秒。不代表一定拆得下。"))
    smom.sort(key=lambda m: (m['t'], m['kind']))
    ghosts = [g for g in sc.elements if g['type'] == 'ghost']
    s0 = min(t0, diverge - SIM_LEAD_MS)
    b.sim = {'t0': s0, 't1': s1, 'diverge': diverge, 'cast': [], 'edits': edits,
             'freeze_ours_at': diverge, 'enemies_at': diverge, 'enemy_kill': None, 'kills': [],
             'overlays': [{'el': b.el_index(g), 'from': s0, 'to': s1} for g in ghosts],
             'timeline': {'band': None, 'bars': [[go_ms, go_ms + round(transit * 1000), 'transit'],
                                                 [go_ms + round(transit * 1000), go_ms + round((transit + S.DEFUSE_S) * 1000), 'defuse']]},
             'moments': smom}
    for g in ghosts:
        b.pay['sim_overlays'].append({'type': 'wait', 'el': b.el_index(g), 'from': s0, 'to': s1,
                                      'label': f"{b.nm(g['label'][1]['ps'])} 等"})
    b.check('INV', 'S13 go moment = last arrival - 1 s; together = the last re-timed arrival', go_ms == last['t_ms'] - S.DOORSTEP_MS
            and together >= go_ms, f'go {go_ms} together {together}', target='go')
    b.enemy_marks(diverge)
    b.nothing_after(diverge, [], [])
    b.own_track_sampling()
    return b.settle()


# ---- execute ---------------------------------------------------------------------------------------------------
def build_exec(sc):
    b = Built(sc)
    rp, r, chk = b.rp, b.r, b.chk
    T = S.S[LANG]
    dto = rp.dto_round(r, LANG)
    ex = dto['exec']
    f = rp.fact_row('team_exec_facts', r)
    t_exec, t_entry = f['exec_ms'], f['entry_ms']
    ent = rp.by_eng[f['entry_first']]
    el_ent = next(e for e in sc.elements if e['label'] and e['label'][0] == 'entrant')
    ent_ft = el_ent['src']['t']
    kinds = set(ex.get('kinds') or [])
    missing = [k for k, ok in (('smoke', 'smoke' in kinds), ('flash', bool(kinds & {'flash', 'stun'}))) if not ok]
    rel_id = sc.subject.get('kill_id')
    rel = next((k for k in rp.kill_events(r) if k['kill_id'] == rel_id), None) if rel_id is not None else None
    t0 = min(t_entry + EXEC_AXIS_MS[0], t_exec - 1000)
    t1 = max(t_entry + EXEC_AXIS_MS[1], (rel['time_ms'] + 1000) if rel else 0)
    buy = rp.rounds[r]['buy_end_ms']
    rel_s = lambda ms: f'{(ms - t_entry) / 1000:+.1f} 秒'
    mom = []
    have = '、'.join(T['kind'][k] for k in sorted(kinds))
    miss = T['e_miss']['both' if len(missing) == 2 else missing[0]]
    kinds_txt = f'交了{have}，没有{miss}' if kinds else '没有交技能'
    b.check('PP', 'S13 execute and entry moments = team_exec_facts exec_ms / entry_ms (clocks agree with the DTO)',
            S.clock(t_exec, buy) == ex['clock'] and S.clock(t_entry, buy) == ex['entry']['clock'], f"{ex['clock']} {ex['entry']['clock']}",
            target='exec')
    mom.append(M(t_exec, 'exec', [lab(rp, ent)], ref={'exec_round': r}, text=f"{ex['clock']} 打 {ex['site']} 点，{kinds_txt}。"))
    mom.append(M(t_entry, 'entry', [lab(rp, ent)], ref={'exec_round': r},
                 text=f"{b.nm(ent)} {ex['entry']['clock']} 第一个进点。"))
    for e in sc.elements:
        if e['type'] != 'util':
            continue
        u = rp.con.execute('SELECT t, player_state, kind FROM replay_utility WHERE round_number = ? AND util_seq = ?',
                           [r - 1, e['key']]).fetchone()
        if t0 <= u[0] <= t1:
            mom.append(M(u[0], 'util', [lab(rp, u[1])], ref={'util_seq': e['key']},
                         text=f"{b.nm(u[1])} 在 {ex['site']} 交了{T['kind'][u[2]]}（进点 {rel_s(u[0])}）。"))
    if rel:
        died = '（第一个进点的人）' if rel['victim'] == ent else ''
        mom.append(M(rel['time_ms'], 'kill', [lab(rp, rel['victim']), lab(rp, rel['killer'])], ref={'kill_id': rel_id},
                     text=f"{b.nm(rel['victim'])}{died}在进点 {rel_s(rel['time_ms'])} 倒下，击杀者 {b.nm(rel['killer'])}。"))
    # C3 (round 8): observed S13 facts are SV with a non-empty witness; an empty set is unavailable (AV), not a pass.
    # Utility moments: the replay effect matches exactly one tactical record on actor, time, kind, lane and position
    # (the S8 witness, schematics.tactic_util_witness). The related kill: the replay kill and its kill_events row.
    um = [m for m in mom if m['kind'] == 'util']
    if um:
        wit = 0
        for m in um:
            u = rp.con.execute('SELECT t, player_state, kind, lane, u, v FROM replay_utility WHERE round_number = ? AND util_seq = ?',
                               [r - 1, m['ref']['util_seq']]).fetchone()
            ev = rp.con.execute('SELECT player_state, time_ms, kind, lane, x, y FROM tactic_utility WHERE round_number = ? '
                                'AND player_state = ? AND time_ms = ?', [r - 1, u[1], u[0]]).fetchall()
            wit += S.tactic_util_witness(ev, u[1], u[0], u[2], u[3], (u[4], u[5]), rp.engine_pos, rp.meters)[0]
        b.check('SV', 'S13 utility moments are tactic_utility events (actor, time, kind, lane, position: the S8 witness)',
                wit == len(um), f'{wit}/{len(um)} effects witnessed', target='util')
    else:
        b.check('AV', 'S13 utility moments: unavailable (no drawn effect in the window)', True, '0 effects', target='util')
    if rel:
        rk1 = [x for x in rp.replay_kills(r) if x[0] == rel['time_ms'] and x[1] == rel['killer'] and x[2] == rel['victim']]
        b.check('SV', 'S13 related kill moment = kill_events row matched in replay_kills', len(rk1) == 1, f'kill {rel_id}',
                target='kill')
    else:
        b.check('AV', 'S13 related kill moment: unavailable (no relevant enemy kill)', True, 'none', target='kill')
    mom.sort(key=lambda m: (m['t'], m['kind']))
    b.actual = {'t0': t0, 't1': t1, 'moments': mom}
    ring = next((e for e in sc.elements if e['type'] == 'ring'), None)
    flash_txt = '露头那一刻给闪光或控制（星号只表示时机，不是落点）。' if 'flash' in missing else ''
    b.gap_players = [ent]
    hold_f = doorstep(rp, r, ent, t_entry, ex['site']) if ring else None
    if ring and hold_f is not None:
        hold = hold_f[0]
        lead = t_entry - hold
        go = max(hold, hold + EXEC_SMOKE_LEAD_MS - lead)
        edit = {'actor': lab(rp, ent), 'hold': hold, 'go': go, 'until': ent_ft}
        # a doorstep hold that fails its checks has no simulation; only a scene without a doorstep frame is timing only
        if b.check_edit(ent, edit, hold < t_entry, 'doorstep: before the entry, outside the execute lane defense zone'):
            new_entry = go + lead
            diverge = hold
            s1 = max(new_entry, go + (ent_ft - hold)) + SIM_TAIL_MS
            smom = [dict(m) for m in mom if m['t'] < diverge]
            smoke_txt = ('烟位这时交烟：虚线圈是这回合打死我们的人当时站的位置（事后看到的），不是烟的落点。'
                         if 'smoke' in missing else '')
            smom.append(M(hold, 'smoke_hold', [lab(rp, ent)], slot='fix', real=False,
                          text=f'从这里开始是模拟：{b.nm(ent)}在门口等（自己进点前 {lead / 1000:.1f} 秒走过的位置）。{smoke_txt}'))
            smom.append(M(new_entry, 'entry', [lab(rp, ent)], slot='fix', real=False,
                          text=f'{(new_entry - hold) / 1000:.1f} 秒后{b.nm(ent)}沿原路进点。{flash_txt}'
                               f'（只画到进点：之后的对枪不模拟。）'))
            ov = [{'el': b.el_index(ring), 'from': hold, 'to': s1}]
            b.pay['sim_overlays'].append({'type': 'ring', 'el': b.el_index(ring), 'from': hold, 'to': s1,
                                          'label': '危险来自这里（事后看到的）'})
            b.pay['sim_overlays'].append({'type': 'hold', 'actor': lab(rp, ent), 'from': hold, 'to': go, 'label': '等烟'})
            if 'flash' in missing:
                star = next(e for e in sc.elements if e['type'] == 'star')
                ov.append({'el': b.el_index(star), 'from': new_entry, 'to': s1})
                b.pay['sim_overlays'].append({'type': 'star', 'actor': lab(rp, ent), 'from': new_entry, 'to': s1,
                                              'label': '闪光时机'})
            b.check('INV', 'S13 corrected smoke is inside the chain window before the corrected entry',
                    0 < new_entry - hold <= CHAIN_WINDOW_MS, f'{(new_entry - hold) / 1000:.1f} s before the entry',
                    target='smoke_hold')
            b.sim = {'t0': min(t0, diverge - SIM_LEAD_MS), 't1': s1, 'diverge': diverge, 'cast': [], 'edits': [edit],
                     'freeze_ours_at': diverge, 'enemies_at': t_entry, 'enemy_kill': rel_id, 'kills': [],
                     'overlays': ov, 'timeline': {'band': [new_entry - CHAIN_WINDOW_MS, new_entry], 'bars': []},
                     'moments': sorted(smom, key=lambda m: (m['t'], m['kind']))}
            b.enemy_marks(t_entry, rel_id)
            b.nothing_after(diverge, [], [])
            b.own_track_sampling()
        return b.settle()
    if ring:
        b.notes.append('ring scene without a doorstep frame: timing simulation instead')
    # timing simulation (3.11): nobody is re-timed; the band, the star and a text cue carry the correction
    diverge = t_entry - CHAIN_WINDOW_MS
    s1 = max(t_entry, ent_ft) + SIM_TAIL_MS
    smom = [dict(m) for m in mom if m['t'] < diverge]
    smoke_cue = ('烟应该在这时之后、进点之前交出；这回合没有可核实的击杀位置，图上不画烟。' if 'smoke' in missing and not ring else
                 '烟应该在这时之后、进点之前交出。' if 'smoke' in missing else '')
    flash_cue = '闪光或控制要跟着进点交出。' if 'flash' in missing else ''
    smom.append(M(diverge, 'band', [], slot='fix', real=False,
                  text=f'从这里开始是模拟（只改时机）：进点前 3 秒。{smoke_cue}{flash_cue}'))
    smom.append(M(t_entry, 'entry', [lab(rp, ent)], slot='fix', real=False,
                  text=f"{b.nm(ent)}按原来的时间进点。{flash_txt or '（控制已经交了，这回合只缺烟。）'}（只画到进点：之后的对枪不模拟。）"))
    ov = []
    if 'flash' in missing:
        star = next(e for e in sc.elements if e['type'] == 'star')
        ov.append({'el': b.el_index(star), 'from': t_entry, 'to': s1})
        b.pay['sim_overlays'].append({'type': 'star', 'actor': lab(rp, ent), 'from': t_entry, 'to': s1, 'label': '闪光时机'})
    b.sim = {'t0': min(t0, diverge - SIM_LEAD_MS), 't1': s1, 'diverge': diverge,
             'cast': [{'actor': lab(rp, ent), 'until': ent_ft}], 'edits': [],
             'freeze_ours_at': diverge, 'enemies_at': t_entry, 'enemy_kill': rel_id, 'kills': [],
             'overlays': ov, 'timeline': {'band': [t_entry - CHAIN_WINDOW_MS, t_entry], 'bars': []},
             'moments': sorted(smom, key=lambda m: (m['t'], m['kind']))}
    # S11 from where the simulation plays on its own: before D it is the replay, and before buy_end nobody has a frame
    ok11, seen11 = b.track(ent, max(diverge, buy), ent_ft)
    b.check('SV', 'S11 the unchanged entrant is alive and sampled from max(band start, buy end) to the entry frame',
            ok11, seen11, target=lab(rp, ent))
    b.enemy_marks(t_entry, rel_id)
    b.nothing_after(diverge, [], [])
    return b.settle()


BUILD = {'trade': build_trade, 'retake': build_retake, 'exec': build_exec}


# ---- payload and HTML -------------------------------------------------------------------------------------------
def payload(b):
    """Everything the HTML player needs. Holds coordinates: written only under $VRF_COACH_HOME."""
    sc, rp, r = b.sc, b.rp, b.r
    rr = rp.rounds[r]
    lo = min(b.actual['t0'], b.sim['t0'] if b.sim else b.actual['t0']) - 600
    hi = max(b.actual['t1'], b.sim['t1'] if b.sim else b.actual['t1']) + 600
    players = []
    tracks = {}
    for ps, p in sorted(rp.players.items()):
        players.append({'id': ps, 'team': 'us' if rp.ours(ps) else 'them', 'name': rp.name(ps, LANG),
                        'label': p['eng'], 'short': rp.name(ps, LANG)[:2]})
        tracks[ps] = [[t, None if u is None else round(u, 6), None if v is None else round(v, 6),
                       None if a is None else round(a, 1), bool(al)] for t, u, v, a, al in frames(rp, r, ps, lo, hi)]
    kidx = kill_index(rp, r)
    kills = [{'id': kidx.get((t, k, v)), 't': t, 'killer': k, 'victim': v, 'ku': ku, 'kv': kv, 'vu': vu, 'vv': vv}
             for t, k, v, ku, kv, vu, vv in rp.replay_kills(r)]
    util = []
    for row in rp.con.execute('SELECT util_seq, t, end_t, player_state, kind, u, v, shape, radius_m, angle, length_m '
                              'FROM replay_utility WHERE round_number = ? AND t BETWEEN ? AND ? ORDER BY t', [r - 1, lo - 30000, hi]).fetchall():
        seq, t, end_t, ps, kind, u, v, shape, rad, ang, length = row
        on = rp.con.execute('SELECT on_t, off_t FROM replay_utility_active WHERE round_number = ? AND util_seq = ? ORDER BY on_t',
                            [r - 1, seq]).fetchall()
        util.append({'seq': seq, 't': t, 'end': end_t, 'player': ps, 'kind': kind, 'u': u, 'v': v, 'shape': shape,
                     'r': None if rad is None else rp.m_to_u(rad), 'angle': ang, 'len': None if length is None else rp.m_to_u(length),
                     'on': [list(x) for x in on]})

    def ov(o):
        out = dict(o)
        if 'el' in o:
            e = sc.elements[o['el']]
            out.update({'u': e['uv'][0], 'v': e['uv'][1], 'r': rp.m_to_u(e['r_m']) if e['r_m'] else None})
        if 'actor' in o:
            out['actor'] = rp.by_eng[o['actor']]
        return out

    def moments(ms):
        out = []
        for m in ms:
            x = {'t': m['t'], 'kind': m['kind'], 'slot': m['slot'], 'text': m['_text'], 'real': m['_real'],
                 'actors': [rp.by_eng[a] for a in m['actors'] if a in rp.by_eng]}
            if m.get('_link'):
                a, c, txt = m['_link']
                x['link'] = [rp.by_eng[a], rp.by_eng[c], txt]
            if m.get('_spike'):
                x['spike'] = True
            out.append(x)
        return out
    act = {'t0': b.actual['t0'], 't1': b.actual['t1'], 'moments': moments(b.actual['moments']),
           'overlays': [ov(o) for o in b.pay['actual_overlays']]}
    sim = None
    if b.sim:
        s = b.sim
        sim = {'t0': s['t0'], 't1': s['t1'], 'diverge': s['diverge'], 'moments': moments(s['moments']),
               'edits': {rp.by_eng[e['actor']]: {k: e[k] for k in ('hold', 'go', 'until')} for e in s['edits']},
               'cast': {rp.by_eng[c['actor']]: {'until': c['until']} for c in s['cast']},
               'freeze': s['freeze_ours_at'], 'kills': s['kills'],
               'enemies': {ps: [m['u'], m['v']] for ps, m in b.pay['enemy_marks'].items()},
               'overlays': [ov(o) for o in b.pay['sim_overlays']],
               'band': s['timeline']['band'], 'bars': s['timeline']['bars']}
    note = UNAVAILABLE[b.unavailable[0]].format(**b.unavailable[1]) if b.unavailable else None
    crop = crop_box(b, players, tracks, act, sim)
    T = S.S[LANG]
    title = T['title'].format(name=T['name'][sc.kind], mid=rp.mid, team=rp.team, r=r).replace('（示意）', '')
    return {'title': title, 'kind': sc.kind, 'mode': sc.mode, 'step': STEP_MS, 'm_per_u': 1 / (100 * abs(rp.xm)),
            'map': 'data:image/png;base64,' + base64.b64encode(rp.png.read_bytes()).decode(),
            'crop': crop, 'players': players, 'tracks': tracks, 'kills': kills, 'utility': util,
            'round': {'buy_end': rr['buy_end_ms'], 'plant': rp.plant.get(r, rr['plant_ms']), 'plant_replay': rr['plant_ms'], 'pu': rr['plant_u'], 'pv': rr['plant_v'],
                      'defuse': rr['defuse_ms'], 'explode': rr['explode_ms'], 'end': rr['end_ms']},
            'actual': act, 'sim': sim, 'simNote': note, 'simLabel': SIM_LABEL,
            'static': static_svgs(sc),
            'limit': dict(sc.text[LANG]).get('limit', '')}


def crop_box(b, players, tracks, act, sim, margin=0.12, min_size=0.24):
    """Square map crop holding every moment actor over both windows, the static required elements and overlays."""
    pts = [e['uv'] for e in b.sc.elements if e['uv'] is not None and e['req']]
    for e in b.sc.elements:
        if e['type'] == 'ring':
            rad = b.rp.m_to_u(e['r_m'])
            pts += [(e['uv'][0] - rad, e['uv'][1] - rad), (e['uv'][0] + rad, e['uv'][1] + rad)]
    want = set()
    for view in (act, sim):
        if not view:
            continue
        for m in view['moments']:
            want.update(m['actors'])
        if view is sim:
            want.update(sim['edits'])
            want.update(sim['cast'])
            pts += [tuple(p) for p in sim['enemies'].values()]
    t0 = min(act['t0'], sim['t0'] if sim else act['t0'])
    t1 = max(act['t1'], sim['t1'] if sim else act['t1'])
    for ps in want:
        pts += [(f[1], f[2]) for f in tracks.get(ps, []) if S.pos(f[1], f[2]) and f[4] and t0 <= f[0] <= t1]
    for k in b.rp.replay_kills(b.r):
        if t0 <= k[0] <= t1 and S.pos(*k[3:5]) and S.pos(*k[5:7]) and (k[2] in want):
            pts += [k[3:5], k[5:7]]
    us, vs = [p[0] for p in pts], [p[1] for p in pts]
    span = max(max(us) - min(us), max(vs) - min(vs), min_size)
    size = min(1.0, span * (1 + 2 * margin))
    cx, cy = (min(us) + max(us)) / 2, (min(vs) + max(vs)) / 2
    return [cx - size / 2, cy - size / 2, size]


def static_svgs(sc):
    """The 3.7 static scene, both states x both themes x desktop / phone width; the map href is filled at run time."""
    out = {}
    for theme in S.THEMES:
        for wname, w in S.WIDTHS.items():
            for state in S.STATES:
                svg, _ = S.render(sc, LANG, theme, w, embed=False, state=state)
                out[f'{theme}.{wname}.{state}'] = svg.replace(sc.rp.png.as_uri(), '__MAP__')
    return out


def write_html(b):
    data = payload(b)
    html = TEMPLATE.read_text(encoding='utf-8')
    blob = json.dumps(data, ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/')
    html = html.replace('__TITLE__', S.esc(data['title'])).replace('/*__DATA__*/{}', blob)
    name = f'{b.sc.kind}.{b.rp.mid}.{b.rp.team}.R{b.r}.html'
    (OUT / name).write_text(html, encoding='utf-8')
    return name, data


CHECKPOINT = [('trade', '03a473ff', 'Blue', 13), ('trade', '03a473ff', 'Blue', 17), ('retake', '1a35fead', 'Red', 13),
              ('exec', '03a473ff', 'Blue', 13), ('exec', '03a473ff', 'Blue', 14)]


def report(b):
    sc = b.sc
    print(f'== {sc.kind} {sc.rp.mid} {sc.rp.team} R{sc.r}: static {S.outcome(sc)}, sim '
          f"{'available' if b.sim else 'unavailable: ' + b.unavailable[0]}"
          + (f" ({'hold' if b.sim['edits'] else 'timing only'})" if b.sim else ''))
    for w, ok, dt, hard in b.chk.rows:
        print(f"   {'ok  ' if ok else 'FAIL'} {w}: {dt}")
    for n in b.notes:
        print('   note:', n)
    print('   script bytes (compact JSON):', len(json.dumps(b.script(), separators=(',', ':'))),
          'without checks:', len(json.dumps(dict(b.script(), checks=None), separators=(',', ':'))))


def checkpoint():
    OUT.mkdir(parents=True, exist_ok=True)
    pages, fails = [], 0
    for kind, mid, team, r in CHECKPOINT:
        sc = S.KINDS[kind](S.Replay(mid, team), r)
        b = BUILD[kind](sc)
        report(b)
        fails += sum(1 for _, ok, _, _ in b.chk.rows if not ok)
        name, data = write_html(b)
        (OUT / (Path(name).stem + '.script.json')).write_text(json.dumps(b.script(), ensure_ascii=False, indent=1),
                                                              encoding='utf-8')
        pages.append((name, data['title'], S.outcome(sc), 'sim' if b.sim else b.unavailable[0]))
        print('   ->', OUT / name, f'{(OUT / name).stat().st_size:,} B')
    rows = ''.join(f'<li><a href="{n}">{S.esc(t)}</a> <span>静态图：{o}；模拟：{s}</span></li>' for n, t, o, s in pages)
    (OUT / 'index.html').write_text(
        '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,'
        ' initial-scale=1"><title>动画示意图原型</title><style>body{font:15px/1.6 -apple-system,"PingFang SC",sans-serif;'
        'max-width:720px;margin:24px auto;padding:0 16px;background:#14171c;color:#eef2f6}a{color:#f2b134}span{color:#8b96a1;'
        'display:block;font-size:13px}li{margin:10px 0}@media (prefers-color-scheme:light){body{background:#f6f7f9;'
        'color:#1b1f24}a{color:#9a5800}span{color:#66717d}}</style></head><body><h1>动画示意图原型（AI2-9a）</h1>'
        '<p>检查点 5 个回合。每页有实际动画、模拟动画和静态图。只用本机导出，只在本机。</p>'
        f'<ol>{rows}</ol></body></html>', encoding='utf-8')
    print('index:', OUT / 'index.html', '| failed checks:', fails)
    return fails


def survey():
    """Scripts for every drawn scene of the 3.5 survey: availability, checks, bytes per replay (both teams)."""
    t_start = time.time()
    todo = sorted((mid, team, r, kind) for kind in S.KINDS for mid, team, r in S.candidates(kind))
    cache = {}
    avail = {k: collections.Counter() for k in S.KINDS}
    failed = collections.Counter()
    checked = collections.Counter()
    by_class = collections.Counter()   # (code, class, pass / fail / unavailable)
    per_replay = collections.defaultdict(lambda: [0, 0, 0, [], []])   # script B, scenes, element B, script rows, element rows
    moments = collections.Counter()
    holds = []
    for mid, team, r, kind in todo:
        if (mid, team) not in cache:
            cache = {(mid, team): S.Replay(mid, team)}
        sc = S.KINDS[kind](cache[(mid, team)], r)
        oc = S.outcome(sc)
        if oc in ('dropped', 'not_applicable'):
            continue
        b = BUILD[kind](sc)
        if b.sim:
            avail[kind]['hold' if b.sim['edits'] else 'timing'] += 1
            for e in b.sim['edits']:
                holds.append(((e['go'] - e['hold']) if e['go'] is not None else (b.sim['t1'] - SIM_TAIL_MS - e['hold']),
                              f'{kind} {mid} {team} R{r}'))
        else:
            avail[kind][b.unavailable[0]] += 1
        for (w, ok, _, _), cls in zip(b.chk.rows, b.chk_cls):
            key = w.split(' ')[0] if w.startswith('S1') else w[:40]
            by_class[(key, cls, 'unavailable' if cls == 'AV' else 'pass' if ok else 'fail')] += 1
            if cls == 'AV':          # C3: nothing to check is unavailable, not a pass
                continue
            checked[(kind, key)] += 1
            if not ok:
                failed[(kind, w)] += 1
        moments[(kind, 'actual')] += len(b.actual['moments'])
        if b.sim:
            moments[(kind, 'sim')] += len(b.sim['moments'])
        s = b.script()
        per_replay[mid][0] += len(json.dumps(s, separators=(',', ':')))
        per_replay[mid][3].append(s)
        per_replay[mid][1] += 1
        els = [{'type': e['type'], 'layer': e['layer'], 'role': e['role'], 'uv': [round(e['uv'][0], 5), round(e['uv'][1], 5)],
                'r_m': e['r_m'], 'label': e['label'][0] if e['label'] else None, 'actor': e['actor']}
               for e in sc.elements if e['uv'] is not None]
        per_replay[mid][2] += len(json.dumps(els, separators=(',', ':')))
        per_replay[mid][4].append(els)
    print(f'survey scripts in {time.time() - t_start:.0f} s')
    for kind in S.KINDS:
        print(f'  {kind:6} availability {dict(avail[kind])}; moments actual {moments[(kind, "actual")]} sim {moments[(kind, "sim")]}')
    print('  checks run:', sum(checked.values()), 'failed:', sum(failed.values()),
          'unavailable (AV, nothing to check; not counted as run):', sum(n for (_, c, _), n in by_class.items() if c == 'AV'))
    for cls in ('SV', 'PP', 'INV', 'AV'):
        codes = sorted({k for k, c, _ in by_class if c == cls})
        print(f'    {cls}:', {k: '/'.join(str(by_class[(k, cls, o)]) for o in (('unavailable',) if cls == 'AV' else ('pass', 'fail')))
                              for k in codes})
    for (kind, w), n in sorted(failed.items()):
        print(f'    FAIL {kind}: {n} x {w}')
    sb = sorted(v[0] for v in per_replay.values())
    eb = sorted(v[2] for v in per_replay.values())
    print(f'  script bytes per replay (compact JSON, both teams): min {sb[0]:,} median {statistics.median(sb):,.0f} max {sb[-1]:,}')
    print(f'  both-layer element bytes per replay (compact JSON, 5-decimal uv): min {eb[0]:,} median {statistics.median(eb):,.0f} max {eb[-1]:,}')
    # rough stand-in for column compression: gzip of each replay's rows (DuckDB's own size is TA-2's measurement)
    gz = sorted(len(gzip.compress(json.dumps(v[3] + v[4], separators=(',', ':')).encode(), 9)) for v in per_replay.values())
    print(f'  script + both-layer elements, gzip -9 per replay: min {gz[0]:,} median {statistics.median(gz):,.0f} max {gz[-1]:,}')
    if holds:
        hs = sorted(h for h, _ in holds)
        print(f'  hold durations: n {len(hs)} median {statistics.median(hs) / 1000:.1f} s max {hs[-1] / 1000:.1f} s '
              f'({max(holds)[1]}); over 10 s: {sum(h > 10000 for h in hs)}')
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'script_metrics.json').write_text(json.dumps({
        'availability': {k: dict(v) for k, v in avail.items()},
        'failed_checks': {f'{k}|{w}': n for (k, w), n in failed.items()},
        'checks_run': sum(checked.values()),
        'checks_by_class': {f'{k}|{c}|{o}': n for (k, c, o), n in sorted(by_class.items())},
        'moments': {f'{k}/{v}': n for (k, v), n in moments.items()},
        'bytes_per_replay': {m: {'script': v[0], 'scenes': v[1], 'elements_both_layers': v[2]} for m, v in per_replay.items()},
        'gzip_per_replay': gz,
    }, indent=1), encoding='utf-8')
    return sum(failed.values())


SHOTS = [  # (view, which moment index of that view or None for t0, theme, width)
    ('actual', 1, 'dark', 1280), ('sim', -1, 'dark', 1280), ('static', None, 'dark', 1280),
    ('actual', 1, 'light', 1280), ('sim', -1, 'light', 1280), ('static', None, 'light', 1280), ('actual', 1, 'dark', 390),
]


def shots():
    import layout_audit
    for kind, mid, team, r in CHECKPOINT:
        page = OUT / f'{kind}.{mid}.{team}.R{r}.html'
        data = json.loads(page.read_text(encoding='utf-8').split('<script id="data" type="application/json">', 1)[1]
                          .split('</script>', 1)[0])
        for view, mi, theme, w in SHOTS:
            v = data['actual'] if view == 'actual' else data['sim']
            if view == 'sim' and not v:
                continue
            q = f'view={view}&theme={theme}'
            if v and mi is not None and v['moments']:
                q += f"&t={v['moments'][mi]['t']}"
            target = OUT / f'{page.stem}.{view}.{theme}.{"phone" if w < 600 else "desktop"}.png'
            if w < 600:
                with tempfile.TemporaryDirectory() as td:
                    frame = Path(td) / 'frame.html'
                    frame.write_text(FRAME_HTML.format(src=page.as_uri() + '?' + q, w=w, h=1500), encoding='utf-8')
                    layout_audit._chrome([f'--window-size={w + 10},1500', '--virtual-time-budget=2500', f'--screenshot={target}',
                                          frame.as_uri()])
            else:
                layout_audit._chrome([f'--window-size={w},900', '--virtual-time-budget=2500', f'--screenshot={target}',
                                      page.as_uri() + '?' + q])
            print('  ', target.name, target.exists())


# ---- browser self-test (headless Chrome, virtual time) ------------------------------------------------------
SELFTEST_JS = r"""
<script>
(async () => {
  const P = window.__proto, out = { views: {} }, sleep = (n) => new Promise((r) => setTimeout(r, n));
  const btn = (v) => document.querySelector(`#views button[data-view="${v}"]`);
  out.start = P.state().view;
  out.disabled = { actual: btn('actual').disabled, sim: btn('sim').disabled, static: btn('static').disabled };
  out.note = document.getElementById('note').hidden ? '' : document.getElementById('note').textContent;
  out.overflow = document.documentElement.scrollWidth - innerWidth; out.innerWidth = innerWidth;
  if (new URLSearchParams(location.search).get('mode') === 'full') {
    for (const v of ['actual', 'sim']) {
      if (btn(v).disabled) { P.setView(v); out.views[v] = { refused: P.state().view !== v }; continue; }
      P.setView(v); P.seek(P.state().t0); P.setSpeed(4);
      const ms = P.moments(v), stops = [];
      for (let i = 0; i < ms.length + 2; i++) {
        P.play(); let w = 0; await sleep(20);
        while (P.state().playing && w < 50000) { await sleep(20); w++; }
        const s = P.state(); stops.push(s.T); if (s.T >= s.t1) break;
      }
      const { t0, t1 } = P.state(), r = document.getElementById('scrub'), mid = Math.round((t0 + t1) / 2);
      r.value = String(mid); r.dispatchEvent(new Event('input', { bubbles: true }));
      const afterRange = P.state().T;
      const clicks = [...document.querySelectorAll('#moments button')].map((b) => { b.click(); return P.state().T; });
      P.seek(t0); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
      const keyNext = P.state().T;
      let stored = null; try { stored = localStorage.getItem('vrf-coach.schematic-view'); } catch (e) { stored = 'blocked'; }
      out.views[v] = { t0, t1, moments: ms, stops, mid, afterRange, step: Number(r.step) || 1, clicks, keyNext, stored };
    }
    out.own = P.checkOwnTracks();
  }
  P.setView('static');
  out.staticSvg = !!document.querySelector('#svgbox svg');
  const pre = document.createElement('pre'); pre.id = 'selftest'; pre.textContent = JSON.stringify(out);
  document.body.appendChild(pre);
  if (parent !== window) parent.postMessage({ selftest: out }, '*');
})();
</script>
"""

# headless Chrome clamps small windows (phone widths come out ~500 px wide): phone runs go through a fixed-width iframe
FRAME_HTML = ('<!doctype html><html><head><meta charset="utf-8"><style>body{{margin:0;background:#1b1f27}}'
              'iframe{{border:0;display:block}}</style></head><body><iframe src="{src}" width="{w}" height="{h}"></iframe>'
              '<script>addEventListener("message",e=>{{const p=document.createElement("pre");p.id="selftest";'
              'p.textContent=JSON.stringify(e.data.selftest);document.body.appendChild(p)}})</script></body></html>')


def _selftest_run(page, query, extra=(), width=1280):
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td) / page.name
        # headless virtual time delivers no animation frames: drive the page's own tick() from timers instead
        shim = '<script>window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);</script>'
        html = page.read_text(encoding='utf-8').replace('<head>', '<head>' + shim, 1)
        tmp.write_text(html.replace('</body>', SELFTEST_JS + '</body>', 1), encoding='utf-8')
        prof = Path(td) / 'profile'
        url, win = tmp.as_uri() + '?' + query, width
        if width < 600:
            frame = Path(td) / 'frame.html'
            frame.write_text(FRAME_HTML.format(src=url, w=width, h=900), encoding='utf-8')
            url, win = frame.as_uri(), 800
        r = layout_audit_chrome([f'--user-data-dir={prof}', f'--window-size={win},900', '--virtual-time-budget=240000',
                                 *extra, '--dump-dom', url])
    m = re.search(r'<pre id="selftest">(.*?)</pre>', r.stdout, re.S)
    if not m:
        return None
    return json.loads(m.group(1).replace('&quot;', '"').replace('&amp;', '&').replace('&lt;', '<').replace('&gt;', '>'))


def layout_audit_chrome(args):
    import layout_audit
    return layout_audit._chrome(args)


def selftest():
    """Drive every checkpoint page: auto-pause at each moment, scrubber, moment list, keyboard, stored view, own
    tracks, the disabled simulation tab, ?noreplay=1, prefers-reduced-motion and phone width."""
    fails = []

    def expect(ok, what):
        print(f"   {'ok  ' if ok else 'FAIL'} {what}")
        if not ok:
            fails.append(what)

    for kind, mid, team, r in CHECKPOINT:
        page = OUT / f'{kind}.{mid}.{team}.R{r}.html'
        data = json.loads(page.read_text(encoding='utf-8').split('<script id="data" type="application/json">', 1)[1]
                          .split('</script>', 1)[0])
        print(f'== {page.stem}')
        res = _selftest_run(page, 'mode=full')
        expect(res is not None, 'page ran the self-test')
        if res is None:
            continue
        expect(res['start'] == 'actual', f"starts on the actual animation (got {res['start']})")
        expect(res['disabled']['sim'] == (data['sim'] is None), 'simulation tab disabled exactly when unavailable')
        if data['sim'] is None:
            expect(res['views'].get('sim', {}).get('refused') is True, 'switching to the disabled simulation is refused')
            expect(bool(res['note']), f"unavailable reason shown: {res['note'][:60]}")
        for v, vr in res['views'].items():
            if 'stops' not in vr:
                continue
            want = sorted({t for t in vr['moments'] if vr['t0'] < t <= vr['t1']})
            if not want or want[-1] != vr['t1']:
                want.append(vr['t1'])
            expect(vr['stops'] == want, f'{v}: auto-pause stops at every moment then the end ({len(want)} stops)')
            expect(abs(vr['afterRange'] - vr['mid']) <= vr['step'], f'{v}: scrubber seeks ({vr["afterRange"] - vr["mid"]} ms)')
            expect(vr['clicks'] == vr['moments'], f'{v}: clicking each listed moment seeks to it')
            nxt = next((t for t in vr['moments'] if t > vr['t0'] + 1), vr['t1'])
            expect(vr['keyNext'] == nxt, f'{v}: arrow key jumps to the next moment')
            expect(vr['stored'] == v, f'{v}: view choice stored locally')
        if data['sim'] is not None:
            o = res['own']
            expect(o['maxOffTrackMeters'] <= 0.01 and o['enemyMoves'] == 0 and o['badKills'] == 0,
                   f"simulation: {o['samples']} samples, max {o['maxOffTrackMeters']:.2e} m off own track, "
                   f"{o['enemyMoves']} enemy moves, {o['badKills']} kills after the divergence")
        expect(res['staticSvg'], 'static view renders its SVG')
        nr = _selftest_run(page, 'noreplay=1')
        expect(nr is not None and nr['start'] == 'static' and nr['disabled']['actual'] and nr['disabled']['sim']
               and nr['staticSvg'] and bool(nr['note']), '?noreplay=1: static only, with a note')
        rm = _selftest_run(page, '', ['--force-prefers-reduced-motion'])
        expect(rm is not None and rm['start'] == 'static', 'prefers-reduced-motion starts on the static view')
        ph = _selftest_run(page, '', width=390)
        expect(ph is not None and ph['innerWidth'] == 390 and ph['overflow'] <= 0,
               f"phone width 390: no horizontal scroll (viewport {ph and ph['innerWidth']} px, overflow {ph and ph['overflow']} px)")
    print('self-test failures:', len(fails))
    return len(fails)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--survey', action='store_true')
    ap.add_argument('--shots', action='store_true')
    ap.add_argument('--selftest', action='store_true')
    args = ap.parse_args()
    if args.selftest:
        sys.exit(1 if selftest() else 0)
    if args.survey:
        sys.exit(1 if survey() else 0)
    if args.shots:
        shots()
        return
    sys.exit(1 if checkpoint() else 0)


if __name__ == '__main__':
    main()
