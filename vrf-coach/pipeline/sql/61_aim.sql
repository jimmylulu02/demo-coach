-- G1 aim metrics and timeline events (docs/DETECTORS.md section 1).

-- Opening shot of every engagement, with the aim picture 300 ms before it.
CREATE OR REPLACE TABLE aim_openings AS
WITH e AS (
    SELECT e.*, s.dir_x, s.dir_y, s.dir_z, s.yaw AS yaw0, s.pitch AS pitch0, s.enemy_hits > 0 AS opening_hit,
           t.target_angle_head AS angle_at_shot, t.target_dist_m AS dist_m
    FROM engagements e
    JOIN shot_events s ON s.shot_id = e.first_shot_id
    JOIN shot_target t ON t.shot_id = e.first_shot_id
    WHERE e.weapon_category <> 'shotgun' AND s.geo_ok
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT player_state AS ps, first_shot_ms - 300 AS t FROM e UNION ALL SELECT target AS ps, first_shot_ms - 300 AS t FROM e) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), a AS (  -- Shooter 300 ms before the opening shot.
    SELECT e.*, m.yaw AS yaw_pre, m.pitch AS pitch_pre, m.pos_x AS ax, m.pos_y AS ay, m.pos_z + eye_dz(m.crouched) AS az,
           e.first_shot_ms - 300 - m.time_ms AS a_lag
    FROM e ASOF JOIN __mv m ON m.player_state = e.player_state AND e.first_shot_ms - 300 >= m.time_ms
), b AS (  -- Target at the same earlier instant.
    SELECT a.*, m.pos_x AS bx, m.pos_y AS by_, m.pos_z + eye_dz(m.crouched) AS bz,
           a.first_shot_ms - 300 - m.time_ms AS b_lag
    FROM a ASOF JOIN __mv m ON m.player_state = a.target AND a.first_shot_ms - 300 >= m.time_ms
), g AS (
    SELECT b.*,
           cos(radians(pitch_pre)) * cos(radians(yaw_pre)) AS vx, cos(radians(pitch_pre)) * sin(radians(yaw_pre)) AS vy,
           sin(radians(pitch_pre)) AS vz
    FROM b WHERE a_lag <= 50 AND b_lag <= 100
)
SELECT engagement_id, round_number, first_shot_ms AS time_ms, player_state, target, weapon_en, weapon_category,
       dist_m, opening_hit, hit_shots > 0 AS any_hit, first_hit_ms, kill_ms IS NOT NULL AS killed,
       view_angle(vx, vy, vz, bx - ax, by_ - ay, bz - az) AS angle_pre,
       pitch_pre - degrees(atan2(bz - az, sqrt((bx - ax) * (bx - ax) + (by_ - ay) * (by_ - ay)))) AS pitch_err_pre,
       view_angle(vx, vy, vz, dir_x, dir_y, dir_z) AS rot_pre,
       angle_at_shot,
       CASE WHEN view_angle(vx, vy, vz, dir_x, dir_y, dir_z) < 2 THEN 'hold'
            WHEN view_angle(vx, vy, vz, dir_x, dir_y, dir_z) < 8 THEN 'micro'
            ELSE 'flick' END AS aim_class,
       CASE WHEN NOT opening_hit AND hit_shots > 0 THEN first_hit_ms - first_shot_ms END AS recovery_ms
FROM g;

-- Headshot counts use all phases; accuracy and first bullets use live shots.
CREATE OR REPLACE TABLE aim_class_stats AS
WITH hs AS (
    SELECT player_state, weapon_category AS cls, sum(head_hits) AS head, sum(head_hits + body_hits + leg_hits) AS hits
    FROM player_weapon_stats WHERE weapon_category IN (SELECT category FROM gun_categories) GROUP BY ALL
), acc AS (
    SELECT player_state, weapon_category AS cls, count(*) AS shots, count(*) FILTER (WHERE enemy_hits > 0) AS hit_shots
    FROM shot_events WHERE phase = 'live' AND object_hits = 0 GROUP BY ALL
), fb AS (
    SELECT s.player_state, s.weapon_category AS cls, count(*) AS bursts, count(*) FILTER (WHERE s.enemy_hits > 0) AS first_hits
    FROM shot_events s JOIN shot_target t USING (shot_id)
    WHERE s.phase = 'live' AND s.burst_index = 1 AND t.target IS NOT NULL GROUP BY ALL
)
SELECT player_state, cls, hs.head, hs.hits, acc.shots, acc.hit_shots, fb.bursts, fb.first_hits
FROM hs FULL JOIN acc USING (player_state, cls) FULL JOIN fb USING (player_state, cls);

INSERT INTO detector_metrics
-- Headshot share of enemy gun hits, matching phase 1 across all phases.
SELECT player_state, 'aim', 'aim.hs_pct', 100.0 * sum(head) / nullif(sum(hits), 0), coalesce(sum(hits), 0), 30, 'higher'
FROM aim_class_stats GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.hs_pct.' || cls, 100.0 * head / nullif(hits, 0), coalesce(hits, 0), 20, 'higher'
FROM aim_class_stats WHERE cls <> 'shotgun'
UNION ALL
SELECT player_state, 'aim', 'aim.accuracy.' || cls, 100.0 * hit_shots / nullif(shots, 0), coalesce(shots, 0), 50, 'higher'
FROM aim_class_stats
UNION ALL
SELECT player_state, 'aim', 'aim.first_bullet_pct.' || cls, 100.0 * first_hits / nullif(bursts, 0), coalesce(bursts, 0), 20, 'higher'
FROM aim_class_stats
UNION ALL
SELECT player_state, 'aim', 'aim.crosshair_angle', median(angle_pre), count(*), 15, 'lower' FROM aim_openings GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.crosshair_pitch_abs', median(abs(pitch_err_pre)), count(*), 15, 'lower' FROM aim_openings GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.crosshair_pitch_bias', median(pitch_err_pre), count(*), 15, 'none' FROM aim_openings GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.flick_share', 100.0 * count(*) FILTER (WHERE aim_class = 'flick') / count(*), count(*), 15, 'none'
FROM aim_openings GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.flick_hit_pct', 100.0 * count(*) FILTER (WHERE opening_hit) / count(*), count(*), 10, 'higher'
FROM aim_openings WHERE aim_class = 'flick' GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.precise_hit_pct', 100.0 * count(*) FILTER (WHERE opening_hit) / count(*), count(*), 15, 'higher'
FROM aim_openings WHERE aim_class IN ('hold', 'micro') GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.recovery_pct', 100.0 * count(*) FILTER (WHERE any_hit) / count(*), count(*), 10, 'higher'
FROM aim_openings WHERE NOT opening_hit GROUP BY player_state
UNION ALL
SELECT player_state, 'aim', 'aim.recovery_ms', median(recovery_ms), count(recovery_ms), 8, 'lower'
FROM aim_openings WHERE recovery_ms IS NOT NULL GROUP BY player_state;

INSERT INTO detector_events
SELECT 'aim', 'crosshair_far_miss', player_state, round_number, time_ms, target, true, angle_pre
FROM aim_openings WHERE NOT opening_hit AND angle_pre >= 10
UNION ALL
SELECT 'aim', 'flick_kill', player_state, round_number, time_ms, target, false, rot_pre
FROM aim_openings WHERE aim_class = 'flick' AND opening_hit AND killed;
