"""TA-4: the Python reference of the App's local team assessment (the parity tests of phase 2). No AI is called.

It runs the TA-1 assessment (llm/coach/assessment.py) with the final TA-2a schematic modes and builds every card, list
row, trend line and thin / n.a. line with the TA-3f fixture builder (research/ai2/teamwork_fixtures.py, read-only
use). The "Open in round review" link fields (anchor and merged sub-anchor) and part B "我自己" come from the
team_round_replay rows the App's Rust import writes (TA-2b dump). The App builds the same sections itself
(app/src/teamwork-build.ts over the `team_assessment` command); app/tests/assessment-parity.test.ts compares them.

Output: $VRF_COACH_HOME/qa/TA-4/phase2/reference/ (outside the repository): single/<stem>.json (both teams and part B
of all ten players) and merged/<set>.json for the sets of app/tests/ta4_merged_sets.json. Sentences are
[slot, key, params] per language, agent name tokens such as ⟦Red Sage⟧, round numbers, replay times in ms and
registry keys. No account IDs, no coordinates.

Run (from vrf-coach/): python3 app/tests/assessment_proto.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / 'research' / 'ai2'))
sys.path.insert(0, str(ROOT / 'llm'))

import teamwork_fixtures as TF  # noqa: E402
from coach import assessment, reference  # noqa: E402

LANGS = TF.LANGS
OUT = TF.HOME / 'qa' / 'TA-4' / 'phase2' / 'reference'
DATA = ROOT / 'app' / 'src' / 'fixtures' / 'data.json'
SETS = HERE / 'ta4_merged_sets.json'
# The execute principles judge the execute; their row anchor is the merged entry moment that holds it (ROUND_REPLAY
# B.7: 03a473ff Blue R13 entry:13 holds exec:13), so the link carries exec:<r> as the merged sub-anchor.
SUB_KIND = {'exec_smoke_and_flash': 'exec', 'exec_chain_tight': 'exec'}


def requests(mid, team):
    out = {}
    for lang in LANGS:
        req = json.loads((TF.REQ / f'{mid}.{team}.{lang}.json').read_text(encoding='utf-8'))
        req['_lang'] = lang
        out[lang] = req
    return out


def names_of(req, team):
    out = {}
    for p in req['matches'][0]['players']:
        side, agent = p['player'].split(':', 1)
        out[f"{team if side == 'us' else TF.RP.other_team(team)} {agent}"] = p['name']
    return out


def modes_of(mid, team, alias):
    out = {}
    for key, sch in (TF.load_schematics(mid).get(team) or {}).items():
        r, pid = key.split(':', 1)
        mode = (sch.get('scene') or {}).get('mode')
        if mode:
            out[(pid, alias, int(r))] = mode
    return out


def link_of(rows, mid, team, pid, r):
    """The five link fields plus the merged sub-anchor, and the replay times the card buttons seek to."""
    row = next((x for x in rows.get(team, []) if x['r'] == r), None)
    out = {'m': mid, 'team': team, 'r': r, 'p': pid}
    if row is None:
        out['row'] = 'missing'
        return out
    out['row'] = row['state']
    view = next((v for v in row['views'] if v['p'] == pid), None)
    if view is None:
        out['view'] = False
        return out
    out['view'] = view['st']
    anchor = view.get('anchor')
    moment = next((x for x in row['moments'] if x['id'] == anchor), None) if anchor else None
    if moment:
        out['a'] = anchor
        out['t'] = moment['t']
        kind = SUB_KIND.get(pid)
        sub = next((c for c in moment.get('c') or [] if kind and c[0] == kind and c[1] != anchor), None)
        if sub:
            out['sub'] = sub[1]
            out['t'] = sub[2]   # B.7: the sub-anchor's own stored time
    return out


def retitle(sents, lang, catalog):
    """Name consistency (TA-4 proto r1): the list rows ("也没做到" / "也做到了"), the trend line and the "next" step name a
    principle by its card title in the teamwork copy, not by the catalog short name (principles.*), so every name
    the user reads matches a card title."""
    by_short = {p['short']: p['id'] for p in catalog}
    for s in sents:
        if len(s) != 3 or not isinstance(s[1], str) or not isinstance(s[2], dict) or 'short' not in s[2]:
            continue
        key, params = s[1], s[2]
        parts = key.split('.')
        if key.startswith('assessment.p.') and parts[-1] in ('list', 'trend'):
            params['short'] = TF.render(lang, f'assessment.p.{parts[2]}.{parts[3]}.title', {})
        elif key == 'assessment.next':
            params['short'] = TF.render(lang, f'assessment.p.{by_short[params["short"]]}.bad.title', {})
    return sents


def card_title(lang, pid):
    """The name of a principle in a list line: its card title (the "要改的" one, which every principle has)."""
    return TF.render(lang, f'assessment.p.{pid}.bad.title', {})


def grey_lines(section, ress, langs):
    """The "样本太少" / "不适用" lines (TA-4 phase 2 fix 4): the principles named by their card titles, as the list
    rows are (revision 1 item 5)."""
    for kind in ('thin', 'na'):
        if ress['zh-CN'][kind]:
            section['lines'][kind] = {}
            for lang in langs:
                lst = TF.L(lang, 'Blue').lst([card_title(lang, p) for p in ress[lang][kind]], pair=False)
                section['lines'][kind][lang] = [['line', f'assessment.{kind}_line', dict(list=lst)]]


def item_meta(it):
    return {k: it.get(k) for k in ('principle', 'verdict', 'place', 'tier', 'n', 'of')}


def single(mid, team, rows):
    reqs = requests(mid, team)
    modes = modes_of(mid, team, 'M1')
    names, ress = {}, {}
    for lang in LANGS:
        res = assessment.assess_request(reqs[lang], 'M1', schematic_modes=modes)
        TF._RES[id(reqs[lang])] = res
        ress[lang] = res
        names[lang] = names_of(reqs[lang], team)
    res0 = ress['zh-CN']
    items_by_pid = {it['principle']: it for it in res0['items'] if it['verdict'] == 'bad' and it['place']}
    section = {'match': mid, 'team': team, 'status': 'ok', 'names': names, 'items': [], 'lines': {}}
    for it in res0['items']:
        if not it['place']:
            continue
        entry = item_meta(it)
        entry['lead'] = it['lead_round'][1] if it.get('lead_round') else None
        entry['cited'] = [r for _, r in it['cited_rounds'] if r is not None]
        full = {'names': names}
        line = {}
        for lang in LANGS:
            it_l = next(i for i in ress[lang]['items'] if i['principle'] == it['principle'])
            card = dict(it_l, place='card') if it_l['place'] == 'trend' else it_l
            full[lang] = retitle(TF.build_card(f'{mid}.{team}', reqs[lang], ress[lang], card, {}, names[lang],
                                               items_by_pid), lang, reqs[lang]['catalog'])
            if it_l['place'] in ('list', 'list_hidden', 'trend'):
                line[lang] = retitle(TF.build_card(f'{mid}.{team}', reqs[lang], ress[lang], it_l, {}, names[lang],
                                                   items_by_pid, full=False), lang, reqs[lang]['catalog'])
        TF.resolve_rounds(full)
        entry['card'] = {lang: full[lang] for lang in LANGS}
        if line:
            entry['line'] = line
        if it['verdict'] == 'bad' and entry['lead'] is not None:
            entry['links'] = {str(r): link_of(rows, mid, team, it['principle'], r) for r in entry['cited']}
        section['items'].append(entry)
    grey_lines(section, ress, LANGS)
    return section


def merged(stems, rows_by_mid):
    """A merged report of 2-5 matches: the `all` scope, aliases M1... in the given order."""
    per = [(mid, team, requests(mid, team)) for mid, team in stems]
    alias_of = {f'M{j}': (mid, team) for j, (mid, team, _) in enumerate(per, 1)}
    names = {lang: {} for lang in LANGS}
    for mid, team, reqs in per:
        for lang in LANGS:
            for label, name in names_of(reqs[lang], team).items():
                agent = label.split(' ', 1)[1]
                names[lang][f'Red {agent}'] = names[lang][f'Blue {agent}'] = name
    modes = {}
    for j, (mid, team, _) in enumerate(per, 1):
        modes.update(modes_of(mid, team, f'M{j}'))
    reqs, ress, per_alias = {}, {}, {}
    for lang in LANGS:
        matches = [dict(r[lang]['matches'][0], match=f'M{j}') for j, (_, _, r) in enumerate(per, 1)]
        req = {'catalog': per[0][2][lang]['catalog'], 'matches': matches, '_lang': lang}
        req['aggregates'] = reference.build_aggregates(req)
        res = assessment.assess_request(req, 'all', schematic_modes=modes)
        reqs[lang], ress[lang] = req, res
        per_alias[lang] = {a: assessment.assess_request(req, a, schematic_modes=modes) for a in alias_of}
    res0 = ress['zh-CN']
    section = {'merged': [[a, mid, team] for a, (mid, team) in alias_of.items()], 'status': 'ok', 'names': names,
               'items': [], 'lines': {}}
    items_by_pid = {it['principle']: it for it in res0['items'] if it['verdict'] == 'bad' and it['place']}
    for it in res0['items']:
        if not it['place']:
            continue
        pid, verdict = it['principle'], it['verdict']
        entry = item_meta(it)
        entry['lead'] = list(it['lead_round']) if it.get('lead_round') else None
        entry['cited'] = [list(c) for c in it['cited_rounds']]
        split = []
        for a in alias_of:
            sub = next(i for i in per_alias['zh-CN'][a]['items'] if i['principle'] == pid)
            units = [u for u in it[f'{verdict}_units'] if u[0] == a]
            split.append([a, len(units), sub['of']])
        entry['split'] = split
        full = {'names': names}
        line = {}
        for lang in LANGS:
            it_l = next(i for i in ress[lang]['items'] if i['principle'] == pid)
            full[lang] = retitle(merged_card(reqs[lang], ress[lang],
                                             dict(it_l, place='card') if it_l['place'] == 'trend' else it_l,
                                             alias_of, names[lang], items_by_pid), lang, reqs[lang]['catalog'])
            if it_l['place'] in ('list', 'list_hidden', 'trend'):
                line[lang] = retitle(merged_line(reqs[lang], it_l), lang, reqs[lang]['catalog'])
        TF.resolve_rounds(full)
        entry['card'] = {lang: full[lang] for lang in LANGS}
        if line:
            entry['line'] = line
        if verdict == 'bad' and entry['lead'] is not None:
            entry['links'] = {}
            for a, r in entry['cited']:
                if r is not None:
                    mid, team = alias_of[a]
                    entry['links'][f'{a}:{r}'] = link_of(rows_by_mid[mid], mid, team, pid, r)
        section['items'].append(entry)
    grey_lines(section, ress, LANGS)
    return section


def merged_line(req, it):
    lang = req['_lang']
    pid, verdict = it['principle'], it['verdict']
    P = f'assessment.p.{pid}.{verdict}'
    short = next(p['short'] for p in req['catalog'] if p['id'] == pid)
    x = TF.L(lang, 'Blue')
    if it['place'] == 'trend':
        return [['line1', f'{P}.trend', dict(short=short, n=it['n'], of=it['of'])]]
    lp = dict(short=short, n=it['n'], of=it['of'])
    if pid == 'comp_has_controller':
        lp = dict(short=short, n=it['n'], k=it.get('k', 1))
    return [['list_row', f'{P}.list', lp]] + TF.label_sents(x, it)


def merged_card(req, res, it, alias_of, names, items_by_pid):
    """build_card for the pooled scope. Differences from the single-match card (TEAM_ASSESSMENT Part 4, merged report):
    line 1 counts the pooled units, each cited round is written for its own match (its own team colour) and gets the
    alias prefix in the UI, the roster steps use every agent we played in these matches, and "your part" and the
    retake time budget are left out (Part 4 does not say how they pool; listed as open questions)."""
    lang = req['_lang']
    pid, verdict = it['principle'], it['verdict']
    P = f'assessment.p.{pid}.{verdict}'
    pooled = dict(req, aggregates=[a for a in req['aggregates'] if a['scope'] == 'all'])
    TF._RES[id(pooled)] = res
    first_alias = next(iter(alias_of))
    x = TF.L(lang, alias_of[first_alias][1], names)
    sents = [['title', f'{P}.title', {}]] + TF.label_sents(x, it)
    if pid == 'comp_has_controller':
        sents.append(['line1', f'{P}.what1_pooled', dict(n=it['n'], k=it['of'])])
    else:
        for k, p in TF.what1(x, pid, verdict, it, pooled, req['matches'][0]):
            sents.append(['line1' if k.endswith('what1') else 'line2', k, p])
    if it.get('expected') is not None:
        sents.append(['ref', 'assessment.ref_grey', dict(expected=it['expected'])])
    cited = [(a, r) for a, r in it['cited_rounds'] if r is not None]
    fixed = sum(TF.count_units(TF.swap_names(TF.render(lang, k, p), names), lang) for slot, k, p in sents
                if slot in ('line1', 'line2'))
    variants = []
    for a, r in cited:
        mid, team = alias_of[a]
        m = next(mm for mm in req['matches'] if mm['match'] == a)
        variants.append(TF.round_variants(TF.L(lang, team, names), pid, verdict, TF.round_dto(m, r), r, names))
    if pid == 'comp_has_controller':
        miss = [a for a, r in it['cited_rounds']]
        sents.append(['line2', 'assessment.round.comp', dict(matches=TF.L(lang, 'Blue').lst(miss, pair=False))])
    sents.append(['__rounds__', [f'{a}:{r}' for a, r in cited], dict(fixed=fixed, variants=variants)])
    why, solo = TF.why_params(lang, pid, req['catalog'])
    sents.append(['why', 'assessment.why', why])
    if solo:
        sents.append(['solo', 'assessment.solo_tag', {}])
        sents.append(['solo', 'raw', dict(text=solo)])
    if verdict == 'bad':
        union = {'players': [], 'rounds': req['matches'][0]['rounds'], 'map': req['matches'][0]['map']}
        seen = set()
        for mm in req['matches']:
            for p in mm['players']:
                if p['player'].startswith('us:') and p['player'] not in seen:
                    seen.add(p['player'])
                    union['players'].append(p)
        for k, p in TF.steps(x, pid, verdict, union, x.team):
            if pid == 'def_setup_cover' and k.endswith('step_each'):
                continue   # names one map; a merged report can span maps
            sents.append(['step', k, p])
    else:
        sents.append(['keep', f'{P}.keep1', {}])
        nxt = it.get('next')
        if nxt and nxt in items_by_pid:
            ni = items_by_pid[nxt]
            sec = {'card': 'bad', 'list': 'bad_list', 'list_hidden': 'bad_list', 'trend': 'trend'}[ni['place']]
            nshort = next(p['short'] for p in req['catalog'] if p['id'] == nxt)
            sents.append(['keep', 'assessment.next', dict(short=nshort, of=ni['of'], n=ni['n'], section=x.t(f'assessment.section.{sec}'))])
    if pid == 'entry_not_dry' and verdict == 'good':
        sents.append(['limit', f'{P}.limit', dict(self_only=TF.agg_of(pooled, pid)[1].get('self_only', 0))])
    else:
        sents.append(['limit', f'{P}.limit', {}])
    return sents

# ---- Part B "我自己" (TA-4 proto r1) -------------------------------------------------------------------------------
# Only facts with a verified source (ROUND_REPLAY A.1 / C.0, TEAM_ASSESSMENT 2.1 table B):
#   entries      the coach request DTO round block of the player's team: exec.entry.who (K3, first in) and
#                exec.entrants (team_entrants, PP against the DTO), attack rounds where our team executed;
#   support      DTO exec.entry.support_by: the player's counted utility on the hit lane in the 15 s before a teammate's
#                entry (the engine's entry.dry window; the player is not the entrant);
#   deaths       DTO kills where the player is the victim, traded_3s (K5: recomputed from the raw kills);
#   trades       a teammate death with traded_3s whose killer the player killed within 3 s after it (ms times from
#                the round_tactics kill events the App already loads; the 3 s rule is the engine's, K6);
#   key rounds   team_round_replay moments of the player's team row: clutch (K9, ours, n_opp >= 1) with the end
#                moment's won (K11); first_blood (K1) where the player killed or died first (traded_3s from the DTO);
#                the last round of the match (the end moment, the DTO kills of that round).
# Left out (no verified source in the stored data): positions / spacing per round, who the player "played with",
# util that was not on an entry lane, damage, comms; focus facts ("你的部分") exist only for the recorder.

def ms_clock(row, t):
    buy, plant = row['clk'][0], row['clk'][1]
    if plant is not None and t >= plant:
        return '+' + TF.S.tenths(t - plant)
    return TF.S.clock(t, buy)


def me_parts(mid, fixture, rows):
    """{player key: Part B facts} for all ten players of one match. Tokens are 'Team Agent'; no account IDs."""
    out = {}
    kills_ms = {}
    cols = fixture['tactics']['event_columns']
    for e in fixture['tactics']['events']:
        ev = dict(zip(cols, e))
        if ev['type'] == 'kill':
            kills_ms.setdefault(ev['round'] + 1, []).append((ev['time_ms'], ev['player'], ev['ref']))
    last_r = fixture['match']['rounds_played']
    for team in ('Red', 'Blue'):
        other = TF.RP.other_team(team)
        req = json.loads((TF.REQ / f'{mid}.{team}.zh-CN.json').read_text(encoding='utf-8'))
        mm = req['matches'][0]
        tok = lambda label: f"{team if label.startswith('us:') else other} {label.split(':', 1)[1]}"
        focus = mm['focus']['player'] if mm.get('focus') else None
        row_of = {row['r']: row for row in rows.get(team, [])}
        for pl in mm['players']:
            if not pl['player'].startswith('us:'):
                continue
            me = tok(pl['player'])
            c = {'first': [], 'follow': [], 'support': [], 'exec_rounds': 0, 'deaths': 0, 'traded': [],
                 'untraded': [], 'trader': []}
            key = []
            for r in mm['rounds']:
                rn = r['r']
                ex = r.get('exec')
                if ex and ex['team'] == 'us':
                    c['exec_rounds'] += 1
                    who = [tok(x['who']) for x in ex.get('entrants') or []]
                    entry = ex.get('entry')
                    if entry and tok(entry['who']) == me:
                        c['first'].append(rn)
                    elif me in who:
                        c['follow'].append(rn)
                    if entry and tok(entry['who']) != me and me in [tok(x) for x in entry.get('support_by') or []]:
                        c['support'].append(rn)
                for k in r['kills']:
                    if tok(k['victim']) == me:
                        c['deaths'] += 1
                        (c['traded'] if k['traded_3s'] else c['untraded']).append(rn)
                ms = sorted(kills_ms.get(rn, []))
                for t0, killer, victim in ms:
                    if victim and victim.startswith(team + ' ') and victim != me and any(
                            k2 == me and v2 == killer and t0 < t2 <= t0 + 3000 for t2, k2, v2 in ms):
                        dto = [k for k in r['kills'] if tok(k['victim']) == victim and k['killer'] and tok(k['killer']) == killer]
                        if dto and dto[0]['traded_3s'] and rn not in c['trader']:
                            c['trader'].append(rn)
                row = row_of.get(rn)
                if not row:
                    continue
                end = next((x for x in row['moments'] if x['k'] == 'end'), None)
                won = end['f']['won'] if end else r['won']
                for mo in row['moments']:
                    if mo['k'] == 'clutch' and mo['f'].get('ours') and mo.get('a') == [me] and mo['f']['n_opp'] >= 1:
                        key.append({'kind': 'clutch', 'r': rn, 't': mo['t'], 'clock': ms_clock(row, mo['t']),
                                    'n_opp': mo['f']['n_opp'], 'won': won, 'a': mo['id']})
                    if mo['k'] == 'first_blood' and mo.get('a') and me in mo['a']:
                        if mo['a'][0] == me:
                            key.append({'kind': 'first_kill', 'r': rn, 't': mo['t'], 'clock': ms_clock(row, mo['t']),
                                        'other': mo['a'][1], 'won': won, 'a': mo['id']})
                        else:
                            dto = next((k for k in r['kills'] if tok(k['victim']) == me), None)
                            key.append({'kind': 'first_death', 'r': rn, 't': mo['t'], 'clock': ms_clock(row, mo['t']),
                                        'other': mo['a'][0], 'traded': bool(dto and dto['traded_3s']), 'won': won,
                                        'a': mo['id']})
                if rn == last_r:
                    died = next((k for k in r['kills'] if tok(k['victim']) == me), None)
                    key.append({'kind': 'last', 'r': rn, 't': end['t'] if end else None, 'won': won,
                                'kills': sum(1 for k in r['kills'] if k['killer'] and tok(k['killer']) == me),
                                'died': died['t'] if died else None, 'a': end['id'] if end else None})
            out[me] = {'team': team, 'focus': focus is not None and tok(focus) == me, 'coord': c,
                       'key': sorted(key, key=lambda k: (k['r'], k['t'] or 0))}
    return out


def main():
    data = json.loads(DATA.read_text(encoding='utf-8'))
    started = {m['id']: m['match']['started_at'] for m in data['matches']}
    recorder = {m['id']: next(p['team'] for p in m['players'] if p['is_me']) for m in data['matches']}
    rows_by_mid = {mid: TF.load_rows(mid) for mid in started}
    (OUT / 'single').mkdir(parents=True, exist_ok=True)
    (OUT / 'merged').mkdir(parents=True, exist_ok=True)
    dump = lambda path, obj: path.write_text(json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(',', ':')) + '\n',
                                             encoding='utf-8')
    n_cards = 0
    for mid in sorted(started):
        fixture = next(m for m in data['matches'] if m['id'] == mid)
        out = {team: single(mid, team, rows_by_mid[mid]) for team in ('Red', 'Blue')}
        n_cards += sum(1 for sec in out.values() for it in sec['items'] if it['place'] == 'card')
        out['me'] = me_parts(mid, fixture, rows_by_mid[mid])
        dump(OUT / 'single' / f'{mid}.json', out)
    sets = json.loads(SETS.read_text(encoding='utf-8'))
    named = list(sets['phase1'].items()) + [(f'seed{i:02d}', s) for i, s in enumerate(sets['seeded'], 1)]
    for name, mids in named:
        assert mids == sorted(mids, key=lambda mid: started[mid], reverse=True), name   # M1 = the newest
        sec = merged([(mid, recorder[mid]) for mid in mids], rows_by_mid)
        dump(OUT / 'merged' / f'{name}.json', sec)
    print(f'wrote {OUT}: 26 perspectives, {n_cards} single-match cards, Part B for {10 * len(started)} players, '
          f'{len(named)} merged sets')


if __name__ == '__main__':
    main()
