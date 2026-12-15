"""Run the eight P4-4a checks; evidence stays outside the repository.

--write-golden writes only the six redacted output tables after every check has
passed. No old golden is modified. Run preflight.py first for the stop gates.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import csv
import json
import os
from pathlib import Path
from statistics import median

from checks import KEYS, ROOT, independent_round, run, snapshot
from preflight import trial_numbers

EXPORTS = Path(os.environ.get('VRF_COACH_EXPORTS', Path.home() / '.vrf-coach/exports'))
SELECTED = {'03a473ff': [0, 1, 19], 'bb7cd1af': [0, 25]}


def trial(con):
    old = trial_numbers()
    result = {'original': old, 'final': {}, 'changes': []}
    for key in ('def_util_on_hit', 'att_postplant_util'):
        fact = con.execute("""SELECT f.n,f.of_n FROM player_facts f JOIN players p USING(player_state)
            WHERE p.team='Blue' AND p.agent_en='Killjoy' AND f.key=?""", [key]).fetchone()
        rr = run.rows(con, f"""SELECT f.round_number+1 AS game_round,f.hit,f.anchor_ms
            FROM player_fact_rounds f JOIN players p USING(player_state)
            WHERE p.team='Blue' AND p.agent_en='Killjoy' AND f.key='{key}' ORDER BY 1""")
        result['final'][key] = {'n': fact[0], 'of_n': fact[1], 'rounds': rr}
        anchor = 'plant_ms' if key == 'att_postplant_util' else 'exec_ms'
        team = 'Blue' if key == 'att_postplant_util' else 'Red'
        previous = run.rows(con, f"SELECT round_number+1 AS game_round,{anchor} AS anchor_ms FROM round_tactics WHERE team='{team}' AND side='attack' AND {anchor} IS NOT NULL ORDER BY 1")
        final_rounds = {x['game_round']: x for x in rr}
        old_hits = set(old[key]['game_rounds'])
        for row in previous:
            rn = row['game_round']
            new = final_rounds.get(rn)
            if new is None or new['hit'] != (rn in old_hits):
                result['changes'].append({'key': key, 'game_round': rn, 'anchor_ms': row['anchor_ms'],
                    'old_hit': rn in old_hits, 'new_hit': None if new is None else new['hit'],
                    'reason': 'not alive at anchor' if new is None else 'entity window/end boundary',
                    'death_ms': con.execute("""SELECT min(k.time_ms) FROM kills k JOIN players p ON p.player_state=k.victim_player_state
                        WHERE k.round_number=? AND p.team='Blue' AND p.agent_en='Killjoy'""", [rn-1]).fetchone()[0]})
    for agent in ('Phoenix','Omen','Sova','Killjoy','Sage'):
        n, of_n = con.execute("""SELECT t.n,t.of_n FROM team_exec_util t JOIN players p USING(player_state)
            WHERE p.team='Blue' AND p.agent_en=?""", [agent]).fetchone()
        hits = [r[0] for r in con.execute("""SELECT c.round_number+1 FROM pf_context c JOIN players p USING(player_state)
            WHERE c.side='attack' AND p.team='Blue' AND p.agent_en=? AND c.exec_ms IS NOT NULL
              AND EXISTS (SELECT 1 FROM pf_effect_source u WHERE u.round_number=c.round_number
                  AND u.player_state=c.player_state AND pf_counted(u.kind)
                  AND u.time_ms BETWEEN c.exec_ms-10000 AND c.exec_ms+10000) ORDER BY 1""", [agent]).fetchall()]
        result['final']['team_exec_util '+agent] = {'n': n, 'of_n': of_n, 'game_rounds': hits}
        before = old['team_exec_util'][agent]['game_rounds']
        for rn in sorted(set(before) ^ set(hits)):
            result['changes'].append({'key': 'team_exec_util '+agent, 'game_round': rn,
                'old_hit': rn in before, 'new_hit': rn in hits, 'reason': 'entity window/end boundary'})
    return result


def sensitivity(con, width):
    # Only the 10-second components change. The attack lead stays 8 s, rotation
    # stays 15 s, and denominators, exact entry and plant/live intervals stay fixed.
    flips = {key: 0 for key in KEYS}
    for key in ('def_util_on_hit', 'def_setup_on_hit', 'att_exec_util'):
        if key == 'def_setup_on_hit':
            condition = f'''u.time_ms<c.exec_ms-{width} AND EXISTS (
                SELECT 1 FROM replay_utility_active a WHERE a.round_number=u.round_number
                  AND a.util_seq=u.util_seq AND a.on_t<=c.exec_ms AND c.exec_ms<a.off_t)'''
        else:
            lead = 8000 if key == 'att_exec_util' else width
            condition = f'u.time_ms BETWEEN c.exec_ms-{lead} AND c.exec_ms+{width}'
        flips[key] = con.execute(f"""SELECT count(*) FROM player_fact_rounds f
            JOIN pf_context c USING(round_number,player_state)
            WHERE f.key=? AND f.hit IS DISTINCT FROM EXISTS (
              SELECT 1 FROM pf_effect_source u WHERE u.round_number=c.round_number
                AND u.player_state=c.player_state AND pf_counted(u.kind) AND u.lane=c.exec_site
                AND {condition})""", [key]).fetchone()[0]
    flips['team_exec_util'] = con.execute(f"""SELECT count(*) FROM pf_context c
        WHERE c.side='attack' AND c.exec_ms IS NOT NULL AND
          EXISTS (SELECT 1 FROM pf_effect_source u WHERE u.round_number=c.round_number
            AND u.player_state=c.player_state AND pf_counted(u.kind)
            AND u.time_ms BETWEEN c.exec_ms-10000 AND c.exec_ms+10000)
          IS DISTINCT FROM
          EXISTS (SELECT 1 FROM pf_effect_source u WHERE u.round_number=c.round_number
            AND u.player_state=c.player_state AND pf_counted(u.kind)
            AND u.time_ms BETWEEN c.exec_ms-{width} AND c.exec_ms+{width})""").fetchone()[0]
    return flips


def audit(write_golden=False):
    report = {'trial': None, 'independent': [], 'lifetimes': [], 'gaps': {}, 'ultimates': {},
              'distribution': {}, 'sensitivity': {6000: defaultdict(int), 15000: defaultdict(int)}}
    gaps, examples, ults, facts, snapshots = defaultdict(list), {}, defaultdict(list), defaultdict(list), {}
    for row in csv.DictReader((run.REF_DIR/'utility_classes.csv').read_text().splitlines()):
        gaps[row['class_name']]
    files = sorted((ROOT/'tests/golden/tactics').glob('*.json'))
    assert len(files) == 13
    for f in files:
        export = EXPORTS/f.stem
        con = run.run_sql(export, only_prefixes={'81'})
        try:
            # New facts must preserve the stated gates, including maps/anchors.
            n, nulls = con.sql('SELECT count(*),count(*) FILTER(WHERE lane IS NULL) FROM pf_effect_source WHERE pf_counted(kind)').fetchone()
            assert nulls <= .05*n, 'STOP: eligible lane coverage'
            assert con.sql("""SELECT count(*) FROM round_tactics WHERE
                (side='attack' AND exec_class<>'none' AND exec_ms IS NULL)
                OR (exec_site IS NOT NULL AND exec_ms IS NULL)
                OR (plant_site IS NOT NULL AND plant_ms IS NULL)""").fetchone()[0] == 0, 'STOP: missing anchor'
            for rn in SELECTED.get(f.stem, []):
                report['independent'].append(independent_round(con, export, rn))
            if f.stem == 'bb7cd1af':
                report['trial'] = trial(con)
            for row in run.rows(con, """WITH gaps AS (
                SELECT u.round_number,p.team||' '||p.agent_en AS player,u.class_name,u.time_ms,
                  lag(u.time_ms) OVER(PARTITION BY u.round_number,u.player_state,u.class_name ORDER BY u.time_ms,u.util_seq) AS previous_ms
                FROM pf_effect_source u JOIN players p USING(player_state))
                SELECT *,time_ms-previous_ms AS gap_ms FROM gaps WHERE previous_ms IS NOT NULL ORDER BY class_name,round_number,time_ms"""):
                cls = row['class_name']
                gaps[cls].append(row['gap_ms'])
                if 300 <= row['gap_ms'] <= 3000 and cls not in examples:
                    examples[cls] = dict(replay=f.stem, **row)
            for row in run.rows(con, """SELECT p.agent_en,u.round_number+1 AS game_round,u.time_ms,
                EXISTS (SELECT 1 FROM player_utility_effects e WHERE e.player_state=u.player_state
                  AND e.ult AND e.time_ms BETWEEN u.time_ms-2000 AND u.time_ms+2000) AS matched,
                (SELECT arg_min(e.time_ms-u.time_ms,abs(e.time_ms-u.time_ms))
                 FROM tactic_utility e WHERE e.player_state=u.player_state AND e.ult
                   AND e.round_number=u.round_number) AS nearest_raw_delta_ms,
                (SELECT arg_min(e.time_ms-u.time_ms,abs(e.time_ms-u.time_ms))
                 FROM player_utility_effects e WHERE e.player_state=u.player_state AND e.ult
                   AND e.round_number=u.round_number) AS nearest_eligible_delta_ms
                FROM player_ult_casts u JOIN players p USING(player_state) ORDER BY agent_en,time_ms"""):
                ults[row.pop('agent_en')].append(dict(replay=f.stem, **row))
            excluded, after_t1 = con.sql("""SELECT count(*),count(*) FILTER(WHERE u.time_ms>=r.end_ms+3000)
                FROM tactic_utility u JOIN rounds r USING(round_number) WHERE u.time_ms>=r.end_ms""").fetchone()
            setup = con.sql("""WITH evidence AS (
                SELECT f.player_state,f.round_number,bool_or(u.end_t=r.end_ms+3000) AS any_capped,
                    bool_and(u.end_t=r.end_ms+3000) AS only_capped
                FROM player_fact_rounds f JOIN pf_effect_source u USING(round_number,player_state)
                JOIN rounds r USING(round_number) JOIN pf_context c USING(round_number,player_state)
                JOIN replay_utility_active a USING(round_number,util_seq)
                WHERE f.key='def_setup_on_hit' AND f.hit AND pf_counted(u.kind) AND u.lane=c.exec_site
                  AND u.time_ms<f.anchor_ms-10000 AND a.on_t<=f.anchor_ms AND f.anchor_ms<a.off_t GROUP BY 1,2)
                SELECT count(*),count(*) FILTER(WHERE any_capped),count(*) FILTER(WHERE only_capped) FROM evidence""").fetchone()
            report['lifetimes'].append({'replay': f.stem, 'eligible_entities': con.sql('SELECT count(*) FROM player_utility_effects').fetchone()[0],
                'counted_entities': n, 'excluded': excluded, 'after_t1': after_t1,
                'setup_hits': setup[0], 'with_capped': setup[1], 'only_capped': setup[2]})
            for row in run.rows(con, 'SELECT key,n,of_n FROM player_facts'):
                facts[row['key']].append(row)
            for width in (6000,15000):
                for key, value in sensitivity(con, width).items():
                    report['sensitivity'][width][key] += value
            snapshots[f.stem] = snapshot(con)
            print(f'{f.stem}: facts and checks passed', flush=True)
        finally:
            con.close()
    for cls, values in sorted(gaps.items()):
        report['gaps'][cls] = {'pairs': len(values), 'min_ms': min(values) if values else None,
            'median_ms': median(values) if values else None, 'max_ms': max(values) if values else None,
            'under_300': sum(v<300 for v in values), 'from_300_to_1000': sum(300<=v<=1000 for v in values),
            'over_1000_to_3000': sum(1000<v<=3000 for v in values), 'over_3000': sum(v>3000 for v in values),
            'example': examples.get(cls)}
    for agent, rows in sorted(ults.items()):
        report['ultimates'][agent] = {'events': len(rows), 'matched': sum(r['matched'] for r in rows),
                                     'unmatched': [r for r in rows if not r['matched']]}
    for key, rows in sorted(facts.items()):
        assert len(rows) == 130
        denom = [r['of_n'] for r in rows]
        rates = [r['n']/r['of_n'] for r in rows if r['of_n']]
        thin = sum(n<4 for n in denom)
        high = sum(rate>.9 for rate in rates)
        report['distribution'][key] = {'of_n': [min(denom),median(denom),max(denom)],
            'under_four': thin, 'under_four_share': thin/130, 'too_thin_to_show': thin>65,
            'rate': [min(rates),median(rates),max(rates)], 'nonzero_denominators': len(rates),
            'over_90pct': high, 'over_90pct_share': high/len(rates),
            'does_not_tell_players_apart': high>len(rates)/2}
    if write_golden:
        dest = ROOT/'tests/golden/player_facts'
        dest.mkdir(exist_ok=True)
        for name, doc in snapshots.items():
            (dest/(name+'.json')).write_text(json.dumps(doc,ensure_ascii=False,indent=1)+'\n')
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--write-golden', action='store_true')
    args = parser.parse_args()
    args.out.write_text(json.dumps(audit(args.write_golden), ensure_ascii=False, indent=2)+'\n')
