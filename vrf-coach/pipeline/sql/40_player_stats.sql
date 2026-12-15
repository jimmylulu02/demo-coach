-- Per-player match totals. Primary sources:
--   K / D / A        BasicCombatStatsComponent.Aggregate{Kills,Deaths,Assists}, last value
--   damage           combat report (what the game shows); RPC sums kept beside it
--   hit regions      damage RPC RegionalDamage on player-on-player gun hits; combat report beside it
--   shots            magazine decreases (31_shots.sql)

CREATE OR REPLACE TABLE combat_counters AS
SELECT actor_net_guid::BIGINT AS player_state,
       arg_max(value_i64, file_row_number) FILTER (WHERE field_name = 'AggregateKills') AS kills,
       arg_max(value_i64, file_row_number) FILTER (WHERE field_name = 'AggregateDeaths') AS deaths,
       arg_max(value_i64, file_row_number) FILTER (WHERE field_name = 'AggregateAssists') AS assists
FROM fields WHERE group_path = '/Script/ShooterGame.BasicCombatStatsComponent'
GROUP BY 1;

CREATE OR REPLACE VIEW gun_categories AS
SELECT unnest(['sidearm', 'smg', 'shotgun', 'rifle', 'sniper_rifle', 'machine_gun']) AS category;

CREATE OR REPLACE TABLE player_weapon_stats AS
WITH h AS (
    SELECT damager_player_state AS player_state, weapon_en, weapon_category,
           count(*) AS hits,
           count(*) FILTER (WHERE region = 'head') AS head_hits,
           count(*) FILTER (WHERE region = 'body') AS body_hits,
           count(*) FILTER (WHERE region = 'leg') AS leg_hits,
           count(*) FILTER (WHERE killed) AS killing_blows,
           sum(damage_dealt) AS damage
    FROM player_hits WHERE damager_team IS DISTINCT FROM victim_team
    GROUP BY ALL
), s AS (
    SELECT player_state, weapon_en, weapon_category, sum(rounds_fired) AS shots
    FROM shots WHERE player_state IS NOT NULL GROUP BY ALL
)
SELECT player_state, weapon_en, weapon_category,
       coalesce(s.shots, 0) AS shots, coalesce(h.hits, 0) AS hits,
       coalesce(h.head_hits, 0) AS head_hits, coalesce(h.body_hits, 0) AS body_hits,
       coalesce(h.leg_hits, 0) AS leg_hits, coalesce(h.killing_blows, 0) AS killing_blows,
       coalesce(h.damage, 0) AS damage
FROM h FULL OUTER JOIN s USING (player_state, weapon_en, weapon_category);

CREATE OR REPLACE TABLE player_stats AS
WITH feed AS (
    SELECT p.player_state,
           (SELECT count(*) FROM kills k WHERE k.killer_player_state = p.player_state AND NOT k.is_suicide) AS feed_kills,
           (SELECT count(*) FROM kills k WHERE k.killer_player_state = p.player_state AND k.is_team_kill) AS feed_team_kills,
           (SELECT count(*) FROM kills k WHERE k.victim_player_state = p.player_state) AS feed_deaths,
           (SELECT count(*) FROM kills k WHERE k.victim_player_state = p.player_state AND k.is_suicide
              AND NOT k.is_void_death) AS feed_suicides  -- a void death counts as a death (32_kills.sql)
    FROM players p
), rpc AS (
    SELECT damager_player_state AS player_state,
           sum(damage_dealt) AS damage_dealt_rpc_all,
           sum(damage_dealt) FILTER (WHERE damager_team IS DISTINCT FROM victim_team) AS damage_dealt_rpc_enemy
    FROM player_hits GROUP BY 1
), rpc_received AS (
    SELECT victim_player_state AS player_state, sum(damage_dealt) AS damage_received_rpc
    FROM player_hits GROUP BY 1
), guns AS (
    SELECT player_state, sum(shots) AS shots_fired, sum(hits) AS gun_hits,
           sum(head_hits) AS head_hits, sum(body_hits) AS body_hits, sum(leg_hits) AS leg_hits
    FROM player_weapon_stats WHERE weapon_category IN (SELECT category FROM gun_categories)
    GROUP BY 1
), ults AS (
    -- Single source: the server's event feed (word0 = pawn).
    SELECT bo.player_state, count(*) AS ultimates_used
    FROM events e JOIN body_owner bo ON bo.character = e.word0
    WHERE e."group" = 'characterUltimateUsed' GROUP BY 1
), n AS (SELECT count(*) AS rounds_played FROM rounds)
SELECT p.player_state, p.subject, p.team, p.agent_id, p.agent_en, p.agent_zh, p.agent_role,
       p.competitive_tier,
       coalesce(cc.kills, 0) AS kills, coalesce(cc.deaths, 0) AS deaths, coalesce(cc.assists, 0) AS assists,  -- never written = 0
       f.feed_kills, f.feed_team_kills, f.feed_deaths, f.feed_suicides,
       ps.score, round(ps.score / n.rounds_played, 1) AS acs,
       cr.damage_dealt, cr.damage_received,
       round(cr.damage_dealt / n.rounds_played, 1) AS adr,
       rpc.damage_dealt_rpc_enemy, rpc.damage_dealt_rpc_all, rr.damage_received_rpc,
       coalesce(g.shots_fired, 0) AS shots_fired, coalesce(g.gun_hits, 0) AS gun_hits,
       coalesce(g.head_hits, 0) AS head_hits, coalesce(g.body_hits, 0) AS body_hits,
       coalesce(g.leg_hits, 0) AS leg_hits,
       round(100.0 * g.head_hits / nullif(g.head_hits + g.body_hits + g.leg_hits, 0), 1) AS headshot_pct,
       coalesce(crr.head_hits, 0) AS cr_head_hits, coalesce(crr.body_hits, 0) AS cr_body_hits,
       coalesce(crr.leg_hits, 0) AS cr_leg_hits,
       coalesce(u.ultimates_used, 0) AS ultimates_used,
       n.rounds_played
FROM players p CROSS JOIN n
LEFT JOIN combat_counters cc USING (player_state)
LEFT JOIN feed f USING (player_state)
LEFT JOIN player_score ps USING (player_state)
LEFT JOIN combat_report_totals cr USING (player_state)
LEFT JOIN combat_report_regions crr USING (player_state)
LEFT JOIN rpc USING (player_state)
LEFT JOIN rpc_received rr USING (player_state)
LEFT JOIN guns g USING (player_state)
LEFT JOIN ults u USING (player_state);

-- Per player per round.
CREATE OR REPLACE TABLE player_rounds AS
SELECT p.player_state, r.round_number,
       CASE WHEN r.attacker_team = p.team THEN 'attacker' ELSE 'defender' END AS side,
       (SELECT count(*) FROM kills k WHERE k.round_number = r.round_number
          AND k.killer_player_state = p.player_state AND NOT k.is_suicide) AS kills,
       (SELECT count(*) FROM kills k WHERE k.round_number = r.round_number
          AND k.victim_player_state = p.player_state) AS deaths,
       (SELECT coalesce(sum(damage_dealt), 0) FROM player_hits h WHERE h.round_number = r.round_number
          AND h.damager_player_state = p.player_state AND h.damager_team IS DISTINCT FROM h.victim_team) AS damage_rpc,
       (SELECT coalesce(sum(rounds_fired), 0) FROM shots s WHERE s.round_number = r.round_number
          AND s.player_state = p.player_state) AS shots_fired,
       e.start_money, e.spent, e.end_money, e.end_loadout_value,
       r.winning_team = p.team AS won
FROM players p CROSS JOIN rounds r
LEFT JOIN player_round_economy e ON e.player_state = p.player_state AND e.round_number = r.round_number;
