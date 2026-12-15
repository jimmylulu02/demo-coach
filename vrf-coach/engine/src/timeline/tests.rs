//! Unit tests of the round timeline's table: one transaction, version first.
use super::*;

fn con() -> Connection {
    let con = Connection::open_in_memory().unwrap();
    con.execute_batch(include_str!("../../../pipeline/sql/84_team_round_replay.sql"))
        .unwrap();
    con
}

fn row(team: &str, round: i64) -> ReplayRow {
    ReplayRow {
        team: team.into(),
        round,
        row: serde_json::json!({"v": PROJ_V, "team": team, "r": round, "state": "nothing"}),
    }
}

#[test]
fn rows_are_written_in_one_transaction() {
    let con = con();
    write(&con, &[row("Red", 1), row("Blue", 1)]).unwrap();
    assert!(matches!(read(&con, "Red").unwrap(), StoredRows::Rows(r) if r.len() == 1));
    // a failure in the middle of a write (a NOT NULL key) leaves the previous rows: nothing partial
    con.execute_batch("ALTER TABLE team_round_replay ALTER COLUMN team SET NOT NULL")
        .unwrap();
    let mut bad = row("Red", 2);
    bad.team = String::new();
    let rows = [row("Red", 3), bad, row("Blue", 3)];
    con.execute_batch("CREATE TEMP TABLE guard AS SELECT 1").unwrap();
    // make the second insert fail: a CHECK on an empty team
    con.execute_batch(
        "CREATE TABLE t2 AS SELECT * FROM team_round_replay; DROP TABLE team_round_replay;
         CREATE TABLE team_round_replay (v INTEGER, team VARCHAR CHECK (team <> ''), round INTEGER,
                                         row_json VARCHAR, rules_version VARCHAR);
         INSERT INTO team_round_replay SELECT * FROM t2; DROP TABLE t2;",
    )
    .unwrap();
    assert!(write(&con, &rows).is_err());
    let StoredRows::Rows(red) = read(&con, "Red").unwrap() else {
        panic!("table")
    };
    assert_eq!(red.iter().map(|r| r.round).collect::<Vec<_>>(), [1]);
    let StoredRows::Rows(blue) = read(&con, "Blue").unwrap() else {
        panic!("table")
    };
    assert_eq!(blue.iter().map(|r| r.round).collect::<Vec<_>>(), [1]);
}

#[test]
fn version_is_read_first() {
    let con = con();
    write(&con, &[row("Red", 1)]).unwrap();
    // a v2 row with a malformed body: its JSON is never read
    con.execute_batch(
        "INSERT INTO team_round_replay VALUES (2, 'Red', 2, '{not json', 'round-replay/7');
         INSERT INTO team_round_replay VALUES (NULL, 'Red', 3, NULL, NULL);",
    )
    .unwrap();
    let StoredRows::Rows(rows) = read(&con, "Red").unwrap() else {
        panic!("table")
    };
    assert_eq!(rows.len(), 3);
    assert!(rows[0].json.is_some());
    assert_eq!((rows[1].v, rows[1].json.as_deref()), (Some(2), None));
    assert_eq!((rows[2].v, rows[2].json.as_deref()), (None, None));
    // no table, or a layout this build does not know
    con.execute_batch("DROP TABLE team_round_replay; CREATE TABLE team_round_replay (v VARCHAR, team VARCHAR)")
        .unwrap();
    assert_eq!(read(&con, "Red").unwrap(), StoredRows::Missing);
    con.execute_batch("DROP TABLE team_round_replay").unwrap();
    assert_eq!(read(&con, "Red").unwrap(), StoredRows::Missing);
}

#[test]
fn canonical_json_sorts_keys() {
    let v = serde_json::json!({"b": [1, {"d": 2.5, "c": "é"}], "a": null});
    assert_eq!(canonical(&v), r#"{"a":null,"b":[1,{"c":"é","d":2.5}]}"#);
}

/// The second write test (ruling 3): on a fresh import table a write that fails in the middle leaves no row at all.
#[test]
fn a_failed_write_leaves_no_row() {
    let con = con();
    con.execute_batch(
        "DROP TABLE team_round_replay;
         CREATE TABLE team_round_replay (v INTEGER, team VARCHAR CHECK (team <> ''), round INTEGER,
                                         row_json VARCHAR, rules_version VARCHAR);",
    )
    .unwrap();
    let mut bad = row("Blue", 2);
    bad.team = String::new();
    assert!(write(&con, &[row("Red", 1), row("Red", 2), bad, row("Blue", 3)]).is_err());
    let n: i64 = con.query_row("SELECT count(*) FROM team_round_replay", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 0);
}

// ---- synthetic fixtures M2 (Life) and the Life half of M4 (docs/ROUND_REPLAY.md G.2) ------------------------------
use crate::schematics::data::{KillEvent, Player, Round};

fn player(ps: i64, team: &str) -> Player {
    Player { ps, team: team.into(), agent: String::new(), label: format!("{team} P{ps}") }
}

fn death(t: i64, victim: i64) -> KillEvent {
    KillEvent {
        id: t * 10 + victim,
        t,
        killer: None,
        killer_team: None,
        victim: Some(victim),
        victim_team: None,
        traded: false,
        post_round: false,
        opening: false,
        trade_kill: false,
        victim_teammates_alive: None,
        killer_team_alive: None,
        killer_xy: None,
        victim_xy: None,
        nearest_teammate_m: None,
    }
}

fn life(players: &[Player], deaths: &[(i64, i64)], spans: &[(i64, i64, i64)], end: i64) -> Life {
    let round = Round {
        start: 0,
        end,
        spans: spans.to_vec(),
        kill_events: deaths.iter().map(|(t, v)| death(*t, *v)).collect(),
        ..Round::default()
    };
    Life::new(players, &round)
}

#[test]
fn m2_tie_rule_deaths_at_t_are_applied_at_t() {
    let l = life(
        &[player(1, "Red"), player(2, "Red"), player(3, "Blue")],
        &[(5000, 1), (5000, 2)],
        &[(1, 0, 5050), (2, 0, 5050), (3, 0, 9000)],
        9000,
    );
    assert_eq!(l.alive("Red", 4999), [1, 2]);
    assert_eq!(l.alive("Red", 5000), Vec::<i64>::new());
}

#[test]
fn m2_tie_rule_a_revive_at_the_death_ms_leaves_the_player_alive() {
    let l = life(&[player(1, "Red")], &[(5000, 1)], &[(1, 0, 5050), (1, 5000, 9000)], 9000);
    assert!(l.alive_ps(1, 5000));
}

#[test]
fn m2_presence_a_player_with_no_alive_span_is_not_alive() {
    let l = life(&[player(1, "Red"), player(2, "Red")], &[], &[(1, 0, 9000)], 9000);
    assert_eq!(l.alive("Red", 4000), [1]);
}

/// M4, Life half: the edited actor must be alive at the hold (2 s). Death at 1.5 s and a revive at 1.8 s: alive; no
/// revive: dead, so the actor cannot be edited (the app's `validate_script` half reads this flag).
#[test]
fn m4_death_before_the_fork_then_revive_and_without_revive() {
    let revived = life(&[player(1, "Red")], &[(1500, 1)], &[(1, 0, 1550), (1, 1800, 99_999)], 10_000);
    assert!(revived.alive_ps(1, 2000));
    let dead = life(&[player(1, "Red")], &[(1500, 1)], &[(1, 0, 1550)], 10_000);
    assert!(!dead.alive_ps(1, 2000));
}

// ---- LIFE-3i: a span that starts exactly 3,000 ms after a death (docs/ROUND_REPLAY.md A.2) -----------------------
fn agent(ps: i64, team: &str, agent: &str) -> Player {
    Player { ps, team: team.into(), agent: agent.into(), label: format!("{team} {agent}") }
}

/// Red Viper (1) dies at 10 s; the corpse's span starts at `start` and covers the round end (30 s). Red Sage (2),
/// Blue Sage (3) and the casts in `ults` (player, time).
fn revive_life(victim: &str, start: i64, ults: &[(i64, i64)]) -> Life {
    let players = [agent(1, "Red", victim), agent(2, "Red", "Sage"), agent(3, "Blue", "Sage")];
    let round = Round {
        start: 0,
        end: 30_000,
        spans: vec![(1, 0, 10_050), (1, start, 99_999), (2, 0, 99_999), (3, 0, 99_999)],
        kill_events: vec![death(10_000, 1)],
        ults: ults.to_vec(),
        ..Round::default()
    };
    Life::new(&players, &round)
}

fn revived(l: &Life) -> bool {
    l.alive_ps(1, 29_000) && l.alive_ps(1, 30_000)
}

#[test]
fn life_3i_exactly_3000_without_an_ultimate_is_not_a_revive() {
    let l = revive_life("Viper", 13_000, &[]);
    assert!(!l.alive_ps(1, 13_000), "dead at the span start");
    assert!(!l.alive_ps(1, 20_000), "dead after the span start");
    assert!(!l.alive_ps(1, 30_000), "dead at the round end");
    assert_eq!(l.alive("Red", 30_000), [2]);
}

#[test]
fn life_3i_a_teammate_sage_ultimate_keeps_the_revive() {
    // b4bb658f R12: the Sage casts 2,091 ms after the death
    assert!(revived(&revive_life("Viper", 13_000, &[(2, 12_091)])));
    // both ends of [death, span start] are included
    assert!(revived(&revive_life("Viper", 13_000, &[(2, 10_000)])), "Sage ult at the death");
    assert!(revived(&revive_life("Viper", 13_000, &[(2, 13_000)])), "Sage ult at the span start");
    // and nothing outside them
    assert!(!revived(&revive_life("Viper", 13_000, &[(2, 9_999)])), "Sage ult 1 ms before the death");
    assert!(!revived(&revive_life("Viper", 13_000, &[(2, 13_001)])), "Sage ult 1 ms after the span start");
}

#[test]
fn life_3i_an_enemy_sage_ultimate_does_not_count() {
    assert!(!revived(&revive_life("Viper", 13_000, &[(3, 12_091)])));
}

#[test]
fn life_3i_the_players_own_ultimate_keeps_the_revive() {
    assert!(revived(&revive_life("Clove", 13_000, &[(1, 11_000)])));
    assert!(revived(&revive_life("Viper", 13_000, &[(1, 13_000)])));
}

#[test]
fn life_3i_no_tolerance_2999_and_3001_are_revives() {
    assert!(revived(&revive_life("Viper", 12_999, &[])));
    assert!(revived(&revive_life("Viper", 13_001, &[])));
}

#[test]
fn life_3i_a_later_span_after_the_dropped_one_is_the_revive() {
    let players = [agent(1, "Red", "Viper"), agent(2, "Red", "Sage")];
    let round = Round {
        start: 0,
        end: 30_000,
        spans: vec![(1, 0, 10_050), (1, 13_000, 17_000), (1, 20_000, 99_999), (2, 0, 99_999)],
        kill_events: vec![death(10_000, 1)],
        ults: vec![(2, 19_900)],
        ..Round::default()
    };
    let l = Life::new(&players, &round);
    assert!(!l.alive_ps(1, 15_000), "the corpse span is not a revive");
    assert!(!l.alive_ps(1, 19_999));
    assert!(l.alive_ps(1, 20_000), "the next span is");
    assert!(l.alive_ps(1, 30_000));
}

/// Guard 3 (the user's, 2026-12-02): Phoenix or KAY/O with their own ultimate in the 15,000 ms before the death.
#[test]
fn life_3i_phoenix_or_kayo_with_their_own_ultimate_before_the_death_is_revived() {
    for a in ["Phoenix", "KAY/O"] {
        assert!(revived(&revive_life(a, 13_000, &[(1, 0)])), "{a}: ult 10 s before the death");
        assert!(revived(&revive_life(a, 13_000, &[(1, -5_000)])), "{a}: ult exactly 15 s before the death");
        assert!(!revived(&revive_life(a, 13_000, &[(1, -6_000)])), "{a}: ult 16 s before the death");
        assert!(!revived(&revive_life(a, 13_000, &[])), "{a}: no ult");
    }
    // the guard is theirs only: another agent's ult 10 s before the death does not keep the span
    assert!(!revived(&revive_life("Viper", 13_000, &[(1, 0)])));
    // and only their own ult: a teammate's cast 10 s before does not count
    assert!(!revived(&revive_life("KAY/O", 13_000, &[(2, 0)])));
}

/// Checkpoint A: the budget measure counts what is stored. A byte more in any JSON column or row is a byte more in the
/// total, and a table over the budget is over it.
#[test]
fn the_budget_measure_counts_every_stored_json() {
    let con = con();
    con.execute_batch(include_str!("../../../pipeline/sql/83_team_schematics.sql")).unwrap();
    assert_eq!(stored_json_bytes(&con).unwrap(), (0, 0));
    con.execute_batch(
        "INSERT INTO team_schematics (status, team, principle, rules_version, script, elements, checks, inputs, coverage,
                                      subject, near)
         VALUES ('drawn', 'Red', 'p', 'r', 'aa', 'bbb', 'c', 'd', 'e', 'f', 'g');
         INSERT INTO team_round_replay (v, team, round, row_json) VALUES (3, 'Blue', 1, '{}');",
    )
    .unwrap();
    // drawn 5 + Red 3 + p 1 + r 1 + aa 2 + bbb 3 + c, d, e, f, g 5 = 20, + 20; Blue 4 + {} 2 + 12
    assert_eq!(stored_json_bytes(&con).unwrap(), (40, 18));
    con.execute_batch("UPDATE team_schematics SET elements = elements || 'x'").unwrap();
    assert_eq!(stored_json_bytes(&con).unwrap(), (41, 18));
    con.execute_batch(&format!("UPDATE team_round_replay SET row_json = repeat('x', {BUDGET_BYTES})")).unwrap();
    let (ts, rr) = stored_json_bytes(&con).unwrap();
    assert!(ts + rr > BUDGET_BYTES);
}
