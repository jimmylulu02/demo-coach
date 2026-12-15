-- Peer baseline for every detector metric (docs/DETECTORS.md section 0.6).
-- Comparison set = the other players of the same match whose value is reportable. Players with a
-- data-consistency flag are never reported for aim/trigger and never part of a baseline.
-- Hook for later rank baselines: replace or add rows with baseline = 'rank_<tier>'.

CREATE OR REPLACE TABLE detector_compare AS
WITH m AS (
    SELECT d.*, f.view_hit_mismatch AS flagged,
           d.n >= d.min_n AND d.value IS NOT NULL
             AND NOT (f.view_hit_mismatch AND d.group_id IN ('aim', 'trigger')) AS reportable
    FROM detector_metrics d JOIN detector_flags f USING (player_state)
), peers AS (
    SELECT a.player_state, a.metric_id,
           count(b.value) AS peer_n,
           median(b.value) AS peer_median,
           quantile_cont(b.value, 0.25) AS peer_p25,
           quantile_cont(b.value, 0.75) AS peer_p75
    FROM m a LEFT JOIN m b ON b.metric_id = a.metric_id AND b.player_state <> a.player_state
                          AND b.reportable AND NOT b.flagged
    GROUP BY a.player_state, a.metric_id
)
SELECT m.player_state, m.group_id, m.metric_id, m.value, m.n, m.min_n, m.better, m.reportable,
       p.peer_n, p.peer_median, p.peer_p25, p.peer_p75,
       CASE WHEN m.reportable AND p.peer_n >= 3 THEN m.value - p.peer_median END AS delta,
       CASE WHEN m.reportable AND m.better IN ('higher', 'lower') THEN
           1 + (SELECT count(*) FROM m o WHERE o.metric_id = m.metric_id AND o.reportable AND NOT o.flagged
                  AND o.player_state <> m.player_state
                  AND CASE m.better WHEN 'higher' THEN o.value > m.value ELSE o.value < m.value END)
       END AS rank_in_match,
       'match_peers' AS baseline
FROM m JOIN peers p USING (player_state, metric_id);
