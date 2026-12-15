-- TD-2: the tactical detail level facts (docs/TACTICS_LEVELS.md). The pipeline creates the empty retained table and
-- three intermediate inputs (plain tables, not TEMP: the levels step reads them on a second connection while the
-- scenes and round replay steps run, PERF-1; compact drops them like every intermediate table); the app fills the
-- table during import (engine/src/levels), before the exports and the intermediate tables go. One row per (team,
-- round), round 0 = the team's match row. Readers select v alone first. The rows hold labels, callout cells, enums,
-- counts, ms and 0.1 s / 0.1 m: no coordinates, no text, no account IDs.
CREATE OR REPLACE TABLE team_levels (
    v INTEGER,               -- layout version (1)
    team VARCHAR,            -- key: the engine team and the 1-based round (0 = match row)
    round INTEGER,
    row_json VARCHAR,        -- JSON: one row of engine/src/levels/schema.json
    rules_version VARCHAR    -- team-levels/1
);

-- Every classified cast (tactic_utility) with its callout cell and its effect start: the first replay_utility_active
-- interval of the same actor (an active field such as Viper's WallActivated), else the cast time (TD-2 question 3);
-- an impact class (Raze's rocket, 75_tactics_1_base.sql utility_impacts) starts at its impact (P6-0b-fix).
CREATE OR REPLACE TABLE levels_utility AS
WITH active AS (
    SELECT s.actor_net_guid, s.time_ms, min(a.on_t) AS on_t
    FROM replay_utility_source s JOIN replay_utility_active a USING (round_number, util_seq)
    GROUP BY 1, 2
)
SELECT u.round_number, u.time_ms, coalesce(a.on_t, i.impact_ms, u.time_ms) AS effect_ms, u.player_state, u.team, u.kind,
       coalesce(u.ult, false) AS ult,
       CASE WHEN u.lane IS NOT NULL AND u.region_en IS NOT NULL THEN u.lane || '/' || u.region_en END AS cell, u.lane
FROM tactic_utility u LEFT JOIN active a ON a.actor_net_guid = u.actor_net_guid AND a.time_ms = u.time_ms
LEFT JOIN utility_impacts i ON i.actor_net_guid = u.actor_net_guid;  -- impact classes outside the replay window

-- Every kill (suicides excluded) with the victim's callout cell at the kill.
CREATE OR REPLACE TABLE levels_kills AS
SELECT k.kill_id, k.round_number, k.time_ms, k.killer, k.killer_team, k.victim, k.victim_team, k.weapon_en,
       coalesce(k.traded, false) AS traded, coalesce(k.opening, false) AS opening, coalesce(k.post_round, false) AS post_round,
       k.victim_x, k.victim_y, k.victim_z,
       CASE WHEN k.victim_x IS NOT NULL AND k.victim_y IS NOT NULL THEN
           (SELECT c.super_region || '/' || c.region_en FROM map_callouts c
            WHERE c.callout_id = nearest_callout(k.victim_x, k.victim_y)) END AS cell
FROM kill_events k WHERE k.killer IS DISTINCT FROM k.victim;

-- Active effects of counted utility (pf_effect_source x replay_utility_active, the team facts' tf_active): a site lane
-- holding one at 15 s is not "empty" (fix 2: the 15 s setup is recomputed with Life in the engine).
CREATE OR REPLACE TABLE levels_active AS
SELECT s.round_number, p.team, s.lane, s.time_ms, a.on_t, a.off_t
FROM pf_effect_source s JOIN replay_utility_active a USING (round_number, util_seq)
JOIN players p USING (player_state)
WHERE s.kind IN ('smoke', 'flash', 'molly', 'stun', 'wall', 'recon', 'trap');
