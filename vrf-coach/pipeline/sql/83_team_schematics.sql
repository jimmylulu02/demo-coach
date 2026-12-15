-- TA-2a: the retained schematics (docs/TEAM_ASSESSMENT.md 3.6). The pipeline only creates the empty table; the app
-- fills it during import, before the exports and the intermediate tables go (engine/src/schematics.rs).
-- Readers select schema_version alone first. JSON columns are text; elements holds map coordinates and stays local.
CREATE OR REPLACE TABLE team_schematics (
    schema_version INTEGER,
    status VARCHAR,          -- drawn / dropped
    team VARCHAR,            -- key: the engine team, the 1-based round and the principle
    round INTEGER,
    principle VARCHAR,
    kind VARCHAR,            -- trade / retake / exec
    mode VARCHAR,            -- position / timing / actual
    coverage VARCHAR,        -- JSON: correction elements, drawn or not
    subject VARCHAR,         -- JSON: kill_id, arrivals, plant_round, exec_round
    replay_fact VARCHAR,
    anchor_ms BIGINT,
    elements VARCHAR,        -- JSON: both layers, map positions at 5 decimals, labels as "Team Agent"
    near VARCHAR,            -- JSON: element indices of the callout context
    script VARCHAR,          -- JSON: the animation script, no coordinates (3.13)
    script_reason VARCHAR,
    checks VARCHAR,          -- JSON: [code, target, class, result, hard]
    inputs VARCHAR,          -- JSON: what the copy needs, no coordinates
    rules_version VARCHAR
);
