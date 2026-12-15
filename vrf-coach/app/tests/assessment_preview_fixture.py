"""TA-4 phase 2: the browser preview's stand-in for the native `team_assessment` command.

The preview has no Rust side. It answers the command from app/src/fixtures/assessment-input.json, which holds the
native answers the Rust test `coach::local::tests::dump_answers_for_parity` wrote for the 13 local matches and the
three phase 1 merged sets, made smaller without changing what the page builds from them:
  - the catalog of every request is the same per language: stored once (`catalog`), put back by preview.ts;
  - a merged answer's match blocks are the single answers' blocks of the same team (only `match` is the alias):
    stored as references, rebuilt by preview.ts; only its aggregates and assessments are stored;
  - unused fields of a request (`contract`, `catalog_version`) and of the assessment (`done` lists, `rules_version`)
    are dropped.
preview.ts rebuilds the full answers; app/tests/assessment-parity.test.ts checks the page builds the same sections
from them as from the native answers (when the local QA dump is present).

No account IDs (the request layer has none), no coordinates (the rows keep moments and view states only).
Run (from vrf-coach/, after the Rust dump): python3 app/tests/assessment_preview_fixture.py
"""
from __future__ import annotations

import json
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
OUT = HERE.parent / 'src' / 'fixtures' / 'assessment-input.json'
HOME = Path(os.environ.get('VRF_COACH_HOME', Path.home() / '.vrf-coach'))
INPUT = HOME / 'qa' / 'TA-4' / 'phase2' / 'app_input'
LANGS = ('zh-CN', 'en')
MERGED = ('pair', 'three', 'five')


def slim_res(res):
    out = {k: v for k, v in res.items() if k != 'rules_version'}
    out['verdicts'] = [{k: v for k, v in x.items() if k != 'done'} for x in res['verdicts']]
    return out


def main():
    catalog = {}
    single = {}
    for path in sorted((INPUT / 'single').glob('*.json')):
        a = json.loads(path.read_text(encoding='utf-8'))
        for v in a['views']:
            if v['status'] != 'ok':
                continue
            for lang in LANGS:
                req = v['req'][lang]
                if catalog.setdefault(lang, req['catalog']) != req['catalog']:
                    raise SystemExit(f'{path.name}: the catalog differs between requests')
                v['req'][lang] = {k: x for k, x in req.items() if k in ('language', 'matches', 'aggregates')}
                v['res'][lang] = slim_res(v['res'][lang])
        single[path.stem] = a
    merged = {}
    for name in MERGED:
        a = json.loads((INPUT / 'merged' / f'{name}.json').read_text(encoding='utf-8'))
        v = a['views'][0]
        for lang in LANGS:
            for j, m in enumerate(v['req'][lang]['matches']):
                alias, mid, team = v['aliases'][j]
                view = next(x for x in single[mid]['views'] if x['team'] == team)
                if dict(view['req'][lang]['matches'][0], match=alias) != m:
                    raise SystemExit(f'{name} {alias}: the match block differs from the single answer')
        merged[name] = {
            'aliases': v['aliases'],
            'aggregates': {lang: v['req'][lang]['aggregates'] for lang in LANGS},
            'res': {lang: slim_res(v['res'][lang]) for lang in LANGS},
            'alias_res': {lang: {k: slim_res(x) for k, x in v['alias_res'][lang].items()} for lang in LANGS},
        }
    out = {'_about': 'TA-4 phase 2: the native team_assessment answers of the 13 local matches and three merged sets, '
                     'for the browser preview (app/tests/assessment_preview_fixture.py). No account IDs, no coordinates.',
           'catalog': catalog, 'single': single, 'merged': merged}
    text = json.dumps(out, ensure_ascii=False, separators=(',', ':'), sort_keys=True)
    OUT.write_text(text + '\n', encoding='utf-8')
    print(f'wrote {OUT.name}: {len(text.encode()):,} B, {len(single)} matches, {len(merged)} merged sets')


if __name__ == '__main__':
    main()
