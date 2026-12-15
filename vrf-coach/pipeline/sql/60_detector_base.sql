-- Shared foundations for the phase-2 detectors (docs/DETECTORS.md section 0), built by P2-0.
-- The group files (61_aim, 62_trigger, 63_duels, 64_positioning, 65_economy) read these tables and
-- must not redefine them. Facts behind every constant are in docs/DATA_NOTES.md ("phase 2").

CREATE OR REPLACE TABLE weapon_props AS
SELECT name_en AS weapon_en, fire_mode, cycle_ms::INTEGER AS cycle_ms, buy_tier
FROM read_csv('{ref_dir}/weapon_props.csv', header = true, all_varchar = true);

-- Eye height above movement pos_z: DamageOrigin z - shooter pos_z is 76 standing (98% of gun hits) and
-- 58 with crouch held (65%; the rest is the camera still moving between the two).
CREATE OR REPLACE MACRO eye_dz(crouched) AS CASE WHEN crouched THEN 58.0 ELSE 76.0 END;

-- Angle in degrees between a unit view vector and the vector (dx, dy, dz).
CREATE OR REPLACE MACRO view_angle(vx, vy, vz, dx, dy, dz) AS
    degrees(acos(least(1.0, greatest(-1.0,
        (vx * dx + vy * dy + vz * dz) / nullif(sqrt(dx * dx + dy * dy + dz * dz), 0)))));

-- ---------------------------------------------------------------- player movement
-- bCrouchHeld is on the character pawn and only sent on change (never sent = standing).
CREATE OR REPLACE TABLE crouch_writes AS
SELECT time_ms, player_state, crouched FROM (
    SELECT f.time_ms::BIGINT AS time_ms, bo.player_state, coalesce(f.value_bool, false) AS crouched,
           row_number() OVER (PARTITION BY bo.player_state, f.time_ms ORDER BY f.file_row_number DESC) AS rn
    FROM fields f JOIN body_owner bo ON bo.character = f.actor_net_guid
    WHERE f.field_name = 'bCrouchHeld'
) WHERE rn = 1;

-- One row per player per time_ms (128 Hz; the rare same-ms duplicates keep the last in wire order).
-- Hidden rows (x, z near -50000: Iso's Kill Contract arena) are dropped. pitch is signed (+ = up).
-- crouched = the latest crouch_writes value at or before the row (never written = false). PERF-1: written as an
-- equi-join instead of an ASOF over all ~2.5 M movement rows. crouch_writes holds one row per (player, time_ms), so
-- each write owns the interval [c_from, c_until) up to the player's next write (the last one is open-ended); the
-- intervals of one player are disjoint and cover every time from the first write on. Each interval is listed under
-- every 1 s bucket it touches (capped at the last movement second), so a movement row finds the one interval
-- holding its time inside its own bucket: the same value the ASOF gave; before the first write, no row = false.
CREATE OR REPLACE TABLE player_movement AS
WITH cw AS (
    SELECT player_state, time_ms AS c_from, coalesce(lead(time_ms) OVER (PARTITION BY player_state ORDER BY time_ms), 9223372036854775807) AS c_until, crouched
    FROM crouch_writes
), cb AS (
    SELECT cw.*, unnest(range(c_from // 1000, least((c_until - 1) // 1000, (SELECT max(time_ms) FROM movement) // 1000) + 1)) AS sec
    FROM cw
), m AS (
    SELECT m.time_ms::BIGINT AS time_ms, b.player_state, b.team,
           m.pos_x::DOUBLE AS pos_x, m.pos_y::DOUBLE AS pos_y, m.pos_z::DOUBLE AS pos_z,
           m.yaw::DOUBLE AS yaw,
           (CASE WHEN m.pitch > 180 THEN m.pitch - 360 ELSE m.pitch END)::DOUBLE AS pitch,
           m.vel_x::DOUBLE AS vel_x, m.vel_y::DOUBLE AS vel_y, m.vel_z::DOUBLE AS vel_z,
           row_number() OVER (PARTITION BY b.player_state, m.time_ms ORDER BY m.packet_id DESC, m.timestamp DESC) AS dup
    FROM movement m JOIN body_owner b ON b.character = m.character_net_guid
    WHERE m.pos_x > -40000 AND m.pos_z > -40000
)
SELECT m.time_ms, m.player_state, m.team, m.pos_x, m.pos_y, m.pos_z, m.yaw, m.pitch, m.vel_x, m.vel_y, m.vel_z,
       sqrt(m.vel_x * m.vel_x + m.vel_y * m.vel_y) AS speed_h,
       coalesce(c.crouched, false) AS crouched
FROM (SELECT *, time_ms // 1000 AS sec FROM m WHERE dup = 1) m
LEFT JOIN cb c ON c.player_state = m.player_state AND c.sec = m.sec AND m.time_ms >= c.c_from AND m.time_ms < c.c_until
ORDER BY m.player_state, m.time_ms;

-- The 1 s buckets (time_ms // 1000) that hold movement, per player: the index behind the bucket pre-filters of the
-- ASOF lookups on player_movement (here and in 61, 62, 64, 80, 81). DuckDB otherwise sorts / scans the whole
-- 2.5 M row table for a few hundred probes (PERF-1). Each lookup keeps, per probe (player ps, time t), only the
-- movement rows in two whole buckets: t's own bucket S = t // 1000, and the latest bucket below S that has any
-- movement of ps (an ASOF on pm_sec). This is exact: the answer (latest row of ps with time_ms <= t) is either in S,
-- or, if S has no row <= t, it is the last row before S, which sits in the latest earlier bucket with data
-- (time_ms // 1000 never decreases as time_ms grows, also for times below 0). The kept rows are a subset of
-- player_movement that contains the answer, so the ASOF returns the same row. A lookup must build its probe list
-- (__pk) with the same player and time expressions as its ASOF condition. pm_sec is not retained (compact drops it).
CREATE OR REPLACE TABLE pm_sec AS
SELECT player_state, time_ms // 1000 AS sec FROM player_movement GROUP BY ALL;

-- ---------------------------------------------------------------- alive spans
-- A dead pawn keeps sending movement for ~2.76 s, then stops until the next round's reset.
-- Alive = inside a movement run (no gap > 500 ms) and outside a dead window. A dead window starts
-- 50 ms after characterDeath (the lethal damage RPC lands 6-31 ms after the event) and ends 3 s
-- later, or earlier at the player's own ultimate (Clove revives herself without a movement gap).
-- A Sage revive shows up as movement resuming after the gap.
-- Runs as gaps and islands: a run starts at a row with no predecessor or a gap > 500 ms before it and ends at a row
-- with no successor or a gap > 500 ms after it; the k-th start and the k-th end of a player form run k (PERF-1: the
-- same runs as a running sum + GROUP BY, without the second window pass and the big aggregate).
CREATE OR REPLACE TABLE movement_runs AS
WITH g AS (
    SELECT player_state, time_ms, lag(time_ms) OVER w AS prev, lead(time_ms) OVER w AS next
    FROM player_movement WINDOW w AS (PARTITION BY player_state ORDER BY time_ms)
), s AS (
    SELECT player_state, time_ms AS run_start, row_number() OVER (PARTITION BY player_state ORDER BY time_ms) AS run
    FROM g WHERE prev IS NULL OR time_ms - prev > 500
), e AS (
    SELECT player_state, time_ms + 1 AS run_end, row_number() OVER (PARTITION BY player_state ORDER BY time_ms) AS run
    FROM g WHERE next IS NULL OR next - time_ms > 500
)
SELECT s.player_state, s.run::HUGEINT AS run, s.run_start, e.run_end FROM s JOIN e USING (player_state, run);

CREATE OR REPLACE TABLE dead_windows AS
WITH ults AS (
    SELECT bo.player_state, e.time1::BIGINT AS t FROM events e JOIN body_owner bo ON bo.character = e.word0
    WHERE e."group" = 'characterUltimateUsed'
)
SELECT k.victim_player_state AS player_state, k.time_ms + 50 AS dead_from,
       coalesce((SELECT min(u.t) FROM ults u WHERE u.player_state = k.victim_player_state
                   AND u.t > k.time_ms AND u.t <= k.time_ms + 5000), k.time_ms + 3000) AS dead_until
FROM kills k WHERE k.victim_player_state IS NOT NULL;

-- [alive_from, alive_until), not clipped to rounds (survivors stay alive through the reset).
CREATE OR REPLACE TABLE player_alive_spans AS
WITH b AS (
    SELECT player_state, run_start AS t FROM movement_runs
    UNION SELECT player_state, run_end FROM movement_runs
    UNION SELECT player_state, dead_from FROM dead_windows
    UNION SELECT player_state, dead_until FROM dead_windows
), seg AS (
    SELECT player_state, t AS seg_start, lead(t) OVER (PARTITION BY player_state ORDER BY t) AS seg_end FROM b
), flagged AS (
    SELECT s.player_state, s.seg_start, s.seg_end,
           EXISTS (SELECT 1 FROM movement_runs r WHERE r.player_state = s.player_state
                     AND s.seg_start >= r.run_start AND s.seg_start < r.run_end) AS in_run,
           EXISTS (SELECT 1 FROM dead_windows d WHERE d.player_state = s.player_state
                     AND s.seg_start >= d.dead_from AND s.seg_start < d.dead_until) AS in_dead
    FROM seg s WHERE s.seg_end IS NOT NULL
), alive AS (
    SELECT *, CASE WHEN lag(seg_end) OVER (PARTITION BY player_state ORDER BY seg_start) = seg_start THEN 0 ELSE 1 END AS new_span
    FROM flagged WHERE in_run AND NOT in_dead
), grouped AS (SELECT *, sum(new_span) OVER (PARTITION BY player_state ORDER BY seg_start) AS span FROM alive)
SELECT player_state, min(seg_start) AS alive_from, max(seg_end) AS alive_until FROM grouped GROUP BY player_state, span;

-- ---------------------------------------------------------------- shots
-- Gun shots only (abilities such as Neon's ultimate and Headhunter are left out).
-- phase: 'buy' before the barrier drop, 'live' up to the round-over phase, 'post' after it.
CREATE OR REPLACE TABLE gun_shots AS
SELECT row_number() OVER (ORDER BY s.time_ms, s.file_row_number) AS shot_id,
       s.time_ms, s.round_number, s.player_state, s.team, s.weapon_net_guid, s.weapon_en, s.weapon_category,
       s.rounds_fired,
       CASE WHEN s.time_ms < r.buy_end_ms THEN 'buy' WHEN s.time_ms <= r.end_ms THEN 'live' ELSE 'post' END AS phase
FROM shots s JOIN rounds r USING (round_number)
WHERE s.player_state IS NOT NULL AND s.weapon_category IN (SELECT category FROM gun_categories);

-- Every gun damage invocation by a player, matched to the nearest shot of the same weapon actor
-- (|dt| <= 50 ms; 99.7% land in the same millisecond). Pellets of one shotgun shell share a shot.
CREATE OR REPLACE TABLE gun_hit_shot AS
WITH h AS (
    SELECT d.invocation, d.time_ms, d.damager_player_state, d.damager_team, d.weapon_net_guid,
           d.victim_player_state, d.victim_team, d.region, d.killed, d.wallbang, d.damage_dealt
    FROM damage_events d
    WHERE d.damager_player_state IS NOT NULL AND d.weapon_category IN (SELECT category FROM gun_categories)
      AND d.damage_type IS DISTINCT FROM 'DmgType_FallDamage'
      AND (d.victim_player_state IS NULL OR d.victim_player_state <> d.damager_player_state)
)
SELECT h.invocation, h.time_ms, h.damager_player_state, h.damager_team, h.weapon_net_guid,
       h.victim_player_state, h.victim_team, h.region, h.killed, h.wallbang, h.damage_dealt,
       arg_min(s.shot_id, abs(h.time_ms - s.time_ms) * 2 + CASE WHEN s.time_ms <= h.time_ms THEN 0 ELSE 1 END) AS shot_id
FROM h JOIN gun_shots s ON s.player_state = h.damager_player_state AND s.weapon_net_guid = h.weapon_net_guid
                       AND abs(h.time_ms - s.time_ms) <= 50
GROUP BY ALL;

CREATE OR REPLACE TABLE shot_hits AS
SELECT shot_id,
       count(*) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team) AS enemy_hits,
       count(*) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team AND region = 'head') AS enemy_head_hits,
       count(*) FILTER (WHERE victim_team = damager_team) AS team_hits,
       count(*) FILTER (WHERE victim_player_state IS NULL) AS object_hits,
       arg_min(victim_player_state, invocation) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team) AS hit_victim,
       arg_min(region, invocation) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team) AS hit_region,
       bool_or(killed) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team) AS hit_killed,
       bool_or(wallbang) FILTER (WHERE victim_team IS NOT NULL AND victim_team <> damager_team) AS hit_wallbang
FROM gun_hit_shot GROUP BY 1;

-- One row per gun shot with the shooter's state at that moment (geo_ok: a movement sample at most
-- 50 ms old exists), burst membership and what it hit. A burst is consecutive shots of one weapon
-- actor no more than 1.6 x the weapon's cycle_ms apart.
CREATE OR REPLACE TABLE shot_events AS
WITH __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT player_state AS ps, time_ms AS t FROM gun_shots) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), st AS (
    SELECT s.*, m.time_ms AS m_time_ms,
           m.time_ms IS NOT NULL AND s.time_ms - m.time_ms <= 50 AS geo_ok,
           m.speed_h, m.vel_z, m.crouched, m.yaw, m.pitch,
           m.pos_x AS eye_x, m.pos_y AS eye_y, m.pos_z + eye_dz(m.crouched) AS eye_z,
           cos(radians(m.pitch)) * cos(radians(m.yaw)) AS dir_x,
           cos(radians(m.pitch)) * sin(radians(m.yaw)) AS dir_y,
           sin(radians(m.pitch)) AS dir_z
    FROM gun_shots s ASOF LEFT JOIN __mv m ON m.player_state = s.player_state AND s.time_ms >= m.time_ms
), b AS (
    SELECT st.*, wp.fire_mode, wp.cycle_ms,
           CASE WHEN lag(st.time_ms) OVER w IS NULL OR wp.cycle_ms IS NULL
                  OR st.time_ms - lag(st.time_ms) OVER w > 1.6 * wp.cycle_ms THEN 1 ELSE 0 END AS new_burst
    FROM st LEFT JOIN weapon_props wp USING (weapon_en)
    WINDOW w AS (PARTITION BY st.player_state, st.weapon_net_guid ORDER BY st.time_ms, st.shot_id)
), b2 AS (
    SELECT *, sum(new_burst) OVER (PARTITION BY player_state, weapon_net_guid ORDER BY time_ms, shot_id) AS burst_seq FROM b
)
SELECT b2.shot_id, b2.time_ms, b2.round_number, b2.phase, b2.player_state, b2.team,
       b2.weapon_net_guid, b2.weapon_en, b2.weapon_category, b2.fire_mode, b2.cycle_ms, b2.rounds_fired,
       b2.geo_ok, b2.m_time_ms, b2.speed_h, b2.vel_z, b2.crouched, b2.yaw, b2.pitch,
       b2.eye_x, b2.eye_y, b2.eye_z, b2.dir_x, b2.dir_y, b2.dir_z,
       dense_rank() OVER (ORDER BY b2.player_state, b2.weapon_net_guid, b2.burst_seq) AS burst_id,
       row_number() OVER (PARTITION BY b2.player_state, b2.weapon_net_guid, b2.burst_seq ORDER BY b2.time_ms, b2.shot_id) AS burst_index,
       count(*) OVER (PARTITION BY b2.player_state, b2.weapon_net_guid, b2.burst_seq) AS burst_len,
       coalesce(h.enemy_hits, 0) AS enemy_hits, coalesce(h.enemy_head_hits, 0) AS enemy_head_hits,
       coalesce(h.team_hits, 0) AS team_hits, coalesce(h.object_hits, 0) AS object_hits,
       h.hit_victim, h.hit_region, coalesce(h.hit_killed, false) AS hit_killed,
       coalesce(h.hit_wallbang, false) AS hit_wallbang
FROM b2 LEFT JOIN shot_hits h USING (shot_id);

-- ---------------------------------------------------------------- target inference
-- For every live shot with geometry: each enemy alive at that moment with a movement sample at
-- most 100 ms old. angle_head: view vs the enemy's eye point; angle_body: smallest angle over
-- eye, +45, 0 and -45 cm around pos_z (chest to knees). dist_m: eye to eye.
CREATE OR REPLACE TABLE shot_candidates AS
WITH c AS (
    SELECT s.shot_id, s.time_ms, s.eye_x, s.eye_y, s.eye_z, s.dir_x, s.dir_y, s.dir_z, e.player_state AS enemy
    FROM shot_events s JOIN players e ON e.team <> s.team
    WHERE s.phase = 'live' AND s.geo_ok
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT enemy AS ps, time_ms AS t FROM c) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), p AS (
    SELECT c.*, m.time_ms AS e_time_ms, m.pos_x, m.pos_y, m.pos_z, m.crouched AS e_crouched
    FROM c ASOF JOIN __mv m ON m.player_state = c.enemy AND c.time_ms >= m.time_ms
), alive AS (
    SELECT p.* FROM p
    WHERE p.time_ms - p.e_time_ms <= 100
      AND EXISTS (SELECT 1 FROM player_alive_spans a WHERE a.player_state = p.enemy
                    AND p.time_ms >= a.alive_from AND p.time_ms < a.alive_until)
), pts AS (
    SELECT a.*, unnest([eye_dz(a.e_crouched), 45.0, 0.0, -45.0]) AS dz, unnest([0, 1, 2, 3]) AS part FROM alive a
), ang AS (
    SELECT shot_id, enemy, part,
           sqrt((pos_x - eye_x) * (pos_x - eye_x) + (pos_y - eye_y) * (pos_y - eye_y)
                + (pos_z + dz - eye_z) * (pos_z + dz - eye_z)) AS dist,
           view_angle(dir_x, dir_y, dir_z, pos_x - eye_x, pos_y - eye_y, pos_z + dz - eye_z) AS angle
    FROM pts
)
SELECT shot_id, enemy,
       min(angle) FILTER (WHERE part = 0) AS angle_head,
       min(angle) AS angle_body,
       min(dist) FILTER (WHERE part = 0) / 100.0 AS dist_m
FROM ang GROUP BY shot_id, enemy;

-- The shot's target: the enemy it hit, else the alive enemy nearest the crosshair if within 10 deg
-- (on hit shots the nearest enemy is the real victim 97.8% of the time; 99% of victims sit within
-- 7-10 deg of the crosshair). NULL = no attributable target (spam, utility, nobody near).
CREATE OR REPLACE TABLE shot_target AS
WITH best AS (
    SELECT shot_id, arg_min(enemy, angle_body) AS enemy, min(angle_body) AS angle_body
    FROM shot_candidates GROUP BY shot_id
)
SELECT s.shot_id, s.time_ms, s.round_number, s.player_state, s.phase,
       CASE WHEN s.hit_victim IS NOT NULL THEN s.hit_victim WHEN b.angle_body <= 10 THEN b.enemy END AS target,
       CASE WHEN s.hit_victim IS NOT NULL THEN 'hit' WHEN b.angle_body <= 10 THEN 'aim' END AS target_source,
       c.angle_head AS target_angle_head, c.angle_body AS target_angle_body, c.dist_m AS target_dist_m
FROM shot_events s
LEFT JOIN best b USING (shot_id)
LEFT JOIN shot_candidates c ON c.shot_id = s.shot_id
     AND c.enemy = CASE WHEN s.hit_victim IS NOT NULL THEN s.hit_victim WHEN b.angle_body <= 10 THEN b.enemy END;

-- ---------------------------------------------------------------- engagements
-- Directed: player A shooting at target B. Consecutive live shots of A attributed to B, no gap
-- longer than 1.5 s, inside one round. killed: A's kill of B between the first shot and 0.5 s
-- after the last.
CREATE OR REPLACE TABLE engagements AS
WITH a AS (
    SELECT t.shot_id, t.time_ms, t.round_number, t.player_state, t.target, s.enemy_hits > 0 AS hit,
           CASE WHEN lag(t.time_ms) OVER w IS NULL OR t.time_ms - lag(t.time_ms) OVER w > 1500 THEN 1 ELSE 0 END AS new_eng
    FROM shot_target t JOIN shot_events s USING (shot_id)
    WHERE t.target IS NOT NULL AND t.phase = 'live'
    WINDOW w AS (PARTITION BY t.player_state, t.round_number, t.target ORDER BY t.time_ms, t.shot_id)
), g AS (SELECT *, sum(new_eng) OVER (PARTITION BY player_state, round_number, target ORDER BY time_ms, shot_id) AS k FROM a),
e AS (
    SELECT player_state, target, round_number,
           min(time_ms) AS first_shot_ms, max(time_ms) AS last_shot_ms, count(*) AS shots,
           count(*) FILTER (WHERE hit) AS hit_shots, min(time_ms) FILTER (WHERE hit) AS first_hit_ms,
           arg_min(shot_id, time_ms) AS first_shot_id
    FROM g GROUP BY player_state, target, round_number, k
)
SELECT row_number() OVER (ORDER BY e.first_shot_ms, e.player_state) AS engagement_id, e.*,
       s.weapon_en, s.weapon_category,
       (SELECT min(k.time_ms) FROM kills k WHERE k.killer_player_state = e.player_state AND NOT k.is_void_death
          AND k.victim_player_state = e.target AND k.time_ms BETWEEN e.first_shot_ms - 50 AND e.last_shot_ms + 500) AS kill_ms
FROM e JOIN shot_events s ON s.shot_id = e.first_shot_id;

-- ---------------------------------------------------------------- kills with trade context
-- Enemy kills only (no suicides, no team kills). Trade window 3 s: the refrag rate is well above
-- its baseline for the first 3-4 s after a death (DETECTORS.md G3).
-- No void deaths either (P6-0b-fix): a fall off Abyss is a death and, when credited, the enemy's kill on
-- the scoreboard (kills / player_stats), but no fight: duels, trades, positioning, tactics, team levels and
-- every other reader of kill_events leave it out. Team facts add it back to their death count (82).
CREATE OR REPLACE TABLE kill_events AS
WITH k AS (
    SELECT row_number() OVER (ORDER BY k.time_ms, k.victim_player_state) AS kill_id, k.*
    FROM kills k
    WHERE NOT k.is_suicide AND NOT k.is_team_kill AND NOT k.is_void_death
      AND k.killer_player_state IS NOT NULL AND k.victim_player_state IS NOT NULL
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT victim_player_state AS ps, time_ms AS t FROM k UNION ALL SELECT killer_player_state AS ps, time_ms AS t FROM k) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), blow AS (
    SELECT k.kill_id, arg_min(d.weapon_en, d.time_ms) AS weapon_en,
           arg_min(d.weapon_category, d.time_ms) AS weapon_category, arg_min(d.region, d.time_ms) AS region
    FROM k JOIN damage_events d ON d.victim_player_state = k.victim_player_state AND d.killed
                               AND d.time_ms BETWEEN k.time_ms AND k.time_ms + 100
    GROUP BY k.kill_id
), trade AS (
    SELECT k.kill_id,
           (SELECT min(k2.time_ms) FROM k k2 WHERE k2.round_number = k.round_number
              AND k2.victim_player_state = k.killer_player_state AND k2.killer_team = k.victim_team
              AND k2.time_ms > k.time_ms AND k2.time_ms <= k.time_ms + 3000) AS traded_ms,
           (SELECT min(k2.time_ms) FROM k k2 WHERE k2.round_number = k.round_number
              AND k2.killer_player_state = k.victim_player_state AND k2.victim_team = k.killer_team
              AND k2.time_ms < k.time_ms AND k2.time_ms >= k.time_ms - 3000) AS avenged_ms
    FROM k
), vp AS (
    SELECT k.kill_id, m.pos_x, m.pos_y, m.pos_z, k.time_ms - m.time_ms AS lag_ms
    FROM k ASOF JOIN __mv m ON m.player_state = k.victim_player_state AND k.time_ms >= m.time_ms
), kp AS (
    SELECT k.kill_id, m.pos_x, m.pos_y, m.pos_z, k.time_ms - m.time_ms AS lag_ms
    FROM k ASOF JOIN __mv m ON m.player_state = k.killer_player_state AND k.time_ms >= m.time_ms
), alive AS (  -- who was alive just before the kill (the victim not counted)
    SELECT k.kill_id,
           count(*) FILTER (WHERE p.team = k.victim_team) AS victim_teammates_alive,
           count(*) FILTER (WHERE p.team = k.killer_team) AS killer_team_alive
    FROM k JOIN players p ON p.player_state <> k.victim_player_state
    WHERE EXISTS (SELECT 1 FROM player_alive_spans a WHERE a.player_state = p.player_state
                    AND k.time_ms >= a.alive_from AND k.time_ms < a.alive_until)
    GROUP BY k.kill_id
)
SELECT k.kill_id, k.round_number, k.time_ms, k.time_ms - r.buy_end_ms AS round_time_ms,
       k.killer_player_state AS killer, k.killer_team, k.victim_player_state AS victim, k.victim_team,
       CASE WHEN r.attacker_team = k.victim_team THEN 'attacker' ELSE 'defender' END AS victim_side,
       b.weapon_en, b.weapon_category, coalesce(b.weapon_category IN (SELECT category FROM gun_categories), false) AS gun_kill,
       b.region,
       row_number() OVER (PARTITION BY k.round_number ORDER BY k.time_ms, k.kill_id) = 1 AS opening,
       t.traded_ms IS NOT NULL AS traded, t.traded_ms,
       t.avenged_ms IS NOT NULL AS trade_kill,
       coalesce(al.victim_teammates_alive, 0) AS victim_teammates_alive,
       coalesce(al.killer_team_alive, 0) AS killer_team_alive,
       r.plant_ms IS NOT NULL AND k.time_ms > r.plant_ms AS post_plant,
       k.time_ms > r.end_ms AS post_round,
       CASE WHEN vp.lag_ms <= 100 THEN vp.pos_x END AS victim_x,
       CASE WHEN vp.lag_ms <= 100 THEN vp.pos_y END AS victim_y,
       CASE WHEN vp.lag_ms <= 100 THEN vp.pos_z END AS victim_z,
       CASE WHEN kp.lag_ms <= 100 THEN kp.pos_x END AS killer_x,
       CASE WHEN kp.lag_ms <= 100 THEN kp.pos_y END AS killer_y,
       CASE WHEN kp.lag_ms <= 100 THEN kp.pos_z END AS killer_z
FROM k JOIN rounds r USING (round_number)
LEFT JOIN blow b USING (kill_id)
LEFT JOIN trade t USING (kill_id)
LEFT JOIN vp USING (kill_id)
LEFT JOIN kp USING (kill_id)
LEFT JOIN alive al USING (kill_id);

-- ---------------------------------------------------------------- data-consistency flags
-- view_hit_mismatch: >= 25% of a player's hits (>= 20 with fresh geometry on both sides) land on
-- a victim more than 30 deg from the crosshair, which a hitscan gun cannot do. On the test set
-- only 1ec8306c's Jett (the kill_outlier, 117 of 132 hits, often while looking at the floor).
-- Flagged players get no aim/trigger values and are left out of every peer baseline.
CREATE OR REPLACE TABLE detector_flags AS
WITH h AS (
    SELECT s.shot_id, s.time_ms, s.player_state, s.hit_victim FROM shot_events s
    WHERE s.enemy_hits > 0 AND s.phase = 'live' AND s.geo_ok
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT hit_victim AS ps, time_ms AS t FROM h) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), hv AS (
    SELECT h.*, h.time_ms - m.time_ms AS v_lag
    FROM h ASOF JOIN __mv m ON m.player_state = h.hit_victim AND h.time_ms >= m.time_ms
), agg AS (
    SELECT hv.player_state, count(*) AS geo_hits,
           count(*) FILTER (WHERE c.angle_body IS NULL OR c.angle_body > 30) AS mismatched_hits
    FROM hv LEFT JOIN shot_candidates c ON c.shot_id = hv.shot_id AND c.enemy = hv.hit_victim
    WHERE hv.v_lag <= 100
    GROUP BY hv.player_state
)
SELECT p.player_state, coalesce(a.geo_hits, 0) AS geo_hits, coalesce(a.mismatched_hits, 0) AS mismatched_hits,
       coalesce(a.geo_hits >= 20 AND a.mismatched_hits >= 0.25 * a.geo_hits, false) AS view_hit_mismatch
FROM players p LEFT JOIN agg a USING (player_state);

-- ---------------------------------------------------------------- outputs shared by all groups
-- Each group file INSERTs its per-player numbers and its timeline moments here; 69_detector_compare
-- adds the peer baseline. metric_id is '<group>.<name>[.<weapon class>]'.
CREATE OR REPLACE TABLE detector_metrics (
    player_state BIGINT,
    group_id VARCHAR,      -- aim | trigger | duels | positioning | economy
    metric_id VARCHAR,
    value DOUBLE,          -- NULL when n = 0
    n INTEGER,             -- sample size behind the value (its denominator)
    min_n INTEGER,         -- smallest n at which the value is shown
    better VARCHAR         -- 'higher' | 'lower' | 'none' (context only, never ranked)
);

CREATE OR REPLACE TABLE detector_events (
    group_id VARCHAR,
    event_type VARCHAR,    -- e.g. 'moving_shot', 'untraded_death'; message key in the UI
    player_state BIGINT,
    round_number INTEGER,
    time_ms BIGINT,        -- global replay time; the V2 timeline pins the marker here
    other_player BIGINT,   -- target / killer / victim when there is one
    problem BOOLEAN,       -- true = shown as a mistake, false = context (e.g. a good flick)
    value DOUBLE           -- the event's main number (angle, speed, distance ...), see DETECTORS.md
);
