-- Tactical round review: report tables and V2 timeline (docs/TACTICS.md section 9).
-- Needs 75_tactics_1_base and 75_tactics_2_rounds. Keep the full event and item tie-break orders.

-- ---------------------------------------------------------------- outputs
-- Timeline events for the round table and V2 (minimap). time_ms is global; x / y / z in world cm.
CREATE OR REPLACE TABLE tactic_events AS
WITH ev AS (
    -- every classified utility cast from the barrier drop on, plus defensive setup placed in the buy phase
    SELECT 'utility' AS event_type, u.round_number, u.time_ms, u.team, u.side, u.player_state, u.kind AS detail,
           u.lane, u.region_en, u.region_zh, u.x, u.y, u.z, NULL::DOUBLE AS value, NULL::VARCHAR AS ref
    FROM tactic_utility u WHERE u.phase = 'live' OR (u.phase = 'buy' AND u.side = 'defense')
    UNION ALL
    SELECT 'execute', x.round_number, x.exec_ms, x.attacker_team, 'attack', NULL, x.exec_class, x.exec_site, NULL, NULL,
           NULL, NULL, NULL, x.exec_players, NULL
    FROM round_execute x WHERE x.exec_ms IS NOT NULL
    UNION ALL
    SELECT 'plant', p.round_number, p.plant_ms, r.attacker_team, 'attack', NULL, NULL, p.plant_site, NULL, NULL,
           p.x, p.y, p.z, NULL, NULL
    FROM round_plants p JOIN rounds r USING (round_number)
    UNION ALL
    SELECT 'fake', f.round_number, f.fake_ms, r.attacker_team, 'attack', NULL,
           CASE WHEN f.n_util >= 2 AND f.with_players THEN 'utility_players' WHEN f.with_players THEN 'players'
                ELSE 'utility' END, f.fake_site, NULL, NULL,
           NULL, NULL, NULL, f.pulled, f.exec_site
    FROM tactic_fakes f JOIN rounds r USING (round_number)
    UNION ALL
    SELECT 'attack_rotate', a.round_number, a.to_ms, r.attacker_team, 'attack', NULL, NULL, a.to_site, NULL, NULL,
           NULL, NULL, NULL, NULL, a.from_site
    FROM tactic_attack_rotations a JOIN rounds r USING (round_number)
    UNION ALL
    SELECT 'mid_control', m.round_number, r.buy_end_ms + 1000 * m.from_s, r.attacker_team, 'attack', NULL, NULL, 'Mid',
           NULL, NULL, NULL, NULL, NULL, m.to_s - m.from_s + 1, NULL
    FROM tactic_mid_control m JOIN rounds r USING (round_number)
    UNION ALL
    SELECT 'lurk', l.round_number, l.t_ms, p.team, 'attack', l.player_state, NULL, l.lane, l.region_en, l.region_zh,
           l.x, l.y, l.z, l.mate_m, l.kills_after::VARCHAR
    FROM tactic_lurks l JOIN players p USING (player_state)
    UNION ALL
    SELECT 'kill', k.round_number, k.time_ms, k.killer_team,
           CASE WHEN k.victim_side = 'attacker' THEN 'defense' ELSE 'attack' END, k.killer,
           CASE WHEN k.opening THEN 'opening' END, z.lane, z.region_en, z.region_zh, k.victim_x, k.victim_y, k.victim_z,
           NULL, k.victim::VARCHAR
    FROM kill_events k LEFT JOIN callout_zones z ON z.callout_id = nearest_callout(k.victim_x, k.victim_y)
    WHERE NOT k.post_round
    UNION ALL
    SELECT 'def_rotate', d.round_number, d.arrived_ms, p.team, 'defense', d.player_state,
           CASE WHEN d.after_plant THEN 'after_plant' WHEN d.to_execute THEN 'to_execute' ELSE 'early' END,
           d.to_lane, NULL, NULL, NULL, NULL, NULL, d.arrived_s - d.left_s, d.from_lane
    FROM tactic_def_rotations d JOIN players p USING (player_state)
    UNION ALL
    SELECT 'def_push', d.round_number, d.t_ms, p.team, 'defense', d.player_state, NULL, d.lane, d.region_en, d.region_zh,
           d.x, d.y, d.z, NULL, NULL
    FROM tactic_def_pushes d JOIN players p USING (player_state)
    UNION ALL
    SELECT 'retake', pp.round_number, pp.retake_first_ms, (SELECT DISTINCT team FROM players WHERE team <> r.attacker_team),
           'defense', NULL, NULL, pp.plant_site, NULL, NULL, NULL, NULL, NULL, pp.retake_arrivals, NULL
    FROM tactic_post_plant pp JOIN rounds r USING (round_number) WHERE pp.retake_first_ms IS NOT NULL
)
SELECT row_number() OVER (ORDER BY ev.time_ms, ev.event_type, ev.player_state, ev.detail, ev.lane, ev.region_en,
                          ev.x, ev.y, ev.ref) AS event_id, ev.*,
       (ev.time_ms - r.buy_end_ms) / 1000.0 AS t_s
FROM ev JOIN rounds r USING (round_number);

-- One row per round and team: the table the report shows.
CREATE OR REPLACE TABLE round_tactics AS
WITH teams AS (SELECT DISTINCT team FROM players WHERE team IN ('Red', 'Blue')),
rt AS (
    SELECT r.round_number, t.team, CASE WHEN t.team = r.attacker_team THEN 'attack' ELSE 'defense' END AS side,
           r.buy_end_ms, r.end_ms, r.winning_team = t.team AS won, r.result
    FROM rounds r CROSS JOIN teams t
), score AS (
    SELECT s.round_number + 1 AS round_number, s.red_score, s.blue_score FROM round_scores s
)
SELECT rt.round_number, rt.team, rt.side, rt.won, rt.result,
       CASE rt.team WHEN 'Red' THEN coalesce(sc.red_score, 0) ELSE coalesce(sc.blue_score, 0) END AS score_own,
       CASE rt.team WHEN 'Red' THEN coalesce(sc.blue_score, 0) ELSE coalesce(sc.red_score, 0) END AS score_opp,
       f15.label AS formation_15, f15.label_lanes, f15.n_mid_extra AS mid_extra_15, f15.n_spawn AS spawn_15,
       f15.stack_lane AS stack_15,
       CASE WHEN rt.side = 'attack' THEN x.exec_site END AS exec_site,
       CASE WHEN rt.side = 'attack' THEN x.exec_ms END AS exec_ms,
       CASE WHEN rt.side = 'attack' THEN x.exec_s END AS exec_s,
       CASE WHEN rt.side = 'attack' AND x.exec_ms IS NOT NULL
            THEN round_clock(x.exec_ms - rt.buy_end_ms) END AS exec_clock,
       CASE WHEN rt.side = 'attack' THEN x.exec_class END AS exec_class,
       CASE WHEN rt.side = 'attack' THEN x.exec_players END AS exec_players,
       CASE WHEN rt.side = 'attack' THEN x.no_exec_reason END AS no_exec_reason,
       x.plant_site, x.plant_ms,
       CASE WHEN x.plant_ms IS NOT NULL AND NOT x.after_round_end
            THEN round_clock(x.plant_ms - rt.buy_end_ms) END AS plant_clock,
       CASE WHEN rt.side = 'attack' THEN (SELECT count(*) FROM tactic_utility u WHERE u.round_number = rt.round_number
            AND u.team = rt.team AND u.phase = 'live' AND u.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall', 'recon')
            AND (x.exec_ms IS NULL OR u.time_ms < x.exec_ms)) END AS setup_util,
       CASE WHEN rt.side = 'attack' THEN (SELECT f.fake_site FROM tactic_fakes f WHERE f.round_number = rt.round_number
            ORDER BY f.fake_ms LIMIT 1) END AS fake_site,
       CASE WHEN rt.side = 'attack' THEN (SELECT a.from_site FROM tactic_attack_rotations a
            WHERE a.round_number = rt.round_number ORDER BY a.from_ms LIMIT 1) END AS rotated_from,
       CASE WHEN rt.side = 'attack' THEN EXISTS (SELECT 1 FROM tactic_mid_control m WHERE m.round_number = rt.round_number) END AS mid_control,
       CASE WHEN rt.side = 'attack' THEN (SELECT count(*) FROM tactic_lurks l WHERE l.round_number = rt.round_number)::INTEGER END AS lurkers,
       (SELECT CASE WHEN e.side = rt.side THEN 'kill' ELSE 'death' END FROM tactic_events e
         WHERE e.round_number = rt.round_number AND e.event_type = 'kill' AND e.detail = 'opening') AS opening,
       (SELECT e.lane FROM tactic_events e
         WHERE e.round_number = rt.round_number AND e.event_type = 'kill' AND e.detail = 'opening') AS opening_lane,
       (SELECT e.time_ms FROM tactic_events e
         WHERE e.round_number = rt.round_number AND e.event_type = 'kill' AND e.detail = 'opening') AS opening_ms,
       CASE WHEN rt.side = 'defense' THEN (SELECT count(*) FROM tactic_def_pushes d JOIN players p USING (player_state)
            WHERE d.round_number = rt.round_number AND p.team = rt.team)::INTEGER END AS def_pushes,
       CASE WHEN rt.side = 'defense' THEN (SELECT count(*) FROM tactic_def_rotations d JOIN players p USING (player_state)
            WHERE d.round_number = rt.round_number AND p.team = rt.team AND NOT d.after_plant)::INTEGER END AS rotations_pre_plant,
       CASE WHEN rt.side = 'defense' THEN (SELECT count(*) FROM tactic_def_rotations d JOIN players p USING (player_state)
            WHERE d.round_number = rt.round_number AND p.team = rt.team AND d.after_plant)::INTEGER END AS rotations_post_plant,
       pp.att_alive AS post_plant_att, pp.def_alive AS post_plant_def,
       CASE WHEN rt.side = 'defense' THEN pp.retake_arrivals END AS retake_arrivals,
       CASE WHEN rt.side = 'defense' THEN (pp.retake_first_ms - pp.plant_ms) / 1000.0 END AS retake_first_s
FROM rt
LEFT JOIN score sc USING (round_number)
LEFT JOIN round_execute x USING (round_number)
LEFT JOIN tactic_formations f15 ON f15.round_number = rt.round_number AND f15.team = rt.team AND f15.t_s = 15
LEFT JOIN tactic_post_plant pp USING (round_number);

-- Patterns over the match, per team and side (long format). notable marks rows the report states as a pattern:
-- exec_site: one site in >= 60% of 4+ attack rounds; exec_class: rush or none in >= 60% of 4+ attack rounds;
-- setup_to_site: the same setup (mid control, a fake on a site, own opening kill / death) led to the same site in 3+
-- rounds and >= 60% of the rounds with that setup; formation_15: the most common defense spread in >= 40% of 4+
-- rounds; stack_15: 3+ stacked rounds. Interpretation across rounds ("the default was read") is left to the LLM.
CREATE OR REPLACE TABLE tactic_patterns AS
WITH att AS (
    SELECT * FROM round_tactics WHERE side = 'attack'
), feats AS (
    SELECT team, round_number, 'opening_' || opening AS feature, exec_site, won FROM att  -- opening before the execute
    WHERE opening IS NOT NULL AND (exec_ms IS NULL OR opening_ms < exec_ms)
    UNION ALL SELECT team, round_number, 'mid_control', exec_site, won FROM att WHERE mid_control
    UNION ALL SELECT team, round_number, 'fake:' || fake_site, exec_site, won FROM att WHERE fake_site IS NOT NULL
), def AS (SELECT * FROM round_tactics WHERE side = 'defense'), p AS (
    SELECT team, 'attack' AS side, 'exec_site' AS pattern, coalesce(exec_site, 'none') AS key, count(*) AS n,
           sum(count(*)) OVER (PARTITION BY team) AS of_n, count(*) FILTER (WHERE won) AS won
    FROM att GROUP BY team, coalesce(exec_site, 'none')
    UNION ALL
    SELECT team, 'attack', 'exec_class', exec_class, count(*), sum(count(*)) OVER (PARTITION BY team),
           count(*) FILTER (WHERE won)
    FROM att GROUP BY team, exec_class
    UNION ALL
    SELECT f.team, 'attack', 'setup_to_site', f.feature || '>' || coalesce(f.exec_site, 'none'), count(*),
           (SELECT count(*) FROM feats g WHERE g.team = f.team AND g.feature = f.feature), count(*) FILTER (WHERE f.won)
    FROM feats f GROUP BY f.team, f.feature, f.exec_site
    UNION ALL
    SELECT team, 'defense', 'formation_15', formation_15, count(*), sum(count(*)) OVER (PARTITION BY team),
           count(*) FILTER (WHERE won)
    FROM def WHERE formation_15 IS NOT NULL GROUP BY team, formation_15
    UNION ALL
    SELECT d.team, 'defense', 'stack_15', d.stack_15, count(*), (SELECT count(*) FROM def q WHERE q.team = d.team),
           count(*) FILTER (WHERE d.won)
    FROM def d WHERE d.stack_15 IS NOT NULL GROUP BY d.team, d.stack_15
    UNION ALL
    SELECT d.team, 'defense', 'post_plant', d.plant_site, count(*), (SELECT count(*) FROM def q WHERE q.team = d.team),
           count(*) FILTER (WHERE d.won)
    FROM def d WHERE d.post_plant_def IS NOT NULL GROUP BY d.team, d.plant_site
)
SELECT p.*,
       CASE p.pattern
            WHEN 'exec_site' THEN p.key <> 'none' AND p.of_n >= 4 AND p.n >= 0.6 * p.of_n
            WHEN 'exec_class' THEN p.key IN ('rush', 'none') AND p.of_n >= 4 AND p.n >= 0.6 * p.of_n
            WHEN 'setup_to_site' THEN NOT p.key LIKE '%>none' AND p.n >= 3 AND p.n >= 0.6 * p.of_n
            WHEN 'formation_15' THEN p.of_n >= 4 AND p.n >= 0.4 * p.of_n
                 AND p.n = max(p.n) OVER (PARTITION BY p.team, p.pattern)
            WHEN 'stack_15' THEN p.n >= 3
            ELSE false END AS notable
FROM p;

-- What the setup cell of the round table shows (TACTICS.md 10.1), in time order, so the text is a pure template
-- fill. Per round and team: up to 4 utility groups (same player, kind and lane merged, n = casts; attack: before
-- the main execute; defense: buy phase and the first 20 s; one group = same player, kind and lane, region = the
-- first cast's), plus fake, mid control, lurk (attack), the opening
-- kill / death when it came before the execute (both teams), and a forward push by a defender who took part in it.
CREATE OR REPLACE TABLE round_setup_items AS
WITH x AS (SELECT * FROM round_execute),
util AS (
    SELECT u.round_number, u.team, u.side, u.player_state, u.kind, u.lane, arg_min(u.region_en, u.time_ms) AS region_en,
           arg_min(u.region_zh, u.time_ms) AS region_zh, min(u.time_ms) AS time_ms, count(*) AS n
    FROM tactic_utility u JOIN x USING (round_number)
    WHERE (u.side = 'attack' AND u.phase = 'live' AND u.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall', 'recon')
           AND (x.exec_ms IS NULL OR u.time_ms < x.exec_ms))
       OR (u.side = 'defense' AND u.phase IN ('buy', 'live') AND u.time_ms <= x.buy_end_ms + 20000
           AND u.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall', 'recon', 'trap'))
    GROUP BY u.round_number, u.team, u.side, u.player_state, u.kind, u.lane
), util4 AS (
    SELECT * FROM (SELECT *, row_number() OVER (PARTITION BY round_number, team
                                                ORDER BY time_ms, player_state, kind, region_en) AS k FROM util)
    WHERE k <= 4
), op AS (
    SELECT k.round_number, k.time_ms, k.killer, k.victim, k.killer_team, k.victim_team, z.lane, z.region_en, z.region_zh
    FROM kill_events k JOIN x USING (round_number)
    LEFT JOIN callout_zones z ON z.callout_id = nearest_callout(k.victim_x, k.victim_y)
    WHERE k.opening AND NOT k.post_round AND (x.exec_ms IS NULL OR k.time_ms < x.exec_ms)
), items AS (
    SELECT round_number, team, side, 'utility' AS item, time_ms, player_state, kind AS detail, n::INTEGER AS n,
           lane, region_en, region_zh, NULL::VARCHAR AS ref
    FROM util4
    UNION ALL
    SELECT f.round_number, r.attacker_team, 'attack', 'fake', f.fake_ms, NULL,
           CASE WHEN f.n_util >= 2 AND f.with_players THEN 'utility_players' WHEN f.with_players THEN 'players'
                ELSE 'utility' END, f.pulled, f.fake_site, NULL, NULL, f.exec_site
    FROM tactic_fakes f JOIN rounds r USING (round_number)
    UNION ALL
    SELECT m.round_number, r.attacker_team, 'attack', 'mid_control', r.buy_end_ms + 1000 * min(m.from_s), NULL, NULL,
           (arg_min(m.to_s, m.from_s) - min(m.from_s) + 1)::INTEGER, 'Mid', NULL, NULL, NULL
    FROM tactic_mid_control m JOIN rounds r USING (round_number) GROUP BY m.round_number, r.attacker_team, r.buy_end_ms
    UNION ALL
    SELECT l.round_number, p.team, 'attack', 'lurk', l.t_ms, l.player_state, NULL, l.kills_after::INTEGER,
           l.lane, l.region_en, l.region_zh, NULL
    FROM tactic_lurks l JOIN players p USING (player_state)
    UNION ALL
    SELECT o.round_number, o.killer_team, CASE WHEN o.killer_team = r.attacker_team THEN 'attack' ELSE 'defense' END,
           'opening', o.time_ms, o.killer, 'kill', NULL, o.lane, o.region_en, o.region_zh, o.victim::VARCHAR
    FROM op o JOIN rounds r USING (round_number)
    UNION ALL
    SELECT o.round_number, o.victim_team, CASE WHEN o.victim_team = r.attacker_team THEN 'attack' ELSE 'defense' END,
           'opening', o.time_ms, o.victim, 'death', NULL, o.lane, o.region_en, o.region_zh, o.killer::VARCHAR
    FROM op o JOIN rounds r USING (round_number)
    UNION ALL
    SELECT d.round_number, p.team, 'defense', 'push', d.t_ms, d.player_state, NULL, NULL, d.lane, d.region_en,
           d.region_zh, NULL
    FROM tactic_def_pushes d JOIN players p USING (player_state)
    JOIN kill_events k ON k.round_number = d.round_number AND k.opening AND NOT k.post_round
                      AND d.player_state IN (k.killer, k.victim)
)
SELECT row_number() OVER (PARTITION BY round_number, team ORDER BY time_ms, item, player_state, detail, region_en)
           AS item_order, *
FROM items;

-- Maps without callouts still retain utility, kill and plant events, without mapped regions.
-- The report hides tactical review when supported is false.
CREATE OR REPLACE TABLE tactic_meta AS
SELECT map_codename,
       (SELECT count(*) FROM map_callouts) AS n_callouts,
       (SELECT count(*) FROM callout_zones WHERE zone_source = 'ref') AS n_zones_ref,
       (SELECT count(*) FROM callout_zones WHERE zone_source = 'replay') AS n_zones_replay,
       (SELECT count(*) FROM map_callouts) > 0 AS supported
FROM match;
