//! The reader: stored `team_round_replay` rows -> the page's language-free team response (docs/ROUND_REPLAY.md A.6,
//! A.7, H1). Its only inputs are the retained rows, the `team_schematics` scripts and elements they reference, this
//! team's coach DTO round blocks and TA-1 result, the round's retained replay tracks and the map scale. It never sees
//! import-time builder state. Reference: research/ai2/round_replay_proto.py `assemble_team_data`.
use super::super::{
    assessment::{self, SchematicModes},
    dto::{InputError, Team},
    items, string,
};
use super::{request, view::{dto_result_key, truthy}};
use demo_coach_engine::{
    schematics::{Schematic, Schematics},
    timeline::{decimals, ReaderPlayer, ReaderTracks, RoundTracks, StoredRows, PROJ_V},
    Analysis, EngineError, ErrorKind,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;

const CUE_TAIL_MS: i64 = 6000;
const FRESH_MS: i64 = 200;
const TRACK_LEAD_MS: i64 = 2000;
const MOMENT_KINDS: [&str; 18] = [
    "end", "first_blood", "exec", "entry", "plant", "clutch", "untraded", "trade_kill", "left_early", "arrival",
    "setup15", "death_trade", "death", "anchor_death", "kill_exec", "arrival_n", "util", "untraded3",
];

fn failed(what: &str) -> EngineError {
    EngineError::new(ErrorKind::PipelineFailed, what)
}

fn r5(x: Option<f64>) -> Value {
    json!(x.map(|x| decimals(x, 5)))
}

/// A team-level read state without rounds (A.7): missing (with a reason), old_version, unsupported_map.
fn team_state(team: &str, read: &str, reason: Option<&str>) -> Value {
    let mut out = json!({"v": PROJ_V, "read": read, "team": team, "rounds": []});
    if let Some(reason) = reason {
        out["reason"] = json!(reason);
    }
    out
}

/// The page's team response for one (match, team); with `round`, only that round (a missing round reads as
/// `missing`, reason `no_round`; never another round).
pub fn read(analysis: &Analysis, team: Team, round: Option<i64>) -> Result<Value, EngineError> {
    let (out, _) = assemble(analysis, team, true)?;
    Ok(match round {
        Some(r) if out["read"] == "ok" => {
            match items(&out["rounds"]).iter().find(|x| x["r"] == r) {
                Some(one) => {
                    let mut out = out.clone();
                    out["rounds"] = json!([one]);
                    out
                }
                None => team_state(team.name(), "missing", Some("no_round")),
            }
        }
        _ => out,
    })
}

/// TD-2 R1: what the level picks read from this reader's team response, round by round, so the picks use the same
/// `bad` / `st` the dual replay shows (docs/TACTICS_LEVELS.md 5).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Mark {
    pub r: i64,
    /// "attack" / "defense"; empty when the round has no coach DTO.
    pub side: String,
    /// The round's row was read (a broken row reads `missing` and is not played for the picks).
    pub played: bool,
    pub won: bool,
    /// The number of TA-1 bad principles of the round.
    pub bad: usize,
    /// Some view of the round is simulated (`st == "sim"`).
    pub sim: bool,
}

/// The marks of one team, from the same `assemble` the `round_replay` command runs (tracks are not read: `bad` and
/// `st` do not depend on them). `None` when the round replay does not read `ok`.
pub(crate) fn marks(analysis: &Analysis, team: Team) -> Result<Option<Vec<Mark>>, EngineError> {
    let (resp, _) = assemble(analysis, team, false)?;
    if resp["read"] != "ok" {
        return Ok(None);
    }
    Ok(Some(
        items(&resp["rounds"])
            .iter()
            .filter_map(|x| {
                Some(Mark {
                    r: x["r"].as_i64()?,
                    side: string(&x["side"]).to_owned(),
                    played: x["read"] != "missing",
                    won: truthy(&x["won"]),
                    bad: items(&x["bad"]).len(),
                    sim: items(&x["views"]).iter().any(|v| v["st"] == "sim"),
                })
            })
            .collect(),
    ))
}

struct Ctx<'a> {
    team: &'static str,
    players: &'a [ReaderPlayer],
    upm: f64,
}

impl Ctx<'_> {
    fn ps(&self, eng: &str) -> Option<i64> {
        self.players.iter().find(|p| p.label == eng).map(|p| p.ps)
    }
    fn m_to_u(&self, m: &Value) -> Option<f64> {
        m.as_f64().filter(|x| *x != 0.0).map(|x| x * self.upm)
    }
}

/// The response and the inconsistencies the reader noticed between a row and what it references (none expected).
pub(crate) fn assemble(analysis: &Analysis, team: Team, tracks_ok: bool) -> Result<(Value, Vec<String>), EngineError> {
    let name = team.name();
    let rows = match analysis.round_replay_rows(name)? {
        StoredRows::Missing => return Ok((team_state(name, "missing", Some("no_table")), Vec::new())),
        StoredRows::Rows(rows) => rows,
    };
    // C1: the version first, before anything else is parsed
    if rows.iter().any(|x| x.v != Some(PROJ_V)) {
        return Ok((team_state(name, "old_version", None), Vec::new()));
    }
    let data = match request(&analysis.report, team) {
        Ok(data) => data,
        Err(InputError::UnsupportedMap) => return Ok((team_state(name, "unsupported_map", None), Vec::new())),
        Err(InputError::DuplicateAgent) => {
            return Ok((team_state(name, "missing", Some("duplicate_agent")), Vec::new()))
        }
        Err(_) => return Err(failed("round replay reader input")),
    };
    let Some(upm) = analysis.round_replay_units_per_metre()? else {
        return Ok((team_state(name, "unsupported_map", None), Vec::new()));
    };
    if rows.is_empty() {
        return Ok((team_state(name, "missing", Some("no_rows")), Vec::new()));
    }
    let m = &data["matches"][0];
    let alias = string(&m["match"]).to_owned();
    let res = assessment::assess(&data, &alias, &SchematicModes::default())
        .map_err(|_| failed("round replay reader assessment"))?;
    let res = serde_json::to_value(&res).map_err(|_| failed("round replay reader assessment"))?;
    let mut bad: BTreeMap<i64, Vec<Value>> = BTreeMap::new();
    for it in items(&res["items"]) {
        for unit in items(&it["bad_units"]) {
            if let Some(r) = unit[1].as_i64() {
                bad.entry(r).or_default().push(it["principle"].clone());
            }
        }
    }
    let players = analysis.round_replay_players()?;
    let cx = Ctx {
        team: name,
        players: &players,
        upm,
    };
    let schematics = match analysis.schematics()? {
        Schematics::Rows(rows) => rows,
        Schematics::OldData => Vec::new(),
    };
    let dtos: BTreeMap<i64, &Value> = items(&m["rounds"]).iter().filter_map(|x| Some((x["r"].as_i64()?, x))).collect();
    let mut rounds = Vec::new();
    let mut score = [0, 0];
    let mut issues = Vec::new();
    for stored in &rows {
        let r = stored.round;
        let dto = dtos.get(&r).copied();
        let row: Option<Value> = stored.json.as_deref().and_then(|j| serde_json::from_str(j).ok());
        let (Some(row), Some(dto)) = (row.filter(|row| valid_row(row, name, r)), dto) else {
            // ruling 4: a row that fails the structure / type check reads as missing for that round only
            let mut x = json!({"r": r, "v": PROJ_V, "read": "missing", "reason": "broken_row", "score": score, "views": []});
            if let Some(dto) = dto {
                x["side"] = dto["side"].clone();
                x["won"] = dto["won"].clone();
                x["res"] = json!(dto_result_key(dto));
                score[if truthy(&dto["won"]) { 0 } else { 1 }] += 1;
            }
            rounds.push(x);
            continue;
        };
        // fix F3: no tracks (a missing table, no replay, no frames) is the static fallback with its reason, never an error
        let (tracks, tracks_why) = if tracks_ok {
            match analysis.round_replay_tracks(r, row["clk"][0].as_i64().unwrap_or_default() - TRACK_LEAD_MS)? {
                RoundTracks::Tracks(t) => (Some(t), None),
                RoundTracks::Missing(why) => (None, Some(why)),
            }
        } else {
            (None, Some("no_replay"))
        };
        let mut views = Vec::new();
        for sv in items(&row["views"]) {
            let p = string(&sv["p"]);
            let entry = schematics
                .iter()
                .find(|s| s.team == name && s.round == r && s.principle == p && s.status == "drawn");
            let (d, script) = derive_view(sv, &row, entry, tracks.as_ref(), &cx, &mut issues);
            views.push((d, script));
        }
        rounds.push(round_response(&row, dto, bad.get(&r).cloned().unwrap_or_default(), &views, score, tracks_why));
        score[if truthy(&dto["won"]) { 0 } else { 1 }] += 1;
    }
    Ok((
        json!({
            "v": PROJ_V, "read": "ok", "team": name, "score": m["score"], "first_side": m["first_side_us"],
            "issues": res["issues"], "rounds": rounds,
        }),
        issues,
    ))
}

// ---- the structure / type check of one stored row (ruling 4) --------------------------------------------------
fn int(v: &Value) -> bool {
    v.as_i64().is_some()
}
fn opt_int(v: &Value) -> bool {
    v.is_null() || int(v)
}
fn strs(v: &Value) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(Value::is_string))
}
fn index_list(v: &Value, n: usize) -> bool {
    v.as_array()
        .is_some_and(|a| a.iter().all(|i| i.as_u64().is_some_and(|i| (i as usize) < n)))
}
fn obj_with<'a>(v: &'a Value, allowed: &[&str]) -> Option<&'a Map<String, Value>> {
    v.as_object().filter(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
}

/// The JSON type of one stored fact (fix F5). `Opt*` also allows null.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Ty {
    Int,
    OptInt,
    Num,
    OptNum,
    Bool,
    OptBool,
    Str,
    OptStr,
    Strs,
    /// [[engine label, "+N.N"], ...] (the retake arrivals).
    Pairs,
}

fn ty_ok(v: &Value, t: Ty) -> bool {
    match t {
        Ty::Int => int(v),
        Ty::OptInt => opt_int(v),
        Ty::Num => v.is_number(),
        Ty::OptNum => v.is_null() || v.is_number(),
        Ty::Bool => v.is_boolean(),
        Ty::OptBool => v.is_null() || v.is_boolean(),
        Ty::Str => v.is_string(),
        Ty::OptStr => v.is_null() || v.is_string(),
        Ty::Strs => strs(v),
        Ty::Pairs => v
            .as_array()
            .is_some_and(|a| a.iter().all(|x| x.as_array().is_some_and(|x| x.len() == 2 && x.iter().all(Value::is_string)))),
    }
}

/// An object whose every key is in `spec`, with that key's type (absent keys allowed).
fn typed(v: &Value, spec: &[(&str, Ty)]) -> bool {
    v.as_object()
        .is_some_and(|o| o.iter().all(|(k, x)| spec.iter().find(|s| s.0 == k).is_some_and(|s| ty_ok(x, s.1))))
}

/// An object that has `required` and whose `spec` keys, where present, have their type (other keys allowed).
fn fields(v: &Value, spec: &[(&str, Ty)], required: &[&str]) -> bool {
    v.as_object().is_some_and(|o| {
        required.iter().all(|k| o.contains_key(*k)) && spec.iter().all(|(k, t)| o.get(*k).is_none_or(|x| ty_ok(x, *t)))
    })
}

fn list_of(v: &Value, ok: impl Fn(&Value) -> bool) -> bool {
    v.as_array().is_some_and(|a| a.iter().all(ok))
}

/// The stored facts of a moment kind and their types: exactly the moment manifest (`moments::manifest`).
pub(super) fn fact_types(kind: &str) -> &'static [(&'static str, Ty)] {
    use Ty::*;
    match kind {
        "first_blood" => &[("ours", Bool), ("un", Bool), ("mate_m", Num)],
        "exec" => &[("site", Str), ("kinds", Strs), ("ours", Bool)],
        "entry" => &[
            ("site", Str), ("kinds", Strs), ("ours", Bool), ("merged", Bool), ("dry", Bool), ("died_s", Num),
            ("traded", Bool), ("kill_off", Int),
        ],
        "plant" => &[("site", Str), ("ours", Bool), ("a_us", Int), ("a_them", Int)],
        "untraded" => &[("mate_m", Num)],
        "left_early" => &[("from", Str), ("to", Str), ("seen", Int), ("util", Bool), ("arr", Int)],
        "setup15" => &[("lanes", Strs)],
        "arrival" => &[("site", Str), ("util_before", Bool), ("first_alone", Bool), ("died", Int), ("second", Int)],
        "clutch" => &[("ours", Bool), ("n_opp", Int)],
        "end" => &[("res", Str), ("won", Bool), ("term", Str), ("by_us", Bool)],
        "kill_exec" => &[("entrant", Bool), ("ref_t", Int)],
        "util" => &[("kind", Str), ("site", Str), ("ref_t", Int)],
        "death_trade" => &[("near", Str)],
        _ => &[],
    }
}

/// A view's text facts by principle and their types (C.0; `choice::text_facts` and the trade fallback).
pub(super) fn text_fact_types(p: &str) -> &'static [(&'static str, Ty)] {
    use Ty::*;
    match p {
        "entry_trade_spacing" => &[("d", Num), ("trader", OptStr), ("gain_m", Num), ("back_s", Num)],
        "exec_chain_tight" => &[("support_last_s", OptNum)],
        "retake_together" => &[("alive", Int), ("arrivals", Pairs), ("first_alone", Bool), ("util_before", OptBool)],
        "econ_buy_together" => &[("buy", OptStr)],
        "def_setup_cover" => &[("lanes", Strs)],
        "entry_not_dry" => &[("site", OptStr)],
        _ => &[],
    }
}

const RT_TYPES: [(&str, Ty); 3] = [("util_before", Ty::OptBool), ("first_alone", Ty::OptBool), ("anchors", Ty::Int)];
const ROTATE_TYPES: [(&str, Ty); 8] = [
    ("who", Ty::Str),
    ("from", Ty::OptStr),
    ("to", Ty::OptStr),
    ("left", Ty::Int),
    ("arr", Ty::OptInt),
    ("seen", Ty::OptInt),
    ("exec", Ty::Int),
    ("site", Ty::OptStr),
];

/// A rotate script stored in the row (`src: rotate`): the fields the reader reads from it, with their types.
fn valid_rotate_script(s: &Value) -> bool {
    use Ty::*;
    let moment = |m: &Value| {
        fields(m, &[("t", Int), ("kind", Str), ("slot", OptStr), ("actors", Strs)], &["t", "kind"])
            && m.get("f").is_none_or(|f| f.is_null() || typed(f, &[("from", OptStr), ("site", OptStr)]))
    };
    let edit = |e: &Value| fields(e, &[("actor", Str), ("hold", Int), ("go", OptInt), ("until", Int)], &["actor", "hold", "until"]);
    let cast = |e: &Value| fields(e, &[("actor", Str), ("until", Int)], &["actor", "until"]);
    let band = |b: &Value| b.is_null() || b.as_array().is_some_and(|b| b.len() == 2 && b.iter().all(int));
    let sim = &s["sim"];
    let actual = &s["actual"];
    fields(
        sim,
        &[("t0", Int), ("t1", Int), ("diverge", Int), ("freeze_ours_at", Int), ("enemies_at", OptInt), ("enemy_kill", OptInt)],
        &["t0", "t1", "diverge", "edits"],
    ) && !items(&sim["edits"]).is_empty()
        && list_of(&sim["edits"], edit)
        && sim.get("cast").is_none_or(|c| list_of(c, cast))
        && sim.get("kills").is_none_or(|k| list_of(k, int))
        && sim.get("overlays").is_none_or(|o| list_of(o, Value::is_object))
        && sim.get("moments").is_none_or(|m| list_of(m, moment))
        && sim.get("timeline").is_none_or(|t| t.is_object() && band(&t["band"]) && t.get("bars").is_none_or(Value::is_array))
        && fields(actual, &[("t0", Int), ("t1", Int)], &[])
        && actual.get("moments").is_none_or(|m| list_of(m, moment))
}

fn valid_moment(m: &Value) -> bool {
    let Some(o) = obj_with(m, &["id", "k", "t", "c", "a", "f", "sp"]) else { return false };
    o.get("id").is_some_and(Value::is_string)
        && o.get("k").and_then(Value::as_str).is_some_and(|k| MOMENT_KINDS.contains(&k))
        && o.get("t").is_some_and(int)
        && o.get("c").is_none_or(|c| {
            c.as_array().is_some_and(|c| {
                c.iter().all(|x| {
                    x.as_array()
                        .is_some_and(|x| x.len() == 3 && x[0].is_string() && x[1].is_string() && int(&x[2]))
                })
            })
        })
        && o.get("a").is_none_or(strs)
        && o.get("f").is_none_or(|f| typed(f, fact_types(o.get("k").and_then(Value::as_str).unwrap_or_default())))
        && o.get("sp").is_none_or(|x| *x == 1)
}

fn valid_cd(cd: &Value, cue: &str) -> bool {
    let Some(o) = obj_with(cd, &["band", "clamped", "entrant", "entry", "star", "star_to", "missing", "ring", "el", "t", "to"])
    else {
        return false;
    };
    let band = |v: &Value| v.as_array().is_some_and(|b| b.len() == 2 && b.iter().all(int));
    let opt = |k: &str, f: &dyn Fn(&Value) -> bool| o.get(k).is_none_or(f);
    let types = opt("band", &band)
        && opt("clamped", &Value::is_boolean)
        && opt("entrant", &Value::is_string)
        && opt("entry", &int)
        && opt("star", &Value::is_boolean)
        && opt("star_to", &int)
        && opt("missing", &strs)
        && opt("ring", &Value::is_boolean)
        && opt("el", &|v: &Value| v.as_u64().is_some())
        && opt("t", &int)
        && opt("to", &int);
    types
        && match cue {
            "ghost" => ["el", "t", "to"].iter().all(|k| o.contains_key(*k)),
            "timing" | "timing_generic" => ["band", "entrant", "entry"].iter().all(|k| o.contains_key(*k)),
            _ => false,
        }
}

fn valid_sm(sm: &Value) -> bool {
    let Some(o) = obj_with(sm, &["et", "ov", "obj", "kr", "sn"]) else { return false };
    let mark = |v: &Value| v.as_array().is_some_and(|x| x.len() == 2 && x[0].is_string() && int(&x[1]));
    o.get("et").is_some_and(opt_int)
        && o.get("ov").is_some_and(strs)
        && o.get("obj").and_then(|x| obj_with(x, &["plant", "plant_t"])).is_some_and(|x| {
            x.get("plant").is_some_and(|p| p.is_null() || p.is_string()) && x.get("plant_t").is_some_and(opt_int)
        })
        && o.get("kr").is_none_or(mark)
        && o.get("sn").is_none_or(|s| s.as_array().is_some_and(|s| s.iter().all(mark)))
}

fn valid_view(v: &Value, n: usize) -> bool {
    let Some(o) = obj_with(
        v,
        &["p", "st", "sel", "scene", "cue", "cd", "why", "anchor", "f", "sm", "src", "script", "rotate", "links", "rt"],
    ) else {
        return false;
    };
    let st = o.get("st").and_then(Value::as_str);
    let cue = o.get("cue").and_then(Value::as_str);
    let src = o.get("src").and_then(Value::as_str);
    let p = o.get("p").and_then(Value::as_str).unwrap_or_default();
    o.get("p").is_some_and(Value::is_string)
        && matches!(st, Some("sim" | "cue" | "text"))
        && o.get("sel").is_some_and(|s| index_list(s, n))
        && o.get("scene").is_none_or(|s| index_list(s, n))
        && o.get("cue").is_none_or(|c| matches!(c.as_str(), Some("ghost" | "timing" | "timing_generic")))
        && (st != Some("cue") || cue.is_some_and(|c| o.get("cd").is_some_and(|cd| valid_cd(cd, c))))
        && o.get("why").is_none_or(Value::is_string)
        && o.get("anchor").is_none_or(Value::is_string)
        && o.get("f").is_none_or(|f| typed(f, text_fact_types(p)))
        && o.get("sm").is_none_or(valid_sm)
        && (st != Some("sim") || o.get("sm").is_some())
        && o.get("src").is_none_or(|s| matches!(s.as_str(), Some("team_schematics" | "rotate")))
        && (src != Some("rotate")
            || (o.get("script").is_some_and(valid_rotate_script) && o.get("rotate").is_some_and(Value::is_object)))
        && o.get("rotate").is_none_or(|r| typed(r, &ROTATE_TYPES))
        && (st != Some("sim") || src.is_some())
        && o.get("links").is_none_or(|l| {
            l.as_object().is_some_and(|l| {
                l.iter().all(|(k, x)| {
                    k.parse::<usize>().is_ok_and(|k| k < n)
                        && x.as_array().is_some_and(|x| {
                            x.len() == 3 && x[0].is_string() && x[1].is_string() && (x[2].is_null() || x[2].is_number())
                        })
                })
            })
        })
        && o.get("rt").is_none_or(|r| typed(r, &RT_TYPES))
}

/// The reader's structure / type check of a current-version row: every key it reads has the right type, every index
/// points into the row, and nothing else is there.
pub(crate) fn valid_row(row: &Value, team: &str, r: i64) -> bool {
    let Some(o) = obj_with(row, &["v", "team", "r", "state", "clk", "moments", "sel", "views", "chk", "rej"]) else {
        return false;
    };
    let Some(moments) = o.get("moments").and_then(Value::as_array) else { return false };
    let n = moments.len();
    o.get("v") == Some(&json!(PROJ_V))
        && o.get("team").and_then(Value::as_str) == Some(team)
        && o.get("r").and_then(Value::as_i64) == Some(r)
        && matches!(o.get("state").and_then(Value::as_str), Some("ok" | "nothing" | "not_assessed"))
        && o.get("clk").and_then(Value::as_array).is_some_and(|c| c.len() == 3 && int(&c[0]) && opt_int(&c[1]) && int(&c[2]))
        && moments.iter().all(valid_moment)
        && o.get("sel").is_some_and(|s| index_list(s, n))
        && o.get("views").and_then(Value::as_array).is_some_and(|v| v.iter().all(|v| valid_view(v, n)))
        && (o.get("state").and_then(Value::as_str) == Some("ok")) == o.get("views").and_then(Value::as_array).is_some_and(|v| !v.is_empty())
        && o.get("chk").and_then(|c| obj_with(c, &["n", "fail"])).is_some_and(|c| {
            c.get("n").is_some_and(|x| x.as_u64().is_some()) && c.get("fail").is_some_and(strs)
        })
        && o.get("rej").is_none_or(strs)
}

// ---- drawing payloads derived at read time ----------------------------------------------------------------------
pub(super) fn obj_state(plant: &Value, d: &Value, scene_kind: Option<&str>) -> Value {
    let p = match (plant.as_i64(), d.as_i64()) {
        (Some(p), Some(d)) if p < d => json!("before"),
        (Some(_), _) if scene_kind == Some("retake") => json!("ref"),
        _ => Value::Null,
    };
    json!({"plant": p, "plant_t": plant})
}

fn ov(typ: &str, from: &Value, to: &Value, uv: Option<(&Value, Option<f64>)>, actor: Option<Value>, who: Option<&Value>) -> Value {
    let mut o = Map::new();
    o.insert("type".into(), json!(typ));
    o.insert("from".into(), from.clone());
    o.insert("to".into(), to.clone());
    if let Some((uv, r)) = uv.filter(|(uv, _)| !uv.is_null()) {
        o.insert("u".into(), r5(uv[0].as_f64()));
        o.insert("v".into(), r5(uv[1].as_f64()));
        o.insert("r".into(), r5(r));
    }
    if let Some(a) = actor {
        o.insert("actor".into(), a);
    }
    if let Some(w) = who {
        o.insert("who".into(), w.clone());
    }
    Value::Object(o)
}

fn overlays(scene_kind: Option<&str>, s: &Value, rec: Option<&Schematic>, cx: &Ctx<'_>) -> Vec<Value> {
    let els = rec.map_or(&[][..], |r| items(&r.elements));
    let el = |o: &Value| o["el"].as_u64().and_then(|i| els.get(i as usize));
    fn elu<'v>(e: &'v Value, cx: &Ctx<'_>) -> (&'v Value, Option<f64>) {
        (&e["uv"], cx.m_to_u(&e["r_m"]))
    }
    let actor = |eng: &Value| json!(eng.as_str().and_then(|e| cx.ps(e)));
    let mut out = Vec::new();
    match scene_kind {
        Some("trade") => {
            for o in items(&s["overlays"]) {
                if let Some(e) = el(o) {
                    out.push(ov("ghost", &o["from"], &o["to"], Some(elu(e, cx)), None, None));
                }
            }
        }
        Some("retake") => {
            for o in items(&s["overlays"]) {
                if let Some(e) = el(o) {
                    out.push(ov("wait", &o["from"], &o["to"], Some(elu(e, cx)), None, Some(&e["label"][1]["who"])));
                }
            }
        }
        Some("exec") => {
            let ed = &s["edits"][0];
            for o in items(&s["overlays"]) {
                if let Some(e) = el(o).filter(|e| e["type"] == "ring") {
                    out.push(ov("ring", &o["from"], &o["to"], Some(elu(e, cx)), None, None));
                    out.push(ov("hold", &ed["hold"], &ed["go"], None, Some(actor(&ed["actor"])), None));
                }
            }
            let ent = els
                .iter()
                .find(|e| truthy(&e["label"]) && e["label"][0] == "entrant")
                .map(|e| actor(&e["label"][1]["who"]))
                .unwrap_or(Value::Null);
            for o in items(&s["overlays"]) {
                if el(o).is_some_and(|e| e["type"] == "star") {
                    out.push(ov("star", &o["from"], &o["to"], None, Some(ent.clone()), None));
                }
            }
        }
        Some("rotate") => {
            let ed = &s["edits"][0];
            out.push(ov("hold", &ed["hold"], &s["t1"], None, Some(actor(&ed["actor"])), None));
        }
        _ => {}
    }
    out
}

/// The scene moment that names the simulation's enemy kill: its actors are [victim, killer, ...].
fn kill_ref_moment<'a>(script: &'a Value, kill: &Value) -> Option<&'a Value> {
    if kill.is_null() {
        return None;
    }
    items(&script["actual"]["moments"])
        .iter()
        .find(|m| m["ref"]["kill_id"] == *kill && items(&m["actors"]).len() >= 2)
}

/// Enemy markers at read time from the round's replay tracks: the scene's own kill row for the killer named in
/// `sm.kr` (ruling 7: rows counted on the identity triple (t, killer, victim) first, then exactly one row with the
/// killer's position, else no marker), an exact sample for each `sm.sn` snapshot, else the latest alive sample at
/// most one replay step before `enemies_at`. Every marker carries its own sample time (ruling 6). A sample with only
/// half a position is no position. No tracks: no markers. The flag is false when `sm.kr` did not resolve (the
/// view then takes its static fallback, fix F2).
fn enemies(
    script: &Value,
    sm: &Value,
    tracks: Option<&ReaderTracks>,
    cx: &Ctx<'_>,
    issues: &mut Vec<String>,
) -> (Map<String, Value>, bool) {
    let mut out: BTreeMap<i64, Value> = BTreeMap::new();
    let mut kr_ok = true;
    let Some(tracks) = tracks else { return (Map::new(), kr_ok) };
    let sim = &script["sim"];
    let at = sim["enemies_at"].as_i64();
    let kr = sm["kr"].as_array();
    let snaps: BTreeMap<&str, i64> = items(&sm["sn"])
        .iter()
        .filter_map(|x| Some((x[0].as_str()?, x[1].as_i64()?)))
        .collect();
    for p in cx.players.iter().filter(|p| p.team != cx.team) {
        let (ps, eng) = (p.ps, p.label.as_str());
        if let Some(kr) = kr.filter(|kr| kr.first().and_then(Value::as_str) == Some(eng)) {
            let mm = kill_ref_moment(script, &sim["enemy_kill"]);
            let victim = mm
                .filter(|m| m["actors"][1] == eng)
                .and_then(|m| m["actors"][0].as_str())
                .and_then(|v| cx.ps(v));
            let t = kr.get(1).and_then(Value::as_i64);
            let ks: Vec<_> = tracks
                .kills
                .iter()
                .filter(|k| Some(k.t) == t && k.killer == Some(ps) && victim.is_some() && k.victim == victim)
                .collect();
            match ks.as_slice() {
                [k] if k.ku.is_some() && k.kv.is_some() => {
                    out.insert(ps, json!([r5(k.ku), r5(k.kv), t, "kill"]));
                }
                _ => {
                    kr_ok = false;
                    issues.push(format!("kr {}", ks.len()));
                }
            }
            continue;
        }
        let fr = tracks.frames.get(&ps).map_or(&[][..], Vec::as_slice);
        if let Some(&ts) = snaps.get(eng) {
            let f: Vec<_> = fr.iter().filter(|x| x.t == ts).collect();
            match f.as_slice() {
                [f] if f.u.is_some() && f.v.is_some() => {
                    out.insert(ps, json!([r5(f.u), r5(f.v), ts, "snap"]));
                }
                _ => issues.push(format!("sn {eng}")),
            }
            continue;
        }
        let Some(at) = at else { continue };
        if let Some(f) = fr.iter().filter(|x| x.t <= at).next_back() {
            if f.u.is_some() && f.v.is_some() && f.alive && at - f.t <= FRESH_MS {
                out.insert(ps, json!([r5(f.u), r5(f.v), f.t, "frame"]));
            }
        }
    }
    (out.into_iter().map(|(k, v)| (k.to_string(), v)).collect(), kr_ok)
}

/// Fix F4: every kept frame the simulation plays for an edited player, the hold frame (exactly one) through the frame
/// at `until`, is alive with both coordinates.
fn frames_whole(sim: &Value, tracks: &ReaderTracks, cx: &Ctx<'_>) -> bool {
    items(&sim["edits"]).iter().all(|e| {
        let (Some(ps), Some(hold), Some(until)) =
            (e["actor"].as_str().and_then(|a| cx.ps(a)), e["hold"].as_i64(), e["until"].as_i64())
        else {
            return false;
        };
        let fr = tracks.frames.get(&ps).map_or(&[][..], Vec::as_slice);
        let used: Vec<_> = fr.iter().filter(|f| hold <= f.t && f.t <= until).collect();
        fr.iter().filter(|f| f.t == hold).count() == 1
            && used.last().is_some_and(|f| f.t == until)
            && used.iter().all(|f| f.u.is_some() && f.v.is_some() && f.alive)
    })
}

fn by_actor(list: &Value, cx: &Ctx<'_>, keys: &[&str]) -> Value {
    let mut out: BTreeMap<i64, Value> = BTreeMap::new();
    for e in items(list) {
        if let Some(ps) = e["actor"].as_str().and_then(|a| cx.ps(a)) {
            out.insert(ps, Value::Object(keys.iter().map(|k| ((*k).to_owned(), e[*k].clone())).collect()));
        }
    }
    Value::Object(out.into_iter().map(|(k, v)| (k.to_string(), v)).collect())
}

/// ({sim, cue, static, fb}, the script the view reads). With the round's tracks, a simulation whose killer marker does
/// not resolve (ruling 7, fix F2) or whose kept frames are not whole (fix F4) is not returned: the view takes its
/// static fallback, `fb` = kill_marker / no_position.
fn derive_view(
    sv: &Value,
    row: &Value,
    entry: Option<&Schematic>,
    tracks: Option<&ReaderTracks>,
    cx: &Ctx<'_>,
    issues: &mut Vec<String>,
) -> (Map<String, Value>, Option<Value>) {
    let mut out = Map::new();
    let src = sv["src"].as_str();
    let script = if src == Some("rotate") { Some(sv["script"].clone()) } else { entry.map(|e| e.script.clone()) }
        .filter(|s| !s.is_null());
    let rec = entry.filter(|_| src == Some("team_schematics"));
    let scene_kind = if src == Some("rotate") { Some("rotate") } else { rec.and_then(|r| r.kind.as_deref()) };
    let r = &row["r"];
    let p = sv["p"].as_str().unwrap_or_default();
    match sv["st"].as_str() {
        Some("sim") => match &script {
            Some(script) => {
                let s = &script["sim"];
                let sm = &sv["sm"];
                let obj = obj_state(&row["clk"][1], &s["diverge"], scene_kind);
                if sm["obj"] != obj || sm["et"] != s["enemies_at"] {
                    issues.push(format!("sm R{r} {p}"));
                }
                let (en, kr_ok) = enemies(script, sm, tracks, cx, issues);
                let fb = match tracks {
                    Some(_) if !kr_ok => Some("kill_marker"),
                    Some(t) if !frames_whole(s, t, cx) => {
                        issues.push(format!("frames R{r} {p}"));
                        Some("no_position")
                    }
                    _ => None,
                };
                if let Some(fb) = fb {
                    out.insert("fb".into(), json!(fb));
                    return finish(out, rec, Some(script.clone()));
                }
                let ovs = overlays(scene_kind, s, rec, cx);
                let mut types: Vec<&str> = ovs.iter().filter_map(|o| o["type"].as_str()).collect();
                types.sort_unstable();
                types.dedup();
                if json!(types) != sm["ov"] {
                    issues.push(format!("ov R{r} {p}"));
                }
                out.insert(
                    "sim".into(),
                    json!({
                        "t0": s["t0"], "t1": s["t1"], "diverge": s["diverge"],
                        "edits": by_actor(&s["edits"], cx, &["hold", "go", "until"]),
                        "cast": by_actor(&s["cast"], cx, &["until"]),
                        "freeze": s["freeze_ours_at"], "kills": s["kills"],
                        "enemies": en, "enemies_t": s["enemies_at"], "overlays": ovs,
                        "band": s["timeline"]["band"], "bars": s["timeline"]["bars"], "obj": obj,
                    }),
                );
            }
            None => issues.push(format!("script R{r} {p}")),
        },
        Some("cue") => {
            let cd = &sv["cd"];
            if sv["cue"] == "ghost" {
                let e = rec.and_then(|rec| cd["el"].as_u64().and_then(|i| items(&rec.elements).get(i as usize)));
                match e {
                    Some(e) => {
                        let to = json!(cd["t"].as_i64().map(|t| t + CUE_TAIL_MS));
                        out.insert(
                            "cue".into(),
                            json!({"overlays": [ov("ghost", &cd["t"], &to, Some((&e["uv"], cx.m_to_u(&e["r_m"]))), None, None)],
                                   "band": null}),
                        );
                    }
                    None => issues.push(format!("cue R{r} {p}")),
                }
            } else {
                let star_to = cd.get("star_to").cloned().unwrap_or_else(|| json!(cd["entry"].as_i64().map(|t| t + CUE_TAIL_MS)));
                let ovs = if truthy(&cd["star"]) {
                    let actor = json!(cd["entrant"].as_str().and_then(|e| cx.ps(e)));
                    vec![ov("star", &cd["entry"], &star_to, None, Some(actor), None)]
                } else {
                    Vec::new()
                };
                out.insert("cue".into(), json!({"overlays": ovs, "band": cd["band"]}));
            }
        }
        _ => {}
    }
    finish(out, rec, script)
}

/// The static drawing of the view's scene (only from its elements), added to every derived view.
fn finish(mut out: Map<String, Value>, rec: Option<&Schematic>, script: Option<Value>) -> (Map<String, Value>, Option<Value>) {
    if let Some(rec) = rec.filter(|rec| !items(&rec.elements).is_empty()) {
        out.insert(
            "static".into(),
            json!({"kind": rec.kind, "mode": rec.mode, "coverage": rec.coverage, "elements": rec.elements, "near": rec.near}),
        );
    }
    (out, script)
}

/// TA-4b carry-over (a), NAV_EXPORT_SPEC 2.1: the facts `replay.fix.could_group_{ok,short,late}` need on the
/// budget moment of a text / cue retake view. Only these three keys, only on `could_group` (no coordinates: `status`
/// is an enum, `last` a team + agent token, `spare_ms` an integer).
pub(super) const COULD_GROUP_FACTS: [&str; 3] = ["status", "last", "spare_ms"];

pub(super) fn could_group_facts(m: &Value) -> Option<Value> {
    if m["kind"] != "could_group" {
        return None;
    }
    let f = m["f"].as_object()?;
    let kept: Map<String, Value> =
        COULD_GROUP_FACTS.iter().filter_map(|k| f.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect();
    (!kept.is_empty()).then_some(Value::Object(kept))
}

/// The right pane's moments without text.
pub(super) fn right_moments(vw: &Value, script: Option<&Value>) -> Vec<Value> {
    let p_lab = match vw["p"].as_str() {
        Some("retake_together") => Some("retake"),
        Some("exec_smoke_and_flash") => Some("exec"),
        Some("entry_trade_spacing") => Some("trade"),
        _ => None,
    };
    let cd = &vw["cd"];
    let mut out = Vec::new();
    match vw["st"].as_str() {
        Some("sim") => {
            for m in script.map_or(&[][..], |s| items(&s["sim"]["moments"])) {
                let slot = m["slot"].as_str();
                if slot == Some("observed") || truthy(&m["_real"]) || !matches!(slot, Some("fix" | "budget")) {
                    continue;
                }
                let mut rm = json!({"t": m["t"], "kind": m["kind"], "slot": m["slot"], "a": m["actors"]});
                if truthy(&m["f"]) {
                    rm["f"] = m["f"].clone();
                }
                if p_lab == Some("trade") && m["kind"] == "death" && slot == Some("fix") && items(&m["actors"]).len() >= 2 {
                    let z = &m["f"]["z_m"];
                    if !z.is_null() {
                        rm["link"] = json!([m["actors"][0], m["actors"][1], z]);
                    }
                }
                if p_lab == Some("retake") && m["kind"] == "together" {
                    rm["spike"] = json!(true);
                }
                out.push(rm);
            }
        }
        Some("cue") => match vw["cue"].as_str() {
            Some("ghost") => out.push(json!({"t": cd["t"], "kind": "ghost", "slot": "fix", "a": []})),
            Some("timing" | "timing_generic") => {
                out.push(json!({"t": cd["band"][0], "kind": "band", "slot": "fix", "a": []}));
                out.push(json!({"t": cd["entry"], "kind": "entry", "slot": "fix", "a": [cd["entrant"]]}));
            }
            _ => {}
        },
        _ => {}
    }
    if let (Some(script), Some("retake")) = (script, p_lab) {
        if vw["st"] != "sim" {
            for m in items(&script["actual"]["moments"]).iter().filter(|m| m["slot"] == "budget") {
                let mut rm = json!({"t": m["t"], "kind": m["kind"], "slot": "budget", "a": m["actors"]});
                if let Some(f) = could_group_facts(m) {
                    rm["f"] = f;
                }
                out.push(rm);
            }
        }
    }
    out
}

struct Loaded<'a> {
    kind: &'a str,
    t: i64,
    a: Vec<&'a Value>,
}

fn load(x: &Value) -> Loaded<'_> {
    Loaded {
        kind: x["k"].as_str().unwrap_or_default(),
        t: x["t"].as_i64().unwrap_or_default(),
        a: items(&x["a"]).iter().collect(),
    }
}

/// Highlight actor sets per moment index, kept apart from the evidence actors `a`, from the row and its script.
fn highlight(rms: &[Loaded<'_>], vw: &Value, script: Option<&Value>) -> Value {
    let mut hl = Map::new();
    let scene: Vec<u64> = items(&vw["scene"]).iter().filter_map(Value::as_u64).collect();
    let links = &vw["links"];
    let mut exec_ent = vw["cd"]["entrant"].clone();
    if !truthy(&exec_ent) {
        if let Some(script) = script {
            if let Some(m) = items(&script["actual"]["moments"]).iter().find(|m| m["kind"] == "exec" && truthy(&m["actors"])) {
                exec_ent = m["actors"][0].clone();
            }
        }
    }
    for i in items(&vw["sel"]).iter().filter_map(Value::as_u64) {
        let Some(m) = rms.get(i as usize) else { continue };
        let mut actors: Vec<Value> = m.a.iter().map(|x| (*x).clone()).collect();
        let key = i.to_string();
        match m.kind {
            "trade_kill" => actors.truncate(2),
            "untraded3" => actors.truncate(1),
            "first_blood" | "untraded" if links.get(&key).is_some() => {
                let near = &links[&key][1];
                if truthy(near) && !actors.contains(near) {
                    actors.push(near.clone());
                }
            }
            "exec" if scene.contains(&i) && truthy(&exec_ent) && actors.is_empty() => actors = vec![exec_ent.clone()],
            _ => {}
        }
        if actors.iter().ne(m.a.iter().copied()) {
            hl.insert(key, json!(actors));
        }
    }
    Value::Object(hl)
}

const VIEW_KEYS: [&str; 9] = ["anchor", "why", "f", "rt", "cue", "cd", "sm", "src", "rotate"];

fn round_response(
    row: &Value,
    dto: &Value,
    bad: Vec<Value>,
    derived: &[(Map<String, Value>, Option<Value>)],
    score: [i64; 2],
    tracks_why: Option<&str>,
) -> Value {
    let rms: Vec<Loaded<'_>> = items(&row["moments"]).iter().map(load).collect();
    let clk = &row["clk"];
    let t0 = clk[0].as_i64().unwrap_or_default() - 500;
    let end = clk[2].as_i64().unwrap_or_default();
    let sel: Vec<usize> = items(&row["sel"]).iter().filter_map(|x| x.as_u64().map(|x| x as usize)).collect();
    let views_in = items(&row["views"]);
    let mut views = Vec::new();
    if views_in.is_empty() {
        let hl0: Map<String, Value> = sel
            .iter()
            .filter(|&&i| rms[i].kind == "trade_kill" && rms[i].a.len() > 2)
            .map(|&i| (i.to_string(), json!(rms[i].a[..2])))
            .collect();
        let t1 = sel.iter().map(|&i| rms[i].t).chain([end]).max().unwrap_or(end) + 1500;
        views.push(json!({
            "p": null, "st": "none", "read": if row["state"] == "not_assessed" { "not_assessed" } else { "nothing" },
            "sel": row["sel"], "scene": [], "links": {}, "hl": hl0, "t0": t0, "t1": t1, "others": [],
        }));
    }
    for (vw, (d, script)) in views_in.iter().zip(derived) {
        let rm = right_moments(vw, script.as_ref());
        let vsel = items(&vw["sel"]).iter().filter_map(|x| x.as_u64().map(|x| x as usize));
        let mut t1 = vsel.map(|i| rms[i].t).chain([end]).chain(rm.iter().filter_map(|x| x["t"].as_i64())).max().unwrap_or(end);
        if let Some(st1) = d.get("sim").and_then(|s| s["t1"].as_i64()) {
            t1 = t1.max(st1);
        }
        let mut x = json!({
            "p": vw["p"], "st": vw["st"], "read": "ok", "sel": vw["sel"],
            "scene": vw.get("scene").cloned().unwrap_or(json!([])),
            "links": if truthy(&vw["links"]) { vw["links"].clone() } else { json!({}) },
            "hl": highlight(&rms, vw, script.as_ref()), "t0": t0, "t1": t1 + 1500,
            "others": views_in.iter().filter(|y| y["p"] != vw["p"]).map(|y| y["p"].clone()).collect::<Vec<_>>(),
            "rm": rm, "sim": d.get("sim"), "cue_draw": d.get("cue"), "static": d.get("static"),
        });
        for k in VIEW_KEYS {
            if let Some(val) = vw.get(k).filter(|v| !v.is_null()) {
                x[k] = val.clone();
            }
        }
        if let Some(fb) = d.get("fb") {
            x["fb"] = fb.clone();
        }
        views.push(x);
    }
    let rej: Vec<&str> = items(&row["rej"]).iter().map(string).collect();
    let ex = &dto["exec"];
    let pl = &dto["plant"];
    let mut kinds: Vec<&str> = items(&ex["kinds"]).iter().map(string).collect();
    kinds.sort_unstable();
    let summ = json!({
        "exec": if truthy(ex) && !rej.contains(&"exec") {
            json!({"team": ex["team"], "site": ex["site"], "kinds": kinds})
        } else { Value::Null },
        "plant": if truthy(pl) && !rej.contains(&"plant") {
            json!({"team": pl["team"], "site": pl["site"]})
        } else { Value::Null },
    });
    let mut out = json!({
        "r": row["r"], "v": row["v"], "read": row["state"], "side": dto["side"], "won": dto["won"],
        "res": dto_result_key(dto), "score": score, "buy": dto["buy"], "deaths": dto["deaths"], "clk": row["clk"],
        "moments": row["moments"], "sel": row["sel"], "views": views, "sum": summ, "bad": bad, "chk": row["chk"],
        "tracks": tracks_why.is_none(),
    });
    if let Some(why) = tracks_why {
        out["tracks_why"] = json!(why);
    }
    out
}

#[cfg(test)]
mod could_group_tests {
    use super::right_moments;
    use serde_json::{json, Value};

    /// TA-4b carry-over (a): the budget moment of a text retake view carries exactly `status`, `last`, `spare_ms` of
    /// its `could_group` facts, with their types; an extra key in the script (a coordinate, anything else) is not
    /// copied, and other budget moments get no `f`. Fails when the copy step is removed or copies `f` whole.
    #[test]
    fn could_group_budget_moment_carries_only_the_three_facts() {
        let view = json!({"p": "retake_together", "st": "text"});
        let script = json!({"actual": {"moments": [
            {"t": 100, "kind": "could_group", "slot": "budget", "actors": ["Red Sage"],
             "f": {"status": "short", "last": "Red Sage", "spare_ms": 2300, "u": 0.41, "v": 0.52, "go": 99}},
            {"t": 200, "kind": "together", "slot": "budget", "actors": ["Red Sage", "Red Omen"],
             "f": {"transit_ms": 4000, "spare_ms": 3000}},
            {"t": 50, "kind": "arrival", "slot": "observed", "actors": ["Red Sage"]},
        ]}});
        let out = right_moments(&view, Some(&script));
        assert_eq!(out.len(), 2);
        let f = out[0]["f"].as_object().expect("could_group carries f");
        let mut keys: Vec<&str> = f.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["last", "spare_ms", "status"]);
        assert!(f["status"].is_string() && f["last"].is_string() && f["spare_ms"].is_i64());
        assert_eq!(out[1].get("f"), None, "only could_group gets facts");
        // a simulated view keeps its own copy rule (the script's sim moments), untouched by this step
        let sim = json!({"p": "retake_together", "st": "sim"});
        let s = json!({"sim": {"moments": []}, "actual": script["actual"].clone()});
        assert_eq!(right_moments(&sim, Some(&s)), Vec::<Value>::new());
    }
}

#[cfg(test)]
mod type_tests {
    use super::{fact_types, MOMENT_KINDS};

    /// Fix F5: the reader's fact types cover exactly the stored moment facts (`moments::manifest`), kind by kind, so a
    /// newly stored fact cannot skip the type check.
    #[test]
    fn fact_types_cover_the_manifest() {
        for k in MOMENT_KINDS {
            let typed: Vec<&str> = fact_types(k).iter().map(|x| x.0).collect();
            assert_eq!(typed.as_slice(), super::super::moments::manifest(k), "{k}");
        }
    }
}
