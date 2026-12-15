"""TA-4 phase 3: Python reference pictures for the export's static schematic (`app/src/schematic.tsx`).

The research renderer (`research/ai2/schematics.py` `render`) is the reference; this script only drives it and writes
what the TS parity test (`app/tests/schematic-parity.test.ts`) needs. Two sets, written under
$VRF_COACH_HOME/qa/TA-4/phase3/parity/ (they hold map coordinates, so never in OneDrive or git):

  stored/   every drawn row of the native `team_schematics` answers (phase3/schematics/<match>.<team>.json, written by
            the ignored Rust test `dump_schematics_for_export`), drawn the way the export draws them: the stored
            elements alone (`round_replay_proto.record_scene`, round 8 H1: no trails, no header lines, no time axis).
  builder/  every drawn scene of the research builder on the 13 local exports, with trails, the header lines and the
            time axis: the whole port (labels and avoidance, text measuring, legend, numbered key, time axis).

Each case holds the scene input in the renderer's shape (labels already in each language) and the SVG of every
language x theme x width x state, without the map <image> line (the export draws the map under the SVG).

    python3 app/tests/schematic_parity.py            # both sets
    python3 app/tests/schematic_parity.py --stored   # the stored set only (no pipeline run, a few seconds)
"""
import argparse
import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
AI2 = HERE.parent.parent / 'research' / 'ai2'
sys.path.insert(0, str(AI2))
import schematics as S  # noqa: E402

HOME = Path(os.environ.get('VRF_COACH_HOME', Path.home() / '.vrf-coach'))
QA = HOME / 'qa' / 'TA-4' / 'phase3'
LANGS = ('zh-CN', 'en')
LEGEND = {'us': 'legend_us', 'them': 'legend_them', 'dead': 'legend_dead', 'fix': 'legend_fix',
          'trail': 'legend_trail', 'star': 'legend_star', 'util': 'legend_util'}
PREFIX = {'actual': 'p_actual', 'fix': 'p_fix', 'budget': 'p_budget', 'limit': 'p_limit'}


def svgs(sc):
    """Every variant of one scene, the map image line removed."""
    out = {}
    for lang in LANGS:
        for theme in S.THEMES:
            for wname, w in S.WIDTHS.items():
                for state in S.STATES:
                    svg, rep = S.render(sc, lang, theme, w, embed=False, state=state)
                    lines = [ln for ln in svg.split('\n') if not ln.startswith('<image ')]
                    assert len(lines) == len(svg.split('\n')) - 1
                    out[f'{lang}.{theme}.{wname}.{state}'] = {'svg': '\n'.join(lines), 'keyed': rep['keyed'],
                                                               'dropped': rep['dropped_optional']}
    return out


def legend():
    return {lang: {k: S.L(lang)[v] for k, v in LEGEND.items()} for lang in LANGS}


def callouts(rows):
    return {lang: [{'u': c['u'], 'v': c['v'], 'text': c['zh'] if lang == 'zh-CN' else c['en']} for c in rows]
            for lang in LANGS}


def stored():
    import round_replay_proto as RR
    out_dir = QA / 'parity' / 'stored'
    out_dir.mkdir(parents=True, exist_ok=True)
    n = 0
    for f in sorted((QA / 'schematics').glob('*.json')):
        mid, team = f.stem.split('.')
        ans = json.loads(f.read_text(encoding='utf-8'))
        if not ans['rows']:
            continue
        mref = RR.MapRef(ans['map'])
        cases = []
        for row in ans['rows']:
            rec = dict(row, elements=row['elements'], near=row['near'])
            case = {'match': mid, 'team': team, 'round': row['round'], 'principle': row['principle'],
                    'title': {}, 'labels': {}, 'legend': legend(), 'callouts': callouts(mref.callouts),
                    'calloutsRaw': [{'u': c['u'], 'v': c['v']} for c in mref.callouts]}
            for lang in LANGS:
                sc = RR.record_scene(rec, mref, mid, team, row['round'], lang, {})
                case['title'][lang] = S.L(lang)['title'].format(name=S.L(lang)['name'][sc.kind], mid=mid, team=team, r=row['round'])
                case['labels'][lang] = [sc.labels[e['label'][0]](lang, e['label'][1]) if e['label'] else None
                                        for e in sc.elements]
            # one scene object renders both languages (labels are looked up per language)
            sc = RR.record_scene(rec, mref, mid, team, row['round'], 'en', {})
            sc.labels = RR.Labels(rec['kind'], None, {})
            sc.text = {lang: [] for lang in LANGS}
            case['svg'] = svgs(sc)
            cases.append(case)
            n += 1
        (out_dir / f'{mid}.{team}.json').write_text(json.dumps(cases, ensure_ascii=False), encoding='utf-8')
    print(f'stored: {n} rows written to {out_dir}')
    return n


def builder():
    import team_assessment as TA
    out_dir = QA / 'parity' / 'builder'
    out_dir.mkdir(parents=True, exist_ok=True)
    todo = sorted((mid, team, r, kind) for kind in S.KINDS for mid, team, r in S.candidates(kind))
    cache, by_file, n = {}, {}, 0
    for mid, team, r, kind in todo:
        if (mid, team) not in cache:
            cache = {(mid, team): S.Replay(mid, team)}
        rp = cache[(mid, team)]
        sc = S.KINDS[kind](rp, r)
        if S.outcome(sc) in ('dropped', 'not_applicable'):
            continue
        els = []
        for i, e in enumerate(sc.elements):
            els.append({'type': e['type'], 'layer': e['layer'], 'role': e['role'],
                        'uv': list(e['uv']) if e['uv'] is not None else None,
                        'pts': [list(p) for p in e['pts']] if e['pts'] else None, 'r_m': e['r_m'],
                        'label': [e['label'][0], i] if e['label'] else None, 'req': e['req'],
                        'label_req': e['label_req'], 'actor': e['actor']})
        case = {'match': mid, 'team': team, 'round': r, 'kind': kind, 'mode': sc.mode, 'coverage': sc.coverage,
                'elements': els, 'calloutNear': [list(p) for p in getattr(sc, 'callout_near', [])],
                'named': sorted(sc.named), 'xm': rp.xm, 'legend': legend(), 'callouts': callouts(rp.callouts),
                'title': {}, 'labels': {}, 'lines': {}, 'timeline': {}}
        for lang in LANGS:
            T = S.L(lang)
            case['title'][lang] = T['title'].format(name=T['name'][kind], mid=rp.mid, team=rp.team, r=r)
            case['labels'][lang] = [sc.labels[e['label'][0]](lang, e['label'][1]) if e['label'] else None
                                    for e in sc.elements]
            pre = {'actual': T['p_actual'], 'fix': T['p_fix'], 'budget': T['p_budget'], 'limit': T['p_limit'], 'mode': ''}
            case['lines'][lang] = [[role, pre[role] + s] for role, s in sc.text[lang]]
            tl = sc.timeline
            case['timeline'][lang] = None if not tl else {
                't0': tl['t0'], 't1': tl['t1'], 'ticks': list(tl['ticks']), 'tick_fmt': tl['tick_fmt'],
                'band': None if not tl.get('band') else dict(tl['band'], label=T[tl['band']['label']]),
                'bars': [dict(b, label=T[b['label']]) for b in tl['bars']],
                'marks': [dict(m, label=T[m['label'][0]].format(**m['label'][1]) if m.get('label') else None)
                          for m in tl['marks']],
                'events': [dict(ev, label=sc.labels[ev['label'][0]](lang, ev['label'][1])) for ev in tl['events']]}
        case['svg'] = svgs(sc)
        by_file.setdefault((mid, team), []).append(case)
        n += 1
    for (mid, team), cases in by_file.items():
        (out_dir / f'{mid}.{team}.json').write_text(json.dumps(cases, ensure_ascii=False), encoding='utf-8')
    print(f'builder: {n} scenes written to {out_dir}')
    TA.LANGS  # noqa: B018  (the builder's languages are the reference's)
    return n


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--stored', action='store_true')
    args = ap.parse_args()
    stored()
    if not args.stored:
        builder()


if __name__ == '__main__':
    main()
