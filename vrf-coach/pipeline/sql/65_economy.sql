-- G5 economy detectors (docs/DETECTORS.md section 5).
-- Take the last Owner write in wire order at the barrier drop, ignoring closed weapon actors.
CREATE OR REPLACE TABLE loadout_at_barrier AS
WITH wc AS (
    SELECT actor_net_guid::BIGINT AS weapon, any_value(class_path) AS class_path
    FROM actors WHERE event = 'open' GROUP BY 1
), guns AS (
    SELECT wc.weapon, rw.name_en AS weapon_en, rw.category FROM wc JOIN ref_weapons rw USING (class_path)
    WHERE rw.category IN (SELECT category FROM gun_categories)
), ow AS (
    SELECT f.file_row_number, f.time_ms::BIGINT AS time_ms, f.actor_net_guid::BIGINT AS weapon,
           f.value_i64 AS owner_pawn
    FROM fields f JOIN guns g ON g.weapon = f.actor_net_guid
    WHERE f.field_name = 'Owner' AND f.group_path NOT LIKE '%ClassNetCache'
), closed AS (
    SELECT actor_net_guid::BIGINT AS weapon, min(time_ms) AS closed_ms
    FROM actors WHERE event = 'close' GROUP BY 1
), at_drop AS (
    SELECT r.round_number, r.buy_end_ms, ow.weapon, arg_max(ow.owner_pawn, ow.file_row_number) AS owner_pawn
    FROM rounds r JOIN ow ON ow.time_ms <= r.buy_end_ms GROUP BY ALL
)
SELECT a.round_number, bo.player_state,
       max(g.weapon_en) FILTER (WHERE g.category <> 'sidearm') AS primary_weapon,
       max(g.weapon_en) FILTER (WHERE g.category = 'sidearm') AS sidearm,
       coalesce(max(wp.buy_tier) FILTER (WHERE g.category <> 'sidearm'), 'pistol') AS buy_tier
FROM at_drop a
JOIN body_owner bo ON bo.character = a.owner_pawn
JOIN guns g USING (weapon)
LEFT JOIN weapon_props wp ON wp.weapon_en = g.weapon_en
LEFT JOIN closed c USING (weapon)
WHERE c.closed_ms IS NULL OR c.closed_ms > a.buy_end_ms
GROUP BY a.round_number, bo.player_state;

-- Exclude pistol rounds and AFK-penalized player-rounds before counting teammates.
-- solo_buy: primary while at least three teammates have only sidearms.
-- solo_save: sidearm and at least 3900 start money while at least three teammates have full buys.
CREATE OR REPLACE TABLE economy_rounds AS
WITH pr AS (
    SELECT p.player_state, p.team, r.round_number, r.buy_end_ms,
           coalesce(l.buy_tier, 'pistol') AS buy_tier, l.primary_weapon, e.start_money, e.spent
    FROM players p CROSS JOIN rounds r
    LEFT JOIN loadout_at_barrier l ON l.player_state = p.player_state AND l.round_number = r.round_number
    LEFT JOIN player_round_economy e ON e.player_state = p.player_state AND e.round_number = r.round_number
    LEFT JOIN player_round_afk a ON a.player_state = p.player_state AND a.round_number = r.round_number
    WHERE r.round_number NOT IN (0, 12) AND NOT coalesce(a.afk_penalized, false)
), mates AS (
    SELECT a.player_state, a.round_number,
           count(*) FILTER (WHERE b.buy_tier = 'pistol') AS mates_pistol,
           count(*) FILTER (WHERE b.buy_tier = 'full') AS mates_full
    FROM pr a JOIN pr b ON b.team = a.team AND b.round_number = a.round_number
                          AND b.player_state <> a.player_state
    GROUP BY ALL
)
SELECT pr.*, m.mates_pistol, m.mates_full,
       CASE WHEN pr.buy_tier IN ('light', 'full') AND m.mates_pistol >= 3 THEN 'solo_buy'
            WHEN pr.buy_tier = 'pistol' AND pr.start_money >= 3900 AND m.mates_full >= 3 THEN 'solo_save'
       END AS desync
FROM pr JOIN mates m USING (player_state, round_number);

INSERT INTO detector_metrics
SELECT player_state, 'economy', 'economy.desync_pct', 100.0 * count(desync) / count(*), count(*), 8, 'lower'
FROM economy_rounds GROUP BY player_state
UNION ALL
SELECT player_state, 'economy', 'economy.solo_buys', count(*) FILTER (WHERE desync = 'solo_buy'), count(*), 0, 'none'
FROM economy_rounds GROUP BY player_state
UNION ALL
SELECT player_state, 'economy', 'economy.solo_saves', count(*) FILTER (WHERE desync = 'solo_save'), count(*), 0, 'none'
FROM economy_rounds GROUP BY player_state;

INSERT INTO detector_events
SELECT 'economy', desync, player_state, round_number, buy_end_ms, NULL, true, start_money
FROM economy_rounds WHERE desync IS NOT NULL;
