"""Rebuild anonymous UI fixtures from committed golden files; no local accounts are read."""
import csv
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / 'app/src/fixtures'

def read(path):
    return json.loads((ROOT / path).read_text())

def clean(value):
    if isinstance(value, dict):
        return {k: clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [clean(v) for v in value]
    if isinstance(value, str) and len(value) == 36 and value.count('-') == 4 and not value.startswith('00000000-0000-4000-8000-'):
        return value[:8]  # Match IDs only; player account IDs are absent from golden files.
    return value

matches = []
for index, path in enumerate(sorted((ROOT / 'tests/golden/tactics').glob('*.json'))):
    ident = path.stem
    match = read(f'tests/golden/{ident}.json')
    for player_index, player in enumerate(match['players']):
        # Reserved, synthetic UUIDs for the command stub; never real account identifiers.
        player['account'] = f'00000000-0000-4000-8000-{(1 if player.get("is_me") else 100 + index * 10 + player_index):012d}'
    match['players'] = [{k: v for k, v in p.items() if k in {'key', 'team', 'account', 'agent_en', 'agent_zh', 'agent_role', 'is_me', 'kills', 'deaths', 'assists', 'acs', 'adr', 'headshot_pct', 'flags'}} for p in match['players']]
    teamwork = read(f'tests/golden/team_facts/{ident}.json')
    del teamwork['flash_sensitivity']
    matches.append({'id': ident, 'match': match['match'], 'players': match['players'], 'rounds': match['rounds'],
                    'ranking': read(f'tests/golden/ranking/{ident}.json')['players'],
                    'tactics': read(f'tests/golden/tactics/{ident}.json'), 'teamwork': teamwork})
agents = {r['name_en']: {'name_en': r['name_en'], 'name_zh': r['name_zh'], 'role': r['role']}
          for r in csv.DictReader((ROOT / 'pipeline/ref/agents.csv').open())}
(OUT / 'data.json').write_text(json.dumps(clean({'matches': matches, 'combined': read('tests/golden/ranking/combined_me.json')['players']['me'], 'agents': agents}), ensure_ascii=False, separators=(',', ':')) + '\n')
