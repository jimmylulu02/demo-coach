"""P3-2b: 13 replay goldens, raw-data invariants, prototype and unsupported maps.

Generate the new fixtures explicitly: python -B vrf-coach/tests/test_replay.py --write-golden
Run acceptance: python -B -m unittest -v vrf-coach/tests/test_replay.py
"""
import json
import os
import sys
import unittest
from pathlib import Path
from time import perf_counter

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "pipeline"))
import run  # noqa: E402

EXPORTS = Path(os.environ.get("VRF_COACH_EXPORTS", Path.home() / ".vrf-coach/exports"))
GOLDEN = HERE / "golden/replay"
TABLES = ["replay_rounds", "replay_frames", "replay_utility", "replay_utility_active",
          "replay_utility_points", "replay_kills", "replay_shots", "replay_meta"]
EXCLUDED = dict(zip("03a473ff 1a35fead 1c6279a5 1ec8306c 4a1fad2d 56562afd 9cf73d54 b4bb658f bb7cd1af bfd96ba4 ddbfe841 e79d7399 f951cd7b".split(),
                    [6, 2, 4, 2, 2, 2, 0, 0, 1, 2, 1, 0, 1]))


def projection(con, table):
    """Round floating columns in SQL so Python and Rust hash identical JSON rows."""
    desc = con.sql(f"DESCRIBE {table}").fetchall()
    columns = [d[0] for d in desc]
    floats = [d[0] for d in desc if d[1] in ("FLOAT", "DOUBLE")]
    replace = " REPLACE (" + ", ".join(f"round({c}, 4) AS {c}" for c in floats) + ")" if floats else ""
    return columns, f"SELECT *{replace} FROM {table}"


def snapshot(con, full=False):
    out = {"schema": 1, "tables": {}}
    for table in TABLES:
        cols, query = projection(con, table)
        count, digest = con.sql(f"""SELECT count(*), md5(coalesce(string_agg(h, '' ORDER BY h), ''))
            FROM (SELECT md5(to_json(r)::VARCHAR) AS h FROM ({query}) r)""").fetchone()
        per_round = [] if table == "replay_meta" else con.sql(
            f"SELECT round_number, count(*) FROM {table} GROUP BY 1 ORDER BY 1").fetchall()
        out["tables"][table] = {"columns": cols, "count": count, "hash": digest,
                                "per_round": [list(r) for r in per_round]}
    if full:
        out["full_rounds"] = {str(n): {
            t: [list(r) for r in con.sql(
                f"SELECT * FROM ({projection(con, t)[1]}) WHERE round_number = {n} ORDER BY ALL").fetchall()]
            for t in TABLES if t != "replay_meta"} for n in (0, 1)}
    return out


def available(test=None):
    """The 13 reference exports. A test without any of them (a clean checkout, CI) is skipped; some but not all
    present is still an error."""
    files = sorted((HERE / "golden").glob("*.json"))
    present = [p for p in files if (EXPORTS / p.stem / "manifest.json").is_file()]
    if test is not None and not present:
        test.skipTest("needs local replays (the 13 exports in VRF_COACH_EXPORTS)")
    if len(files) != 13 or len(present) != 13:
        raise AssertionError("all 13 reference exports are required; source scripts/env.sh")
    return files


class ReplayTest(unittest.TestCase):
    def zero(self, con, query):
        self.assertEqual(con.sql(query).fetchone()[0], 0, query)

    def invariants(self, con, prefix):
        self.zero(con, """SELECT count(*) FROM replay_frames f WHERE
            (f.u IS NOT NULL AND (NOT f.alive OR NOT EXISTS (SELECT 1 FROM player_alive_spans a
             WHERE a.player_state=f.player_state AND f.t>=a.alive_from AND f.t<a.alive_until)))
            OR f.u NOT BETWEEN -0.1 AND 1.1 OR f.v NOT BETWEEN -0.1 AND 1.1
            OR (f.u IS NULL) <> (f.v IS NULL) OR (f.u IS NULL) <> (f.angle IS NULL)
            OR f.angle NOT BETWEEN 0 AND 360""")
        self.zero(con, """SELECT count(*) FROM replay_frames f JOIN replay_rounds r USING(round_number)
            WHERE f.t<r.t0 OR f.t>r.t1 OR (f.t-r.t0)%r.step_ms<>0""")
        self.zero(con, """SELECT count(*) FROM replay_kills k ASOF JOIN replay_frames f
            ON f.player_state=k.victim AND f.round_number=k.round_number AND f.t>k.t WHERE f.alive""")
        self.zero(con, "SELECT count(*) FROM replay_kills WHERE killer=victim")
        self.zero(con, """SELECT count(*) FROM replay_utility u JOIN replay_rounds r USING(round_number)
            WHERE u.end_t<u.t OR u.t>=r.t1 OR u.end_t>r.t1 OR u.shape IS NULL""")
        self.zero(con, """SELECT count(*) FROM replay_rounds r WHERE
            (SELECT count(*) FROM replay_utility u WHERE u.round_number=r.round_number) <>
            (SELECT count(*) FROM tactic_utility u WHERE u.round_number=r.round_number AND u.time_ms<r.t1)""")
        excluded = con.sql("""SELECT count(*) FROM tactic_utility u JOIN replay_rounds r USING(round_number)
                               WHERE u.time_ms>=r.t1""").fetchone()[0]
        self.assertEqual(excluded, EXCLUDED[prefix])
        self.zero(con, """SELECT count(*) FROM replay_utility_source s LEFT JOIN utility_shapes c USING(class_name)
                          WHERE c.class_name IS NULL""")
        self.zero(con, """SELECT count(*) FROM replay_utility_source WHERE end_t<time_ms OR
            (kind='molly' AND end_t-time_ms>22000) OR
            (kind='smoke' AND class_name<>'Patch_Pandemic_X_Circular_C' AND end_t-time_ms>42000) OR
            (kind='flash' AND end_t-time_ms>CASE WHEN class_name='Projectile_Paprika_Q_RedirectFlash_Underhand_C'
                                               THEN 16400 ELSE 7800 END)""")
        self.zero(con, """SELECT count(*) FROM (SELECT a.*, lag(off_t) OVER
            (PARTITION BY round_number, util_seq ORDER BY on_t,off_t) AS prev
            FROM replay_utility_active a) a LEFT JOIN replay_utility u USING(round_number,util_seq)
            WHERE u.util_seq IS NULL OR on_t<u.t OR off_t>u.end_t OR off_t<on_t OR on_t<prev""")
        self.zero(con, """SELECT count(*) FROM replay_utility_source u WHERE active_field IS NULL AND
            ((SELECT count(*) FROM replay_utility_active a WHERE a.round_number=u.round_number
                AND a.util_seq=u.util_seq)<>1 OR NOT EXISTS
             (SELECT 1 FROM replay_utility_active a WHERE a.round_number=u.round_number AND a.util_seq=u.util_seq
              AND a.on_t=u.time_ms AND a.off_t=u.end_t))""")
        # Independent state-machine interpretation of wire-order writes, including default false.
        for rn, seq, actor, t, end, field in con.sql("""SELECT round_number,util_seq,actor_net_guid,time_ms,end_t,active_field
            FROM replay_utility_source WHERE active_field IS NOT NULL""").fetchall():
            intervals, opened, state = [], None, False
            for at, val in con.execute("SELECT time_ms,value_bool FROM fields WHERE actor_net_guid=? AND field_name=? ORDER BY file_row_number",
                                       [actor, field]).fetchall():
                val = bool(val)
                if val and not state:
                    opened = at
                elif state and not val:
                    if max(opened, t) < min(at, end):
                        intervals.append((max(opened, t), min(at, end)))
                    opened = None
                state = val
            if state and max(opened, t) < end:
                intervals.append((max(opened, t), end))
            actual = con.execute("SELECT on_t,off_t FROM replay_utility_active WHERE round_number=? AND util_seq=? ORDER BY on_t", [rn, seq]).fetchall()
            self.assertEqual(actual, intervals)
        self.zero(con, """SELECT count(*) FROM replay_utility_source s WHERE point_source IS NOT NULL AND
            (SELECT count(*) FROM replay_utility_points p WHERE p.round_number=s.round_number AND p.util_seq=s.util_seq)<2""")
        self.zero(con, """SELECT count(*) FROM (SELECT p.*,lag(t) OVER
            (PARTITION BY round_number,util_seq ORDER BY seq) prev FROM replay_utility_points p) p
            LEFT JOIN replay_utility u USING(round_number,util_seq)
            WHERE p.t<prev OR p.t<u.t OR p.t>u.end_t OR p.u IS NULL OR p.v IS NULL
               OR (p.end_t IS NOT NULL AND (p.end_t<p.t OR p.end_t>u.end_t)) OR u.util_seq IS NULL""")
        self.zero(con, """SELECT count(*) FROM replay_utility_source s JOIN replay_utility u USING(round_number,util_seq)
            WHERE s.ref_shape='line' AND s.point_source IS NULL AND
             ((s.spawn_yaw IS NULL AND u.shape<>'point') OR
              (s.spawn_yaw IS NOT NULL AND (u.shape<>'line' OR u.angle IS NULL OR u.length_m IS NULL)))""")
        # Every Sage point retains its own segment close, not the manager's close.
        self.zero(con, """SELECT count(*) FROM replay_wall_segments s JOIN replay_utility_points p USING(round_number,util_seq,seq)
            WHERE p.end_t IS DISTINCT FROM CASE WHEN s.close_t IS NOT NULL THEN least(s.close_t,s.parent_end) END""")
        return excluded

    def not_revived(self, con, prefix):
        """LIFE-3i (docs/ROUND_REPLAY.md A.2): a span that starts exactly 3,000 ms after a death, with no ultimate of
        the player or a teammate Sage in [death, start] (and no Phoenix / KAY/O own ultimate in the 15 s before), is
        not a revive. Its frames in the death's round are dead with no position; its frames in the next round stay."""
        self.zero(con, """SELECT count(*) FROM replay_not_revived n JOIN replay_frames f
            ON f.round_number=n.round_number AND f.player_state=n.player_state AND f.t>=n.alive_from AND f.t<n.alive_until
            WHERE f.alive OR f.u IS NOT NULL OR f.v IS NOT NULL OR f.angle IS NOT NULL""")
        # every row is a span that starts exactly 3,000 ms after a death of that player in that round
        self.zero(con, """SELECT count(*) FROM replay_not_revived n WHERE NOT EXISTS (SELECT 1 FROM kill_events k
            WHERE k.round_number=n.round_number AND k.victim=n.player_state AND NOT k.post_round
              AND k.time_ms+3000=n.alive_from)""")
        spans, frames = con.sql("""SELECT count(DISTINCT (n.round_number, n.player_state, n.alive_from)), count(f.t)
            FROM replay_not_revived n LEFT JOIN replay_frames f ON f.round_number=n.round_number
             AND f.player_state=n.player_state AND f.t>=n.alive_from AND f.t<n.alive_until""").fetchone()
        if prefix == "bfd96ba4":
            # R4 Blue Sage: the corpse span runs on through round 5, where it is that round's ordinary presence
            nxt = con.sql("""SELECT count(*), count(*) FILTER (WHERE f.alive AND f.u IS NOT NULL)
                FROM replay_not_revived n JOIN players p USING(player_state) JOIN replay_frames f
                ON f.round_number=n.round_number+1 AND f.player_state=n.player_state
                AND f.t>=n.alive_from AND f.t<n.alive_until WHERE n.round_number=3 AND p.agent_en='Sage'""").fetchone()
            self.assertGreater(nxt[0], 0)
            self.assertEqual(nxt[1], nxt[0], "next-round frames of a not-revived span must stay alive and drawn")
        return spans, frames

    def prototype(self, con):
        path = HERE.parent / "research/replay/extract_replay.py"
        # Execute the original extraction unchanged, stopping before any asset/file writes.
        source = path.read_text(encoding="utf-8").split("# walkable-area mask")[0]
        ns = {"__file__": str(path)}
        exec(compile(source, str(path), "exec"), ns)
        alphabet = ns["B64"]
        compared = 0
        try:
            for rn in (0, 1, 12):
                old = ns["out_rounds"][rn]
                positions = con.execute("""SELECT f.t,p.team||' '||p.agent_en,f.u,f.v
                    FROM replay_frames f JOIN players p USING(player_state)
                    WHERE round_number=? AND u IS NOT NULL ORDER BY f.t,p.player_state""", [rn]).fetchall()
                for t, who, u, v in positions:
                    offset = (t-old["t0"])//200*5
                    encoded = old["pos"][who][offset:offset+5]
                    self.assertNotEqual(encoded, "~~~~~")
                    packed = 0
                    for ch in encoded:
                        packed = packed*64+alphabet.index(ch)
                    self.assertLess(abs(u-((packed>>16)&1023)/1023), 0.002)
                    self.assertLess(abs(v-((packed>>6)&1023)/1023), 0.002)
                    compared += 1
                current = con.execute("""SELECT u.t,p.team||' '||p.agent_en,u.kind,u.u,u.v
                    FROM replay_utility u JOIN players p USING(player_state) WHERE round_number=?""", [rn]).fetchall()
                expected = [(u["t"], u["who"], u["kind"], u["u"], u["v"]) for u in old["util"] if u["t"]<old["t1"]]
                self.assertEqual(len(current), len(expected))
                for a, b in zip(sorted(current), sorted(expected)):
                    self.assertEqual(a[:3], b[:3])
                    self.assertLess(abs(a[3]-b[3]), 0.002)
                    self.assertLess(abs(a[4]-b[4]), 0.002)
            self.assertGreater(compared, 5000)
            print(f"Prototype: rounds 0,1,12; {compared} positions within 0.002; utility rows identical", flush=True)
        finally:
            ns["db"].close()

    def test_all_replays(self):
        self.assertEqual(len(list(GOLDEN.glob("*.json"))), 13)
        total = 0
        not_revived = [0, 0]
        for path in available(self):
            with self.subTest(replay=path.stem):
                con = run.run_sql(EXPORTS/path.stem, only_prefixes={"60", "65", "75"})
                try:
                    started = perf_counter()
                    sql = (run.SQL_DIR/"80_replay.sql").read_text(encoding="utf-8").replace("{ref_dir}", run.REF_DIR.as_posix()).replace("{export_dir}", (EXPORTS/path.stem).as_posix())
                    con.execute(sql)
                    elapsed = perf_counter()-started
                    self.assertEqual(snapshot(con, path.stem=="e79d7399"), json.loads((GOLDEN/path.name).read_text(encoding="utf-8")))
                    total += self.invariants(con, path.stem)
                    for i, n in enumerate(self.not_revived(con, path.stem)):
                        not_revived[i] += n
                    print(f"REPLAY {path.stem} SQL={elapsed:.3f}s frames={con.sql('SELECT count(*) FROM replay_frames').fetchone()[0]}", flush=True)
                    if path.stem == "e79d7399":
                        self.assertEqual(con.sql("""SELECT a.on_t,a.off_t FROM replay_utility_active a
                            JOIN replay_utility_source s USING(round_number,util_seq)
                            WHERE s.round_number=0 AND s.active_field IS NOT NULL""").fetchall(), [(62814, 72305)])
                        self.assertEqual(con.sql("""SELECT count(*) FROM replay_utility_active a
                            JOIN replay_utility_source s USING(round_number,util_seq)
                            WHERE s.round_number=1 AND s.active_field IS NOT NULL""").fetchone()[0], 2)
                        self.prototype(con)
                        # A missing minimap transform is independent of tactical callout support.
                        con.execute("UPDATE match SET map_codename='Missing'")
                        con.execute(sql)
                        self.assertFalse(con.sql("SELECT supported FROM replay_meta").fetchone()[0])
                        self.assertEqual(con.sql("SELECT count(*) FROM replay_frames").fetchone()[0], 0)
                        self.zero(con, "SELECT count(*) FROM replay_utility WHERE u IS NOT NULL OR v IS NOT NULL")
                finally:
                    con.close()
        self.assertEqual(total, 23)
        # LIFE-3s report: 23 corpse spans, 626 frames no longer drawn
        self.assertEqual(not_revived, [23, 626])

    def test_active_state_machine_boundaries(self):
        import duckdb
        con = duckdb.connect()
        try:
            con.execute("""CREATE TABLE replay_utility_source AS SELECT * FROM (VALUES
                (0,0,100,500,10,'WallActivated'), (0,1,100,500,11,'WallActivated'),
                (0,2,100,500,12,'WallActivated'), (0,3,100,500,13,'WallActivated'),
                (0,4,100,500,14,NULL), (0,5,100,1400,15,NULL), (0,6,100,500,16,NULL)
                ) u(round_number,util_seq,time_ms,end_t,actor_net_guid,active_field);
                -- P6-0b-fix: a Raze rocket (15) acts from its impact to end_t, nothing in flight; one whose impact
                -- is at or after its end (16) has no interval
                CREATE TABLE utility_impacts AS SELECT * FROM (VALUES (15,400), (16,500)) i(actor_net_guid,impact_ms);
                CREATE TABLE fields AS SELECT * FROM (VALUES
                (10,'WallActivated',50,true,0), (10,'WallActivated',80,true,1),
                (10,'WallActivated',200,false,2), (10,'WallActivated',200,true,3),
                (10,'WallActivated',350,false,4), (10,'WallActivated',450,true,5),
                (11,'WallActivated',600,true,6), (12,'WallActivated',100,false,7)
                ) f(actor_net_guid,field_name,time_ms,value_bool,file_row_number)""")
            text = (run.SQL_DIR/"80_replay.sql").read_text(encoding="utf-8")
            sql = text.split("CREATE OR REPLACE TABLE replay_utility_active AS", 1)[1].split(";", 1)[0]
            con.execute("CREATE TABLE replay_utility_active AS"+sql)
            self.assertEqual(con.sql("SELECT util_seq,on_t,off_t FROM replay_utility_active ORDER BY 1,2").fetchall(),
                             [(0,100,200), (0,200,350), (0,450,500), (4,100,500), (5,400,1400)])
        finally:
            con.close()


def write_golden():
    GOLDEN.mkdir(parents=True, exist_ok=True)
    for path in available():
        con = run.run_sql(EXPORTS/path.stem, only_prefixes={"60", "65", "75", "80"})
        try:
            ReplayTest().invariants(con, path.stem)
            data = snapshot(con, path.stem=="e79d7399")
            (GOLDEN/path.name).write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":"))+"\n", encoding="utf-8")
            print(f"Wrote {path.stem}", flush=True)
        finally:
            con.close()


if __name__ == "__main__":
    if sys.argv[1:] == ["--write-golden"]:
        write_golden()
    else:
        unittest.main()
