-- damage_events: one row per MulticastNotifyDamage_{Point,Base} invocation.
-- The export has no invocation id: an invocation is a run of consecutive parameter rows (wire
-- order) sharing packet, channel, actor, subobject and function, and a repeated parameter starts
-- the next one (vrfkit tools/extract_damage_events.py). Here: the run's first parameter
-- recurring starts the next invocation; the checks assert that no parameter then repeats inside
-- an invocation (which would mean an invocation lacked that first parameter).
-- The victim is the row's actor (the damaged pawn), not the `Character` parameter.

CREATE OR REPLACE TABLE damage_params AS
WITH d AS (
    SELECT file_row_number, time_ms::BIGINT AS time_ms, packet_id, channel_index, actor_net_guid,
           object_net_guid,
           split_part(field_name, '.', 1) AS function,
           substr(field_name, strpos(field_name, '.') + 1) AS parameter,
           value_i64, value_f64, value_bool, value_str
    FROM fields
    WHERE field_name LIKE 'MulticastNotifyDamage_Point.%' OR field_name LIKE 'MulticastNotifyDamage_Base.%'
), run_starts AS (
    SELECT *,
           CASE WHEN lag(packet_id) OVER w IS DISTINCT FROM packet_id
                  OR lag(channel_index) OVER w IS DISTINCT FROM channel_index
                  OR lag(actor_net_guid) OVER w IS DISTINCT FROM actor_net_guid
                  OR lag(object_net_guid) OVER w IS DISTINCT FROM object_net_guid
                  OR lag(function) OVER w IS DISTINCT FROM function
                THEN 1 ELSE 0 END AS run_start
    FROM d WINDOW w AS (ORDER BY file_row_number)
), runs AS (
    SELECT *, sum(run_start) OVER (ORDER BY file_row_number) AS run FROM run_starts
), marked AS (
    SELECT *, CASE WHEN parameter = first_value(parameter) OVER (PARTITION BY run ORDER BY file_row_number)
                   THEN 1 ELSE 0 END AS starts
    FROM runs
)
SELECT *, sum(starts) OVER (ORDER BY file_row_number) AS invocation FROM marked;

CREATE OR REPLACE TABLE damage_events AS
WITH inv AS (
    SELECT invocation,
           min(time_ms) AS time_ms,
           any_value(packet_id) AS packet_id,
           any_value(function) AS function,
           any_value(actor_net_guid)::BIGINT AS victim_actor,
           max(value_i64) FILTER (WHERE parameter = 'DamagerPlayerState') AS damager_player_state,
           max(value_i64) FILTER (WHERE parameter = 'EquippableUsed') AS weapon_net_guid,
           max(value_i64) FILTER (WHERE parameter = 'DamageType') AS damage_type_net_guid,
           max(value_f64) FILTER (WHERE parameter = 'DamageDealt') AS damage_dealt,
           max(value_f64) FILTER (WHERE parameter = 'DamageTaken') AS damage_taken,
           max(value_i64) FILTER (WHERE parameter = 'RegionalDamage') AS regional_damage,
           max(value_str) FILTER (WHERE parameter = 'DamagedBone') AS bone,
           bool_or(value_bool) FILTER (WHERE parameter = 'bDamageKilledTarget') AS killed,
           bool_or(value_bool) FILTER (WHERE parameter = 'bIsWallPenetration') AS wallbang,
           count(*) AS n_params
    FROM damage_params GROUP BY invocation
), weapon_class AS (
    SELECT actor_net_guid::BIGINT AS weapon_net_guid, any_value(class_path) AS weapon_class_path
    FROM actors WHERE event = 'open' GROUP BY 1
)
SELECT inv.invocation, inv.time_ms, inv.packet_id, inv.function, inv.victim_actor,
       vb.player_state AS victim_player_state, vb.team AS victim_team,
       nullif(inv.damager_player_state, 0) AS damager_player_state, dp.team AS damager_team,
       nullif(inv.weapon_net_guid, 0) AS weapon_net_guid, wc.weapon_class_path,
       rw.name_en AS weapon_en, rw.category AS weapon_category,
       inv.damage_dealt, inv.damage_taken,
       regexp_replace(dt.path, '_C$', '') AS damage_type,
       inv.regional_damage,
       CASE inv.regional_damage WHEN 0 THEN 'body' WHEN 1 THEN 'head' WHEN 2 THEN 'leg' ELSE 'none' END AS region,
       inv.bone, coalesce(inv.killed, false) AS killed, coalesce(inv.wallbang, false) AS wallbang,
       round_at(inv.time_ms) AS round_number
FROM inv
LEFT JOIN body_owner vb ON vb.character = inv.victim_actor
LEFT JOIN players dp ON dp.player_state = inv.damager_player_state
LEFT JOIN weapon_class wc ON wc.weapon_net_guid = nullif(inv.weapon_net_guid, 0)
LEFT JOIN ref_weapons rw ON rw.class_path = wc.weapon_class_path
LEFT JOIN net_guids dt ON dt.net_guid = inv.damage_type_net_guid;

-- After the round is decided (phase 5) players keep shooting. Kept as information: the combat
-- report keeps most post-round damage, so nothing below excludes it.
ALTER TABLE damage_events ADD COLUMN post_round BOOLEAN;
UPDATE damage_events d SET post_round = d.time_ms > r.end_ms FROM rounds r WHERE r.round_number = d.round_number;
UPDATE damage_events SET post_round = false WHERE post_round IS NULL;

-- Player-on-player damage (the scoreboard view). Excluded: self-damage (spike detonation reads as
-- 999 self-damage) and fall damage, which the game credits to the victim's last enemy damager
-- but is not a hit (the combat report leaves it out too).
CREATE OR REPLACE VIEW player_hits AS
SELECT * FROM damage_events
WHERE victim_player_state IS NOT NULL AND damager_player_state IS NOT NULL
  AND victim_player_state <> damager_player_state
  AND damage_type IS DISTINCT FROM 'DmgType_FallDamage';
