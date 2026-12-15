-- DuckDB 1.4. Inputs: ranking_inputs_all, ranking_events_all, ranking_params(scope VARCHAR).
-- Match scope is called separately for each export. Combined scope pools by account in memory.
CREATE OR REPLACE TEMP TABLE _ranking_scope AS
SELECT CASE WHEN count(*) = 1 AND min(scope) IN ('match', 'combined') THEN min(scope)
            ELSE error('ranking_params requires exactly one match or combined scope') END AS scope
FROM ranking_params;

CREATE OR REPLACE TEMP TABLE _ranking_selected AS
SELECT r.*, p.scope FROM ranking_inputs_all r CROSS JOIN _ranking_scope p
WHERE p.scope = 'match' OR NOT r.match_caution;

CREATE OR REPLACE TEMP TABLE _ranking_players AS
SELECT p.scope, r.player_key,
       coalesce(list_sort(list(DISTINCT r.match_id)
           FILTER (WHERE p.scope = 'combined' AND r.match_caution)), []::VARCHAR[]) AS excluded_match_ids
FROM ranking_inputs_all r CROSS JOIN _ranking_scope p GROUP BY p.scope, r.player_key;

-- Retain every metric even if it cannot be scored, to expose sample/flag failures for debugging.
CREATE OR REPLACE TEMP TABLE _ranking_pool AS
WITH candidates AS (
    SELECT *, value IS NOT NULL AND n > 0 AND peer_n >= 3 AS contributes
    FROM _ranking_selected
)
SELECT scope, player_key, CASE WHEN scope = 'match' THEN min(label) END AS label,
       metric_id, min(group_id) AS group_id, min(family) AS family,
       min(catalog_role) AS catalog_role, min(role) AS role, min(weight) AS weight,
       min(scale) AS scale, max(min_n) AS min_n,
       min(better) AS better, bool_or(flagged) AS flagged,
       coalesce(sum(n) FILTER (WHERE contributes), 0)::BIGINT AS n_total,
       count(DISTINCT match_id) FILTER (WHERE contributes) AS matches,
       sum(value * n) FILTER (WHERE contributes) / nullif(sum(n) FILTER (WHERE contributes), 0) AS value,
       sum(peer_median * n) FILTER (WHERE contributes) / nullif(sum(n) FILTER (WHERE contributes), 0) AS peer,
       avg(CASE WHEN better = 'lower' THEN (value > peer_median)::DOUBLE
                WHEN better = 'higher' THEN (value < peer_median)::DOUBLE END)
           FILTER (WHERE contributes) AS recurrence,
       coalesce(list_sort(list(DISTINCT match_id) FILTER (WHERE contributes)), []::VARCHAR[]) AS match_ids
FROM candidates GROUP BY scope, player_key, metric_id;

CREATE OR REPLACE TABLE problem_scores AS
WITH gaps AS (
    SELECT *, CASE better WHEN 'lower' THEN value - peer WHEN 'higher' THEN peer - value END AS g,
           role = 'rank' AND scale > 0 AND n_total >= min_n AND matches > 0
               AND NOT (flagged AND group_id IN ('aim', 'trigger')) AS eligible
    FROM _ranking_pool WHERE catalog_role = 'rank'
), standardized AS (
    SELECT *, CASE WHEN eligible THEN g / scale * n_total / (n_total + min_n) END AS s FROM gaps
)
SELECT *, weight * s * CASE WHEN matches >= 3 THEN 0.5 + 0.5 * recurrence ELSE 1.0 END AS severity
FROM standardized;

CREATE OR REPLACE TEMP TABLE _ranking_families AS
WITH worst_metrics AS (
    SELECT * FROM problem_scores WHERE eligible
    QUALIFY row_number() OVER (PARTITION BY scope, player_key, family
                              ORDER BY severity DESC, metric_id) = 1
), best_metrics AS (
    SELECT * FROM problem_scores WHERE eligible
    QUALIFY row_number() OVER (PARTITION BY scope, player_key, family
                              ORDER BY s, metric_id) = 1
), classified AS (
    SELECT w.scope, w.player_key, w.family,
           CASE WHEN w.s >= 0.5 THEN 'problem'
                WHEN b.s <= -0.5 AND w.s < 0.25 THEN 'strength'
                WHEN w.s > 0 THEN 'weak' END AS kind,
           CASE WHEN w.s < 0.25 AND b.s <= -0.5 THEN b.metric_id
                ELSE w.metric_id END AS primary_metric
    FROM worst_metrics w JOIN best_metrics b USING (scope, player_key, family)
), primary_metrics AS (
    SELECT p.*, c.kind FROM classified c JOIN problem_scores p
      ON p.scope = c.scope AND p.player_key = c.player_key AND p.family = c.family
         AND p.metric_id = c.primary_metric
), supporting AS (
    SELECT p.scope, p.player_key, p.family,
           list(struct_pack(metric_id := s.metric_id, value := s.value, peer := s.peer, s := s.s)
                ORDER BY CASE WHEN p.kind = 'strength' THEN s.s ELSE -s.severity END,
                         s.metric_id) AS supporting
    FROM primary_metrics p JOIN problem_scores s USING (scope, player_key, family)
    WHERE s.eligible AND s.metric_id <> p.metric_id
      AND ((p.kind = 'strength' AND s.s < 0) OR (p.kind <> 'strength' AND s.s > 0))
    GROUP BY p.scope, p.player_key, p.family
), context AS (
    SELECT scope, player_key, family,
           list(struct_pack(metric_id := metric_id, value := value) ORDER BY metric_id) AS context
    FROM _ranking_pool WHERE role = 'context' AND value IS NOT NULL
    GROUP BY scope, player_key, family
)
SELECT p.*, coalesce(s.supporting, []::STRUCT(metric_id VARCHAR, value DOUBLE, peer DOUBLE, s DOUBLE)[]) AS supporting,
       coalesce(c.context, []::STRUCT(metric_id VARCHAR, value DOUBLE)[]) AS context,
       x.excluded_match_ids
FROM primary_metrics p
LEFT JOIN supporting s USING (scope, player_key, family)
LEFT JOIN context c USING (scope, player_key, family)
JOIN _ranking_players x USING (scope, player_key);

CREATE OR REPLACE TABLE ranked_problems AS
WITH ordered AS (
    SELECT *, row_number() OVER (
        PARTITION BY scope, player_key, (kind = 'strength')
        ORDER BY CASE kind WHEN 'problem' THEN 0 WHEN 'weak' THEN 1 ELSE 2 END,
                 CASE WHEN kind = 'strength' THEN weight * (-s) ELSE severity END DESC,
                 family, metric_id) AS rank
    FROM _ranking_families WHERE kind IS NOT NULL
)
SELECT scope, player_key, label, kind, rank, family,
       CASE WHEN kind = 'strength' THEN weight * (-s) ELSE severity END AS severity,
       s, metric_id AS primary_metric, value, peer, n_total, matches, recurrence,
       supporting, context, match_ids, excluded_match_ids, 'problem.' || family AS message_key
FROM ordered WHERE rank <= 3;

CREATE OR REPLACE TABLE problem_examples AS
SELECT p.scope, p.player_key, p.family, e.match_id, e.round_number, e.time_ms,
       e.event_type, e.other_player, e.value
FROM ranked_problems p JOIN ranking_events_all e USING (player_key, family)
JOIN (SELECT DISTINCT scope, player_key, match_id FROM _ranking_selected) i
  ON i.scope = p.scope AND i.player_key = p.player_key AND i.match_id = e.match_id
WHERE p.kind IN ('problem', 'weak')
QUALIFY row_number() OVER (
    PARTITION BY p.scope, p.player_key, p.family
    ORDER BY e.value DESC NULLS LAST, e.match_id, e.time_ms, e.event_type, e.round_number,
             e.other_player NULLS LAST) <= 5;
