-- kills: the server's kill feed, events.characterDeath (word0 = killer pawn, word1 = victim pawn).
--
-- Void deaths (Abyss, P6-0b): falling off the map reads in the feed as a self-kill (killer pawn = victim
-- pawn), but unlike a spike death the game counts it as a death, and when an enemy dealt the killing
-- blow's damage it credits him the kill (his KillData lists the victim). Signal: the self-kill's killing
-- blow (damage RPC with bDamageKilledTarget within 200 ms) is fall damage and the victim's last position
-- is below the kill plane (z < -3000). In the 24 local replays every playable floor is above z -400, the
-- three void deaths are at z -5825..-5858, and ordinary fall damage (15-22 HP at z 378-699) never killed.
-- Hardened in P6-0b-fix:
-- - the low position must be fresh: within 1 s before the death and after the victim's last spawn (the pawn's
--   latest open, or the round's start when later);
-- - one killing RPC per death and one death per RPC: each death ranks its candidates (KillData credit first, see
--   below; then nearest in time; then file order = invocation) and each RPC ranks its deaths (nearest in time,
--   then feed order); a pair counts only when each is the other's first choice. A death left without a pair is
--   not a void death (its K2 check then fails rather than guessing);
-- - KillData (decoded since vrfkit v0.8.0): a candidate whose enemy damager's KillData lists this victim in this
--   round wins over another enemy candidate. With no KillData for the replay the rule is time and file order.
-- A credited void death becomes the enemy's kill (killer_pawn keeps the feed's value; nothing reads it).
-- An uncredited one keeps the victim as killer and is_suicide, and counts as a death (is_void_death).

CREATE OR REPLACE TABLE kills AS
WITH feed AS (
    SELECT e.time1::BIGINT AS time_ms, e.word0::BIGINT AS killer_pawn, e.word1::BIGINT AS victim_pawn,
           k.player_state AS feed_killer_player_state, k.team AS feed_killer_team,
           v.player_state AS victim_player_state, v.team AS victim_team
    FROM events e
    LEFT JOIN body_owner k ON k.character = e.word0
    LEFT JOIN body_owner v ON v.character = e.word1
    WHERE e."group" = 'characterDeath'
), self_kill AS (
    SELECT f.*, row_number() OVER (ORDER BY f.time_ms, f.victim_pawn, f.killer_pawn) AS death_id,
           greatest(coalesce((SELECT max(a.time_ms) FROM actors a WHERE a.actor_net_guid = f.victim_pawn
                                AND a.event = 'open' AND a.time_ms <= f.time_ms), 0),
                    coalesce((SELECT max(s.start_ms) FROM round_starts s WHERE s.start_ms <= f.time_ms), 0)) AS spawn_ms
    FROM feed f WHERE f.feed_killer_player_state = f.victim_player_state
), low AS (
    SELECT k.* FROM self_kill k
    WHERE (SELECT m.pos_z FROM movement m
           WHERE m.character_net_guid = k.victim_pawn AND m.time_ms <= k.time_ms AND m.pos_z > -40000
             AND m.time_ms >= k.time_ms - 1000 AND m.time_ms >= k.spawn_ms
           ORDER BY m.time_ms DESC LIMIT 1) < -3000
), kill_data AS (  -- (killer, victim, round) the game credits; last value of each KillData element
    SELECT actor_net_guid::BIGINT AS killer_player_state,
           arg_max(value_i64, file_row_number) FILTER (WHERE field_name LIKE '%.Victim') AS victim_player_state,
           arg_max(value_i64, file_row_number) FILTER (WHERE field_name LIKE '%.RoundNumber') AS round_number
    FROM fields
    WHERE group_path = '/Script/ShooterGame.PlayerMatchStatsComponent'
      AND regexp_matches(field_name, '^KillData\[\d+\]\.(Victim|RoundNumber)$')
    GROUP BY actor_net_guid, regexp_extract(field_name, '^KillData\[(\d+)\]', 1)
), cand AS (
    SELECT l.death_id, l.time_ms, l.victim_pawn, d.invocation, d.damager_player_state, d.damager_team,
           d.damager_team IS DISTINCT FROM l.victim_team AND d.damager_player_state IS NOT NULL AS enemy,
           abs(d.time_ms - l.time_ms) AS dt,
           EXISTS (SELECT 1 FROM kill_data kd WHERE kd.killer_player_state = d.damager_player_state
                     AND kd.victim_player_state = l.victim_player_state
                     AND kd.round_number = round_at(l.time_ms)) AS kd_credit
    FROM low l
    JOIN damage_events d ON d.victim_actor = l.victim_pawn AND d.killed
         AND d.damage_type = 'DmgType_FallDamage' AND d.time_ms BETWEEN l.time_ms - 200 AND l.time_ms + 200
), ranked AS (
    SELECT *,
           row_number() OVER (PARTITION BY death_id ORDER BY kd_credit DESC, dt, invocation) AS death_choice,
           row_number() OVER (PARTITION BY invocation ORDER BY dt, death_id) AS rpc_choice
    FROM cand
), void AS (
    SELECT death_id, time_ms, victim_pawn,
           CASE WHEN enemy THEN damager_player_state END AS credited_player_state,
           CASE WHEN enemy THEN damager_team END AS credited_team
    FROM ranked WHERE death_choice = 1 AND rpc_choice = 1
)
SELECT f.time_ms, f.killer_pawn, f.victim_pawn,
       coalesce(vd.credited_player_state, f.feed_killer_player_state) AS killer_player_state,
       coalesce(vd.credited_team, f.feed_killer_team) AS killer_team,
       f.victim_player_state, f.victim_team,
       vd.credited_player_state IS NULL AND f.feed_killer_player_state IS NOT NULL
           AND f.feed_killer_player_state = f.victim_player_state AS is_suicide,
       vd.credited_player_state IS NULL AND f.feed_killer_player_state IS NOT NULL
           AND f.feed_killer_player_state <> f.victim_player_state AND f.feed_killer_team = f.victim_team AS is_team_kill,
       round_at(f.time_ms) AS round_number,
       vd.death_id IS NOT NULL AS is_void_death
FROM feed f
LEFT JOIN self_kill sk ON sk.time_ms = f.time_ms AND sk.victim_pawn = f.victim_pawn AND sk.killer_pawn = f.killer_pawn
LEFT JOIN void vd ON vd.death_id = sk.death_id;
