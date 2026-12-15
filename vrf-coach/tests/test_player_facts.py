"""P4-4a: all 13 redacted goldens, raw checks, and exact temporal edges.

Generate fixtures only with research/player_facts/audit.py --write-golden.
"""
import json
import os
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent/'research/player_facts'))
from checks import KEYS, ROOT, TABLES, independent_round, run, snapshot  # noqa: E402
from audit import SELECTED  # noqa: E402
import duckdb  # noqa: E402

EXPORTS = Path(os.environ.get('VRF_COACH_EXPORTS', Path.home()/'.vrf-coach/exports'))
SQL = (ROOT/'pipeline/sql/81_player_facts.sql').read_text()


class PlayerFactsTest(unittest.TestCase):
    def test_all_replays(self):
        files = sorted((HERE/'golden/player_facts').glob('*.json'))
        self.assertEqual(len(files), 13)
        if not any((EXPORTS/p.stem/'manifest.json').is_file() for p in files):
            self.skipTest('needs local replays (the 13 exports in VRF_COACH_EXPORTS)')
        for path in files:
            with self.subTest(replay=path.stem):
                export = EXPORTS/path.stem
                self.assertTrue((export/'manifest.json').is_file())
                c = run.run_sql(export, only_prefixes={'81'})
                try:
                    self.assertEqual(snapshot(c), json.loads(path.read_text()))
                    self.assertEqual(c.sql('SELECT count(*) FROM player_facts').fetchone()[0],70)
                    self.assertEqual(c.sql('SELECT count(*) FROM player_fact_checks').fetchone()[0],0)
                    self.assertEqual(c.sql('SELECT count(*) FROM team_exec_util').fetchone()[0],10)
                    self.assertEqual(*c.sql('SELECT (SELECT count(*) FROM player_round_rows),10*count(*) FROM rounds').fetchone())
                    self.assertEqual(c.sql('SELECT count(*) FROM player_facts WHERE n<0 OR n>of_n').fetchone()[0],0)
                    self.assertEqual(c.sql('''SELECT count(*) FROM player_round_rows r WHERE r.death_ms
                        IS DISTINCT FROM (SELECT min(k.time_ms) FROM kills k
                        WHERE k.round_number=r.round_number AND k.victim_player_state=r.player_state)''').fetchone()[0],0)
                    self.assertEqual(c.sql('''SELECT count(*) FROM player_facts f WHERE
                        f.n<>(SELECT count(*) FROM player_fact_rounds r WHERE r.player_state=f.player_state AND r.key=f.key AND r.hit)
                        OR f.of_n<>(SELECT count(*) FROM player_fact_rounds r WHERE r.player_state=f.player_state AND r.key=f.key)''').fetchone()[0],0)
                    self.assertEqual(c.sql('''SELECT count(*) FROM player_fact_rounds GROUP BY player_state,key,round_number
                        HAVING count(*)<>1''').fetchall(),[])
                    self.assertEqual(*c.sql('''SELECT (SELECT count(*) FROM player_utility_effects),count(*)
                        FROM tactic_utility u JOIN rounds r USING(round_number) WHERE u.time_ms<r.end_ms''').fetchone())
                    self.assertEqual(c.sql('''SELECT count(*) FROM player_utility_effects u JOIN rounds r USING(round_number)
                        WHERE u.time_ms>=r.end_ms OR u.end_ms<u.time_ms''').fetchone()[0],0)
                    self.assertEqual(c.sql('''SELECT count(*) FROM player_facts f JOIN players p USING(player_state)
                        WHERE f.reliable IS DISTINCT FROM
                          (p.agent_en<>'Hush' OR f.key IN ('att_entry_first2','def_rotate_to_hit'))''').fetchone()[0],0)
                    self.assertEqual(*c.sql('''SELECT (SELECT count(*) FROM player_ult_casts),count(*)
                        FROM events e JOIN body_owner b ON b.character=e.word0 WHERE e."group"='characterUltimateUsed' ''').fetchone())
                    for rn in SELECTED.get(path.stem,[]):
                        self.assertGreater(independent_round(c,export,rn)['flags_matched'],0)
                    # Execute twice to catch unstable group IDs and output ordering.
                    before = snapshot(c)
                    c.execute(SQL)
                    self.assertEqual(snapshot(c),before)
                finally:
                    c.close()
                print(path.stem+': player facts passed',flush=True)

    def test_runner_order(self):
        names = [p.name[:2] for p in run.sql_files({'81'})]
        self.assertLess(names.index('80'),names.index('81'))
        self.assertTrue({'60','65','75'}.issubset(names))
        self.assertNotIn('81',[p.name[:2] for p in run.sql_files({'60','65','75','80'})])
        # The Rust engine runs every SQL file in plain name order (engine/build.rs).
        everything = [p.name for p in run.sql_files()]
        self.assertEqual(everything, sorted(everything))
        self.assertLess(everything.index('80_replay.sql'),everything.index('81_player_facts.sql'))


class BoundaryTest(unittest.TestCase):
    def setUp(self):
        self.c = duckdb.connect()
        self.c.execute('''
            CREATE TABLE rounds(round_number INTEGER,attacker_team VARCHAR,winning_team VARCHAR,buy_end_ms BIGINT,end_ms BIGINT);
            INSERT INTO rounds VALUES (0,'Blue','Blue',10000,60000);
            CREATE TABLE players(player_state INTEGER,team VARCHAR,agent_en VARCHAR);
            INSERT INTO players VALUES(1,'Blue','Omen'),(2,'Blue','Sova'),(3,'Blue','Killjoy'),(4,'Red','Sage'),(5,'Red','Viper');
            CREATE TABLE round_tactics(round_number INTEGER,side VARCHAR,exec_ms BIGINT,exec_site VARCHAR,exec_class VARCHAR,plant_ms BIGINT,plant_site VARCHAR);
            INSERT INTO round_tactics VALUES(0,'attack',30000,'A','rush',50000,'A');
            CREATE TABLE player_alive_spans(player_state INTEGER,alive_from BIGINT,alive_until BIGINT);
            INSERT INTO player_alive_spans SELECT player_state,0,100000 FROM players;
            CREATE TABLE utility_classes(agent_en VARCHAR,kind VARCHAR);
            INSERT INTO utility_classes SELECT agent_en,'smoke' FROM players;
            CREATE TABLE replay_utility_source(round_number INTEGER,player_state INTEGER,time_ms BIGINT,t_s DOUBLE,end_t BIGINT,
                class_name VARCHAR,kind VARCHAR,ult BOOLEAN,lane VARCHAR,region_en VARCHAR,region_zh VARCHAR,util_seq INTEGER,actor_net_guid INTEGER);
            CREATE TABLE tactic_utility AS SELECT * FROM replay_utility_source;
            CREATE TABLE replay_utility_active(round_number INTEGER,util_seq INTEGER,on_t BIGINT,off_t BIGINT);
            CREATE TABLE events("group" VARCHAR,time1 BIGINT,word0 INTEGER);
            CREATE TABLE body_owner(character INTEGER,player_state INTEGER);
            INSERT INTO body_owner SELECT player_state,player_state FROM players;
            CREATE MACRO round_at(t) AS 0;
            CREATE TABLE player_movement(player_state INTEGER,time_ms BIGINT,pos_x DOUBLE,pos_y DOUBLE);
            INSERT INTO player_movement VALUES(1,31000,1,0),(2,32000,1,0),(3,33000,1,0);
            -- The bucket index 60_detector_base.sql builds for every ASOF lookup on player_movement (PERF-2); a view,
            -- so it follows the UPDATE in test_second_entry_tie_degrades like the real table, rebuilt per run, would.
            CREATE VIEW pm_sec AS SELECT player_state, time_ms // 1000 AS sec FROM player_movement GROUP BY ALL;
            CREATE TABLE callout_zones(callout_id INTEGER,lane VARCHAR,zone VARCHAR);
            INSERT INTO callout_zones VALUES(1,'A','defense'),(2,'B','defense');
            CREATE MACRO nearest_callout(px,py) AS px::INTEGER;
            CREATE TABLE tactic_pos(round_number INTEGER,player_state INTEGER,t_ms BIGINT,lane VARCHAR);
            INSERT INTO tactic_pos VALUES(0,4,30000,'B'),(0,4,45000,'A'),(0,5,30000,'A');
            CREATE TABLE kill_events(round_number INTEGER,victim INTEGER,time_ms BIGINT,victim_x DOUBLE,victim_y DOUBLE);
            CREATE TABLE kills(round_number INTEGER,victim_player_state INTEGER,time_ms BIGINT);
            CREATE TABLE tactic_events(round_number INTEGER,player_state INTEGER,event_type VARCHAR);
        ''')

    def tearDown(self):
        self.c.close()

    def effect(self,t,ps=4,end=63000,on=None,off=None,seq=0,cls='test',kind='smoke',active=True):
        self.c.execute('INSERT INTO replay_utility_source VALUES (0,?,?,?, ?,?,?,false,\'A\',\'Site\',\'Site\',?,?)',
                       [ps,t,(t-10000)/1000,end,cls,kind,seq,seq+100])
        self.c.execute('INSERT INTO tactic_utility SELECT * FROM replay_utility_source WHERE util_seq=?',[seq])
        if active:
            self.c.execute('INSERT INTO replay_utility_active VALUES(0,?,?,?)',[seq,t if on is None else on,end if off is None else off])

    def clear_effects(self):
        for table in ('tactic_utility','replay_utility_source','replay_utility_active'):
            self.c.execute('DELETE FROM '+table)

    def hit(self,key,ps=4):
        return self.c.execute('SELECT hit FROM player_fact_rounds WHERE key=? AND player_state=?',[key,ps]).fetchone()[0]

    def test_window_and_presence_edges(self):
        for t,window,present in [(19999,False,True),(20000,True,False),(40000,True,False),(40001,False,False)]:
            with self.subTest(t=t):
                self.clear_effects()
                self.effect(t)
                self.c.execute(SQL)
                self.assertEqual(self.hit('def_util_on_hit'),window)
                self.assertEqual(self.hit('def_setup_on_hit'),present)
        for on,off,expected in [(30000,30001,True),(19999,30000,False),(30001,63000,False)]:
            self.clear_effects()
            self.effect(19999,on=on,off=off)
            self.c.execute(SQL)
            self.assertEqual(self.hit('def_setup_on_hit'),expected)
        self.clear_effects()
        self.effect(19999,active=False)
        self.c.execute(SQL)
        self.assertFalse(self.hit('def_setup_on_hit'))

    def test_attack_and_round_end_edges(self):
        for t,expected in [(21999,False),(22000,True),(40000,True),(40001,False)]:
            self.clear_effects()
            self.effect(t,ps=1)
            self.c.execute(SQL)
            self.assertEqual(self.hit('att_exec_util',1),expected)
        for t,post,live in [(9999,False,False),(10000,False,True),(49999,False,True),
                            (50000,True,True),(59999,True,True),(60000,False,False),(63001,False,False)]:
            self.clear_effects()
            self.effect(t,ps=1,end=max(t,63000))
            self.c.execute(SQL)
            self.assertEqual(self.hit('att_postplant_util',1),post)
            self.assertEqual(self.hit('att_util_live',1),live)
            self.assertEqual(self.c.sql('SELECT count(*) FROM player_utility_effects').fetchone()[0],int(t<60000))
        self.clear_effects()
        self.effect(55000,ps=1,kind='heal')
        self.c.execute(SQL)
        self.assertFalse(self.hit('att_postplant_util',1))

    def test_rotation_edges(self):
        for plant,t,end,expected in [(50000,30000,60000,False),(50000,45000,60000,True),
                                    (50000,45001,60000,False),(42000,42000,60000,True),
                                    (42000,42001,60000,False),(50000,45000,45000,False)]:
            self.c.execute('UPDATE round_tactics SET plant_ms=?',[plant])
            self.c.execute('UPDATE rounds SET end_ms=?',[end])
            self.c.execute('DELETE FROM tactic_pos WHERE player_state=4 AND lane=\'A\'')
            self.c.execute("INSERT INTO tactic_pos VALUES(0,4,?,'A')",[t])
            # A simultaneous sample would make the starting lane ambiguous;
            # the a==t case must remain outside the hit, with a known B origin.
            if t==30000:
                self.c.execute("DELETE FROM tactic_pos WHERE player_state=4 AND lane='A'")
            self.c.execute(SQL)
            self.assertEqual(self.hit('def_rotate_to_hit'),expected)

    def test_alive_and_entry(self):
        self.c.execute('UPDATE player_alive_spans SET alive_until=30000 WHERE player_state=4')
        self.c.execute('UPDATE player_alive_spans SET alive_until=40000 WHERE player_state=3')
        self.c.execute(SQL)
        self.assertEqual(self.c.sql('SELECT count(*) FROM player_fact_rounds WHERE player_state=4').fetchone()[0],0)
        self.assertEqual(self.c.sql("SELECT player_state FROM player_fact_rounds WHERE key='att_entry_first2' AND hit ORDER BY 1").fetchall(),[(1,),(2,)])
        self.assertEqual(self.c.sql("SELECT count(*) FROM player_fact_rounds WHERE player_state=3 AND key='att_util_live'").fetchone()[0],0)

    def test_second_entry_tie_degrades(self):
        self.c.execute('UPDATE player_movement SET time_ms=32000 WHERE player_state=3')
        self.c.execute(SQL)
        self.assertEqual(self.c.sql("SELECT count(*) FROM player_fact_rounds WHERE key='att_entry_first2'").fetchone()[0],0)
        self.assertEqual(self.c.sql("SELECT check_id,item,status FROM player_fact_checks").fetchall(),
                         [('P4_facts_entry_tie','round 1','known')])
        self.assertEqual(self.c.sql("SELECT sum(of_n) FROM player_facts WHERE key='att_exec_util'").fetchone()[0],3)
        self.assert_final_checks('P4_facts_entry_tie','round 1')

    def test_effect_groups_and_ultimate_only_counts(self):
        for seq,t in enumerate([10000,11000,12001]):
            self.effect(t,ps=1,seq=seq)
        self.c.execute("INSERT INTO events VALUES('characterUltimateUsed',35000,1)")
        self.c.execute(SQL)
        self.assertEqual(self.c.sql('SELECT effect_group FROM player_utility_effects ORDER BY time_ms').fetchall(),[(1,),(1,),(2,)])
        self.assertEqual(self.c.sql('SELECT ult_casts FROM player_round_rows WHERE player_state=1').fetchone()[0],1)
        self.assertEqual(self.c.sql('SELECT count(*) FROM player_ult_casts').fetchone()[0],1)

    def assert_final_checks(self,check_id,item):
        self.c.execute('CREATE TABLE checks(check_id VARCHAR,item VARCHAR,expected VARCHAR,actual VARCHAR,status VARCHAR)')
        # Exercise the actual two-statement integration, preserving existing checks.
        self.c.execute("INSERT INTO checks VALUES ('existing','match','0','0','ok')")
        bridge=(ROOT/'pipeline/sql/90_checks.sql').read_text().split('CREATE TABLE IF NOT EXISTS player_fact_checks',1)[1]
        self.c.execute('CREATE TABLE IF NOT EXISTS player_fact_checks'+bridge)
        self.assertEqual(self.c.sql('SELECT check_id,item,status FROM checks ORDER BY check_id').fetchall(),
                         [(check_id,item,'known'),('existing','match','ok')])
        self.assertEqual(self.c.sql('DESCRIBE checks').fetchall(),self.c.sql('DESCRIBE player_fact_checks').fetchall())

    def test_missing_lifetime_degrades(self):
        self.effect(30000)
        self.c.execute('DELETE FROM replay_utility_source')
        self.c.execute(SQL)
        self.assertEqual(self.c.sql('SELECT count(*) FROM player_facts WHERE player_state=4 AND reliable').fetchone()[0],2)
        self.assertEqual(self.c.sql('SELECT count(*) FROM player_facts WHERE player_state<>4 AND NOT reliable').fetchone()[0],0)
        self.assertEqual(self.c.sql('SELECT check_id,item,status FROM player_fact_checks').fetchall(),
                         [('P4_facts_lifetime','Red Sage','known')])
        self.assert_final_checks('P4_facts_lifetime','Red Sage')
        self.c.execute('UPDATE tactic_utility SET time_ms=60000')
        self.c.execute(SQL)
        self.assertEqual(self.c.sql('SELECT count(*) FROM player_utility_effects').fetchone()[0],0)

    def test_reliability(self):
        self.c.execute("INSERT INTO utility_classes VALUES('Sage','other')")
        self.c.execute("DELETE FROM utility_classes WHERE agent_en='Viper'")
        self.c.execute(SQL)
        for ps in (4,5):
            self.assertEqual(self.c.execute('SELECT count(*) FROM player_facts WHERE player_state=? AND reliable',[ps]).fetchone()[0],2)

    def test_first_death_includes_non_enemy_and_post_round(self):
        self.c.execute('INSERT INTO kills VALUES(0,1,61000),(0,2,33000),(0,2,55000)')
        self.c.execute(SQL)
        self.assertEqual(self.c.sql('SELECT player_state,death_ms,death_lane FROM player_round_rows WHERE player_state<=2 ORDER BY 1').fetchall(),
                         [(1,61000,None),(2,33000,None)])


if __name__ == '__main__':
    unittest.main()
