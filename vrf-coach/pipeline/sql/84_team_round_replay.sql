-- TA-2b: the retained round replay rows (docs/ROUND_REPLAY.md A.6, F.2), projection v3. The pipeline only creates the
-- empty table; the app fills it during import, before the exports and the intermediate tables go
-- (engine/src/timeline). One row per (team, round). Readers select v alone first: a row of any other version is
-- "old data, re-import" and nothing else of it is read. The row holds keys, facts, clocks and indices: no
-- coordinates, no text, no account IDs. Scenes and their scripts stay in team_schematics.
CREATE OR REPLACE TABLE team_round_replay (
    v INTEGER,               -- projection version (3)
    team VARCHAR,            -- key: the engine team and the 1-based round
    round INTEGER,
    row_json VARCHAR,        -- JSON: the v3 row
    rules_version VARCHAR    -- round-replay/8
);
