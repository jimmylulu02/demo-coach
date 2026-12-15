"""Reference for the retained table `team_schematics` (TA-2a; docs/TEAM_ASSESSMENT.md 3.3, 3.6, 3.13).

The app computes this table in the engine (engine/src/schematics.rs) from the facts that app/src-tauri/src/coach/
scenes.rs passes in. This file computes the same rows with schematics.py and animated_proto.py from the local
exports and the request cache, so the two implementations can be compared field by field. It also owns the
structure check of a row (3.13) and the mutation cases of the acceptance.

    python research/ai2/team_schematics.py --build       # 13 matches: reference rows, scene inputs, goldens, census
    python research/ai2/team_schematics.py --mutations   # tampered sources: expected outcome of every case
    python research/ai2/team_schematics.py --check DIR   # engine dumps DIR/<match>.json, field by field
    python research/ai2/team_schematics.py --static DIR  # the static image of every engine row from `elements` alone

Reference rows hold coordinates and go to $VRF_COACH_HOME/qa/TA-2a/reference (outside OneDrive). The committed
goldens hold no coordinates: keys, modes, flags and one SHA-256 per stored field.
"""
import argparse
import collections
import copy
import hashlib
import json
import statistics
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import schematics as S  # noqa: E402
import animated_proto as A  # noqa: E402
import team_assessment as TA  # noqa: E402
from coach import assessment  # noqa: E402

QA = S.HOME / 'qa' / 'TA-2a'
REFERENCE = QA / 'reference'
GOLDEN = S.ROOT / 'tests' / 'golden' / 'team_schematics'
SCHEMA_VERSION = 1
RULES_VERSION = assessment.load_rules()['version']
TEAMS = ('Blue', 'Red')
KIND_ORDER = ('trade', 'retake', 'exec')
COORD_DP = 5
COLUMNS = ('schema_version', 'status', 'team', 'round', 'principle', 'kind', 'mode', 'coverage', 'subject',
           'replay_fact', 'anchor_ms', 'elements', 'near', 'script', 'script_reason', 'checks', 'inputs', 'rules_version')
NULL_WHEN_DROPPED = tuple(c for c in COLUMNS if c not in ('schema_version', 'status', 'team', 'round', 'principle',
                                                          'checks', 'rules_version'))
HASHED = ('elements', 'near', 'script', 'checks', 'inputs', 'subject')


def canonical(value):
    """Sorted compact JSON: the bytes the checksums are taken over, the same in the Rust test."""
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


# ---- rows ---------------------------------------------------------------------------------------------------
def label_arg(sc, kind, arg):
    """A label's argument without player ids: engine labels plus the numbers its template needs (3.6, H1)."""
    rp = sc.rp
    eng = lambda ps: rp.players[ps]['eng']  # noqa: E731
    if arg is None or kind == 'kind':
        return arg
    if kind == 'arr':
        return {'who': eng(arg['ps']), 't': arg['fact_t']}
    if kind == 'wait':
        return {'who': eng(arg['ps'])}
    if kind == 'dead' and sc.kind == 'retake':
        return {'who': eng(arg[0]), 'clock': rp.dto_time(sc.r, arg[1])}
    out = {'who': eng(arg)}
    if kind == 'anchor':
        out['site'] = rp.dto_round(sc.r)['plant']['site']
    if kind == 'near':
        k = next(x for x in rp.kill_events(sc.r) if x['kill_id'] == sc.subject['kill_id'])
        out['m'] = next(x['mate_m'] for x in rp.dto_round(sc.r)['kills']
                        if x['victim'] == rp.players[k['victim']]['label'] and x['t'] == rp.dto_time(sc.r, k['time_ms'])
                        and x['killer'] == rp.players[k['killer']]['label'])
    return out


def elements(sc):
    """Both layers (3.7): positions at 5 decimals, language-independent labels; trails are placeholders without
    points, so element indices keep their meaning."""
    out = []
    for e in sc.elements:
        out.append({'type': e['type'], 'layer': e['layer'], 'role': e['role'],
                    'uv': None if e['uv'] is None else [round(x, COORD_DP) for x in e['uv']], 'r_m': e['r_m'],
                    'label': [e['label'][0], label_arg(sc, *e['label'])] if e['label'] else None,
                    'req': e['req'], 'label_req': e['label_req'],
                    'actor': sc.rp.players[sc.rp.by_label[e['actor']]]['eng'] if e['actor'] else None})
    return out


def near(sc):
    """The callout context as element indices."""
    return [next(i for i, e in enumerate(sc.elements) if e['uv'] is not None and tuple(e['uv']) == tuple(p))
            for p in sc.callout_near]


def inputs(sc):
    """What the copy needs (ruling 7): the window, the lane, our counted effects recorded there before the round end,
    and the flags of the engine facts (null: unknown). An effect is source-verified only when `witnessed`."""
    rp, r = sc.rp, sc.r
    if sc.kind == 'trade':
        return None
    if sc.kind == 'retake':
        fact = rp.fact_row('team_retake_facts', r)
        arrivals = rp.con.execute('SELECT arrival_ms FROM team_retake_arrivals WHERE round_number = ? AND team = ? '
                                  'ORDER BY arrival_order', [r - 1, rp.team]).fetchall()
        window, site, kinds = [fact['plant_ms'], arrivals[0][0]], fact['plant_site'], S.RETAKE_UTIL_KINDS
        flags = {'util_before': fact['util_before'], 'first_alone': fact['first_alone']}
    else:
        fact = rp.fact_row('team_exec_facts', r)
        window = [fact['exec_ms'] + S.UTIL_WINDOW_MS[0], fact['exec_ms'] + S.UTIL_WINDOW_MS[1]]
        site, kinds, have = fact['site'], S.UTIL_KINDS, fact['exec_kinds']
        flags = {'smoke': None if have is None else 'smoke' in have,
                 'flash': None if have is None else 'flash' in have or 'stun' in have}
    out = []
    for u in rp.utility(r, *window):
        if not rp.ours(u['player_state']) or u['lane'] != site or u['kind'] not in kinds or u['t'] >= rp.rounds[r]['end_ms']:
            continue
        rows = rp.con.execute('SELECT player_state, time_ms, kind, lane, x, y FROM tactic_utility WHERE round_number = ? '
                              'AND player_state = ? AND time_ms = ?', [r - 1, u['player_state'], u['t']]).fetchall()
        seen = S.pos(u['u'], u['v']) and S.tactic_util_witness(rows, u['player_state'], u['t'], u['kind'], u['lane'],
                                                            (u['u'], u['v']), rp.engine_pos, rp.meters)[0]
        out.append({'util_seq': u['util_seq'], 't': u['t'], 'kind': u['kind'], 'actor': A.lab(rp, u['player_state']),
                    'witnessed': bool(seen)})
    return {'window': window, 'site': site, 'effects': out,
            'reason': None if out else 'no_counted_effect_recorded', **flags}


def flags_agree(row):
    """Ruling 7: the copied flags against the witnessed effects."""
    x = row['inputs']
    if x is None:
        return True
    seen = {e['kind'] for e in x['effects'] if e['witnessed']}
    if row['kind'] == 'retake':
        return x['util_before'] is None or x['util_before'] == bool(seen)
    return (x['smoke'] is None or x['smoke'] == ('smoke' in seen)) and \
        (x['flash'] is None or x['flash'] == bool(seen & {'flash', 'stun'}))


def scene(rp, kind, r):
    """(row or None, scene, built). None: the unit is not applicable, the import step only counts it."""
    sc = S.KINDS[kind](rp, r)
    oc = S.outcome(sc)
    if oc == 'not_applicable':
        return None, sc, None
    row = dict.fromkeys(COLUMNS)
    row.update(schema_version=SCHEMA_VERSION, status='dropped', team=rp.team, round=r, principle=S.PRINCIPLE[kind],
               checks=sc.chk.stored(), rules_version=RULES_VERSION)
    if oc == 'dropped':
        return row, sc, None
    b = A.BUILD[kind](sc)
    row.update(status='drawn', kind=kind, mode=sc.mode, coverage=dict(sc.coverage), subject=sc.subject,
               replay_fact=sc.replay_fact, anchor_ms=sc.anchor_ms, elements=elements(sc), near=near(sc),
               script=None if b.script_reason else b.script(), script_reason=b.script_reason,
               checks=sc.chk.stored() + b.chk.stored(), inputs=inputs(sc))
    return json.loads(json.dumps(row)), sc, b


def units(mid, team):
    """[(kind, round)]: the 7.5 not_done units of the three principles for one team, rounds ascending."""
    req = REQUESTS[(mid, team)]
    out = []
    for kind in KIND_ORDER:
        p = next(x for x in req['catalog'] if x['id'] == S.PRINCIPLE[kind])
        out += [(kind, r) for r, v in sorted(TA.unit_verdicts(p, req['matches'][0]).items()) if v == 'not_done']
    return out


REQUESTS = {}


def match_rows(mid, keep=None):
    """Every row of one match, both teams, plus the not-applicable count per kind. `keep`, when given, collects
    (row, scene, built)."""
    rows, skipped = [], collections.Counter()
    if not S.supported_map(S.connect(mid)):  # F2b: no scenes, the engine records unsupported_map
        return rows, dict(skipped)
    for team in TEAMS:
        rp = S.Replay(mid, team)
        for kind, r in units(mid, team):
            row, sc, b = scene(rp, kind, r)
            if row is None:
                skipped[kind] += 1
                continue
            rows.append(row)
            if keep is not None:
                keep.append((row, sc, b))
    return rows, dict(skipped)


# ---- the engine's input (coach/scenes.rs) ---------------------------------------------------------------------
def scene_input(mid):
    """The typed input coach/scenes.rs builds from the guarded DTO layer: candidates and the language-independent
    facts each check needs, for both teams, players as engine labels."""
    teams = []
    for team in TEAMS:
        match = REQUESTS[(mid, team)]['matches'][0]
        eng = lambda w: None if w is None else (team if w.startswith('us:') else TEAMS[team == 'Blue']) + ' ' + w.split(':', 1)[1]  # noqa: E731,B023
        todo = units(mid, team)
        rounds = []
        for d in match['rounds']:
            if d['r'] not in {r for _, r in todo}:
                continue
            ex, pl, rt = d['exec'], d['plant'], d['retake']
            rounds.append({
                'round': d['r'], 'side': d['side'], 'won': d['won'], 'result': d['result'],
                'kills': [{'t': k['t'], 'killer': eng(k['killer']), 'victim': eng(k['victim']),
                           'traded_3s': k['traded_3s'], 'mate_m': k['mate_m']} for k in d['kills']],
                'exec': None if ex is None else {
                    'ours': ex['team'] == 'us', 'site': ex['site'], 'clock': ex['clock'], 'kinds': ex['kinds'],
                    'entry': None if ex['entry'] is None else {'who': eng(ex['entry']['who']), 'clock': ex['entry']['clock']}},
                'plant': None if pl is None else {'site': pl['site'], 'clock': pl['clock']},
                'retake': None if rt is None else {
                    'ours': rt['team'] == 'us', 'anchors': rt['anchors'],
                    'anchor_players': [eng(w) for w in rt['anchor_players']],
                    'arrivals': [{'who': eng(a['who']), 't': a['t']} for a in rt['arrivals']]}})
        teams.append({'team': team, 'candidates': [{'principle': S.PRINCIPLE[k], 'kind': k, 'round': r} for k, r in todo],
                      'rounds': rounds})
    return {'rules_version': RULES_VERSION, 'teams': teams}


# ---- structure of a row (3.6, 3.13) ------------------------------------------------------------------------------
TOP = {'v', 'actual', 'sim', 'sim_unavailable', 'checks'}
ACTUAL = {'t0', 't1', 'moments'}
SIM = {'t0', 't1', 'diverge', 'cast', 'edits', 'freeze_ours_at', 'enemies_at', 'enemy_kill', 'kills', 'overlays',
       'timeline', 'moments'}
REF = {'kill_id': int, 'exec_round': int, 'plant_round': int, 'arrival': int, 'util_seq': int, 'result': str, 'go': str}
# every moment with this (scene kind, view, moment kind) carries `f` with exactly these keys, and no other moment has one
F = {('retake', 'actual', 'could_group'): {'status': str, 'spare_ms': int, 'last': str},
     ('retake', 'sim', 'could_group'): {'status': str, 'spare_ms': int, 'last': str},
     ('retake', 'sim', 'together'): {'transit_ms': int, 'spare_ms': int},
     ('trade', 'sim', 'hold'): {'d_m': float},
     ('trade', 'sim', 'death'): {'z_m': int}}
F_DECIMALS = {'d_m': 1}  # a float fact equals itself rounded to this many decimals
# 3.9 (actual view) and 3.10 (simulated view: the actual moments before D keep their slot, then the correction steps):
# the slot of every moment kind a view may hold
_ACTUAL = {'trade': {'entry': 'observed', 'death': 'observed', 'untraded': 'observed'},
           'retake': {'plant': 'observed', 'anchor_death': 'observed', 'death': 'observed', 'arrival': 'observed',
                      'could_group': 'budget', 'outcome': 'observed'},
           'exec': {'exec': 'observed', 'entry': 'observed', 'util': 'observed', 'kill': 'observed'}}
SLOTS = {**{(k, 'actual'): v for k, v in _ACTUAL.items()},
         ('trade', 'sim'): {'entry': 'observed', 'hold': 'fix', 'death': 'fix'},
         ('retake', 'sim'): {**_ACTUAL['retake'], 'hold': 'fix', 'go': 'fix', 'together': 'budget'},
         ('exec', 'sim'): {'exec': 'observed', 'util': 'observed', 'kill': 'observed', 'smoke_hold': 'fix', 'entry': 'fix',
                           'band': 'fix'}}
ANIMATION = {f'S{i}' for i in range(10, 17)}
UNAVAILABLE = {'no_correction', 'spot_not_on_track', 'hold_before_window', 'track_gap', 'check_failed'}
CLASSES = {'SV', 'PP', 'INV', 'AV'}
CODES = ({f'T{i}' for i in range(1, 9)} | {f'R{i}' for i in range(1, 8)} | {f'E{i}' for i in range(1, 7)}
         | {'ROLL'} | {f'S{i}' for i in range(1, 17)})
COORD_KEYS = {'u', 'v', 'x', 'y', 'z', 'uv', 'pos', 'pts', 'xy', 'coord', 'angle', 'lat', 'lng'}


def no_coordinates(value, path=''):
    """No coordinate field anywhere below `value` ("v" is the script's own format version, only at its top)."""
    if isinstance(value, dict):
        for k, v in value.items():
            if k in COORD_KEYS and (path, k) != ('script', 'v'):
                yield f'{path}.{k}'
            yield from no_coordinates(v, f'{path}.{k}')
    elif isinstance(value, list):
        for v in value:
            yield from no_coordinates(v, path + '[]')


def is_int(x):
    return isinstance(x, int) and not isinstance(x, bool)


def structure(row, labels):
    """Problems of one stored row against 3.6 and 3.13, [] when it is fine. `labels`: engine player label -> team."""
    bad = []

    def need(ok, what):
        if not ok:
            bad.append(what)
    need(tuple(row) == COLUMNS, 'columns')
    need(row['schema_version'] == SCHEMA_VERSION and row['rules_version'] == RULES_VERSION, 'versions')
    for code, target, cls, result, hard in row['checks']:
        need(code in CODES and cls in CLASSES and result in ('pass', 'fail', 'unavailable') and isinstance(hard, bool),
             f'check {code}')
        need((cls == 'AV') == (result == 'unavailable'), f'check {code}: unavailable is AV')
        need(target is None or is_int(target) if code[0] == 'S' and code[1:].isdigit() and int(code[1:]) <= 9 else
             target is None or target in labels if code in ('S10', 'S11', 'S12', 'S16') else
             isinstance(target, str) if code == 'S13' else target is None, f'check {code}: target {target}')
    if row['status'] == 'dropped':
        need(all(row[c] is None for c in NULL_WHEN_DROPPED), 'dropped row with content')
        need(any(x[3] == 'fail' and x[4] and x[0] not in ANIMATION for x in row['checks']),
             'dropped without a failed hard static check')
        return bad
    need(row['status'] == 'drawn', 'status')
    # a failed hard static row (T, R, E, ROLL, S1-S9) drops the scene; S10-S16 only take the animation away (3.3)
    need(not any(x[3] == 'fail' and x[4] and x[0] not in ANIMATION for x in row['checks']),
         'drawn with a failed hard static check')
    els = row['elements']
    for e in els:
        need(set(e) == {'type', 'layer', 'role', 'uv', 'r_m', 'label', 'req', 'label_req', 'actor'}, 'element keys')
        need((e['uv'] is None) == (e['type'] == 'trail'), 'element position')
        need(e['actor'] is None or e['actor'] in labels, 'element actor')
        arg = e['label'][1] if e['label'] else None
        need(not isinstance(arg, dict) or arg['who'] in labels, 'element label')
    need(all(is_int(i) and 0 <= i < len(els) and els[i]['uv'] is not None for i in row['near']), 'near')
    for who in (row['subject'] or {}).get('arrivals', []):
        need(who in labels, 'subject label')
    s = row['script']
    need((s is None) == (row['script_reason'] is not None), 'script xor script_reason')
    for part in ('script', 'checks', 'inputs', 'subject', 'coverage', 'near'):
        need(not list(no_coordinates(row[part], part)), f'coordinate field in {part}')
    if s is None:
        need(row['script_reason'] == 'moment_check_failed', 'script_reason')
        return bad
    need(set(s) == TOP and s['v'] == 1, 'script keys')
    need((s['sim'] is None) != (s['sim_unavailable'] is None), 'sim xor sim_unavailable')
    need(s['sim_unavailable'] is None or s['sim_unavailable'] in UNAVAILABLE, 'sim_unavailable')
    # script.checks is the AND of each code's rows that checked something (AV rows are left out)
    want_checks = {}
    for code, _, cls, result, _ in row['checks']:
        if code in ANIMATION and cls != 'AV':
            want_checks[code] = want_checks.get(code, True) and result == 'pass'
    need(s['checks'] == want_checks and all(isinstance(v, bool) for v in s['checks'].values()), 'script checks')
    for name in ('actual', 'sim'):
        v = s[name]
        if v is None:
            continue
        need(set(v) - {'overlays'} == ACTUAL if name == 'actual' else set(v) == SIM, f'{name} keys')
        need(name == 'sim' or 'overlays' not in v or row['kind'] == 'trade' and s['sim'] is None, 'actual overlays')
        last = v['t0']
        for m in v['moments']:
            need(set(m) - {'ref', 'f'} == {'t', 'kind', 'actors', 'slot'}, f'{name} moment keys')
            need(is_int(m['t']) and last <= m['t'] <= v['t1'], f'{name} moment {m["kind"]} time')
            # the slot of each moment kind in this view (3.9, 3.10). A kind the view cannot hold is an error whatever
            # its slot says, and the slot is the table's non-empty string (fix round 2, F3b)
            slots = SLOTS.get((row['kind'], name)) or {}
            need(m['kind'] in slots, f'{name} moment kind {m["kind"]} does not belong to this view')
            need(isinstance(m['slot'], str) and m['slot'] != '' and m['slot'] == slots.get(m['kind']),
                 f'{name} {m["kind"]} slot {m["slot"]}')
            need(all(a in labels for a in m['actors']), 'moment actors')
            need('ref' not in m or m['ref'] and all(k in REF and isinstance(x, REF[k]) and not isinstance(x, bool)
                                                    for k, x in m['ref'].items()), f'ref {m.get("ref")}')
            want = F.get((row['kind'], name, m['kind']))
            f = m.get('f')
            if want is None:
                need('f' not in m, f'f on {name} {m["kind"]}')
            else:
                # a moment before the divergence keeps the f it has in the actual view
                need(isinstance(f, dict) and set(f) == set(want)
                     and all(isinstance(f[k], t) and not isinstance(f[k], bool) for k, t in want.items())
                     and all(round(f[k], n) == f[k] for k, n in F_DECIMALS.items() if k in f),
                     f'f on {name} {m["kind"]}: {f}')
                need(isinstance(f, dict) and f.get('status') in (None, 'ok', 'short', 'late')
                     and f.get('last') in (None, *labels), 'f values')
            last = m['t']
        for o in v.get('overlays', []):
            need(set(o) == {'el', 'from', 'to'} and 0 <= o['el'] < len(els) and els[o['el']]['layer'] == 'fix'
                 and v['t0'] <= o['from'] <= o['to'] <= v['t1'], f'{name} overlay')
    v = s['sim']
    if v:
        need(v['t0'] <= v['diverge'] <= v['t1'] and v['diverge'] >= s['actual']['t0'], 'diverge')
        need(v['t0'] == min(s['actual']['t0'], v['diverge'] - A.SIM_LEAD_MS), 'sim start')
        for e in v['edits']:
            need(set(e) == {'actor', 'hold', 'go', 'until'} and e['hold'] <= e['until'] and (e['go'] is None or e['go'] >= e['hold']), 'edit')
        for e in v['edits'] + v['cast']:
            need(labels.get(e['actor']) == row['team'], 'edit or cast is not ours')
        need(all(set(c) == {'actor', 'until'} for c in v['cast']), 'cast keys')
        need(set(v['timeline']) == {'band', 'bars'}, 'timeline keys')
        band = v['timeline']['band']
        need(band is None or v['t0'] <= band[0] <= band[1] <= v['t1'], 'band')
        need(all(len(x) == 3 and x[0] <= x[1] and x[2] in ('transit', 'defuse') for x in v['timeline']['bars']), 'bars')
    return bad


# ---- goldens ---------------------------------------------------------------------------------------------------
def golden_row(row):
    """A committed golden row: no coordinates, one checksum per stored JSON field."""
    out = {c: row[c] for c in ('status', 'team', 'round', 'principle', 'kind', 'mode', 'coverage', 'replay_fact',
                               'anchor_ms', 'script_reason')}
    out['sim_unavailable'] = row['script']['sim_unavailable'] if row['script'] else None
    out['failed'] = sorted({x[0] for x in row['checks'] if x[3] == 'fail'})
    out['sha256'] = {c: digest(row[c]) for c in HASHED}
    return out


def golden(mid, rows, skipped):
    return {'schema_version': SCHEMA_VERSION, 'rules_version': RULES_VERSION, 'not_applicable': skipped,
            'rows': [golden_row(x) for x in rows]}


def dump_golden(data):
    head = ',\n'.join(f' {json.dumps(k)}: {json.dumps(v)}' for k, v in data.items() if k != 'rows')
    rows = ',\n'.join('  ' + json.dumps(x) for x in data['rows'])
    return '{\n' + head + ',\n "rows": [\n' + rows + '\n ]\n}\n'


def labels_of(mid):
    con = S.connect(mid)
    return {f'{t} {a}': t for t, a in con.execute('SELECT team, agent_en FROM players').fetchall()}


def census(all_rows, skipped):
    c = collections.Counter()
    bytes_ = collections.defaultdict(lambda: collections.Counter())
    for mid, row in all_rows:
        c[('status', row['status'])] += 1
        for code, _, cls, result, _ in row['checks']:
            c[('check rows', 'S10-S16' if code in {f'S{i}' for i in range(10, 17)} else 'static', cls, result)] += 1
        for f in ('elements', 'script', 'checks', 'inputs'):
            bytes_[mid][f] += len(json.dumps(row[f], separators=(',', ':'), ensure_ascii=False)) if row[f] is not None else 0
        if row['status'] == 'dropped':
            c[('dropped', row['principle'], tuple(x[0] for x in row['checks'] if x[3] == 'fail' and x[4]))] += 1
            continue
        c[('mode', row['kind'], row['mode'])] += 1
        for k, v in row['coverage'].items():
            c[('coverage', row['kind'], k, v)] += 1
        s = row['script']
        c[('sim', row['kind'], s['sim_unavailable'] or 'sim')] += 1
        c[('moments actual', row['kind'])] += len(s['actual']['moments'])
        c[('moments sim', row['kind'])] += len(s['sim']['moments']) if s['sim'] else 0
        c[('f moments', 'actual' )] += sum('f' in m for m in s['actual']['moments'])
        c[('f moments', 'sim')] += sum('f' in m for m in (s['sim'] or {}).get('moments', []))
        x = row['inputs']
        if x:
            c[('inputs', row['kind'], 'windows', 'empty' if not x['effects'] else 'populated')] += 1
            c[('inputs', row['kind'], 'effects', 'witnessed')] += sum(e['witnessed'] for e in x['effects'])
            c[('inputs', row['kind'], 'effects', 'all')] += len(x['effects'])
            for k in ('util_before', 'first_alone', 'smoke', 'flash'):
                if k in x:
                    c[('inputs', row['kind'], k, x[k])] += 1
    for k, n in skipped.items():
        c[('not applicable', k)] += n
    for k, n in sorted(c.items(), key=str):
        print('  ', *k, n)
    for f in ('elements', 'script', 'checks', 'inputs'):
        v = sorted(b[f] for b in bytes_.values())
        print(f'   bytes per match, {f}: {v[0]:,} / {statistics.median(v):,} / {v[-1]:,}')


def build():
    import round_replay_proto as RR  # the signed-off page's own scene record: elements and near must be the same
    REFERENCE.mkdir(parents=True, exist_ok=True)
    (GOLDEN / 'inputs').mkdir(parents=True, exist_ok=True)
    all_rows, total, bad, records = [], collections.Counter(), [], 0
    for mid in sorted({m for m, _ in REQUESTS}):
        keep = []
        rows, skipped = match_rows(mid, keep)
        labels = labels_of(mid)
        for row, sc, b in keep:
            bad += [f"{mid} {row['team']} R{row['round']} {row['principle']}: {x}" for x in structure(row, labels)]
            if not flags_agree(row):
                bad.append(f"{mid} {row['team']} R{row['round']} {row['principle']}: flags and effects disagree")
            if b is not None:
                rec = json.loads(json.dumps(RR.scene_record(sc, sc.rp)))
                assert rec['elements'] == row['elements'] and rec['near'] == row['near'] and rec['mode'] == row['mode']
                records += 1
        total.update(skipped)
        all_rows += [(mid, x) for x in rows]
        inp = scene_input(mid)
        (REFERENCE / f'{mid}.json').write_text(json.dumps({'rows': rows, 'not_applicable': skipped}, ensure_ascii=False), encoding='utf-8')
        (GOLDEN / 'inputs' / f'{mid}.json').write_text(json.dumps(inp, separators=(',', ':')) + '\n', encoding='utf-8')
        (GOLDEN / f'{mid}.json').write_text(dump_golden(golden(mid, rows, skipped)), encoding='utf-8')
        print(mid, len(rows), 'rows', skipped, flush=True)
    census(all_rows, total)
    print('scene records equal to the round replay page:', records)
    print('structure and flag problems:', bad or 'none')
    return 1 if bad else 0


def check(folder):
    """Engine dumps against the reference rows, field by field."""
    diffs, n, fields = [], 0, 0
    for f in sorted(REFERENCE.glob('*.json')):
        ref = json.loads(f.read_text(encoding='utf-8'))
        got = json.loads((Path(folder) / f.name).read_text(encoding='utf-8'))
        if ref['not_applicable'] != {k: v for k, v in got['not_applicable'].items() if v}:
            diffs.append((f.stem, 'not_applicable', ref['not_applicable'], got['not_applicable']))
        if len(ref['rows']) != len(got['rows']):
            diffs.append((f.stem, 'rows', len(ref['rows']), len(got['rows'])))
        for a, b in zip(ref['rows'], got['rows']):
            n += 1
            for c in COLUMNS:
                fields += 1
                if canonical(a[c]) != canonical(b.get(c)):
                    diffs.append((f.stem, a['team'], a['round'], a['principle'], c))
        bad = [x for row in got['rows'] for x in structure({c: row[c] for c in COLUMNS}, labels_of(f.stem))]
        diffs += [(f.stem, 'structure', x) for x in bad]
    print(f'{n} rows, {fields} fields compared, {len(diffs)} differences')
    for d in diffs[:40]:
        print('  ', *d)
    return 1 if diffs else 0


def static(folder):
    """Acceptance 9: every static image drawn from the engine's `elements` and the app's map reference, nothing else,
    equals the signed-off page's fallback, which is drawn from the reference scene. The engine dumps its rows after the
    replay tables are gone."""
    import round_replay_proto as RR
    n, bad = 0, []
    for f in sorted(REFERENCE.glob('*.json')):
        got = [x for x in json.loads((Path(folder) / f.name).read_text(encoding='utf-8'))['rows'] if x['status'] == 'drawn']
        keep = []
        match_rows(f.stem, keep)
        scenes = {(row['team'], row['principle'], row['round']): sc for row, sc, b in keep if b is not None}
        mref = RR.MapRef(next(iter(scenes.values())).rp.map)
        assert len(got) == len(scenes)
        for row in got:
            sc = scenes[row['team'], row['principle'], row['round']]
            for lang in RR.LANGS:
                names = RR.report_ctx(None, f.stem, row['team'], lang, {}, {}).names
                view = RR.record_scene(row, mref, f.stem, row['team'], row['round'], lang, names)
                n += 1
                if RR.static_svgs(view, lang) != RR.static_svgs(RR.static_view(sc), lang):
                    bad.append((f.stem, row['team'], row['round'], row['principle'], lang))
    print(n, 'static images (both themes each) from elements alone; different from the page:', bad or 'none')
    return 1 if bad else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--build', action='store_true')
    ap.add_argument('--mutations', action='store_true')
    ap.add_argument('--check')
    ap.add_argument('--static')
    args = ap.parse_args()
    REQUESTS.update(TA.load())
    if args.build:
        return build()
    if args.check:
        return check(args.check)
    if args.static:
        return static(args.static)
    if args.mutations:
        import team_schematics_mutations
        return team_schematics_mutations.build()
    ap.error('nothing to do')


if __name__ == '__main__':
    sys.exit(main())
