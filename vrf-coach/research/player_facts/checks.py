"""Independent raw-export checks and redacted snapshots for P4-4a.

Identity, round boundaries, execute/plant anchors and accepted map cells are
inputs. Entity ownership/locations/lifetimes, movement sampling, alive state,
entry order and all seven hit/denominator decisions are recomputed in Python.
No new player-facts table is read until the final comparison.
"""
from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
import csv
import json
from pathlib import Path

from preflight import KINDS, ROOT, raw_round, run

TABLES = ['player_utility_effects', 'player_ult_casts', 'player_round_rows',
          'player_facts', 'player_fact_rounds', 'team_exec_util']
KEYS = ['def_util_on_hit', 'def_setup_on_hit', 'def_rotate_to_hit', 'att_exec_util',
        'att_entry_first2', 'att_postplant_util', 'att_util_live']


def snapshot(con):
    """Readable fixtures, with no account IDs or numeric player/actor identifiers."""
    tables = {}
    for table in TABLES:
        result = run.rows(con, f"""SELECT t.* REPLACE (p.team||' '||p.agent_en AS player_state)
            FROM {table} t JOIN players p USING(player_state) ORDER BY ALL""")
        columns = [r[0] for r in con.sql(f'DESCRIBE {table}').fetchall()]
        tables[table] = {'columns': columns, 'rows': [[r[c] for c in columns] for r in result]}
    return {'schema': 1, 'tables': tables}


def independent_round(con, export, rn):
    r = run.rows(con, f'SELECT * FROM rounds WHERE round_number={rn}')[0]
    anchor = run.rows(con, f"SELECT * FROM round_tactics WHERE round_number={rn} AND side='attack'")[0]
    bodies = dict(con.sql('SELECT character,player_state FROM body_owner').fetchall())
    players = {p['player_state']: p for p in run.rows(con, 'SELECT player_state,team,agent_en FROM players')}
    label = lambda ps: players[ps]['team'] + ' ' + players[ps]['agent_en']
    refs = {x['class_name']: x for x in csv.DictReader(
        (run.REF_DIR / 'utility_classes.csv').read_text().splitlines())}
    shapes = {x['class_name']: x for x in csv.DictReader(
        (run.REF_DIR / 'utility_shapes.csv').read_text().splitlines())}
    raw = raw_round(con, export, rn, include_internal=True)
    eligible = [row for row in raw['internal'] if row[2] < r['end_ms']]
    ids = ','.join(str(row[0]) for row in eligible) or '0'
    closes = defaultdict(list)
    for actor, t in con.sql(f"""SELECT actor_net_guid,time_ms FROM read_parquet('{export}/actors.parquet')
        WHERE event='close' AND actor_net_guid IN ({ids}) ORDER BY time_ms""").fetchall():
        closes[actor].append(t)
    writes = defaultdict(list)
    for actor, t, value in con.sql(f"""SELECT actor_net_guid,time_ms,value_bool
        FROM read_parquet('{export}/fields.parquet',file_row_number=true)
        WHERE field_name='WallActivated' AND actor_net_guid IN ({ids}) ORDER BY file_row_number""").fetchall():
        writes[actor].append((t, bool(value)))
    utility = defaultdict(list)
    for actor, ps, t, cls, lane, region in eligible:
        close = next((v for v in closes[actor] if v >= t), r['end_ms'] + 3000)
        end = min(close, r['end_ms'] + 3000)
        intervals = [(t, end)]
        if shapes[cls]['active_field']:
            intervals, on, begin = [], False, None
            for at, value in writes[actor]:
                if value == on:
                    continue
                if value:
                    begin = max(t, at)
                elif begin < min(at, end):
                    intervals.append((begin, min(at, end)))
                on = value
            if on and begin < end:
                intervals.append((begin, end))
        utility[ps].append({'time_ms': t, 'end_ms': end, 'lane': lane,
                            'class_name': cls, 'region_en': region, 'intervals': intervals})

    # Resolve duplicate same-ms samples exactly as the accepted input contract,
    # then independently derive movement runs and event-based dead windows.
    lo, hi = r['start_ms'] - 6000, r['end_ms'] + 6000
    body_ids = ','.join(map(str, bodies))
    movement = defaultdict(dict)
    for pawn, t, x, y, z in con.sql(f"""SELECT character_net_guid,time_ms,pos_x,pos_y,pos_z
        FROM read_parquet('{export}/movement.parquet')
        WHERE character_net_guid IN ({body_ids}) AND time_ms BETWEEN {lo} AND {hi}
          AND pos_x>-40000 AND pos_z>-40000 ORDER BY packet_id,timestamp""").fetchall():
        movement[bodies[pawn]][t] = (x, y, z)
    times = {ps: sorted(movement[ps]) for ps in players}
    runs = defaultdict(list)
    for ps, tt in times.items():
        for t in tt:
            if not runs[ps] or t - (runs[ps][-1][1] - 1) > 500:
                runs[ps].append([t, t + 1])
            else:
                runs[ps][-1][1] = t + 1
    events = con.sql(f"""SELECT "group",time1,word0,word1 FROM read_parquet('{export}/events.parquet')
        WHERE "group" IN ('characterDeath','characterUltimateUsed')
          AND time1 BETWEEN {lo-5000} AND {hi} ORDER BY time1""").fetchall()
    ultimates = defaultdict(list)
    for group, t, pawn, _ in events:
        if group == 'characterUltimateUsed' and pawn in bodies:
            ultimates[bodies[pawn]].append(t)
    dead = defaultdict(list)
    for group, t, _, pawn in events:
        if group == 'characterDeath' and pawn in bodies:
            ps = bodies[pawn]
            end = next((u for u in ultimates[ps] if t < u <= t + 5000), t + 3000)
            dead[ps].append((t + 50, end))

    def alive(ps, t):
        return t is not None and any(a <= t < b for a, b in runs[ps]) and not any(
            a <= t < b for a, b in dead[ps])

    cells = run.rows(con, 'SELECT c.x,c.y,z.lane,z.zone FROM map_callouts c JOIN callout_zones z USING(callout_id) ORDER BY callout_id')

    def region(position):
        x, y, _ = position
        return min(cells, key=lambda c: (x - c['x']) ** 2 + (y - c['y']) ** 2)

    samples = defaultdict(list)
    entries = {}
    for ps in players:
        for t in range(r['buy_end_ms'], r['end_ms'] + 1, 1000):
            i = bisect_right(times[ps], t) - 1
            if i >= 0 and t-times[ps][i] <= 200 and alive(ps, t):
                samples[ps].append((t, region(movement[ps][times[ps][i]])['lane']))
        if players[ps]['team'] == r['attacker_team'] and anchor['exec_ms'] is not None:
            for t in times[ps]:
                if r['buy_end_ms'] <= t < r['end_ms'] and alive(ps, t):
                    cell = region(movement[ps][t])
                    if cell['lane'] == anchor['exec_site'] and cell['zone'] == 'defense':
                        entries[ps] = t
                        break
    orders = {ps: 1 + sum(t < at for t in entries.values()) for ps, at in entries.items()}
    result, hand = [], []
    a, plant, site = anchor['exec_ms'], anchor['plant_ms'], anchor['exec_site']
    for ps, player in players.items():
        attack = player['team'] == r['attacker_team']
        prior = [pair for pair in samples[ps] if a is not None and pair[0] <= a]
        lane = prior[-1][1] if prior else None
        for key in KEYS:
            if key.startswith('att_') != attack:
                continue
            at = plant if key == 'att_postplant_util' else (r['buy_end_ms'] if key == 'att_util_live' else a)
            eligible_player = alive(ps, r['buy_end_ms'] + 30000) if key == 'att_util_live' else alive(ps, at)
            if key == 'def_rotate_to_hit':
                eligible_player = eligible_player and lane is not None and lane != site
            if not eligible_player:
                continue
            uu = utility[ps]
            if key == 'def_util_on_hit':
                hits = [u for u in uu if u['lane'] == site and a-10000 <= u['time_ms'] <= a+10000]
            elif key == 'def_setup_on_hit':
                hits = [u for u in uu if u['lane'] == site and u['time_ms'] < a-10000
                        and any(on <= a < off for on, off in u['intervals'])]
            elif key == 'att_exec_util':
                hits = [u for u in uu if u['lane'] == site and a-8000 <= u['time_ms'] <= a+10000]
            elif key == 'att_postplant_util':
                hits = [u for u in uu if u['time_ms'] >= plant]
            elif key == 'att_util_live':
                hits = [u for u in uu if u['time_ms'] >= r['buy_end_ms']]
            elif key == 'att_entry_first2':
                hits = [entries[ps]] if orders.get(ps, 99) <= 2 else []
            else:
                deadline = min(a+15000, plant if plant is not None else a+15000)
                hits = [t for t, ln in samples[ps] if ln == site and a < t <= deadline and t < r['end_ms']]
            tag = (anchor['plant_site'] if key == 'att_postplant_util' else None if key == 'att_util_live'
                   else site + ' rush' if key == 'def_util_on_hit' and anchor['exec_class'] == 'rush' else site)
            result.append((label(ps), key, rn, bool(hits), r['winning_team'] == player['team'], tag, at))
            if key in ('def_setup_on_hit', 'def_util_on_hit', 'att_exec_util', 'att_entry_first2'):
                hand.append({'player': label(ps), 'key': key, 'hit': bool(hits), 'anchor_ms': at,
                             'evidence': hits, 'entry_ms': entries.get(ps), 'entry_order': orders.get(ps)})
    expected = con.execute("""SELECT p.team||' '||p.agent_en,f.key,f.round_number,f.hit,f.won,f.tag,f.anchor_ms
        FROM player_fact_rounds f JOIN players p USING(player_state) WHERE round_number=?""", [rn]).fetchall()
    assert sorted(result) == sorted(expected), f'{export.name} round {rn+1}: raw hit/denominator mismatch'
    # The earlier two swarms are explicitly absent at the real execute as well as the barrier.
    removed = [u for uu in utility.values() for u in uu if u['class_name'] ==
               'Projectile_Killjoy_4_RemoteBees_MultiDetonate_C' and u['time_ms'] in (22902,25450)]
    return {'replay': export.name, 'game_round': rn+1, 'flags_matched': len(result),
            'raw_counted_entities': len(eligible), 'entry_order': {label(ps): orders[ps] for ps in orders},
            'removed_traps': removed, 'hand_evidence': hand}
