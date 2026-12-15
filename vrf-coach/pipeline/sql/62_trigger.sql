-- Trigger discipline detectors (docs/DETECTORS.md section 2).

-- First bullet of every burst that had a target, with the shooter's movement around it.
-- moving: horizontal speed > 150 cm/s or airborne (abs(vel_z) > 1 cm/s).
-- decel: moving, and 50 ms earlier the speed was >= 50 cm/s higher (fired while still stopping).
CREATE OR REPLACE TABLE trigger_first_shots AS
WITH f AS (
    SELECT s.shot_id, s.time_ms, s.round_number, s.player_state, s.weapon_en, s.weapon_category,
           s.speed_h, s.vel_z, s.enemy_hits > 0 AS hit, t.target, t.target_dist_m
    FROM shot_events s JOIN shot_target t USING (shot_id)
    WHERE s.phase = 'live' AND s.geo_ok AND s.burst_index = 1 AND t.target IS NOT NULL
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT player_state AS ps, time_ms - 50 AS t FROM f) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), p AS (
    SELECT f.*, m.speed_h AS speed_50
    FROM f ASOF JOIN __mv m ON m.player_state = f.player_state AND f.time_ms - 50 >= m.time_ms
), fast AS (
    SELECT player_state, time_ms FROM player_movement WHERE speed_h > 150
), w AS (  -- settle time: the latest fast sample in [t - 500, t] = the latest fast sample at or before t, if >= t - 500
    SELECT p.shot_id, p.player_state,
           CASE WHEN x.time_ms >= p.time_ms - 500 THEN x.time_ms END AS last_fast_ms
    FROM p ASOF LEFT JOIN fast x ON x.player_state = p.player_state AND p.time_ms >= x.time_ms
), n AS (  -- the first sample after it; settle_ms counts it only if it is <= t (= min(time_ms) over (last_fast, t])
    SELECT w.shot_id, m.time_ms AS next_ms
    FROM w ASOF JOIN player_movement m ON m.player_state = w.player_state AND w.last_fast_ms < m.time_ms
)
SELECT p.*,
       p.speed_h > 150 OR abs(p.vel_z) > 1 AS moving,
       abs(p.vel_z) > 1 AS airborne,
       (p.speed_h > 150 OR abs(p.vel_z) > 1) AND p.speed_50 - p.speed_h >= 50 AS decel,
       CASE WHEN p.speed_h <= 150 AND abs(p.vel_z) <= 1 AND w.last_fast_ms IS NOT NULL
            THEN p.time_ms - CASE WHEN n.next_ms <= p.time_ms THEN n.next_ms END
       END AS settle_ms
FROM p LEFT JOIN w USING (shot_id) LEFT JOIN n USING (shot_id);

-- Sprays of automatic weapons at a target at least 10 m away. Useful length by distance at the
-- first bullet: 5 bullets at 10-20 m, 3 bullets from 20 m (DETECTORS.md G2.3).
CREATE OR REPLACE TABLE trigger_sprays AS
SELECT s.burst_id, s.shot_id AS first_shot_id, s.time_ms, s.round_number, s.player_state, s.weapon_en,
       s.weapon_category, s.burst_len, t.target, t.target_dist_m,
       CASE WHEN t.target_dist_m < 20 THEN 5 ELSE 3 END AS useful_len,
       greatest(0, s.burst_len - CASE WHEN t.target_dist_m < 20 THEN 5 ELSE 3 END) AS excess_bullets
FROM shot_events s JOIN shot_target t USING (shot_id)
WHERE s.phase = 'live' AND s.burst_index = 1 AND s.fire_mode = 'auto'
  AND s.weapon_category IN ('rifle', 'smg', 'sidearm') AND t.target IS NOT NULL AND t.target_dist_m >= 10;

INSERT INTO detector_metrics
SELECT player_state, 'trigger', 'trigger.moving_first_shot_pct.' || weapon_category,
       100.0 * count(*) FILTER (WHERE moving) / count(*), count(*), 20, 'lower'
FROM trigger_first_shots WHERE weapon_category IN ('rifle', 'sniper_rifle', 'sidearm') GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.decel_first_shot_pct.' || weapon_category,
       100.0 * count(*) FILTER (WHERE decel) / count(*), count(*), 20, 'lower'
FROM trigger_first_shots WHERE weapon_category IN ('rifle', 'sniper_rifle', 'sidearm') GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.still_hit_pct.rifle',
       100.0 * count(*) FILTER (WHERE hit) / count(*), count(*), 15, 'none'
FROM trigger_first_shots WHERE weapon_category = 'rifle' AND NOT moving GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.moving_hit_pct.rifle',
       100.0 * count(*) FILTER (WHERE hit) / count(*), count(*), 10, 'none'
FROM trigger_first_shots WHERE weapon_category = 'rifle' AND moving GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.settle_ms', median(settle_ms), count(settle_ms), 15, 'none'
FROM trigger_first_shots WHERE settle_ms IS NOT NULL GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.long_spray_pct',
       100.0 * count(*) FILTER (WHERE excess_bullets > 0) / count(*), count(*), 10, 'lower'
FROM trigger_sprays GROUP BY ALL
UNION ALL
SELECT player_state, 'trigger', 'trigger.excess_bullet_pct',
       100.0 * sum(excess_bullets) / sum(burst_len), sum(burst_len)::INTEGER, 50, 'lower'
FROM trigger_sprays GROUP BY ALL;

INSERT INTO detector_events
SELECT 'trigger', CASE WHEN decel THEN 'early_shot_while_stopping' ELSE 'moving_shot' END,
       player_state, round_number, time_ms, target, true, speed_h
FROM trigger_first_shots WHERE moving AND weapon_category IN ('rifle', 'sniper_rifle', 'sidearm')
UNION ALL
SELECT 'trigger', 'long_spray', player_state, round_number, time_ms, target, true, burst_len
FROM trigger_sprays WHERE excess_bullets > 0;
