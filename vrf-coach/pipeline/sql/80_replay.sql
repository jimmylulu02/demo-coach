-- Per-round replay, global milliseconds. Geometry and timing evidence: DATA_NOTES.md.
-- Materialize every output: the app may discard raw exports before requesting a round.
CREATE OR REPLACE TABLE replay_transform AS
SELECT * FROM read_csv('{ref_dir}/map_minimap.csv', header = true,
    columns = {'map_codename': 'VARCHAR', 'x_multiplier': 'DOUBLE', 'y_multiplier': 'DOUBLE',
               'x_scalar_add': 'DOUBLE', 'y_scalar_add': 'DOUBLE'})
WHERE map_codename = (SELECT map_codename FROM match);

CREATE OR REPLACE TABLE utility_shapes AS
SELECT * FROM read_csv('{ref_dir}/utility_shapes.csv', header = true,
    columns = {'class_name': 'VARCHAR', 'shape': 'VARCHAR', 'radius_m': 'DOUBLE', 'length_m': 'DOUBLE',
               'point_source': 'VARCHAR', 'active_field': 'VARCHAR', 'source': 'VARCHAR', 'note': 'VARCHAR'});

CREATE OR REPLACE MACRO replay_u(x, y) AS (SELECT y * x_multiplier + x_scalar_add FROM replay_transform);
CREATE OR REPLACE MACRO replay_v(x, y) AS (SELECT x * y_multiplier + y_scalar_add FROM replay_transform);
CREATE OR REPLACE MACRO replay_angle(yaw) AS (
    SELECT (degrees(atan2(cos(radians(yaw)) * y_multiplier,
                          sin(radians(yaw)) * x_multiplier)) + 360) % 360 FROM replay_transform
);

CREATE OR REPLACE TABLE replay_rounds AS
SELECT r.round_number, r.buy_end_ms AS t0, r.end_ms + 3000 AS t1, r.buy_end_ms, r.end_ms,
       r.winning_team, r.attacker_team, r.result, r.plant_ms, p.plant_site,
       replay_u(p.x, p.y) AS plant_u, replay_v(p.x, p.y) AS plant_v,
       r.defuse_ms, r.explode_ms, 200::INTEGER AS step_ms
FROM rounds r LEFT JOIN round_plants p USING (round_number);

-- Materialize ticks so DuckDB sees the true cardinality. Inlining the lateral
-- range estimates one tick per round and chooses a quadratic nested-loop ASOF.
CREATE OR REPLACE TABLE replay_ticks AS
SELECT r.round_number, g.t, p.player_state
FROM replay_rounds r, LATERAL range(r.t0, r.t1 + 1, r.step_ms) g(t), players p
WHERE EXISTS (SELECT 1 FROM replay_transform);

-- LIFE-3i (docs/ROUND_REPLAY.md A.2; Life: engine/src/timeline/life.rs, the reference's Life). Revive: the next
-- player_alive_spans span of the same player that starts after the death and at or before the round end. Exception
-- (LIFE-3s): a span that starts exactly 3,000 ms after the death (the detector's default dead_until, no tolerance) is
-- not a revive when neither the player nor a teammate Sage has a characterUltimateUsed in [death, span start], and
-- the player is not Phoenix or KAY/O with their own characterUltimateUsed in the 15,000 ms before the death; the
-- player stays dead until the next qualifying span. Replay frames inside that span, within the round's window (to
-- round end + 3 s), are dead with no position; the part of the span inside the next round is unchanged. The
-- detector (dead_windows, player_alive_spans, kill_events counts) is not changed.
CREATE OR REPLACE TABLE replay_not_revived AS
WITH ults AS (
    SELECT bo.player_state, e.time1::BIGINT AS t FROM events e JOIN body_owner bo ON bo.character = e.word0
    WHERE e."group" = 'characterUltimateUsed'
), deaths AS (
    SELECT k.round_number, k.victim AS player_state, k.time_ms AS death, r.start_ms, r.end_ms
    FROM kill_events k JOIN rounds r USING (round_number)
    WHERE NOT k.post_round AND k.victim IS NOT NULL AND k.time_ms <= r.end_ms
)
SELECT DISTINCT d.round_number, s.player_state, s.alive_from, s.alive_until
FROM deaths d
JOIN player_alive_spans s ON s.player_state = d.player_state AND s.alive_from = d.death + 3000
JOIN players p ON p.player_state = d.player_state
WHERE s.alive_from >= d.start_ms AND s.alive_from <= d.end_ms
  AND NOT EXISTS (SELECT 1 FROM ults u WHERE u.player_state = d.player_state
                    AND u.t BETWEEN d.death AND s.alive_from)
  AND NOT EXISTS (SELECT 1 FROM ults u JOIN players m ON m.player_state = u.player_state
                  WHERE m.team = p.team AND m.agent_en = 'Sage' AND m.player_state <> p.player_state
                    AND u.t BETWEEN d.death AND s.alive_from)
  AND NOT (p.agent_en IN ('Phoenix', 'KAY/O')
           AND EXISTS (SELECT 1 FROM ults u WHERE u.player_state = d.player_state
                         AND u.t >= d.death - 15000 AND u.t < d.death));

CREATE OR REPLACE TABLE replay_frames AS
WITH sampled AS (
    SELECT q.*, m.pos_x, m.pos_y, m.yaw, q.t - m.time_ms AS lag_ms,
           coalesce(q.t < a.alive_until, false)
           -- Detector spans retain a 50 ms lethal-RPC grace. The viewer hides a
           -- kill-feed victim immediately, so even the next 200 ms frame is dead.
           AND coalesce(q.t >= k.time_ms + 50, true)
           -- LIFE-3i: not a revive; only this round's frames (its window ends at round end + 3 s)
           AND NOT EXISTS (SELECT 1 FROM replay_not_revived n WHERE n.round_number = q.round_number
                             AND n.player_state = q.player_state AND q.t >= n.alive_from AND q.t < n.alive_until)
           AS alive
    FROM replay_ticks q ASOF LEFT JOIN player_movement m
        ON m.player_state = q.player_state AND q.t >= m.time_ms
    ASOF LEFT JOIN player_alive_spans a
        ON a.player_state = q.player_state AND q.t >= a.alive_from
    ASOF LEFT JOIN kills k ON k.victim_player_state = q.player_state AND q.t >= k.time_ms
)
SELECT round_number, t, player_state,
       CASE WHEN alive AND lag_ms <= 3000 THEN pos_y * x_multiplier + x_scalar_add END AS u,
       CASE WHEN alive AND lag_ms <= 3000 THEN pos_x * y_multiplier + y_scalar_add END AS v,
       CASE WHEN alive AND lag_ms <= 3000 THEN
           (degrees(atan2(cos(radians(yaw)) * y_multiplier, sin(radians(yaw)) * x_multiplier)) + 360) % 360 END AS angle,
       alive
FROM sampled CROSS JOIN replay_transform;

-- The physical export order is the final tie breaker, never the actor GUID.
CREATE OR REPLACE TABLE replay_utility_source AS
SELECT u.*, row_number() OVER (PARTITION BY u.round_number
                               ORDER BY u.time_ms, u.class_name, a.file_row_number) - 1 AS util_seq,
       -- an impact class (75_tactics_1_base.sql utility_impacts) lives until 1,000 ms after its impact
       least(coalesce(i.impact_ms + 1000,
                      (SELECT min(c.time_ms) FROM actors c WHERE c.actor_net_guid = u.actor_net_guid
                       AND c.event = 'close' AND c.time_ms >= u.time_ms), r.t1), r.t1)::BIGINT AS end_t,
       a.spawn_yaw, s.shape AS ref_shape, s.radius_m, s.length_m, s.point_source, s.active_field
FROM tactic_utility u JOIN replay_rounds r USING (round_number)
JOIN read_parquet('{export_dir}/actors.parquet', file_row_number = true) a
    ON a.actor_net_guid = u.actor_net_guid AND a.event = 'open' AND a.time_ms = u.time_ms
LEFT JOIN utility_shapes s USING (class_name)
LEFT JOIN utility_impacts i ON i.actor_net_guid = u.actor_net_guid
WHERE u.time_ms < r.t1;

CREATE OR REPLACE TABLE replay_utility AS
SELECT round_number, util_seq, time_ms AS t, end_t, player_state, kind,
       regexp_replace(regexp_replace(class_name, '^(GameObject|Gameobject|Projectile|Patch|Pawn|Zone|Intention)_', ''), '_C$', '') AS class_short,
       ult, replay_u(x, y) AS u, replay_v(x, y) AS v,
       CASE WHEN ref_shape = 'line' AND point_source IS NULL AND spawn_yaw IS NULL THEN 'point'
            ELSE coalesce(ref_shape, 'point') END AS shape,
       radius_m, region_en, lane,
       -- Additive fields needed to draw approximate lines without raw-actor access.
       CASE WHEN ref_shape = 'line' AND point_source IS NULL THEN replay_angle(spawn_yaw) END AS angle,
       CASE WHEN ref_shape = 'line' AND point_source IS NULL AND spawn_yaw IS NOT NULL THEN length_m END AS length_m
FROM replay_utility_source;

CREATE OR REPLACE TABLE replay_utility_active AS
WITH writes AS (
    SELECT u.round_number, u.util_seq, u.time_ms AS t, u.end_t, f.time_ms::BIGINT AS at_t,
           f.file_row_number, coalesce(f.value_bool, false) AS on_now,
           coalesce(lag(coalesce(f.value_bool, false)) OVER (
               PARTITION BY u.round_number, u.util_seq ORDER BY f.file_row_number), false) AS on_before
    FROM replay_utility_source u JOIN fields f
        ON f.actor_net_guid = u.actor_net_guid AND f.field_name = u.active_field
), transitions AS (
    SELECT *, lead(at_t) OVER (PARTITION BY round_number, util_seq ORDER BY file_row_number) AS next_t
    FROM writes WHERE on_now <> on_before
), intervals AS (
    SELECT round_number, util_seq, greatest(t, at_t) AS on_t,
           least(end_t, coalesce(next_t, end_t)) AS off_t
    FROM transitions WHERE on_now
)
SELECT round_number, util_seq, time_ms AS on_t, end_t AS off_t
FROM replay_utility_source u WHERE active_field IS NULL
  AND NOT EXISTS (SELECT 1 FROM utility_impacts i WHERE i.actor_net_guid = u.actor_net_guid AND i.impact_ms IS NOT NULL)
UNION ALL
-- an impact class acts from its impact (P6-0b-fix): no area effect during the flight
SELECT u.round_number, u.util_seq, i.impact_ms AS on_t, u.end_t AS off_t
FROM replay_utility_source u JOIN utility_impacts i ON i.actor_net_guid = u.actor_net_guid
WHERE i.impact_ms IS NOT NULL AND u.active_field IS NULL AND i.impact_ms < u.end_t
UNION ALL
SELECT * FROM intervals WHERE on_t < off_t;

-- RPC coordinates are decoded '(x,y,z)' text. No raw-bit geometry decoding.
CREATE OR REPLACE TABLE replay_wall_fields AS
SELECT u.round_number, u.util_seq, f.file_row_number, f.time_ms::BIGINT AS t,
       try_cast(trim(split_part(trim(f.value_str, '()'), ',', 1)) AS DOUBLE) AS x,
       try_cast(trim(split_part(trim(f.value_str, '()'), ',', 2)) AS DOUBLE) AS y
FROM replay_utility_source u JOIN fields f
    ON f.actor_net_guid = u.actor_net_guid AND f.field_name = u.point_source
WHERE u.point_source <> 'wall_segment' AND f.time_ms BETWEEN u.time_ms AND u.end_t;

CREATE OR REPLACE TABLE replay_wall_segments AS
WITH segments AS (
    SELECT u.round_number, u.util_seq, u.time_ms::BIGINT AS t, u.end_t AS parent_end,
           a.actor_net_guid, a.file_row_number, a.spawn_x::DOUBLE AS x, a.spawn_y::DOUBLE AS y,
           (SELECT min(c.time_ms)::BIGINT FROM actors c WHERE c.actor_net_guid = a.actor_net_guid
               AND c.event = 'close' AND c.time_ms >= a.time_ms) AS close_t
    FROM replay_utility_source u JOIN read_parquet('{export_dir}/actors.parquet', file_row_number = true) a
        ON a.time_ms = u.time_ms AND a.event = 'open'
           AND regexp_extract(a.class_path, '\.([^.]+)$', 1) = 'GameObject_Thorne_E_Wall_Segment_Fortifying_C'
    WHERE u.point_source = 'wall_segment'
), origin AS (
    SELECT round_number, util_seq, arg_min(x, struct_pack(x := x, y := y, ord := file_row_number)) AS x0,
           arg_min(y, struct_pack(x := x, y := y, ord := file_row_number)) AS y0
    FROM segments GROUP BY 1, 2
)
SELECT s.*, row_number() OVER (PARTITION BY round_number, util_seq
    ORDER BY (x-x0)*(x-x0)+(y-y0)*(y-y0), file_row_number) - 1 AS seq
FROM segments s JOIN origin USING (round_number, util_seq);

CREATE OR REPLACE TABLE replay_utility_points AS
SELECT round_number, util_seq,
       row_number() OVER (PARTITION BY round_number, util_seq ORDER BY file_row_number) - 1 AS seq,
       t, NULL::BIGINT AS end_t, replay_u(x, y) AS u, replay_v(x, y) AS v FROM replay_wall_fields
UNION ALL
SELECT round_number, util_seq, seq, t, CASE WHEN close_t IS NOT NULL THEN least(close_t, parent_end) END AS end_t,
       replay_u(x, y) AS u, replay_v(x, y) AS v FROM replay_wall_segments;

-- Kill markers: every kill except suicides, plus every void death (P6-0b-fix), drawn as a fall: weapon 'fall', no
-- killer position (the credited enemy was not in a fight with the victim); killer = the credited enemy, or NULL when
-- the game credits nobody.
CREATE OR REPLACE TABLE replay_kills AS
WITH __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT killer_player_state AS ps, time_ms AS t FROM kills UNION ALL SELECT victim_player_state AS ps, time_ms AS t FROM kills) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), positions AS (
    SELECT k.*, km.pos_x AS kx, km.pos_y AS ky, k.time_ms - km.time_ms AS k_lag,
           vm.pos_x AS vx, vm.pos_y AS vy, k.time_ms - vm.time_ms AS v_lag
    FROM kills k ASOF LEFT JOIN __mv km
        ON km.player_state = k.killer_player_state AND k.time_ms >= km.time_ms
    ASOF LEFT JOIN __mv vm
        ON vm.player_state = k.victim_player_state AND k.time_ms >= vm.time_ms
    WHERE NOT k.is_suicide OR k.is_void_death
)
SELECT round_number, time_ms AS t,
       CASE WHEN NOT (is_void_death AND is_suicide) THEN killer_player_state END AS killer,
       victim_player_state AS victim,
       CASE WHEN k_lag <= 3000 AND NOT is_void_death THEN replay_u(kx, ky) END AS killer_u,
       CASE WHEN k_lag <= 3000 AND NOT is_void_death THEN replay_v(kx, ky) END AS killer_v,
       CASE WHEN v_lag <= 3000 THEN replay_u(vx, vy) END AS victim_u,
       CASE WHEN v_lag <= 3000 THEN replay_v(vx, vy) END AS victim_v,
       CASE WHEN is_void_death THEN 'fall' ELSE
       (SELECT arg_min(d.weapon_en, struct_pack(dt := abs(d.time_ms - k.time_ms), inv := d.invocation))
        FROM damage_events d WHERE d.killed AND d.victim_player_state = k.victim_player_state
           AND d.damager_player_state = k.killer_player_state AND abs(d.time_ms - k.time_ms) <= 50) END AS weapon
FROM positions k;

CREATE OR REPLACE TABLE replay_shots AS
SELECT s.round_number, s.time_ms AS t, s.player_state FROM shots s JOIN replay_rounds r USING (round_number)
WHERE s.player_state IS NOT NULL AND s.time_ms BETWEEN r.t0 AND r.t1;

CREATE OR REPLACE TABLE replay_meta AS
SELECT map_codename AS map, EXISTS (SELECT 1 FROM replay_transform) AS supported,
       (SELECT count(*) FROM replay_rounds) AS rounds,
       (SELECT count(*) FROM replay_frames) AS frames,
       (SELECT count(*) FROM replay_utility) AS utility,
       (SELECT count(*) FROM replay_utility_active) AS utility_active,
       (SELECT count(*) FROM replay_utility_points) AS utility_points,
       (SELECT count(*) FROM replay_kills) AS kills,
       (SELECT count(*) FROM replay_shots) AS shots
FROM match;
