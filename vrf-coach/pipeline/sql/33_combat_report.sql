-- Combat report (the game's own after-death / end-of-round report), used as the independent
-- source for damage and hit regions. Bomb_CombatReportComponent replicates on the player's
-- OwnerExclusivePlayerInfo actor; that actor's first Owner is the player's controller, which is
-- also the PlayerState's first Owner (players.controller).
-- Arrays replicate as deltas, so each element path takes its last written value; a member never
-- written holds the UE default (0 / empty).
-- One interaction = Rounds[r].Reports[k].Interactions[i]: what this player did to / received from
-- ParticipantSubject. A spike detonation is an interaction with the player themself (999 dealt
-- and received), so totals exclude self-interactions.

CREATE OR REPLACE TABLE info_owner AS
WITH o AS (
    SELECT actor_net_guid::BIGINT AS info_actor, arg_min(value_i64, file_row_number) AS controller
    FROM fields
    WHERE group_path = '/Script/ShooterGame.OwnerExclusivePlayerInfo' AND field_name = 'Owner'
    GROUP BY 1
)
SELECT o.info_actor, p.player_state, p.subject, p.team
FROM o JOIN players p ON p.controller = o.controller;

CREATE OR REPLACE TABLE combat_report_values AS
SELECT io.player_state, f.field_name,
       arg_max(coalesce(f.value_f64, f.value_i64::DOUBLE), f.file_row_number) AS v,
       arg_max(f.value_str, f.file_row_number) AS s
FROM fields f JOIN info_owner io ON io.info_actor = f.actor_net_guid
WHERE f.group_path LIKE '%CombatReportComponent%'
GROUP BY ALL;

CREATE OR REPLACE TABLE combat_report_interactions AS
WITH e AS (
    SELECT player_state,
           regexp_extract(field_name, '^Rounds\[(\d+)\]\.Reports\[(\d+)\]\.Interactions\[(\d+)\]\.(\w+)$', 1)::INTEGER AS round_idx,
           regexp_extract(field_name, '^Rounds\[(\d+)\]\.Reports\[(\d+)\]\.Interactions\[(\d+)\]\.(\w+)$', 2)::INTEGER AS report_idx,
           regexp_extract(field_name, '^Rounds\[(\d+)\]\.Reports\[(\d+)\]\.Interactions\[(\d+)\]\.(\w+)$', 3)::INTEGER AS interaction_idx,
           regexp_extract(field_name, '^Rounds\[(\d+)\]\.Reports\[(\d+)\]\.Interactions\[(\d+)\]\.(\w+)$', 4) AS member,
           v, s
    FROM combat_report_values
    WHERE regexp_matches(field_name, '^Rounds\[\d+\]\.Reports\[\d+\]\.Interactions\[\d+\]\.(DamageDealt|DamageRecieved|HitsDealt|HitsRecieved|ParticipantSubject|ParticipantTeamName)$')
), el AS (
    SELECT player_state, round_idx, report_idx, interaction_idx,
           lower(max(s) FILTER (WHERE member = 'ParticipantSubject')) AS participant_subject,
           max(s) FILTER (WHERE member = 'ParticipantTeamName') AS participant_team_name,
           coalesce(max(v) FILTER (WHERE member = 'DamageDealt'), 0) AS damage_dealt,
           coalesce(max(v) FILTER (WHERE member = 'DamageRecieved'), 0) AS damage_received,
           coalesce(max(v) FILTER (WHERE member = 'HitsDealt'), 0) AS hits_dealt,
           coalesce(max(v) FILTER (WHERE member = 'HitsRecieved'), 0) AS hits_received
    FROM e GROUP BY ALL
)
SELECT el.*, p.player_state AS participant_player_state, p.team AS participant_team,
       el.participant_subject IS NULL AND el.damage_dealt > 0 AND el.damage_dealt = el.damage_received
         AND el.hits_dealt = el.hits_received AS looks_self,
       me.subject IS NOT NULL AND lower(me.subject) = el.participant_subject AS is_self
FROM el
LEFT JOIN players p ON lower(p.subject) = el.participant_subject
LEFT JOIN players me ON me.player_state = el.player_state;

-- Totals per player, self-interactions excluded.
CREATE OR REPLACE TABLE combat_report_totals AS
SELECT player_state,
       sum(damage_dealt) FILTER (WHERE NOT is_self) AS damage_dealt,
       sum(damage_received) FILTER (WHERE NOT is_self) AS damage_received,
       sum(hits_dealt) FILTER (WHERE NOT is_self) AS hits_dealt,
       sum(damage_dealt) FILTER (WHERE is_self) AS self_damage,
       count(*) FILTER (WHERE participant_subject IS NULL AND (damage_dealt > 0 OR damage_received > 0)) AS unattributed_interactions
FROM combat_report_interactions GROUP BY 1;

-- Dealt hits by region: Interactions[i].DealtInteractions[j].Regions[q].{Region, Hits, Damage}.
-- 13.11 renames the array to RegionalDamageInteractions[q] with the same members (P6-0b). P6-0b-fix: both names
-- are read on one normalised path (Regions); an element written under both names counts once when the values are
-- equal, and a conflict makes H0_region_names fail (90_checks.sql). Each name keeps its own last value.
-- Region uses the damage RPC's RegionalDamage enum (0 body, 1 head, 2 leg).
CREATE OR REPLACE TABLE combat_report_region_values AS
SELECT player_state,
       regexp_extract(field_name, '^(Rounds\[\d+\]\.Reports\[\d+\]\.Interactions\[\d+\])\.DealtInteractions\[\d+\]\.(?:Regions|RegionalDamageInteractions)\[\d+\]\.(\w+)$', 1) AS interaction,
       regexp_replace(regexp_extract(field_name, '^(.*)\.(\w+)$', 1), '\.RegionalDamageInteractions\[', '.Regions[') AS element,
       regexp_extract(field_name, '^(.*)\.(\w+)$', 2) AS member,
       v
FROM combat_report_values
WHERE regexp_matches(field_name, '^Rounds\[\d+\]\.Reports\[\d+\]\.Interactions\[\d+\]\.DealtInteractions\[\d+\]\.(?:Regions|RegionalDamageInteractions)\[\d+\]\.(Region|Hits|Damage)$');

CREATE OR REPLACE TABLE combat_report_region_conflicts AS
SELECT player_state, element, member, count(DISTINCT v) AS n_values
FROM combat_report_region_values GROUP BY ALL HAVING count(DISTINCT v) > 1;

CREATE OR REPLACE TABLE combat_report_regions AS
WITH el AS (
    SELECT player_state, interaction, element,
           coalesce(max(v) FILTER (WHERE member = 'Region'), 0)::INTEGER AS region_code,
           coalesce(max(v) FILTER (WHERE member = 'Hits'), 0) AS hits,
           coalesce(max(v) FILTER (WHERE member = 'Damage'), 0) AS damage
    FROM combat_report_region_values GROUP BY ALL
), selfi AS (
    SELECT player_state,
           format('Rounds[{}].Reports[{}].Interactions[{}]', round_idx, report_idx, interaction_idx) AS interaction
    FROM combat_report_interactions WHERE is_self
)
SELECT player_state,
       sum(hits) FILTER (WHERE region_code = 1) AS head_hits,
       sum(hits) FILTER (WHERE region_code = 0) AS body_hits,
       sum(hits) FILTER (WHERE region_code = 2) AS leg_hits,
       sum(hits) FILTER (WHERE region_code NOT IN (0, 1, 2)) AS other_hits,
       sum(damage) AS region_damage
FROM el ANTI JOIN selfi USING (player_state, interaction)
GROUP BY 1;
