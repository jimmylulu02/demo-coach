-- shots: rounds fired, from magazine ammo decreases.
-- AmmoComponent.AuthResourceAmount on the weapon's subobject whose net_guids.path = 'MagazineAmmo'
-- (the other instance, 'ReserveAmmo', is the reserve). A decrease of n = n rounds fired.
-- The shooter is the weapon actor's Owner (a pawn) as of the decrease.
-- A shotgun shell fires several pellets, each a separate damage invocation.

CREATE OR REPLACE TABLE magazine_writes AS
SELECT f.file_row_number, f.time_ms::BIGINT AS time_ms, f.actor_net_guid::BIGINT AS weapon_net_guid,
       f.object_net_guid::BIGINT AS magazine, f.value_i64 AS ammo,
       lag(f.value_i64) OVER (PARTITION BY f.object_net_guid ORDER BY f.file_row_number) AS prev_ammo
FROM fields f JOIN net_guids g ON g.net_guid = f.object_net_guid
WHERE f.group_path = '/Script/ShooterGame.AmmoComponent' AND f.field_name = 'AuthResourceAmount'
  AND g.path = 'MagazineAmmo';

CREATE OR REPLACE TABLE weapon_owner_writes AS
SELECT f.file_row_number, f.actor_net_guid::BIGINT AS weapon_net_guid, f.value_i64 AS owner
FROM fields f
WHERE f.field_name = 'Owner' AND f.group_path NOT LIKE '%ClassNetCache'
  AND f.actor_net_guid IN (SELECT DISTINCT weapon_net_guid FROM magazine_writes);

CREATE OR REPLACE TABLE shots AS
WITH dec AS (
    SELECT * FROM magazine_writes WHERE prev_ammo > ammo
), weapon_class AS (
    SELECT actor_net_guid::BIGINT AS weapon_net_guid, any_value(class_path) AS weapon_class_path
    FROM actors WHERE event = 'open' GROUP BY 1
)
SELECT d.file_row_number, d.time_ms, d.weapon_net_guid, d.prev_ammo - d.ammo AS rounds_fired,
       o.owner AS owner_pawn, bo.player_state, bo.team,
       wc.weapon_class_path, rw.name_en AS weapon_en, rw.category AS weapon_category,
       round_at(d.time_ms) AS round_number,
       d.time_ms > (SELECT r.end_ms FROM rounds r WHERE r.round_number = round_at(d.time_ms)) AS post_round
FROM dec d
ASOF LEFT JOIN weapon_owner_writes o
  ON o.weapon_net_guid = d.weapon_net_guid AND d.file_row_number >= o.file_row_number
LEFT JOIN body_owner bo ON bo.character = o.owner
LEFT JOIN weapon_class wc ON wc.weapon_net_guid = d.weapon_net_guid
LEFT JOIN ref_weapons rw ON rw.class_path = wc.weapon_class_path;
