-- AFK penalty: Comp_AFKDetection_RoundPercentage.bIsPenalizedForBeingAway (raw 1-bit bool) on a
-- PlayerState subobject. While it is true the player's round income is withheld and split among
-- teammates (observed: each gets a quarter, rounded down to 100), which breaks the money chain
-- check for that team; see the E1 check.

CREATE OR REPLACE TABLE afk_penalty_writes AS
SELECT f.file_row_number, f.time_ms::BIGINT AS time_ms, f.actor_net_guid::BIGINT AS player_state,
       raw_byte(f.raw_bits, 0) & 1 = 1 AS penalized
FROM fields f
WHERE f.field_name = 'bIsPenalizedForBeingAway'
  AND f.actor_net_guid IN (SELECT player_state FROM players);

-- Penalty state at each round start (it is set during the previous round's post-round phase).
CREATE OR REPLACE TABLE player_round_afk AS
SELECT p.player_state, r.round_number,
       coalesce((SELECT arg_max(w.penalized, w.file_row_number) FROM afk_penalty_writes w
                 WHERE w.player_state = p.player_state AND w.time_ms <= r.start_ms), false) AS afk_penalized
FROM players p CROSS JOIN rounds r;
