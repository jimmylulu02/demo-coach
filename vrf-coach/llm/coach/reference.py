"""Contract 2.0 and 2.1 reference (LLM_DESIGN section 7; TEAM_ASSESSMENT part 5): fact keys, polarity,
aggregates, digit rule, validation.

Contract 2.0 is frozen (TA-5): `validate` below is the 2.0 validator and reads the frozen 2.0 schemas in v2.0/.
Contract 2.1 (TEAM_ASSESSMENT 5.1-5.6) is the section at the end: the request additions (`assessment_rows`,
`verdict_rows`, `with_21`), the paired-reference rule (LLM_DESIGN 7.8 "2.1 paired references") and `validate_21`.

Offline reference only. It is not shipped and it is not the production validator (AI2-4 owns that in
Rust). It exists so that the example requests, the aggregates inside them and the validator vectors
can be checked by one executable reading of section 7. Where this file and section 7 differ, section 7
wins and this file is the bug.
"""
from __future__ import annotations

import copy
import json
import re
import sys
import unicodedata
from decimal import MAX_PREC, ROUND_HALF_UP, Context, Decimal
from pathlib import Path

COACH = Path(__file__).resolve().parent
LLM = COACH.parent
sys.path.insert(0, str(LLM))
from coach.common import check_schema, load_json, scan_private  # noqa: E402

CONTRACT = '2.1'                    # what the builders produce (TA-5)
CONTRACT_2_0 = '2.0'                # frozen: saved 2.0 reports and vectors/contract-2.0.json
MAX_INPUT_BYTES = 768 * 1024        # five-match ceiling (7.12)
MAX_TRANSPORT_BYTES = 32 * 1024 * 1024  # whole provider response (7.13 step 1); = MAX_TRANSPORT in Rust transport.rs
MAX_REPORT_BYTES = 128 * 1024       # extracted report text (7.13 step 1)
MAX_MATCHES = 5
LIMITS = {'issues': 3, 'strengths': 2, 'next_match': 3, 'evidence': 5}
# (zh characters, en words); zh counts code points after NFKC, whitespace excluded.
TEXT_LIMITS = {
    'summary': (140, 60),
    'issue.title': (16, 8),
    'issue.observed': (320, 140),
    'issue.fix_team': (160, 70),
    'issue.fix_you': (120, 55),
    'strength.title': (16, 8),
    'strength.text': (80, 35),
    'next_match.text': (40, 20),
}
OBSERVED_MAX_LINES = 5  # contract 2.0 (frozen)
HAN = re.compile(r'[㐀-䶿一-鿿]')


# Contract -> schema folder. 2.0 is frozen in v2.0/; 2.1 is the live llm/coach/*.schema.json the App embeds (TA-5
# phase 3 switched them; phase 1 had staged them in v2.1/, now gone).
SCHEMA_DIRS = {CONTRACT_2_0: COACH / 'v2.0', '2.1': COACH}


def schema(name, contract=CONTRACT_2_0):
    return load_json((SCHEMA_DIRS[contract] / f'{name}.schema.json').read_text(encoding='utf-8'))


# --------------------------------------------------------------------------------------------
# Fact keys (section 7.3): catalog key -> place in the request.
# owner: 'attacker' / 'defender' = whoever has that role in the round; 'us' = always our team.
ROUND_KEYS = {
    'exec.site': ('exec', ('site',), 'attacker'),
    'exec.class': ('exec', ('class',), 'attacker'),
    'exec.fake_site': ('exec', ('fake_site',), 'attacker'),
    'exec.kinds': ('exec', ('kinds',), 'attacker'),
    'exec.util_players': ('exec', ('util_players',), 'attacker'),
    'entrants': ('exec', ('entrants',), 'attacker'),
    'entry.first': ('exec', ('entry', 'who'), 'attacker'),
    'entry.who': ('exec', ('entry', 'who'), 'attacker'),
    'entry.role': ('exec', ('entry', 'role'), 'attacker'),
    'entry.clock': ('exec', ('entry', 'clock'), 'attacker'),
    'entry.support_s': ('exec', ('entry', 'support_s'), 'attacker'),
    'entry.support_last_s': ('exec', ('entry', 'support_last_s'), 'attacker'),
    'entry.support_kinds': ('exec', ('entry', 'support_kinds'), 'attacker'),
    'entry.support_by': ('exec', ('entry', 'support_by'), 'attacker'),
    'entry.dry': ('exec', ('entry', 'dry'), 'attacker'),
    'entry.self_only': ('exec', ('entry', 'self_only'), 'attacker'),
    'entry.flash_for': ('exec', ('entry', 'flash_for'), 'attacker'),
    'entry.self_flash': ('exec', ('entry', 'self_flash'), 'attacker'),
    'entry.second_s': ('exec', ('entry', 'second_s'), 'attacker'),
    'entry.mate_m': ('exec', ('entry', 'mate_m'), 'attacker'),
    'entry.died_s': ('exec', ('entry', 'died_s'), 'attacker'),
    'entry.traded_3s': ('exec', ('entry', 'traded_3s'), 'attacker'),
    'entry.traded_5s': ('exec', ('entry', 'traded_5s'), 'attacker'),
    'entry.kill': ('exec', ('entry', 'kill'), 'attacker'),
    'plant.site': ('plant', ('site',), 'attacker'),
    'plant.post_util': ('plant', ('post_util',), 'attacker'),
    'def.at15': ('def', ('at15',), 'defender'),
    'def.empty15': ('def', ('empty15',), 'defender'),
    'def.on_site': ('def', ('on_site',), 'defender'),
    'def.util': ('def', ('util',), 'defender'),
    'def.left_early': ('def', ('left_early',), 'defender'),
    'retake.alive': ('retake', ('alive',), 'defender'),
    'retake.arrivals': ('retake', ('arrivals',), 'defender'),
    'retake.anchors': ('retake', ('anchors',), 'defender'),
    'retake.util_before': ('retake', ('util_before',), 'defender'),
    'retake.first_alone': ('retake', ('first_alone',), 'defender'),
    'retake.defused': ('retake', ('defused',), 'defender'),
    'buy.label': ('buy', ('us',), 'us'),
    'economy.desync': ('desync', ('us',), 'us'),
    'round.deaths_traded': ('deaths', (), 'us'),
    'death_context.nearest_teammate_m': (None, (), 'us'),
}
MATCH_KEYS = {'comp.us': 'us', 'comp.them': 'them'}


class Unknown(ValueError):
    pass


def find_match(req, alias):
    for m in req['matches']:
        if m['match'] == alias:
            return m
    raise Unknown('match')


def find_round(match, number):
    if type(number) is not int:
        raise Unknown('round')
    for r in match['rounds']:
        if r['r'] == number:
            return r
    raise Unknown('round')


def role_owner(rnd, owner):
    if owner == 'us':
        return 'us'
    attack = rnd['side'] == 'attack'
    if owner == 'attacker':
        return 'us' if attack else 'them'
    return 'them' if attack else 'us'


def resolve(match, rnd, key):
    """Returns (owner, value) of a fact key; value None = null or absent (block missing)."""
    if key in MATCH_KEYS:
        if rnd is not None:
            raise Unknown('round_for_match_fact')
        side = MATCH_KEYS[key]
        return side, [p for p in match['players'] if p['player'].startswith(side + ':')]
    if key not in ROUND_KEYS or rnd is None:
        raise Unknown('fact')
    block, path, owner = ROUND_KEYS[key]
    if key == 'death_context.nearest_teammate_m':
        vals = [k['mate_m'] for k in rnd['kills'] if k['victim'].startswith('us:') and k['mate_m'] is not None]
        return 'us', (vals or None)
    if key == 'round.deaths_traded':
        return 'us', (rnd['deaths'] if rnd['deaths']['us'] else None)  # no death of ours: nothing to judge
    value = rnd[block]
    for p in path:
        if value is None:
            break
        value = value[p]
    return role_owner(rnd, owner), value


# --------------------------------------------------------------------------------------------
# Conditions (section 7.4)
SCALAR_OPS = {'eq', 'in', 'lt', 'le', 'gt', 'ge', 'present'}
LIST_OPS = {'contains', 'contains_any', 'lacks', 'lacks_all', 'empty', 'contains_value_of'}


def is_num(x):
    return type(x) in (int, float)


def same(a, b):
    if is_num(a) and is_num(b):
        return a == b
    return type(a) is type(b) and a == b


def leaves(cond):
    if 'all' in cond or 'any' in cond:
        for c in cond.get('all', []) + cond.get('any', []):
            yield from leaves(c)
    else:
        yield cond


def present(v):
    return v is not None and v != []


def scalar_op(op, x, val):
    if op == 'present':
        return present(x)
    if x is None:
        return False
    if op == 'eq':
        return same(x, val)
    if op == 'in':
        return any(same(x, v) for v in val)
    if not is_num(x):
        return False
    return {'lt': x < val, 'le': x <= val, 'gt': x > val, 'ge': x >= val}[op]


def list_op(op, xs, val, ref=None):
    if xs is None:
        return False
    if op == 'empty':
        return xs == [] or xs == {}
    if op == 'contains':
        return any(same(x, val) for x in xs)
    if op == 'contains_any':
        return any(same(x, v) for x in xs for v in val)
    if op == 'lacks':
        return not any(same(x, val) for x in xs)
    if op == 'lacks_all':
        return not any(same(x, v) for x in xs for v in val)
    if op == 'contains_value_of':
        return ref is not None and any(same(x, ref) for x in xs)
    raise ValueError('op')


def eval_leaf(leaf, v, ctx):
    op, val = leaf['op'], leaf.get('value')
    if 'field' in leaf:
        field = leaf['field']
        if isinstance(v, dict):
            x = v.get(field)
            if op == 'lt_field':
                y = v.get(val)
                return is_num(x) and is_num(y) and x < y
            return scalar_op(op, x, val) if op in SCALAR_OPS else list_op(op, x, val)
        if isinstance(v, list):  # projection of a list of objects onto one field
            return list_op(op, [e.get(field) for e in v], val)
        return False
    if op == 'contains_value_of':
        _, ref = resolve(ctx['match'], ctx['round'], val)
        return list_op(op, v, val, ref)
    if op in LIST_OPS:
        return list_op(op, v, val) if isinstance(v, (list, dict)) or v is None else False
    return scalar_op(op, v, val)


def eval_tree(cond, v, ctx):
    if 'all' in cond:
        return all(eval_tree(c, v, ctx) for c in cond['all'])
    if 'any' in cond:
        return any(eval_tree(c, v, ctx) for c in cond['any'])
    return eval_leaf(cond, v, ctx)


def element_wise(cond):
    """A `when` on a list of objects whose leaves are all scalar ops on a field is evaluated per element."""
    ls = list(leaves(cond))
    return all('field' in l and l['op'] in SCALAR_OPS for l in ls)


def matches_when(cond, v, ctx):
    if isinstance(v, list) and v and all(isinstance(e, dict) for e in v) and element_wise(cond):
        return any(eval_tree(cond, e, ctx) for e in v)
    if isinstance(v, list) and not v and element_wise(cond):
        return False
    return eval_tree(cond, v, ctx)


def only_if_ok(entry, ctx):
    for c in entry.get('only_if') or []:
        _, v = resolve(ctx['match'], ctx['round'], c['key'])
        if not eval_leaf({k: x for k, x in c.items() if k != 'key'}, v, ctx):
            return False
    return True


def principle_entries(p, key):
    return [f for f in p['facts'] if f['key'] == key]


def verdict(p, match, rnd, key):
    """not_done | done | context | none for one (principle, match, round, fact) tuple (section 7.4)."""
    entries = principle_entries(p, key)
    if not entries:
        raise Unknown('fact_not_in_principle')
    unit = p['min_evidence']['unit']
    if (unit == 'matches') != (rnd is None):
        raise Unknown('round')
    owner, v = resolve(match, rnd, key)
    if v is None:
        return 'none'
    if owner == 'them':
        return 'context'
    if rnd is not None and rnd['side'] not in p['sides']:
        return 'none'
    if rnd is not None and rnd['afk']['us']:
        return 'context'
    ctx = {'match': match, 'round': rnd}
    for pol in ('not_done', 'done'):
        for e in entries:
            if e['polarity'] == pol and only_if_ok(e, ctx) and matches_when(e['when'], v, ctx):
                return pol
    if any(e['polarity'] == 'context' for e in entries):
        return 'context'
    return 'none'


def judgeable(p, match, rnd, key):
    """Counted in an aggregate denominator: ours, in scope, not AFK, value present, only_if holds."""
    entries = [e for e in principle_entries(p, key) if e['polarity'] != 'context']
    if not entries:
        return False
    owner, v = resolve(match, rnd, key)
    if v is None or owner == 'them':
        return False
    if rnd is not None and (rnd['side'] not in p['sides'] or rnd['afk']['us']):
        return False
    return only_if_ok(entries[0], {'match': match, 'round': rnd})


# --------------------------------------------------------------------------------------------
# Aggregates (section 7.5)
def tenths(x):
    return Decimal(str(x))


def median1(values):
    """Median of DTO values, one decimal, exact half rounds up (values are tenths or integers)."""
    vals = sorted(tenths(v) for v in values if v is not None)
    if not vals:
        return None
    n = len(vals)
    mid = vals[n // 2] if n % 2 else (vals[n // 2 - 1] + vals[n // 2]) / 2
    return float(mid.quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))


def judged_keys(p):
    out = []
    for f in p['facts']:
        if f['polarity'] != 'context' and f['key'] not in out:
            out.append(f['key'])
    return out


def has_done(p, key=None):
    return any(f['polarity'] == 'done' and (key is None or f['key'] == key) for f in p['facts'])


def focus_label(match):
    return match['focus']['player'] if match['focus'] else None


def our_rounds(p, match):
    return [r for r in match['rounds'] if r['side'] in p['sides'] and not r['afk']['us']]


def counts_and_focus(pid, p, match, judged_rounds):
    """Principle-specific counts and focus counts for one match (section 7.5 table)."""
    rounds = our_rounds(p, match)
    me = focus_label(match)
    c, f = {}, {}
    ex = [r for r in rounds if r['exec']]  # our executes (attack principles only use attack rounds)
    ent = [r for r in ex if r['exec']['entry']]
    if pid == 'exec_smoke_and_flash':
        c['no_smoke'] = sum('smoke' not in r['exec']['kinds'] for r in judged_rounds)
        c['no_flash_or_stun'] = sum(not ({'flash', 'stun'} & set(r['exec']['kinds'])) for r in judged_rounds)
        c['util_players_median'] = median1(r['exec']['util_players'] for r in judged_rounds)
        f['first_entry'] = [r for r in ent if r['exec']['entry']['who'] == me]
        f['in_support_by'] = [r for r in ent if me in r['exec']['entry']['support_by']]
    elif pid in ('entry_not_dry', 'exec_chain_tight', 'entry_flash_timing'):
        key = judged_keys(p)[0]
        if pid == 'entry_not_dry':
            c['self_only'] = sum(bool(r['exec']['entry']['self_only']) for r in judged_rounds)
            c['support_s_median'] = median1(r['exec']['entry']['support_s'] for r in judged_rounds)
        if pid == 'exec_chain_tight':
            c['support_last_s_median'] = median1(r['exec']['entry']['support_last_s'] for r in judged_rounds)
            c['second_s_median'] = median1(r['exec']['entry']['second_s'] for r in ent)
        if pid == 'entry_flash_timing':
            c['self_flash'] = sum(bool(r['exec']['entry']['self_flash']) for r in judged_rounds)
        mine = [r for r in judged_rounds if r['exec']['entry']['who'] == me]
        f['first_entry'] = mine
        f['first_entry_not_done'] = [r for r in mine if verdict(p, match, r, key) == 'not_done']
        if pid != 'entry_flash_timing':
            f['in_support_by'] = [r for r in judged_rounds if me in r['exec']['entry']['support_by']]
    elif pid == 'entry_trade_spacing':
        died = [r for r in ent if r['exec']['entry']['died_s'] is not None]
        c['entry_died'] = len(died)
        c['entry_traded_3s'] = sum(r['exec']['entry']['traded_3s'] is True for r in died)
        c['entry_traded_5s'] = sum(r['exec']['entry']['traded_5s'] is True for r in died)
        c['deaths'] = sum(r['deaths']['us'] for r in rounds)
        c['deaths_traded_3s'] = sum(r['deaths']['us_traded_3s'] for r in rounds)
        c['mate_m_median'] = median1(k['mate_m'] for r in rounds for k in r['kills'] if k['victim'].startswith('us:'))
        c['second_s_median'] = median1(r['exec']['entry']['second_s'] for r in ent)
        mine = [r for r in ent if r['exec']['entry']['who'] == me]
        f['first_entry'] = mine
        f['first_entry_died'] = [r for r in mine if r['exec']['entry']['died_s'] is not None]
        f['first_entry_traded_3s'] = [r for r in mine if r['exec']['entry']['traded_3s'] is True]
        f['deaths'] = sum(1 for r in rounds for k in r['kills'] if k['victim'] == me)
        f['deaths_traded_3s'] = sum(1 for r in rounds for k in r['kills'] if k['victim'] == me and k['traded_3s'])
    elif pid == 'def_setup_cover':
        c['def_rounds'] = len(rounds)
        c['empty15_rounds'] = sum(bool(r['def'] and r['def']['empty15']) for r in rounds)
    elif pid == 'def_rotate_on_signals':
        events = [e for r in rounds if r['def'] and r['def']['left_early'] for e in r['def']['left_early']]
        bad = lambda e: e['attackers_seen'] <= 1 and e['att_util_there'] is False  # noqa: E731
        c['events'] = len(events)
        c['events_not_done'] = sum(bad(e) for e in events)
        f['left_early'] = sum(e['who'] == me for e in events)
        f['left_early_not_done'] = sum(e['who'] == me and bad(e) for e in events)
    elif pid == 'retake_together':
        planted = [r for r in rounds if r['retake'] is not None or r['plant'] is not None]
        rt = [r for r in rounds if r['retake'] and r['retake']['arrivals']]
        c['plants_against'] = len([r for r in rounds if r['plant'] is not None])
        c['defused'] = sum(bool(r['retake'] and r['retake']['defused']) for r in planted)
        gaps = []
        for r in rt:
            a = r['retake']['arrivals']
            if len(a) >= 2:
                gaps.append(tenths(a[1]['t'][1:]) - tenths(a[0]['t'][1:]))
        c['gap_s_median'] = median1(gaps)
        f['arrived'] = [r for r in rt if any(a['who'] == me for a in r['retake']['arrivals'])]
        f['first_arrival'] = [r for r in rt if r['retake']['arrivals'][0]['who'] == me]
        f['first_arrival_alone'] = [r for r in rt if r['retake']['arrivals'][0]['who'] == me and r['retake']['first_alone']]
        f['anchor'] = [r for r in rounds if r['retake'] and me in r['retake']['anchor_players']]
    elif pid == 'econ_buy_together':
        for label in ('full', 'partial', 'eco', 'split', 'pistol', 'overtime'):
            c[label] = sum(r['buy']['us'] == label for r in rounds)
        if match['focus']:
            c_f = match['focus']['economy']
            f['desync'] = c_f['solo_buy'] + c_f['solo_save']
            f['solo_buy'] = c_f['solo_buy']
            f['solo_save'] = c_f['solo_save']
            f['rounds'] = c_f['rounds']
    elif pid == 'comp_has_controller':
        for side in ('us', 'them'):
            for role in ('controller', 'initiator', 'duelist', 'sentinel'):
                if side == 'us' or role == 'controller':
                    c[f'{side}_{role}'] = sum(p_['player'].startswith(side + ':') and p_['role'] == role
                                              for p_ in match['players'])
    c['afk_excluded'] = sum(r['side'] in p['sides'] and r['afk']['us'] for r in match['rounds']) \
        if p['min_evidence']['unit'] == 'rounds' else None
    focus = None if me is None else {k: (len(v) if isinstance(v, list) else v) for k, v in f.items()}
    return c, focus


def match_aggregate(pid, p, match):
    unit = p['min_evidence']['unit']
    keys = judged_keys(p)
    won_match = match['score']['us'] > match['score']['them']
    units = [None] if unit == 'matches' else match['rounds']
    key_rows, unit_verdicts, judged_rounds = [], [], []
    for key in keys:
        of = nd = dn = 0
        for r in units:
            if not judgeable(p, match, r, key):
                continue
            of += 1
            v = verdict(p, match, r, key)
            nd += v == 'not_done'
            dn += v == 'done'
        key_rows.append({'key': key, 'of': of, 'not_done': nd, 'done': dn if has_done(p, key) else None})
    for r in units:
        vs = [verdict(p, match, r, k) for k in keys if judgeable(p, match, r, k)]
        if not vs:
            continue
        if r is not None:
            judged_rounds.append(r)
        won = won_match if r is None else r['won']
        unit_verdicts.append(('not_done' if 'not_done' in vs else 'done' if 'done' in vs else 'neither', won))
    row = {
        'of': len(unit_verdicts),
        'not_done': sum(v == 'not_done' for v, _ in unit_verdicts),
        'done': sum(v == 'done' for v, _ in unit_verdicts) if has_done(p) else None,
        'not_done_won': sum(v == 'not_done' and w for v, w in unit_verdicts),
        'done_won': sum(v == 'done' and w for v, w in unit_verdicts) if has_done(p) else None,
        'keys': key_rows,
    }
    counts, focus = counts_and_focus(pid, p, match, judged_rounds)
    return row, counts, focus, judged_rounds


SUMMABLE_SKIP = ('_median',)


def build_aggregates(req):
    """aggregates[] of the request: one row per principle and match, plus 'all' when 2+ matches."""
    out = []
    for p in req['catalog']:
        pid = p['id']
        per = []
        for m in req['matches']:
            row, counts, focus, judged = match_aggregate(pid, p, m)
            per.append((m, row, counts, focus, judged))
            out.append(dict({'principle': pid, 'scope': m['match']}, **row,
                            counts=[{'name': k, 'value': v} for k, v in counts.items()],
                            focus=None if focus is None else [{'name': k, 'value': v} for k, v in focus.items()]))
        if len(req['matches']) < 2:
            continue
        tot = {k: (None if per[0][1][k] is None else sum(x[1][k] for x in per))
               for k in ('of', 'not_done', 'done', 'not_done_won', 'done_won')}
        keys = []
        for i, kr in enumerate(per[0][1]['keys']):
            keys.append({'key': kr['key'], 'of': sum(x[1]['keys'][i]['of'] for x in per),
                         'not_done': sum(x[1]['keys'][i]['not_done'] for x in per),
                         'done': None if kr['done'] is None else sum(x[1]['keys'][i]['done'] for x in per)})
        counts = []
        for name in per[0][2]:
            if name.endswith('_median'):
                counts.append({'name': name, 'value': pooled_median(pid, name, p, per)})
            else:
                vals = [x[2][name] for x in per]
                counts.append({'name': name, 'value': None if any(v is None for v in vals) else sum(vals)})
        with_focus = [x for x in per if x[3] is not None]
        focus = None
        if with_focus:
            names = list(with_focus[0][3])
            focus = [{'name': n, 'value': sum(x[3][n] for x in with_focus)} for n in names]
        out.append(dict({'principle': pid, 'scope': 'all'}, **tot, keys=keys, counts=counts, focus=focus))
    return out


def pooled_median(pid, name, p, per):
    vals = []
    for m, _, _, _, judged in per:
        rounds = our_rounds(p, m)
        ent = [r for r in rounds if r['exec'] and r['exec']['entry']]
        if name == 'util_players_median':
            vals += [r['exec']['util_players'] for r in judged]
        elif name == 'support_s_median':
            vals += [r['exec']['entry']['support_s'] for r in judged]
        elif name == 'support_last_s_median':
            vals += [r['exec']['entry']['support_last_s'] for r in judged]
        elif name == 'second_s_median':
            vals += [r['exec']['entry']['second_s'] for r in ent]
        elif name == 'mate_m_median':
            vals += [k['mate_m'] for r in rounds for k in r['kills'] if k['victim'].startswith('us:')]
        elif name == 'gap_s_median':
            for r in rounds:
                a = r['retake']['arrivals'] if r['retake'] else []
                if len(a) >= 2:
                    vals.append(tenths(a[1]['t'][1:]) - tenths(a[0]['t'][1:]))
        else:
            raise ValueError(name)
    return median1(vals)


# --------------------------------------------------------------------------------------------
# Replay moments (section 7.7): whether a fact has a moment in a round.
NO_MOMENT = {'comp.us', 'comp.them'}


def has_moment(match, rnd, key):
    """True when the anchor the 7.7 table names for this key exists in the round (not merely its block)."""
    if key in NO_MOMENT or rnd is None:
        return False
    if key not in ROUND_KEYS:
        raise Unknown('fact')
    if key.startswith('exec.') or key == 'entrants':
        return rnd['exec'] is not None
    if key in ('entry.died_s', 'entry.traded_3s', 'entry.traded_5s'):
        return bool(rnd['exec'] and rnd['exec']['entry'] and rnd['exec']['entry']['died_s'] is not None)
    if key.startswith('entry.'):
        return bool(rnd['exec'] and rnd['exec']['entry'])
    if key.startswith('plant.'):
        return rnd['plant'] is not None
    if key in ('def.at15', 'def.empty15'):
        # the 15 s snapshot: rounds that end before barrier + 15 s keep a def block with at15 null
        return bool(rnd['def'] and rnd['def']['at15'] is not None)
    if key in ('def.on_site', 'def.util'):
        return rnd['exec'] is not None and rnd['def'] is not None
    if key == 'def.left_early':
        return bool(rnd['def'] and rnd['def']['left_early'])
    if key in ('retake.arrivals', 'retake.util_before', 'retake.first_alone'):
        return bool(rnd['retake'] and rnd['retake']['arrivals'])
    if key.startswith('retake.'):
        return rnd['retake'] is not None
    if key in ('buy.label', 'economy.desync'):
        return True
    ours = [k for k in rnd['kills'] if k['victim'].startswith('us:')]
    if key == 'round.deaths_traded':
        return any(not k['traded_3s'] for k in ours)  # the first untraded death of ours
    if key == 'death_context.nearest_teammate_m':
        return any(k['mate_m'] is not None for k in ours)  # the first death of ours with a distance
    return False


# --------------------------------------------------------------------------------------------
# Digit rule (section 7.8)
CLOCK = re.compile(r'(?<![\d.])(\d{1,2}):(\d{2})(?!\d)')
POST = re.compile(r'\+(\d+(?:\.\d+)?)')
NUMBER = re.compile(r'\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?')
ROUND_ZH = re.compile(r'第\s*((?:\d+\s*(?:[、，,和与及]\s*)?)+?)\s*(?:回合|局)')
MATCH_REF = re.compile(r'(?<![A-Za-z0-9])M(\d+)(?!\d)|\b[Mm]atch(?:es)?\s+(\d+)|第\s*(\d+)\s*场')
ROUND_EN = re.compile(r'\b(?:R|[Rr]ounds?\s+)((?:\d+(?:\s*(?:,|and|&)\s*)?)+)')
POST_STR = re.compile(r'^\+\d+\.\d$')
CLOCK_STR = re.compile(r'^\d{1,2}:\d{2}$')


EXACT = Context(prec=MAX_PREC)  # normalize() only strips zeros under it: no rounding


def dec(x, exact=False):
    """A number by value. 2.1 (`exact`) strips insignificant zeros without rounding, so 16.000...0001 stays apart
    from 16 (7.8 compares exact decimals); 2.0 is frozen with normalize() under the ambient 28-digit context."""
    d = Decimal(str(x))
    return d.normalize(EXACT) if exact else d.normalize()


def collect(value, nums, clocks, posts, exact=False):
    if isinstance(value, bool) or value is None:
        return
    if isinstance(value, (int, float)):
        nums.add(dec(value, exact))
    elif isinstance(value, str):
        if CLOCK_STR.match(value):
            clocks.add(norm_clock(value))
        elif POST_STR.match(value):
            posts.add(dec(value[1:], exact))
            nums.add(dec(value[1:], exact))
    elif isinstance(value, list):
        for v in value:
            collect(v, nums, clocks, posts, exact)
    elif isinstance(value, dict):
        for v in value.values():
            collect(v, nums, clocks, posts, exact)


def norm_clock(s):
    m, ss = s.split(':')
    return f'{int(m)}:{ss}'


class Allowed:
    def __init__(self):
        self.nums, self.clocks, self.posts, self.rounds, self.matches = set(), set(), set(), set(), set()

    def merge(self, other):
        for a in ('nums', 'clocks', 'posts', 'rounds', 'matches'):
            getattr(self, a).update(getattr(other, a))
        return self


def allowed_for_item(req, principle_id, evidence, exact=False):
    a = Allowed()
    matches = {}
    for ev in evidence:
        m = find_match(req, ev['match'])
        matches[m['match']] = m
        a.matches.add(dec(m['match'][1:], exact))
        if ev['round'] is not None:
            r = find_round(m, ev['round'])
            a.rounds.add(dec(ev['round'], exact))
            a.nums.add(dec(ev['round'], exact))
            collect(r, a.nums, a.clocks, a.posts, exact)
    for row in req['aggregates']:
        if row['principle'] == principle_id:
            collect({k: row[k] for k in ('of', 'not_done', 'done', 'not_done_won', 'done_won', 'keys')},
                    a.nums, a.clocks, a.posts, exact)
            collect([c['value'] for c in row['counts']], a.nums, a.clocks, a.posts, exact)
            collect([c['value'] for c in row['focus'] or []], a.nums, a.clocks, a.posts, exact)
    for m in matches.values():
        if m['focus']:
            collect([[f['n'], f['of_n']] for f in m['focus']['facts']], a.nums, a.clocks, a.posts, exact)
    for p in req['catalog']:
        if p['id'] == principle_id:
            collect([t['value'] for t in p['thresholds']], a.nums, a.clocks, a.posts, exact)
    return a


def digit_violations(text, a, exact=False):
    """Returns the offending tokens (as strings) of one text under the allowed set (`exact`: see dec)."""
    t = unicodedata.normalize('NFKC', text)
    bad = []
    spans = []
    for mt in MATCH_REF.finditer(t):
        n = next(g for g in mt.groups() if g is not None)
        if dec(n, exact) not in a.matches:
            bad.append('match ' + n)
        spans.append(mt.span())
    for rx in (ROUND_ZH, ROUND_EN):
        for mt in rx.finditer(t):
            for n in re.findall(r'\d+', mt.group(1)):
                if dec(n, exact) not in a.rounds:
                    bad.append('round ' + n)
            spans.append(mt.span(1))
    def masked(s):
        chars = list(s)
        for x, y in spans:
            for i in range(x, y):
                chars[i] = ' '
        return ''.join(chars)
    t = masked(t)
    for mt in POST.finditer(t):
        if dec(mt.group(1), exact) not in a.posts:
            bad.append('+' + mt.group(1))
        spans.append(mt.span())
    t = masked(t)
    for mt in CLOCK.finditer(t):
        if norm_clock(mt.group(0)) not in a.clocks:
            bad.append(mt.group(0))
        spans.append(mt.span())
    t = masked(t)
    for mt in NUMBER.finditer(t):
        if dec(mt.group(0).replace(',', ''), exact) not in a.nums:
            bad.append(mt.group(0))
    return bad


# --------------------------------------------------------------------------------------------
# Validation (section 7.13)
class Invalid(ValueError):
    def __init__(self, code, where=''):
        super().__init__(code)
        self.code, self.where = code, where


def text_len(text, lang):
    t = unicodedata.normalize('NFKC', text)
    return len(re.sub(r'\s', '', t)) if lang == 'zh-CN' else len(t.split())


def item_texts(kind, item):
    if kind == 'issue':
        names = ('title', 'observed', 'fix_team', 'fix_you')
    elif kind == 'strength':
        names = ('title', 'text')
    else:
        names = ('text',)
    return [(f'{kind}.{n}', item[n]) for n in names if item[n] is not None]


def has_focus(req):
    return any(m['focus'] for m in req['matches'])


EVIDENCE_STAGES = ('tuple', 'polarity', 'minimum')
# Fixed code priority inside a step that can produce more than one code (7.13): lower wins.
# Step 10 is the only such step in validate(); step 1 (too_large, json) is the transport step and
# has the same fixed order.
STEP_PRIORITY = {'evidence_unknown': 0, 'evidence_polarity': 0, 'evidence_too_few': 0, 'evidence_context_only': 1}


def check_evidence(req, p, evidence, want, stage):
    """One stage of steps 8-10 for one item, over all its tuples (7.13).

    want = 'not_done' (issue: min_evidence n) or 'done' (strength: one). The stages run in order over
    every tuple, so the code never depends on the order of the evidence list: 'tuple' (every tuple
    exists: match, round, fact in principle), then 'polarity', then 'minimum'.
    """
    verdicts = []
    for ev in evidence:
        try:
            m = find_match(req, ev['match'])
            rnd = None if ev['round'] is None else find_round(m, ev['round'])
            verdicts.append(verdict(p, m, rnd, ev['fact']))
        except Unknown:
            if stage == 'tuple':
                raise Invalid('evidence_unknown')
            raise
    if stage == 'tuple':
        return
    if stage == 'polarity':
        if any(v not in (want, 'context') for v in verdicts):
            raise Invalid('evidence_polarity')
        return
    counted = {ev['match'] if p['min_evidence']['unit'] == 'matches' else (ev['match'], ev['round'])
               for ev, v in zip(evidence, verdicts) if v == want}
    if not evidence:
        raise Invalid('evidence_too_few')
    if not counted:
        raise Invalid('evidence_context_only')
    if len(counted) < (p['min_evidence']['n'] if want == 'not_done' else 1):
        raise Invalid('evidence_too_few')


def check_replay(req, p, item):
    """Exactly one replay per issue (7.7). Match-unit principles have no moment: round must be null."""
    rp = item['replay']
    if not principle_entries(p, rp['fact']):
        raise Invalid('replay')
    if p['min_evidence']['unit'] == 'matches':
        if rp['round'] is not None or not any(ev['match'] == rp['match'] for ev in item['evidence']):
            raise Invalid('replay')
        return
    if rp['round'] is None or not any(ev['match'] == rp['match'] and ev['round'] == rp['round']
                                      for ev in item['evidence']):
        raise Invalid('replay')
    m = find_match(req, rp['match'])
    if not has_moment(m, find_round(m, rp['round']), rp['fact']):
        raise Invalid('replay')


def validate(req, output, identities=()):
    """Returns (normalized output, repairs). Raises Invalid(code) on the first failing step."""
    try:
        check_schema(output, schema('output'))
    except ValueError:
        raise Invalid('schema')
    out = copy.deepcopy(output)
    repairs = []
    if out['contract'] != req['contract']:
        raise Invalid('schema')
    # Local repairs that never need the model (7.13): trim lists, drop fix_you without a focus.
    for key in ('issues', 'strengths', 'next_match'):
        if len(out[key]) > LIMITS[key]:
            repairs.append({'code': f'{key}_trimmed', 'dropped': len(out[key]) - LIMITS[key]})
            out[key] = out[key][:LIMITS[key]]
    for kind in ('issues', 'strengths'):
        for i, item in enumerate(out[kind]):
            if len(item['evidence']) > LIMITS['evidence']:
                repairs.append({'code': 'evidence_trimmed', 'item': f'{kind}[{i}]',
                                'dropped': len(item['evidence']) - LIMITS['evidence']})
                item['evidence'] = item['evidence'][:LIMITS['evidence']]
    if not has_focus(req):
        for i, item in enumerate(out['issues']):
            if item['fix_you'] is not None:
                item['fix_you'] = None
                repairs.append({'code': 'fix_you_dropped', 'item': f'issues[{i}]'})
    # 2 language
    lang = req['language']
    if out['language'] != lang:
        raise Invalid('language')
    texts = [('summary', out['summary'])]
    for kind, items in (('issue', out['issues']), ('strength', out['strengths']), ('next_match', out['next_match'])):
        for item in items:
            texts += item_texts(kind, item)
    for name, t in texts:
        if (lang == 'zh-CN') != bool(HAN.search(t)):
            raise Invalid('language', name)
    # 3 length and counts
    if not out['issues'] or not out['next_match']:
        raise Invalid('length', 'count')
    for name, t in texts:
        if not t.strip():
            raise Invalid('length', name)
        zh, en = TEXT_LIMITS[name]
        if text_len(t, lang) > (zh if lang == 'zh-CN' else en):
            raise Invalid('length', name)
        breaks = len(re.findall(r'\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]', t))
        if breaks and (name != 'issue.observed' or breaks >= OBSERVED_MAX_LINES):
            raise Invalid('length', name)
    catalog = {p['id']: p for p in req['catalog']}
    # Strengths: any failure in steps 4-9 drops the strength instead of failing the report.
    kept = []
    for i, s in enumerate(out['strengths']):
        try:
            p = catalog.get(s['principle'])
            if p is None:
                raise Invalid('unknown_id')
            for stage in EVIDENCE_STAGES:
                check_evidence(req, p, s['evidence'], 'done', stage)
            a = allowed_for_item(req, p['id'], s['evidence'])
            if any(digit_violations(t, a) for _, t in item_texts('strength', s)):
                raise Invalid('digits')
            if any(k['principle'] == s['principle'] for k in kept):
                raise Invalid('duplicate_principle')
            kept.append(s)
        except Invalid as e:
            repairs.append({'code': 'strength_dropped', 'item': f'strengths[{i}]', 'reason': e.code})
    out['strengths'] = kept
    # 4 ids
    for i, item in enumerate(out['issues']):
        if item['principle'] not in catalog:
            raise Invalid('unknown_id', f'issues[{i}]')
        p = catalog[item['principle']]
        order = {'low': 0, 'medium': 1}
        if order[item['confidence']] > order[p['confidence']]:
            item['confidence'] = p['confidence']
            repairs.append({'code': 'confidence_clamped', 'item': f'issues[{i}]'})
    # 8-10 evidence tuples, polarity, minimum: each stage over all tuples of all issues before the next.
    # A stage runs over every issue and reports its highest-priority code (STEP_PRIORITY), so the code
    # never depends on the order of the issues (7.13).
    for stage in EVIDENCE_STAGES:
        found = []
        for i, item in enumerate(out['issues']):
            try:
                check_evidence(req, catalog[item['principle']], item['evidence'], 'not_done', stage)
            except Invalid as e:
                found.append(Invalid(e.code, f'issues[{i}]'))
        if found:
            raise min(found, key=lambda e: STEP_PRIORITY[e.code])
    # 8 replay
    for i, item in enumerate(out['issues']):
        try:
            check_replay(req, catalog[item['principle']], item)
        except Unknown:
            raise Invalid('replay', f'issues[{i}]')
        except Invalid as e:
            raise Invalid(e.code, f'issues[{i}]')
    # 9 digits
    issue_allowed = []
    for i, item in enumerate(out['issues']):
        a = allowed_for_item(req, item['principle'], item['evidence'])
        issue_allowed.append(a)
        for name, t in item_texts('issue', item):
            if digit_violations(t, a):
                raise Invalid('digits', f'issues[{i}].{name}')
    summary_allowed = Allowed()
    for a in issue_allowed:
        summary_allowed.merge(a)
    for m in req['matches']:
        summary_allowed.matches.add(dec(m['match'][1:]))
        collect([m['score']['us'], m['score']['them'], m['rounds_played']], summary_allowed.nums,
                summary_allowed.clocks, summary_allowed.posts)
    if digit_violations(out['summary'], summary_allowed):
        raise Invalid('digits', 'summary')
    for i, n in enumerate(out['next_match']):
        if 0 <= n['issue'] < len(out['issues']) and digit_violations(n['text'], issue_allowed[n['issue']]):
            raise Invalid('digits', f'next_match[{i}]')
    # 10 duplicates
    seen = [item['principle'] for item in out['issues']]
    if len(seen) != len(set(seen)):
        raise Invalid('duplicate_principle')
    # 11 next_match references: an index past the issues drops the line; none left fails
    nm = []
    for i, n in enumerate(out['next_match']):
        if not 0 <= n['issue'] < len(out['issues']):
            repairs.append({'code': 'next_match_dropped', 'item': f'next_match[{i}]'})
            continue
        nm.append(n)
    if not nm:
        raise Invalid('next_match')
    out['next_match'] = nm
    # 12 privacy
    try:
        scan_private(json.dumps(out, ensure_ascii=False), identities)
    except ValueError:
        raise Invalid('privacy')
    return out, repairs


# ============================================================================================
# Contract 2.1 (TEAM_ASSESSMENT part 5). Everything below is new in TA-5; the 2.0 code above is unchanged.
LIMITS_21 = {'issues': 3, 'strengths': 3, 'next_match': 3, 'evidence': 5, 'steps': 4, 'keep': 2}
MINS_21 = {'steps': 2, 'keep': 1}
# (zh characters, en words), 5.1; zh counts code points after NFKC, whitespace excluded.
TEXT_LIMITS_21 = {
    'summary': (140, 60),
    'issue.title': (16, 10),  # the prompt asks for <= 8 en words; 2 words of slack (AI2-7e/7f)
    'issue.observed': (320, 140),
    'issue.why': (100, 45),
    'issue.steps': (40, 18),
    'issue.fix_you': (120, 55),
    'strength.title': (16, 10),  # as issue.title
    'strength.observed': (200, 90),
    'strength.why': (80, 35),
    'strength.keep': (40, 18),
    'strength.you': (80, 35),
    'next_match.text': (40, 20),
}
# Contract 2.1: the "n of m" line plus one line per cited round (evidence <= 5), AI2-7e/7f.
OBSERVED_MAX_LINES_21 = 6
LINE_BREAK = re.compile(r'\r\n|[\n\r\v\f\x1c-\x1e\x85  ]')
EVIDENCE_CODES_21 = ('evidence_unknown', 'evidence_polarity', 'evidence_too_few', 'evidence_context_only')
REQUEST_KEYS_21 = ('contract', 'language', 'catalog_version', 'matches', 'catalog', 'aggregates', 'assessment',
                   'verdicts')


def _assessment():
    """The shipped local assessment (llm/coach/assessment.py), imported late: it imports this module itself."""
    from coach import assessment
    return assessment


# ---- request (5.2) ---------------------------------------------------------------------------
def assessment_scopes(req):
    return [m['match'] for m in req['matches']] + (['all'] if len(req['matches']) > 1 else [])


def assessment_rows(req):
    """One row per match alias, plus `all` when two or more matches: [principle, tier, place] in display order."""
    rows = []
    for scope in assessment_scopes(req):
        a = _assessment().assess_request(req, scope)
        rows.append({'scope': scope, 'issues': a['issues'], 'strengths': a['strengths'], 'thin': a['thin'],
                     'na': a['na']})
    return rows


def unit_verdicts(p, match):
    """7.5 unit verdict per round number (None for a match unit): not_done / done / neither."""
    return _assessment().unit_verdicts(p, match)


def verdict_rows(req):
    """5.2 `verdicts`: per principle (catalog order) and match (M1..Mn), the judgeable rounds whose 7.4 tuple
    verdict is not_done, and those whose tuple is done inside a 7.5 unit-done round, per judged fact key (catalog
    order; context facts never listed), rounds ascending, [null] for a match unit, empty sides omitted."""
    out = []
    for p in req['catalog']:
        match_unit = p['min_evidence']['unit'] == 'matches'
        for m in req['matches']:
            units = unit_verdicts(p, m)
            rounds = [None] if match_unit else sorted(m['rounds'], key=lambda r: r['r'])
            nd, dn = {}, {}
            for k in judged_keys(p):
                for rnd in rounds:
                    if not judgeable(p, m, rnd, k):
                        continue
                    number = None if rnd is None else rnd['r']
                    v = verdict(p, m, rnd, k)
                    if v == 'not_done':
                        nd.setdefault(k, []).append(number)
                    elif v == 'done' and units.get(number) == 'done':
                        dn.setdefault(k, []).append(number)
            row = {'principle': p['id'], 'scope': m['match']}
            if nd:
                row['not_done'] = nd
            if dn:
                row['done'] = dn
            out.append(row)
    return out


def with_21(req):
    """A 2.0-shaped request (matches, catalog, aggregates built) as contract 2.1, keys in the wire order."""
    out = dict(req, contract=CONTRACT, assessment=assessment_rows(req), verdicts=verdict_rows(req))
    return {k: out[k] for k in REQUEST_KEYS_21}


def selected_row(req):
    """5.1: the assessment row of the selected scope (one match: M1; several: all)."""
    scope = 'all' if len(req['matches']) > 1 else 'M1'
    return next(a for a in req['assessment'] if a['scope'] == scope)


# ---- paired references (LLM_DESIGN 7.8 "2.1 paired references", TA-5 ruling 5) ----------------
# Pass 0, on NFKC text, before the 7.8 passes and without masking. A pair group is a match token immediately
# followed by a round token, joined only by optional whitespace and at most one fixed joiner (straight or curly 's); or (English) a round
# token followed by of / in and a match token. Every round number of a round-token list pairs with the match.
MATCH_TOKEN = re.compile(r'(?<![A-Za-z0-9])M(\d+)(?!\d)|\b[Mm]atch(?:es)?\s+(\d+)|第\s*(\d+)\s*场(?:比赛)?')
PAIR_JOIN = re.compile(r"\s*(?:的|比赛的|'s|’s|,|，|:|：)?\s*")  # ’s: the curly apostrophe (phase 1 ruling 4)
PAIR_REVERSE_JOIN = re.compile(r'\s+(?:of|in)\s+')


def _round_token_at(t, pos):
    """The 7.8 round token (ROUND_ZH or ROUND_EN, lists included) starting exactly at pos: its numbers, or None."""
    for rx in (ROUND_ZH, ROUND_EN):
        mt = rx.match(t, pos)
        if mt:
            return [int(n) for n in re.findall(r'\d+', mt.group(1))]
    return None


def paired_references(text):
    """Every (match number, round number) pair the text writes (pass 0), in text order, duplicates kept."""
    t = unicodedata.normalize('NFKC', text)
    out = []
    for mt in MATCH_TOKEN.finditer(t):
        m = int(next(g for g in mt.groups() if g is not None))
        rounds = _round_token_at(t, PAIR_JOIN.match(t, mt.end()).end())  # no joiner can start a round token
        out += [(m, r) for r in rounds or []]
    for rx in (ROUND_ZH, ROUND_EN):
        for rt in rx.finditer(t):
            join = PAIR_REVERSE_JOIN.match(t, rt.end())
            if join is None:
                continue
            mt = MATCH_TOKEN.match(t, join.end())
            if mt:
                m = int(next(g for g in mt.groups() if g is not None))
                out += [(m, int(n)) for n in re.findall(r'\d+', rt.group(1))]
    return out


def pair_violations(text, pairs):
    """Pass 0 tokens `pair M<m> R<r>` whose (match, round) is not one retained evidence tuple's (match, round)."""
    return [f'pair M{m} R{r}' for m, r in paired_references(text) if (f'M{m}', r) not in pairs]


# ---- allowed sets of an evidence list (5.4 step 9 base, 5.5) -----------------------------------
def unknown_subtype(req, p, ev):
    """How far an unknown tuple resolves (5.4 table): match / shape / round / fact; None for a known tuple."""
    try:
        m = find_match(req, ev['match'])
    except Unknown:
        return 'match'
    if (p['min_evidence']['unit'] == 'matches') != (ev['round'] is None):
        return 'shape'
    if ev['round'] is not None:
        try:
            find_round(m, ev['round'])
        except Unknown:
            return 'round'
    try:
        verdict(p, m, None if ev['round'] is None else find_round(m, ev['round']), ev['fact'])
    except Unknown:
        return 'fact'
    return None


def tuple_allowed(req, p, ev, a, pairs):
    """Adds what one tuple lets a retained sentence cite, as far as it resolves in the request (5.4 table).

    known  the 7.8 per-tuple part (match number, that match's focus facts, round number, every value of the
           round) and its (match, round) pair
    match  its literal match and round numbers and the pair; nothing resolves
    shape  match number, focus facts; the round number if written and the round's values if the round exists;
           no pair
    round  match number, focus facts, round number and the pair
    fact   match number, focus facts, round number, the pair and every value of the round
    """
    sub = unknown_subtype(req, p, ev)
    literal = re.fullmatch(r'M(\d+)', ev['match'])
    if literal:
        a.matches.add(dec(literal.group(1), True))
    m = None if sub == 'match' else find_match(req, ev['match'])
    if m is not None and m['focus']:
        collect([[f['n'], f['of_n']] for f in m['focus']['facts']], a.nums, a.clocks, a.posts, True)
    if type(ev['round']) is not int:
        return
    a.rounds.add(dec(ev['round'], True))
    a.nums.add(dec(ev['round'], True))
    if sub != 'shape':
        pairs.add((ev['match'], ev['round']))
    if sub in (None, 'shape', 'fact') and m is not None:
        try:
            collect(find_round(m, ev['round']), a.nums, a.clocks, a.posts, True)
        except Unknown:
            pass


def evidence_allowed(req, p, evidence):
    """(Allowed, pairs) of one item: the principle's own part (aggregate rows, thresholds) plus every tuple's."""
    a = allowed_for_item(req, p['id'], [], exact=True)
    pairs = set()
    for ev in evidence:
        tuple_allowed(req, p, ev, a, pairs)
    return a, pairs


def violations_21(fields, a, pairs):
    """Every (field occurrence, token) failing the 7.8 digit rule or pass 0. A field occurrence is (field name,
    index among the fields of that name), e.g. the second step or the first linked next_match line (5.4)."""
    out, seen = set(), {}
    for name, text in fields:
        occ = (name, seen.get(name, 0))
        seen[name] = occ[1] + 1
        out.update((occ, tok) for tok in digit_violations(text, a, exact=True))
        out.update((occ, tok) for tok in pair_violations(text, pairs))
    return out


def item_violations(req, p, fields, evidence):
    a, pairs = evidence_allowed(req, p, evidence)
    return violations_21(fields, a, pairs)


# ---- validator 2.1 (5.4) ---------------------------------------------------------------------
def texts_21(kind, item):
    if kind == 'issue':
        out = [('issue.title', item['title']), ('issue.observed', item['observed']), ('issue.why', item['why'])]
        out += [('issue.steps', s) for s in item['steps']]
        out += [('issue.fix_you', item['fix_you'])] if item['fix_you'] is not None else []
    elif kind == 'strength':
        out = [('strength.title', item['title']), ('strength.observed', item['observed']),
               ('strength.why', item['why'])]
        out += [('strength.keep', s) for s in item['keep']]
        out += [('strength.you', item['you'])] if item['you'] is not None else []
    else:
        out = [('next_match.text', item['text'])]
    return out


def stable_tuples(p, evidence):
    """5.6 stable order: match number, round (null first), catalog fact order."""
    facts = [f['key'] for f in p['facts']]
    return sorted(evidence, key=lambda ev: (int(ev['match'][1:]), -1 if ev['round'] is None else ev['round'],
                                            facts.index(ev['fact'])))


def classify_21(req, p, evidence, want):
    """Per tuple (5.3): ('unknown', None), ('bad', None) for a wrong polarity (incl. 'none'), ('ok', unit) for a
    tuple of the wanted polarity (a strength's done tuple only inside a unit-done round), ('ok', None) for context."""
    out = []
    for ev in evidence:
        if unknown_subtype(req, p, ev) is not None:
            out.append(('unknown', None))
            continue
        m = find_match(req, ev['match'])
        rnd = None if ev['round'] is None else find_round(m, ev['round'])
        v = verdict(p, m, rnd, ev['fact'])
        unit = ev['match'] if p['min_evidence']['unit'] == 'matches' else (ev['match'], ev['round'])
        if v == want and (want == 'not_done' or unit_verdicts(p, m).get(ev['round']) == 'done'):
            out.append(('ok', unit))
        elif v == 'context':
            out.append(('ok', None))
        else:
            out.append(('bad', None))
    return out


def evidence_phase(req, p, kind, evidence, fields):
    """5.4 step 9 (issues) / step 6 (strengths) for one item: (survivors, repair or None), or Invalid(code).

    Base V0: violations of the retained fields with every tuple in place (unknown tuples as far as they resolve).
    V1: the same fields with the survivors only. A new (field occurrence, token) means a retained sentence leans
    on a dropped tuple: the original code returns (evidence_unknown if an unknown tuple was dropped, else
    evidence_polarity) instead of the repair."""
    want = 'not_done' if kind == 'issue' else 'done'
    cls = classify_21(req, p, evidence, want)
    survivors = [ev for ev, (c, _) in zip(evidence, cls) if c == 'ok']
    dropped = [(ev, c) for ev, (c, _) in zip(evidence, cls) if c != 'ok']
    if dropped and item_violations(req, p, fields, survivors) - item_violations(req, p, fields, evidence):
        raise Invalid('evidence_unknown' if any(c == 'unknown' for _, c in dropped) else 'evidence_polarity')
    units = {u for c, u in cls if c == 'ok' and u is not None}
    need = p['min_evidence']['n'] if kind == 'issue' else max(1, p['min_evidence']['n'])
    if not survivors:
        raise Invalid('evidence_too_few')
    if not units:
        raise Invalid('evidence_context_only')
    if len(units) < need:
        raise Invalid('evidence_too_few')
    if not dropped:
        return survivors, None
    refs = stable_tuples(p, [ev for ev, c in dropped if c == 'bad'])
    return survivors, {'code': 'evidence_dropped', 'unknown': sum(c == 'unknown' for _, c in dropped),
                       'polarity': sum(c == 'bad' for _, c in dropped),
                       'refs': [[ev['match'], ev['round'], ev['fact']] for ev in refs]}


def replay_valid(req, p, rp, evidence):
    """7.7 for a requested replay: a fact of the principle, one retained tuple's (match, round), a moment."""
    try:
        if not principle_entries(p, rp['fact']):
            return False
        if p['min_evidence']['unit'] == 'matches':
            return rp['round'] is None and any(ev['match'] == rp['match'] for ev in evidence)
        if rp['round'] is None or not any(ev['match'] == rp['match'] and ev['round'] == rp['round']
                                          for ev in evidence):
            return False
        m = find_match(req, rp['match'])
        return has_moment(m, find_round(m, rp['round']), rp['fact'])
    except Unknown:
        return False


def fallback_replay(req, p, evidence, want):
    """5.4 step 10 / strength replay: in stable order, the first tuple of the wanted polarity with a moment, then
    the first context tuple with a moment. A match unit has no moment: an issue gets its first wanted-polarity
    tuple, else its first context tuple, with a null round; a strength gets none (no replay button, 5.7)."""
    tuples = stable_tuples(p, evidence)
    match_unit = p['min_evidence']['unit'] == 'matches'
    if match_unit and want == 'done':
        return None
    for pol in (want, 'context'):
        for ev in tuples:
            m = find_match(req, ev['match'])
            rnd = None if ev['round'] is None else find_round(m, ev['round'])
            if verdict(p, m, rnd, ev['fact']) != pol:
                continue
            if match_unit:
                return {'match': ev['match'], 'round': None, 'fact': ev['fact']}
            if has_moment(m, rnd, ev['fact']):
                return dict(ev)
    return None


I64 = (-2 ** 63, 2 ** 63)


def wide_integer(value):
    """2.1 integer policy at step 2, with the Rust port: an integer slot takes an integer literal within i64. The
    schema already rejects a float there (0.0, 15.0: `type(x) is int`); this rejects an integer beyond i64, which
    Rust cannot hold as one. The 2.1 output schema has no `number` slot."""
    if isinstance(value, dict):
        return any(wide_integer(v) for v in value.values())
    if isinstance(value, list):
        return any(wide_integer(v) for v in value)
    return type(value) is int and not I64[0] <= value < I64[1]


def validate_21(req, output, identities=()):
    """Contract 2.1 (5.4 steps 2-14). Returns (normalized output, repairs, strength replays) or raises Invalid.

    Repairs are records with card keys, sorted canonically (5.6); strength replays are derived locally after step
    13, one per retained strength in order ({match, round, fact} or None), and are not part of the output."""
    # 2 structure
    try:
        check_schema(output, schema('output', '2.1'))
    except ValueError:
        raise Invalid('schema')
    if wide_integer(output):
        raise Invalid('schema')
    if output['contract'] != '2.1' or req['contract'] != '2.1':
        raise Invalid('schema', 'contract')
    out = copy.deepcopy(output)
    repairs = []
    lang = req['language']
    catalog = {p['id']: p for p in req['catalog']}
    row = selected_row(req)
    E = {x[0] for x in row['issues']}
    S = {x[0] for x in row['strengths']}

    def card(kind, item):
        return {'kind': kind, 'principle': item['principle'] if item['principle'] in catalog else None}

    # 3 keep the first N; no focus player anywhere -> fix_you / you null
    for key in ('issues', 'strengths', 'next_match'):
        if len(out[key]) > LIMITS_21[key]:
            repairs.append({'code': f'{key}_trimmed', 'dropped': len(out[key]) - LIMITS_21[key]})
            out[key] = out[key][:LIMITS_21[key]]
    for key, kind, lst in (('issues', 'issue', 'steps'), ('strengths', 'strength', 'keep')):
        for item in out[key]:
            if len(item[lst]) > LIMITS_21[lst]:
                repairs.append({'code': f'{lst}_trimmed', 'item': card(kind, item),
                                'dropped': len(item[lst]) - LIMITS_21[lst]})
                item[lst] = item[lst][:LIMITS_21[lst]]
            if len(item['evidence']) > LIMITS_21['evidence']:
                repairs.append({'code': 'evidence_trimmed', 'item': card(kind, item),
                                'dropped': len(item['evidence']) - LIMITS_21['evidence']})
                item['evidence'] = item['evidence'][:LIMITS_21['evidence']]
    if not has_focus(req):
        for key, kind, field in (('issues', 'issue', 'fix_you'), ('strengths', 'strength', 'you')):
            for item in out[key]:
                if item[field] is not None:
                    item[field] = None
                    repairs.append({'code': f'{field}_dropped', 'item': card(kind, item)})
    # 4 language
    if out['language'] != lang:
        raise Invalid('language')
    texts = [('summary', out['summary'])]
    for kind, key in (('issue', 'issues'), ('strength', 'strengths'), ('next_match', 'next_match')):
        for item in out[key]:
            texts += texts_21(kind, item)
    for name, t in texts:
        if (lang == 'zh-CN') != bool(HAN.search(t)):
            raise Invalid('language', name)
    # 5 length: list minimums, the issue / action minimum when E is non-empty, texts and line breaks
    for key, lst in (('issues', 'steps'), ('strengths', 'keep')):
        if any(len(item[lst]) < MINS_21[lst] for item in out[key]):
            raise Invalid('length', f'{key}.{lst}')
    if E and (not out['issues'] or not out['next_match']):
        raise Invalid('length', 'count')
    for name, t in texts:
        zh, en = TEXT_LIMITS_21[name]
        if not t.strip() or text_len(t, lang) > (zh if lang == 'zh-CN' else en):
            raise Invalid('length', name)
        breaks = len(LINE_BREAK.findall(t))
        if breaks and (name != 'issue.observed' or breaks >= OBSERVED_MAX_LINES_21):
            raise Invalid('length', name)
    # 6 strengths: id, local eligibility, evidence phase (done), digits, first per principle; a failure drops it
    kept = []
    for s in out['strengths']:
        try:
            p = catalog.get(s['principle'])
            if p is None:
                raise Invalid('unknown_id')
            if s['principle'] not in S:
                raise Invalid('strength_not_local')
            fields = texts_21('strength', s)
            survivors, rep = evidence_phase(req, p, 'strength', s['evidence'], fields)
            if item_violations(req, p, fields, survivors):
                raise Invalid('digits')
            if any(k['principle'] == s['principle'] for k in kept):
                raise Invalid('duplicate_principle')
            s['evidence'] = survivors
            if rep:
                repairs.append(dict(rep, item=card('strength', s)))
            kept.append(s)
        except Invalid as e:
            repairs.append({'code': 'strength_dropped', 'item': card('strength', s), 'reason': e.code})
    out['strengths'] = kept
    # 7 ids over the whole report; confidence clamp
    order = {'low': 0, 'medium': 1}
    for i, item in enumerate(out['issues']):
        if item['principle'] not in catalog:
            raise Invalid('unknown_id', f'issues[{i}]')
        p = catalog[item['principle']]
        if order[item['confidence']] > order[p['confidence']]:
            item['confidence'] = p['confidence']
            repairs.append({'code': 'confidence_clamped', 'item': card('issue', item)})
    # 8 consistency: resolve every action to its issue object, drop non-local issues, then drop and remap actions
    links = [(n, out['issues'][n['issue']] if 0 <= n['issue'] < len(out['issues']) else None)
             for n in out['next_match']]
    local = []
    for item in out['issues']:
        if item['principle'] in E:
            local.append(item)
        else:
            repairs.append({'code': 'issue_not_local', 'item': card('issue', item)})
    out['issues'] = local
    if E and not out['issues']:
        raise Invalid('consistency')
    actions = []
    for n, target in links:
        index = next((i for i, item in enumerate(out['issues']) if item is target), None)
        if index is None:
            repairs.append({'code': 'next_match_dropped', 'issue': None if target is None else card('issue', target),
                            'reason': 'index_out_of_range' if target is None else 'issue_not_local'})
            continue
        actions.append(dict(n, issue=index))
    out['next_match'] = actions
    # 9 evidence phase over every issue; one code by priority, never by order
    found, reps = set(), []
    for i, item in enumerate(out['issues']):
        p = catalog[item['principle']]
        fields = texts_21('issue', item) + [('next_match.text', n['text']) for n in out['next_match'] if n['issue'] == i]
        try:
            item['evidence'], rep = evidence_phase(req, p, 'issue', item['evidence'], fields)
            if rep:
                reps.append(dict(rep, item=card('issue', item)))
        except Invalid as e:
            found.add(e.code)
    for code in EVIDENCE_CODES_21:
        if code in found:
            raise Invalid(code)
    repairs += reps
    # 10 replay: a valid requested replay stays; otherwise the stable fallback; none -> fail
    for i, item in enumerate(out['issues']):
        p = catalog[item['principle']]
        if replay_valid(req, p, item['replay'], item['evidence']):
            continue
        fb = fallback_replay(req, p, item['evidence'], 'not_done')
        if fb is None:
            raise Invalid('replay', f'issues[{i}]')
        item['replay'] = fb
        repairs.append({'code': 'replay_replaced', 'item': card('issue', item),
                        'ref': [fb['match'], fb['round'], fb['fact']]})
    # 11 digits on every retained field; the summary over the union of the retained items (5.5)
    summary_a, summary_pairs = Allowed(), set()
    for i, item in enumerate(out['issues']):
        p = catalog[item['principle']]
        a, pairs = evidence_allowed(req, p, item['evidence'])
        summary_a.merge(a)
        summary_pairs |= pairs
        if violations_21(texts_21('issue', item), a, pairs):
            raise Invalid('digits', f'issues[{i}]')
        for j, n in enumerate(out['next_match']):
            if n['issue'] == i and violations_21(texts_21('next_match', n), a, pairs):
                raise Invalid('digits', f'next_match[{j}]')
    for i, s in enumerate(out['strengths']):
        a, pairs = evidence_allowed(req, catalog[s['principle']], s['evidence'])
        summary_a.merge(a)
        summary_pairs |= pairs
        if violations_21(texts_21('strength', s), a, pairs):
            raise Invalid('digits', f'strengths[{i}]')
    for m in req['matches']:
        summary_a.matches.add(dec(m['match'][1:], True))
        collect([m['score']['us'], m['score']['them'], m['rounds_played']], summary_a.nums, summary_a.clocks,
                summary_a.posts, True)
    if violations_21([('summary', out['summary'])], summary_a, summary_pairs):
        raise Invalid('digits', 'summary')
    # 12 duplicates
    ids = [item['principle'] for item in out['issues']]
    if len(ids) != len(set(ids)):
        raise Invalid('duplicate_principle')
    # 13 actions
    if E and not out['next_match']:
        raise Invalid('next_match')
    # strength replays (after 13, local, not output)
    strength_replays = [fallback_replay(req, catalog[s['principle']], s['evidence'], 'done') for s in out['strengths']]
    # 14 privacy: the normalized report and the repair records
    repairs = sorted(repairs, key=lambda r: json.dumps(r, sort_keys=True, ensure_ascii=False))
    try:
        scan_private(json.dumps([out, repairs], ensure_ascii=False), identities)
    except ValueError:
        raise Invalid('privacy')
    return out, repairs, strength_replays
