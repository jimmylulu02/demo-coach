//! TA-2b on the 13 local matches: the engine's round timeline (Life, registry K1-K12 / U, scene evidence, rotate
//! holds). The row and reader parity runs in the app (coach/round_replay); here the registry is dumped for the
//! reference comparison (`round_replay_proto.py --registry-diff`). Missing local inputs are failures, never skipped.
use demo_coach_engine::{
    analyze,
    schematics::SceneInput,
    timeline::{RotateStage, Timeline},
    Analysis, CancelToken, CliExporter, Options,
};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

fn golden() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/team_schematics")
}
fn matches() -> Vec<String> {
    let mut ids: Vec<_> = fs::read_dir(golden().join("inputs"))
        .unwrap()
        .map(|e| e.unwrap().path().file_stem().unwrap().to_str().unwrap().to_owned())
        .collect();
    ids.sort();
    assert_eq!(ids.len(), 13);
    ids
}
fn input(id: &str) -> SceneInput {
    serde_json::from_slice(&fs::read(golden().join(format!("inputs/{id}.json"))).unwrap()).unwrap()
}
fn analysis(id: &str) -> Analysis {
    let exports = PathBuf::from(std::env::var_os("VRF_COACH_EXPORTS").expect("source scripts/env.sh"));
    analyze(
        &exports.join(id),
        &CliExporter { vrfkit: "unused-tool".into() },
        &Options::default(),
        &|_| {},
        &CancelToken::default(),
    )
    .unwrap()
}

/// The registry, missing rows, first kill, evidence outline and rotate stages of every round: no coordinates.
fn outline(t: &Timeline) -> Value {
    let rounds: Vec<Value> = t
        .rounds
        .iter()
        .map(|tl| {
            json!({
                "r": tl.round,
                "first": tl.registry.first,
                "missing": tl.registry.missing.iter().map(|(c, w)| json!([c, w])).collect::<Vec<_>>(),
                "events": tl.registry.events.iter().map(|e| json!({
                    "id": e.id, "kind": e.kind.name(), "t": e.t, "a": e.actors,
                    "rows": e.rows.iter().map(|r| json!([r.code, r.class.name(), r.ok])).collect::<Vec<_>>(),
                })).collect::<Vec<_>>(),
                "rotate": tl.rotate.iter().map(|a| json!([a.event, match &a.stage {
                    RotateStage::Built(b) => json!({"ok": b.evidence.checks_ok, "lane": format!("{:?}", b.at_exec)}),
                    s => json!(s.note()),
                }])).collect::<Vec<_>>(),
            })
        })
        .collect();
    let scenes: Vec<Value> = t
        .scenes
        .iter()
        .map(|s| {
            json!([s.team, s.round, s.kind.name(), format!("{:?}", s.outcome),
                   s.built.as_ref().map(|b| json!({"sim": b.sim.is_some(), "un": b.unavailable,
                       "ok": b.checks_ok, "marks": b.marks.len(), "ov": b.overlays}))])
        })
        .collect();
    json!({"rounds": rounds, "scenes": scenes})
}

#[test]
#[ignore = "needs the 13 local exports (VRF_COACH_EXPORTS)"]
fn dump_registry() {
    let out = PathBuf::from(std::env::var("VRF_COACH_HOME").expect("source scripts/env.sh"))
        .join("qa/TA-2b/phase1/engine_registry");
    fs::create_dir_all(&out).unwrap();
    for id in matches() {
        let mut a = analysis(&id);
        let (_, timeline) = a
            .build_schematics_with_timeline(&input(&id), &CancelToken::default())
            .unwrap();
        let t = timeline.expect("supported map");
        fs::write(out.join(format!("{id}.json")), outline(&t).to_string()).unwrap();
    }
}
