"""AI2-9 local team assessment: the frozen algorithm of docs/TEAM_ASSESSMENT.md part 1 (fix round).

Assessment uses the shipped module and the shipped, versioned llm/team_assessment.json: there is no second rules
file. Every comparison is done in exact fractions. Round verdicts are the contract 2.0 ones (LLM_DESIGN 7.4/7.5,
llm/coach/reference.py), so local and AI counts never disagree.

Usage (env loaded, the 13 exports present):
    python research/ai2/team_assessment.py --build        # clean build: request cache, both languages
    python research/ai2/team_assessment.py --write-rules  # recompute the reference block of the shipped rules
    python research/ai2/team_assessment.py                # single-match check, leave-one-match-out reference
    python research/ai2/team_assessment.py --full         # single-match check, shipped reference
    python research/ai2/team_assessment.py --pooled       # pooled `all` check: eval inputs + match windows

Output: $VRF_COACH_HOME/qa/AI2-9/assessment*.json (replay IDs, team colours, agent labels and round numbers
only; no account IDs, no coordinates).
"""
import argparse
import collections
import json
import os
import sys
from fractions import Fraction as F
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
import coach_example as ce  # noqa: E402
from coach import assessment  # noqa: E402
from coach.assessment import RULES_FILE, holds, load_rules, shipped_rates, unit_verdicts  # noqa: E402

ref = ce.reference
HOME = Path(os.environ.get('VRF_COACH_HOME', Path.home() / '.vrf-coach'))
QA = HOME / 'qa' / 'AI2-9'
CACHE = QA / 'requests'
LANGS = ('zh-CN', 'en')
EVAL = ROOT / 'llm' / 'coach' / 'eval'


# ---- TA-1 guard: entry after the plant (orchestrator ruling 2026-11-20) --------------------------
# When the engine's entry_ms is later than the attack row's plant_ms, the round has no entry fact and no
# execute rule: the DTO round carries `exec: null`, so every entry/execute key is "not applicable" in the
# 7.4 verdicts, the 7.5 aggregates, the verdict lists and the local assessment alike. The time is not patched.
# In the 13 local exports exactly two rounds trip it (1c6279a5 Red R3, 9cf73d54 Red R12); in both the
# execute itself is also after the plant. Open data note for TA-1 (TEAM_ASSESSMENT 1.9).
ENTRY_AFTER_PLANT_SQL = """
    SELECT e.round_number + 1, e.team, e.entry_ms, t.plant_ms FROM team_exec_facts e
    JOIN round_tactics t ON t.round_number = e.round_number AND t.team = e.team
    WHERE t.plant_ms IS NOT NULL AND e.entry_ms IS NOT NULL
    ORDER BY 1"""
GUARDED = {}  # replay id -> [(round, attacking team)] withheld by the guard


def entry_after_plant(con):
    return [(r, team) for r, team, entry, plant in con.execute(ENTRY_AFTER_PLANT_SQL).fetchall()
            if assessment.entry_after_plant(entry, plant)]


def guard_dto(con, mid, dto):
    hits = entry_after_plant(con)
    GUARDED[mid] = hits
    rounds = {r for r, _ in hits}
    for rnd in dto['rounds']:
        if rnd['r'] in rounds:
            rnd['exec'] = None
    return dto


if not getattr(ce.Match.build, 'entry_guard', False):  # every DTO built in this process gets the guard
    _build_2_0 = ce.Match.build

    def _guarded_build(self):
        return guard_dto(self.con, self.mid, _build_2_0(self))

    _guarded_build.entry_guard = True
    ce.Match.build = _guarded_build


# ---- request cache ---------------------------------------------------------------------------
def build_cache():
    """One contract 2.0 request per (match, team, language); focus = the recording player on that team."""
    CACHE.mkdir(parents=True, exist_ok=True)
    exports = HOME / 'exports'

    class AnyMatch(ce.Match):
        def __init__(self, mid, anchor, focus, lang, alias):  # no is_me anchor check
            self.mid, self.anchor, self.lang, self.alias, self.focus = mid, anchor, lang, alias, focus
            self.con = ce.run.run_sql(exports / mid)
            ce.check_golden(self.con, mid)
            self.tx = json.loads((ROOT / 'i18n' / f'tactics.{lang}.json').read_text(encoding='utf-8'))
            self.m = ce.rows(self.con, 'SELECT * FROM match')[0]
            self.players = ce.rows(self.con, 'SELECT * FROM players')
            self.by_state = {p['player_state']: f"{p['team']} {p['agent_en']}" for p in self.players}

    catalogs = {lang: ce.catalog_block(lang) for lang in LANGS}
    tx = {lang: json.loads((ROOT / 'i18n' / f'tactics.{lang}.json').read_text(encoding='utf-8')) for lang in LANGS}
    n = 0
    for g in sorted((ROOT / 'tests' / 'golden' / 'team_facts').glob('*.json')):
        mid = g.stem
        gold = json.loads((ROOT / 'tests' / 'golden' / f'{mid}.json').read_text(encoding='utf-8'))
        me = [p['key'] for p in gold['players'] if p.get('is_me')][0]
        m = None
        for team in ('Blue', 'Red'):
            focus = me if me.startswith(team) else None
            for lang in LANGS:
                if m is None:
                    m = AnyMatch(mid, team, focus, lang, 'M1')
                m.anchor, m.focus, m.lang, m.tx = team, focus, lang, tx[lang]
                version, catalog = catalogs[lang]
                req = {'contract': '2.0', 'language': lang, 'catalog_version': version,
                       'matches': [m.build()], 'catalog': catalog, 'aggregates': []}
                req['aggregates'] = ref.build_aggregates(req)
                (CACHE / f'{mid}.{team}.{lang}.json').write_text(json.dumps(req, ensure_ascii=False), encoding='utf-8')
                n += 1
        print('built', mid, 'guard', GUARDED.get(mid), flush=True)
    (CACHE / 'entry_guard.json').write_text(json.dumps(
        {mid: [[r, team] for r, team in hits] for mid, hits in sorted(GUARDED.items()) if hits}), encoding='utf-8')
    print(f'{n} requests in {CACHE}')


def load_guard():
    """[(replay, round, attacking team)] the entry-after-plant guard withheld when the cache was built."""
    f = CACHE / 'entry_guard.json'
    if not f.exists():
        sys.exit(f'no {f}; rebuild the request cache with --build (it predates the guard)')
    return sorted((mid, r, team) for mid, hits in json.loads(f.read_text(encoding='utf-8')).items() for r, team in hits)


def load(lang='zh-CN'):
    out = {}
    for f in sorted(CACHE.glob(f'*.{lang}.json')):
        mid, team = f.name.split('.')[:2]
        out[(mid, team)] = json.loads(f.read_text(encoding='utf-8'))
    if not out:
        sys.exit(f'no {lang} requests in {CACHE}; run with --build first')
    return out


# ---- reference rates (§1.5) ----------------------------------------------------------------------
def reference_counts(reqs, rules, exclude=None):
    """{pid: [bad, good, of]} summed over every team-match (both teams of each replay), opportunity-weighted."""
    tot = collections.defaultdict(lambda: [0, 0, 0])
    for (mid, _), req in reqs.items():
        if mid == exclude:
            continue
        m = req['matches'][0]
        for p, a in zip(req['catalog'], [x for x in req['aggregates'] if x['scope'] == 'M1']):
            units = unit_verdicts(p, m)
            x = assessment.measure_match(p, a, m, rules['principles'][p['id']], units)
            t = tot[p['id']]
            t[0] += len(x['bad_units'])
            t[1] += len(x['good_units'])
            t[2] += x['of']
    return dict(tot)


def reference_rates(reqs, rules, exclude=None):
    """{pid: (bad rate, good rate)} as exact fractions; None where the rule has no such side or no sample."""
    out = {}
    for pid, (b, g, of) in reference_counts(reqs, rules, exclude).items():
        rule = rules['principles'][pid]
        out[pid] = ([b, of] if of else None, [g, of] if of and rule['good'] else None)
    return out


def write_rules(reqs):
    rules = load_rules()
    for pid, (b, g, of) in reference_counts(reqs, rules).items():
        rule = rules['principles'][pid]
        rule['reference'] = {'bad': [b, of], 'good': [g, of] if rule['good'] else None} if of else None
    rules['reference_sample']['team_matches'] = len(reqs)
    RULES_FILE.write_text(dump_rules(rules), encoding='utf-8')
    print('wrote', RULES_FILE)


def dump_rules(rules):
    """Readable layout: one line per scalar or small object, one line per principle."""
    def one(v):
        return json.dumps(v, ensure_ascii=False, separators=(', ', ': '))
    lines = ['{']
    keys = list(rules)
    for i, k in enumerate(keys):
        end = ',' if i < len(keys) - 1 else ''
        if k in ('reference_sample', 'principles', 'labels', 'next_groups'):
            sub = rules[k]
            lines.append(f' "{k}": {{')
            for j, (kk, vv) in enumerate(sub.items()):
                comma = ',' if j < len(sub) - 1 else ''
                if (k, kk) == ('next_groups', 'groups'):
                    lines.append(f'  "{kk}": [')
                    lines += [f'   {one(x)}' + (',' if n < len(vv) - 1 else '') for n, x in enumerate(vv)]
                    lines.append(f'  ]{comma}')
                else:
                    lines.append(f'  "{kk}": {one(vv)}{comma}')
            lines.append(' }' + end)
        else:
            lines.append(f' "{k}": {one(rules[k])}{end}')
    return '\n'.join(lines + ['}']) + '\n'


def assess_request(req, rules, rates, scope):
    """Project the shipped assessment into the established research report fields."""
    result = assessment.assess_request(req, scope, rules=rules, rates=rates)
    items = {}
    for row in result['items']:
        x = dict(row)
        pid = x['principle']
        x['placement'] = rules['principles'][pid]['placement']
        if x['verdict'] == 'none':
            x['verdict'] = 'silent' if rules['principles'][pid]['unit'] == 'matches' else 'mixed'
        x['bad_n'], x['good_n'] = len(x['bad_units']), len(x['good_units'])
        x['excess'] = None if x['excess'] is None else F(*x['excess'])
        bad_rate = rates[pid][0]
        x['universal'] = bad_rate is not None and F(*bad_rate) >= F(*rules['universal_bad_rate'])
        x['label'] = None
        if x['place'] in ('card', 'list', 'list_hidden') and x['label_key']:
            if x['label_prefix_key']:
                x['label'] = 'overflow'
            elif x['place'] != 'card' and x['verdict'] == 'bad' and x['universal']:
                x['label'] = 'universal'
            else:
                x['label'] = 'common'
        items[pid] = x

    out = {'items': list(items.values()), 'thin': result['thin'], 'na': result['na'],
           'trend': [x for x in items.values() if x['place'] == 'trend'],
           'mixed': [pid for pid, x in items.items() if x['verdict'] == 'mixed']}
    for verdict, field, eligible in (('bad', 'issues', 'issue_eligible'), ('good', 'strengths', 'strength_eligible')):
        placed = result[field]
        out[eligible] = [pid for pid, x in items.items() if x['verdict'] == verdict]
        out[verdict + '_cards'] = [items[pid] for pid, _, place in placed if place == 'card']
        out[verdict + '_list'] = [items[pid] for pid, _, place in placed if place == 'list']
        out[verdict + '_more'] = sum(x['place'] == 'list_hidden' for x in out[verdict + '_list'])
    return out


# ---- reports ---------------------------------------------------------------------------------------
def fmt_item(x):
    n = x['n']
    units = x['bad_units'] if x['verdict'] == 'bad' else x['good_units']
    ex = '' if x['excess'] is None else f" ex{float(x['excess']):+.2f}"
    lab = f" [{x['label']}]" if x.get('label') else ''
    return f"{x['principle']}({n}/{x['of']}{ex} {x['tier']}{lab} " \
           f"{','.join(f'{a}R{r}' if r else a for a, r in units[:4])})"


def single_report(reqs, rules, mode):
    shipped = shipped_rates(rules)
    dist = {k: collections.Counter() for k in ('abs_bad', 'bad_A', 'bad_cards', 'bad_list', 'good_cards', 'good_list',
                                                 'bad_hidden')}
    by_p = {k: collections.Counter() for k in ('bad_card', 'bad_card_A', 'bad_card_B', 'bad_list', 'good_card',
                                                 'good_list', 'first_bad', 'thin', 'na', 'trend_bad', 'trend_good',
                                                 'both_hold')}
    rows = []
    for (mid, team), req in reqs.items():
        rates = shipped if mode == 'full' else reference_rates(reqs, rules, exclude=mid)
        a = assess_request(req, rules, rates, 'M1')
        m = req['matches'][0]
        bad_all = [x for x in a['items'] if x['verdict'] == 'bad']
        dist['abs_bad'][min(len(bad_all), 3)] += 1
        dist['bad_A'][min(sum(x['tier'] == 'A' and x['placement'] != 'trend' for x in bad_all), 3)] += 1
        dist['bad_cards'][len(a['bad_cards'])] += 1
        dist['good_cards'][len(a['good_cards'])] += 1
        dist['bad_list'][min(len(a['bad_list']), 3)] += 1
        dist['good_list'][min(len(a['good_list']), 3)] += 1
        dist['bad_hidden'][a['bad_more']] += 1
        for x in a['bad_cards']:
            by_p['bad_card'][x['principle']] += 1
            by_p['bad_card_' + x['tier']][x['principle']] += 1
        for x in a['good_cards']:
            by_p['good_card'][x['principle']] += 1
        for x in a['bad_list']:
            by_p['bad_list'][x['principle']] += 1
        for x in a['good_list']:
            by_p['good_list'][x['principle']] += 1
        for x in a['trend']:
            if x['verdict'] in ('bad', 'good'):
                by_p['trend_' + x['verdict']][x['principle']] += 1
        for p in a['thin']:
            by_p['thin'][p] += 1
        for p in a['na']:
            by_p['na'][p] += 1
        for x in a['items']:
            rule = rules['principles'][x['principle']]
            if x['verdict'] == 'bad' and holds(x['good_n'], x['of'], rule['good'], 1):
                by_p['both_hold'][x['principle']] += 1
        if a['bad_cards']:
            by_p['first_bad'][a['bad_cards'][0]['principle']] += 1
        print(f"{mid} {team:4} {m['score']['us']:2}-{m['score']['them']:<2} "
              f"BAD {' '.join(fmt_item(x) for x in a['bad_cards'])} | list {','.join(x['principle'] + '/' + x['label'] for x in a['bad_list'])}\n"
              f"{'':17}GOOD {' '.join(fmt_item(x) for x in a['good_cards'])} | list {','.join(x['principle'] for x in a['good_list'])}"
              f" | trend {','.join(x['principle'] + ':' + x['verdict'] for x in a['trend'])}"
              f" | thin {','.join(a['thin'])} | na {','.join(a['na'])}")
        rows.append({'replay': mid, 'team': team, 'score': m['score'], 'focus': m['focus']['player'] if m['focus'] else None,
                     **{k: [compact_item(x) for x in a[k]] for k in ('bad_cards', 'bad_list', 'good_cards', 'good_list', 'trend')},
                     'thin': a['thin'], 'na': a['na'], 'mixed': a['mixed'],
                     'issue_eligible': a['issue_eligible'], 'strength_eligible': a['strength_eligible']})
    print(f'\ndistribution over {len(reqs)} team-matches ({mode} reference):')
    for k, c in dist.items():
        print(f'  {k:11}', dict(sorted(c.items())))
    for k, c in by_p.items():
        print(f'  {k:11}', c.most_common())
    return rows, dist, by_p


def compact_item(x):
    return {'principle': x['principle'], 'verdict': x['verdict'], 'tier': x['tier'], 'place': x.get('place'),
            'label': x.get('label'), 'n': x['n'], 'of': x['of'],
            'excess': None if x['excess'] is None else [x['excess'].numerator, x['excess'].denominator],
            'bad_units': x['bad_units'], 'good_units': x['good_units'], 'detail': x['detail'],
            'untraded_entry': x['untraded_entry']}


def eval_input(case):
    """A frozen 2.0 eval input (AI2-5i) with the entry-after-plant guard applied the way a 2.1 build applies it:
    rounds come from the request cache's guard list, mapped to aliases through the AI2-5i specs; aggregates are
    rebuilt. Returns (request, ['M2 R3', ...])."""
    req = json.loads((EVAL / case['input']).read_text(encoding='utf-8'))
    guard = collections.defaultdict(set)
    for mid, r, _ in load_guard():
        guard[mid].add(r)
    spec = next(s for s in ce.EVAL if s['id'] == case['id'])
    hits = []
    for i, (mid, _, _) in enumerate(spec['matches']):
        m = req['matches'][i]
        for rnd in m['rounds']:
            if rnd['r'] in guard.get(mid, ()):
                rnd['exec'] = None
                hits.append(f"{m['match']} R{rnd['r']}")
    if hits:
        req['aggregates'] = ref.build_aggregates(req)
    return req, hits


def window_requests(reqs):
    """The recorder's consecutive windows, in replay-ID order as in the design check."""
    mine = sorted(key for key, req in reqs.items() if req['matches'][0]['focus'])
    for size in (3, 5):
        for i in range(len(mine) - size + 1):
            group = mine[i:i + size]
            matches = [dict(reqs[key]['matches'][0], match=f'M{j}') for j, key in enumerate(group, 1)]
            req = {'catalog': reqs[group[0]]['catalog'], 'matches': matches}
            req['aggregates'] = ref.build_aggregates(req)
            yield size, req


def pooled_report(rules):
    """Pooled `all` scope on the eval inputs (real multi-match requests) and on windows of the recorder's matches."""
    rates = shipped_rates(rules)
    out = []
    cases = json.loads((EVAL / 'cases.json').read_text(encoding='utf-8'))['cases']
    for c in cases:
        req, guarded = eval_input(c)
        scope = 'all' if len(req['matches']) > 1 else 'M1'
        a = assess_request(req, rules, rates, scope)
        if guarded:
            print(f"{c['id']}: entry-after-plant guard withheld {', '.join(guarded)}")
        print(f"{c['id']} scope={scope}  BAD {' '.join(fmt_item(x) for x in a['bad_cards'])} | list "
              f"{','.join(x['principle'] + '/' + x['label'] for x in a['bad_list'])}\n"
              f"{'':22}GOOD {' '.join(fmt_item(x) for x in a['good_cards'])} | list {','.join(x['principle'] for x in a['good_list'])}"
              f" | trend {','.join(x['principle'] + ':' + x['verdict'] for x in a['trend'])} | thin {','.join(a['thin'])}")
        out.append({'case': c['id'], 'scope': scope, 'issue_eligible': a['issue_eligible'],
                    'strength_eligible': a['strength_eligible'],
                    'bad_cards': [x['principle'] for x in a['bad_cards']], 'good_cards': [x['principle'] for x in a['good_cards']],
                    'bad_list': [[x['principle'], x['label']] for x in a['bad_list']]})
    win = collections.Counter()
    first = collections.Counter()
    universal_A = 0
    for size, req in window_requests(load()):
        a = assess_request(req, rules, rates, 'all')
        universal_A += sum(x['universal'] and x['verdict'] == 'bad' and x['tier'] == 'A' for x in a['items'])
        win[(size, len(a['bad_cards']), len(a['good_cards']))] += 1
        if a['bad_cards']:
            first[a['bad_cards'][0]['principle']] += 1
    print('pooled windows (size, bad cards, good cards):', dict(sorted(win.items())))
    print('pooled windows first bad card:', first.most_common())
    print('pooled windows: universal principles that cleared the tier A gate (kept list-only):', universal_A)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--build', action='store_true')
    ap.add_argument('--write-rules', action='store_true')
    ap.add_argument('--full', action='store_true', help='shipped reference instead of leave-one-match-out')
    ap.add_argument('--pooled', action='store_true')
    args = ap.parse_args()
    if args.build:
        build_cache()
    reqs = load()
    rules = load_rules()
    if args.write_rules:
        write_rules(reqs)
        rules = load_rules()
    print(f"rules {rules['version']}; reference over {rules['reference_sample']['team_matches']} team-matches:")
    for pid, (b, g) in shipped_rates(rules).items():
        rb, rg = (None if rate is None else F(*rate) for rate in (b, g))
        print(f"  {pid:24} bad {'-' if rb is None else f'{rb} = {float(rb):.3f}':>16}  "
              f"good {'-' if rg is None else f'{rg} = {float(rg):.3f}':>16}")
    QA.mkdir(parents=True, exist_ok=True)
    if args.pooled:
        out = pooled_report(rules)
        (QA / 'assessment.pooled.json').write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf-8')
        return
    mode = 'full' if args.full else 'loo'
    rows, dist, by_p = single_report(reqs, rules, mode)
    f = QA / ('assessment.full.json' if args.full else 'assessment.json')
    f.write_text(json.dumps({'rules_version': rules['version'], 'reference_mode': mode, 'rows': rows,
                             'distribution': {k: dict(c) for k, c in dist.items()},
                             'by_principle': {k: dict(c) for k, c in by_p.items()}},
                            ensure_ascii=False, indent=1, default=str), encoding='utf-8')
    print('wrote', f)


if __name__ == '__main__':
    main()
