-- rounds: one row per played round.
-- A round is opened by events.roundStarted (word0 = round number, 0-based).
-- Phase times come from the game state's MulticastSetPhase.NewPhase RPC:
--   3 round start (buy phase opens), 4 buy phase end (barriers drop), 5 round over, 2 reset.
-- Result: BombGameState RoundResults[i].{RoundNumber, WinningTeam, WinningTeamRole, RoundResult},
-- joined by RoundNumber (a surrender pads RoundResults with awarded rounds that make no row).

CREATE OR REPLACE TABLE round_starts AS
SELECT word0::INTEGER AS round_number, time1::BIGINT AS start_ms,
       lead(time1::BIGINT) OVER (ORDER BY time1) AS next_start_ms
FROM events WHERE "group" = 'roundStarted';

CREATE OR REPLACE TABLE phases AS
SELECT time_ms::BIGINT AS t, value_i64 AS phase
FROM fields WHERE field_name = 'MulticastSetPhase.NewPhase' AND group_path LIKE '%GameState%';

CREATE OR REPLACE TABLE round_results AS
WITH r AS (
    SELECT regexp_extract(field_name, '^RoundResults\[(\d+)\]\.(\w+)$', 1)::INTEGER AS idx,
           regexp_extract(field_name, '^RoundResults\[(\d+)\]\.(\w+)$', 2) AS member,
           coalesce(value_str, value_i64::VARCHAR) AS v, file_row_number, time_ms
    FROM fields
    WHERE group_path LIKE '%GameState%'
      AND regexp_matches(field_name, '^RoundResults\[\d+\]\.(RoundNumber|WinningTeam|WinningTeamRole|RoundResult)$')
)
SELECT idx,
       max(time_ms)::BIGINT AS result_ms,
       arg_max(v, file_row_number) FILTER (WHERE member = 'RoundNumber')::INTEGER AS round_number,
       arg_max(v, file_row_number) FILTER (WHERE member = 'WinningTeam') AS winning_team,
       arg_max(v, file_row_number) FILTER (WHERE member = 'WinningTeamRole') AS winning_role,
       arg_max(v, file_row_number) FILTER (WHERE member = 'RoundResult') AS result
FROM r GROUP BY idx;

CREATE OR REPLACE TABLE spike_events AS
SELECT "group" AS kind, time1::BIGINT AS t FROM events
WHERE "group" IN ('spikePlanted', 'spikeDefused', 'spikeExploded');

CREATE OR REPLACE TABLE rounds AS
WITH ph AS (
    SELECT s.round_number,
           min(p.t) FILTER (WHERE p.phase = 4) AS buy_end_ms,
           min(p.t) FILTER (WHERE p.phase = 5) AS end_ms
    FROM round_starts s JOIN phases p
      ON p.t >= s.start_ms AND (s.next_start_ms IS NULL OR p.t < s.next_start_ms)
    GROUP BY 1
), sp AS (
    SELECT s.round_number,
           min(e.t) FILTER (WHERE e.kind = 'spikePlanted') AS plant_ms,
           min(e.t) FILTER (WHERE e.kind = 'spikeDefused') AS defuse_ms,
           min(e.t) FILTER (WHERE e.kind = 'spikeExploded') AS explode_ms
    FROM round_starts s JOIN spike_events e
      ON e.t >= s.start_ms AND (s.next_start_ms IS NULL OR e.t < s.next_start_ms)
    GROUP BY 1
)
SELECT s.round_number, s.start_ms, ph.buy_end_ms, ph.end_ms, s.next_start_ms,
       rr.winning_team, rr.winning_role, rr.result, rr.result_ms,
       CASE WHEN rr.winning_role = 'attacker' THEN rr.winning_team
            WHEN rr.winning_role = 'defender' THEN CASE rr.winning_team WHEN 'Red' THEN 'Blue' WHEN 'Blue' THEN 'Red' END
       END AS attacker_team,
       sp.plant_ms, sp.defuse_ms, sp.explode_ms
FROM round_starts s
LEFT JOIN ph USING (round_number)
LEFT JOIN sp USING (round_number)
LEFT JOIN round_results rr USING (round_number)
ORDER BY s.round_number;

-- Running score after each round.
CREATE OR REPLACE TABLE round_scores AS
SELECT round_number,
       count(*) FILTER (WHERE winning_team = 'Red') OVER w AS red_score,
       count(*) FILTER (WHERE winning_team = 'Blue') OVER w AS blue_score
FROM rounds
WINDOW w AS (ORDER BY round_number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW);

-- Team role timeline from BaseTeamState.TeamRole (raw 3-bit enum; 1 = attacker, 2 = defender,
-- established by agreement with RoundResults on all 13 test replays). Independent of RoundResults.
CREATE OR REPLACE TABLE team_role_writes AS
SELECT f.time_ms::BIGINT AS t, f.file_row_number, ts.team,
       CASE small_enum(f.raw_bits) WHEN 1 THEN 'attacker' WHEN 2 THEN 'defender' END AS role
FROM fields f JOIN team_states ts ON ts.team_state = f.actor_net_guid
WHERE f.group_path = '/Script/ShooterGame.BaseTeamState' AND f.field_name = 'TeamRole';

-- Which round a time falls in (NULL before the first round).
CREATE OR REPLACE MACRO round_at(ms) AS (
    SELECT max(round_number) FROM round_starts WHERE start_ms <= ms
);
