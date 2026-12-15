-- match: one row describing the replay, plus flags for matches a report should warn about.

CREATE OR REPLACE TABLE match AS
WITH m AS (
    SELECT friendly_name AS match_id,
           regexp_extract(replay_build, 'release-([0-9.]+)$', 1) AS build,
           duration_ms,
           -- UE FDateTime: 100 ns ticks since 0001-01-01 UTC. Naive TIMESTAMP in UTC (no ICU needed).
           make_timestamp(((timestamp_ticks - 621355968000000000) // 10)::BIGINT) AS started_at_utc,
           level_names_and_times[1].name AS map_url
    FROM manifest
), mode AS (
    SELECT CASE WHEN bool_or(group_path LIKE '/Game/GameModes/Bomb/BombGameState.%') THEN 'bomb'
                WHEN bool_or(group_path ILIKE '%Swiftplay%GameState%') THEN 'swiftplay'
                ELSE 'unknown' END AS game_mode,
           arg_max(value_str, file_row_number) FILTER (WHERE field_name = 'MatchState') AS final_match_state
    FROM fields WHERE group_path LIKE '%GameState%'
), tiers AS (
    -- Evidence for the queue: unrated lobbies replicate CompetitiveTier = -1 for everyone,
    -- competitive lobbies the real tier (unranked accounts send nothing = 0). Inferred, see spec.
    SELECT count(*) FILTER (WHERE competitive_tier_sent AND competitive_tier = -1) AS tier_minus_one,
           count(*) FILTER (WHERE competitive_tier > 0) AS tier_positive,
           count(*) FILTER (WHERE NOT competitive_tier_sent) AS tier_unsent,
           count(*) AS n_players,
           count(*) FILTER (WHERE team = 'Red') AS n_red,
           count(*) FILTER (WHERE team = 'Blue') AS n_blue
    FROM players
), score AS (
    SELECT count(*) AS rounds_played,
           count(*) FILTER (WHERE winning_team = 'Red') AS red_score,
           count(*) FILTER (WHERE winning_team = 'Blue') AS blue_score,
           (SELECT attacker_team FROM rounds ORDER BY round_number LIMIT 1) AS first_attacker_team
    FROM rounds
), top AS (
    SELECT max(kills) AS max_kills, max(kills::DOUBLE / rounds_played) AS max_kpr FROM player_stats
), afk AS (
    SELECT count(*) FILTER (WHERE afk_penalized) AS afk_player_rounds FROM player_round_afk
)
SELECT m.match_id, m.build, m.started_at_utc, m.duration_ms,
       m.map_url, rm.codename AS map_codename, rm.name_en AS map_en, rm.name_zh AS map_zh,
       mode.game_mode, mode.final_match_state,
       CASE WHEN tiers.tier_minus_one = tiers.n_players THEN 'unrated'
            WHEN tiers.tier_positive > 0 AND tiers.tier_minus_one = 0 THEN 'competitive'
            ELSE 'unknown' END AS queue_inferred,
       tiers.n_players, tiers.n_red, tiers.n_blue, tiers.tier_unsent,
       score.rounds_played, score.red_score, score.blue_score,
       CASE WHEN score.red_score > score.blue_score THEN 'Red'
            WHEN score.blue_score > score.red_score THEN 'Blue' END AS winning_team,
       score.first_attacker_team,
       score.rounds_played > 24 AS overtime,
       top.max_kills, round(top.max_kpr, 2) AS max_kpr, afk.afk_player_rounds,
       list_filter([
           CASE WHEN mode.final_match_state IS DISTINCT FROM 'WaitingPostMatch' THEN 'incomplete_recording' END,
           CASE WHEN tiers.n_players <> 10 OR tiers.n_red <> 5 OR tiers.n_blue <> 5 THEN 'not_5v5' END,
           CASE WHEN greatest(score.red_score, score.blue_score) < 13 THEN 'ended_early' END,
           CASE WHEN least(score.red_score, score.blue_score) = 0 THEN 'shutout' END,
           CASE WHEN top.max_kpr >= 2.5 THEN 'kill_outlier' END,
           CASE WHEN afk.afk_player_rounds > 0 THEN 'afk_penalty' END,
           CASE WHEN mode.game_mode <> 'bomb' THEN 'unsupported_mode' END,
           CASE WHEN tiers.tier_positive > 0 AND tiers.tier_unsent > 0 THEN 'unranked_player_in_competitive' END
       ], x -> x IS NOT NULL) AS flags
FROM m CROSS JOIN mode CROSS JOIN tiers CROSS JOIN score CROSS JOIN top CROSS JOIN afk
LEFT JOIN ref_maps rm ON rm.map_url = m.map_url;
