-- P4-4a: existence of effect entities, never basic-ability use counts.
-- Run AFTER 80_replay.sql: its source and active intervals are the sole lifetime definition.
-- Numeric player_state joins stay local; fixture/export projections use team + agent labels.
CREATE OR REPLACE MACRO pf_alive(ps, at_ms) AS EXISTS (
    SELECT 1 FROM player_alive_spans a
    WHERE a.player_state=ps AND a.alive_from<=at_ms AND at_ms<a.alive_until
);
CREATE OR REPLACE MACRO pf_counted(kind_value) AS
    kind_value IN ('smoke','flash','molly','stun','wall','recon','trap');

CREATE OR REPLACE TABLE pf_context AS
SELECT r.round_number, p.player_state, p.team, p.agent_en,
       CASE WHEN p.team=r.attacker_team THEN 'attack' ELSE 'defense' END AS side,
       r.winning_team=p.team AS won, r.buy_end_ms, r.end_ms,
       t.exec_ms, t.exec_site, t.exec_class, t.plant_ms, t.plant_site,
       coalesce(t.exec_ms,t.plant_ms,r.buy_end_ms) AS anchor_ms,
       pf_alive(p.player_state,coalesce(t.exec_ms,t.plant_ms,r.buy_end_ms)) AS alive_at_anchor,
       EXISTS (SELECT 1 FROM utility_classes c WHERE c.agent_en=p.agent_en)
       AND NOT EXISTS (SELECT 1 FROM utility_classes c WHERE c.agent_en=p.agent_en AND c.kind='other')
           AS utility_reliable
FROM rounds r CROSS JOIN players p
JOIN round_tactics t ON t.round_number=r.round_number AND t.side='attack';

-- Degrade this player's utility facts for the whole match; retain position facts.
CREATE OR REPLACE TABLE pf_missing_lifetime AS
SELECT DISTINCT u.player_state
FROM tactic_utility u JOIN rounds r USING(round_number)
LEFT JOIN replay_utility_source s USING(round_number,actor_net_guid,time_ms)
WHERE u.time_ms<r.end_ms AND (s.util_seq IS NULL OR s.end_t<u.time_ms);

CREATE OR REPLACE TABLE player_fact_checks
    (check_id VARCHAR, item VARCHAR, expected VARCHAR, actual VARCHAR, status VARCHAR);
INSERT INTO player_fact_checks
SELECT 'P4_facts_lifetime', p.team||' '||p.agent_en,
       'valid effect lifetime', 'utility facts unreliable', 'known'
FROM pf_missing_lifetime m JOIN players p USING(player_state);
UPDATE pf_context SET utility_reliable=false
WHERE player_state IN (SELECT player_state FROM pf_missing_lifetime);

CREATE OR REPLACE TABLE pf_effect_source AS
SELECT s.* FROM replay_utility_source s JOIN rounds r USING(round_number)
WHERE s.time_ms<r.end_ms;

CREATE OR REPLACE TABLE player_utility_effects AS
WITH gaps AS (
    SELECT s.*, lag(time_ms) OVER (
        PARTITION BY round_number,player_state,class_name ORDER BY time_ms,util_seq) AS previous_ms
    FROM pf_effect_source s
), grouped AS (
    SELECT *, sum(CASE WHEN previous_ms IS NULL OR time_ms-previous_ms>1000 THEN 1 ELSE 0 END)
        OVER (PARTITION BY round_number,player_state,class_name ORDER BY time_ms,util_seq
              ROWS UNBOUNDED PRECEDING)::INTEGER AS effect_group
    FROM gaps
)
SELECT g.round_number,g.player_state,g.time_ms,g.t_s,g.end_t AS end_ms,
       g.class_name,g.kind,g.ult,g.lane,g.region_en,g.region_zh,
       CASE WHEN c.plant_ms IS NOT NULL AND g.time_ms>=c.plant_ms THEN 'post_plant'
            WHEN g.time_ms BETWEEN c.exec_ms-10000 AND c.exec_ms+10000 THEN 'exec'
            WHEN g.time_ms<c.exec_ms-10000 THEN 'pre_exec' ELSE 'other' END AS phase,
       g.effect_group
FROM grouped g JOIN pf_context c USING(round_number,player_state);

CREATE OR REPLACE TABLE player_ult_casts AS
SELECT round_at(e.time1::BIGINT) AS round_number, b.player_state, e.time1::BIGINT AS time_ms
FROM events e JOIN body_owner b ON b.character=e.word0
WHERE e."group"='characterUltimateUsed';

-- Entry uses accepted high-frequency movement and the same accepted callout cells.
-- One-second tactic_pos samples can tie second/third place; do not break those ties by identity.
CREATE OR REPLACE TABLE pf_entry AS
WITH positions AS (
    SELECT c.round_number,c.player_state,c.exec_site,m.time_ms,
           nearest_callout(m.pos_x,m.pos_y) AS callout_id
    FROM pf_context c JOIN player_movement m ON m.player_state=c.player_state
        AND m.time_ms>=c.buy_end_ms AND m.time_ms<c.end_ms
    WHERE c.side='attack' AND c.exec_ms IS NOT NULL
      AND pf_alive(c.player_state,m.time_ms)
), firsts AS (
    SELECT p.round_number,p.player_state,min(p.time_ms) AS entry_ms
    FROM positions p JOIN callout_zones z USING(callout_id)
    WHERE z.lane=p.exec_site AND z.zone='defense' GROUP BY 1,2
)
SELECT *, rank() OVER (PARTITION BY round_number ORDER BY entry_ms)::INTEGER AS entry_order,
       count(*) OVER (PARTITION BY round_number,entry_ms)::INTEGER AS tied
FROM firsts;
-- Omit the entire round from the first-two denominator, never break ties by identity.
CREATE OR REPLACE TABLE pf_entry_ties AS
SELECT DISTINCT round_number FROM pf_entry WHERE entry_order<=2 AND entry_order+tied-1>2;
INSERT INTO player_fact_checks
SELECT 'P4_facts_entry_tie', 'round '||(round_number+1)::VARCHAR,
       'unambiguous first two', 'round omitted from entry denominator', 'known'
FROM pf_entry_ties;

CREATE OR REPLACE TABLE pf_anchor_position AS
SELECT c.round_number,c.player_state,p.lane,p.t_ms
FROM pf_context c ASOF LEFT JOIN tactic_pos p
    ON p.round_number=c.round_number AND p.player_state=c.player_state AND c.exec_ms>=p.t_ms;

CREATE OR REPLACE TABLE pf_rotation AS
SELECT c.round_number,c.player_state,p.lane AS from_lane,c.exec_site AS to_lane,
       min(q.t_ms) AS arrived_ms,(min(q.t_ms)-c.exec_ms)/1000.0 AS seconds
FROM pf_context c JOIN pf_anchor_position p USING(round_number,player_state)
LEFT JOIN tactic_pos q ON q.round_number=c.round_number AND q.player_state=c.player_state
    AND q.lane=c.exec_site AND c.exec_ms<q.t_ms
    AND q.t_ms<=least(c.exec_ms+15000,coalesce(c.plant_ms,c.exec_ms+15000)) AND q.t_ms<c.end_ms
WHERE c.side='defense' AND c.exec_ms IS NOT NULL AND p.lane<>c.exec_site
GROUP BY c.round_number,c.player_state,p.lane,c.exec_site,c.exec_ms;

-- Death rows include suicides/team kills and post-round deaths: rule 6 excludes
-- effect entities, not death events. The one-row summary shows the first death;
-- alive spans still account for later revives. Do not use enemy-only kill_events.
CREATE OR REPLACE TABLE pf_deaths AS
WITH __pk AS (  -- exact bucket pre-filter (pm_sec, 60_detector_base.sql); t = the ASOF probe time below
    SELECT DISTINCT ps, t // 1000 AS sec FROM (SELECT victim_player_state AS ps, time_ms AS t FROM kills) q
), __keys AS (
    SELECT ps, sec FROM __pk
    UNION
    SELECT p.ps, s.sec FROM __pk p ASOF JOIN pm_sec s ON s.player_state = p.ps AND p.sec > s.sec
), __mv AS (
    SELECT m.* FROM player_movement m SEMI JOIN __keys k ON k.ps = m.player_state AND k.sec = m.time_ms // 1000
)
SELECT k.round_number,k.victim_player_state AS player_state,k.time_ms,
       CASE WHEN k.time_ms-m.time_ms<=200 THEN nearest_callout(m.pos_x,m.pos_y) END AS callout_id
FROM kills k ASOF LEFT JOIN __mv m
    ON m.player_state=k.victim_player_state AND k.time_ms>=m.time_ms
WHERE k.victim_player_state IS NOT NULL;

CREATE OR REPLACE TABLE player_round_rows AS
SELECT c.round_number,c.player_state,c.side,c.anchor_ms,c.alive_at_anchor,
       e.entry_ms,e.entry_order,
       EXISTS (SELECT 1 FROM tactic_events t WHERE t.round_number=c.round_number
               AND t.player_state=c.player_state AND t.event_type='lurk') AS lurk,
       rot.from_lane AS rotation_from,rot.to_lane AS rotation_to,
       rot.arrived_ms AS rotation_ms,rot.seconds AS rotation_s,
       (SELECT min(k.time_ms) FROM pf_deaths k WHERE k.round_number=c.round_number
          AND k.player_state=c.player_state) AS death_ms,
       (SELECT z.lane FROM pf_deaths k LEFT JOIN callout_zones z USING(callout_id)
        WHERE k.round_number=c.round_number AND k.player_state=c.player_state
        ORDER BY k.time_ms LIMIT 1) AS death_lane,
       (SELECT count(*) FROM player_ult_casts u WHERE u.round_number=c.round_number
          AND u.player_state=c.player_state)::INTEGER AS ult_casts
FROM pf_context c LEFT JOIN pf_entry e USING(round_number,player_state)
LEFT JOIN pf_rotation rot USING(round_number,player_state);

CREATE OR REPLACE TABLE pf_keys AS
SELECT * FROM (VALUES ('def_util_on_hit','defense'),('def_setup_on_hit','defense'),
    ('def_rotate_to_hit','defense'),('att_exec_util','attack'),('att_entry_first2','attack'),
    ('att_postplant_util','attack'),('att_util_live','attack')) AS k(key,side);

CREATE OR REPLACE TABLE pf_denominators AS
SELECT c.*,k.key,
       CASE k.key WHEN 'att_postplant_util' THEN c.plant_ms
                  WHEN 'att_util_live' THEN c.buy_end_ms ELSE c.exec_ms END AS fact_anchor_ms,
       CASE WHEN k.key='att_util_live' THEN NULL
            WHEN k.key='att_postplant_util' THEN c.plant_site
            WHEN k.key='def_util_on_hit' AND c.exec_class='rush' THEN c.exec_site||' rush'
            ELSE c.exec_site END AS tag
FROM pf_context c JOIN pf_keys k USING(side)
LEFT JOIN pf_anchor_position p USING(round_number,player_state)
WHERE CASE k.key
    WHEN 'att_postplant_util' THEN c.plant_ms IS NOT NULL AND pf_alive(c.player_state,c.plant_ms)
    WHEN 'att_util_live' THEN pf_alive(c.player_state,c.buy_end_ms+30000)
    WHEN 'att_entry_first2' THEN c.exec_ms IS NOT NULL AND pf_alive(c.player_state,c.exec_ms)
         AND c.round_number NOT IN (SELECT round_number FROM pf_entry_ties)
    WHEN 'def_rotate_to_hit' THEN c.exec_ms IS NOT NULL AND pf_alive(c.player_state,c.exec_ms)
         AND p.lane<>c.exec_site
    ELSE c.exec_ms IS NOT NULL AND pf_alive(c.player_state,c.exec_ms) END;

CREATE OR REPLACE TABLE player_fact_rounds AS
SELECT c.player_state,c.key,c.round_number,
    CASE c.key
    WHEN 'def_util_on_hit' THEN EXISTS (SELECT 1 FROM pf_effect_source u
        WHERE u.round_number=c.round_number AND u.player_state=c.player_state AND pf_counted(u.kind)
          AND u.lane=c.exec_site AND u.time_ms BETWEEN c.exec_ms-10000 AND c.exec_ms+10000)
    WHEN 'def_setup_on_hit' THEN EXISTS (SELECT 1 FROM pf_effect_source u
        JOIN replay_utility_active a USING(round_number,util_seq)
        WHERE u.round_number=c.round_number AND u.player_state=c.player_state AND pf_counted(u.kind)
          AND u.lane=c.exec_site AND u.time_ms<c.exec_ms-10000
          AND a.on_t<=c.exec_ms AND c.exec_ms<a.off_t)
    WHEN 'def_rotate_to_hit' THEN EXISTS (SELECT 1 FROM pf_rotation q
        WHERE q.round_number=c.round_number AND q.player_state=c.player_state AND q.arrived_ms IS NOT NULL)
    WHEN 'att_exec_util' THEN EXISTS (SELECT 1 FROM pf_effect_source u
        WHERE u.round_number=c.round_number AND u.player_state=c.player_state AND pf_counted(u.kind)
          AND u.lane=c.exec_site AND u.time_ms BETWEEN c.exec_ms-8000 AND c.exec_ms+10000)
    WHEN 'att_entry_first2' THEN EXISTS (SELECT 1 FROM pf_entry e
        WHERE e.round_number=c.round_number AND e.player_state=c.player_state AND e.entry_order<=2)
    WHEN 'att_postplant_util' THEN EXISTS (SELECT 1 FROM pf_effect_source u
        WHERE u.round_number=c.round_number AND u.player_state=c.player_state AND pf_counted(u.kind)
          AND u.time_ms>=c.plant_ms)
    WHEN 'att_util_live' THEN EXISTS (SELECT 1 FROM pf_effect_source u
        WHERE u.round_number=c.round_number AND u.player_state=c.player_state AND pf_counted(u.kind)
          AND u.time_ms>=c.buy_end_ms) END AS hit,
    c.won,c.tag,c.fact_anchor_ms AS anchor_ms
FROM pf_denominators c;

CREATE OR REPLACE TABLE player_facts AS
SELECT p.player_state,k.key,k.side,count(f.round_number) FILTER (WHERE f.hit)::INTEGER AS n,
       count(f.round_number)::INTEGER AS of_n,
       k.key IN ('def_rotate_to_hit','att_entry_first2') OR
       (NOT EXISTS (SELECT 1 FROM pf_missing_lifetime m WHERE m.player_state=p.player_state)
        AND EXISTS (SELECT 1 FROM utility_classes u WHERE u.agent_en=p.agent_en)
        AND NOT EXISTS (SELECT 1 FROM utility_classes u WHERE u.agent_en=p.agent_en AND u.kind='other')) AS reliable
FROM players p CROSS JOIN pf_keys k
LEFT JOIN player_fact_rounds f ON f.player_state=p.player_state AND f.key=k.key
GROUP BY p.player_state,p.agent_en,k.key,k.side;

-- Team context deliberately has no alive filter and no lane filter (LLM_DESIGN 6.8).
CREATE OR REPLACE TABLE team_exec_util AS
SELECT c.team,c.player_state,
       count(*) FILTER (WHERE c.exec_ms IS NOT NULL AND EXISTS (
           SELECT 1 FROM pf_effect_source u WHERE u.round_number=c.round_number
             AND u.player_state=c.player_state AND pf_counted(u.kind)
             AND u.time_ms BETWEEN c.exec_ms-10000 AND c.exec_ms+10000))::INTEGER AS n,
       count(*) FILTER (WHERE c.exec_ms IS NOT NULL)::INTEGER AS of_n
FROM pf_context c WHERE c.side='attack' GROUP BY c.team,c.player_state;
