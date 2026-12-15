-- Duel and trade detectors (docs/DETECTORS.md section 3).

-- Enemy kills before round end; first shots include 50 ms of lethal-tick grace.
CREATE OR REPLACE TABLE duel_kills AS
WITH k AS (SELECT * FROM kill_events WHERE NOT post_round)
SELECT k.kill_id, k.round_number, k.time_ms, k.killer, k.victim, k.victim_side, k.weapon_en, k.gun_kill,
       k.opening, k.traded, k.trade_kill, k.victim_teammates_alive,
       (SELECT min(t.time_ms) FROM shot_target t WHERE t.player_state = k.killer AND t.target = k.victim
          AND t.time_ms BETWEEN k.time_ms - 3000 AND k.time_ms + 50) AS killer_first_ms,
       (SELECT min(t.time_ms) FROM shot_target t WHERE t.player_state = k.victim AND t.target = k.killer
          AND t.time_ms BETWEEN k.time_ms - 3000 AND k.time_ms + 50) AS victim_first_ms,
       (SELECT min(e.first_shot_ms) FROM engagements e WHERE e.player_state = k.killer AND e.target = k.victim
          AND e.kill_ms = k.time_ms) AS engagement_start_ms
FROM k;

-- Each duel has a winner and a loser; only gun-kill winners have a TTK sample.
CREATE OR REPLACE TABLE duel_sides AS
SELECT kill_id, round_number, time_ms, killer AS player_state, victim AS opponent, true AS won,
       killer_first_ms AS own_first_ms, victim_first_ms AS opp_first_ms, gun_kill, opening,
       CASE WHEN gun_kill AND engagement_start_ms IS NOT NULL THEN time_ms - engagement_start_ms END AS ttk_ms
FROM duel_kills
UNION ALL
SELECT kill_id, round_number, time_ms, victim, killer, false, victim_first_ms, killer_first_ms, gun_kill, opening, NULL
FROM duel_kills;

-- Left joins keep all players, including zero counts and rates with no samples.
INSERT INTO detector_metrics
SELECT p.player_state, 'duels', 'duels.opening_win_pct',
       100.0 * count(*) FILTER (WHERE d.won) / nullif(count(d.kill_id), 0), count(d.kill_id), 5, 'higher'
FROM players p LEFT JOIN duel_sides d ON d.player_state = p.player_state AND d.opening GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.opening_attempts', count(d.kill_id), count(d.kill_id), 0, 'none'
FROM players p LEFT JOIN duel_sides d ON d.player_state = p.player_state AND d.opening GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.untraded_death_pct',
       100.0 * count(*) FILTER (WHERE NOT k.traded) / nullif(count(k.kill_id), 0), count(k.kill_id), 8, 'lower'
FROM players p LEFT JOIN duel_kills k ON k.victim = p.player_state AND k.victim_teammates_alive > 0 GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.trade_kills', count(k.kill_id), count(k.kill_id), 0, 'none'
FROM players p LEFT JOIN duel_kills k ON k.killer = p.player_state AND k.trade_kill GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.no_return_fire_pct',
       100.0 * count(*) FILTER (WHERE k.victim_first_ms IS NULL) / nullif(count(k.kill_id), 0), count(k.kill_id), 8, 'lower'
FROM players p LEFT JOIN duel_kills k ON k.victim = p.player_state AND k.gun_kill GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.mutual_win_pct',
       100.0 * count(*) FILTER (WHERE d.won) / nullif(count(d.kill_id), 0), count(d.kill_id), 8, 'higher'
FROM players p LEFT JOIN duel_sides d ON d.player_state = p.player_state AND d.gun_kill
     AND d.own_first_ms IS NOT NULL AND d.opp_first_ms IS NOT NULL
GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'duels', 'duels.ttk_ms', median(d.ttk_ms), count(d.ttk_ms), 8, 'lower'
FROM players p LEFT JOIN duel_sides d ON d.player_state = p.player_state AND d.won GROUP BY p.player_state;

-- Timeline markers share the kill time, opponent, and a NULL value.
INSERT INTO detector_events
SELECT 'duels', 'opening_death', victim, round_number, time_ms, killer, true, NULL FROM duel_kills WHERE opening
UNION ALL
SELECT 'duels', 'opening_kill', killer, round_number, time_ms, victim, false, NULL FROM duel_kills WHERE opening
UNION ALL
SELECT 'duels', 'untraded_death', victim, round_number, time_ms, killer, true, NULL
FROM duel_kills WHERE NOT traded AND victim_teammates_alive > 0
UNION ALL
SELECT 'duels', 'no_return_fire', victim, round_number, time_ms, killer, true, NULL
FROM duel_kills WHERE gun_kill AND victim_first_ms IS NULL
UNION ALL
SELECT 'duels', 'trade_kill', killer, round_number, time_ms, victim, false, NULL FROM duel_kills WHERE trade_kill;
