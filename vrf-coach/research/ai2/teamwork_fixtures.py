"""TA-3: build the teamwork copy fixtures from local data. No AI is called.

Inputs (all local, read-only):
  - i18n/teamwork.{zh-CN,en}.json            the templates under test
  - ~/.vrf-coach/qa/AI2-9/requests/*.json     coach request DTOs (team assessment facts, per language)
  - llm/coach/assessment.py (TA-1)            the card / list / trend verdicts
  - ~/.vrf-coach/qa/TA-2b/phase1/app_rows/     the round replay rows the App's Rust import writes (TA-2b, LIFE-3i)
  - ~/.vrf-coach/qa/TA-2b/golden/<mid>.json   the TA-2a team_schematics scripts those rows refer to (reference dump)
  - pipeline/ref/utility_classes.csv          which kinds of utility each agent has (roster steps)

Output: tests/fixtures/teamwork/*.json. Each fixture holds, per language, a list of [slot, key, params] sentences.
Params are plain strings or numbers: clocks, seconds, metres, counts, site letters, localized place and kind names
and name tokens such as ⟦Red Sage⟧ (the UI swaps tokens for agent names). Nothing else from the replay is copied:
no account IDs, no coordinates.

Run: python research/ai2/teamwork_fixtures.py   (prints a summary, writes the fixture folder)
"""
from __future__ import annotations

import csv
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / 'llm'))

import round_replay_proto as RP  # noqa: E402  (read-only use: store loaders, report_ctx, result_key)
import schematics as S  # noqa: E402
from coach import assessment  # noqa: E402

LANGS = ('zh-CN', 'en')
HOME = S.HOME
REQ = HOME / 'qa' / 'AI2-9' / 'requests'
MODES = HOME / 'qa' / 'AI2-9' / 'team_schematics.rows.json'
# TA-3f: the final data (TA-2a / TA-2b / LIFE-3i), not the AI2-9b prototype store.
#   APP_ROWS  team_round_replay rows as the App's Rust import writes them (dumped by the App test
#             `rows_match_the_reference`; each row's SHA-256 equals tests/golden/team_round_replay).
#   REF_DUMP  the reference dump of `round_replay_proto.py --survey`: `schematics` (the TA-2a scripts and scenes the rows
#             refer to; each script's SHA-256 equals tests/golden/team_schematics, which the App's scene test pins) and
#             `data` (the language-free reader response; the App test `reader_matches_the_reference` pins the Rust
#             reader to it). tests/test_teamwork_contract.py checks all three digests before it trusts the files.
APP_ROWS = HOME / 'qa' / 'TA-2b' / 'phase1' / 'app_rows'
REF_DUMP = HOME / 'qa' / 'TA-2b' / 'golden'
OUT = ROOT / 'tests' / 'fixtures' / 'teamwork'


def load_rows(mid):
    return json.loads((APP_ROWS / f'{mid}.json').read_text(encoding='utf-8'))


def load_schematics(mid):
    return json.loads((REF_DUMP / f'{mid}.json').read_text(encoding='utf-8'))['schematics']
TEXTS = {lang: json.loads((ROOT / 'i18n' / f'teamwork.{lang}.json').read_text(encoding='utf-8')) for lang in LANGS}
PRINCIPLES = {lang: json.loads((ROOT / 'i18n' / f'principles.{lang}.json').read_text(encoding='utf-8')) for lang in LANGS}
TACTICS = {p['id']: p for p in json.loads((ROOT / 'llm' / 'tactics.json').read_text(encoding='utf-8'))['principles']}
PH = re.compile(r'\{\{\s*(\w+)\s*\}\}')

# §2.2 examples: (example id, request cache stem, principle, verdict)
EXAMPLES = [
    ('ex1_bad', '1a35fead.Red', 'exec_smoke_and_flash', 'bad'), ('ex1_good', '03a473ff.Red', 'exec_smoke_and_flash', 'good'),
    ('ex2_bad', '1c6279a5.Red', 'entry_not_dry', 'bad'), ('ex2_good', 'b4bb658f.Blue', 'entry_not_dry', 'good'),
    ('ex3_bad', '03a473ff.Red', 'postplant_keep_util', 'bad'), ('ex3_good', 'f951cd7b.Blue', 'postplant_keep_util', 'good'),
    ('ex4_bad', 'bb7cd1af.Red', 'def_setup_cover', 'bad'), ('ex4_good', '4a1fad2d.Blue', 'def_setup_cover', 'good'),
    ('ex5_bad', 'bb7cd1af.Blue', 'entry_trade_spacing', 'bad'), ('ex6_bad', '1a35fead.Red', 'retake_together', 'bad'),
]
EXEC_GROUP = ('exec_smoke_and_flash', 'entry_not_dry', 'exec_chain_tight', 'entry_flash_timing')
SOURCE_ORDER = ('definition', 'game_rule', 'pro_data', 'pro_coach', 'coaching_guide')
REPLAY_MATCHES = ('03a473ff', '1a35fead', '4a1fad2d')

# Table A (§2.1) limits: zh in Word-style units, en in words
LIMITS = {'title': (12, 6), 'line1': (60, 26), 'round': (60, 26), 'what_total': (240, 105), 'step': (32, 16),
          'keep': (40, 20), 'part': (60, 28), 'limit': (50, 24), 'list_row': (30, 14)}


def lookup(lang, key):
    node = TEXTS[lang]
    for part in key.split('.'):
        node = node[part]
    if not isinstance(node, str):
        raise KeyError(key)
    return node


def render(lang, key, params):
    tpl = lookup(lang, key)
    need = set(PH.findall(tpl))
    missing = need - set(params)
    if missing:
        raise KeyError(f'{lang} {key}: missing {sorted(missing)}')
    return PH.sub(lambda m: str(params[m.group(1)]), tpl)


def count_units(text, lang):
    """zh: Word-style count (each Han character or CJK punctuation mark is 1, each ASCII run such as 1:24, K/O or
    11.5 is 1). en: words (whitespace-separated runs that contain a letter or digit)."""
    if lang == 'en':
        return len([w for w in text.split() if re.search(r'[A-Za-z0-9]', w)])
    n = 0
    for tok in re.findall(r'[A-Za-z0-9][A-Za-z0-9/:.+%\'-]*|[^\sA-Za-z0-9]', text):
        if re.match(r'[A-Za-z0-9]', tok) or re.match(r'[　-〿一-鿿＀-￯‘-”]', tok):
            n += 1
    return n


def swap_names(text, names):
    return re.sub(r'⟦([^⟧]+)⟧', lambda m: names.get(m.group(1), m.group(1)), text)


class L:
    """Per-language helper for one perspective (team): name tokens, lists, clocks, kind names."""

    def __init__(self, lang, team, names=None):
        self.lang, self.team, self.names = lang, team, names or {}
        self.T = TEXTS[lang]

    def t(self, key, **p):
        return render(self.lang, key, p)

    def tok(self, player):
        """DTO player 'us:KAY/O' / 'them:Sage' or store label 'Red Sage' -> ⟦Red KAY/O⟧."""
        if ':' in player:
            side, agent = player.split(':', 1)
            team = self.team if side == 'us' else RP.other_team(self.team)
            return f'⟦{team} {agent}⟧'
        return f'⟦{player}⟧'

    def lst(self, items, ns='assessment', pair=True):
        """A list in running text. zh (F24): "和" only joins a simple pair of people or kinds (pair=True); longer
        lists, and lists of counts, times, sites or names of things, use "、" throughout so no item reads as joined
        to its neighbour. en: "a, b and c"."""
        items = [str(x) for x in items]
        if len(items) <= 1:
            return ''.join(items)
        sep, a = self.t(f'{ns}.list.sep'), self.t(f'{ns}.list.and')
        if self.lang == 'zh-CN' and not (pair and len(items) == 2):
            return sep.join(items)
        return sep.join(items[:-1]) + a + items[-1]

    def lst_or(self, items):
        items = [str(x) for x in items]
        return items[0] if len(items) == 1 else self.t('assessment.list.sep').join(items[:-1]) + self.t('assessment.list.or') + items[-1]

    def plus(self, s, ns='assessment'):
        return self.t(f'{ns}.clock_plus', s=s)

    def dto_t(self, t):
        """DTO clocks: '1:24' (round timer) or '+10.8' (after the plant)."""
        return self.plus(t[1:]) if str(t).startswith('+') else t

    def kind(self, k):
        return self.t(f'replay.kind.{k}')

    def kinds(self, ks):
        order = ['smoke', 'flash', 'stun', 'molly', 'wall', 'recon', 'trap']
        return self.lst([self.kind(k) for k in sorted(ks, key=order.index)])


def utility_kinds():
    out = {}
    with open(ROOT / 'pipeline' / 'ref' / 'utility_classes.csv', encoding='utf-8') as f:
        for row in csv.DictReader(f):
            if row['ult'] == 'false':
                out.setdefault(row['agent_en'], set()).add(row['kind'])
    return out


KINDS = utility_kinds()


def clock_s(c):
    m, s = c.split(':')
    return int(m) * 60 + int(s)


def fmt1(x):
    return f'{x:.1f}'


# ---------------------------------------------------------------- cards ---------------------------------------------

class Card:
    """Sentences of one card / list row, per language: [slot, key, params]."""

    def __init__(self):
        self.s = {lang: [] for lang in LANGS}

    def add(self, lang, slot, key, **p):
        self.s[lang].append([slot, key, p])


def agg_of(req, pid):
    a = next(x for x in req['aggregates'] if x['principle'] == pid)
    counts = {c['name']: c['value'] for c in a.get('counts') or []}
    focus = {c['name']: c['value'] for c in a.get('focus') or []}
    return a, counts, focus


def focus_fact(m, key):
    if not m.get('focus'):
        return None
    return next((f for f in m['focus']['facts'] if f['key'] == key), None)


def roster(m, team, *kinds):
    out = []
    for p in m['players']:
        side, agent = p['player'].split(':', 1)
        if side == 'us' and KINDS.get(agent, set()) & set(kinds):
            out.append(p['player'])
    return out


def why_params(lang, pid, catalog):
    pr = next(p for p in catalog if p['id'] == pid)
    kinds = []
    for s in TACTICS[pid].get('sources') or []:
        k = s.get('kind') if isinstance(s, dict) else s
        if k not in kinds:
            kinds.append(k)
    kinds.sort(key=SOURCE_ORDER.index)
    names = [PRINCIPLES[lang]['source_kind'][k] for k in kinds[:2]]
    src = names[0] if len(names) == 1 else render(lang, 'assessment.source_pair', {'first': names[0], 'second': names[1]})
    conf = PRINCIPLES[lang]['confidence'][TACTICS[pid]['confidence']]
    return {'text': pr['text'], 'source': src, 'confidence': conf}, pr.get('solo_queue_note')


def round_dto(m, r):
    return next(x for x in m['rounds'] if x['r'] == r)


def exec_clause(x, d, r, pid):
    """The sentences for one cited execute round (exec group principles). Returns a list of [key, params]."""
    ex = d['exec']
    en = ex.get('entry') or {}
    verb = x.t('assessment.verb.rush' if ex.get('class') == 'rush' else 'assessment.verb.hit')
    kinds = ex.get('kinds') or []
    base = dict(r=r, clock=ex['clock'], verb=verb, site=ex['site'])
    out = []
    if pid == 'entry_flash_timing':
        if en.get('who'):
            key = 'assessment.round.flash_yes' if en.get('flash_for') else 'assessment.round.flash_none'
            out.append([key, dict(r=r, who=x.tok(en['who']), clock=en['clock'], site=ex['site'])])
        return out
    if not kinds and pid != 'exec_smoke_and_flash':   # "in that window" is line 1's window of the smoke-and-flash
        out.append(['assessment.round.exec_plain', base])   # card; the dry sentence below names its own window
    elif not kinds:   # line 1 names the window; the M3 fixture covers the long form
        out.append(['assessment.round.exec_none', base])
    elif pid == 'exec_smoke_and_flash':
        no_smoke, no_flash = 'smoke' not in kinds, not ({'flash', 'stun'} & set(kinds))
        if no_smoke and no_flash:   # F14: "no smoke and no flash or stun", not "no smoke and flash or stun"
            out.append(['assessment.round.exec_kinds_missing_both', dict(base, kinds=x.kinds(kinds))])
        elif no_smoke or no_flash:
            missing = x.kind('smoke') if no_smoke else x.lst_or([x.kind('flash'), x.kind('stun')])
            out.append(['assessment.round.exec_kinds_missing', dict(base, kinds=x.kinds(kinds), missing=missing)])
        elif (ex.get('util_players') or 0) > 1:
            out.append(['assessment.round.exec_players', dict(base, players=ex['util_players'], kinds=x.kinds(kinds))])
        else:
            out.append(['assessment.round.exec_kinds', dict(base, kinds=x.kinds(kinds))])
    else:
        out.append(['assessment.round.exec_kinds', dict(base, kinds=x.kinds(kinds))])
    if not en.get('who'):
        return out
    by, sk = en.get('support_by') or [], en.get('support_kinds') or []
    if pid == 'entry_not_dry' and en.get('dry'):
        late = kinds and clock_s(en['clock']) >= clock_s(ex['clock']) - 7
        if late:
            # TA-3f memo 2: "kinds recorded" and "all after the entry" said once, in one sentence
            if out and out[-1][0] == 'assessment.round.exec_kinds':
                out[-1] = ['assessment.round.exec_kinds_late', out[-1][1]]
            else:
                out.append(['assessment.round.late_kinds', dict(kinds=x.kinds(kinds))])
        else:
            out.append(['assessment.round.dry_mates', dict(site=ex['site'])])
        if en.get('flash_for') and not late:   # memo 2: the late flash is already in "only after the entry"
            out.append(['assessment.round.dry_flash_late', {}])
    elif pid == 'exec_chain_tight' and en.get('support_last_s') is not None:
        if len(by) == 1 and len(sk) == 1:
            out.append(['assessment.round.support_last_one', dict(who=x.tok(by[0]), kind=x.kind(sk[0]), last_s=fmt1(en['support_last_s']))])
        else:
            out.append(['assessment.round.support_last', dict(last_s=fmt1(en['support_last_s']))])
    elif by and en.get('support_s') is not None:
        if len(by) == 1 and len(sk) == 1:
            out.append(['assessment.round.support_one', dict(who=x.tok(by[0]), kind=x.kind(sk[0]), s=fmt1(en['support_s']))])
        elif en.get('support_last_s') is not None and en['support_last_s'] != en['support_s']:
            out.append(['assessment.round.support_people', dict(people=x.lst([x.tok(p) for p in by]), kinds=x.kinds(sk),
                                                                first_s=fmt1(en['support_s']), last_s=fmt1(en['support_last_s']))])
    if en.get('died_s') is not None:
        out.append(['assessment.round.entry_died', dict(who=x.tok(en['who']), clock=en['clock'], died_s=fmt1(en['died_s']))])
    else:
        out.append(['assessment.round.entry', dict(who=x.tok(en['who']), clock=en['clock'])])
    return out


def plant_clause(x, d, r, verdict):
    pl = d['plant']
    rt = d.get('retake') or {}
    out = []
    anchors = rt.get('anchor_players') or []
    if anchors:
        out.append(['assessment.round.plant_anchors', dict(r=r, clock=pl['clock'], site=pl['site'], who=x.lst([x.tok(p) for p in anchors]))])
    else:
        out.append(['assessment.round.plant', dict(r=r, clock=pl['clock'], site=pl['site'])])
    arr = rt.get('arrivals') or []
    if len(arr) == 1:
        out.append(['assessment.round.them_arrival_one', dict(who=x.tok(arr[0]['who']), t=x.dto_t(arr[0]['t']))])
    elif arr:
        # TA-3f memo 3 (the F11 rule): "先后到点" only when every arrival time is later than the one before
        seq = x.lst([x.t('assessment.item.arrival', who=x.tok(a['who']), t=x.dto_t(a['t'])) for a in arr], pair=False)
        key = 'assessment.round.them_arrivals' if strictly_later([a['t'] for a in arr]) else 'assessment.round.them_arrivals_plain'
        out.append([key, dict(seq=seq)])
    out.append(['assessment.round.post_yes' if pl.get('post_util') else 'assessment.round.post_none', {}])
    return out


def dto_seconds(t):
    """A DTO time as seconds on one axis: '+10.8' after the plant, '1:24' on the round timer (counting down)."""
    t = str(t)
    return float(t[1:]) if t.startswith('+') else -clock_s(t)


def strictly_later(times):
    s = [dto_seconds(t) for t in times]
    return all(b > a for a, b in zip(s, s[1:]))


def at15_text(x, at15):
    return x.lst([x.t('assessment.item.site_count', site=s, n=n) for s, n in sorted(at15.items()) if n is not None], pair=False)


def setup_clause(x, d, r):
    df, ex, pl = d['def'], d.get('exec'), d.get('plant')
    base = dict(r=r, at15=at15_text(x, df['at15']))
    if ex and ex.get('team') == 'them':
        verb = x.t('assessment.verb.rush' if ex.get('class') == 'rush' else 'assessment.verb.hit')
        if pl and pl.get('team') == 'them':
            return [['assessment.round.setup_hit_plant', dict(base, clock=ex['clock'], verb=verb, site=ex['site'], plant=pl['clock'])]]
        return [['assessment.round.setup_hit', dict(base, clock=ex['clock'], verb=verb, site=ex['site'])]]
    return [['assessment.round.setup', base]]


def retake_clause(x, d, r):
    pl, rt = d['plant'], d['retake']
    head = dict(r=r, clock=pl['clock'], site=pl['site'], alive=rt['alive'])
    if rt.get('anchor_players'):   # retake step 3 refers to the players already on site: kept in the head sentence
        out = [['assessment.round.retake_head_anchors', dict(head, who=x.lst([x.tok(p) for p in rt['anchor_players']]))]]
    else:
        out = [['assessment.round.retake_head', head]]
    arr = rt.get('arrivals') or []
    alone_one = rt.get('first_alone') and len(arr) == 1
    last = rt['alive'] == 1 and alone_one   # TA-3f memo 1: one of us alive, so no "second player" to wait for
    if len(arr) == 1 and not last:   # the last-player sentence below carries the arrival time itself
        out.append(['assessment.round.retake_one', dict(who=x.tok(arr[0]['who']), t=x.dto_t(arr[0]['t']))])
    elif arr:
        ts = [float(a['t'].lstrip('+')) for a in arr if str(a['t']).startswith('+')]
        gaps = {round(b - a, 1) for a, b in zip(ts, ts[1:])}
        seq = x.lst([x.t('assessment.item.arrival', who=x.tok(a['who']), t=x.dto_t(a['t'])) for a in arr], pair=False)
        if len(ts) == len(arr) and len(gaps) == 1 and gaps != {0.0}:   # F11: equal times are not "one after another"
            out.append(['assessment.round.retake_arrivals', dict(seq=seq, gap=fmt1(gaps.pop()))])
        else:
            out.append(['assessment.round.retake_arrivals_uneven', dict(seq=seq)])
    if last:
        who, t = x.tok(arr[0]['who']), x.dto_t(arr[0]['t'])
        if rt.get('util_before') is False:
            out.append(['assessment.round.retake_last_no_util', dict(site=pl['site'], who=who, t=t)])
        else:
            out.append(['assessment.round.retake_last_died', dict(who=who, t=t)])
    elif rt.get('util_before') is False and alone_one:   # both failures of a lone retake in one sentence
        out.append(['assessment.round.retake_alone_no_util', dict(site=pl['site'], who=x.tok(arr[0]['who']))])
    else:
        if rt.get('util_before') is False:
            out.append(['assessment.round.retake_no_util', dict(site=pl['site'])])
        elif rt.get('util_before') is True:
            out.append(['assessment.round.retake_util', dict(site=pl['site'])])
        if rt.get('first_alone'):
            out.append(['assessment.round.retake_alone_second' if len(arr) > 1 else 'assessment.round.retake_alone_nosecond',
                        {} if len(arr) > 1 else dict(who=x.tok(arr[0]['who']))])
    if rt.get('defused') is not None:
        out.append(['assessment.round.retake_defused' if rt['defused'] else 'assessment.round.retake_not_defused', {}])
    return out


def death_items(x, d):
    rows = [k for k in d['kills'] if k['victim'].startswith('us:')]
    items = []
    for i, k in enumerate(rows):
        who, t = x.tok(k['victim']), x.dto_t(k['t'])
        if not k.get('place'):
            items.append(x.t('assessment.item.death_noplace', who=who, t=t))
        elif k.get('mate_m') is None:
            items.append(x.t('assessment.item.death_nomate', who=who, t=t, place=k['place']))
        else:
            key = 'assessment.item.death_first' if i == 0 else 'assessment.item.death'
            items.append(x.t(key, who=who, t=t, place=k['place'], mate_m=k['mate_m']))
    return items


def trade_variants(x, d, r, fit):
    """Fullest first: the whole death list, then fewer names with "N more died"."""
    items = death_items(x, d)
    out = [[['assessment.round.deaths', dict(r=r, deaths=x.lst(items, pair=False))]]]
    for keep in range(len(items) - 1, 0, -1):
        out.append([['assessment.round.deaths_more', dict(r=r, deaths=x.lst(items[:keep], pair=False), more=len(items) - keep)]])
    return out


def rotate_clause(x, d, r):
    out = []
    ex = d.get('exec') or {}
    for le in d['def'].get('left_early') or []:
        out.append(['assessment.round.rotate', dict(r=r, who=x.tok(le['who']), left=le['left'], **{'from': le['from']}, to=le['to'],
                                                    seen=le['attackers_seen'], exec=ex.get('clock', '?'), site=ex.get('site', '?'))])
        break
    return out


def econ_clause(x, d, r, verdict):
    buy = d['buy']['us']
    bname = x.t(f'assessment.buy.{buy}') if buy in TEXTS[x.lang]['assessment']['buy'] else buy
    if verdict == 'good':
        return [['assessment.round.econ_good', dict(r=r, buy=bname)]]
    if buy == 'split':
        return [['assessment.round.econ_split', dict(r=r)]]
    return [['assessment.round.econ_desync', dict(r=r, buy=bname)]]


def fitter(lang, names, slot):
    lim = LIMITS[slot][0 if lang == 'zh-CN' else 1]

    def fit(sents):
        txt = joiner(lang).join(render(lang, k, p) for k, p in sents)
        return count_units(swap_names(txt, names), lang) <= lim
    return fit


def joiner(lang):
    return '' if lang == 'zh-CN' else ' '


def round_variants(x, pid, verdict, d, r, names):
    """The sentences for one cited round, as variants from fullest to shortest, each within the per-round limit
    when possible. Shorter variants drop the detail sentences in the middle (support, arrivals) first."""
    fit = fitter(x.lang, names, 'round')
    if pid == 'entry_trade_spacing':
        return trade_variants(x, d, r, fit)
    if pid in EXEC_GROUP:
        s = exec_clause(x, d, r, pid)
    elif pid == 'postplant_keep_util':
        s = plant_clause(x, d, r, verdict)
    elif pid == 'def_setup_cover':
        s = setup_clause(x, d, r)
    elif pid == 'retake_together':
        s = retake_clause(x, d, r)
    elif pid == 'def_rotate_on_signals':
        s = rotate_clause(x, d, r)
    elif pid == 'econ_buy_together':
        s = econ_clause(x, d, r, verdict)
    else:
        s = []
    out = [s]
    R = 'assessment.round.'
    for step in DETAIL_ORDER.get(pid, ()):
        if step == '@died':        # "died N s later" is never the reason a round is cited in the exec group
            new = [[R + 'entry', dict(who=p['who'], clock=p['clock'])] if k == R + 'entry_died' else [k, p] for k, p in s]
        elif step == '@players':   # the player count is a detail; the kinds stay
            new = [[R + 'exec_kinds', {a: b for a, b in p.items() if a != 'players'}] if k == R + 'exec_players' else [k, p] for k, p in s]
        elif step == '@plain':     # the kinds are not what these principles judge
            new = [[R + 'exec_plain', {a: b for a, b in p.items() if a in ('r', 'clock', 'verb', 'site')}]
                   if k in (R + 'exec_kinds', R + 'exec_players') else [k, p] for k, p in s]
        elif step == '@anchors_n':  # the names of the players already on site become their number
            new = [[R + 'retake_head_anchors_n', dict(r=p['r'], clock=p['clock'], site=p['site'], n=len(d['retake']['anchor_players']))]
                   if k == R + 'retake_head_anchors' else [k, p] for k, p in s]
        elif step == '@late_flash':  # a late teammate flash repeats "recorded only after the entry"; the latter stays
            keys = [k for k, _ in s]
            late = {R + 'late_kinds', R + 'exec_kinds_late'}
            new = [row for row in s if row[0] != R + 'dry_flash_late'] if late & set(keys) else s
        elif step == '@plant':     # the enemies already on site are a detail
            new = [[R + 'plant', {a: b for a, b in p.items() if a != 'who'}] if k == R + 'plant_anchors' else [k, p] for k, p in s]
        else:
            new = [row for row in s if row[0] != R + step]
        if new != s and new:
            s = new
            out.append(s)
    return out


# Table A cuts (fix round ruling 2): the non-failure details go first, in this order. What is not listed is never
# dropped: the sentence that says what went wrong in the round (no smoke / flash, dry, the last utility too early,
# no utility after the plant, no utility before the retake, the first retaker dying alone, the deaths of a collapse)
# and any fact a "correct play" step of the same card refers to (the players already on site, retake step 3).
DETAIL_ORDER = {
    'exec_smoke_and_flash': ['@died', '@players', 'entry', 'support_people', 'support_one', 'support_span',
                             'support_last_one', 'support_last'],
    'entry_not_dry': ['@died', '@players', '@plain', 'entry', '@late_flash'],
    'exec_chain_tight': ['@died', '@players', '@plain', 'entry'],
    'postplant_keep_util': ['@plant', 'them_arrivals', 'them_arrivals_plain', 'them_arrival_one'],
    'retake_together': ['retake_defused', 'retake_not_defused', 'retake_util', 'retake_arrivals_uneven', 'retake_arrivals',
                        'retake_one', '@anchors_n'],
}


def fit_rounds(parts):
    """parts: {lang: (names, fixed, variants)}. Pick one variant index per round, the same in both languages, so
    each round fits the per-round limit and the what-happened total (line 1, line 2, rounds) fits table A. The
    longest round that still has a shorter variant is shortened first."""
    def size(lang, sents):
        names = parts[lang][0]
        return count_units(swap_names(joiner(lang).join(render(lang, k, p) for k, p in sents), names), lang)
    n = len(next(iter(parts.values()))[2])
    pick = [0] * n
    for j in range(n):
        while pick[j] + 1 < min(len(parts[lang][2][j]) for lang in parts) and any(
                size(lang, parts[lang][2][j][pick[j]]) > LIMITS['round'][0 if lang == 'zh-CN' else 1] for lang in parts):
            pick[j] += 1
    while True:
        over = [lang for lang in parts if parts[lang][1] + sum(size(lang, parts[lang][2][j][pick[j]]) for j in range(n))
                > LIMITS['what_total'][0 if lang == 'zh-CN' else 1]]
        can = [j for j in range(n) if pick[j] + 1 < min(len(parts[lang][2][j]) for lang in parts)]
        if not over or not can:
            break
        lang = over[0]
        j = max(can, key=lambda j: size(lang, parts[lang][2][j][pick[j]]))
        pick[j] += 1
    return pick


def resolve_rounds(fx):
    """Replace the __rounds__ placeholder of each language with the jointly picked round sentences."""
    marks = {lang: next((i for i, row in enumerate(fx[lang]) if row[0] == '__rounds__'), None) for lang in LANGS}
    if any(i is None for i in marks.values()):
        return
    parts = {lang: (fx['names'][lang], fx[lang][marks[lang]][2]['fixed'], fx[lang][marks[lang]][2]['variants']) for lang in LANGS}
    pick = fit_rounds(parts)
    for lang in LANGS:
        rs = fx[lang][marks[lang]][1]
        rows = [[f'round:{r}', k, p] for r, var, i in zip(rs, parts[lang][2], pick) for k, p in var[i]]
        fx[lang][marks[lang]:marks[lang] + 1] = rows


def steps(x, pid, verdict, m, team):
    P = f'assessment.p.{pid}.{verdict}'
    toks = lambda ps: x.lst([x.tok(p) for p in ps])  # noqa: E731
    if verdict == 'good':
        return []
    if pid == 'exec_smoke_and_flash':
        smk, fl, stn = roster(m, team, 'smoke'), roster(m, team, 'flash'), roster(m, team, 'stun')
        out = [[f'{P}.step_no_smoker', {}] if not smk else [f'{P}.step_smoker', dict(agents=toks(smk))]]
        if fl and stn:
            out.append([f'{P}.step_flash_both', dict(flash=toks(fl), stun=toks(stn))])
        elif fl:
            out.append([f'{P}.step_flash_only', dict(flash=toks(fl))])
        elif stn:
            out.append([f'{P}.step_stun_only', dict(stun=toks(stn))])
        else:
            out.append([f'{P}.step_flash_none', {}])
        out.append([f'{P}.step_go', {}])
        return out
    if pid == 'entry_not_dry':
        smk = roster(m, team, 'smoke')
        return [[f'{P}.step_hold', {}], [f'{P}.step_who', dict(agents=toks(smk))] if smk else [f'{P}.step_who_any', {}], [f'{P}.step_go', {}]]
    if pid == 'exec_chain_tight':
        return [[f'{P}.step_plan', {}], [f'{P}.step_window', {}], [f'{P}.step_go', {}]]
    if pid == 'entry_flash_timing':
        return [[f'{P}.step_timing', {}], [f'{P}.step_hold', {}]]
    if pid == 'entry_trade_spacing':
        return [[f'{P}.step_order', {}], [f'{P}.step_trade', {}], [f'{P}.step_spacing', {}]]
    if pid == 'postplant_keep_util':
        who = roster(m, team, 'smoke', 'molly', 'stun')
        return [[f'{P}.step_plan', dict(who=toks(who))] if who else [f'{P}.step_plan_any', {}], [f'{P}.step_spread', {}], [f'{P}.step_use', {}]]
    if pid == 'def_setup_cover':
        sites = len(sites_on_map(m))
        rec = roster(m, team, 'recon', 'trap')
        return [[f'{P}.step_each', dict(map=m['map'], sites=sites)],
                [f'{P}.step_stack', dict(agents=toks(rec))] if rec else [f'{P}.step_stack_any', {}], [f'{P}.step_fill', {}]]
    if pid == 'def_rotate_on_signals':
        return [[f'{P}.step_wait', {}], [f'{P}.step_call', {}]]
    if pid == 'retake_together':
        return [[f'{P}.step_wait', {}], [f'{P}.step_util', {}], [f'{P}.step_go', {}]]
    if pid == 'econ_buy_together':
        return [[f'{P}.step_check', {}], [f'{P}.step_call', {}]]
    if pid == 'comp_has_controller':
        return [[f'{P}.step_pick', {}], [f'{P}.step_fill', {}]]
    return []


def sites_on_map(m):
    seen = set()
    for d in m['rounds']:
        for s, n in ((d.get('def') or {}).get('at15') or {}).items():
            if n is not None:
                seen.add(s)
    return sorted(seen)


def part_sentences(x, pid, verdict, m, req, it, cited):
    """'Your part' (§2.1): only when the match has a focus player and the focus data exists."""
    if not m.get('focus'):
        return None
    P = f'assessment.p.{pid}.{verdict}'
    _, counts, fo = agg_of(req, pid)
    tl = TEXTS[x.lang]['assessment']['p'][pid][verdict]
    if pid in EXEC_GROUP:
        if 'in_support_by' not in fo and pid != 'entry_flash_timing':
            return None
        if pid == 'exec_smoke_and_flash' and verdict == 'bad':
            me = m['focus']['player']
            for _, r in cited:
                en = (round_dto(m, r).get('exec') or {}).get('entry') or {}
                if en.get('support_by') == [me] and (en.get('support_s') or 0) > 3:
                    return [[f'{P}.part_early', dict(in_support=fo['in_support_by'], r=r, s=fmt1(en['support_s']))]]
            return [[f'{P}.part', dict(in_support=fo['in_support_by'])]]
        if pid == 'exec_smoke_and_flash':
            return [[f'{P}.part', dict(of=it['of'], in_support=fo['in_support_by'])]]
        if pid == 'entry_not_dry':
            if 'first_entry' not in fo:
                return None
            p = dict(first_entry=fo['first_entry'], first_dry=fo.get('first_entry_not_done', 0))
            if verdict == 'bad':
                return [[f'{P}.part', dict(p, of=it['of'], in_support=fo['in_support_by'])], [f'{P}.part_tip', {}]]
            return [[f'{P}.part', p]]
        if pid == 'exec_chain_tight':
            if verdict == 'bad':
                return [[f'{P}.part', dict(in_support=fo['in_support_by'], first_entry=fo.get('first_entry', 0))]]
            return [[f'{P}.part', dict(in_support=fo['in_support_by'])]]
        if pid == 'entry_flash_timing':
            if 'first_entry' not in fo:
                return None
            if verdict == 'bad':
                return [[f'{P}.part', dict(first_entry=fo['first_entry'], first_dry=fo.get('first_entry_not_done', 0))]]
            return [[f'{P}.part', dict(first_entry=fo['first_entry'])]]
    if pid == 'entry_trade_spacing':
        if 'deaths' not in fo:
            return None
        return [[f'{P}.part', dict(deaths=fo['deaths'], traded=fo.get('deaths_traded_3s', 0), first_entry=fo.get('first_entry', 0))]]
    if pid == 'postplant_keep_util':
        f = focus_fact(m, 'att_postplant_util')
        return None if f is None else [[f'{P}.part', dict(of_n=f['of_n'], n=f['n'])]]
    if pid == 'def_setup_cover':
        f = focus_fact(m, 'def_util_on_hit')
        return None if f is None else [[f'{P}.part', dict(of_n=f['of_n'], n=f['n'])]]
    if pid == 'def_rotate_on_signals':
        if 'left_early' not in fo:
            return None
        return [[f'{P}.part', dict(left=fo['left_early'], left_bad=fo.get('left_early_not_done', 0))]]
    if pid == 'retake_together':
        if 'arrived' not in fo:
            return None
        p = dict(arrived=fo['arrived'], first=fo.get('first_arrival', 0))
        if verdict == 'bad':
            p['alone'] = fo.get('first_arrival_alone', 0)
        return [[f'{P}.part', p]]
    if pid == 'econ_buy_together':
        ec = m['focus'].get('economy')
        if not ec:
            return None
        return [[f'{P}.part', dict(rounds=ec['rounds'], solo_buy=ec['solo_buy'], solo_save=ec['solo_save'])]]
    if 'part' not in tl:
        return None
    return None


def what1(x, pid, verdict, it, req, m):
    P = f'assessment.p.{pid}.{verdict}'
    _, c, _ = agg_of(req, pid)
    n, of = it['n'], it['of']
    if pid == 'exec_smoke_and_flash' and verdict == 'bad':
        return [[f'{P}.what1', dict(of=of, n=n, no_smoke=c.get('no_smoke', 0), no_flash=c.get('no_flash_or_stun', 0))]]
    if pid == 'entry_trade_spacing':
        d = it['detail']
        out = [[f'{P}.what1', dict(of=of, n=n)],
               [f'{P}.what2', dict(of=of, not_done=d.get('not_done_75', 0), deaths=c.get('deaths', 0), traded=c.get('deaths_traded_3s', 0))]]
        if c.get('entry_died'):
            out.append([f'{P}.what2_entry', dict(entry_died=c['entry_died'], entry_traded=c.get('entry_traded_3s', 0))])
        return out
    if pid == 'def_setup_cover' and verdict == 'bad':
        return [[f'{P}.what1', dict(empty=c.get('empty15_rounds', 0), of=c.get('def_rounds', of), n=n)]]
    if pid == 'retake_together' and verdict == 'bad':
        v = next(v for v in it_verdicts(req, pid))
        nd = v.get('not_done') or {}
        return [[f'{P}.what1', dict(plants=c.get('plants_against', 0), of=of, n=n, no_util=len(nd.get('retake.util_before', [])),
                                    alone=len(nd.get('retake.first_alone', [])), defused=c.get('defused', 0))]]
    if pid == 'econ_buy_together' and verdict == 'bad':
        v = next(v for v in it_verdicts(req, pid))
        nd = v.get('not_done') or {}
        return [[f'{P}.what1', dict(n=n, of=of, split=len(nd.get('buy.label', [])), desync=len(nd.get('economy.desync', [])))]]
    if pid == 'comp_has_controller':
        return [[f'{P}.what1', {}]]
    return [[f'{P}.what1', dict(n=n, of=of)]]


_RES = {}


def it_verdicts(req, pid):
    return [v for v in _RES[id(req)]['verdicts'] if v['principle'] == pid]


def lead_mode(modes, stem, pid, r):
    mid, team = stem.split('.')
    return modes.get((mid, team, pid, r))


def retake_budget(x, stem, r):
    mid, team = stem.split('.')
    if not (REF_DUMP / f'{mid}.json').exists():
        return None
    sch = load_schematics(mid).get(team, {}).get(f'{r}:retake_together')
    if not sch:
        return None
    s = sch['script']
    sim = s.get('sim')
    if not sim:
        return None
    go = next((mm for mm in sim['moments'] if mm['kind'] == 'go'), None)
    tog = next((mm for mm in sim['moments'] if mm['kind'] == 'together'), None)
    plant = next((mm for mm in s['actual']['moments'] if mm['kind'] == 'plant'), None)
    if not (go and tog and plant):
        return None
    return dict(r=r, go=x.plus(fmt1((go['t'] - plant['t']) / 1000)), transit=f"{tog['f']['transit_ms'] / 1000:.0f}",
                spare=f"{tog['f']['spare_ms'] / 1000:.0f}")


REFS = {pid: rule['reference'] for pid, rule in
        json.loads((ROOT / 'llm' / 'team_assessment.json').read_text(encoding='utf-8'))['principles'].items()}


def label_sents(x, it):
    """1.6 labels from the TA-1 item: the label quotes the shipped reference counts of this verdict. F4: the
    "cards full" prefix with no label after it renders alone, without the separator."""
    lk, pk = it.get('label_key'), it.get('label_prefix_key')
    if not lk and not pk:
        return []
    params = {}
    if lk and lk.rsplit('.', 1)[1] in ('bad_opportunities', 'good_opportunities', 'trade_collapse'):
        n, of = REFS[it['principle']][it['verdict']]
        params = dict(n=n, of=of)
    if pk and lk:
        return [['label', 'assessment.label_prefixed', dict(prefix=x.t(pk), label=render(x.lang, lk, params))]]
    if pk:
        return [['label', pk, {}]]
    return [['label', lk, params]]


def build_card(stem, req, res, it, modes, names, items_by_pid, full=True):
    m = req['matches'][0]
    team = stem.split('.')[1]
    lang = req_lang(stem, req)
    x = L(lang, team, names)
    pid, verdict = it['principle'], it['verdict']
    P = f'assessment.p.{pid}.{verdict}'
    sents = []
    short = next(p['short'] for p in req['catalog'] if p['id'] == pid)
    if it['place'] in ('list', 'list_hidden') and not full:
        lp = dict(short=short, n=it['n'], of=it['of'])
        if pid == 'comp_has_controller':
            lp = dict(short=short, n=it['n'], k=it.get('k', 1))
        sents.append(['list_row', f'{P}.list', lp])
        sents += label_sents(x, it)
        return sents
    if it['place'] == 'trend':
        sents.append(['line1', f'{P}.trend', dict(short=short, n=it['n'], of=it['of'])])
        return sents
    sents.append(['title', f'{P}.title', {}])
    sents += label_sents(x, it)
    for k, p in what1(x, pid, verdict, it, req, m):
        sents.append(['line1' if k.endswith('what1') else 'line2', k, p])
    if it.get('expected') is not None:
        sents.append(['ref', 'assessment.ref_grey', dict(expected=it['expected'])])
    afk = agg_of(req, pid)[1].get('afk_excluded')
    if afk:
        sents.append(['line2', 'assessment.afk', dict(afk=afk)])
    rs = [r for _, r in it['cited_rounds'] if r is not None]
    fixed = sum(count_units(swap_names(render(lang, k, p), names), lang) for slot, k, p in sents if slot in ('line1', 'line2'))
    # placeholder: card_fixtures picks one variant per round for both languages together (same facts in each)
    sents.append(['__rounds__', rs, dict(fixed=fixed, variants=[round_variants(x, pid, verdict, round_dto(m, r), r, names) for r in rs])])
    why, solo = why_params(lang, pid, req['catalog'])
    sents.append(['why', 'assessment.why', why])
    if solo:
        sents.append(['solo', 'assessment.solo_tag', {}])
        sents.append(['solo', 'raw', dict(text=solo)])
    if verdict == 'bad':
        for k, p in steps(x, pid, verdict, m, team):
            sents.append(['step', k, p])
        if pid == 'retake_together' and it.get('lead_round'):
            b = retake_budget(x, stem, it['lead_round'][1])
            if b:
                sents.append(['budget', f'{P}.budget', b])
    else:
        sents.append(['keep', f'{P}.keep1', {}])
        nxt = it.get('next')
        if nxt and nxt in items_by_pid:
            ni = items_by_pid[nxt]
            sec = {'card': 'bad', 'list': 'bad_list', 'list_hidden': 'bad_list', 'trend': 'trend'}[ni['place']]
            nshort = next(p['short'] for p in req['catalog'] if p['id'] == nxt)
            sents.append(['keep', 'assessment.next', dict(short=nshort, of=ni['of'], n=ni['n'], section=x.t(f'assessment.section.{sec}'))])
    part = part_sentences(x, pid, verdict, m, req, it, it['cited_rounds'])
    if part:
        sents.append(['part_head', 'assessment.part_head', dict(focus=x.tok(m['focus']['player']))])
        fit = fitter(lang, names, 'part')
        if len(part) > 1 and not fit(part):
            part = part[:1]
        for k, p in part:
            sents.append(['part', k, p])
    lim_key = f'{P}.limit'
    if pid == 'entry_trade_spacing':
        for _, r in it['cited_rounds']:
            d = round_dto(m, r)
            k = next((k for k in d['kills'] if k['victim'].startswith('us:') and k.get('mate_m') is not None and k['mate_m'] <= 3), None)
            if k:
                sents.append(['limit', f'{P}.limit_example', dict(r=r, who=x.tok(k['victim']), mate_m=k['mate_m'])])
                break
        else:
            sents.append(['limit', lim_key, {}])
    elif pid == 'postplant_keep_util' and verdict == 'good':
        sents.append(['limit', lim_key, {}])
    elif pid == 'entry_not_dry' and verdict == 'good':
        sents.append(['limit', lim_key, dict(self_only=agg_of(req, pid)[1].get('self_only', 0))])
    else:
        sents.append(['limit', lim_key, {}])
    return sents


def req_lang(stem, req):
    return req['_lang']


def card_fixtures(modes):
    out = []
    names_all = {}
    for path in sorted(REQ.glob('*.*.*.json')):
        mid, team, lang = path.name[:-len('.json')].split('.', 2)
        names_all.setdefault((mid, team), {})[lang] = path
    for (mid, team), by_lang in sorted(names_all.items()):
        if set(by_lang) != set(LANGS):
            continue
        stem = f'{mid}.{team}'
        reqs, ress, names = {}, {}, {}
        for lang in LANGS:
            req = json.loads(by_lang[lang].read_text(encoding='utf-8'))
            req['_lang'] = lang
            res = assessment.assess_request(req, 'M1')
            _RES[id(req)] = res
            reqs[lang], ress[lang] = req, res
            names[lang] = {}
            for p in req['matches'][0]['players']:
                side, agent = p['player'].split(':', 1)
                names[lang][f"{team if side == 'us' else RP.other_team(team)} {agent}"] = p['name']
        res0 = ress['zh-CN']
        items_by_pid = {it['principle']: it for it in res0['items'] if it['verdict'] == 'bad' and it['place']}
        for it in res0['items']:
            if not it['place']:
                continue
            fx = {'id': f"card.{stem}.{it['principle']}.{it['verdict']}", 'source': f"{stem} M1 {it['principle']} {it['verdict']}",
                  'kind': 'list' if it['place'] in ('list', 'list_hidden') else ('trend' if it['place'] == 'trend' else 'card'),
                  'place': it['place'], 'principle': it['principle'], 'verdict': it['verdict'], 'focus': reqs['zh-CN']['matches'][0]['focus'] is not None,
                  'names': names}
            for lang in LANGS:
                it_l = next(i for i in ress[lang]['items'] if i['principle'] == it['principle'])
                fx[lang] = build_card(stem, reqs[lang], ress[lang], it_l, modes, names[lang], items_by_pid)
            resolve_rounds(fx)
            out.append(fx)
            if it['place'] in ('list', 'list_hidden'):   # the collapsed row too
                fx2 = dict(fx, id=fx['id'] + '.row', kind='list_row')
                for lang in LANGS:
                    it_l = next(i for i in ress[lang]['items'] if i['principle'] == it['principle'])
                    fx2[lang] = build_card(stem, reqs[lang], ress[lang], it_l, modes, names[lang], items_by_pid, full=False)
                out.append(fx2)
        # thin / not-applicable lines
        for kind in ('thin', 'na'):
            if res0[kind]:
                fx = {'id': f'line.{stem}.{kind}', 'source': f'{stem} M1 {kind}', 'kind': 'line', 'names': names}
                for lang in LANGS:
                    shorts = {p['id']: p['short'] for p in reqs[lang]['catalog']}
                    lst = L(lang, team).lst([shorts[p[0] if isinstance(p, list) else p] for p in ress[lang][kind]], pair=False)
                    fx[lang] = [['line', f'assessment.{kind}_line', dict(list=lst)]]
                out.append(fx)
    return out


# ---------------------------------------------------------------- round replay --------------------------------------

class RCtx:
    def __init__(self, lang, team, row, rep, names, shorts, scripts, smoker=True):
        self.lang, self.team, self.row, self.rep, self.names, self.shorts, self.scripts = lang, team, row, rep, names, shorts, scripts
        self.x = L(lang, team, names)
        self.missing = []
        self.smoker = smoker   # F20: someone on our roster has a smoke

    def clock(self, ms):
        buy, plant = self.row['clk'][0], self.row['clk'][1]
        if plant is not None and ms >= plant:
            return self.x.plus(S.tenths(ms - plant), 'replay')
        return S.clock(ms, buy)

    def plus(self, ms):
        if self.row['clk'][1] is not None:
            return self.x.plus(S.tenths(ms - self.row['clk'][1]), 'replay')
        return S.clock(ms, self.row['clk'][0])

    def place(self, killer, victim, ms):
        lab = self.rep['_labels']
        c = self.clock(ms)
        want_t = S.clock(ms, self.row['clk'][0]) if not c.startswith('+') else '+' + S.tenths(ms - self.row['clk'][1])
        rows = [k for k in self.rep['kills'] if (k['killer'], k['victim'], k['t']) == (lab.get(killer), lab.get(victim), want_t)]
        return rows[0] if len(rows) == 1 else None

    def kinds(self, ks):
        return self.x.lst([self.x.kind(k) for k in ks], 'replay')


def reason_key(why):
    """F4: the stored `why` codes use ':' for a sub-code (`no_correction:late`); the reason keys use '_'."""
    return f"replay.reason.{why.replace(':', '_')}"


def has_reason(lang, why):
    return bool(why) and why.replace(':', '_') in TEXTS[lang]['replay']['reason']


def tok(label):
    return f'⟦{label}⟧'


def moment_sents(m, cx):
    f, c, a, k = m['f'], cx.clock(m['t']), [tok(z) for z in m['a']], m['kind']
    M = 'replay.moment.'
    if k == 'first_blood':
        pr = cx.place(m['a'][0], m['a'][1], m['t'])
        side = 'us' if f.get('ours') else 'them'
        out = [[f'{M}first_blood_{side}', dict(clock=c, killer=a[0], victim=a[1], place=pr['place'])] if pr and pr.get('place')
               else [f'{M}first_blood_{side}_noplace', dict(clock=c, killer=a[0], victim=a[1])]]
        if f.get('un'):
            out.append([f'{M}untraded_tail_mate', dict(mate_m=f['mate_m'])] if f.get('mate_m') is not None else [f'{M}untraded_tail', {}])
        return out
    if k in ('exec', 'entry'):
        side = 'us' if f.get('ours') else 'them'
        site = f['site']
        out = []
        if k == 'entry' and f.get('merged'):
            out.append([f'{M}entry_merged_{side}', dict(clock=c, who=a[0], site=site)])
        elif k == 'exec':
            out.append([f'{M}exec_{side}', dict(clock=c, site=site)])
        else:
            out.append([f'{M}entry_{side}', dict(clock=c, who=a[0], site=site)])
        if k == 'exec' or f.get('merged'):
            kinds = f.get('kinds') or []
            out.append([f'{M}exec_kinds_{side}', dict(kinds=cx.kinds(kinds))] if kinds else [f'{M}exec_kinds_none', {}])
        if k == 'entry' and f.get('ours'):
            if f.get('dry') and (f.get('kinds') or not f.get('merged')):
                out.append([f'{M}entry_dry', dict(site=site, who=a[0])])
            if f.get('died_s') is not None:
                out.append([f'{M}entry_died_traded' if f.get('traded') else f'{M}entry_died', dict(s=fmt1(f['died_s']))])
            elif f.get('kill_off') is not None:
                o = f['kill_off']
                out.append([f'{M}entry_kill_at', {}] if o == 0 else
                           [f'{M}entry_kill_after' if o > 0 else f'{M}entry_kill_before', dict(s=S.tenths(abs(o)))])
        return out
    if k == 'plant':
        return [[f"{M}plant_{'us' if f['ours'] else 'them'}", dict(clock=S.clock(m['t'], cx.row['clk'][0]), site=f['site'], a_us=f['a_us'], a_them=f['a_them'])]]
    if k == 'untraded':
        pr = cx.place(m['a'][1], m['a'][0], m['t'])
        out = [[f'{M}untraded', dict(clock=c, victim=a[0], place=pr['place'])] if pr and pr.get('place')
               else [f'{M}untraded_noplace', dict(clock=c, victim=a[0])]]
        if f.get('mate_m') is not None:
            out.append([f'{M}mate', dict(mate_m=f['mate_m'])])
        return out
    if k == 'trade_kill':
        return [[f'{M}trade_kill', dict(clock=c, killer=a[0], victim=a[1], avenged=a[2])]]
    if k == 'left_early':
        return [[f'{M}left_early', dict(clock=c, who=a[0], **{'from': f['from']}, to=f['to'], arr=cx.clock(f['arr']))],
                [f'{M}left_seen', dict(seen=f['seen'], to=f['to'])],
                [f'{M}left_util_yes' if f.get('util') else f'{M}left_util_no', {}]]
    if k == 'setup15':
        return [[f'{M}setup15', dict(lanes=cx.x.lst(f['lanes'], 'replay', pair=False))]]
    if k == 'arrival':
        out = [[f'{M}arrival', dict(clock=cx.plus(m['t']), who=a[0], site=f['site'])]]
        ub = f.get('util_before')
        out.append([f"{M}arrival_util_{'none' if ub is False else 'yes' if ub is True else 'unknown'}", dict(site=f['site'])])
        if f.get('first_alone') and f.get('died') is not None:
            out.append([f'{M}arrival_died_second', dict(who=a[0], died=cx.plus(f['died']), second=cx.plus(f['second']))] if f.get('second')
                       else [f'{M}arrival_died_nosecond', dict(who=a[0], died=cx.plus(f['died']))])
        return out
    if k == 'clutch':
        return [[f"{M}clutch_{'us' if f['ours'] else 'them'}", dict(clock=c, who=a[0], n_opp=f['n_opp'])]]
    if k == 'end':
        if f.get('term') == 'defuse':
            return [[f"{M}end_defuse_{'us' if f.get('by_us') else 'them'}", dict(clock=c)]]
        if f.get('term') == 'explode':
            return [[f"{M}end_explode_{'won' if f['won'] else 'lost'}", dict(clock=c)]]
        return [[f"{M}end_{'won' if f['won'] else 'lost'}", dict(result=cx.x.t(f"replay.result.{f['res']}"))]]
    if k in ('death', 'anchor_death'):
        return [[f'{M}{k}', dict(clock=c, victim=a[1])]]
    if k in ('kill_exec', 'util'):
        ref = f.get('ref_t')
        off = 0 if ref is None else m['t'] - ref
        rel = 'at' if off == 0 else 'after' if off > 0 else 'before'
        if ref is None:
            cx.missing.append((k, 'no ref_t'))
        if k == 'kill_exec':
            key = f"{M}kill_exec_{'entrant_' if f.get('entrant') else ''}{rel}"
            return [[key, dict(clock=c, victim=a[1], killer=a[0], **({} if rel == 'at' else {'s': S.tenths(abs(off))}))]]
        return [[f'{M}util_{rel}', dict(clock=c, who=a[0], kind=cx.x.kind(f['kind']), site=f.get('site') or '',
                                         **({} if rel == 'at' else {'s': S.tenths(abs(off))}))]]
    if k == 'arrival_n':
        return [[f'{M}arrival_n', dict(clock=cx.plus(m['t']), who=a[0])]]
    if k == 'untraded3':
        return [[f'{M}untraded3', dict(clock=c, killer=a[0])]]
    if k == 'death_trade':
        pr = cx.place(m['a'][0], m['a'][1], m['t'])
        if not pr or not pr.get('place') or pr.get('mate_m') is None or not f.get('near'):
            return [[f'{M}death_trade_noplace', dict(clock=c, victim=a[1])]]
        return [[f'{M}death_trade', dict(clock=c, victim=a[1], place=pr['place'], near=tok(f['near']), mate_m=pr['mate_m'])]]
    cx.missing.append((k, 'no template'))
    return []


def fix_sents(m, cx, script, view, p_lab):
    F = 'replay.fix.'
    f = m.get('f') or {}
    a = [tok(z) for z in m['actors']]
    c = cx.clock(m['t'])
    sim = script.get('sim') or {}
    acts = script['actual']['moments']
    k = m['kind']
    if view.get('src') == 'rotate':
        # F3 (ROUND_REPLAY B.4 / H3, B.6): the start says it is one example of the rule; the stop line ends the clip
        if k == 'hold':
            return [[f'{F}sim_from_example', {}], [f'{F}hold_rotate', dict(who=a[0], **{'from': f['from']}, clock=c)]]
        return [[f'{F}exec_rotate', dict(clock=c, site=f['site'], who=a[0], **{'from': f['from']})], [f'{F}rotate_stop', {}]]
    if p_lab == 'trade':
        death = next(z for z in acts if z['kind'] == 'death')
        if k == 'hold':
            return [[f'{F}sim_from', {}], [f'{F}hold_trade', dict(near=a[0], s=S.tenths(death['t'] - m['t']), d_m=f['d_m'])]]
        if k == 'death':
            return [[f'{F}death_fix_trade', dict(victim=a[0], near=a[1], z_m=f['z_m'], gain_m=(view.get('f') or {}).get('gain_m', '?'))],
                    [f'{F}trade_limit', {}]]
    if p_lab == 'retake':
        plant = cx.row['clk'][1]
        if k == 'hold':
            first = min(z['t'] for z in sim['moments'] if z['kind'] == 'hold')
            e = next(z for z in sim['edits'] if z['actor'] == m['actors'][0])
            out = [[f'{F}sim_from', {}]] if m['t'] == first else []
            return out + [[f'{F}hold_retake', dict(who=a[0], s=S.tenths(e['until'] - e['hold']))]]
        if k == 'go':
            rf = view.get('rt') or {}
            first = min(sim['edits'], key=lambda e: e['until'])
            out = [[f'{F}go', dict(go=cx.plus(m['t']))]]
            if rf.get('anchors'):
                out.append([f'{F}go_anchor', {}])
            if rf.get('util_before') is False:
                out.append([f'{F}go_util', dict(delay=f"{(first['go'] - first['hold']) / 1000:.0f}")])
            if rf.get('first_alone'):
                out.append([f'{F}go_alone', {}])
            return out
        if k == 'together':
            go = next(z for z in sim['moments'] if z['kind'] == 'go')
            return [[f'{F}together', dict(clock=cx.plus(m['t']), n=len(m['actors']))],
                    [f'{F}budget', dict(go=cx.plus(go['t']), transit=f"{f['transit_ms'] / 1000:.0f}", spare=f"{f['spare_ms'] / 1000:.0f}")],
                    [f'{F}budget_limit', {}]]
        if k == 'could_group':
            st = f['status']
            p = dict(go=cx.plus(m['t']))
            if st == 'ok':
                p['who'] = tok(f['last'])
            if st == 'short':
                p['spare'] = S.tenths(max(100, f['spare_ms']))
            return [[f'{F}could_group_{st}', p]]
    if p_lab == 'exec':
        e = sim['edits'][0] if sim.get('edits') else None
        # F2: a simulation view stores its drawn overlays in sm.ov (the cue's cd.missing does not exist here)
        ov = set((view.get('sm') or {}).get('ov') or ())
        if k == 'smoke_hold':
            entry = next(z for z in acts if z['kind'] == 'entry')
            out = [[f'{F}sim_from', {}], [f'{F}smoke_hold', dict(who=a[0], s=S.tenths(entry['t'] - m['t']))]]
            if 'ring' in ov:   # TA-3f memo 4: with no smoker the dashed ring still gets its legend
                out += [[f'{F}smoke_ring', {}]] if cx.smoker else [[f'{F}band_no_smoker', {}], [f'{F}ring_no_smoker', {}]]
            return out
        if k == 'entry' and e is not None:
            out = [[f'{F}entry_fix', dict(s=S.tenths(m['t'] - e['hold']), who=a[0])]]
            if 'star' in ov:
                out.append([f'{F}flash_star', {}])
            out.append([f'{F}entry_stop', {}])
            return out
    cx.missing.append((f'{p_lab}:{k}', 'no template'))
    return []


def reason_sent(why, f):
    p = {}
    if why == 'not_on_track':
        p = dict(trader=tok(f.get('trader', '')), d=f.get('d', '?'))
    elif why == 'hold_before_window':
        p = dict(trader=tok(f.get('trader', '')), s=f.get('back_s', '?'))   # TA-2b: `s` split (gap 8)
    return [reason_key(why), p]


def pane_sents(view, cx):
    """(what, fix) sentence lists for the right pane header."""
    Pn = 'replay.pane.'
    p, f = view['p'], view.get('f') or {}
    if view.get('src') == 'rotate':
        ri = view['rotate']
        return ([[f'{Pn}rotate_what', dict(left=cx.clock(ri['left']), who=tok(ri['who']), **{'from': ri['from']}, to=ri['to'],
                                           seen=ri['seen'], exec=cx.clock(ri['exec']), site=ri['site'])]],
                [[f'{Pn}def_rotate_on_signals.fix', {}]])
    if p == 'retake_together':
        # The "this round" text always gives the facts; why there is no simulation goes to the reason slot (F4).
        # F19: with one arrival or none, still say what made the round bad, and advise only on that.
        arr = f.get('arrivals') or []
        alone, no_util = bool(f.get('first_alone')), f.get('util_before') is False
        if f.get('alive') == 1:
            # TA-3f memo 1: one of us alive after the plant. Nobody to wait for, so no "regroup / wait for the last
            # player" and no "before a second player arrived"; only the missing utility, when it is missing.
            what = ([[f'{Pn}retake_last_who', dict(who=tok(arr[0][0]), t=cx.x.plus(arr[0][1].lstrip('+'), 'replay'))]]
                    if arr else [[f'{Pn}retake_last', {}]])
            if no_util:
                what.append([f'{Pn}retake_no_util', {}])
            return what, [[f'{Pn}retake_fix_util_only', {}]] if no_util else [[f'{Pn}retake_last_fix_none', {}]]
        if len(arr) <= 1:
            what = ([[f'{Pn}retake_one_who', dict(alive=f.get('alive', 0), who=tok(arr[0][0]), t=cx.x.plus(arr[0][1].lstrip('+'), 'replay'))]]
                    if arr else [[f'{Pn}retake_one', dict(alive=f.get('alive', 0), n=0)]])
            fx = ([[f'{Pn}retake_one_fix', {}]] if alone or not no_util else []) + ([[f'{Pn}retake_fix_util_only', {}]] if no_util else [])
        else:
            seq = cx.x.lst([f"{tok(w)} {cx.x.plus(t.lstrip('+'), 'replay')}" for w, t in arr], 'replay', pair=False)
            what = [[f'{Pn}retake_seq', dict(alive=f.get('alive', 0), seq=seq)]]
            fx = [[f'{Pn}retake_fix_util' if no_util else f'{Pn}retake_fix', {}]]
        if alone:
            what.append([f'{Pn}retake_lone', {}])
        if no_util:
            what.append([f'{Pn}retake_no_util', {}])
        return what, fx
    if p == 'exec_chain_tight':
        return ([[f'{Pn}chain_what', dict(s=f['support_last_s'])]] if f.get('support_last_s') is not None else [[f'{Pn}chain_what_unknown', {}]]), [[f'{Pn}chain_fix', {}]]
    if p not in TEXTS[cx.lang]['replay']['pane']:
        cx.missing.append((p, 'no pane template'))
        return [], []
    wp = {}
    if p == 'econ_buy_together':
        b = f.get('buy')
        wp = dict(buy=cx.x.t(f'replay.buy.{b}') if b in TEXTS[cx.lang]['replay']['buy'] else b)
    elif p == 'def_setup_cover':
        wp = dict(lanes=cx.x.lst(f.get('lanes') or [], 'replay', pair=False))
    elif p == 'entry_not_dry':
        wp = dict(site=f.get('site') or '')
    fix = [[f'{Pn}{p}.fix_no_smoker' if p == 'exec_smoke_and_flash' and not cx.smoker else f'{Pn}{p}.fix', {}]]
    star = view.get('cue') in ('timing', 'timing_generic') and (view.get('cd') or {}).get('star')
    if p == 'entry_flash_timing' and star:
        fix.append([f'{Pn}star_note', {}])
    return [[f'{Pn}{p}.what', wp]], fix


def proof_sents(view, script, cx):
    PR = 'replay.proof.'
    st = view['st']

    def row(name, **p):
        return [[f'{PR}{name}.element', {}], [f'{PR}{name}.real', p], [f'{PR}{name}.unknown', {}]]
    if st == 'sim':
        sim = script['sim']
        sm = view.get('sm') or {}
        rows = [row('hold', clock=cx.clock(min(e['hold'] for e in sim['edits'])))]
        if any(e['go'] is not None for e in sim['edits']):
            # F16: each simulation names its own start rule
            # TA-3f review F1: with no smoker the exec start rule is "2 s after stopping", not "2 s after the smoke"
            rows += [row('go_retake' if view['p'] == 'retake_together' else 'go_exec' if cx.smoker else 'go_exec_no_smoker'),
                     row('route')]
        else:
            # F1: the trade simulation's trader waits by the trade spot; "holds the site" is the rotate question
            rows.append(row('stay_trade' if view['p'] == 'entry_trade_spacing' else 'stay'))
        et = sm.get('et', sim.get('enemies_at'))
        rows.append(row('enemy', clock=cx.clock(et) if et is not None else '?'))
        kr = sm.get('kr')
        if kr:
            rows.append(row('enemy_kill', killer=tok(kr[0]), clock=cx.clock(kr[1])))
        for who, snap_t in sm.get('sn') or ():
            rows.append(row('enemy_snap', who=tok(who), clock=cx.clock(snap_t)))
        types = set(sm.get('ov') or ())
        if 'ring' in types:   # TA-3f memo 4: no smoker, so the "unknown" column does not ask about a smoke landing spot
            rows.append(row('ring' if cx.smoker else 'ring_no_smoker'))
        if 'star' in types:
            rows.append(row('star'))
        ref = sm.get('obj') or {}
        if ref.get('plant') == 'ref':
            rows.append(row('ref_plant', clock=cx.clock(ref['plant_t'])))
        rows.append(row('end'))
        return rows
    if view.get('cue') == 'ghost':
        return [row('ghost'), row('same')]
    if view.get('cue') in ('timing', 'timing_generic'):
        rows = [row('band')]
        if (view.get('cd') or {}).get('star'):
            rows.append(row('star'))
        rows.append(row('same'))
        return rows
    return []


def cue_sents(view, cx):
    F = 'replay.fix.'
    cd, p = view.get('cd') or {}, view['p']
    who = tok(cd['entrant']) if cd.get('entrant') else ''
    if view.get('cue') == 'ghost':
        out = [[f'{F}ghost', {}]]
        if has_reason(cx.lang, view.get('why')):
            out.append(reason_sent(view['why'], view.get('f') or {}))
        return [out]
    if view.get('cue') == 'timing':
        missing = cd.get('missing') or []
        band = [[f'{F}band_exec', {}]]
        if 'smoke' in missing and not cx.smoker:   # F20: no smoker on the roster, so no "smoke goes out" line
            band.append([f'{F}band_no_smoker', {}])
        elif 'smoke' in missing:
            band.append([f'{F}band_smoke', {}])
            if not cd.get('ring'):
                band.append([f'{F}band_nopos', {}])
        if 'flash' in missing:
            band.append([f'{F}band_flash', {}])
        entry = [[f'{F}entry_exec', dict(who=who)], [f'{F}flash_star', {}] if 'flash' in missing else [f'{F}only_smoke', {}]]
        return [band, entry]
    if view.get('cue') == 'timing_generic':
        # the pane already states the fix once; the cue lines only name the window and the entry
        return [[[f"{F}band_generic_{'flash' if p == 'entry_flash_timing' else 'chain'}", {}]], [[f'{F}entry_exec', dict(who=who)]]]
    return []


def round_fixture(mid, team, row, lang, req, scripts, strip_mate=False, smoker=None):
    dtos = {x['r']: x for x in req['matches'][0]['rounds']}
    dto = dtos[row['r']]
    base = RP.report_ctx(None, mid, team, lang, dto, scripts)
    shorts = {p['id']: p['short'] for p in req['catalog']}
    smoker = bool(roster(req['matches'][0], team, 'smoke')) if smoker is None else smoker
    cx = RCtx(lang, team, row, base.rep, base.names, shorts, scripts, smoker)
    rms = [RP.load_moment(z) for z in row['moments']]
    if strip_mate:   # F8: the missing-fact variant loses mate_m on the moments too, not only on the DTO kill rows
        for m in rms:
            (m.get('f') or {}).pop('mate_m', None)
    out = {'moments': [moment_sents(m, cx) for m in rms], 'views': [], 'smoker': smoker}
    for vw in row['views'] or [None]:
        if vw is None:
            na = row['state'] == 'not_assessed'
            v = {'state': 'not_assessed' if na else 'none', 'title': [['replay.card.na_title' if na else 'replay.card.none_title', {}]],
                 'what': [['replay.card.na_what' if na else 'replay.card.none_what', {}]],
                 'note': [] if na else [['replay.card.none_note', {}]], 'left': [] if na else [['replay.card.none_left', {}]]}
            out['views'].append(v)
            continue
        script = vw['script'] if vw.get('src') == 'rotate' else cx.scripts.get((row['r'], vw['p'])) if vw.get('src') else None
        what, fix = pane_sents(vw, cx)
        v = {'state': vw['st'], 'p': vw['p'], 'why': vw.get('why'), 'title': [['raw', dict(text=shorts.get(vw['p'], vw['p']))]],
             'what': what, 'fix': fix, 'label': [], 'note': [], 'reason': [], 'right': [], 'proof': []}
        if vw['p'] == 'retake_together':
            vf = vw.get('f') or {}
            v['facts'] = {'util_before': vf.get('util_before'), 'first_alone': bool(vf.get('first_alone')),
                          'arrivals': len(vf.get('arrivals') or []), 'alive': vf.get('alive')}
        p_lab = {'retake_together': 'retake', 'exec_smoke_and_flash': 'exec', 'entry_trade_spacing': 'trade'}.get(vw['p'])
        if vw['st'] == 'sim':
            sm = vw.get('sm') or {}
            for m in script['sim']['moments']:
                if m['slot'] in ('fix', 'budget') and not m.get('_real'):
                    v['right'].append(fix_sents(m, cx, script, vw, p_lab))
            v['label'] = [['replay.state.sim_label', {}]]
            et = sm.get('et', script['sim'].get('enemies_at'))
            kr = sm.get('kr')
            if kr and et is not None and kr[1] != et:
                v['note'] = [['replay.state.sim_note_kill', dict(clock=cx.clock(et), killer=tok(kr[0]), kill_clock=cx.clock(kr[1]))]]
            else:
                v['note'] = [['replay.state.sim_note', dict(clock=cx.clock(et) if et is not None else '?')]]
        elif vw['st'] == 'cue':
            v['right'] = cue_sents(vw, cx)
            if vw['cue'] == 'ghost':
                v['label'] = [['replay.state.cue_ghost_label', {}]]
            else:
                v['label'] = [['replay.state.cue_timing_star_label' if (vw.get('cd') or {}).get('star') else 'replay.state.cue_timing_label', {}]]
                if has_reason(lang, vw.get('why')):
                    v['reason'] = [reason_sent(vw['why'], vw.get('f') or {})]
        else:
            v['label'] = [['replay.state.text_label', {}]]
            if has_reason(lang, vw.get('why')):
                v['reason'] = [reason_sent(vw['why'], vw.get('f') or {})]
        if script is not None and p_lab == 'retake' and vw['st'] != 'sim':
            for m in script['actual']['moments']:
                if m['slot'] == 'budget':
                    v['right'].append(fix_sents(m, cx, script, vw, p_lab))
        v['proof'] = proof_sents(vw, script, cx)
        out['views'].append(v)
    # summary line
    rep = cx.rep
    parts = [['replay.summary.attack' if rep['side'] == 'attack' else 'replay.summary.defense', {}]]
    ex = rep.get('exec')
    if ex:
        if ex['team'] == 'us':
            ks = ex.get('kinds') or []
            parts.append(['replay.summary.exec_us_kinds', dict(site=ex['site'], kinds=cx.kinds(sorted(ks)))] if ks
                         else ['replay.summary.exec_us_none', dict(site=ex['site'])])
        else:
            parts.append(['replay.summary.exec_them', dict(site=ex['site'])])
    fb = next((m for m in rms if m['kind'] == 'first_blood'), None)
    if fb:
        parts.append(['replay.summary.fb_us' if fb['f'].get('ours') else 'replay.summary.fb_them', {}])
    if rep.get('plant'):
        parts.append(['replay.summary.plant_us' if rep['plant']['team'] == 'us' else 'replay.summary.plant_them', {}])
    # F10: the result says who defused and who won
    res = RP.result_key(rep)
    if res == 'defuse':
        res = 'defuse_us' if rep['won'] else 'defuse_them'
    elif res in ('detonate', 'time'):
        res = f"{res}_{'won' if rep['won'] else 'lost'}"
    parts.append([f'replay.summary.res.{res}', {}])
    v0 = out['views'][0]
    tail = (['replay.summary.fix', dict(title=shorts.get(v0['p'], v0['p']))] if v0['state'] not in ('none', 'not_assessed') else
            ['replay.summary.na', {}] if v0['state'] == 'not_assessed' else ['replay.summary.none', {}])
    out['summary'] = {'parts': parts, 'tail': tail}
    out['missing'] = cx.missing
    out['read'] = RP.read_state(row)
    return out


def replay_fixtures():
    out = []
    for mid in REPLAY_MATCHES:
        if not (APP_ROWS / f'{mid}.json').exists():
            continue
        rows = load_rows(mid)
        sch = load_schematics(mid)
        for team in ('Red', 'Blue'):
            reqs = {lang: RP.load_report(mid, team, lang) for lang in LANGS}
            names = {lang: RP.report_ctx(None, mid, team, lang, {}, {}).names for lang in LANGS}
            for row in sorted(rows[team], key=lambda z: z['r']):
                r = row['r']
                scripts = {(r, k.split(':', 1)[1]): z['script'] for k, z in sch[team].items() if int(k.split(':', 1)[0]) == r}
                fx = {'id': f'round.{mid}.{team}.{r}', 'source': f'{mid} {team} R{r}', 'kind': 'round', 'names': names,
                      'state': row['state'], 'views': [v['st'] for v in row['views']] or ['none']}
                for lang in LANGS:
                    fx[lang] = round_fixture(mid, team, row, lang, reqs[lang], scripts)
                out.append(fx)
                if mid == '1a35fead' and team == 'Red' and r == 1:
                    # Missing-fact / partial-data variant: the DTO kill rows of this round lose place and mate_m
                    fx3 = dict(fx, id=fx['id'] + '.missing_facts', source=fx['source'] + ' (DTO kill place and mate_m removed)')
                    for lang in LANGS:
                        req2 = json.loads(json.dumps(reqs[lang]))
                        for d in req2['matches'][0]['rounds']:
                            if d['r'] == r:
                                for k in d['kills']:
                                    k['place'], k['mate_m'] = None, None
                        fx3[lang] = round_fixture(mid, team, row, lang, req2, scripts, strip_mate=True)
                    out.append(fx3)
                derive_memo_variants(out, fx, mid, team, row, reqs, scripts)
                if row['state'] == 'nothing' and not any(f['state'] == 'not_assessed' for f in out):
                    # The stored matches have no not-assessed round: derive one from a 'nothing' row (state only)
                    na = dict(row, state='not_assessed')
                    fx2 = dict(fx, id=fx['id'] + '.not_assessed', source=fx['source'] + ' (state set to not_assessed)',
                               state='not_assessed', views=['none'])
                    for lang in LANGS:
                        fx2[lang] = round_fixture(mid, team, na, lang, reqs[lang], scripts)
                    out.append(fx2)
    return out


def derive_memo_variants(out, fx, mid, team, row, reqs, scripts):
    """TA-3f memos 1 and 4 on real rows, where the stored matches lack the case:
    - memo 4: the first exec simulation with a danger ring, rendered for a roster with no smoker;
    - memo 1: the first retake view with one of us alive, with util_before set to true (the 13 matches only have false)."""
    ids = {f['id'] for f in out}
    ring = next((v for v in row['views'] if v['p'] == 'exec_smoke_and_flash' and v['st'] == 'sim'
                 and 'ring' in ((v.get('sm') or {}).get('ov') or ())), None)
    if ring is not None and not any(i.endswith('.no_smoker') for i in ids):
        fx2 = dict(fx, id=fx['id'] + '.no_smoker', source=fx['source'] + ' (roster without a smoker)')
        for lang in LANGS:
            fx2[lang] = round_fixture(mid, team, row, lang, reqs[lang], scripts, smoker=False)
        out.append(fx2)
    last = next((v for v in row['views'] if v['p'] == 'retake_together' and (v.get('f') or {}).get('alive') == 1), None)
    if last is not None and not any(i.endswith('.alive1_util') for i in ids):
        # a shallow copy that changes only the two facts (tests/test_teamwork_contract.py records what is read)
        views = [dict(v, f=dict(v['f'], util_before=True), rt=dict(v.get('rt') or {}, util_before=True))
                 if v['p'] == 'retake_together' else v for v in row['views']]
        # TA-3f review F3: the arrival moments carry the same fact, so the left column agrees with the right pane
        moments = [dict(z, f=dict(z.get('f') or {}, util_before=True)) if z.get('k') == 'arrival' else z
                   for z in row['moments']]
        row2 = dict(row, views=views, moments=moments)
        fx2 = dict(fx, id=fx['id'] + '.alive1_util', source=fx['source'] + ' (util_before set to true)')
        for lang in LANGS:
            fx2[lang] = round_fixture(mid, team, row2, lang, reqs[lang], scripts)
        out.append(fx2)


def static_exec_keys(missing, ring, smoker):
    """TA-3f memo 4: the static exec schematic lines (schematics.py draws the same picture; TA-4b renders these keys).
    Smoke advice only when the roster has a smoker; with no smoker the ring legend names the danger, not a smoke spot.
    Returns [slot, key] rows: fix, limit, mode (its items) and the band label."""
    S_ = 'replay.static.'
    rows = []
    if 'smoke' in missing:
        rows.append(['fix', S_ + (('e_fix_smoke_ring' if ring else 'e_fix_smoke_plain') if smoker else
                                  ('e_fix_no_smoke_ring' if ring else 'e_fix_no_smoke'))])
    if 'flash' in missing:
        rows.append(['fix', S_ + 'e_fix_flash'])
    rows.append(['limit', S_ + (('e_lim_ring' if smoker else 'e_lim_ring_no_smoke') if ring else 'e_lim_timing')])
    items = ([S_ + ('e_mode_ring' if smoker else 'e_mode_ring_no_smoke')] if ring else []) + \
        ([S_ + 'e_mode_star'] if 'flash' in missing else []) + [S_ + 'e_mode_band']
    rows.append(['mode', items])
    rows.append(['band', S_ + ('e_t_band' if smoker else 'e_t_band_no_smoke')])
    return rows


# ---------------------------------------------------------------- synthetic ---------------------------------------

def synthetic_fixtures():
    """Codes and variants the 3 stored matches do not reach (reason codes, read states, M3, F4, focus slots)."""
    sx = []

    def one(fid, source, kind, sents, names=None):
        fx = {'id': fid, 'source': source, 'kind': kind, 'names': names or {lang: {} for lang in LANGS}}
        for lang in LANGS:
            fx[lang] = [[slot, key, dict(p)] for slot, key, p in sents(lang)]
        sx.append(fx)
    nm = {'zh-CN': {'Red Sage': '贤者', 'Red Jett': '捷风', 'Blue Raze': '雷兹'}, 'en': {'Red Sage': 'Sage', 'Red Jett': 'Jett', 'Blue Raze': 'Raze'}}
    # every reason code
    for code in TEXTS['zh-CN']['replay']['reason']:
        def s(lang, code=code):
            p = {}
            if code == 'not_on_track':
                p = dict(trader='⟦Red Jett⟧', d=4)
            elif code == 'hold_before_window':
                p = dict(trader='⟦Red Jett⟧', s='6.2')
            return [['reason', f'replay.reason.{code}', p]]
        one(f'synthetic.reason.{code}', 'synthetic: reason code', 'reason', s, nm)
    # every read state (A.7) and every B.1 state label
    for state, key in (('missing', 'replay.read.missing'), ('old_version', 'replay.read.old'), ('unsupported_map', 'replay.read.unsupported'),
                       ('not_assessed', 'replay.card.na_title'), ('nothing', 'replay.card.none_title')):
        extra = {'not_assessed': [['what', 'replay.card.na_what', {}], ['tag', 'replay.card.na_tag', {}]],
                 'nothing': [['what', 'replay.card.none_what', {}], ['note', 'replay.card.none_note', {}], ['left', 'replay.card.none_left_noreplay', {}]]}.get(state, [])
        one(f'synthetic.read.{state}', 'synthetic: read state', 'read', lambda lang, key=key, extra=extra: [['read', key, {}]] + extra)
    for key in ('sim_label', 'cue_ghost_label', 'cue_timing_label', 'cue_timing_star_label', 'text_label'):
        one(f'synthetic.state.{key}', 'synthetic: B.1 state label', 'state', lambda lang, key=key: [['label', f'replay.state.{key}', {}]])
    one('synthetic.state.corners', 'synthetic: corner labels', 'state', lambda lang: [
        ['corner', 'replay.state.corner_same', dict(s='3.0')], ['corner', 'replay.state.corner_running', {}], ['corner', 'replay.state.corner_done', {}]])
    # M3: an empty and a populated utility window, util flag true / false / unknown, distance-only evidence
    one('synthetic.m3.window_empty', 'synthetic: M3 empty window', 'm3', lambda lang: [
        ['round:4', 'assessment.round.exec_none_window', dict(r=4, clock='1:22', verb=render(lang, 'assessment.verb.hit', {}), site='B')],
        ['moment', 'replay.moment.exec_kinds_none', {}]])
    one('synthetic.m3.window_full', 'synthetic: M3 populated window', 'm3', lambda lang: [
        ['round:4', 'assessment.round.exec_kinds', dict(r=4, clock='1:22', verb=render(lang, 'assessment.verb.hit', {}), site='B',
                                                         kinds=L(lang, 'Red').kinds(['smoke', 'flash']))],
        ['moment', 'replay.moment.exec_kinds_us', dict(kinds=L(lang, 'Red').kinds(['smoke', 'flash']))]])
    for flag, key in ((True, 'yes'), (False, 'none'), (None, 'unknown')):
        one(f'synthetic.m3.util_{key}', f'synthetic: M3 util flag {flag}', 'm3', lambda lang, key=key: [
            ['moment', 'replay.moment.arrival', dict(clock=render(lang, 'replay.clock_plus', dict(s='9.4')), who='⟦Red Sage⟧', site='A')],
            ['moment', f'replay.moment.arrival_util_{key}', dict(site='A')]], nm)
    one('synthetic.m3.post_util', 'synthetic: M3 post-plant window yes / no', 'm3', lambda lang: [
        ['round:7', 'assessment.round.plant', dict(r=7, clock='0:58', site='A')], ['round:7', 'assessment.round.post_none', {}],
        ['round:9', 'assessment.round.plant', dict(r=9, clock='1:02', site='B')], ['round:9', 'assessment.round.post_yes', {}]])
    one('synthetic.m3.retake_util', 'synthetic: M3 retake utility yes / no', 'm3', lambda lang: [
        ['round:15', 'assessment.round.retake_no_util', dict(site='A')], ['round:16', 'assessment.round.retake_util', dict(site='B')]])
    one('synthetic.m3.distance_only', 'synthetic: M3 distance-only evidence', 'm3', lambda lang: [
        ['moment', 'replay.moment.untraded', dict(clock='1:12', victim='⟦Red Jett⟧', place='A')], ['moment', 'replay.moment.mate', dict(mate_m=14)],
        ['limit', 'assessment.p.entry_trade_spacing.bad.limit', {}]], nm)
    # F4: "cards full" with and without a label after it
    one('synthetic.f4.prefix_alone', 'synthetic: F4 cards full, no label', 'label', lambda lang: [['label', 'team_assessment.label.cards_full', {}]])
    one('synthetic.f4.prefix_label', 'synthetic: F4 cards full + label', 'label', lambda lang: [
        ['label', 'assessment.label_prefixed', dict(prefix=render(lang, 'team_assessment.label.cards_full', {}),
                                                    label=render(lang, 'team_assessment.label.bad_opportunities', dict(n=69, of=205)))]])
    one('synthetic.labels', 'synthetic: the rule-file labels', 'label', lambda lang: [
        ['label', 'team_assessment.label.good_opportunities', dict(n=88, of=138)], ['label', 'team_assessment.label.trade_collapse', dict(n=91, of=222)],
        ['label', 'team_assessment.label.thin', {}], ['label', 'team_assessment.label.na', {}]])
    # known zero vs missing focus slot
    one('synthetic.focus.zero', 'synthetic: focus count 0 is written', 'part', lambda lang: [
        ['part_head', 'assessment.part_head', dict(focus='⟦Red Sage⟧')],
        ['part', 'assessment.p.exec_smoke_and_flash.good.part', dict(of=10, in_support=0)]], nm)
    one('synthetic.focus.missing', 'synthetic: no focus data, no part slot', 'part', lambda lang: [
        ['title', 'assessment.p.exec_smoke_and_flash.good.title', {}]])
    # comp, pooled
    one('synthetic.comp.pooled', 'synthetic: pooled roster card', 'card', lambda lang: [
        ['title', 'assessment.p.comp_has_controller.bad.title', {}], ['line1', 'assessment.p.comp_has_controller.bad.what1_pooled', dict(n=2, k=3)],
        ['round:M', 'assessment.round.comp', dict(matches=L(lang, 'Red').lst(['M1', 'M3'], pair=False))]])
    # dry entry with a late teammate flash, utility after the entry
    one('synthetic.dry.flash_late', 'synthetic: dry entry with flash_for', 'm3', lambda lang: [
        ['round:11', 'assessment.round.dry_mates', dict(site='A')], ['round:11', 'assessment.round.dry_flash_late', {}],
        ['round:2', 'assessment.round.late_kinds', dict(kinds=L(lang, 'Red').kinds(['smoke']))]])
    # TA-3f memo 3: arrivals at the same time, through the builder's own choice of sentence (F11 rule)
    nm3 = {'zh-CN': {'Blue Sage': '贤者', 'Blue Tejo': '钛狐', 'Red Sage': '贤者', 'Red Jett': '捷风'},
           'en': {'Blue Sage': 'Sage', 'Blue Tejo': 'Tejo', 'Red Sage': 'Sage', 'Red Jett': 'Jett'}}
    for tag, ts in (('same', ['+2.3', '+2.3']), ('later', ['+2.3', '+11.3'])):
        def s3(lang, ts=ts):
            x = L(lang, 'Red', nm3[lang])
            plant = {'clock': '1:04', 'site': 'A', 'post_util': False}
            d1 = {'plant': plant, 'retake': {'arrivals': [{'who': 'them:Sage', 't': ts[0]}, {'who': 'them:Tejo', 't': ts[1]}]}}
            d2 = {'plant': plant, 'retake': {'alive': 3, 'util_before': True, 'first_alone': False,
                                             'arrivals': [{'who': 'us:Sage', 't': ts[0]}, {'who': 'us:Jett', 't': ts[1]}]}}
            return [['round:7', k, p] for k, p in plant_clause(x, d1, 7, 'bad')] + \
                   [['round:8', k, p] for k, p in retake_clause(x, d2, 8)]
        one(f'synthetic.memo3.arrivals_{tag}', f'synthetic: TA-3f memo 3, arrival times {ts}', 'arrivals', s3, nm3)
    # TA-3f memo 4: the static exec schematic texts for every roster / ring / missing combination
    for smoker in (True, False):
        for ring in (True, False):
            for missing in (['smoke'], ['flash'], ['smoke', 'flash']):
                def s4(lang, smoker=smoker, ring=ring, missing=missing):
                    out4 = []
                    for slot, key in static_exec_keys(missing, ring, smoker):
                        if slot == 'mode':
                            items = render(lang, 'replay.list.sep', {}).join(render(lang, k, {}) for k in key)
                            out4.append([slot, 'replay.static.e_mode', dict(items=items)])
                        else:
                            out4.append([slot, key, {}])
                    return out4
                tag = f"{'smoker' if smoker else 'no_smoker'}.{'ring' if ring else 'no_ring'}.{'_'.join(missing)}"
                one(f'synthetic.static_exec.{tag}', 'synthetic: TA-3f memo 4, static exec texts', 'static', s4)
    # rest of the static overlay labels and corner of the section header
    one('synthetic.overlay', 'synthetic: overlay labels', 'overlay', lambda lang: [
        ['overlay', f'replay.overlay.{k}', {}] for k in TEXTS['zh-CN']['replay']['overlay']])
    one('synthetic.sections', 'synthetic: section headers', 'section', lambda lang: [
        ['section', f'assessment.section.{k}', dict(n=2) if k == 'more' else {}] for k in TEXTS['zh-CN']['assessment']['section']] + [
        ['section', 'assessment.unsupported_map', {}], ['section', 'assessment.duplicate_agent', {}]])
    return sx


# F5: every assessment.p template the real cards do not reach is rendered in a synthetic card with long-ish but
# realistic values (two-digit counts, two agent names, the longest map name in use), so Table A holds for it too.
SLOT_OF = [('what1', 'line1'), ('what2', 'line2'), ('step_', 'step'), ('keep', 'keep'), ('part', 'part'), ('limit', 'limit'),
           ('title', 'title'), ('budget', 'budget')]
ALTERNATES = ('part_early', 'what1_pooled', 'limit_example')   # shown instead of part / what1 / limit, never with them
SYN_COUNTS = dict(n=12, of=15, k=4, no_smoke=11, no_flash=12, in_support=10, first_entry=11, first_dry=10, self_only=10,
                  not_done=14, deaths=52, traded=10, entry_died=11, entry_traded=10, of_n=14, empty=13, sites=3, left=11,
                  left_bad=10, plants=15, no_util=11, alone=10, defused=10, arrived=13, first=12, split=10, desync=11,
                  rounds=24, solo_buy=10, solo_save=10, r=13, mate_m=12)
SYN_NAMES = {'zh-CN': {'Red Sage': '贤者', 'Red Jett': '捷风', 'Red Killjoy': '奇乐', 'Red Breach': '铁臂'},
             'en': {'Red Sage': 'Sage', 'Red Jett': 'Jett', 'Red Killjoy': 'Killjoy', 'Red Breach': 'Breach'}}


def syn_params(lang, key):
    x = L(lang, 'Red', SYN_NAMES[lang])
    pid = key.split('.')[2]
    two = x.lst(['⟦Red Sage⟧', '⟦Red Killjoy⟧'])
    vals = dict(SYN_COUNTS, agents=two, flash=two, stun='⟦Red Breach⟧', who=two, map={'zh-CN': '裂变峡谷', 'en': 'Fracture'}[lang],
                short=PRINCIPLES[lang]['principle'][pid]['short'], s='11.5', go=x.plus('17.8'), transit='9', spare='11')
    return {p: vals[p] for p in PH.findall(lookup(lang, key))}


def coverage_fixtures(cards):
    used = {k for fx in cards for lang in LANGS if isinstance(fx.get(lang), list) for _, k, _ in fx[lang]}
    out = []
    for pid, verdicts in TEXTS['zh-CN']['assessment']['p'].items():
        for verdict, keys in verdicts.items():
            P = f'assessment.p.{pid}.{verdict}'
            if all(f'{P}.{k}' in used for k in keys):
                continue
            main = [k for k in keys if k not in ('list', 'trend') + ALTERNATES]
            alt = [k for k in keys if k in ALTERNATES]
            for suffix, part in (('', main), ('.alt', alt)):
                if not part:
                    continue
                fx = {'id': f'synthetic.cover.{pid}.{verdict}{suffix}', 'source': 'synthetic: Table A cover', 'kind': 'card',
                      'names': SYN_NAMES}
                for lang in LANGS:
                    rows = []
                    for k in part:
                        slot = next(s for pre, s in SLOT_OF if k.startswith(pre))
                        rows.append([slot, f'{P}.{k}', syn_params(lang, f'{P}.{k}')])
                    if any(s == 'part' for s, _, _ in rows):
                        rows.insert(next(i for i, r in enumerate(rows) if r[0] == 'part'),
                                    ['part_head', 'assessment.part_head', dict(focus='⟦Red Sage⟧')])
                    fx[lang] = rows
                out.append(fx)
            for k, kind, slot in (('list', 'list_row', 'list_row'), ('trend', 'trend', 'line1')):
                if k in keys:
                    fx = {'id': f'synthetic.cover.{pid}.{verdict}.{k}', 'source': 'synthetic: Table A cover', 'kind': kind,
                          'names': SYN_NAMES}
                    for lang in LANGS:
                        fx[lang] = [[slot, f'{P}.{k}', syn_params(lang, f'{P}.{k}')]]
                    out.append(fx)
    return out


def load_modes():
    if not MODES.exists():
        return {}
    rows = json.loads(MODES.read_text(encoding='utf-8'))
    return {(x['replay'], x['team'], x['principle'], x['round']): x['mode'] for x in rows}


def main():
    modes = load_modes()
    cards = card_fixtures(modes)
    ex_ids = {f'card.{stem}.{pid}.{v}': eid for eid, stem, pid, v in EXAMPLES}
    for fx in cards:
        if fx['id'] in ex_ids:
            fx['example'] = ex_ids[fx['id']]
    rounds = replay_fixtures()
    synth = synthetic_fixtures() + coverage_fixtures(cards)
    OUT.mkdir(parents=True, exist_ok=True)
    for name, data in (('cards', cards), ('rounds', rounds), ('synthetic', synth)):
        lines = ',\n'.join(json.dumps(fx, ensure_ascii=False, separators=(',', ':')) for fx in data)
        (OUT / f'{name}.json').write_text('[\n' + lines + '\n]\n', encoding='utf-8')   # one fixture per line
    missing = [(f['id'], f[lang]['missing']) for f in rounds for lang in LANGS if f[lang]['missing']]
    found = {fx.get('example') for fx in cards} - {None}
    print(f'cards {len(cards)}, rounds {len(rounds)}, synthetic {len(synth)}; examples {len(found)}/{len(EXAMPLES)}; missing templates {missing[:5]}')
    lost = [e for e, *_ in EXAMPLES if e not in found]
    if lost:
        print('examples not reached:', lost)


if __name__ == '__main__':
    main()
