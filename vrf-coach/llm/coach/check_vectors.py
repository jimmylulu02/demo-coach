"""Checks the contract 2.0 and 2.1 example requests and validator vectors against the reference.

    python vrf-coach/llm/coach/check_vectors.py

Contract 2.0 (frozen, LLM_DESIGN 7.13), vectors/contract-2.0.json with the frozen 2.0 validator `reference.validate`:
1. Each example request validates against the frozen 2.0 input schema (v2.0/), has the frozen 2.0 catalog_version,
   and its aggregates equal the ones rebuilt from its own matches (so the request is self-consistent).
2. Each vector: the named request (optionally patched, aggregates then rebuilt), the named output
   (optionally patched, or a raw `output_text`), run through reference.validate; the verdict, the
   failure code or the list of repair codes must equal `expected`.
3. Every failure code and every repair code of 7.13 has at least one vector.

Contract 2.1 (TEAM_ASSESSMENT 5.4-5.6, 5.11), vectors/contract-2.1.json with `reference.validate_21`:
1. Each request validates against the 2.1 input schema, has the current catalog_version, and its aggregates,
   `assessment` and `verdicts` equal the ones rebuilt from its own matches and catalog.
2. Each vector: `request_patch` (then aggregates, assessment and verdicts are rebuilt), `request_patch_raw` (applied
   after that, nothing rebuilt: synthetic assessment rows), the output as for 2.0; the result is the verdict and code,
   or the canonical repair records (5.6) and, when `expected` names them, the selected replays (issue replays and the
   locally derived strength replays, sorted). A `same_as` vector must give the identical full result as the vector
   it names (the 5.6 order pairs).
3. Every 2.1 failure code and repair code has at least one vector.
No network, no key, no local export needed.

    python vrf-coach/llm/coach/check_vectors.py --json OUT

writes, for the Rust parity test (`coach::tests21::python_rust_parity`), the full Python result of every vector of
both files (2.0: verdict and code, or the full repair records; 2.1: as above, replays always) and of the ten 2.1
reference answers, with the SHA-256 of each file read, so the Rust side can prove it read the same bytes.
"""
import copy
import hashlib
import json
import sys
from pathlib import Path

COACH = Path(__file__).resolve().parent
sys.path.insert(0, str(COACH))
import reference as R  # noqa: E402

VECTORS = COACH / 'vectors' / 'contract-2.0.json'
VECTORS_21 = COACH / 'vectors' / 'contract-2.1.json'
CATALOG_2_0 = '2026-11-18.2'   # the catalog every frozen 2.0 request carries (TA-5 bumped the live one)
FAILURES = ['too_large', 'json', 'schema', 'language', 'length', 'unknown_id', 'evidence_unknown',
            'evidence_polarity', 'evidence_too_few', 'evidence_context_only', 'replay', 'digits',
            'duplicate_principle', 'next_match', 'privacy']
REPAIRS = ['issues_trimmed', 'strengths_trimmed', 'next_match_trimmed', 'evidence_trimmed', 'fix_you_dropped',
           'confidence_clamped', 'strength_dropped', 'next_match_dropped']
FAILURES_21 = ['too_large', 'json', 'schema', 'language', 'length', 'unknown_id', 'consistency', 'evidence_unknown',
               'evidence_polarity', 'evidence_too_few', 'evidence_context_only', 'replay', 'digits',
               'duplicate_principle', 'next_match', 'privacy']
REPAIRS_21 = ['issues_trimmed', 'strengths_trimmed', 'next_match_trimmed', 'evidence_trimmed', 'steps_trimmed',
              'keep_trimmed', 'fix_you_dropped', 'you_dropped', 'strength_dropped', 'confidence_clamped',
              'issue_not_local', 'next_match_dropped', 'evidence_dropped', 'replay_replaced']


def pointer(doc, path):
    parts = [p.replace('~1', '/').replace('~0', '~') for p in path.split('/')[1:]]
    for p in parts[:-1]:
        doc = doc[int(p)] if isinstance(doc, list) else doc[p]
    return doc, parts[-1]


def apply_patch(doc, ops):
    """The subset of RFC 6902 the vectors use: add, remove, replace (list index or '-')."""
    for op in ops:
        parent, key = pointer(doc, op['path'])
        if isinstance(parent, list):
            if op['op'] == 'add':
                parent.insert(len(parent) if key == '-' else int(key), copy.deepcopy(op['value']))
            elif op['op'] == 'remove':
                del parent[int(key)]
            else:
                parent[int(key)] = copy.deepcopy(op['value'])
        else:
            if op['op'] == 'remove':
                del parent[key]
            else:
                parent[key] = copy.deepcopy(op['value'])
    return doc


def parse_text(text):
    """Step 1 of 7.13 for a raw reply: size limits, then strict JSON (contract.load_json)."""
    if len(text.encode('utf-8')) > R.MAX_REPORT_BYTES:
        raise R.Invalid('too_large')
    try:
        value = R.load_json(text)
    except ValueError:
        raise R.Invalid('json')
    if not isinstance(value, dict):
        raise R.Invalid('json')
    return value


def check_requests(spec, log=print):
    requests = {}
    version = CATALOG_2_0
    input_schema = R.schema('input', R.CONTRACT_2_0)
    for name, rel in spec['requests'].items():
        text = (COACH / rel).read_text(encoding='utf-8')
        req = R.load_json(text)
        R.check_schema(req, input_schema)
        assert req['catalog_version'] == version, f'{rel}: catalog_version {req["catalog_version"]} != {version}'
        rebuilt = R.build_aggregates(req)
        assert rebuilt == req['aggregates'], f'{rel}: aggregates differ from the rebuilt ones'
        compact = len(json.dumps(req, ensure_ascii=False, separators=(',', ':')).encode())
        assert compact <= R.MAX_INPUT_BYTES, rel
        requests[name] = req
        log(f'ok  {rel}: schema, catalog {version}, aggregates rebuilt equal, {compact} bytes compact')
    return requests


def run_vector(v, requests, outputs, full=False):
    """The 2.0 result: the verdict and code, or the repair codes (`full`: the whole repair records)."""
    req = copy.deepcopy(requests[v['request']])
    if v.get('request_patch'):
        apply_patch(req, v['request_patch'])
        req['aggregates'] = R.build_aggregates(req)
    try:
        if 'output_text' in v:
            out = parse_text(v['output_text'])
        else:
            out = apply_patch(copy.deepcopy(outputs[v['output']]), v.get('patch', []))
        _, repairs = R.validate(req, out, v.get('identities', []))
    except R.Invalid as e:
        return {'verdict': 'invalid', 'code': e.code}
    return {'verdict': 'valid', 'repairs': repairs if full else [r['code'] for r in repairs]}


# ---- contract 2.1 ---------------------------------------------------------------------------------------
def rebuild_21(req):
    req['aggregates'] = R.build_aggregates(req)
    req['assessment'] = R.assessment_rows(req)
    req['verdicts'] = R.verdict_rows(req)
    return req


def check_requests_21(spec, log=print):
    requests = {}
    version = json.loads((COACH.parent / 'tactics.json').read_text(encoding='utf-8'))['catalog_version']
    input_schema = R.schema('input', '2.1')
    for name, rel in spec['requests'].items():
        req = R.load_json((COACH / rel).read_text(encoding='utf-8'))
        R.check_schema(req, input_schema)
        assert req['contract'] == '2.1' and list(req) == list(R.REQUEST_KEYS_21), rel
        assert req['catalog_version'] == version, f'{rel}: catalog_version {req["catalog_version"]} != {version}'
        assert rebuild_21(copy.deepcopy(req)) == req, f'{rel}: aggregates / assessment / verdicts differ when rebuilt'
        compact = len(json.dumps(req, ensure_ascii=False, separators=(',', ':')).encode())
        assert compact <= R.MAX_INPUT_BYTES, rel
        requests[name] = req
        log(f'ok  {rel}: 2.1 schema, catalog {version}, aggregates / assessment / verdicts rebuilt equal, '
            f'{compact} bytes compact')
    return requests


def result_21(req, out, identities=()):
    try:
        norm, repairs, strength_replays = R.validate_21(req, out, identities)
    except R.Invalid as e:
        return {'verdict': 'invalid', 'code': e.code}
    replays = [['issue', x['principle'], x['replay']['match'], x['replay']['round'], x['replay']['fact']]
               for x in norm['issues']]
    replays += [['strength', s['principle']] + ([r['match'], r['round'], r['fact']] if r else [None, None, None])
                for s, r in zip(norm['strengths'], strength_replays)]
    return {'verdict': 'valid', 'repairs': repairs, 'replays': sorted(replays, key=json.dumps)}


def run_vector_21(v, requests, outputs):
    req = copy.deepcopy(requests[v['request']])
    if v.get('request_patch'):
        rebuild_21(apply_patch(req, v['request_patch']))
    if v.get('request_patch_raw'):
        apply_patch(req, v['request_patch_raw'])
    try:
        if 'output_text' in v:
            out = parse_text(v['output_text'])
        else:
            out = apply_patch(copy.deepcopy(outputs[v['output']]), v.get('patch', []))
    except R.Invalid as e:
        return {'verdict': 'invalid', 'code': e.code}
    return result_21(req, out, v.get('identities', []))


def as_expected(got, want):
    """`expected` names the verdict and the code, or the verdict, the full repair records and optionally the replays."""
    keys = ['verdict', 'code'] if want['verdict'] == 'invalid' else ['verdict', 'repairs'] + (
        ['replays'] if 'replays' in want else [])
    return set(want) == set(keys) and all(got.get(k) == want[k] for k in keys)


def run_21(spec, log=print):
    """(vectors, failed, missing codes) for the 2.1 file."""
    requests = check_requests_21(spec, log)
    output_schema = R.schema('output', '2.1')
    for out in spec['outputs'].values():
        R.check_schema(out, output_schema)
    results, failed, seen_fail, seen_repair = {}, 0, set(), set()
    for v in spec['vectors']:
        got = run_vector_21(v, requests, spec['outputs'])
        results[v['name']] = got
        ok = got == results[v['same_as']] if 'same_as' in v else as_expected(got, v['expected'])
        failed += not ok
        if got['verdict'] == 'invalid':
            seen_fail.add(got['code'])
        else:
            seen_repair.update(r['code'] for r in got['repairs'])
        want = f"same as {v['same_as']}" if 'same_as' in v else f"expected {v['expected']}"
        log(f"{'ok ' if ok else 'BAD'} {v['name']}: {want}" + ('' if ok else f', got {got}'))
    missing = [c for c in FAILURES_21 if c not in seen_fail] + [c for c in REPAIRS_21 if c not in seen_repair]
    return len(spec['vectors']), failed, missing


def run_20(spec, log=print):
    requests = check_requests(spec, log)
    output_schema = R.schema('output', R.CONTRACT_2_0)
    for out in spec['outputs'].values():
        R.check_schema(out, output_schema)
    failed = 0
    seen_fail, seen_repair = set(), set()
    for v in spec['vectors']:
        got = run_vector(v, requests, spec['outputs'])
        ok = got == v['expected']
        failed += not ok
        if got['verdict'] == 'invalid':
            seen_fail.add(got['code'])
        else:
            seen_repair.update(got['repairs'])
        log(f"{'ok ' if ok else 'BAD'} {v['name']}: expected {v['expected']}" + ('' if ok else f', got {got}'))
    missing = [c for c in FAILURES if c not in seen_fail] + [c for c in REPAIRS if c not in seen_repair]
    return len(spec['vectors']), failed, missing


EVAL_21 = COACH / 'eval-2.1'


def parity(out_path):
    """Every result the Rust parity test compares, plus the SHA-256 of every file it was computed from."""
    files, sha = {}, {}

    def read(path):
        raw = path.read_bytes()
        sha[str(path.relative_to(COACH))] = hashlib.sha256(raw).hexdigest()
        return raw.decode('utf-8')

    spec20 = json.loads(read(VECTORS))
    requests20 = {name: R.load_json(read(COACH / rel)) for name, rel in spec20['requests'].items()}
    files['2.0'] = {v['name']: run_vector(v, requests20, spec20['outputs'], full=True) for v in spec20['vectors']}
    spec21 = json.loads(read(VECTORS_21))
    requests21 = {name: R.load_json(read(COACH / rel)) for name, rel in spec21['requests'].items()}
    files['2.1'] = {v['name']: run_vector_21(v, requests21, spec21['outputs']) for v in spec21['vectors']}
    cases = json.loads(read(EVAL_21 / 'cases.json'))['cases']
    files['references'] = {
        c['id']: result_21(R.load_json(read(EVAL_21 / c['input'])), R.load_json(read(EVAL_21 / c['reference'])))
        for c in cases}
    files['sha256'] = sha
    Path(out_path).write_text(json.dumps(files, ensure_ascii=False, sort_keys=True), encoding='utf-8')


def main():
    if sys.argv[1:2] == ['--json']:
        parity(sys.argv[2])
        return
    bad = False
    for label, path, run in (('2.0', VECTORS, run_20), ('2.1', VECTORS_21, run_21)):
        print(f'# contract {label}: {path.name}')
        n, failed, missing = run(json.loads(path.read_text(encoding='utf-8')))
        if missing:
            print('MISSING vectors for:', ', '.join(missing))
        print(f'contract {label}: {n} vectors, {failed} failed')
        bad |= bool(failed or missing)
    if bad:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
