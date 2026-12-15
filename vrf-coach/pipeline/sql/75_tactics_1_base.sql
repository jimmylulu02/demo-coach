-- Tactical round review: reference data, alive positions, plants and utility (docs/TACTICS.md).
-- Needs phase 1 and 60_detector_base. Times are global ms or seconds after the barrier drop.

-- ---------------------------------------------------------------- reference data
CREATE OR REPLACE TABLE map_callouts AS
SELECT row_number() OVER (ORDER BY super_region, region_en) AS callout_id, *
FROM read_csv('{ref_dir}/map_callouts.csv', header = true,
    columns = {'map_codename': 'VARCHAR', 'super_region': 'VARCHAR', 'region_en': 'VARCHAR', 'region_zh': 'VARCHAR',
               'super_en': 'VARCHAR', 'super_zh': 'VARCHAR', 'x': 'DOUBLE', 'y': 'DOUBLE', 'z': 'DOUBLE'})
WHERE map_codename = (SELECT map_codename FROM match);

CREATE OR REPLACE TABLE utility_classes AS
SELECT * FROM read_csv('{ref_dir}/utility_classes.csv', header = true,
    columns = {'class_name': 'VARCHAR', 'agent_en': 'VARCHAR', 'kind': 'VARCHAR', 'loc': 'VARCHAR', 'ult': 'BOOLEAN'});

-- Lanes (super-regions) used in formation labels: A, B, C in order; Mid between A and B, but only on
-- two-site maps (on three-site maps a defender in Mid is listed separately).
CREATE OR REPLACE TABLE map_lanes AS
WITH l AS (SELECT DISTINCT super_region AS lane FROM map_callouts WHERE super_region IN ('A', 'B', 'C', 'Mid'))
SELECT lane, CASE lane WHEN 'A' THEN 1 WHEN 'Mid' THEN 2 WHEN 'B' THEN 3 WHEN 'C' THEN 4 END AS ord,
       NOT (lane = 'Mid' AND EXISTS (SELECT 1 FROM l WHERE lane = 'C')) AS in_label
FROM l;

-- Round clock text for a time after the barrier drop: 'm:ss' of ceil(100 - seconds), as the game shows it.
CREATE OR REPLACE MACRO round_clock(ms) AS (
    (greatest(0, ceil(100 - ms / 1000.0))::INTEGER // 60)::VARCHAR || ':'
    || lpad((greatest(0, ceil(100 - ms / 1000.0))::INTEGER % 60)::VARCHAR, 2, '0')
);

-- Nearest callout point (2D) = the region a position belongs to (Voronoi cells; TACTICS.md 1).
CREATE OR REPLACE MACRO nearest_callout(px, py) AS (
    SELECT arg_min(callout_id, (px - x) * (px - x) + (py - y) * (py - y)) FROM map_callouts
);

-- ---------------------------------------------------------------- positions, one row per alive player per second
CREATE OR REPLACE TABLE tactic_samples AS
WITH ticks AS (
    SELECT r.round_number, r.attacker_team, g.k AS t_s, r.buy_end_ms + 1000 * g.k AS t_ms
    FROM rounds r, range(0, 240) AS g(k)
    WHERE r.buy_end_ms + 1000 * g.k <= r.end_ms
), alive AS (
    SELECT t.*, p.player_state, p.team,
           CASE WHEN p.team = t.attacker_team THEN 'attack' ELSE 'defense' END AS side
    FROM ticks t CROSS JOIN players p
    JOIN player_alive_spans a ON a.player_state = p.player_state AND t.t_ms >= a.alive_from AND t.t_ms < a.alive_until
), pm AS (
    SELECT al.*, m.pos_x AS x, m.pos_y AS y, m.pos_z AS z, al.t_ms - m.time_ms AS lag_ms
    FROM alive al ASOF JOIN player_movement m ON m.player_state = al.player_state AND al.t_ms >= m.time_ms
)
SELECT round_number, t_s, t_ms, player_state, team, side, x, y, z, nearest_callout(x, y) AS callout_id
FROM pm WHERE lag_ms <= 200;

-- Attack / defense zone of every callout cell (TACTICS.md 1.3). 'defense' = ground the defenders hold before
-- contact: attackers make up less than 30% of the alive-player samples in the cell during the first 10 s after the
-- barrier drop. Contested corridors such as Lotus A Main (47% attackers) count as 'attack'.
-- Source: ref/map_zones.csv (pooled over the test replays of that map) when the cell is listed there, else this
-- replay's own first 10 s (fewer than 5 samples: 'attack' only for the attacker spawn). The two agree on 95% of
-- cells; single-replay tags flip on contested corridors when one team plays them unusually (bb7cd1af A Main 20%).
CREATE OR REPLACE TABLE map_zones AS
SELECT * FROM read_csv('{ref_dir}/map_zones.csv', header = true,
    columns = {'map_codename': 'VARCHAR', 'super_region': 'VARCHAR', 'region_en': 'VARCHAR', 'att_share': 'DOUBLE',
               'n_early': 'INTEGER', 'zone': 'VARCHAR', 'n_replays': 'INTEGER'})
WHERE map_codename = (SELECT map_codename FROM match);

CREATE OR REPLACE TABLE callout_zones AS
WITH e AS (
    SELECT callout_id, count(*) FILTER (WHERE side = 'attack') AS n_att, count(*) AS n_early
    FROM tactic_samples WHERE t_s <= 10 GROUP BY 1
)
SELECT c.callout_id, c.super_region AS lane, c.region_en, c.region_zh, coalesce(e.n_early, 0) AS n_early,
       coalesce(mz.att_share, e.n_att / e.n_early) AS att_share,
       coalesce(mz.zone,
                CASE WHEN coalesce(e.n_early, 0) >= 5 THEN CASE WHEN e.n_att >= 0.3 * e.n_early THEN 'attack' ELSE 'defense' END
                     WHEN c.super_region = 'AttackerSide' THEN 'attack' ELSE 'defense' END) AS zone,
       CASE WHEN mz.zone IS NOT NULL THEN 'ref' ELSE 'replay' END AS zone_source
FROM map_callouts c LEFT JOIN e USING (callout_id)
LEFT JOIN map_zones mz ON mz.super_region = c.super_region AND mz.region_en = c.region_en;

CREATE OR REPLACE TABLE tactic_pos AS
SELECT s.*, z.lane, z.zone, z.region_en, z.region_zh
FROM tactic_samples s JOIN callout_zones z USING (callout_id);

-- ---------------------------------------------------------------- spike
-- TimedBomb_C spawn = spike position; PlantedAtSite is a 2-bit enum sent only when not 0 (0 A, 1 B, 2 C);
-- it agrees with the nearest callout's site for 151/151 plants.
CREATE OR REPLACE TABLE round_plants AS
WITH b AS (
    SELECT a.actor_net_guid, a.time_ms::BIGINT AS plant_ms, a.spawn_x AS x, a.spawn_y AS y, a.spawn_z AS z,
           (SELECT arg_max(f.value_i64, f.file_row_number) FROM fields f
            WHERE f.actor_net_guid = a.actor_net_guid AND f.field_name = 'PlantedAtSite') AS site_enum
    FROM actors a WHERE a.class_path LIKE '%/TimedBomb.TimedBomb_C' AND a.event = 'open'
)
SELECT round_at(b.plant_ms) AS round_number, b.plant_ms, ['A', 'B', 'C'][coalesce(b.site_enum, 0) + 1] AS plant_site,
       b.x, b.y, b.z, b.plant_ms > r.end_ms AS after_round_end
FROM b JOIN rounds r ON r.round_number = round_at(b.plant_ms);

-- ---------------------------------------------------------------- impact utility (P6-0b-fix)
-- Raze's Showstopper rocket (Projectile_Clay_X_Rocket_C) acts only where and when it explodes. Evidence on the 9
-- rockets of the 11 13.11 replays: every rocket damage names the rocket actor as DamageCauser, all damage of one
-- rocket shares one DamageOrigin, and the first damage is in the millisecond the projectile closes (6 of 6 with
-- damage). Impact = the projectile's close; impact point = that DamageOrigin, else (no damage) the last decoded
-- position, which is 0.2-4.6 m from the DamageOrigin on the 6 rockets that hit (an estimate). The flight is no
-- area effect: the replay draws the circle from the impact for IMPACT_SHOW_MS and the effect starts there
-- (80_replay.sql replay_utility_active, hence team levels and team facts). Only this class; other path_end
-- classes keep their rule. Raze's grenade (Projectile_Clay_4_Projectile_Primary_C) is not changed here.
CREATE OR REPLACE TABLE utility_impacts AS
WITH r AS (
    SELECT a.actor_net_guid::BIGINT AS actor_net_guid, a.time_ms::BIGINT AS open_ms
    FROM actors a WHERE a.event = 'open' AND regexp_extract(a.class_path, '\.([^.]+)$', 1) = 'Projectile_Clay_X_Rocket_C'
), c AS (
    SELECT r.actor_net_guid, (SELECT min(x.time_ms) FROM actors x WHERE x.actor_net_guid = r.actor_net_guid
                                AND x.event = 'close' AND x.time_ms >= r.open_ms)::BIGINT AS impact_ms
    FROM r
), o AS (
    SELECT c.value_i64 AS actor_net_guid, arg_min(g.value_str, g.file_row_number) AS origin
    FROM damage_params c JOIN damage_params g ON g.invocation = c.invocation AND g.parameter = 'DamageOrigin'
    WHERE c.parameter = 'DamageCauser' AND c.value_i64 IN (SELECT actor_net_guid FROM r)
    GROUP BY 1
)
SELECT c.actor_net_guid, c.impact_ms,
       string_split(trim(o.origin, '()'), ',')[1]::DOUBLE AS x,
       string_split(trim(o.origin, '()'), ',')[2]::DOUBLE AS y,
       string_split(trim(o.origin, '()'), ',')[3]::DOUBLE AS z
FROM c LEFT JOIN o USING (actor_net_guid);

-- ---------------------------------------------------------------- utility casts
-- One row per classified cast (ref/utility_classes.csv). Owner = Instigator pawn (3,452/3,452 casts in the 13
-- replays, agent always matches the class). Position: effect actor spawn, or for projectiles the last
-- ReplicatedMovement location (= where it landed; 0.0-0.3 m from the effect actor where both exist).
CREATE OR REPLACE TABLE tactic_utility AS
WITH o AS (
    SELECT a.actor_net_guid, a.time_ms::BIGINT AS time_ms, a.spawn_x, a.spawn_y, a.spawn_z, uc.*
    FROM actors a JOIN utility_classes uc ON regexp_extract(a.class_path, '\.([^.]+)$', 1) = uc.class_name
    WHERE a.event = 'open'
), inst AS (
    SELECT actor_net_guid, arg_min(value_i64, file_row_number) AS pawn FROM fields
    WHERE field_name = 'Instigator' AND actor_net_guid IN (SELECT actor_net_guid FROM o) GROUP BY 1
), pe AS (
    SELECT actor_net_guid, arg_max(value_str, file_row_number) AS lm FROM fields
    WHERE field_name = 'ReplicatedMovement' AND actor_net_guid IN (SELECT actor_net_guid FROM o WHERE loc = 'path_end')
    GROUP BY 1
), u AS (
    SELECT o.actor_net_guid, o.time_ms, o.class_name, o.kind, o.ult, bo.player_state, bo.team,
           CASE WHEN o.loc = 'path_end' AND pe.lm IS NOT NULL THEN json_extract(pe.lm, '$.location.x')::DOUBLE ELSE o.spawn_x END AS x,
           CASE WHEN o.loc = 'path_end' AND pe.lm IS NOT NULL THEN json_extract(pe.lm, '$.location.y')::DOUBLE ELSE o.spawn_y END AS y,
           CASE WHEN o.loc = 'path_end' AND pe.lm IS NOT NULL THEN json_extract(pe.lm, '$.location.z')::DOUBLE ELSE o.spawn_z END AS z
    FROM o LEFT JOIN inst USING (actor_net_guid) LEFT JOIN body_owner bo ON bo.character = inst.pawn
    LEFT JOIN pe USING (actor_net_guid)
), u_impact AS (  -- an impact class with a DamageOrigin is placed there (utility_impacts)
    SELECT u.* REPLACE (coalesce(i.x, u.x) AS x, coalesce(i.y, u.y) AS y, coalesce(i.z, u.z) AS z)
    FROM u LEFT JOIN utility_impacts i USING (actor_net_guid)
), placed AS (
    SELECT u.*, round_at(u.time_ms) AS round_number, nearest_callout(u.x, u.y) AS callout_id FROM u_impact u
)
SELECT p.actor_net_guid, p.round_number, p.time_ms, (p.time_ms - r.buy_end_ms) / 1000.0 AS t_s,
       CASE WHEN p.time_ms < r.buy_end_ms THEN 'buy' WHEN p.time_ms <= r.end_ms THEN 'live' ELSE 'post' END AS phase,
       p.player_state, p.team, CASE WHEN p.team = r.attacker_team THEN 'attack' ELSE 'defense' END AS side,
       p.class_name, p.kind, p.ult, p.x, p.y, p.z, p.callout_id, z.lane, z.zone, z.region_en, z.region_zh
FROM placed p JOIN rounds r USING (round_number) LEFT JOIN callout_zones z USING (callout_id)
WHERE p.player_state IS NOT NULL;

