//! TD-2 R8: the one round clock (`stat::round_time`, the timeline's `dto_time`) on the fixed table that the
//! TypeScript twin (`app/src/round-clock.ts`) is tested against too (`app/tests/round-clock.test.ts`).
use demo_coach_engine::timeline::{round_time, tenths};
use serde_json::Value;

#[test]
fn the_clock_table() {
    let t: Value = serde_json::from_str(include_str!("round_clock_table.json")).unwrap();
    let buy_end = t["buy_end"].as_i64().unwrap();
    let mut n = 0;
    for x in t["time"].as_array().unwrap() {
        let ms = x["ms"].as_i64().unwrap();
        assert_eq!(round_time(ms, buy_end, x["plant"].as_i64()), x["want"].as_str().unwrap(), "{x}");
        n += 1;
    }
    for x in t["tenths"].as_array().unwrap() {
        assert_eq!(tenths(x["ms"].as_i64().unwrap()), x["want"].as_str().unwrap(), "{x}");
        n += 1;
    }
    assert!(n >= 30);
}
