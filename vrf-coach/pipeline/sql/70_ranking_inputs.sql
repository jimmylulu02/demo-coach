-- Per-match interface to multi/ranking.sql. Account keys stay in memory only.
CREATE OR REPLACE TABLE problem_catalog AS
SELECT * FROM read_csv('{ref_dir}/problem_catalog.csv', header = true,
    columns = {'metric_id': 'VARCHAR', 'family': 'VARCHAR', 'role': 'VARCHAR',
               'weight': 'DOUBLE', 'event_types': 'VARCHAR'});

CREATE OR REPLACE TABLE metric_scales AS
SELECT * FROM read_csv('{ref_dir}/metric_scales.csv', header = true,
    columns = {'metric_id': 'VARCHAR', 'scale': 'DOUBLE', 'n_rows': 'INTEGER'});

-- An event can explain more than one family, without duplicating metrics in the catalog.
CREATE OR REPLACE TABLE problem_event_types AS
SELECT DISTINCT family, unnest(string_split(event_types, '|')) AS event_type
FROM problem_catalog WHERE event_types IS NOT NULL;

CREATE OR REPLACE TABLE ranking_inputs AS
SELECT m.match_id::VARCHAR AS match_id, p.subject::VARCHAR AS player_key, p.team || ' ' || p.agent_en AS label,
       list_contains(m.flags, 'kill_outlier') AS match_caution,
       f.view_hit_mismatch AS flagged, d.*,
       c.family, c.role AS catalog_role,
       CASE WHEN c.role = 'rank' AND (s.scale IS NULL OR s.scale <= 0)
            THEN 'context' ELSE c.role END AS role,
       c.weight, s.scale, s.n_rows AS scale_n_rows
FROM detector_compare d
JOIN players p USING (player_state)
JOIN detector_flags f USING (player_state)
LEFT JOIN problem_catalog c USING (metric_id)
LEFT JOIN metric_scales s USING (metric_id)
CROSS JOIN match m;

CREATE OR REPLACE TABLE ranking_events AS
SELECT m.match_id::VARCHAR AS match_id, p.subject::VARCHAR AS player_key, p.team || ' ' || p.agent_en AS label,
       t.family, e.*
FROM detector_events e JOIN players p USING (player_state)
JOIN problem_event_types t USING (event_type)
CROSS JOIN match m;
