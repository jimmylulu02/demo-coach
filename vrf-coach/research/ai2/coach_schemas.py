"""Writes the contract 2.1 input.schema.json and output.schema.json (LLM_DESIGN 7.2 and 7.6; TEAM_ASSESSMENT 5.1, 5.2).

    python vrf-coach/research/ai2/coach_schemas.py           # write the 2.1 schemas (TARGET)
    python vrf-coach/research/ai2/coach_schemas.py --check   # compare 2.1 with TARGET and 2.0 with the frozen v2.0/

2.1 is written to the live llm/coach/*.schema.json, which the App's Rust side embeds (TA-5 phase 3; phase 1 had
staged them in llm/coach/v2.1/, now gone). The 2.0
schemas are frozen in llm/coach/v2.0/ (tests/test_coach_freeze.py); this generator still produces them, and --check
proves the frozen copies equal its 2.0 output, but it never writes them.

Both schemas use only the closed keyword subset of llm/coach/common.py (SCHEMA_KEYWORDS), so its
fail-closed checker applies. The output schema is also the wire schema for all three providers:
every key required, additionalProperties false, no if/then/else, no length or count keywords
(section 7.6 and 7.11 say why); counts, lengths and ids are checked locally after the reply.
"""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'llm'))
from coach.common import check_schema_keywords  # noqa: E402

sys.path.insert(0, str(ROOT / 'llm' / 'coach'))
from reference import MATCH_KEYS, ROUND_KEYS  # noqa: E402

COACH = ROOT / 'llm' / 'coach'
TARGET = COACH   # the live llm/coach/ (TA-5 phase 3)
FROZEN_2_0 = COACH / 'v2.0'
CONTRACTS = ('2.0', '2.1')
FACT_KEYS = sorted(ROUND_KEYS) + sorted(MATCH_KEYS)
ROLES = ['controller', 'initiator', 'duelist', 'sentinel']
KINDS = ['smoke', 'flash', 'stun', 'molly', 'wall', 'recon', 'trap']
SITES = ['A', 'B', 'C']
BUY = ['pistol', 'eco', 'partial', 'split', 'full', 'overtime']
TOPICS = ['execute', 'entry', 'trade', 'post_plant', 'defense_setup', 'rotation', 'retake', 'economy',
          'composition']
OPS = ['eq', 'in', 'lt', 'le', 'gt', 'ge', 'present', 'empty', 'contains', 'contains_any', 'lacks',
       'lacks_all', 'contains_value_of', 'lt_field']
PF_KEYS = ['att_entry_first2', 'att_exec_util', 'att_postplant_util', 'att_util_live',
           'def_rotate_to_hit', 'def_setup_on_hit', 'def_util_on_hit']


def t(kind, null=False):
    return {'type': [kind, 'null'] if null else kind}


def enum(values, null=False, kind='string'):
    return {'type': [kind, 'null'] if null else kind, 'enum': list(values) + ([None] if null else [])}


def obj(props, null=False, required=None):
    return {'type': ['object', 'null'] if null else 'object', 'properties': props,
            'required': list(props) if required is None else required, 'additionalProperties': False}


def arr(items, null=False):
    return {'type': ['array', 'null'] if null else 'array', 'items': items}


def ref(name):
    return {'$ref': f'#/$defs/{name}'}


def input_schema(contract='2.1'):
    assert contract in CONTRACTS
    us_them = enum(['us', 'them'])
    entry = obj({
        'who': t('string'), 'role': enum(ROLES), 'clock': t('string'),
        'support_s': t('number', True), 'support_last_s': t('number', True),
        'support_kinds': arr(enum(KINDS)), 'support_by': arr(t('string')),
        'dry': t('boolean', True), 'self_only': t('boolean', True), 'flash_for': t('boolean', True),
        'self_flash': t('boolean', True), 'second_s': t('number', True), 'mate_m': t('integer', True),
        'died_s': t('number', True), 'traded_3s': t('boolean', True), 'traded_5s': t('boolean', True),
        'kill': t('boolean', True),
    }, null=True)
    execute = obj({
        'team': us_them, 'site': enum(SITES), 'class': enum(['rush', 'default', 'late']), 'clock': t('string'),
        'fake_site': enum(SITES, True), 'kinds': arr(enum(KINDS)), 'util_players': t('integer'),
        'entrants': arr(obj({'who': t('string'), 'clock': t('string', True)})),
        'entry': entry,
    }, null=True)
    plant = obj({'team': us_them, 'site': enum(SITES), 'clock': t('string'), 'post_util': t('boolean', True)},
                null=True)
    defence = obj({
        'team': us_them,
        'at15': obj({s: t('integer', True) for s in SITES}, null=True),
        'empty15': arr(enum(SITES), True),
        'on_site': t('integer', True),
        'util': t('boolean', True),
        'left_early': arr(obj({'who': t('string'), 'from': t('string'), 'to': t('string'), 'left': t('string'),
                               'arrived': t('string', True), 'attackers_seen': t('integer'),
                               'att_util_there': t('boolean', True)}), True),
    })
    retake = obj({
        'team': us_them, 'alive': t('integer'), 'anchors': t('integer'), 'anchor_players': arr(t('string')),
        'arrivals': arr(obj({'who': t('string'), 't': t('string')})),
        'util_before': t('boolean', True), 'first_alone': t('boolean', True), 'defused': t('boolean', True),
    }, null=True)
    pair_bool = obj({'us': t('boolean', True), 'them': t('boolean', True)})
    rnd = obj({
        'r': t('integer'), 'side': enum(['attack', 'defense']), 'won': t('boolean'),
        'result': enum(['elimination', 'defuse', 'detonate', 'time_expired']),
        'afk': obj({'us': t('boolean'), 'them': t('boolean')}),
        'buy': obj({'us': enum(BUY, True), 'them': enum(BUY, True)}),
        'desync': pair_bool,
        'exec': execute, 'plant': plant, 'def': defence, 'retake': retake,
        'deaths': obj({k: t('integer') for k in ('us', 'us_traded_3s', 'them', 'them_traded_3s')}),
        'kills': arr(obj({'t': t('string'), 'killer': t('string', True), 'victim': t('string'),
                          'traded_3s': t('boolean'), 'place': t('string', True), 'mate_m': t('integer', True)})),
    })
    focus = obj({
        'player': t('string'),
        'facts': arr(obj({'key': enum(PF_KEYS), 'side': enum(['attack', 'defense']), 'n': t('integer'),
                          'of_n': t('integer')})),
        'economy': obj({'rounds': t('integer'), 'solo_buy': t('integer'), 'solo_save': t('integer')}),
    }, null=True)
    match = obj({
        'match': t('string'), 'map': t('string'), 'queue': t('string'), 'rounds_played': t('integer'),
        'score': obj({'us': t('integer'), 'them': t('integer')}),
        'first_side_us': enum(['attack', 'defense']), 'overtime': t('boolean'),
        'flags': arr(enum(['afk_penalty', 'kill_outlier'])),
        'players': arr(obj({'player': t('string'), 'name': t('string'), 'role': enum(ROLES)})),
        'focus': focus,
        'rounds': arr(rnd),
    })
    leaf_value = {'type': ['string', 'number', 'boolean', 'array'], 'items': t('string')}
    cond = obj({'all': arr(ref('cond')), 'any': arr(ref('cond')), 'op': enum(OPS), 'field': t('string'),
                'value': leaf_value}, required=[])
    principle = obj({
        'id': t('string'), 'topic': enum(TOPICS), 'short': t('string'), 'text': t('string'),
        'solo_queue_note': t('string', True), 'scope': enum(['pro', 'high_rank', 'both']),
        'sides': arr(enum(['attack', 'defense'])), 'roles': arr(enum(ROLES)),
        'confidence': enum(['medium', 'low']),
        'source_kinds': arr(enum(['pro_data', 'pro_coach', 'coaching_guide', 'game_rule', 'definition'])),
        'facts': arr(obj({'key': enum(FACT_KEYS), 'polarity': enum(['not_done', 'done', 'context']),
                          'when': dict(ref('cond')), 'only_if': arr(obj({'key': enum(FACT_KEYS), 'op': enum(OPS),
                                                                       'value': leaf_value}, required=['key', 'op']))})),
        'thresholds': arr(obj({'id': t('string'), 'value': t('number'), 'unit': t('string'),
                               'kind': enum(['definition', 'game_rule', 'measured', 'coaching_rule_of_thumb']),
                               'fact': enum(FACT_KEYS, True)})),
        'min_evidence': obj({'unit': enum(['rounds', 'matches']), 'n': t('integer')}),
    })
    # `when` is null for context entries: a nullable $ref is spelled as the cond def plus null below.
    principle['properties']['facts']['items']['properties']['when'] = ref('cond_or_null')
    named = obj({'name': t('string'), 'value': t('number', True)})
    aggregate = obj({
        'principle': t('string'), 'scope': t('string'), 'of': t('integer'), 'not_done': t('integer'),
        'done': t('integer', True), 'not_done_won': t('integer'), 'done_won': t('integer', True),
        'keys': arr(obj({'key': enum(FACT_KEYS), 'of': t('integer'), 'not_done': t('integer'),
                         'done': t('integer', True)})),
        'counts': arr(named),
        'focus': arr(obj({'name': t('string'), 'value': t('number')}), True),
    })
    cond_or_null = dict(cond, type=['object', 'null'])
    top = {
        'contract': enum([contract]), 'language': enum(['zh-CN', 'en']), 'catalog_version': t('string'),
        'matches': arr(match), 'catalog': arr(principle), 'aggregates': arr(aggregate),
    }
    if contract == '2.1':
        # TEAM_ASSESSMENT 5.2: local assessment rows ([principle, tier, place] in display order) and the
        # per-principle, per-match verdict lists (rounds per fact key; [null] for a match unit; empty sides omitted).
        top['assessment'] = arr(obj({'scope': t('string'), 'issues': arr(arr(t('string'))),
                                     'strengths': arr(arr(t('string'))), 'thin': arr(t('string')),
                                     'na': arr(t('string'))}))
        top['verdicts'] = arr(obj({'principle': t('string'), 'scope': t('string'), 'not_done': ref('rounds'),
                                   'done': ref('rounds')}, required=['principle', 'scope']))
    defs = {'cond': cond, 'cond_or_null': cond_or_null}
    if contract == '2.1':
        defs['rounds'] = obj({k: arr(t('integer', True)) for k in FACT_KEYS}, required=[])
    return dict(obj(top), **{'$defs': defs})


def output_schema(contract='2.1'):
    assert contract in CONTRACTS
    ev = obj({'match': t('string'), 'round': t('integer', True), 'fact': t('string')})
    if contract == '2.1':
        # TEAM_ASSESSMENT 5.1: steps replace fix_team; a strength has observed / why / keep / you and no replay
        # (derived locally). Four unions: fix_you, you, evidence.round, replay.round.
        issue = obj({
            'principle': t('string'), 'title': t('string'), 'observed': t('string'), 'why': t('string'),
            'steps': arr(t('string')), 'fix_you': t('string', True), 'evidence': arr(ref('evidence')),
            'replay': obj({'match': t('string'), 'round': t('integer', True), 'fact': t('string')}),
            'confidence': enum(['medium', 'low']),
        })
        strength = obj({'principle': t('string'), 'title': t('string'), 'observed': t('string'), 'why': t('string'),
                        'keep': arr(t('string')), 'you': t('string', True), 'evidence': arr(ref('evidence'))})
        return dict(obj({
            'contract': enum(['2.1']), 'language': enum(['zh-CN', 'en']), 'summary': t('string'),
            'issues': arr(issue), 'strengths': arr(strength),
            'next_match': arr(obj({'issue': t('integer'), 'text': t('string')})),
        }), **{'$defs': {'evidence': ev}})
    issue = obj({
        'principle': t('string'), 'title': t('string'), 'observed': t('string'), 'fix_team': t('string'),
        'fix_you': t('string', True), 'evidence': arr(ref('evidence')),
        'replay': obj({'match': t('string'), 'round': t('integer', True), 'fact': t('string')}),
        'confidence': enum(['medium', 'low']),
    })
    strength = obj({'principle': t('string'), 'title': t('string'), 'text': t('string'),
                    'evidence': arr(ref('evidence'))})
    return dict(obj({
        'contract': enum(['2.0']), 'language': enum(['zh-CN', 'en']), 'summary': t('string'),
        'issues': arr(issue), 'strengths': arr(strength),
        'next_match': arr(obj({'issue': t('integer'), 'text': t('string')})),
    }), **{'$defs': {'evidence': ev}})


def body(schema):
    check_schema_keywords(schema)
    return json.dumps(schema, ensure_ascii=False, indent=2) + '\n'


def main():
    check = '--check' in sys.argv
    bad = False
    TARGET.mkdir(exist_ok=True)
    jobs = [('2.1', TARGET)] + ([('2.0', FROZEN_2_0)] if check else [])  # 2.0 is frozen: checked, never written
    for contract, folder in jobs:
        for name, schema in (('input', input_schema(contract)), ('output', output_schema(contract))):
            text = body(schema)
            path = folder / f'{name}.schema.json'
            rel = path.relative_to(COACH).as_posix()
            if check:
                same = path.exists() and path.read_text(encoding='utf-8') == text
                bad |= not same
                print(f'{contract} {rel}', 'same' if same else 'DIFFERS')
            else:
                path.write_text(text, encoding='utf-8')
                print(f'{contract} {rel}', 'written', len(text), 'bytes')
    if bad:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
