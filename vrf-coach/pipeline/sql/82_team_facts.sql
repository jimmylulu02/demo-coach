-- AI2-1: local team tactics facts, using the accepted positions, kills and effect lifetimes.
CREATE OR REPLACE TEMP TABLE tf_rounds AS
SELECT m.match_id, r.round_number, a.team AS attack, d.team AS defense,
       r.buy_end_ms, r.end_ms, r.defuse_ms, a.plant_ms, a.plant_site,
       a.exec_site, a.exec_ms, a.exec_class, a.fake_site,
       r.buy_end_ms + 1000 * x.t_entry AS group_ms,
       t.supported
FROM rounds r JOIN round_tactics a ON r.round_number = a.round_number AND a.side = 'attack'
JOIN round_tactics d ON r.round_number = d.round_number AND d.side = 'defense'
JOIN round_execute x ON x.round_number = r.round_number
CROSS JOIN match m CROSS JOIN tactic_meta t;

CREATE OR REPLACE TEMP TABLE tf_players AS
SELECT player_state, team, agent_en, agent_role, team || ' ' || agent_en AS player
FROM players;

CREATE OR REPLACE TEMP TABLE tf_utility AS
SELECT u.round_number, u.team, u.player_state, p.player, u.kind, u.lane, u.time_ms
FROM tactic_utility u JOIN tf_rounds r USING (round_number)
JOIN tf_players p USING (player_state)
WHERE pf_counted(u.kind) AND u.time_ms < r.end_ms;

CREATE OR REPLACE TEMP TABLE tf_active AS
SELECT s.round_number, p.team, s.lane, s.time_ms, a.on_t, a.off_t
FROM pf_effect_source s JOIN replay_utility_active a USING (round_number, util_seq)
JOIN tf_players p USING (player_state)
WHERE pf_counted(s.kind);

-- The high-frequency callout lookup only sees the second preceding each candidate.
CREATE OR REPLACE TEMP TABLE tf_entries AS
WITH windows AS (
    SELECT r.round_number, r.exec_site, r.exec_ms - 5000 AS w0, r.group_ms + 10000 AS w1,
           p.player_state, p.player, p.agent_role
    FROM tf_rounds r JOIN tf_players p ON p.team = r.attack
    WHERE r.supported AND r.exec_ms IS NOT NULL
), prior AS (
    SELECT w.*, coalesce(s.t_ms > w.w0 - 1000 AND s.lane = w.exec_site AND s.zone = 'defense',
                         false) AS pre_in
    FROM windows w ASOF LEFT JOIN tactic_pos s ON w.round_number = s.round_number
        AND w.player_state = s.player_state AND w.w0 >= s.t_ms
), ticks AS (
    SELECT p.round_number, p.player_state, p.exec_site, min(s.t_ms) AS sample_ms
    FROM prior p JOIN tactic_pos s USING (round_number, player_state)
    WHERE NOT p.pre_in AND s.t_ms > p.w0 AND s.t_ms <= p.w1
      AND s.lane = p.exec_site AND s.zone = 'defense'
    GROUP BY ALL
), candidates AS MATERIALIZED (
    SELECT t.round_number, t.player_state, t.exec_site, m.time_ms, m.pos_x, m.pos_y
    FROM ticks t JOIN player_movement m ON m.player_state = t.player_state
        AND m.time_ms > t.sample_ms - 1000 AND m.time_ms <= t.sample_ms
), refined AS (
    SELECT c.round_number, c.player_state, min(c.time_ms) AS entry_ms
    FROM candidates c JOIN callout_zones z ON z.callout_id = nearest_callout(c.pos_x, c.pos_y)
    WHERE z.lane = c.exec_site AND z.zone = 'defense'
    GROUP BY 1, 2
), times AS (
    SELECT p.round_number, p.player_state, p.player, p.agent_role, p.pre_in,
           coalesce(f.entry_ms, t.sample_ms) AS entry_ms
    FROM prior p LEFT JOIN ticks t USING (round_number, player_state)
    LEFT JOIN refined f USING (round_number, player_state)
)
SELECT *, CASE WHEN NOT pre_in THEN row_number() OVER (
    PARTITION BY round_number, pre_in ORDER BY entry_ms, player_state)::INTEGER END AS entry_order
FROM times t
WHERE t.pre_in OR pf_alive(t.player_state, t.entry_ms);

CREATE OR REPLACE TABLE team_entrants AS
SELECT r.match_id, e.round_number, r.attack AS team, e.entry_order, e.player, e.pre_in,
       e.entry_ms, CASE WHEN e.entry_ms IS NOT NULL THEN round_clock(e.entry_ms - r.buy_end_ms) END AS entry_clock
FROM tf_entries e JOIN tf_rounds r USING (round_number);

CREATE OR REPLACE TABLE team_exec_facts AS
WITH executions AS (
    SELECT * FROM tf_rounds WHERE supported AND exec_ms IS NOT NULL
), exec_effects AS (
    SELECT r.round_number, list(DISTINCT u.kind ORDER BY u.kind) AS kinds,
           count(DISTINCT u.player_state)::INTEGER AS util_players
    FROM executions r JOIN tf_utility u ON u.round_number = r.round_number
        AND u.team = r.attack AND u.lane = r.exec_site
        AND u.time_ms BETWEEN r.exec_ms - 8000 AND r.exec_ms + 10000 AND u.kind <> 'trap'
    GROUP BY r.round_number
), first_entry AS (
    SELECT e.round_number, e.player_state, e.player, e.agent_role, e.entry_ms,
           s.entry_ms AS second_ms, r.exec_site, r.attack AS team
    FROM tf_entries e JOIN executions r USING (round_number)
    LEFT JOIN tf_entries s ON s.round_number = e.round_number AND s.entry_order = 2
    WHERE e.entry_order = 1
), entry_effects AS (
    SELECT e.round_number,
           min(u.time_ms) FILTER (teammate_support) AS first_support_ms,
           max(u.time_ms) FILTER (teammate_support) AS last_support_ms,
           list(DISTINCT u.kind ORDER BY u.kind) FILTER (teammate_support) AS support_kinds,
           list(DISTINCT u.player ORDER BY u.player) FILTER (teammate_support) AS support_by,
           coalesce(bool_or(u.player_state = e.player_state), false) AS own_effect,
           coalesce(bool_or(u.player_state <> e.player_state AND u.kind IN ('flash', 'stun')
                            AND u.time_ms >= e.entry_ms - 2000), false) AS flash_for,
           coalesce(bool_or(u.player_state = e.player_state AND u.kind IN ('flash', 'stun')
                            AND u.time_ms >= e.entry_ms - 3000), false) AS self_flash
    FROM first_entry e LEFT JOIN LATERAL (
        SELECT u.*, u.player_state <> e.player_state AND u.time_ms <= e.entry_ms AS teammate_support
        FROM tf_utility u WHERE u.round_number = e.round_number AND u.team = e.team AND u.lane = e.exec_site
          AND u.kind <> 'trap' AND u.time_ms BETWEEN e.entry_ms - 15000 AND e.entry_ms + 1000
    ) u ON true
    GROUP BY e.round_number
), nearby AS (
    SELECT e.round_number, e.player_state AS entrant, p.player_state, m.pos_x, m.pos_y, m.pos_z
    FROM first_entry e JOIN tf_players p ON p.team = e.team
    JOIN player_movement m ON m.player_state = p.player_state
        AND m.time_ms BETWEEN e.entry_ms - 200 AND e.entry_ms
    WHERE p.player_state = e.player_state OR pf_alive(p.player_state, e.entry_ms)
    QUALIFY row_number() OVER (PARTITION BY e.round_number, p.player_state ORDER BY m.time_ms DESC) = 1
), closest AS (
    SELECT a.round_number, min(sqrt(
        (a.pos_x - b.pos_x) ^ 2 + (a.pos_y - b.pos_y) ^ 2 + (a.pos_z - b.pos_z) ^ 2
    )) / 100 AS mate_m
    FROM nearby a JOIN nearby b USING (round_number)
    WHERE a.player_state = a.entrant AND b.player_state <> a.entrant
    GROUP BY a.round_number
)
SELECT r.match_id, r.round_number, r.attack AS team, r.exec_site AS site,
       r.exec_class AS class, r.exec_ms, round_clock(r.exec_ms - r.buy_end_ms) AS exec_clock, r.fake_site,
       coalesce(u.kinds, []) AS exec_kinds, coalesce(u.util_players, 0) AS exec_util_players,
       e.player AS entry_first, e.agent_role AS entry_role, e.entry_ms,
       CASE WHEN e.entry_ms IS NOT NULL THEN greatest(0, 100000 - (e.entry_ms - r.buy_end_ms)) END AS entry_clock_ms,
       (e.entry_ms - s.first_support_ms) / 1000.0 AS entry_support_s,
       (e.entry_ms - s.last_support_ms) / 1000.0 AS entry_support_last_s,
       CASE WHEN e.entry_ms IS NOT NULL THEN coalesce(s.support_kinds, []) END AS entry_support_kinds,
       CASE WHEN e.entry_ms IS NOT NULL THEN coalesce(s.support_by, []) END AS entry_support_by,
       s.first_support_ms IS NULL AND NOT s.own_effect AS entry_dry,
       s.first_support_ms IS NULL AND s.own_effect AS entry_self_only,
       s.flash_for AS entry_flash_for, s.self_flash AS entry_self_flash,
       (e.second_ms - e.entry_ms) / 1000.0 AS entry_second_s,
       round_even(c.mate_m, 1) AS entry_mate_m,
       (d.time_ms - e.entry_ms) / 1000.0 AS entry_died_s,
       d.traded AS entry_traded_3s,
       CASE WHEN d.time_ms IS NOT NULL THEN EXISTS (
           SELECT 1 FROM kill_events k WHERE k.round_number = e.round_number AND k.victim = d.killer
             AND k.killer_team = e.team AND k.time_ms > d.time_ms AND k.time_ms <= d.time_ms + 5000
       ) END AS entry_traded_5s,
       CASE WHEN e.entry_ms IS NOT NULL THEN EXISTS (
           SELECT 1 FROM kill_events k WHERE k.round_number = e.round_number AND k.killer = e.player_state
             AND k.time_ms BETWEEN e.entry_ms - 2000 AND e.entry_ms + 5000
       ) END AS entry_kill
FROM executions r LEFT JOIN exec_effects u USING (round_number)
LEFT JOIN first_entry e USING (round_number)
LEFT JOIN entry_effects s USING (round_number)
LEFT JOIN closest c USING (round_number)
LEFT JOIN LATERAL (
    SELECT k.time_ms, k.killer, k.traded FROM kill_events k
    WHERE k.round_number = e.round_number AND k.victim = e.player_state
      AND k.time_ms BETWEEN e.entry_ms - 500 AND e.entry_ms + 5000
    ORDER BY k.time_ms, k.kill_id LIMIT 1
) d ON true;

CREATE OR REPLACE TABLE team_round_facts AS
WITH buy AS (
    SELECT rt.round_number, rt.team,
           bool_or(coalesce(a.afk_penalized, false)) AS afk,
           count(*) FILTER (WHERE l.buy_tier = 'full' AND NOT coalesce(a.afk_penalized, false)) AS full_tier,
           count(*) FILTER (WHERE l.buy_tier = 'pistol' AND NOT coalesce(a.afk_penalized, false)) AS pistol_tier,
           count(*) FILTER (WHERE l.buy_tier = 'light' AND NOT coalesce(a.afk_penalized, false)) AS light_tier
    FROM round_tactics rt JOIN tf_players p ON p.team = rt.team
    LEFT JOIN loadout_at_barrier l ON l.round_number = rt.round_number AND l.player_state = p.player_state
    LEFT JOIN player_round_afk a ON a.round_number = rt.round_number AND a.player_state = p.player_state
    GROUP BY rt.round_number, rt.team
), defenders AS (
    SELECT r.*, p.player_state, r.buy_end_ms + 15000 AS t15
    FROM tf_rounds r JOIN tf_players p ON p.team = r.defense WHERE supported
), at15 AS (
    SELECT d.round_number, p.lane, count(*)::INTEGER AS people
    FROM defenders d ASOF LEFT JOIN tactic_pos p ON p.round_number = d.round_number
        AND d.player_state = p.player_state AND d.t15 >= p.t_ms
    WHERE d.t15 - p.t_ms <= 1000 AND pf_alive(d.player_state, d.t15)
    GROUP BY 1, 2
), sites AS (
    SELECT DISTINCT lane FROM callout_zones WHERE lane IN ('A', 'B', 'C')
), occupancy AS (
    SELECT r.round_number, s.lane, coalesce(t.people, 0) AS people,
           t.people IS NULL AND NOT EXISTS (
               SELECT 1 FROM tf_active a WHERE a.round_number = r.round_number AND a.team = r.defense
                 AND a.lane = s.lane AND a.time_ms <= r.buy_end_ms + 15000
                 AND a.on_t <= r.buy_end_ms + 15000 AND r.buy_end_ms + 15000 < a.off_t
           ) AS empty
    FROM tf_rounds r CROSS JOIN sites s LEFT JOIN at15 t USING (round_number, lane)
    WHERE r.supported AND r.end_ms >= r.buy_end_ms + 15000
), setup AS (
    SELECT round_number, map(list(lane ORDER BY lane), list(people ORDER BY lane)) AS at15,
           coalesce(list(lane ORDER BY lane) FILTER (empty), []) AS empty15
    FROM occupancy GROUP BY round_number
), at_exec AS (
    SELECT d.round_number, count(*)::INTEGER AS on_site
    FROM defenders d ASOF LEFT JOIN tactic_pos p ON p.round_number = d.round_number
        AND d.player_state = p.player_state AND d.exec_ms >= p.t_ms
    WHERE d.exec_ms - p.t_ms <= 1000 AND p.lane = d.exec_site AND pf_alive(d.player_state, d.exec_ms)
    GROUP BY d.round_number
), deaths AS (
    -- Deaths as the scoreboard counts them: enemy kills (kill_events) plus void deaths (P6-0b-fix), credited
    -- or not, which kill_events leaves out as no fight; a void death is never traded.
    SELECT round_number, team, count(*)::INTEGER AS deaths,
           count(*) FILTER (traded)::INTEGER AS deaths_traded_3s
    FROM (SELECT round_number, victim_team AS team, traded FROM kill_events WHERE NOT post_round
          UNION ALL
          SELECT k.round_number, k.victim_team, false FROM kills k JOIN rounds r USING (round_number)
          WHERE k.is_void_death AND k.victim_team IS NOT NULL AND k.time_ms <= r.end_ms)
    GROUP BY 1, 2
)
SELECT r.match_id, r.round_number, rt.team, rt.side, rt.won, rt.result,
       CASE WHEN r.round_number IN (0, 12) THEN 'pistol'
            WHEN r.round_number >= 24 THEN 'overtime'
            WHEN b.full_tier >= 4 THEN 'full'
            WHEN b.full_tier >= 2 AND b.pistol_tier >= 2 THEN 'split'
            WHEN b.full_tier = 0 AND b.light_tier <= 1 THEN 'eco'
            ELSE 'partial' END AS buy_label,
       CASE WHEN r.supported AND rt.side = 'attack' AND r.plant_ms < r.end_ms THEN EXISTS (
           SELECT 1 FROM tf_utility u WHERE u.round_number = r.round_number AND u.team = r.attack
             AND u.time_ms >= r.plant_ms
       ) END AS plant_post_util,
       CASE WHEN rt.side = 'defense' THEN s.at15 END AS def_at15,
       CASE WHEN rt.side = 'defense' THEN s.empty15 END AS def_empty15,
       CASE WHEN r.supported AND rt.side = 'defense' AND r.exec_ms IS NOT NULL
            THEN coalesce(e.on_site, 0) END AS def_on_site,
       CASE WHEN r.supported AND rt.side = 'defense' AND r.exec_ms IS NOT NULL THEN
           EXISTS (SELECT 1 FROM tf_active a WHERE a.round_number = r.round_number AND a.team = r.defense
               AND a.lane = r.exec_site AND a.time_ms <= r.exec_ms AND a.on_t <= r.exec_ms AND r.exec_ms < a.off_t)
           OR EXISTS (SELECT 1 FROM tf_utility u WHERE u.round_number = r.round_number AND u.team = r.defense
               AND u.lane = r.exec_site AND u.time_ms BETWEEN r.exec_ms - 10000 AND r.exec_ms + 10000)
       END AS def_util,
       coalesce(d.deaths, 0) AS deaths, coalesce(d.deaths_traded_3s, 0) AS deaths_traded_3s, b.afk
FROM round_tactics rt JOIN tf_rounds r USING (round_number)
JOIN buy b USING (round_number, team) LEFT JOIN deaths d USING (round_number, team)
LEFT JOIN setup s USING (round_number) LEFT JOIN at_exec e USING (round_number);

CREATE OR REPLACE TABLE team_left_early AS
WITH rotations AS (
    SELECT r.match_id, o.round_number, r.attack, r.defense AS team, p.player_state AS defender_state,
           p.player AS defender,
           o.from_lane, o.to_lane, r.buy_end_ms + o.left_s * 1000 AS left_ms, o.arrived_ms
    FROM tactic_def_rotations o JOIN tf_rounds r USING (round_number)
    JOIN tf_players p USING (player_state)
    WHERE r.supported AND NOT o.after_plant AND o.arrived_ms < r.exec_ms AND o.from_lane = r.exec_site
), positions AS (
    SELECT o.round_number, o.defender_state, o.left_ms, o.arrived_ms, o.to_lane, p.player_state, s.t_ms, s.lane
    FROM rotations o JOIN tf_players p ON p.team = o.attack
    ASOF LEFT JOIN tactic_pos s ON s.round_number = o.round_number
        AND s.player_state = p.player_state AND o.left_ms >= s.t_ms
), signals AS (
    SELECT round_number, defender_state, left_ms, arrived_ms, count(*)::INTEGER AS attackers_seen
    FROM positions p
    WHERE p.lane = p.to_lane AND p.left_ms - p.t_ms <= 1000 AND pf_alive(p.player_state, p.left_ms)
    GROUP BY 1, 2, 3, 4
)
SELECT o.match_id, o.round_number, o.team, o.defender, o.from_lane, o.to_lane, o.left_ms, o.arrived_ms,
       coalesce(s.attackers_seen, 0) AS attackers_seen,
       EXISTS (SELECT 1 FROM tf_utility u WHERE u.round_number = o.round_number AND u.team = o.attack
           AND u.lane = o.to_lane AND u.time_ms BETWEEN o.left_ms - 10000 AND o.left_ms) AS att_util_there
FROM rotations o LEFT JOIN signals s USING (round_number, defender_state, left_ms, arrived_ms);

CREATE OR REPLACE TEMP TABLE tf_retake_players AS
WITH candidates AS (
    SELECT r.match_id, r.round_number, r.defense AS team, r.plant_ms, r.plant_site, r.end_ms, p.player_state, p.player
    FROM tf_rounds r JOIN tf_players p ON p.team = r.defense
    WHERE r.supported AND r.plant_ms < r.end_ms AND pf_alive(p.player_state, r.plant_ms)
), anchored AS (
    SELECT c.*, coalesce(c.plant_ms - s.t_ms <= 1000 AND s.lane = c.plant_site, false) AS anchor
    FROM candidates c ASOF LEFT JOIN tactic_pos s ON c.round_number = s.round_number
        AND c.player_state = s.player_state AND c.plant_ms >= s.t_ms
), arrivals AS (
    SELECT a.round_number, a.player_state, min(s.t_ms) AS arrival_ms
    FROM anchored a JOIN tactic_pos s USING (round_number, player_state)
    WHERE NOT a.anchor AND s.lane = a.plant_site AND s.zone = 'defense'
      AND s.t_ms > a.plant_ms AND s.t_ms < a.end_ms AND pf_alive(a.player_state, s.t_ms)
    GROUP BY 1, 2
)
SELECT a.*, s.arrival_ms, CASE WHEN s.arrival_ms IS NOT NULL THEN row_number() OVER (
    PARTITION BY a.round_number ORDER BY s.arrival_ms NULLS LAST, a.player_state
)::INTEGER END AS arrival_order
FROM anchored a LEFT JOIN arrivals s USING (round_number, player_state);

CREATE OR REPLACE TABLE team_retake_arrivals AS
SELECT match_id, round_number, team, arrival_order, player, arrival_ms,
       (arrival_ms - plant_ms) / 1000.0 AS arrival_s
FROM tf_retake_players WHERE arrival_ms IS NOT NULL;

CREATE OR REPLACE TABLE team_retake_facts AS
WITH overview AS (
    SELECT match_id, round_number, team, plant_ms, plant_site, end_ms,
           count(*)::INTEGER AS alive, count(*) FILTER (anchor)::INTEGER AS anchors,
           coalesce(list(player ORDER BY player) FILTER (anchor), []) AS anchor_players,
           min(player_state) FILTER (arrival_order = 1) AS first_player,
           min(arrival_ms) FILTER (arrival_order = 1) AS first_ms,
           min(arrival_ms) FILTER (arrival_order = 2) AS second_ms
    FROM tf_retake_players GROUP BY 1, 2, 3, 4, 5, 6
)
SELECT o.match_id, o.round_number, o.team, o.plant_site, o.plant_ms, o.alive, o.anchors, o.anchor_players,
       CASE WHEN o.first_ms IS NOT NULL THEN EXISTS (
           SELECT 1 FROM tf_utility u WHERE u.round_number = o.round_number AND u.team = o.team
             AND u.lane = o.plant_site AND u.time_ms BETWEEN o.plant_ms AND o.first_ms
       ) END AS util_before,
       CASE WHEN o.first_ms IS NOT NULL THEN EXISTS (
           SELECT 1 FROM kill_events k WHERE k.round_number = o.round_number AND k.victim = o.first_player
             AND k.time_ms >= o.first_ms - 1000 AND k.time_ms < coalesce(o.second_ms, o.end_ms)
       ) END AS first_alone,
       r.defuse_ms IS NOT NULL AS defused
FROM overview o JOIN tf_rounds r USING (round_number);

CREATE OR REPLACE TABLE team_comp AS
SELECT m.match_id, p.team, p.player, p.agent_en AS agent, p.agent_role AS role
FROM tf_players p CROSS JOIN match m WHERE p.team IN ('Red', 'Blue');

DROP TABLE tf_retake_players;
DROP TABLE tf_entries;
DROP TABLE tf_active;
DROP TABLE tf_utility;
DROP TABLE tf_players;
DROP TABLE tf_rounds;
