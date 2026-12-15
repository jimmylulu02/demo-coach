"""Builds the contract 2.1 example requests (LLM_DESIGN 7.2 / 7.3; TEAM_ASSESSMENT 5.2) from the local exports.

    source vrf-coach/scripts/env.sh
    $VRF_COACH_VENV/bin/python vrf-coach/research/ai2/coach_example.py          # write both examples
    $VRF_COACH_VENV/bin/python vrf-coach/research/ai2/coach_example.py --check  # rebuild and compare
    $VRF_COACH_VENV/bin/python vrf-coach/research/ai2/coach_example.py --eval        # write the 10 eval inputs
    $VRF_COACH_VENV/bin/python vrf-coach/research/ai2/coach_example.py --check-eval  # rebuild, compare, validate

TA-5: the builder produces contract 2.1 only (the entry-after-plant guard applied in Match.build, the 2.1 catalog,
`assessment` and `verdicts`) into llm/coach/examples-2.1/ and llm/coach/eval-2.1/inputs/. The 2.0 examples and eval
inputs are frozen (tests/test_coach_freeze.py) and no longer rebuilt.
    $VRF_COACH_VENV/bin/python vrf-coach/research/ai2/coach_example.py --plant-boundary  # out/plant_boundary.txt

Every match runs the accepted pipeline fresh (pipeline/run.py run_sql) on $VRF_COACH_HOME/exports/<id>;
the seven team-facts tables are compared with tests/golden/team_facts/<id>.json before anything is
used, and `is_me` in tests/golden/<id>.json must name the focus player. This script is the executable
reading of section 7.2; AI2-4's Rust builder must reproduce the examples field for field.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'pipeline'))
sys.path.insert(0, str(ROOT / 'llm' / 'coach'))
sys.path.insert(0, str(ROOT / 'llm'))
import run  # noqa: E402
from coach import assessment  # noqa: E402
import reference  # noqa: E402

COACH = ROOT / 'llm' / 'coach'
EXAMPLES = COACH / 'examples-2.1'
EVAL_INPUTS = COACH / 'eval-2.1' / 'inputs'
TABLES = ['team_exec_facts', 'team_entrants', 'team_round_facts', 'team_left_early',
          'team_retake_facts', 'team_retake_arrivals', 'team_comp']
FLAGS = ('afk_penalty', 'kill_outlier')
ROLES = ('controller', 'initiator', 'duelist', 'sentinel')

# (match id, anchor team, focus agent label or None), newest first: M1 = newest match (7.2)
ONE = {'name': 'bb7cd1af.zh-CN', 'language': 'zh-CN', 'matches': [('bb7cd1af', 'Blue', 'Blue Phoenix')]}
THREE = {'name': 'three.en', 'language': 'en', 'matches': [
    ('e79d7399', 'Blue', None),          # team chosen in the picker: no focus player
    ('56562afd', 'Blue', 'Blue Phoenix'),
    ('1c6279a5', 'Red', 'Red Clove'),     # our AFK rounds
]}

# AI2-5i: the eight alias-only eval requests (handoff/AI2-5i-eval-inputs.md). Same tuple format; each list is
# newest first. 01 and 06 are the two examples above (same selection, same bytes); the rest are new.
EVAL = [
    {'id': '01-lotus-zh', 'language': 'zh-CN', 'matches': ONE['matches']},
    {'id': '02-single-en', 'language': 'en', 'matches': [('b4bb658f', 'Blue', 'Blue Sage')]},
    {'id': '03-nofocus-zh', 'language': 'zh-CN', 'matches': [('9cf73d54', 'Blue', None)]},
    {'id': '04-afk-zh', 'language': 'zh-CN', 'matches': [('1c6279a5', 'Red', 'Red Clove')]},
    {'id': '05-comp-en', 'language': 'en', 'matches': [('1a35fead', 'Red', 'Red KAY/O')]},
    {'id': '06-three-en', 'language': 'en', 'matches': THREE['matches']},
    {'id': '07-three-zh', 'language': 'zh-CN', 'matches': [
        ('ddbfe841', 'Red', 'Red Omen'),
        ('4a1fad2d', 'Blue', 'Blue Sova'),
        ('bfd96ba4', 'Blue', 'Blue Sova'),
    ]},
    {'id': '08-five-zh', 'language': 'zh-CN', 'matches': [
        ('e79d7399', 'Blue', 'Blue Phoenix'),
        ('bb7cd1af', 'Blue', 'Blue Phoenix'),
        ('1ec8306c', 'Red', 'Red Cypher'),      # kill_outlier
        ('03a473ff', 'Red', 'Red Sage'),
        ('9cf73d54', 'Blue', 'Blue Clove'),
    ]},
    # AI2-9 draft cases (TEAM_ASSESSMENT 5.9), moved from research/ai2/eval21 by TA-5 (carry-over c)
    {'id': '09-zero-en', 'language': 'en', 'matches': [('bfd96ba4', 'Blue', 'Blue Sova')]},
    {'id': '10-pooled-zh', 'language': 'zh-CN', 'matches': [
        ('9cf73d54', 'Blue', 'Blue Clove'),
        ('1c6279a5', 'Red', 'Red Clove'),
    ]},
]
EVAL_SAME_AS = {'01-lotus-zh': 'bb7cd1af.zh-CN', '06-three-en': 'three.en'}


# ---------------------------------------------------------------------------------------- rounding
def tenths_ms(ms):
    """Seconds from integer milliseconds, one decimal, half away from zero (7.2)."""
    if ms is None:
        return None
    return float((Decimal(int(ms)) / 1000).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))


def tenths_s(x):
    """Seconds stored as ms / 1000.0 in DuckDB; exact decimal of the ms, so same as tenths_ms."""
    if x is None:
        return None
    return tenths_ms(int(Decimal(repr(x)) * 1000))


def metres(x):
    if x is None:
        return None
    return int(Decimal(repr(x)).quantize(Decimal('1'), rounding=ROUND_HALF_UP))


def clock(ms_from_barrier):
    s = max(0, -((ms_from_barrier - 100000) // 1000))  # ceil((100000 - ms) / 1000), clamped at 0
    return f'{s // 60}:{s % 60:02d}'


def post(ms_after_plant):
    return f'+{tenths_ms(ms_after_plant):.1f}'


def plant_split_ok(at, entity_ms, event_ms):
    """7.2: the DTO's post-plant test (round_tactics.plant_ms, >=) and the detector's kill_events.post_plant
    (rounds.plant_ms = spikePlanted event, >) are two accepted definitions. A time they classify differently
    must lie between the two plant times: strictly between when the event is earlier (the observed case),
    with the closed ends that >= against > leave otherwise."""
    if entity_ms is None or event_ms is None:
        return False
    if event_ms < entity_ms:
        return event_ms < at < entity_ms
    return entity_ms <= at <= event_ms


# ---------------------------------------------------------------------------------------- golden check
def canon(v):
    if isinstance(v, float):
        return round(v, 1)
    if isinstance(v, dict):
        return {k: canon(x) for k, x in sorted(v.items())}
    if isinstance(v, (list, tuple)):
        return [canon(x) for x in v]
    if hasattr(v, 'hex') and not isinstance(v, (str, bytes)):  # UUID
        return str(v)[:8]
    return v


def rows(con, sql):
    cur = con.execute(sql)
    names = [d[0] for d in cur.description]
    return [dict(zip(names, r)) for r in cur.fetchall()]


def check_golden(con, mid):
    golden = json.loads((ROOT / 'tests' / 'golden' / 'team_facts' / f'{mid}.json').read_text(encoding='utf-8'))
    for t in TABLES:
        fresh = sorted(json.dumps(canon(r), sort_keys=True) for r in rows(con, f'SELECT * FROM {t}'))
        gold = sorted(json.dumps(canon(r), sort_keys=True) for r in golden[t])
        if fresh != gold:
            raise SystemExit(f'STOP: {mid} {t} differs from tests/golden/team_facts ({len(fresh)} vs {len(gold)} rows)')


# ---------------------------------------------------------------------------------------- one match
class Match:
    def __init__(self, mid, anchor, focus, lang, alias):
        self.mid, self.anchor, self.lang, self.alias = mid, anchor, lang, alias
        self.con = run.run_sql(Path(os.environ['VRF_COACH_HOME']) / 'exports' / mid)
        check_golden(self.con, mid)
        g = json.loads((ROOT / 'tests' / 'golden' / f'{mid}.json').read_text(encoding='utf-8'))
        me = [p['key'] for p in g['players'] if p.get('is_me')]
        if len(me) != 1 or me[0].split(' ')[0] != anchor or (focus is not None and focus != me[0]):
            raise SystemExit(f'STOP: {mid} anchor/focus does not match is_me {me}')
        self.focus = focus
        self.tx = json.loads((ROOT / 'i18n' / f'tactics.{lang}.json').read_text(encoding='utf-8'))
        self.m = rows(self.con, 'SELECT * FROM match')[0]
        self.players = rows(self.con, 'SELECT * FROM players')
        labels = [(p['team'], p['agent_en']) for p in self.players]
        if len(set(labels)) != len(labels):
            raise SystemExit(f'STOP: {mid} has a same-team duplicate agent; 7.2 blocks it in the picker')
        self.by_state = {p['player_state']: f"{p['team']} {p['agent_en']}" for p in self.players}

    def fail(self, where):
        raise SystemExit(f'STOP: {self.mid} round {where}: entrant clock and pre_in disagree')

    # names -------------------------------------------------------------------------------------
    def who(self, label):
        """'Blue Phoenix' -> 'us:Phoenix' / 'them:Phoenix' (7.2; same-team duplicates are blocked)."""
        if label is None:
            return None
        team, agent = label.split(' ', 1)
        return ('us:' if team == self.anchor else 'them:') + agent

    def side_of(self, team):
        return 'us' if team == self.anchor else 'them'

    def t(self, path):
        node = self.tx
        for p in path.split('.'):
            node = node[p]
        return node

    def place(self, lane, region):
        if lane is None:
            return None
        lane_s = self.t(f'lane.{lane}')
        if region is None:
            return self.t('place_lane').replace('{{lane}}', lane_s)
        if region == 'Site':
            return self.t('place_site').replace('{{lane}}', lane_s)
        rmap = self.tx.get('region_map', {}).get(self.m['map_codename'], {})
        reg = rmap[region] if region in rmap else self.t(f'region.{region}')
        return self.t('place').replace('{{lane}}', lane_s).replace('{{region}}', reg)

    def lane(self, lane):
        return None if lane is None else self.t(f'lane.{lane}')

    # build -------------------------------------------------------------------------------------
    def build(self):
        c, m = self.con, self.m
        # plant boundary log (7.2): real kills the two plant definitions classify differently
        self.plant_log = {'kills': 0, 'split': [], 'planted_rounds': 0, 'diff_ms': [], 'synthetic_split': 0}
        rounds = {r['round_number']: r for r in rows(c, 'SELECT * FROM rounds')}
        trf = {(r['round_number'], r['team']): r for r in rows(c, 'SELECT * FROM team_round_facts')}
        exe = {(r['round_number'], r['team']): r for r in rows(c, 'SELECT * FROM team_exec_facts')}
        ent = {}
        # Pre-in entrants have entry_order NULL: they go last, and ties break on the label (7.2).
        for r in rows(c, 'SELECT * FROM team_entrants ORDER BY round_number, team, entry_order NULLS LAST, player'):
            ent.setdefault((r['round_number'], r['team']), []).append(r)
        left = {}
        for r in rows(c, 'SELECT * FROM team_left_early ORDER BY round_number, team, left_ms, defender'):
            left.setdefault((r['round_number'], r['team']), []).append(r)
        ret = {(r['round_number'], r['team']): r for r in rows(c, 'SELECT * FROM team_retake_facts')}
        arr = {}
        for r in rows(c, 'SELECT * FROM team_retake_arrivals ORDER BY round_number, team, arrival_order'):
            arr.setdefault((r['round_number'], r['team']), []).append(r)
        tactics = {(r['round_number'], r['team']): r for r in rows(c, "SELECT * FROM round_tactics")}
        econ = rows(c, 'SELECT * FROM economy_rounds')
        kills = rows(c, """
            SELECT k.kill_id, k.round_number, k.time_ms, k.killer, k.victim, k.traded, k.post_plant,
                   d.nearest_teammate_m, z.lane, z.region_en
            FROM kill_events k
            LEFT JOIN death_context d USING (kill_id)
            LEFT JOIN pf_deaths p ON p.round_number = k.round_number AND p.player_state = k.victim
                                  AND p.time_ms = k.time_ms
            LEFT JOIN callout_zones z ON z.callout_id = p.callout_id
            WHERE NOT k.post_round
            ORDER BY k.time_ms, k.kill_id""")
        teams = {self.anchor, 'Red' if self.anchor == 'Blue' else 'Blue'}
        other = (teams - {self.anchor}).pop()

        out_rounds = []
        for rn in range(m['rounds_played']):
            rd = rounds[rn]
            us, them = trf[(rn, self.anchor)], trf[(rn, other)]
            att = rd['attacker_team']
            dfn = other if att == self.anchor else self.anchor
            barrier = rd['buy_end_ms']
            # Plant time = round_tactics (attack row) plant_ms, the source of every team-facts table and
            # of plant_clock; rounds.plant_ms (spikePlanted event) is a few ms earlier and is not used.
            # A plant after the round already ended has no plant_clock and counts as no plant.
            plant_ms = tactics[(rn, att)]['plant_ms'] if tactics[(rn, att)]['plant_clock'] is not None else None
            entity_ms, event_ms = tactics[(rn, att)]['plant_ms'], rd['plant_ms']
            if (entity_ms is None) != (event_ms is None):
                raise SystemExit(f'STOP: {self.mid} round {rn}: only one of the two plant times exists')
            if plant_ms is not None:  # a plant after the round ended is no plant (no kill can follow it)
                self.plant_log['planted_rounds'] += 1
                self.plant_log['diff_ms'].append(entity_ms - event_ms)
                # boundary self-test around both plant times: wherever the DTO test and the detector test
                # disagree, the time must lie between the plant times (plant_split_ok is false outside)
                for at in sorted({event_ms - 1, event_ms, event_ms + 1, entity_ms - 1, entity_ms, entity_ms + 1}):
                    dto = plant_ms is not None and at >= plant_ms
                    det = at > event_ms
                    if dto != det:
                        assert plant_split_ok(at, entity_ms, event_ms), (self.mid, rn, at)
                        self.plant_log['synthetic_split'] += 1
            # economy.desync per team (7.3): any non-AFK player-round of the team with a desync label
            desync = {}
            for team in (self.anchor, other):
                er = [e for e in econ if e['round_number'] == rn and e['team'] == team]
                desync[self.side_of(team)] = None if not er else any(e['desync'] is not None for e in er)
            # execute
            ex = exe.get((rn, att))
            exec_obj = None
            if ex is not None:
                entry = None
                if ex['entry_first'] is not None:
                    entry = {
                        'who': self.who(ex['entry_first']),
                        'role': ex['entry_role'],
                        'clock': clock(ex['entry_ms'] - barrier),
                        'support_s': tenths_s(ex['entry_support_s']),
                        'support_last_s': tenths_s(ex['entry_support_last_s']),
                        'support_kinds': list(ex['entry_support_kinds']),
                        'support_by': [self.who(x) for x in ex['entry_support_by']],
                        'dry': ex['entry_dry'],
                        'self_only': ex['entry_self_only'],
                        'flash_for': ex['entry_flash_for'],
                        'self_flash': ex['entry_self_flash'],
                        'second_s': tenths_s(ex['entry_second_s']),
                        'mate_m': metres(ex['entry_mate_m']),
                        'died_s': tenths_s(ex['entry_died_s']),
                        'traded_3s': ex['entry_traded_3s'],
                        'traded_5s': ex['entry_traded_5s'],
                        'kill': ex['entry_kill'],
                    }
                ents = ent.get((rn, att), [])
                if entry is not None:
                    assert ents and ents[0]['player'] == ex['entry_first'] and ents[0]['entry_clock'] == entry['clock'], rn
                exec_obj = {
                    'team': self.side_of(att),
                    'site': ex['site'],
                    'class': ex['class'],
                    'clock': ex['exec_clock'],
                    'fake_site': ex['fake_site'],
                    'kinds': list(ex['exec_kinds']),
                    'util_players': ex['exec_util_players'],
                    # clock null <=> pre_in (already inside before the execute); asserted, so pre_in is not sent
                    'entrants': [{'who': self.who(e['player']), 'clock': e['entry_clock']} for e in ents
                                 if (e['entry_clock'] is None) == e['pre_in'] or self.fail(rn)],
                    'entry': entry,
                }
            # TA-1 guard (orchestrator ruling 2026-11-20; Rust dto.rs): an entry later than the attack row's raw
            # round_tactics.plant_ms has no execute fact, so the round carries exec null. Only exec: the defence
            # block still sees that an execute row exists (left_early), as in Rust.
            if ex is not None and assessment.entry_after_plant(ex['entry_ms'], entity_ms):
                exec_obj = None
            # plant
            plant = None
            if plant_ms is not None:
                rt = tactics[(rn, att)]
                plant = {'team': self.side_of(att), 'site': rt['plant_site'], 'clock': rt['plant_clock'],
                         'post_util': trf[(rn, att)]['plant_post_util']}
            # defence
            d = trf[(rn, dfn)]
            at15 = None
            if d['def_at15'] is not None:
                at15 = {s: d['def_at15'].get(s) for s in ('A', 'B', 'C')}
            le = None
            if ex is not None:
                le = [{'who': self.who(e['defender']), 'from': self.lane(e['from_lane']), 'to': self.lane(e['to_lane']),
                       'left': clock(e['left_ms'] - barrier),
                       'arrived': None if e['arrived_ms'] is None else clock(e['arrived_ms'] - barrier),
                       'attackers_seen': e['attackers_seen'], 'att_util_there': e['att_util_there']}
                      for e in left.get((rn, dfn), [])]
            else:
                assert (rn, dfn) not in left, rn
            def_obj = {'team': self.side_of(dfn), 'at15': at15,
                       'empty15': None if d['def_empty15'] is None else list(d['def_empty15']),
                       'on_site': d['def_on_site'], 'util': d['def_util'], 'left_early': le}
            # retake
            rk = ret.get((rn, dfn))
            retake = None
            if rk is not None:
                assert plant_ms == rk['plant_ms'], rn
                retake = {'team': self.side_of(dfn), 'alive': rk['alive'], 'anchors': rk['anchors'],
                          'anchor_players': [self.who(x) for x in rk['anchor_players']],
                          'arrivals': [{'who': self.who(a['player']), 't': post(a['arrival_ms'] - rk['plant_ms'])}
                                       for a in arr.get((rn, dfn), [])],
                          'util_before': rk['util_before'], 'first_alone': rk['first_alone'], 'defused': rk['defused']}
            # kills
            kl = []
            for k in kills:
                if k['round_number'] != rn:
                    continue
                victim = self.by_state[k['victim']]
                killer = self.by_state.get(k['killer']) if k['killer'] != k['victim'] else None
                at = k['time_ms']
                after = plant_ms is not None and at >= plant_ms
                self.plant_log['kills'] += 1
                if after != k['post_plant']:
                    if not plant_split_ok(at, tactics[(rn, att)]['plant_ms'], rd['plant_ms']):
                        raise SystemExit(f'STOP: {self.mid} round {rn}: post-plant disagreement outside the plant times')
                    self.plant_log['split'].append((rn + 1, at))
                kl.append({'t': post(at - plant_ms) if after else clock(at - barrier),
                           'killer': self.who(killer), 'victim': self.who(victim), 'traded_3s': k['traded'],
                           'place': self.place(k['lane'], k['region_en']),
                           'mate_m': metres(k['nearest_teammate_m'])})
            n_us = sum(k['victim'].startswith('us:') for k in kl)
            n_them = len(kl) - n_us
            assert (n_us, n_them) == (us['deaths'], them['deaths']), (rn, n_us, us['deaths'])
            out_rounds.append({
                'r': rn + 1,
                'side': us['side'],
                'won': us['won'],
                'result': us['result'],
                'afk': {'us': us['afk'], 'them': them['afk']},
                'buy': {'us': us['buy_label'], 'them': them['buy_label']},
                'desync': desync,
                'exec': exec_obj,
                'plant': plant,
                'def': def_obj,
                'retake': retake,
                'deaths': {'us': us['deaths'], 'us_traded_3s': us['deaths_traded_3s'],
                           'them': them['deaths'], 'them_traded_3s': them['deaths_traded_3s']},
                'kills': kl,
            })

        players = sorted(self.players, key=lambda p: (p['team'] != self.anchor, p['agent_en']))
        focus = None
        if self.focus is not None:
            ps = [p['player_state'] for p in self.players if f"{p['team']} {p['agent_en']}" == self.focus][0]
            facts = rows(c, f'SELECT key, side, n, of_n FROM player_facts WHERE player_state = {ps} AND reliable '
                            'ORDER BY key, side')
            er = [e for e in econ if e['player_state'] == ps]
            focus = {'player': self.who(self.focus),
                     'facts': facts,
                     'economy': {'rounds': len(er),
                                 'solo_buy': sum(e['desync'] == 'solo_buy' for e in er),
                                 'solo_save': sum(e['desync'] == 'solo_save' for e in er)}}
        score_us = m['blue_score'] if self.anchor == 'Blue' else m['red_score']
        score_them = m['red_score'] if self.anchor == 'Blue' else m['blue_score']
        return {
            'match': self.alias,
            'map': m['map_zh'] if self.lang == 'zh-CN' else m['map_en'],
            'queue': m['queue_inferred'],
            'rounds_played': m['rounds_played'],
            'score': {'us': score_us, 'them': score_them},
            'first_side_us': 'attack' if m['first_attacker_team'] == self.anchor else 'defense',
            'overtime': m['overtime'],
            'flags': [f for f in FLAGS if f in (m['flags'] or [])],
            'players': [{'player': self.who(f"{p['team']} {p['agent_en']}"),
                         'name': p['agent_zh'] if self.lang == 'zh-CN' else p['agent_en'],
                         'role': p['agent_role']} for p in players],
            'focus': focus,
            'rounds': out_rounds,
        }


# ---------------------------------------------------------------------------------------- catalog
def catalog_block(lang):
    cat = json.loads((ROOT / 'llm' / 'tactics.json').read_text(encoding='utf-8'))
    text = json.loads((ROOT / 'i18n' / f'principles.{lang}.json').read_text(encoding='utf-8'))
    out = []
    for p in cat['principles']:
        kinds = []
        for s in p['sources']:
            if s['kind'] not in kinds:
                kinds.append(s['kind'])
        t = text['principle'][p['id']]
        out.append({
            'id': p['id'],
            'topic': p['topic'],
            'short': t['short'],
            'text': t['text'],
            'solo_queue_note': t.get('solo_queue_note'),
            'scope': p['scope'],
            'sides': p['applies']['sides'],
            'roles': p['applies']['roles'],
            'confidence': p['confidence'],
            'source_kinds': kinds,
            'facts': [{'key': f['key'], 'polarity': f['polarity'], 'when': f.get('when'),
                       'only_if': f.get('only_if', [])} for f in p['facts']],
            'thresholds': [{k: th[k] for k in ('id', 'value', 'unit', 'kind', 'fact')} for th in p['thresholds']],
            'min_evidence': p['min_evidence'],
        })
    return cat['catalog_version'], out


def build_request(spec):
    version, catalog = catalog_block(spec['language'])
    built = [Match(mid, anchor, focus, spec['language'], f'M{i + 1}')
             for i, (mid, anchor, focus) in enumerate(spec['matches'])]
    starts = [m.m['started_at_utc'] for m in built]
    if starts != sorted(starts, reverse=True):
        raise SystemExit('STOP: matches must be newest first (match.started_at_utc descending), as the picker lists them')
    matches = [m.build() for m in built]
    req = {'contract': reference.CONTRACT, 'language': spec['language'], 'catalog_version': version,
           'matches': matches, 'catalog': catalog, 'aggregates': []}
    req['aggregates'] = reference.build_aggregates(req)
    return reference.with_21(req)


def self_consistent(req, version):
    """A 2.1 request on disk: the current catalog version, and aggregates, assessment and verdicts equal to the
    ones rebuilt from its own matches and catalog."""
    return (req['contract'] == reference.CONTRACT and req['catalog_version'] == version
            and reference.build_aggregates(req) == req['aggregates']
            and reference.assessment_rows(req) == req['assessment'] and reference.verdict_rows(req) == req['verdicts'])


def plant_boundary(mids):
    """7.2 plant-boundary report over the given matches: real kills the DTO (round_tactics.plant_ms, >=)
    and the detector (rounds.plant_ms, >) classify differently, plus the boundary self-test."""
    lines = ['# Plant boundary (LLM_DESIGN 7.2): DTO round_tactics.plant_ms with >= vs detector '
             'kill_events.post_plant (rounds.plant_ms, >)', '']
    tot = {'kills': 0, 'split': 0, 'rounds': 0, 'synthetic': 0}
    diffs = []
    for mid in mids:
        g = json.loads((ROOT / 'tests' / 'golden' / f'{mid}.json').read_text(encoding='utf-8'))
        me = [p['key'] for p in g['players'] if p.get('is_me')][0]
        mt = Match(mid, me.split(' ')[0], None, 'en', 'M1')
        mt.build()
        log = mt.plant_log
        d = log['diff_ms']
        lines.append(f"  {mid}: {log['kills']:>3} kills, {len(log['split'])} between the plant times; "
                     f"{log['planted_rounds']:>2} planted rounds, entity minus event {min(d) if d else '-'}.."
                     f"{max(d) if d else '-'} ms; boundary self-test {log['synthetic_split']} split times, all between")
        tot['kills'] += log['kills']; tot['split'] += len(log['split'])
        tot['rounds'] += log['planted_rounds']; tot['synthetic'] += log['synthetic_split']
        diffs += d
    lines += ['', f"Total: {tot['kills']} kills in {len(mids)} matches, {tot['split']} between the two plant times; "
              f"{tot['rounds']} planted rounds, entity minus event {min(diffs)}..{max(diffs)} ms "
              f"(median {sorted(diffs)[len(diffs) // 2]} ms); boundary self-test {tot['synthetic']} split times, "
              'every one between the plant times.']
    return lines


def dump(req):
    return json.dumps(req, ensure_ascii=False, indent=1) + '\n'


def eval_inputs(check):
    """--eval writes the ten files; --check-eval rebuilds them and also validates what is on disk:
    closed 2.1 schema, catalog version, aggregates / assessment / verdicts rebuilt equal, size under the input
    limit, and bytes equal to the example for the two ids that reuse one."""
    EVAL_INPUTS.mkdir(parents=True, exist_ok=True)
    schema = reference.schema('input', reference.CONTRACT)
    version = json.loads((ROOT / 'llm' / 'tactics.json').read_text(encoding='utf-8'))['catalog_version']
    failed = False
    for spec in EVAL:
        req = build_request(spec)
        reference.check_schema(req, schema)
        body = dump(req)
        path = EVAL_INPUTS / f"{spec['id']}.input.json"
        compact = len(json.dumps(req, ensure_ascii=False, separators=(',', ':')).encode())
        if compact > reference.MAX_INPUT_BYTES:
            raise SystemExit(f"STOP: {spec['id']} is {compact} bytes, over the {reference.MAX_INPUT_BYTES} limit")
        if spec['id'] in EVAL_SAME_AS:
            ex = (EXAMPLES / f"{EVAL_SAME_AS[spec['id']]}.input.json").read_text(encoding='utf-8')
            if ex != body:
                raise SystemExit(f"STOP: {spec['id']} differs from the {EVAL_SAME_AS[spec['id']]} example")
        info = f"{path.name}: {len(spec['matches'])} match(es), {compact} bytes compact"
        if check:
            on_disk = path.read_text(encoding='utf-8') if path.exists() else None
            same = on_disk == body
            if on_disk is not None:  # the file itself, not only the rebuild
                disk = reference.load_json(on_disk)
                reference.check_schema(disk, schema)
                same &= self_consistent(disk, version)
            failed |= not same
            print(info, 'same' if same else 'DIFFERS')
        else:
            path.write_text(body, encoding='utf-8')
            print(info, 'written')
    if failed:
        raise SystemExit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--check', action='store_true', help='rebuild and compare with the committed examples')
    ap.add_argument('--eval', action='store_true', help='write the ten 2.1 eval inputs (AI2-5i, AI2-9)')
    ap.add_argument('--check-eval', action='store_true', help='rebuild, compare and validate the eval inputs')
    ap.add_argument('--plant-boundary', action='store_true',
                    help='report the plant boundary over all team-facts goldens to out/plant_boundary.txt')
    args = ap.parse_args()
    if args.plant_boundary:
        mids = sorted(p.stem for p in (ROOT / 'tests' / 'golden' / 'team_facts').glob('*.json'))
        lines = plant_boundary(mids)
        (Path(__file__).resolve().parent / 'out' / 'plant_boundary.txt').write_text('\n'.join(lines) + '\n',
                                                                                  encoding='utf-8')
        print('\n'.join(lines))
        return
    if args.eval or args.check_eval:
        eval_inputs(args.check_eval)
        return
    EXAMPLES.mkdir(exist_ok=True)
    schema = reference.schema('input', reference.CONTRACT)
    failed = False
    for spec in (ONE, THREE):
        req = build_request(spec)
        reference.check_schema(req, schema)
        body = dump(req)
        path = EXAMPLES / f"{spec['name']}.input.json"
        compact = json.dumps(req, ensure_ascii=False, separators=(',', ':')).encode()
        info = f"{path.name}: {len(compact)} bytes compact, sha256 {hashlib.sha256(compact).hexdigest()[:12]}"
        if args.check:
            same = path.exists() and path.read_text(encoding='utf-8') == body
            if path.exists():  # the file itself, not only the rebuild
                disk = reference.load_json(path.read_text(encoding='utf-8'))
                reference.check_schema(disk, schema)
                same &= self_consistent(disk, req['catalog_version'])
            failed |= not same
            print(info, 'same' if same else 'DIFFERS')
        else:
            path.write_text(body, encoding='utf-8')
            print(info, 'written')
    if failed:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
