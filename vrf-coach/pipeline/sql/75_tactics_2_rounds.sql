-- Tactical round review: executes, formations, rotations and post-plant (docs/TACTICS.md).
-- Needs 75_tactics_1_base and 65_economy (loadout_at_barrier).

-- ---------------------------------------------------------------- execute
-- An attacker is "in site S" when the nearest callout belongs to S (A / B / C) and is a defense-zone cell.
CREATE OR REPLACE TABLE tactic_site_presence AS
SELECT round_number, t_s, player_state, lane AS site
FROM tactic_pos WHERE side = 'attack' AND lane IN ('A', 'B', 'C') AND zone = 'defense';

-- Group entry: the first second t at which at least min(3, alive attackers) different attackers are in site S
-- during [t, t + 10 s]; needs 2+ attackers alive (a lone survivor walking in is not an execute).
CREATE OR REPLACE TABLE tactic_site_entries AS
WITH alive AS (
    SELECT round_number, t_s, count(*) AS n_alive FROM tactic_pos WHERE side = 'attack' GROUP BY ALL
), cand AS (
    SELECT DISTINCT round_number, site, t_s FROM tactic_site_presence
), w AS (
    SELECT c.round_number, c.site, c.t_s, a.n_alive, count(DISTINCT p.player_state) AS n_in
    FROM cand c JOIN alive a USING (round_number, t_s)
    JOIN tactic_site_presence p ON p.round_number = c.round_number AND p.site = c.site
                               AND p.t_s BETWEEN c.t_s AND c.t_s + 10
    GROUP BY ALL
)
SELECT round_number, site, min(t_s) AS t_entry, arg_min(n_in, t_s) AS n_in, arg_min(n_alive, t_s) AS n_alive
FROM w WHERE n_alive >= 2 AND n_in >= least(3, n_alive)
GROUP BY ALL;

-- Execute start = the group entry, pulled back to the first attacker smoke / flash / molly / stun / wall that
-- landed in S's defense zone during the 8 s before it (utility goes in before the players).
CREATE OR REPLACE TABLE tactic_site_executes AS
SELECT e.round_number, e.site, e.t_entry, e.n_in, e.n_alive,
       least(r.buy_end_ms + 1000 * e.t_entry,
             coalesce((SELECT min(u.time_ms) FROM tactic_utility u
                       WHERE u.round_number = e.round_number AND u.side = 'attack' AND u.phase = 'live'
                         AND u.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall')
                         AND u.lane = e.site AND u.zone = 'defense'
                         AND u.t_s BETWEEN e.t_entry - 8 AND e.t_entry), r.buy_end_ms + 1000 * e.t_entry)) AS exec_ms,
       r.buy_end_ms
FROM tactic_site_entries e JOIN rounds r USING (round_number);

-- One row per round: the main execute is the one on the plant site if there is one, else the first.
CREATE OR REPLACE TABLE round_execute AS
WITH x AS (
    SELECT e.*, row_number() OVER (PARTITION BY e.round_number ORDER BY e.exec_ms) AS seq FROM tactic_site_executes e
), main AS (
    SELECT r.round_number,
           coalesce((SELECT x.site FROM x WHERE x.round_number = r.round_number AND x.site = p.plant_site),
                    (SELECT x.site FROM x WHERE x.round_number = r.round_number AND x.seq = 1)) AS exec_site
    FROM rounds r LEFT JOIN round_plants p USING (round_number)
), att_loadout AS (
    SELECT l.round_number, count(*) FILTER (WHERE l.buy_tier = 'pistol') AS n_pistol
    FROM loadout_at_barrier l JOIN players p USING (player_state) JOIN rounds r USING (round_number)
    WHERE p.team = r.attacker_team GROUP BY 1
), first_three_dead AS (  -- third attacker death of the round (non post-round kills)
    SELECT k.round_number, k.time_ms FROM (
        SELECT k.*, row_number() OVER (PARTITION BY k.round_number ORDER BY k.time_ms) AS n
        FROM kill_events k WHERE k.victim_side = 'attacker' AND NOT k.post_round) k
    WHERE k.n = 3
)
SELECT r.round_number, r.attacker_team, r.buy_end_ms, r.end_ms, r.winning_role, r.result,
       p.plant_ms, p.plant_site, p.after_round_end,
       m.exec_site, x.exec_ms, x.t_entry, x.n_in AS exec_players,
       floor((x.exec_ms - r.buy_end_ms) / 1000.0) AS exec_s,
       (SELECT x1.site FROM x x1 WHERE x1.round_number = r.round_number AND x1.seq = 1) AS first_exec_site,
       (SELECT x1.exec_ms FROM x x1 WHERE x1.round_number = r.round_number AND x1.seq = 1) AS first_exec_ms,
       CASE WHEN x.exec_ms IS NULL THEN 'none'          -- 13 replays: 162 of 213 executes start within 20 s
            WHEN x.exec_ms - r.buy_end_ms <= 20000 THEN 'rush'
            WHEN x.exec_ms - r.buy_end_ms <= 60000 THEN 'default'
            ELSE 'late' END AS exec_class,
       CASE WHEN x.exec_ms IS NOT NULL THEN NULL
            WHEN p.plant_ms IS NOT NULL THEN 'small_plant'
            WHEN r.round_number NOT IN (0, 12) AND coalesce(l.n_pistol, 0) >= 3 THEN 'eco'
            WHEN d.time_ms IS NOT NULL THEN 'lost_players'
            WHEN r.winning_role = 'attacker' THEN 'won_on_picks'
            ELSE 'no_commit' END AS no_exec_reason
FROM rounds r
LEFT JOIN round_plants p USING (round_number)
LEFT JOIN main m USING (round_number)
LEFT JOIN x ON x.round_number = r.round_number AND x.site = m.exec_site
LEFT JOIN att_loadout l USING (round_number)
LEFT JOIN first_three_dead d USING (round_number);

-- ---------------------------------------------------------------- formations
-- Alive players per lane at fixed seconds after the barrier drop. label = counts in lane order (map_lanes),
-- e.g. '2-1-2'; Mid on three-site maps and the two spawns are counted separately.
CREATE OR REPLACE TABLE tactic_formations AS
WITH chk AS (SELECT unnest([15, 30]) AS t_s), c AS (
    SELECT p.round_number, p.team, p.side, chk.t_s, p.lane, count(*) AS n
    FROM tactic_pos p JOIN chk USING (t_s) GROUP BY ALL
), teams AS (
    SELECT DISTINCT round_number, team, side, t_s FROM c
), grid AS (  -- every labelled lane, 0 when empty
    SELECT t.round_number, t.team, t.t_s, ml.lane, ml.ord, coalesce(c.n, 0) AS n
    FROM teams t CROSS JOIN map_lanes ml
    LEFT JOIN c ON c.round_number = t.round_number AND c.team = t.team AND c.t_s = t.t_s AND c.lane = ml.lane
    WHERE ml.in_label
), lab AS (
    SELECT round_number, team, t_s, string_agg(n::VARCHAR, '-' ORDER BY ord) AS label,
           string_agg(lane, '-' ORDER BY ord) AS label_lanes
    FROM grid GROUP BY ALL
), extra AS (
    SELECT c.round_number, c.team, c.t_s,
           sum(c.n) FILTER (WHERE c.lane = 'Mid' AND NOT coalesce(ml.in_label, false))::INTEGER AS n_mid_extra,
           sum(c.n) FILTER (WHERE c.lane IN ('AttackerSide', 'DefenderSide'))::INTEGER AS n_spawn,
           max(c.lane) FILTER (WHERE c.lane IN ('A', 'B', 'C') AND c.n >= 4) AS stack_lane,
           sum(c.n)::INTEGER AS n_alive
    FROM c LEFT JOIN map_lanes ml USING (lane) GROUP BY ALL
)
SELECT t.round_number, t.team, t.side, t.t_s, lab.label, lab.label_lanes,
       coalesce(e.n_mid_extra, 0) AS n_mid_extra, coalesce(e.n_spawn, 0) AS n_spawn, e.stack_lane, e.n_alive
FROM teams t JOIN lab USING (round_number, team, t_s) JOIN extra e USING (round_number, team, t_s);

-- ---------------------------------------------------------------- defender rotations (used by the fake check)
-- Rotation: a defender's run of 5+ s in one site's defense zone followed by a run of 5+ s in another site's, with the
-- two runs' mean positions 25+ m apart (Lotus / Haven connectors such as B Upper -> A Stairs are 9-20 m moves:
-- 38% of the lane changes on bb7cd1af, none on Fracture).
CREATE OR REPLACE TABLE tactic_def_rotations AS
WITH s AS (
    SELECT round_number, player_state, t_s, t_ms, lane, x, y FROM tactic_pos
    WHERE side = 'defense' AND lane IN ('A', 'B', 'C') AND zone = 'defense'
), g AS (
    SELECT *, t_s - row_number() OVER (PARTITION BY round_number, player_state, lane ORDER BY t_s) AS grp FROM s
), runs AS (
    SELECT round_number, player_state, lane, min(t_s) AS from_s, max(t_s) AS to_s, min(t_ms) AS from_ms,
           avg(x) AS cx, avg(y) AS cy
    FROM g GROUP BY round_number, player_state, lane, grp HAVING max(t_s) - min(t_s) + 1 >= 5
), seq AS (
    SELECT *, lag(lane) OVER w AS prev_lane, lag(to_s) OVER w AS prev_to_s, lag(cx) OVER w AS prev_cx,
           lag(cy) OVER w AS prev_cy
    FROM runs WINDOW w AS (PARTITION BY round_number, player_state ORDER BY from_s)
)
SELECT s.round_number, s.player_state, s.prev_lane AS from_lane, s.lane AS to_lane, s.prev_to_s AS left_s,
       s.from_s AS arrived_s, s.from_ms AS arrived_ms,
       x.plant_ms IS NOT NULL AND s.from_ms > x.plant_ms AS after_plant,
       x.exec_ms IS NOT NULL AND s.from_ms > x.exec_ms AND s.lane = x.exec_site AS to_execute
FROM seq s JOIN round_execute x USING (round_number)
WHERE s.prev_lane IS NOT NULL AND s.prev_lane <> s.lane
  AND sqrt((s.cx - s.prev_cx) ^ 2 + (s.cy - s.prev_cy) ^ 2) >= 2500;

-- ---------------------------------------------------------------- setup before the execute (attack)
-- Fake: before the main execute, on another site, either 2+ attacker smokes / flashes / mollies / stuns / walls
-- landed in its defense zone, or 2+ attackers were in its defense zone within 10 s of each other; and there was no
-- group entry on that site before the execute. The data cannot tell a planned fake from an aborted hit; the report
-- words it as "utility / 2 players on B, no entry". pulled = defender rotations that arrived on the fake site within
-- 15 s after the fake started.
CREATE OR REPLACE TABLE tactic_fakes AS
WITH u AS (
    SELECT x.round_number, x.exec_site, x.exec_ms, u.lane AS fake_site, u.time_ms, u.player_state
    FROM round_execute x JOIN tactic_utility u USING (round_number)
    WHERE x.exec_ms IS NOT NULL AND u.side = 'attack' AND u.phase = 'live'
      AND u.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall') AND u.zone = 'defense'
      AND u.lane IN ('A', 'B', 'C') AND u.lane <> x.exec_site AND u.time_ms < x.exec_ms
), pr AS (
    SELECT x.round_number, x.exec_site, x.exec_ms, p.site AS fake_site, p.t_s,
           r.buy_end_ms + 1000 * p.t_s AS t_ms, p.player_state
    FROM round_execute x JOIN tactic_site_presence p USING (round_number) JOIN rounds r USING (round_number)
    WHERE x.exec_ms IS NOT NULL AND p.site <> x.exec_site AND r.buy_end_ms + 1000 * p.t_s < x.exec_ms
), pw AS (  -- first second with 2+ attackers in the site during the next 10 s
    SELECT a.round_number, a.exec_site, a.exec_ms, a.fake_site, min(a.t_ms) AS fake_ms
    FROM pr a JOIN pr b ON b.round_number = a.round_number AND b.fake_site = a.fake_site
                       AND b.t_s BETWEEN a.t_s AND a.t_s + 10
    GROUP BY a.round_number, a.exec_site, a.exec_ms, a.fake_site, a.t_s
    HAVING count(DISTINCT b.player_state) >= 2
), uf AS (
    SELECT round_number, exec_site, exec_ms, fake_site, min(time_ms) AS fake_ms, count(*) AS n_util,
           count(DISTINCT player_state) AS n_casters
    FROM u GROUP BY ALL HAVING count(*) >= 2
), f AS (
    SELECT round_number, exec_site, exec_ms, fake_site,
           least(min(uf.fake_ms), min(pw.fake_ms)) AS fake_ms,
           coalesce(max(uf.n_util), 0) AS n_util, coalesce(max(uf.n_casters), 0) AS n_casters,
           min(pw.fake_ms) IS NOT NULL AS with_players
    FROM uf FULL JOIN pw USING (round_number, exec_site, exec_ms, fake_site)
    GROUP BY ALL
)
SELECT f.*,
       (SELECT count(*) FROM tactic_def_rotations d WHERE d.round_number = f.round_number AND d.to_lane = f.fake_site
          AND d.arrived_ms BETWEEN f.fake_ms AND f.fake_ms + 15000)::INTEGER AS pulled
FROM f
WHERE NOT EXISTS (SELECT 1 FROM tactic_site_executes e WHERE e.round_number = f.round_number
                    AND e.site = f.fake_site AND e.exec_ms < f.exec_ms);

-- Rotation by the attackers: a group entry on one site, then the main execute on another (attack rotation).
CREATE OR REPLACE TABLE tactic_attack_rotations AS
SELECT x.round_number, e.site AS from_site, x.exec_site AS to_site, e.exec_ms AS from_ms, x.exec_ms AS to_ms
FROM round_execute x JOIN tactic_site_executes e USING (round_number)
WHERE e.site <> x.exec_site AND e.exec_ms < x.exec_ms;

-- Mid control: 2+ attackers in Mid defense-zone cells for 5+ consecutive seconds before the execute.
CREATE OR REPLACE TABLE tactic_mid_control AS
WITH s AS (
    SELECT p.round_number, p.t_s FROM tactic_pos p JOIN round_execute x USING (round_number)
    WHERE p.side = 'attack' AND p.lane = 'Mid' AND p.zone = 'defense'
      AND (x.exec_ms IS NULL OR p.t_ms < x.exec_ms)
    GROUP BY ALL HAVING count(*) >= 2
), runs AS (
    SELECT round_number, t_s, t_s - row_number() OVER (PARTITION BY round_number ORDER BY t_s) AS grp FROM s
)
SELECT round_number, min(t_s) AS from_s, max(t_s) AS to_s
FROM runs GROUP BY round_number, grp HAVING max(t_s) - min(t_s) + 1 >= 5;

-- Lurk: at the execute second, an alive attacker outside the execute site's lane and the attacker spawn whose
-- nearest alive teammate is more than 25 m away. kills_after = his kills later in the round.
CREATE OR REPLACE TABLE tactic_lurks AS
WITH ex_s AS (
    SELECT p.*, x.exec_site, x.exec_ms FROM tactic_pos p JOIN round_execute x USING (round_number)
    WHERE x.exec_ms IS NOT NULL AND p.side = 'attack' AND p.t_s = floor((x.exec_ms - x.buy_end_ms) / 1000.0)
), d AS (
    SELECT a.*, (SELECT min(sqrt((a.x - b.x) ^ 2 + (a.y - b.y) ^ 2 + (a.z - b.z) ^ 2)) / 100 FROM ex_s b
                 WHERE b.round_number = a.round_number AND b.player_state <> a.player_state) AS mate_m
    FROM ex_s a
)
SELECT d.round_number, d.player_state, d.t_ms, d.lane, d.region_en, d.region_zh, d.x, d.y, d.z,
       round(d.mate_m, 1) AS mate_m,
       (SELECT count(*) FROM kill_events k WHERE k.round_number = d.round_number AND k.killer = d.player_state
          AND k.time_ms > d.exec_ms AND NOT k.post_round) AS kills_after
FROM d WHERE d.lane <> d.exec_site AND d.lane <> 'AttackerSide' AND d.mate_m > 25;

-- ---------------------------------------------------------------- defense
-- Forward push: a defender in a cell attackers clearly own early (att_share >= 0.6) during the first 20 s
-- (first second per player). Contested corridors (0.3-0.6) are left out: defenders stand there in most rounds.
CREATE OR REPLACE TABLE tactic_def_pushes AS
SELECT round_number, player_state, min(t_s) AS t_s, arg_min(t_ms, t_s) AS t_ms, arg_min(lane, t_s) AS lane,
       arg_min(region_en, t_s) AS region_en, arg_min(region_zh, t_s) AS region_zh,
       arg_min(x, t_s) AS x, arg_min(y, t_s) AS y, arg_min(z, t_s) AS z
FROM tactic_pos JOIN callout_zones USING (callout_id, lane, zone, region_en, region_zh)
WHERE side = 'defense' AND att_share >= 0.6 AND lane <> 'AttackerSide' AND t_s <= 20
GROUP BY ALL;

-- Post-plant: who was alive at the plant; retake = defender rotations onto the plant site after the plant (the
-- first arrival and how many). "Distance to the spike" is not used: defenders already on site would count.
CREATE OR REPLACE TABLE tactic_post_plant AS
SELECT p.round_number, p.plant_ms, p.plant_site,
       (SELECT count(*) FROM tactic_pos q WHERE q.round_number = p.round_number AND q.side = 'attack'
          AND q.t_ms = (SELECT max(t_ms) FROM tactic_pos z WHERE z.round_number = p.round_number AND z.t_ms <= p.plant_ms)) AS att_alive,
       (SELECT count(*) FROM tactic_pos q WHERE q.round_number = p.round_number AND q.side = 'defense'
          AND q.t_ms = (SELECT max(t_ms) FROM tactic_pos z WHERE z.round_number = p.round_number AND z.t_ms <= p.plant_ms)) AS def_alive,
       (SELECT min(d.arrived_ms) FROM tactic_def_rotations d WHERE d.round_number = p.round_number
          AND d.after_plant AND d.to_lane = p.plant_site) AS retake_first_ms,
       (SELECT count(*) FROM tactic_def_rotations d WHERE d.round_number = p.round_number
          AND d.after_plant AND d.to_lane = p.plant_site)::INTEGER AS retake_arrivals
FROM round_plants p WHERE NOT p.after_round_end;

