-- G4 positioning detectors (docs/DETECTORS.md section 4).
-- Only live enemy deaths; teammate positions must be fresh and inside an alive span.
CREATE OR REPLACE TABLE death_context AS
WITH d AS (
    SELECT * FROM kill_events WHERE NOT post_round
), mates AS (
    SELECT d.kill_id, d.time_ms, p.player_state AS mate
    FROM d JOIN players p ON p.team = d.victim_team AND p.player_state <> d.victim
), __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT mate AS ps, time_ms AS t FROM mates) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
), mpos AS (
    SELECT mates.*, m.pos_x, m.pos_y, m.pos_z, mates.time_ms - m.time_ms AS lag_ms
    FROM mates ASOF JOIN __mv m ON m.player_state = mates.mate AND mates.time_ms >= m.time_ms
), alive_mates AS (
    SELECT mp.* FROM mpos mp
    WHERE mp.lag_ms <= 100
      AND EXISTS (SELECT 1 FROM player_alive_spans a WHERE a.player_state = mp.mate
                    AND mp.time_ms >= a.alive_from AND mp.time_ms < a.alive_until)
), near AS (
    SELECT am.kill_id, count(*) AS alive_teammates,
           min(sqrt((am.pos_x - d.victim_x) * (am.pos_x - d.victim_x)
                  + (am.pos_y - d.victim_y) * (am.pos_y - d.victim_y)
                  + (am.pos_z - d.victim_z) * (am.pos_z - d.victim_z))) / 100.0 AS nearest_teammate_m
    FROM alive_mates am JOIN d USING (kill_id) GROUP BY am.kill_id
)
SELECT d.kill_id, d.round_number, d.time_ms, d.round_time_ms, d.victim AS player_state, d.killer, d.victim_side,
       d.victim_x, d.victim_y, d.victim_z, d.post_plant, d.traded, d.opening,
       coalesce(n.alive_teammates, 0) AS alive_teammates, n.nearest_teammate_m,
       coalesce(n.alive_teammates, 0) > 0 AND n.nearest_teammate_m > 20 AS isolated,
       d.victim_side = 'attacker' AND d.round_time_ms <= 20000 AND NOT d.traded AS early_untraded_attack
FROM d LEFT JOIN near n USING (kill_id);

-- Isolation uses deaths with a living teammate; early deaths use attack rounds as the denominator.
INSERT INTO detector_metrics
SELECT p.player_state, 'positioning', 'positioning.isolated_death_pct',
       100.0 * count(*) FILTER (WHERE c.isolated) / nullif(count(c.kill_id), 0), count(c.kill_id), 8, 'lower'
FROM players p LEFT JOIN death_context c ON c.player_state = p.player_state AND c.alive_teammates > 0
GROUP BY p.player_state
UNION ALL
SELECT p.player_state, 'positioning', 'positioning.teammate_dist_m',
       median(c.nearest_teammate_m), count(c.nearest_teammate_m), 8, 'none'
FROM players p LEFT JOIN death_context c ON c.player_state = p.player_state AND c.alive_teammates > 0
GROUP BY p.player_state
UNION ALL
SELECT pr.player_state, 'positioning', 'positioning.early_death_pct.attack',
       100.0 * count(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM death_context c WHERE c.player_state = pr.player_state
             AND c.round_number = pr.round_number AND c.early_untraded_attack)) / count(*),
       count(*), 8, 'lower'
FROM player_rounds pr WHERE pr.side = 'attacker' GROUP BY pr.player_state;

INSERT INTO detector_events
SELECT 'positioning', 'death', player_state, round_number, time_ms, killer, false, nearest_teammate_m
FROM death_context
UNION ALL
SELECT 'positioning', 'isolated_death', player_state, round_number, time_ms, killer, true, nearest_teammate_m
FROM death_context WHERE isolated
UNION ALL
SELECT 'positioning', 'early_death_attack', player_state, round_number, time_ms, killer, true, round_time_ms / 1000.0
FROM death_context WHERE early_untraded_attack;
