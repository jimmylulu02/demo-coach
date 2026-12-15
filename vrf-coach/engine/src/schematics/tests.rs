//! Offline tests of the table and its readers, on a synthetic match: one trade scene with a simulation. The 13 local
//! matches and the tampered sources are in engine/tests/schematics.rs.
use super::{
    data::{Data, Moves},
    stat::{Context, Scene},
    *,
};

/// Blue A walks, dies to Red C at 10 s and Blue B, who passed the trade spot at 7 s, is 16 m away.
pub(super) fn synthetic() -> (Connection, SceneInput) {
    let con = Connection::open_in_memory().unwrap();
    con.execute_batch(
        "CREATE TABLE match AS SELECT 'Ascent' map_codename;
         CREATE TABLE tactic_meta AS SELECT 'Ascent' map_codename, 1 n_callouts, true supported;
         CREATE TABLE replay_meta AS SELECT 'Ascent' AS map, true AS supported;
         CREATE TABLE replay_transform AS SELECT 'Ascent' map_codename, 1e-4 x_multiplier, -1e-4 y_multiplier,
                0.5::DOUBLE x_scalar_add, 0.5::DOUBLE y_scalar_add;
         CREATE TABLE players AS SELECT * FROM (VALUES (1, 'Blue', 'A'), (2, 'Blue', 'B'), (3, 'Red', 'C'),
                (4, 'Red', 'D')) t(player_state, team, agent_en);
         CREATE TABLE map_callouts AS SELECT 1 callout_id, 0::DOUBLE x, 0::DOUBLE y;
         CREATE TABLE callout_zones AS SELECT 1 callout_id, 'A' lane, 'attack' AS zone;
         CREATE TABLE spike_events(kind VARCHAR, t BIGINT);
         CREATE TABLE utility_classes(class_name VARCHAR, agent_en VARCHAR, kind VARCHAR, ult BOOLEAN);
         CREATE TABLE utility_shapes(class_name VARCHAR, radius_m DOUBLE);
         CREATE TABLE replay_utility(round_number INTEGER, util_seq BIGINT, t BIGINT, player_state BIGINT, kind VARCHAR,
                u DOUBLE, v DOUBLE, lane VARCHAR, radius_m DOUBLE);
         CREATE TABLE replay_rounds AS SELECT 0 round_number, 0 buy_end_ms, 15000 end_ms, NULL::BIGINT plant_ms,
                NULL::DOUBLE plant_u, NULL::DOUBLE plant_v, NULL::BIGINT defuse_ms, NULL::BIGINT explode_ms,
                'Blue' attacker_team, NULL::VARCHAR plant_site;
         CREATE TABLE rounds AS SELECT 0 round_number, -30000::BIGINT start_ms, 20000::BIGINT next_start_ms,
                'Red' winning_team, 'Eliminated' result, 15000::BIGINT result_ms;
         CREATE TABLE damage_events(time_ms BIGINT, damager_player_state BIGINT, victim_player_state BIGINT,
                killed BOOLEAN);
         CREATE TABLE player_alive_spans(player_state BIGINT, alive_from BIGINT, alive_until BIGINT);
         CREATE TABLE player_ult_casts(round_number INTEGER, player_state BIGINT, time_ms BIGINT);
         CREATE TABLE replay_utility_active(round_number INTEGER, util_seq BIGINT, on_t BIGINT, off_t BIGINT);
         CREATE TABLE team_entrants(round_number INTEGER, team VARCHAR, entry_order INTEGER, player VARCHAR,
                entry_ms BIGINT);
         CREATE TABLE team_left_early(round_number INTEGER, team VARCHAR, defender VARCHAR, from_lane VARCHAR,
                to_lane VARCHAR, left_ms BIGINT, arrived_ms BIGINT, attackers_seen INTEGER, att_util_there BOOLEAN);
         CREATE TABLE team_round_facts(round_number INTEGER, team VARCHAR, def_empty15 VARCHAR[]);
         CREATE TABLE round_tactics(round_number INTEGER, side VARCHAR, plant_ms BIGINT);
         CREATE TABLE player_movement AS
             SELECT t AS time_ms, ps AS player_state,
                    CASE ps WHEN 1 THEN 0.4 * t WHEN 2 THEN 3400 WHEN 3 THEN 6000 ELSE 8000 END::DOUBLE AS pos_x,
                    CASE ps WHEN 2 THEN 0.5 * (t - 7000) WHEN 4 THEN 500 ELSE 0 END::DOUBLE AS pos_y
             FROM range(0, 15001, 50) a(t), range(1, 5) b(ps);
         CREATE TABLE replay_frames AS
             SELECT 0 round_number, time_ms AS t, player_state, pos_y * 1e-4 + 0.5 AS u, pos_x * -1e-4 + 0.5 AS v,
                    NOT (player_state = 1 AND time_ms > 10000) AS alive
             FROM player_movement WHERE time_ms % 200 = 0;
         CREATE TABLE replay_kills AS SELECT 0 round_number, 10000 t, 3 killer, 1 victim, 0.5::DOUBLE killer_u,
                6000 * -1e-4 + 0.5 killer_v, 0.5::DOUBLE victim_u, 4000 * -1e-4 + 0.5 victim_v;
         CREATE TABLE kill_events AS SELECT 7 kill_id, 0 round_number, 10000 time_ms, 3 killer, 'Red' killer_team,
                1 victim, 'Blue' victim_team, false traded, false post_round, 6000::DOUBLE killer_x,
                0::DOUBLE killer_y, 4000::DOUBLE victim_x, 0::DOUBLE victim_y, true opening, false trade_kill,
                1::BIGINT victim_teammates_alive, 2::BIGINT killer_team_alive;
         CREATE TABLE death_context AS SELECT 7 kill_id, 16.16::DOUBLE nearest_teammate_m;
         CREATE TABLE tactic_utility(round_number INTEGER, player_state BIGINT, time_ms BIGINT, kind VARCHAR,
                lane VARCHAR, x DOUBLE, y DOUBLE);
         CREATE TABLE tactic_pos(round_number INTEGER, player_state BIGINT, t_ms BIGINT, x DOUBLE, y DOUBLE,
                lane VARCHAR, zone VARCHAR);
         CREATE TABLE round_plants(round_number INTEGER, plant_ms BIGINT, plant_site VARCHAR, x FLOAT, y FLOAT);
         CREATE TABLE team_exec_facts(round_number INTEGER, team VARCHAR, site VARCHAR, exec_ms BIGINT,
                exec_kinds VARCHAR[], entry_first VARCHAR, entry_ms BIGINT, entry_dry BOOLEAN, entry_died_s DOUBLE,
                entry_traded_3s BOOLEAN, entry_support_last_s DOUBLE);
         CREATE TABLE team_retake_facts(round_number INTEGER, team VARCHAR, plant_site VARCHAR, plant_ms BIGINT,
                anchor_players VARCHAR[], util_before BOOLEAN, first_alone BOOLEAN, alive INTEGER);
         CREATE TABLE team_retake_arrivals(round_number INTEGER, team VARCHAR, player VARCHAR, arrival_ms BIGINT,
                arrival_order INTEGER);",
    )
    .unwrap();
    con.execute_batch(TABLE).unwrap();
    let input = serde_json::from_value(serde_json::json!({
        "rules_version": "test",
        "teams": [{
            "team": "Blue",
            "candidates": [{"principle": "entry_trade_spacing", "kind": "trade", "round": 1}],
            "rounds": [{
                "round": 1, "side": "attack", "won": false, "result": "elimination",
                "kills": [{"t": "1:30", "killer": "Red C", "victim": "Blue A", "traded_3s": false, "mate_m": 16}],
                "exec": null, "plant": null, "retake": null
            }]
        }]
    }))
    .unwrap();
    (con, input)
}

const TABLE: &str = include_str!("../../../pipeline/sql/83_team_schematics.sql");

/// The scene with every movement window it asked for.
pub(super) fn with_scene<T>(
    con: &Connection,
    input: &SceneInput,
    f: impl FnOnce(&Context<'_>, &Scene) -> T,
) -> T {
    let data = Data::load(con, input).unwrap();
    let moves = Moves::default();
    let team = &input.teams[0];
    let cx = Context {
        data: &data,
        moves: &moves,
        round: data.round(1).unwrap(),
        team: &team.team,
        facts: &team.rounds[0],
        r: 1,
    };
    loop {
        let sc = cx.scene(Kind::Trade);
        script::build(&cx, &sc);
        if !moves.fetch(con).unwrap() {
            return f(&cx, &sc);
        }
    }
}

fn rows(con: &Connection) -> Vec<Schematic> {
    match read(con).unwrap() {
        Schematics::Rows(rows) => rows,
        Schematics::OldData => panic!("old data"),
    }
}

fn stored_count(con: &Connection) -> i64 {
    con.query_row("SELECT count(*) FROM team_schematics", [], |r| r.get(0))
        .unwrap()
}

#[test]
fn synthetic_trade_is_drawn_stored_and_read_back() {
    let (con, input) = synthetic();
    let (computed, summary) = compute(&con, &input, &CancelToken::default()).unwrap();
    assert_eq!(
        (summary.drawn, summary.dropped, summary.not_applicable.len()),
        (1, 0, 0),
        "{computed:?}"
    );
    assert_eq!(stored_count(&con), 0, "compute writes nothing");
    write(&con, &computed).unwrap();
    assert_eq!(rows(&con), computed);
    let row = &computed[0];
    assert!(row.drawn());
    assert_eq!(
        (row.mode.as_deref(), row.anchor_ms),
        (Some("position"), Some(10_000))
    );
    let sim = &row.script["sim"];
    assert_eq!(
        sim["edits"],
        serde_json::json!([{"actor": "Blue B", "hold": 7200, "go": null, "until": 7200}])
    );
    assert_eq!(sim["t0"], 5000);
    assert!(row.script["actual"].get("overlays").is_none());
    assert!(
        row.checks
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c[3] == "pass"),
        "{}",
        row.checks
    );
    // the static image needs nothing but this row
    for table in [
        "replay_transform",
        "replay_rounds",
        "replay_frames",
        "replay_kills",
        "replay_utility",
        "player_movement",
    ] {
        con.execute_batch(&format!("DROP TABLE {table}")).unwrap();
    }
    assert_eq!(rows(&con), computed);
    let els = row.elements.as_array().unwrap();
    assert!(els
        .iter()
        .all(|e| (e["type"] == "trail") == e["uv"].is_null()));
    let labels: Vec<_> = els
        .iter()
        .filter_map(|e| e["label"][1]["who"].as_str())
        .collect();
    assert_eq!(labels, ["Blue B", "Blue A", "Red C"]);
}

/// A trade spot without a simulation stays on the actual view, for a failed check and for a gap in the track.
#[test]
fn lost_simulation_keeps_the_trade_spot() {
    for (sql, code) in [
        // an enemy marker off its own movement (S14)
        ("UPDATE replay_frames SET u = u + 0.01 WHERE player_state = 4 AND t = 10000", "check_failed"),
        // no movement row around the hold but the copied one (S10)
        ("DELETE FROM player_movement WHERE player_state = 2 AND time_ms BETWEEN 6900 AND 7500 AND time_ms <> 7200", "check_failed"),
        // F4b: neither designated witness row of the hold (S10) has a position
        ("UPDATE player_movement SET pos_y = NULL WHERE player_state = 2 AND time_ms IN (7150, 7250)", "check_failed"),
    ] {
        let (con, input) = synthetic();
        con.execute_batch(sql).unwrap();
        let (computed, _) = compute(&con, &input, &CancelToken::default()).unwrap();
        let script = &computed[0].script;
        assert!(computed[0].drawn() && script["sim"].is_null(), "{sql}");
        assert_eq!(script["sim_unavailable"], code, "{sql}");
        let ghost = computed[0].elements.as_array().unwrap().iter().position(|e| e["type"] == "ghost").unwrap();
        assert_eq!(script["actual"]["overlays"], serde_json::json!([{"el": ghost, "from": 10_000, "to": 13_500}]));
        assert!(computed[0].checks.as_array().unwrap().iter().any(|c| c[3] == "fail"));
    }
}

#[test]
fn source_failures_drop_the_row() {
    for sql in [
        "UPDATE replay_kills SET victim_u = NULL",
        // F1b: one coordinate is no position, whichever it is
        "UPDATE replay_kills SET victim_v = NULL",
        "UPDATE kill_events SET victim_y = NULL",
        "UPDATE replay_kills SET killer_u = killer_u + 0.03",
        "UPDATE kill_events SET killer_x = killer_x + 300",
        "UPDATE player_movement SET pos_y = pos_y + 300 WHERE player_state = 2 AND time_ms BETWEEN 9700 AND 10300",
        "DELETE FROM player_movement WHERE player_state = 2 AND time_ms BETWEEN 9700 AND 10300",
    ] {
        let (con, input) = synthetic();
        con.execute_batch(sql).unwrap();
        let (computed, summary) = compute(&con, &input, &CancelToken::default()).unwrap();
        assert_eq!((summary.drawn, summary.dropped), (0, 1), "{sql}");
        let row = &computed[0];
        assert!(!row.drawn() && row.elements.is_null() && row.script.is_null() && row.inputs.is_null() && row.mode.is_none());
        assert!(row.checks.as_array().unwrap().iter().any(|c| c[3] == "fail" && c[4] == true), "{sql}");
        write(&con, &computed).unwrap();
        assert_eq!(rows(&con), computed);
    }
}

#[test]
fn missing_and_unknown_versions_read_as_old_data() {
    let con = Connection::open_in_memory().unwrap();
    assert_eq!(read(&con).unwrap(), Schematics::OldData, "no table");
    con.execute_batch("CREATE TABLE team_schematics AS SELECT 'drawn' AS status")
        .unwrap();
    assert_eq!(
        read(&con).unwrap(),
        Schematics::OldData,
        "no version column"
    );

    // every other field is malformed, of another type or missing: the version alone decides
    let malformed = "'' AS status, 'Nobody' AS team, 'x' AS round, 'not json' AS elements, '{' AS checks, NULL AS rules_version";
    for version in [
        "0",
        "2",
        "-1",
        "NULL::INTEGER",
        "1.4",
        "true",
        "'1'",
        "'new'",
        "'1x'",
        "99999999999999999999::HUGEINT",
    ] {
        con.execute_batch(&format!("CREATE OR REPLACE TABLE team_schematics AS SELECT {version} AS schema_version, {malformed}"))
            .unwrap();
        assert_eq!(
            read(&con).unwrap(),
            Schematics::OldData,
            "version {version}"
        );
    }
    // one unknown row makes the table old, whatever the others say
    let (con, input) = synthetic();
    let (computed, _) = compute(&con, &input, &CancelToken::default()).unwrap();
    write(&con, &computed).unwrap();
    assert_eq!(rows(&con).len(), 1);
    con.execute_batch(
        "INSERT INTO team_schematics (schema_version, elements) VALUES (2, 'not json')",
    )
    .unwrap();
    assert_eq!(read(&con).unwrap(), Schematics::OldData);
    // a known version is parsed, so a malformed field is an error, not old data and not an empty list
    con.execute_batch("UPDATE team_schematics SET schema_version = 1, elements = 'not json'")
        .unwrap();
    assert!(read(&con).is_err());

    let con = Connection::open_in_memory().unwrap();
    con.execute_batch(TABLE).unwrap();
    assert_eq!(
        read(&con).unwrap(),
        Schematics::Rows(Vec::new()),
        "an import without candidates"
    );
}

/// All rows or none: a failing row leaves what was there before.
#[test]
fn a_failed_write_leaves_no_partial_table() {
    let (con, input) = synthetic();
    let (computed, _) = compute(&con, &input, &CancelToken::default()).unwrap();
    let checked = TABLE.replace("round INTEGER,", "round INTEGER CHECK (round < 3),");
    assert_ne!(checked, TABLE);
    con.execute_batch(&checked).unwrap();
    let row = |round| Schematic {
        round,
        ..computed[0].clone()
    };
    assert!(write(&con, &[row(1), row(2), row(3)]).is_err());
    assert_eq!(stored_count(&con), 0);
    write(&con, &[row(2)]).unwrap();
    assert!(write(&con, &[row(1), row(3)]).is_err());
    assert_eq!(rows(&con), [row(2)]);
    write(&con, &[row(1)]).unwrap();
    assert_eq!(rows(&con), [row(1)], "the next write works");
}

#[test]
fn a_failed_or_cancelled_step_writes_nothing() {
    let (con, input) = synthetic();
    let cancel = CancelToken::default();
    cancel.cancel();
    assert_eq!(
        compute(&con, &input, &cancel).unwrap_err().kind,
        ErrorKind::Cancelled
    );

    let mut unknown_round = input.clone();
    let mut facts = unknown_round.teams[0].rounds[0].clone();
    facts.round = 9;
    unknown_round.teams[0].rounds.push(facts);
    unknown_round.teams[0].candidates.push(Candidate {
        round: 9,
        ..input.teams[0].candidates[0].clone()
    });
    assert_eq!(
        compute(&con, &unknown_round, &CancelToken::default())
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );

    let mut no_facts = input.clone();
    no_facts.teams[0].rounds.clear();
    assert_eq!(
        compute(&con, &no_facts, &CancelToken::default())
            .unwrap_err()
            .kind,
        ErrorKind::InvalidInput
    );

    con.execute_batch("DROP TABLE replay_kills").unwrap();
    assert!(compute(&con, &input, &CancelToken::default()).is_err());
    assert_eq!(stored_count(&con), 0);
}

/// F2b: the shipped reference alone says whether a map is supported. A supported map whose own import tables say
/// otherwise is a broken import: an error, never an empty table.
#[test]
fn the_shipped_reference_decides_the_map() {
    assert!(reference_has_map("Ascent") && reference_has_map("Port"));
    for map in ["Map", "", "map_codename", "ascent", "Ascent "] {
        assert!(!reference_has_map(map), "{map}");
    }
    // a map the reference does not have: no scenes, whatever the import's tables say
    for sql in [
        "UPDATE match SET map_codename = 'Nowhere'",
        "UPDATE match SET map_codename = 'Nowhere'; DELETE FROM replay_transform; UPDATE tactic_meta SET supported = false;
         DELETE FROM replay_meta",
    ] {
        let (con, input) = synthetic();
        con.execute_batch(sql).unwrap();
        assert_eq!(
            compute(&con, &input, &CancelToken::default()).unwrap(),
            (Vec::new(), SceneSummary::skipped("unsupported_map")),
            "{sql}"
        );
    }
    for sql in [
        "DELETE FROM tactic_meta",
        "ALTER TABLE tactic_meta DROP COLUMN supported",
        "UPDATE tactic_meta SET supported = false",
        "UPDATE tactic_meta SET supported = NULL",
        "INSERT INTO tactic_meta SELECT * FROM tactic_meta",
        "DROP TABLE tactic_meta",
        "DELETE FROM replay_transform",
        "UPDATE replay_transform SET y_scalar_add = NULL",
        "INSERT INTO replay_transform SELECT * FROM replay_transform",
        "DELETE FROM replay_meta",
        "ALTER TABLE replay_meta DROP COLUMN supported",
        "UPDATE replay_meta SET supported = false",
        // re-check 2: every metadata row names the match's map, and the match has one
        "ALTER TABLE replay_transform DROP COLUMN map_codename",
        "UPDATE replay_transform SET map_codename = 'Port'",
        "UPDATE replay_transform SET map_codename = NULL",
        "ALTER TABLE replay_meta DROP COLUMN map",
        "UPDATE replay_meta SET map = NULL",
        "UPDATE replay_meta SET map = 'Port'",
        "ALTER TABLE tactic_meta DROP COLUMN map_codename",
        "UPDATE tactic_meta SET map_codename = 'Port'",
        "UPDATE match SET map_codename = ''",
        "UPDATE match SET map_codename = '  '",
        "UPDATE match SET map_codename = NULL",
        "DELETE FROM match",
        "INSERT INTO match SELECT * FROM match",
    ] {
        let (con, input) = synthetic();
        con.execute_batch(sql).unwrap();
        assert_eq!(
            compute(&con, &input, &CancelToken::default())
                .unwrap_err()
                .kind,
            ErrorKind::InvalidInput,
            "{sql}"
        );
        assert_eq!(stored_count(&con), 0, "{sql}");
    }
}

/// F4b: the witnesses are exactly the two designated raw rows. Without a position they cannot witness, and the rows
/// next to them (0.4 m off, inside the 0.5 m tolerance) never take their place.
#[test]
fn a_designated_witness_without_a_position_is_no_witness() {
    let death = |sql: &str| {
        let (con, input) = synthetic();
        con.execute_batch(sql).unwrap();
        let (computed, _) = compute(&con, &input, &CancelToken::default()).unwrap();
        computed.into_iter().next().unwrap()
    };
    // Blue A dies at 10 000: 9 950 is the last row before the copied one, 10 050 the first after
    for sql in [
        "UPDATE player_movement SET pos_y = NULL WHERE player_state = 1 AND time_ms IN (9950, 10050)",
        "UPDATE player_movement SET pos_x = NULL WHERE player_state = 1 AND time_ms IN (9950, 10050)",
    ] {
        let row = death(sql);
        assert!(!row.drawn(), "{sql}");
        let s2: Vec<_> = row.checks.as_array().unwrap().iter().filter(|c| c[0] == "S2").collect();
        assert!(s2.iter().any(|c| c[3] == "fail" && c[4] == true), "{sql}: {s2:?}");
    }
    // one designated row is enough, and a position on any other row does not matter
    for sql in [
        "UPDATE player_movement SET pos_y = NULL WHERE player_state = 1 AND time_ms = 9950",
        "UPDATE player_movement SET pos_y = NULL WHERE player_state = 1 AND time_ms = 10050",
        "UPDATE player_movement SET pos_y = NULL WHERE player_state = 1 AND time_ms IN (9900, 10100)",
    ] {
        assert!(death(sql).drawn(), "{sql}");
    }
}
