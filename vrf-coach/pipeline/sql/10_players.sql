-- players: one row per PlayerState in the manifest.
-- Team: BombPlayerState.AssignedTeamState (raw packed NetGUID) -> BaseTeamState actor
--       -> its TeamComponent (raw packed NetGUID) -> net_guids.path 'RedTeam' / 'BlueTeam'.
-- Agent: manifest playerLoadouts.characterId; cross-checked against the pawn class codename.

CREATE OR REPLACE TABLE manifest_players AS
SELECT p.actor_net_guid::BIGINT AS player_state,
       p.subject::VARCHAR AS subject,
       p.character_net_guid::BIGINT AS last_character,
       list_transform(p.character_net_guids, x -> x::BIGINT) AS characters
FROM (SELECT unnest(players) AS p FROM manifest);

-- Every body a player had (a reconnect gives a second pawn).
CREATE OR REPLACE TABLE player_bodies AS
SELECT player_state, unnest(characters) AS character FROM manifest_players;

CREATE OR REPLACE TABLE manifest_loadouts AS
WITH doc AS (
    SELECT list_filter(game_specific_data, x -> x LIKE '%playerLoadouts%')[1]::JSON AS j FROM manifest
)
SELECT lower(l->>'subject') AS subject, lower(l->>'characterId') AS agent_id
FROM (SELECT unnest(from_json(j->'playerLoadouts', '["JSON"]')) AS l FROM doc);

CREATE OR REPLACE TABLE player_state_fields AS
SELECT f.*
FROM fields f
WHERE f.actor_net_guid IN (SELECT player_state FROM manifest_players)
  AND f.group_path LIKE '%PlayerState%'
  AND f.group_path NOT LIKE '%ClassNetCache';

CREATE OR REPLACE TABLE team_states AS
WITH tc AS (
    SELECT actor_net_guid AS team_state, arg_max(packed_uint(raw_bits), file_row_number) AS team_component
    FROM fields
    WHERE group_path = '/Script/ShooterGame.BaseTeamState' AND field_name = 'TeamComponent'
    GROUP BY 1
)
SELECT tc.team_state, tc.team_component, g.path AS team_object,
       CASE g.path WHEN 'RedTeam' THEN 'Red' WHEN 'BlueTeam' THEN 'Blue' END AS team
FROM tc LEFT JOIN net_guids g ON g.net_guid = tc.team_component;

CREATE OR REPLACE TABLE players AS
WITH assigned AS (
    SELECT actor_net_guid AS player_state,
           arg_max(packed_uint(raw_bits), file_row_number) AS team_state,
           count(DISTINCT packed_uint(raw_bits)) AS team_state_values
    FROM player_state_fields WHERE field_name = 'AssignedTeamState' GROUP BY 1
), controller AS (
    SELECT actor_net_guid AS player_state, arg_min(value_i64, file_row_number) AS controller
    FROM player_state_fields WHERE field_name = 'Owner' GROUP BY 1
), tier AS (
    SELECT actor_net_guid AS player_state, arg_max(value_i64, file_row_number) AS competitive_tier
    FROM player_state_fields WHERE field_name = 'CompetitiveTier' GROUP BY 1
), pawn_class AS (
    SELECT b.player_state,
           arg_min(regexp_extract(a.class_path, '^/Game/Characters/([^/]+)/', 1), a.time_ms) AS pawn_codename
    FROM player_bodies b JOIN actors a ON a.actor_net_guid = b.character AND a.event = 'open'
    GROUP BY 1
)
SELECT mp.player_state, mp.subject, mp.characters, c.controller,
       ts.team, a.team_state, a.team_state_values,
       l.agent_id, ra.name_en AS agent_en, ra.name_zh AS agent_zh, ra.role AS agent_role,
       ra.codename AS agent_codename, pc.pawn_codename,
       coalesce(t.competitive_tier, 0) AS competitive_tier,  -- absent = UE default 0
       t.competitive_tier IS NOT NULL AS competitive_tier_sent
FROM manifest_players mp
LEFT JOIN assigned a USING (player_state)
LEFT JOIN team_states ts ON ts.team_state = a.team_state
LEFT JOIN controller c USING (player_state)
LEFT JOIN tier t USING (player_state)
LEFT JOIN pawn_class pc USING (player_state)
LEFT JOIN manifest_loadouts l ON l.subject = lower(mp.subject)
LEFT JOIN ref_agents ra ON ra.agent_id = l.agent_id;

-- character NetGUID -> player
CREATE OR REPLACE TABLE body_owner AS
SELECT b.character, b.player_state, p.team FROM player_bodies b JOIN players p USING (player_state);
