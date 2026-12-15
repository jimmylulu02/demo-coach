-- Economy per player per round.
--   start_money   MoneyManagementComponent.StartOfRoundMoney as of the barrier drop (buy_end_ms).
--                 A value equal to the previous one is not re-sent, so "as of" is required.
--   money_at_buy_end  MoneyManagementComponent.Money as of buy_end_ms.
--   spent         start_money - money_at_buy_end: net buy-phase spend (purchases minus refunds,
--                 plus whatever a teammate's drop request cost; not a purchase ledger).
--   end_money, end_loadout_value  OwnerExclusivePlayerInfo.RoundInfos[i].EndOfRound{Money,LoadoutValue}
--                 for RoundInfos[i].RoundNumber. (Its StartOfRound* members are never written on
--                 13.05-13.09.) Independent check: end_money(r) = start_money(r + 1) except after a
--                 side switch / overtime reset.

CREATE OR REPLACE TABLE money_writes AS
SELECT f.file_row_number, f.time_ms::BIGINT AS time_ms, f.actor_net_guid::BIGINT AS player_state,
       f.field_name, f.value_i64 AS v
FROM fields f
WHERE f.group_path = '/Script/ShooterGame.MoneyManagementComponent'
  AND f.field_name IN ('StartOfRoundMoney', 'Money')
  AND f.actor_net_guid IN (SELECT player_state FROM players);

CREATE OR REPLACE TABLE round_infos AS
WITH e AS (
    SELECT io.player_state,
           regexp_extract(f.field_name, '^RoundInfos\[(\d+)\]\.(\w+)$', 1)::INTEGER AS idx,
           regexp_extract(f.field_name, '^RoundInfos\[(\d+)\]\.(\w+)$', 2) AS member,
           arg_max(f.value_i64, f.file_row_number) AS v
    FROM fields f JOIN info_owner io ON io.info_actor = f.actor_net_guid
    WHERE f.group_path = '/Script/ShooterGame.OwnerExclusivePlayerInfo'
      AND regexp_matches(f.field_name, '^RoundInfos\[\d+\]\.\w+$')
    GROUP BY ALL
)
SELECT player_state, idx,
       coalesce(max(v) FILTER (WHERE member = 'RoundNumber'), 0)::INTEGER AS round_number,
       coalesce(max(v) FILTER (WHERE member = 'EndOfRoundMoney'), 0) AS end_money,
       coalesce(max(v) FILTER (WHERE member = 'EndOfRoundLoadoutValue'), 0) AS end_loadout_value
FROM e GROUP BY 1, 2;

CREATE OR REPLACE TABLE player_round_economy AS
WITH pr AS (
    SELECT p.player_state, r.round_number, r.buy_end_ms
    FROM players p CROSS JOIN rounds r
), as_of AS (
    SELECT pr.player_state, pr.round_number,
           (SELECT arg_max(v, file_row_number) FROM money_writes m
             WHERE m.player_state = pr.player_state AND m.field_name = 'StartOfRoundMoney'
               AND m.time_ms <= pr.buy_end_ms) AS start_money,
           (SELECT arg_max(v, file_row_number) FROM money_writes m
             WHERE m.player_state = pr.player_state AND m.field_name = 'Money'
               AND m.time_ms <= pr.buy_end_ms) AS money_at_buy_end
    FROM pr
)
SELECT a.player_state, a.round_number, a.start_money, a.money_at_buy_end,
       a.start_money - a.money_at_buy_end AS spent,
       ri.end_money, ri.end_loadout_value
FROM as_of a LEFT JOIN round_infos ri USING (player_state, round_number);

-- ACS numerator: PlayerScoreComponent.Score (cumulative), last value.
CREATE OR REPLACE TABLE player_score AS
SELECT actor_net_guid::BIGINT AS player_state, arg_max(value_i64, file_row_number) AS score
FROM fields WHERE group_path = '/Script/ShooterGame.PlayerScoreComponent' AND field_name = 'Score'
GROUP BY 1;
