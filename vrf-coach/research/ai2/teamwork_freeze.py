"""TA-3f: the freeze manifest of the teamwork copy (i18n/teamwork.freeze.json).

It holds one hash per key and language for every key in i18n/teamwork.{zh-CN,en}.json and for the ui.* / tactics.* keys
TA-3 owns (OWNED below). tests/test_teamwork_freeze.py fails when a frozen key disappears, its text changes, or a new
teamwork key appears, until the manifest is rewritten on purpose:

  python research/ai2/teamwork_freeze.py           # list what differs from the manifest (exit 1 if anything does)
  python research/ai2/teamwork_freeze.py --write   # rewrite the manifest; then add a PROGRESS.md line saying why

The hash is the first 16 hex digits of SHA-256 over the text as stored (a list value, such as coach.limit_lines,
is hashed per item under its index).
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
I18N = ROOT / 'i18n'
MANIFEST = I18N / 'teamwork.freeze.json'
LANGS = ('zh-CN', 'en')
# The ui.* and tactics.* keys TA-3 wrote (commits 697cfe3 and f11e55c); the rest of those files belongs to others.
OWNED = {
    'ui': ['coach.departure', 'coach.fact.def_util', 'coach.fact.entry_self_only', 'coach.fact.entry_support_last_s',
           'coach.fact.entry_support_s', 'coach.fact.exec_kinds', 'coach.fact.exec_util_players', 'coach.fact.plant_post_util',
           'coach.fact.retake_util_before', 'coach.judgement_basis', 'coach.limit_lines.1', 'coach.limit_lines.2',
           'coach.request_limit', 'replay.ev_util', 'replay.layer_util', 'replay.map_label', 'rounds.note', 'rounds.team.note',
           'rounds.team.note_static', 'rounds.team.row.empty15', 'rounds.team.row.post_util', 'rounds.team.row.retake_util',
           'rounds.team.row.support'],
    'tactics': ['defense.retake', 'item.fake.players', 'item.fake.utility', 'item.fake.utility_players', 'pattern.exec_site',
                'pattern_setup.fake'],
}
HEADER = {
    'what': 'TA-3f freeze: a hash of the zh-CN and en text of every teamwork.* key and of the ui.* / tactics.* keys TA-3 '
            'owns. tests/test_teamwork_freeze.py fails when a key disappears or its text changes without this file.',
    'update': 'python research/ai2/teamwork_freeze.py --write (from vrf-coach/), then add a PROGRESS.md line saying '
              'which keys changed and why.',
    'hash': 'first 16 hex digits of SHA-256 over the UTF-8 text',
}


def flatten(obj, prefix=''):
    out = {}
    items = obj.items() if isinstance(obj, dict) else ((str(i), v) for i, v in enumerate(obj))
    for k, v in items:
        path = f'{prefix}.{k}' if prefix else k
        if isinstance(v, (dict, list)):
            out.update(flatten(v, path))
        else:
            out[path] = v
    return out


def digest(text):
    return hashlib.sha256(str(text).encode('utf-8')).hexdigest()[:16]


def load(name, lang):
    return flatten(json.loads((I18N / f'{name}.{lang}.json').read_text(encoding='utf-8')))


def current():
    """{file: {key: {lang: hash or None}}} from the i18n files as they are now."""
    out = {}
    for name in ('teamwork', 'ui', 'tactics'):
        flat = {lang: load(name, lang) for lang in LANGS}
        keys = sorted(set(flat['zh-CN']) | set(flat['en'])) if name == 'teamwork' else OWNED[name]
        out[name] = {k: {lang: digest(flat[lang][k]) if k in flat[lang] else None for lang in LANGS} for k in keys}
    return out


def differences(manifest, now):
    """Human-readable lines: frozen keys gone or changed, and teamwork keys not in the manifest."""
    out = []
    for name, want in manifest.items():
        if name.startswith('_'):
            continue
        got = now.get(name, {})
        for k, h in want.items():
            for lang in LANGS:
                g = got.get(k, {}).get(lang)
                if g is None:
                    out.append(f'{name}.{k} [{lang}]: missing')
                elif g != h[lang]:
                    out.append(f'{name}.{k} [{lang}]: text changed')
    for k in sorted(set(now['teamwork']) - set(manifest.get('teamwork', {}))):
        out.append(f'teamwork.{k}: new key, not in the manifest')
    return out


def main(argv):
    now = current()
    if '--write' in argv:
        MANIFEST.write_text(json.dumps({'_header': HEADER, **now}, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
        print(f'wrote {MANIFEST.relative_to(ROOT)}: ' + ', '.join(f'{n} {len(v)} keys' for n, v in now.items()))
        return 0
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    diff = differences(manifest, now)
    print('\n'.join(diff) if diff else 'manifest matches the i18n files')
    return 1 if diff else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
