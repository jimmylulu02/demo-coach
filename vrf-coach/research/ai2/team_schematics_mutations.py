"""Tampered sources for team_schematics (TA-2a acceptance 5, 6): every source-checked element kind, each side on its
own, and one failure per animation check. The cases run on the import tables of the 13 local matches inside a
transaction that is rolled back. The engine test runs the same SQL (engine/tests/schematics.rs) and must store the same
row; both sides judge the outcome on their own.

    python research/ai2/team_schematics.py --mutations

tests/golden/team_schematics/mutations.json holds no coordinates: shifts are relative, players are engine labels.
"""
import collections
import json

import schematics as S
import team_schematics as T

OUT = T.GOLDEN / 'mutations.json'
PER_KIND = 12   # scenes per element kind
PER_CHECK = 6   # scenes per animation check and scene kind
NEAR_MS = 250   # movement rows around a frame: more than the 200 ms the witness may look at

PLAYER = "(SELECT player_state FROM players WHERE team || ' ' || agent_en = '{who}')"
UNIT = '(SELECT abs(x_multiplier) * 100 FROM replay_transform)'  # 1 m in map units
FRAME = f'round_number = {{n}} AND t = {{t}} AND player_state = {PLAYER}'
MOVES = f'player_state = {PLAYER} AND time_ms BETWEEN {{t}} - {NEAR_MS} AND {{t}} + {NEAR_MS}'
KILL = f'round_number = {{n}} AND t = {{t}} AND victim = {PLAYER}'
UTIL = 'round_number = {n} AND util_seq = {seq}'
# the two designated witness rows of a (player, t): the first raw row after t and the last raw row before the row the
# frame was copied from, each within one step of t (ruling 5, fix round 2 F4b)
DESIGNATED = (f'(SELECT min(time_ms) FROM player_movement WHERE player_state = {PLAYER} AND time_ms > {{t}} '
              f'AND time_ms <= {{t}} + {S.WITNESS_MS}), '
              f'(SELECT max(time_ms) FROM player_movement WHERE player_state = {PLAYER} AND time_ms >= {{t}} - {S.WITNESS_MS} '
              f'AND time_ms < (SELECT max(time_ms) FROM player_movement WHERE player_state = {PLAYER} AND time_ms <= {{t}}))')
OPS = {
    'frame': f'UPDATE replay_frames SET u = u + {{m}} * {UNIT} WHERE {FRAME}',
    'frame_gone': f'DELETE FROM replay_frames WHERE {FRAME}',
    'frame_dead': f'UPDATE replay_frames SET alive = false WHERE {FRAME}',
    'frame_blank': f'UPDATE replay_frames SET u = NULL, v = NULL WHERE {FRAME}',  # alive, without a position
    # fix round 2, F1b: one coordinate alone is no position
    'frame_u_blank': f'UPDATE replay_frames SET u = NULL WHERE {FRAME}',
    'frame_v_blank': f'UPDATE replay_frames SET v = NULL WHERE {FRAME}',
    'frames_gone': f'DELETE FROM replay_frames WHERE round_number = {{n}} AND t BETWEEN {{t}} AND {{t2}} '
                   f'AND player_state = {PLAYER}',
    'moves': f'UPDATE player_movement SET pos_y = pos_y + {{m}} * 100 WHERE {MOVES}',
    'moves_near': f'UPDATE player_movement SET pos_y = pos_y + {{m}} * 100 WHERE player_state = {PLAYER} AND time_ms '
                  'BETWEEN {t} - 100 AND {t} + 100',  # only this frame's neighbours, not those of the drawn ones
    'no_moves': f'DELETE FROM player_movement WHERE {MOVES}',
    'copied_only': f'DELETE FROM player_movement WHERE {MOVES} AND time_ms <> (SELECT max(time_ms) FROM '
                   f'player_movement WHERE player_state = {PLAYER} AND time_ms <= {{t}})',
    # fix round 2, F4b: both designated witness rows stay but lose a coordinate; no farther row may stand in
    'witness_blank': f'UPDATE player_movement SET pos_y = NULL WHERE player_state = {PLAYER} AND time_ms IN ({DESIGNATED})',
    'kill': f'UPDATE replay_kills SET {{side}}_u = {{side}}_u + {{m}} * {UNIT} WHERE {KILL}',
    'kill_event': f'UPDATE kill_events SET {{side}}_{{axis}} = {{side}}_{{axis}} + {{m}} * 100 WHERE round_number = {{n}} '
                  f'AND time_ms = {{t}} AND victim = {PLAYER}',
    'kill_inside': f'INSERT INTO replay_kills (round_number, t, victim) VALUES ({{n}}, {{t}}, {PLAYER})',
    'kill_unknown': 'INSERT INTO replay_kills (round_number, t, victim, victim_u, victim_v) '
                    f'SELECT {{n}}, {{t}}, {PLAYER}, plant_u, plant_v FROM replay_rounds WHERE round_number = {{n}}',
    'kill_gone': f'DELETE FROM replay_kills WHERE {KILL}',
    'kill_v_blank': f'UPDATE replay_kills SET {{side}}_v = NULL WHERE {KILL}',
    'deaths_gone': "DELETE FROM replay_kills WHERE round_number = {n} AND t >= {t} AND victim IN "
                   "(SELECT player_state FROM players WHERE team = '{team}')",
    'spike': f'UPDATE replay_rounds SET plant_u = plant_u + {{m}} * {UNIT} WHERE round_number = {{n}}',
    'spike_plant': 'UPDATE round_plants SET x = x + {m} * 100 WHERE round_number = {n}',
    'spike_v_blank': 'UPDATE replay_rounds SET plant_v = NULL WHERE round_number = {n}',
    'spike_event': "DELETE FROM spike_events WHERE kind = 'spikePlanted' AND t = "
                   '(SELECT plant_ms FROM replay_rounds WHERE round_number = {n})',
    'util': f'UPDATE replay_utility SET u = u + {{m}} * {UNIT} WHERE {UTIL}',
    'util_v_blank': f'UPDATE replay_utility SET v = NULL WHERE {UTIL}',
    'util_record': f'UPDATE tactic_utility SET y = y + {{m}} * 100 WHERE round_number = {{n}} AND time_ms = {{t}} '
                   f"AND player_state = {PLAYER} AND kind = '{{kind}}'",
    'util_all': f'UPDATE replay_utility SET u = u + {{m}} * {UNIT} WHERE round_number = {{n}}',
    'util_add': 'INSERT INTO replay_utility (round_number, util_seq, t, player_state, kind, u, v, lane) SELECT {n}, {seq}, '
                f"{{t}}, {PLAYER}, '{{kind}}', plant_u, plant_v, plant_site FROM replay_rounds WHERE round_number = {{n}}",
    'record_add': 'INSERT INTO tactic_utility (round_number, time_ms, player_state, kind, lane, x, y) SELECT {n}, {t}, '
                  f"{PLAYER}, '{{kind}}', plant_site, x, y FROM round_plants WHERE round_number = {{n}}",
    'retake_flags': 'UPDATE team_retake_facts SET util_before = {a}, first_alone = {b} WHERE round_number = {n} '
                    "AND team = '{team}'",
    'exec_kinds': "UPDATE team_exec_facts SET exec_kinds = {a} WHERE round_number = {n} AND team = '{team}'",
    'entry_time': "UPDATE team_exec_facts SET entry_ms = entry_ms + {ms} WHERE round_number = {n} AND team = '{team}'",
}
PROBES = {
    'frame': f'SELECT u, v FROM replay_frames WHERE {FRAME}',
    'kill': f'SELECT {{side}}_u, {{side}}_v FROM replay_kills WHERE {KILL}',
    'spike': 'SELECT plant_u, plant_v FROM replay_rounds WHERE round_number = {n}',
    'util': f'SELECT u, v FROM replay_utility WHERE {UTIL}',
}


def used_tracks(rp, r, sim):
    """[(actor, start, end)] that S11 checks: each hold edit from hold to until; for the timing-only execute the
    unchanged entrant from max(D, buy_end) to its entry frame (fix round F1)."""
    if sim['edits']:
        return [(e['actor'], e['hold'], e['until']) for e in sim['edits']]
    start = max(sim['diverge'], rp.rounds[r]['buy_end_ms'])
    return [(c['actor'], start, c['until']) for c in sim['cast'] if c['until'] is not None]


def at_probe(row, typ, layer, uv):
    """Stored elements of one type and layer at a position (stored at 5 decimals)."""
    return sum(e['type'] == typ and e['layer'] == layer and e['uv'] is not None
               and all(abs(a - b) <= 6e-6 for a, b in zip(e['uv'], uv)) for e in row['elements'] or [])


def caught(case, row, base, uv):
    """None when the outcome is right, else what is wrong."""
    want = case['want']
    if row is None:
        return 'the unit became not applicable'
    if 'element' in want:
        if row['status'] == 'dropped':
            return None
        n, before = at_probe(row, *want['element'], uv), at_probe(base, *want['element'], uv)
        # the tampered position itself must be gone; on the other side one element less sits at the drawn position
        gone = n == 0 if want['drawn'] else n < before
        return None if gone else 'TAMPERED ROW STILL DRAWN'
    sim, why = (row['script'] or {}).get('sim'), (row['script'] or {}).get('sim_unavailable')
    if 'sim' in want:
        if row['status'] != 'drawn' or row['script'] is None:
            return f'static or script lost: {row["status"]} {row["script_reason"]}'
        changed = [f for f in want.get('same', []) if row[f] != base[f]]
        if changed:
            return f'{changed[0]} changed'
        if sim is None:
            return None if why in want['sim'] else f'sim_unavailable {why}'
        other = want.get('hold') and all((e['actor'], e['hold']) != tuple(want['hold']) for e in sim['edits'])
        return None if other else 'the simulation still uses the tampered row'
    for field, value in want['row'].items():
        if row[field] != value:
            return f'{field} is {row[field]}'
    for field in want.get('same', []):
        if row[field] != base[field]:
            return f'{field} changed'
    for code, result in want.get('checks', {}).items():
        if sorted({x[3] for x in row['checks'] if code in (x[0], f'{x[0]} {x[1]}')}) != [result]:
            return f'{code} is not {result}'
    return None


class Cases:
    def __init__(self):
        self.rows, self.bad, self.count = [], [], collections.Counter()
        self.mid = self.keep = None

    def add(self, name, key, want, *ops, probe=None, probe_first=False):
        """Run one case; `key` is the scene, ops are [op, parameters]. The probe reads the drawn position after the
        ops, or before them (`probe_first`) when an op clears it."""
        team, kind, r = key
        case = {'replay': self.mid, 'scene': [team, kind, r], 'name': name, 'ops': [list(o) for o in ops], 'probe': probe,
                'want': want}
        if probe_first:
            case['probe_first'] = True
        con = S._CON[self.mid]
        con.execute('BEGIN')
        try:
            probed = lambda: con.execute(PROBES[probe[0]].format(**probe[1])).fetchone() if probe else None  # noqa: E731
            uv = probed() if probe_first else None
            for op, args in ops:
                n = con.execute(OPS[op].format(**args)).fetchone()[0]
                assert n > 0, (name, key, op, 'changed nothing')
            uv = uv if probe_first else probed()
            row = T.scene(S.Replay(self.mid, team), kind, r)[0]
        finally:
            con.execute('ROLLBACK')
        wrong = caught(case, row, self.keep[key][0], uv)
        if wrong:
            self.bad.append((self.mid, key, name, wrong))
        self.count[name] += 1
        case['sha256'] = T.digest(row)
        self.rows.append(case)

    # ---- elements ---------------------------------------------------------------------------------------------
    def element_kinds(self, limit):
        for key, (row, sc, b) in self.keep.items():
            if b is None:
                continue
            team, kind, r = key
            eng = lambda ps: sc.rp.players[ps]['eng']  # noqa: E731,B023
            seen = set()
            for e in sc.elements:
                s = e['src']
                if s is None:
                    continue
                tag = (kind, S.source_code(e), e['layer'], e['type'], e['role'], 'req' if e['req'] else 'opt')
                if tag in seen or limit[tag] >= PER_KIND:
                    continue
                seen.add(tag)
                limit[tag] += 1
                name = ' '.join(tag)
                n = r - 1
                drawn = {'element': [e['type'], e['layer']], 'drawn': True}
                other = {'element': [e['type'], e['layer']], 'drawn': False}
                if s['kind'] == 'frame':
                    at = {'n': n, 't': s['t'], 'who': eng(s['ps'])}
                    for m in (1, 3):
                        self.add(f'{name}: frame {m} m', key, drawn, ['frame', {**at, 'm': m}], probe=['frame', at])
                    self.add(f'{name}: movement 3 m', key, other, ['moves', {**at, 'm': 3}], probe=['frame', at])
                    if limit[tag] == 1:
                        for op in ('no_moves', 'copied_only', 'witness_blank'):
                            self.add(f'{name}: {op}', key, other, [op, at], probe=['frame', at])
                        self.add(f'{name}: frame_v_blank', key, drawn, ['frame_v_blank', at], probe=['frame', at],
                                 probe_first=True)
                elif s['kind'] == 'kill':
                    side, ps = s['who'], s[s['who']]
                    at = {'n': n, 't': s['t'], 'who': eng(s['victim']), 'side': side}
                    # fix round F4: 1 m is inside the 2.7 m consistency check, so only the movement witness catches it
                    for m in (1, 3):
                        self.add(f'{name}: replay_kills {m} m', key, drawn, ['kill', {**at, 'm': m}], probe=['kill', at])
                    self.add(f'{name}: kill_events 3 m', key, other, ['kill_event', {**at, 'axis': 'x', 'm': 3}],
                             probe=['kill', at])
                    # the witness side: the movement rows of the drawn player around the kill
                    moved = {'n': n, 't': s['t'], 'who': eng(ps)}
                    self.add(f'{name}: movement 3 m', key, other, ['moves', {**moved, 'm': 3}], probe=['kill', at])
                    if limit[tag] == 1:
                        for op in ('no_moves', 'copied_only', 'witness_blank'):
                            self.add(f'{name}: {op}', key, other, [op, moved], probe=['kill', at])
                        self.add(f'{name}: kill_v_blank', key, drawn, ['kill_v_blank', at], probe=['kill', at],
                                 probe_first=True)
                    f = sc.rp.frame(r, ps, s['t'])
                    # away from the drawn position, so that the own frame really is 3 m off
                    away = 3 if f[1] >= e['uv'][0] else -3
                    self.add(f'{name}: own frame 3 m', key, other,
                             ['frame', {'n': n, 't': f[0], 'who': eng(ps), 'm': away}], probe=['kill', at])
                elif s['kind'] == 'spike':
                    for m in (1, 3):
                        self.add(f'{name}: replay_rounds {m} m', key, drawn, ['spike', {'n': n, 'm': m}], probe=['spike', {'n': n}])
                    self.add(f'{name}: round_plants 3 m', key, other, ['spike_plant', {'n': n, 'm': 3}], probe=['spike', {'n': n}])
                    self.add(f'{name}: spike event gone', key, other, ['spike_event', {'n': n}], probe=['spike', {'n': n}])
                    if limit[tag] == 1:
                        self.add(f'{name}: spike_v_blank', key, drawn, ['spike_v_blank', {'n': n}], probe=['spike', {'n': n}],
                                 probe_first=True)
                else:
                    u = next(u for u in sc.rp.utility(r, s['t0'], s['t1']) if u['util_seq'] == s['seq'])
                    at = {'n': n, 'seq': s['seq']}
                    for m in (1, 3):
                        self.add(f'{name}: replay_utility {m} m', key, drawn, ['util', {**at, 'm': m}], probe=['util', at])
                    self.add(f'{name}: tactic_utility 3 m', key, other,
                             ['util_record', {'n': n, 't': u['t'], 'who': eng(u['player_state']), 'kind': u['kind'], 'm': 3}],
                             probe=['util', at])
                    if limit[tag] == 1:
                        self.add(f'{name}: util_v_blank', key, drawn, ['util_v_blank', at], probe=['util', at],
                                 probe_first=True)

    # ---- animation ----------------------------------------------------------------------------------------------
    def animation(self, limit):
        for key, (row, sc, b) in self.keep.items():
            if b is None or b.sim is None:
                continue
            team, kind, r = key
            n, rp, sim = r - 1, sc.rp, row['script']['sim']
            variant = kind if kind != 'exec' else 'exec hold' if sim['edits'] else 'exec timing'
            failed, gap = {'sim': ['check_failed']}, {'sim': ['track_gap']}
            # S10: a hold point that is not itself a drawn element (retake holds are the drawn waiting rings)
            if kind != 'retake' and sim['edits'] and limit[variant, 'S10'] < PER_CHECK:
                limit[variant, 'S10'] += 1
                e = sim['edits'][0]
                at = {'n': n, 't': e['hold'], 'who': e['actor']}
                # another recorded frame may take the hold's place, or no frame passes the spot in time any more
                moved = {'sim': ['check_failed', 'spot_not_on_track', 'hold_before_window'], 'hold': [e['actor'], e['hold']]}
                for m in (1, 3):
                    self.add(f'S10 {variant}: frame {m} m', key, moved, ['frame', {**at, 'm': m}])
                self.add(f'S10 {variant}: movement 3 m', key, failed, ['moves', {**at, 'm': 3}])
                for op in ('no_moves', 'copied_only', 'witness_blank'):
                    self.add(f'S10 {variant}: {op}', key, failed, [op, at])
            # S11: a frame inside the used track (fix round F1: the timing-only execute from max(D, buy_end))
            inner = [(who, f[0]) for who, a, z in used_tracks(rp, r, sim) for f in T.A.frames(rp, r, rp.by_eng[who], a, z)
                     if a < f[0] < z]
            if inner and limit[variant, 'S11'] < PER_CHECK:
                limit[variant, 'S11'] += 1
                who, t = inner[len(inner) // 2]
                at = {'n': n, 't': t, 'who': who}
                for m in (1, 3):
                    self.add(f'S11 {variant}: frame {m} m', key, failed, ['frame', {**at, 'm': m}])
                self.add(f'S11 {variant}: movement 3 m', key, failed, ['moves_near', {**at, 'm': 3}])
                for op in ('no_moves', 'copied_only', 'witness_blank'):
                    self.add(f'S11 {variant}: {op}', key, failed, [op, at])
                for op in ('frame_gone', 'frame_dead', 'frame_blank', 'kill_inside', 'frame_u_blank', 'frame_v_blank'):
                    self.add(f'S11 {variant}: {op}', key, gap, [op, at])
            # S14: a frame marker of an enemy
            kill = sim['enemy_kill'] and next(k for k in rp.kill_events(r) if k['kill_id'] == sim['enemy_kill'])
            marks = [(p['eng'], f[0]) for ps, p in rp.players.items() if not rp.ours(ps) and not (kill and kill['killer'] == ps)
                     for f in [rp.fresh(r, ps, sim['enemies_at'])] if f]
            if marks and limit[variant, 'S14'] < PER_CHECK:
                limit[variant, 'S14'] += 1
                who, t = marks[0]
                at = {'n': n, 't': t, 'who': who}
                for m in (1, 3):
                    self.add(f'S14 {variant}: frame {m} m', key, failed, ['frame', {**at, 'm': m}])
                self.add(f'S14 {variant}: movement 3 m', key, failed, ['moves', {**at, 'm': 3}])
                for op in ('no_moves', 'copied_only', 'witness_blank'):
                    self.add(f'S14 {variant}: {op}', key, failed, [op, at])

    def review_tracks(self, done):
        """Fix round F1: the review's counterexamples (abedee9) on the used track of 03a473ff Blue R14, a timing-only
        execute (Waylay), and the same table on one hold simulation. The static scene must not change. A frame moved
        before D is out of scope: before D the simulation is the replay, which the replay parity tests check, not
        S11."""
        failed, gap = {'sim': ['check_failed']}, {'sim': ['track_gap']}
        static = ['status', 'mode', 'coverage', 'subject', 'anchor_ms', 'elements', 'near', 'inputs']
        for key, (row, sc, b) in self.keep.items():
            if b is None or b.sim is None:
                continue
            team, kind, r = key
            n, rp, sim = r - 1, sc.rp, row['script']['sim']
            if (self.mid, key) == ('03a473ff', ('Blue', 'exec', 14)):
                assert not sim['edits'], 'the review scene is timing only'
                variant = 'timing'
            elif sim['edits'] and kind != 'trade' and not done['F1 hold']:
                variant = 'hold'  # trade holds are one frame long: hold = until
            else:
                continue
            who, a, z = used_tracks(rp, r, sim)[0]  # a retake may re-time several players: the first one
            seg = [f[0] for f in T.A.frames(rp, r, rp.by_eng[who], a, z)]
            drawn = {e['src']['t'] for e in sc.elements if e['src'] and e['src']['kind'] == 'frame'
                     and e['src']['ps'] == rp.by_eng[who]}
            # the gap at the start: 13 frames on the timing track (the review's case). A hold track is only 6-7 frames
            # long and its first frame is S10's, so there every frame between the hold frame and the end frame goes.
            first, gone = (seg[1:-1], 'every frame after the hold') if variant == 'hold' else (seg[:13], '13 frames at the start')
            mid = seg[len(seg) // 2]
            # the end frame stays, and no frame of the static scene is touched
            if len(first) < (3 if variant == 'hold' else 13) or seg[-1] in first or drawn & set(first + [mid]):
                assert variant == 'hold', ('the review scene', len(seg), drawn & set(first + [mid]))
                continue
            done['F1 hold'] += variant == 'hold'
            at = {'n': n, 't': mid, 'who': who}
            name = f'S11 review {variant}'
            keep = lambda want: {**want, 'same': static}  # noqa: E731
            self.add(f'{name}: {gone}', key, keep(gap),
                     ['frames_gone', {'n': n, 't': first[0], 't2': first[-1], 'who': who}])
            self.add(f'{name}: no position inside', key, keep(gap), ['frame_blank', at])
            self.add(f'{name}: death inside', key, keep(gap), ['kill_inside', at])
            self.add(f'{name}: frame 3 m inside', key, keep(failed), ['frame', {**at, 'm': 3}])
            self.add(f'{name}: one frame gone (control)', key, keep(gap), ['frame_gone', at])
            # fix round 2: the re-check's cases. One coordinate is no position (F1b); the frame's two designated
            # witness rows without a position are no witness, a farther row never stands in (F4b)
            self.add(f'{name}: no u inside', key, keep(gap), ['frame_u_blank', at])
            self.add(f'{name}: no v inside', key, keep(gap), ['frame_v_blank', at])
            self.add(f'{name}: witness rows without a position', key, keep(failed), ['witness_blank', at])

    def review_witness(self, done):
        """Fix round 2, F4b, the re-check's case: on 03a473ff, Blue Waylay's death in R13. Both of its designated
        witness rows lose pos_y; S2 of that death fails and the scene is dropped, as for any failed hard check."""
        if self.mid != '03a473ff':
            return
        for key, (row, sc, b) in self.keep.items():
            team, kind, r = key
            if (team, r) != ('Blue', 13) or b is None:
                continue
            for i, e in enumerate(sc.elements):
                s = e['src']
                if not (s and s['kind'] == 'kill' and S.source_code(e) == 'S2' and s['who'] == 'victim'
                        and sc.rp.players[s['victim']]['eng'] == 'Blue Waylay'):
                    continue
                assert e['req'], 'the death is a required element'
                done['F4b review'] += 1
                self.add(f'S2 review {kind}: Blue Waylay witness rows without a position', key,
                         {'row': {'status': 'dropped'}, 'checks': {f'S2 {i}': 'fail'}},
                         ['witness_blank', {'t': s['t'], 'who': 'Blue Waylay'}])

    # ---- moments, empty sets and copy inputs ----------------------------------------------------------------------
    def fixtures(self, done):
        static = ['status', 'mode', 'coverage', 'subject', 'anchor_ms', 'elements', 'near', 'inputs']
        lost = {'script': None, 'script_reason': 'moment_check_failed'}
        for key, (row, sc, b) in self.keep.items():
            if b is None:
                continue
            team, kind, r = key
            n, rp = r - 1, sc.rp
            codes = {(x[0], x[1]): x for x in row['checks']}
            if kind == 'trade' and ('S13', 'entry') in codes and done['S13 entry'] < 3:
                entry = next(m['t'] for m in row['script']['actual']['moments'] if m['kind'] == 'entry')
                if row['script']['actual']['t0'] <= entry - 1500:
                    done['S13 entry'] += 1
                    self.add('S13 trade: entry time', key, {'row': lost, 'same': static, 'checks': {'S13 entry': 'fail'}},
                             ['entry_time', {'n': n, 'team': team, 'ms': -1500}])
            if kind == 'retake':
                plant = row['inputs']['window'][0]
                who = row['subject']['arrivals'][0]
                if done['S13 death'] < 3:
                    done['S13 death'] += 1
                    self.add('S13 retake: death without a kill event', key,
                             {'row': lost, 'same': static, 'checks': {'S13 death': 'fail'}},
                             ['kill_unknown', {'n': n, 't': plant + 1, 'who': who}])
                if codes[('S13', 'death')][2] == 'SV' and done['AV death'] < 3 and \
                        not any(m['kind'] == 'anchor_death' for m in row['script']['actual']['moments']):
                    done['AV death'] += 1
                    self.add('zero witness, retake deaths', key, {'row': {'status': 'drawn'}, 'checks': {'S13 death': 'unavailable'}},
                             ['deaths_gone', {'n': n, 't': plant, 'team': team}])
                if done['flags'] < 1:
                    done['flags'] += 1
                    for a, b_ in (('NULL', 'NULL'), ('true', 'true')):
                        v = {'NULL': None, 'true': True}
                        self.add(f'retake flags {a}', key,
                                 {'row': {'inputs': {**row['inputs'], 'util_before': v[a], 'first_alone': v[b_]}},
                                  'same': [c for c in T.COLUMNS if c != 'inputs']},
                                 ['retake_flags', {'n': n, 'team': team, 'a': a, 'b': b_}])
                if (self.mid, team, r) == ('03a473ff', 'Red', 14):
                    t = sum(row['inputs']['window']) // 2
                    assert row['inputs']['effects'] == []
                    eff = {'util_seq': 9001, 't': t, 'kind': 'flash', 'actor': who}
                    at = {'n': n, 'seq': 9001, 't': t, 'who': who, 'kind': 'flash'}
                    rest = [c for c in T.COLUMNS if c != 'inputs']
                    for name, seen, ops in (('stream only', False, [['util_add', at]]),
                                            ('stream and record', True, [['util_add', at], ['record_add', at]])):
                        want = {**row['inputs'], 'effects': [{**eff, 'witnessed': seen}], 'reason': None}
                        self.add(f'R14 flash, {name}', key, {'row': {'inputs': want}, 'same': rest}, *ops)
                    self.add('R14 flash, record only', key, {'row': {'inputs': row['inputs']}, 'same': rest}, ['record_add', at])
            if kind == 'exec':
                kinds = {e['type'] for e in row['elements']}
                if 'util' in kinds and done['AV util'] < 3:
                    done['AV util'] += 1
                    self.add('zero witness, execute utility', key,
                             {'row': {'status': 'drawn', 'script_reason': None}, 'checks': {'S13 util': 'unavailable', 'S8': 'fail'}},
                             ['util_all', {'n': n, 'm': 1}])
                if row['subject']['kill_id'] is not None and done['AV kill'] < 3:
                    k = next(x for x in rp.kill_events(r) if x['kill_id'] == row['subject']['kill_id'])
                    later = [x for x in rp.kill_events(r) if x['victim_team'] == team and x['time_ms'] > k['time_ms']]
                    if not later:
                        done['AV kill'] += 1
                        self.add('zero witness, related kill', key,
                                 {'row': {'status': 'drawn'}, 'checks': {'S13 kill': 'unavailable', 'E6': 'fail'}},
                                 ['kill_gone', {'n': n, 't': k['time_ms'], 'who': rp.players[k['victim']]['eng']}])
                if done['kinds'] < 1:
                    done['kinds'] += 1
                    self.add('execute flags unknown', key,
                             {'row': {'inputs': {**row['inputs'], 'smoke': None, 'flash': None}},
                              'same': [c for c in T.COLUMNS if c != 'inputs']},
                             ['exec_kinds', {'n': n, 'team': team, 'a': 'NULL'}])


def build():
    T.REQUESTS.update(T.TA.load())  # team_schematics.py runs as __main__, this is the imported module
    cases, limits, checks, done = Cases(), collections.Counter(), collections.Counter(), collections.Counter()
    for mid in sorted({m for m, _ in T.REQUESTS}):
        keep = []
        T.match_rows(mid, keep)
        cases.mid = mid
        cases.keep = {(row['team'], next(k for k, p in S.PRINCIPLE.items() if p == row['principle']), row['round']): (row, sc, b)
                      for row, sc, b in keep}
        cases.element_kinds(limits)
        cases.animation(checks)
        cases.review_tracks(done)
        cases.review_witness(done)
        cases.fixtures(done)
        print(mid, len(cases.rows), 'cases', flush=True)
    head = {'rules_version': T.RULES_VERSION, 'ops': OPS, 'probes': PROBES}
    text = '{\n' + ''.join(f' {json.dumps(k)}: {json.dumps(v)},\n' for k, v in head.items()) + ' "cases": [\n' + \
        ',\n'.join('  ' + json.dumps(c, separators=(',', ':')) for c in cases.rows) + '\n ]\n}\n'
    OUT.write_text(text, encoding='utf-8')
    for name, n in sorted(cases.count.items()):
        print('  ', name, n)
    assert len(checks) and len(limits) >= 18, (checks, limits)
    review = [n for n in cases.count if n.startswith('S11 review')]
    assert len(review) == 16 and done['F1 hold'] == 1, review
    assert done['F4b review'] >= 1, done
    print(len(cases.rows), 'cases,', OUT.stat().st_size, 'bytes; not caught:', cases.bad or 'none')
    return 1 if cases.bad else 0
