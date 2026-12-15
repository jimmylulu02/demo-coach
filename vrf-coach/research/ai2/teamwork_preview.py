"""TA-3 / TA-3f: preview pages for the teamwork copy (local only, no AI).

Renders tests/fixtures/teamwork/*.json with i18n/teamwork.{zh-CN,en}.json into three static pages under
~/.vrf-coach/qa/TA-3f/ (outside OneDrive; the fixtures carry real agent names, no account IDs, no coordinates):

  zh.html     Chinese        en.html     English        side.html   both, side by side

Content: the §2.2 example cards (1-6), every round of 03a473ff and 1a35fead (both teams: moments, right pane,
proof table, summary line), the read-state cards, every reason sentence and the M3 / F4 / focus variants.
Light and dark theme follow the system, with a toggle.

  python research/ai2/teamwork_fixtures.py      # rebuild the fixtures first when the templates change
  python research/ai2/teamwork_preview.py
  python3 -m http.server 8790 --bind 127.0.0.1 --directory ~/.vrf-coach/qa/TA-3f
  open http://127.0.0.1:8790/side.html
"""
from __future__ import annotations

import html
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
FIX = ROOT / 'tests' / 'fixtures' / 'teamwork'
OUT = Path.home() / '.vrf-coach' / 'qa' / 'TA-3f'
LANGS = ('zh-CN', 'en')
PH = re.compile(r'\{\{\s*(\w+)\s*\}\}')
TOKEN = re.compile(r'⟦([^⟧]+)⟧')
PREVIEW_MATCHES = ('03a473ff', '1a35fead')
EX_ORDER = ['ex1_bad', 'ex1_good', 'ex2_bad', 'ex2_good', 'ex3_bad', 'ex3_good', 'ex4_bad', 'ex4_good', 'ex5_bad', 'ex6_bad']


def flatten(obj, prefix=''):
    out = {}
    for k, v in obj.items():
        path = f'{prefix}.{k}' if prefix else k
        out.update(flatten(v, path)) if isinstance(v, dict) else out.__setitem__(path, v)
    return out


T = {lang: flatten(json.loads((ROOT / 'i18n' / f'teamwork.{lang}.json').read_text(encoding='utf-8'))) for lang in LANGS}


def one(lang, key, params):
    if key == 'raw':
        return params['text']
    tpl = T[lang][key]
    need = set(PH.findall(tpl))
    if need != set(params):
        raise KeyError(f'{lang} {key}: {sorted(need)} vs {sorted(params)}')
    return PH.sub(lambda m: str(params[m.group(1)]), tpl)


HAN = re.compile('[\u4e00-\u9fff]')
CJK = re.compile('[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\u2018-\u201d]')


def zh_space_chars(chars):
    """The Chinese spacing rule (tests/test_teamwork_texts.py zh_space) on (char, tag) pairs: one space between a Han
    character and an ASCII letter, digit or '+' (and after a '%'), no space between two CJK characters."""
    out = []
    for i, (c, tag) in enumerate(chars):
        if c in ' \t':
            prev = next((x for x, _ in reversed(out) if x not in ' \t'), '')
            nxt = next((x for x, _ in chars[i + 1:] if x not in ' \t'), '')
            if prev and nxt and CJK.match(prev) and CJK.match(nxt):
                continue
        elif out:
            prev = out[-1][0]
            if (HAN.match(prev) and re.match('[A-Za-z0-9+]', c)) or (re.match('[A-Za-z0-9%]', prev) and HAN.match(c)):
                out.append((' ', None))
        out.append((c, tag))
    return out


def join(lang, parts):
    return ('' if lang == 'zh-CN' else ' ').join(parts)


class Page:
    def __init__(self, lang, names, team):
        self.lang, self.names, self.team = lang, names, team

    def text(self, s):
        """Swap name tokens for agent names coloured by side (us / them of this perspective), apply the Chinese
        spacing rule to what the player reads (names included), then escape."""
        chars = []   # (char, side or None)
        pos = 0
        for m in TOKEN.finditer(s):
            chars += [(c, None) for c in s[pos:m.start()]]
            label = m.group(1)
            side = 'us' if label.split(' ')[0] == self.team else 'them'
            chars += [(c, (side, m.start())) for c in self.names.get(label, label)]
            pos = m.end()
        chars += [(c, None) for c in s[pos:]]
        if self.lang == 'zh-CN':
            chars = zh_space_chars(chars)
        out, cur = [], None
        for c, tag in chars:
            if tag != cur:
                if cur is not None:
                    out.append('</b>')
                if tag is not None:
                    out.append(f'<b class="ag {tag[0]}">')
                cur = tag
            out.append(html.escape(c))
        if cur is not None:
            out.append('</b>')
        return ''.join(out)

    def s(self, key, params=None):
        return self.text(one(self.lang, key, params or {}))

    def rows(self, rows):
        return self.text(join(self.lang, [one(self.lang, k, p) for k, p in rows]))

    def head(self, key):
        return html.escape(T[self.lang][key])


def card_html(fx, lang):
    team = fx['id'].split('.')[2] if fx['id'].startswith('card.') else 'Red'
    P = Page(lang, fx['names'][lang], team)
    rows = fx[lang]
    by = {}
    for slot, k, p in rows:
        by.setdefault(slot.split(':')[0] if slot.startswith('round:') else slot, []).append((slot, k, p))
    h = []
    if fx['kind'] == 'list_row':
        lab = by.get('label')
        row = P.s(by['list_row'][0][1], by['list_row'][0][2])
        if lab:
            row = P.text(one(lang, 'assessment.list_label', {'row': one(lang, by['list_row'][0][1], by['list_row'][0][2]),
                                                             'label': one(lang, lab[0][1], lab[0][2])}))
        return f'<div class="listrow">{row}</div>'
    if fx['kind'] in ('trend', 'line'):
        return '<div class="listrow">' + ''.join(P.s(k, p) for _, k, p in rows) + '</div>'
    for _, k, p in by.get('title', []):
        h.append(f'<h3>{P.s(k, p)}</h3>')
    for _, k, p in by.get('label', []):
        h.append(f'<span class="chip">{P.s(k, p)}</span>')
    what = []
    if by.get('line1'):
        ref = ''.join(f' <span class="grey">{P.s(k, p)}</span>' for _, k, p in by.get('ref', []))
        what.append(f'<li>{P.rows([(k, p) for _, k, p in by["line1"]])}{ref}</li>')
    if by.get('line2'):
        what.append(f'<li>{P.rows([(k, p) for _, k, p in by["line2"]])}</li>')
    rounds = {}
    for slot, k, p in by.get('round', []):
        rounds.setdefault(slot, []).append((k, p))
    for slot, rr in rounds.items():
        what.append(f'<li>{P.rows(rr)}</li>')
    if what:
        h.append(f'<h4>{P.head("assessment.head.what")}</h4><ul>{"".join(what)}</ul>')
    if by.get('why'):
        _, k, p = by['why'][0]
        solo = by.get('solo', [])
        sol = ''
        if solo:
            sol = f'<div class="solo"><span class="tag">{P.s(solo[0][1], solo[0][2])}</span> {P.s(solo[1][1], solo[1][2])}</div>'
        h.append(f'<h4>{P.head("assessment.head.why")}</h4><p>{P.s(k, p)}</p>{sol}')
    if by.get('step'):
        h.append(f'<h4>{P.head("assessment.head.fix")}</h4><ol>' + ''.join(f'<li>{P.s(k, p)}</li>' for _, k, p in by['step']) + '</ol>')
    if by.get('budget'):
        h.append(f'<p class="grey"><b>{P.head("assessment.head.budget")}</b> ' + ''.join(P.s(k, p) for _, k, p in by['budget']) + '</p>')
    if by.get('keep'):
        h.append(f'<h4>{P.head("assessment.head.keep")}</h4><ol>' + ''.join(f'<li>{P.s(k, p)}</li>' for _, k, p in by['keep']) + '</ol>')
    if by.get('part'):
        hd = by['part_head'][0]
        h.append(f'<h4>{P.s(hd[1], hd[2])}</h4><p>{P.rows([(k, p) for _, k, p in by["part"]])}</p>')
    if by.get('limit'):
        h.append(f'<h4>{P.head("assessment.head.limit")}</h4><p class="muted">{P.rows([(k, p) for _, k, p in by["limit"]])}</p>')
    for slot in by:
        if slot not in ('title', 'label', 'line1', 'line2', 'ref', 'round', 'why', 'solo', 'step', 'budget', 'keep', 'part_head', 'part', 'limit'):
            h.append('<ul class="plain">' + ''.join(f'<li><span class="slot">{html.escape(s)}</span> {P.s(k, p)}</li>' for s, k, p in by[slot]) + '</ul>')
    return f'<div class="card">{"".join(h)}</div>'


def round_html(fx, lang):
    team = fx['id'].split('.')[2]
    P = Page(lang, fx['names'][lang], team)
    d = fx[lang]
    parts = [one(lang, k, p) for k, p in d['summary']['parts']]
    summ = join(lang, [one(lang, 'replay.summary.line', {'parts': one(lang, 'replay.summary.sep', {}).join(parts)}),
                       one(lang, *d['summary']['tail'])])
    r = fx['id'].split('.')[3]
    h = [f'<h3>R{html.escape(r)} <span class="muted">{P.text(summ)}</span></h3>']
    h.append(f'<details open><summary>{P.head("replay.head.moments")}</summary><ul class="moments">'
             + ''.join(f'<li>{P.rows(m)}</li>' for m in d['moments']) + '</ul></details>')
    for v in d['views']:
        b = [f'<div class="pane state-{html.escape(v["state"])}">']
        b.append(f'<div class="pt">{P.rows(v["title"])}</div>')
        for slot in ('label',):
            if v.get(slot):
                b.append(f'<span class="chip">{P.rows(v[slot])}</span>')
        for slot, cls in (('what', ''), ('fix', 'fix'), ('reason', 'reason'), ('note', 'muted'), ('left', 'muted')):
            if v.get(slot):
                b.append(f'<p class="{cls}">{P.rows(v[slot])}</p>')
        if v.get('right'):
            b.append('<ul class="right">' + ''.join(f'<li>{P.rows(m)}</li>' for m in v['right']) + '</ul>')
        if v.get('proof'):
            b.append('<table class="proof"><tr>' + ''.join(f'<th>{P.head(k)}</th>' for k in (
                'replay.proof.head_element', 'replay.proof.head_real', 'replay.proof.head_unknown')) + '</tr>'
                + ''.join('<tr>' + ''.join(f'<td>{P.s(k, p)}</td>' for k, p in row) + '</tr>' for row in v['proof']) + '</table>')
        b.append('</div>')
        h.append(''.join(b))
    return f'<div class="card round">{"".join(h)}</div>'


CSS = """
:root{--bg:#f6f7f9;--fg:#1d2129;--muted:#6b7280;--card:#fff;--line:#e3e6ea;--us:#1f7a5a;--them:#b4373e;--chip:#eef1f5;--accent:#2b5cab}
@media (prefers-color-scheme:dark){:root:not(.light){--bg:#15171b;--fg:#e7e9ec;--muted:#9aa1ab;--card:#1e2126;--line:#30343b;--us:#5cc29c;--them:#f0767c;--chip:#2a2e35;--accent:#8fb3ff}}
:root.dark{--bg:#15171b;--fg:#e7e9ec;--muted:#9aa1ab;--card:#1e2126;--line:#30343b;--us:#5cc29c;--them:#f0767c;--chip:#2a2e35;--accent:#8fb3ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 -apple-system,"PingFang SC","Segoe UI",sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;z-index:2}
header a{color:var(--accent)}main{max-width:1200px;margin:0 auto;padding:16px}
h2{margin:28px 0 8px;font-size:18px}h3{margin:0 0 6px;font-size:16px}h4{margin:12px 0 4px;font-size:13px;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin:10px 0;overflow-wrap:anywhere}
.chip{display:inline-block;background:var(--chip);border-radius:6px;padding:1px 8px;font-size:13px;margin:2px 0}
.grey,.muted{color:var(--muted)}.ag.us{color:var(--us)}.ag.them{color:var(--them)}
ul,ol{margin:4px 0;padding-left:20px}.plain{list-style:none;padding:0}.slot{font-size:12px;color:var(--muted);margin-right:6px}
.tag{font-size:12px;border:1px solid var(--line);border-radius:4px;padding:0 6px;margin-right:4px}
.listrow{padding:6px 0;border-bottom:1px dashed var(--line)}
.pane{border-left:3px solid var(--accent);padding:6px 10px;margin:8px 0}.pane .pt{font-weight:600}.fix{font-weight:500}.reason{color:var(--them)}
.proof{border-collapse:collapse;width:100%;font-size:13px;margin-top:6px}.proof td,.proof th{border:1px solid var(--line);padding:4px 6px;text-align:left;vertical-align:top}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}.pair>div{min-width:0}
@media (max-width:700px){.pair{grid-template-columns:1fr}main{padding:8px}.proof{font-size:12px}}
.src{font-size:12px;color:var(--muted);margin-top:14px}
"""

JS = """document.getElementById('theme').onclick=()=>{const r=document.documentElement;
const dark=r.classList.contains('dark')||(!r.classList.contains('light')&&matchMedia('(prefers-color-scheme: dark)').matches);
r.classList.toggle('dark',!dark);r.classList.toggle('light',dark);};"""


def blocks(cards, rounds, synth):
    """[(section title per lang, [(source, {lang: html})])]"""
    by_ex = {fx['example']: fx for fx in cards if fx.get('example')}
    secs = []
    exs = [(f'{e} · {by_ex[e]["source"]}', {lang: card_html(by_ex[e], lang) for lang in LANGS}) for e in EX_ORDER if e in by_ex]
    # the list rows and trend lines of the example teams
    stems = {by_ex[e]['id'].split('.')[1] + '.' + by_ex[e]['id'].split('.')[2] for e in by_ex}
    lists = [(fx['source'], {lang: card_html(fx, lang) for lang in LANGS}) for fx in cards
             if fx['kind'] in ('list_row', 'trend', 'line') and '.'.join(fx['id'].split('.')[1:3]) in stems]
    secs.append(({'zh-CN': '§2.2 例 1–6（卡片）', 'en': '§2.2 examples 1–6 (cards)'}, exs))
    secs.append(({'zh-CN': '同一队的列表行、整场规律、样本太少 / 不适用', 'en': 'List rows, trends and thin / n.a. lines of the same teams'}, lists))
    for mid in PREVIEW_MATCHES:
        for team in ('Red', 'Blue'):
            rs = [fx for fx in rounds if fx['id'].startswith(f'round.{mid}.{team}.')]
            secs.append(({'zh-CN': f'每回合复盘 · {mid} · {team} 视角', 'en': f'Round review · {mid} · {team} side'},
                         [(fx['source'] + ' · ' + '/'.join(fx['views']), {lang: round_html(fx, lang) for lang in LANGS}) for fx in rs]))
    extra = [fx for fx in rounds if not any(fx['id'].startswith(f'round.{m}.') for m in PREVIEW_MATCHES) and
             ('not_assessed' in fx['id'] or 'missing_facts' in fx['id'])]
    extra += [fx for fx in rounds if ('not_assessed' in fx['id'] or 'missing_facts' in fx['id']) and fx not in extra]
    secs.append(({'zh-CN': '派生变体（缺事实、不评估）', 'en': 'Derived variants (missing facts, not assessed)'},
                 [(fx['source'], {lang: round_html(fx, lang) for lang in LANGS}) for fx in extra]))
    secs.append(({'zh-CN': '读取状态、原因、M3、F4、焦点', 'en': 'Read states, reasons, M3, F4, focus'},
                 [(fx['source'] + ' · ' + fx['id'], {lang: card_html(fx, lang) for lang in LANGS}) for fx in synth]))
    return secs


def page(title, body, lang_attr):
    return (f'<!doctype html><html lang="{lang_attr}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{html.escape(title)}</title><style>{CSS}</style></head><body><header><b>{html.escape(title)}</b>'
            '<a href="zh.html">中文</a><a href="en.html">English</a><a href="side.html">中英对照</a>'
            '<button id="theme" type="button">◐</button></header><main>' + body + f'</main><script>{JS}</script></body></html>')


def build_pages(fix=None):
    """{file name: page html} for zh.html, en.html and side.html, plus the section and item counts. The tests read
    these pages without writing them (TA-3f: no "1 times" anywhere in the English preview)."""
    fix = fix or FIX
    cards = json.loads((fix / 'cards.json').read_text(encoding='utf-8'))
    rounds = json.loads((fix / 'rounds.json').read_text(encoding='utf-8'))
    synth = json.loads((fix / 'synthetic.json').read_text(encoding='utf-8'))
    secs = blocks(cards, rounds, synth)
    pages = {}
    for lang, fname in (('zh-CN', 'zh.html'), ('en', 'en.html')):
        body = ''.join(f'<h2>{html.escape(t[lang])}</h2>' + ''.join(h[lang] for _, h in items) for t, items in secs)
        pages[fname] = page(f'TA-3f · {lang}', body, lang)
    body = ''.join(f'<h2>{html.escape(t["zh-CN"])} / {html.escape(t["en"])}</h2>' + ''.join(
        f'<div class="src">{html.escape(src)}</div><div class="pair"><div lang="zh-CN">{h["zh-CN"]}</div><div lang="en">{h["en"]}</div></div>'
        for src, h in items) for t, items in secs)
    pages['side.html'] = page('TA-3f · 中英对照 / side by side', body, 'zh-CN')
    return pages, len(secs), sum(len(items) for _, items in secs)


def main():
    pages, n_secs, n = build_pages()
    OUT.mkdir(parents=True, exist_ok=True)
    for fname, text in pages.items():
        (OUT / fname).write_text(text, encoding='utf-8')
    print(f'wrote {OUT}/zh.html, en.html, side.html ({n_secs} sections, {n} items)')


if __name__ == '__main__':
    sys.exit(main())
