-- checks: every derived field against an independent source in the same replay.
-- status: 'ok'; 'known' = a documented discrepancy class (docs/PIPELINE_SPEC.md, "Known
-- differences"), reported but accepted; 'fail' = unexplained, the host must stop and report.
-- item never carries an account ID (player rows are named "<team> <agent>").

CREATE OR REPLACE TABLE player_labels AS
SELECT player_state, coalesce(team, '?') || ' ' || coalesce(agent_en, '?') AS label, agent_codename
FROM players;

CREATE OR REPLACE MACRO check_status(cond) AS CASE WHEN cond THEN 'ok' ELSE 'fail' END;

CREATE OR REPLACE TABLE checks (check_id VARCHAR, item VARCHAR, expected VARCHAR, actual VARCHAR, status VARCHAR);

-- P1 lobby shape.
INSERT INTO checks
SELECT 'P1_5v5', 'match', '10 players, 5 Red / 5 Blue',
       format('{} players, {} Red / {} Blue', count(*), count(*) FILTER (WHERE team = 'Red'),
              count(*) FILTER (WHERE team = 'Blue')),
       check_status(count(*) = 10 AND count(*) FILTER (WHERE team = 'Red') = 5
                    AND count(*) FILTER (WHERE team = 'Blue') = 5)
FROM players;

-- P2 team assignment resolves and never changes.
INSERT INTO checks
SELECT 'P2_team', l.label, 'one team state, Red/Blue', format('{} state(s), {}', p.team_state_values, p.team),
       check_status(p.team_state_values = 1 AND p.team IN ('Red', 'Blue'))
FROM players p JOIN player_labels l USING (player_state);

-- P3 agent: manifest characterId vs the spawned pawn's class codename.
INSERT INTO checks
SELECT 'P3_agent', l.label, p.agent_codename, p.pawn_codename,
       check_status(lower(p.agent_codename) = lower(p.pawn_codename))
FROM players p JOIN player_labels l USING (player_state);

-- P4 combat report maps to exactly one player each.
INSERT INTO checks
SELECT 'P4_combat_report_owner', 'match', '10 info actors -> 10 distinct players',
       format('{} -> {}', count(*), count(DISTINCT player_state)),
       check_status(count(*) = 10 AND count(DISTINCT player_state) = 10)
FROM info_owner;

-- R1 every played round has a result and phase times in order.
INSERT INTO checks
SELECT 'R1_round_complete', 'round ' || round_number, 'result + start < buy_end < end',
       format('{} {} {} / {} {} {}', winning_team, winning_role, result, start_ms, buy_end_ms, end_ms),
       check_status(winning_team IN ('Red', 'Blue') AND winning_role IN ('attacker', 'defender')
                    AND start_ms < buy_end_ms AND buy_end_ms < end_ms)
FROM rounds;

-- R0 the match has at least one round with a result. A row only when it fails: with no round, R1 has no row
-- and R2 alone could not tell a missing round from a 0:0 score.
INSERT INTO checks
SELECT 'R0_rounds_played', 'match', '>= 1 round with a result', format('{} rounds, {} with a result', count(*),
       count(*) FILTER (WHERE winning_team IN ('Red', 'Blue'))), 'fail'
FROM rounds HAVING count(*) FILTER (WHERE winning_team IN ('Red', 'Blue')) = 0;

-- R2 score from RoundResults vs BaseTeamState.Wins (raw Int32, last value; never written = 0). One row per team,
-- with or without rounds.
-- Known (P6-0b, narrowed in P6-0b-fix): a recording can stop before the last round's Wins write (it comes
-- ~380-430 ms after the round ends). All of: the last round's winner is exactly one short; its last Wins write is
-- not after that round's end; the recording ends within 2 s of it; RoundResults gives a finished match by the
-- standard rule (the winner reaches 13 with the other team at most 11, or after 12:12 leads by 2; the pipeline
-- does not know another win target, so a Swiftplay match never qualifies); and the other team's Wins equals its
-- RoundResults count. The score is RoundResults' (as everywhere else). Otherwise a difference still fails.
INSERT INTO checks
WITH wins AS (
    SELECT ts.team, coalesce(arg_max(le_i32(f.raw_bits), f.file_row_number), 0) AS wins,
           max(f.time_ms) AS last_write_ms
    FROM team_states ts LEFT JOIN fields f
      ON f.actor_net_guid = ts.team_state AND f.group_path = '/Script/ShooterGame.BaseTeamState'
     AND f.field_name = 'Wins'
    GROUP BY 1
), rr AS (
    SELECT winning_team AS team, count(*) AS won FROM rounds GROUP BY 1
), last_round AS (
    SELECT winning_team, end_ms, (SELECT duration_ms FROM match) - end_ms AS tail_ms
    FROM rounds ORDER BY round_number DESC LIMIT 1
), j AS (
    SELECT w.team, w.wins, w.last_write_ms, coalesce(rr.won, 0) AS won, l.winning_team, l.end_ms, l.tail_ms,
           coalesce((SELECT r2.won FROM rr r2 WHERE r2.team <> w.team), 0) AS other_won,
           (SELECT w2.wins FROM wins w2 WHERE w2.team <> w.team) AS other_wins
    FROM wins w LEFT JOIN rr USING (team) LEFT JOIN last_round l ON true
), k AS (
    SELECT *, won <> wins AND winning_team = team AND won = wins + 1
              AND coalesce(last_write_ms, 0) <= end_ms AND tail_ms BETWEEN 0 AND 2000
              AND ((won = 13 AND other_won <= 11) OR (other_won >= 12 AND won = other_won + 2))
              AND other_wins = other_won AS known
    FROM j
)
SELECT 'R2_score', team, won::VARCHAR,
       CASE WHEN known THEN format('{} (last round''s write not recorded: recording ends {} ms after the round)', wins, tail_ms)
            ELSE wins::VARCHAR END,
       CASE WHEN won = wins THEN 'ok' WHEN known THEN 'known' ELSE 'fail' END
FROM k;

-- R3 attacking side from RoundResults vs BaseTeamState.TeamRole as of the barrier drop.
INSERT INTO checks
WITH role_at AS (
    SELECT r.round_number, r.attacker_team,
           (SELECT arg_max(w.team, w.file_row_number) FROM team_role_writes w
             WHERE w.role = 'attacker' AND w.t <= r.buy_end_ms
               AND w.file_row_number = (SELECT max(w2.file_row_number) FROM team_role_writes w2
                                        WHERE w2.team = w.team AND w2.t <= r.buy_end_ms)) AS role_attacker
    FROM rounds r
)
SELECT 'R3_attacker_side', 'round ' || round_number, attacker_team, role_attacker,
       check_status(attacker_team = role_attacker)
FROM role_at;

-- K1 kill counter vs kill feed (counter excludes suicides and team kills).
INSERT INTO checks
SELECT 'K1_kills', l.label, (s.feed_kills - s.feed_team_kills)::VARCHAR, s.kills::VARCHAR,
       check_status(s.kills = s.feed_kills - s.feed_team_kills)
FROM player_stats s JOIN player_labels l USING (player_state);

-- K2 death counter vs kill feed. The counter excludes suicides (spike), except that a
-- Clove ("Smonk") self-kill can count: her ultimate expiring is a self-kill and a death.
-- A void death (Abyss) is a death and not a suicide here (32_kills.sql).
INSERT INTO checks
SELECT 'K2_deaths', l.label,
       format('{} (+{} suicide)', s.feed_deaths - s.feed_suicides, s.feed_suicides), s.deaths::VARCHAR,
       CASE WHEN s.deaths = s.feed_deaths - s.feed_suicides THEN 'ok'
            WHEN l.agent_codename = 'Smonk' AND s.deaths > s.feed_deaths - s.feed_suicides
                 AND s.deaths <= s.feed_deaths THEN 'known'
            ELSE 'fail' END
FROM player_stats s JOIN player_labels l USING (player_state);

-- K3 killing blows on player bodies pair one to one with the kill feed.
INSERT INTO checks
SELECT 'K3_killing_blows', 'match', (SELECT count(*) FROM kills WHERE victim_player_state IS NOT NULL)::VARCHAR,
       count(*)::VARCHAR,
       check_status(count(*) = (SELECT count(*) FROM kills WHERE victim_player_state IS NOT NULL))
FROM damage_events WHERE killed AND victim_player_state IS NOT NULL;

-- D1 damage per (dealer, victim): damage RPC vs combat report. Damage to a KAY/O ("Grenadier")
-- can be missing from the combat report (downed state during his ultimate, hypothesis).
INSERT INTO checks
WITH r AS (
    SELECT damager_player_state AS ps, victim_player_state AS v, sum(damage_dealt) AS dmg
    FROM player_hits GROUP BY 1, 2
), c AS (
    SELECT player_state AS ps, participant_player_state AS v, sum(damage_dealt) AS dmg
    FROM combat_report_interactions WHERE NOT is_self AND participant_player_state IS NOT NULL
    GROUP BY 1, 2
), j AS (
    SELECT coalesce(r.ps, c.ps) AS ps, coalesce(r.v, c.v) AS v,
           coalesce(r.dmg, 0) AS rpc, coalesce(c.dmg, 0) AS cr
    FROM r FULL OUTER JOIN c ON r.ps = c.ps AND r.v = c.v
)
SELECT 'D1_damage_pair', ld.label || ' -> ' || lv.label, round(j.rpc, 1)::VARCHAR, round(j.cr, 1)::VARCHAR,
       CASE WHEN abs(j.rpc - j.cr) <= 1 THEN 'ok'
            WHEN lv.agent_codename = 'Grenadier' AND j.rpc > j.cr THEN 'known'
            ELSE 'fail' END
FROM j JOIN player_labels ld ON ld.player_state = j.ps JOIN player_labels lv ON lv.player_state = j.v;

-- H1 head / body / leg hits: damage RPC (all damage sources) vs combat report regions.
-- Body and leg hits on a downed KAY/O share D1's known gap.
INSERT INTO checks
WITH r AS (
    SELECT damager_player_state AS player_state,
           count(*) FILTER (WHERE region = 'head') AS head,
           count(*) FILTER (WHERE region = 'body') AS body,
           count(*) FILTER (WHERE region = 'leg') AS leg
    FROM player_hits GROUP BY 1
), kayo_gap AS (
    SELECT DISTINCT split_part(item, ' -> ', 1) AS label FROM checks
    WHERE check_id = 'D1_damage_pair' AND status = 'known'
)
SELECT 'H1_hit_regions', l.label,
       format('{}/{}/{}', coalesce(r.head, 0), coalesce(r.body, 0), coalesce(r.leg, 0)),
       format('{}/{}/{}', coalesce(c.head_hits, 0)::INTEGER, coalesce(c.body_hits, 0)::INTEGER, coalesce(c.leg_hits, 0)::INTEGER),
       CASE WHEN coalesce(r.head, 0) = coalesce(c.head_hits, 0) AND coalesce(r.body, 0) = coalesce(c.body_hits, 0)
                 AND coalesce(r.leg, 0) = coalesce(c.leg_hits, 0) THEN 'ok'
            WHEN coalesce(r.head, 0) = coalesce(c.head_hits, 0) AND l.label IN (SELECT label FROM kayo_gap)
                 AND coalesce(r.body, 0) + coalesce(r.leg, 0) > coalesce(c.body_hits, 0) + coalesce(c.leg_hits, 0) THEN 'known'
            ELSE 'fail' END
FROM players p JOIN player_labels l USING (player_state)
LEFT JOIN r USING (player_state) LEFT JOIN combat_report_regions c USING (player_state);

-- H0 combat report region names (P6-0b-fix): an element written as both Regions and RegionalDamageInteractions
-- must hold equal values. A row only when it fails, so a replay with one name (all known ones) is unchanged.
INSERT INTO checks
SELECT 'H0_region_names', l.label, 'one value per region element and member',
       format('{} element member(s) differ between Regions and RegionalDamageInteractions', count(*)), 'fail'
FROM combat_report_region_conflicts c JOIN player_labels l USING (player_state)
GROUP BY l.label;

-- S1 shots: every gun hit should follow a magazine decrease on the same weapon (<= 50 ms).
INSERT INTO checks
WITH h AS (
    SELECT h.*, EXISTS (SELECT 1 FROM shots s WHERE s.weapon_net_guid = h.weapon_net_guid
                         AND s.time_ms BETWEEN h.time_ms - 50 AND h.time_ms + 50) AS has_shot
    FROM player_hits h WHERE h.weapon_category IN (SELECT category FROM gun_categories)
)
SELECT 'S1_hits_have_shot', 'match', '>= 99.5% of gun hits',
       format('{}/{}', count(*) FILTER (WHERE has_shot), count(*)),
       check_status(count(*) FILTER (WHERE has_shot) >= 0.995 * count(*))
FROM h;

-- S2 the shooter resolved from the weapon's Owner equals the damage RPC's damager.
-- Known (P6-0b, narrowed in P6-0b-fix): a hit is ambiguous only when its weapon has an Owner write in the same
-- millisecond that changes the owner (value differs from the previous write, in file order: the gun dropped or
-- changed hands), and the resolved shooter or the damager is the owner before or after that write. Only when all
-- hits miss the bar: the ambiguous ones are left out, some hits must remain and reach 99.5 %, and at most
-- max(3, 1 % of the gun hits) may be left out.
INSERT INTO checks
WITH owner_change AS (
    SELECT w.weapon_net_guid, f.time_ms::BIGINT AS time_ms, w.owner, w.prev_owner
    FROM (SELECT *, lag(owner) OVER (PARTITION BY weapon_net_guid ORDER BY file_row_number) AS prev_owner
          FROM weapon_owner_writes) w
    JOIN fields f USING (file_row_number)
    WHERE w.owner IS DISTINCT FROM w.prev_owner
), h AS (
    SELECT h.damager_player_state, s.player_state AS shooter,
           EXISTS (SELECT 1 FROM owner_change o
                   LEFT JOIN body_owner b0 ON b0.character = o.prev_owner
                   LEFT JOIN body_owner b1 ON b1.character = o.owner
                   WHERE o.weapon_net_guid = h.weapon_net_guid AND o.time_ms = h.time_ms
                     AND (s.player_state IN (b0.player_state, b1.player_state)
                          OR h.damager_player_state IN (b0.player_state, b1.player_state))) AS ambiguous
    FROM player_hits h
    ASOF JOIN shots s ON s.weapon_net_guid = h.weapon_net_guid AND h.time_ms + 50 >= s.time_ms
    WHERE h.weapon_category IN (SELECT category FROM gun_categories)
), n AS (
    SELECT count(*) AS hits, count(*) FILTER (WHERE shooter = damager_player_state) AS same,
           count(*) FILTER (WHERE ambiguous) AS amb,
           count(*) FILTER (WHERE NOT ambiguous) AS clear_hits,
           count(*) FILTER (WHERE NOT ambiguous AND shooter = damager_player_state) AS clear_same
    FROM h
)
SELECT 'S2_shooter', 'match', '>= 99.5% of gun hits',
       CASE WHEN same >= 0.995 * hits THEN format('{}/{}', same, hits)
            ELSE format('{}/{}; {}/{} without {} hit(s) in the same ms as an Owner change', same, hits, clear_same, clear_hits, amb) END,
       CASE WHEN same >= 0.995 * hits THEN 'ok'
            WHEN amb > 0 AND amb <= greatest(3, 0.01 * hits) AND clear_hits > 0 AND clear_same >= 0.995 * clear_hits THEN 'known'
            ELSE 'fail' END
FROM n;

-- E1 economy: RoundInfos end-of-round money = MoneyManagementComponent start money next round,
-- per team and round. Known: a teammate under an AFK penalty at the next round start has their
-- income redistributed after RoundInfos is written.
INSERT INTO checks
WITH pairs AS (
    SELECT p.team, a.round_number, a.end_money = b.start_money AS same,
           bool_or(afk.afk_penalized) OVER (PARTITION BY p.team, a.round_number) AS team_afk
    FROM player_round_economy a
    JOIN player_round_economy b ON b.player_state = a.player_state AND b.round_number = a.round_number + 1
    JOIN players p ON p.player_state = a.player_state
    JOIN player_round_afk afk ON afk.player_state = a.player_state AND afk.round_number = a.round_number + 1
)
SELECT 'E1_money_chain', format('{} round {} -> {}', team, round_number, round_number + 1),
       '5/5 end_money(r) = start_money(r+1)',
       format('{}/{}', count(*) FILTER (WHERE same), count(*)),
       CASE WHEN bool_and(same) THEN 'ok' WHEN bool_or(team_afk) THEN 'known' ELSE 'fail' END
FROM pairs GROUP BY team, round_number;

-- X1 damage invocation split: no parameter repeats inside an invocation.
INSERT INTO checks
SELECT 'X1_damage_invocations', 'match', '0 invocations with a repeated parameter',
       count(*)::VARCHAR, check_status(count(*) = 0)
FROM (SELECT invocation FROM damage_params GROUP BY 1 HAVING count(*) <> count(DISTINCT parameter));

CREATE TABLE IF NOT EXISTS player_fact_checks (check_id VARCHAR, item VARCHAR, expected VARCHAR, actual VARCHAR, status VARCHAR);
INSERT INTO checks SELECT * FROM player_fact_checks;
