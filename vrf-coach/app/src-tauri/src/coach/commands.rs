//! The native bridge for the future /coach page.
use crate::coach::{
    flow::{anchor_teams, Approval, Coach, Input, Pick, Preview},
    store::{self, Loaded, Replay, Saved, Store},
    transport::{Progress, Reporter, Stage},
    InputError, Team,
};
use crate::{
    llm::{err, Config, Llm, Result},
    read_settings,
    service::Service,
    work::{self, Gate},
};
use demo_coach_engine::AccountKey;
use serde_json::{json, Value};
use std::{sync::Arc, time::Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

fn emit<R: Runtime>(app: AppHandle<R>) -> impl Fn(Progress) + Send + Sync {
    move |event| {
        let _ = app.emit("coach-progress", event);
    }
}

fn account(settings: &Value) -> Option<AccountKey> {
    settings["localAccount"]
        .as_str()
        .map(AccountKey::from_local)
}

fn store<R: Runtime>(app: &AppHandle<R>, settings: &Value) -> Result<Store> {
    let path = app
        .path()
        .app_local_data_dir()
        .map_err(|_| err("export"))?
        .join("ai-coach-reports");
    Store::new(
        path,
        settings["ai"]["keep_reports"].as_bool().unwrap_or(true),
    )
}

#[tauri::command]
pub async fn coach_preview(
    app: tauri::AppHandle,
    service: State<'_, Arc<Service>>,
    coach: State<'_, Arc<Coach>>,
    config: Config,
    selection: Vec<Pick>,
) -> Result<Preview> {
    let coach = coach.inner().clone();
    let service = service.inner().clone();
    let ticket = coach.begin()?;
    tauri::async_runtime::spawn_blocking(move || {
        let emit = emit(app.clone());
        let progress = Reporter {
            id: ticket.id,
            started: Instant::now(),
            emit: &emit,
        };
        progress.report(Stage::Prepare, 0.0, false);
        let settings = read_settings(&app)?;
        let input = service
            .coach_input(&selection, account(&settings).as_ref(), &config.language)
            .map_err(InputError::key)?;
        progress.report(Stage::Prepare, 3.0, false);
        let preview = coach.preview(ticket, config, selection, input, None)?;
        progress.report(Stage::Prepare, 5.0, false);
        Ok(preview)
    })
    .await
    .map_err(|_| err("coach_data"))?
}

#[tauri::command]
pub async fn coach_repair_preview(
    app: tauri::AppHandle,
    coach: State<'_, Arc<Coach>>,
    id: u64,
) -> Result<Preview> {
    let coach = coach.inner().clone();
    tauri::async_runtime::spawn_blocking(move || coach.repair(id, &emit(app)))
        .await
        .map_err(|_| err("coach_data"))?
}

/// Holds a work pass until the report is saved: an update install waits for it, never cuts it off after billing.
#[tauri::command]
pub async fn coach_send<R: Runtime>(
    app: AppHandle<R>,
    gate: State<'_, Arc<Gate>>,
    coach: State<'_, Arc<Coach>>,
    ai: State<'_, Arc<Llm>>,
    approval: Approval,
) -> Result<Value> {
    let _pass = gate.enter(work::AI)?;
    let store = store(&app, &read_settings(&app)?)?;
    coach.send(approval, &ai, &store, &emit(app)).await
}

#[tauri::command]
pub fn coach_cancel(coach: State<Arc<Coach>>, id: u64) {
    coach.cancel(id);
}

#[tauri::command]
pub fn coach_invalidate(coach: State<Arc<Coach>>) {
    coach.invalidate();
}

#[tauri::command]
pub async fn coach_saved_list(
    app: tauri::AppHandle,
    service: State<'_, Arc<Service>>,
    selection: Option<Vec<Pick>>,
    language: Option<String>,
) -> Result<Vec<Value>> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read_settings(&app)?;
        let selected = selection.zip(language).and_then(|(picks, language)| {
            service
                .coach_input(&picks, account(&settings).as_ref(), &language)
                .ok()
        });
        let rows = store(&app, &settings)?.list()?;
        Ok(saved_rows(rows, selected.as_ref(), |replays| {
            let (picks, _, _) = service.coach_saved_context(replays);
            picks.into_iter().map(|p| p.match_id).collect()
        }))
    })
    .await
    .map_err(|_| err("export"))?
}

#[tauri::command]
pub async fn coach_saved_open(
    app: tauri::AppHandle,
    service: State<'_, Arc<Service>>,
    ai: State<'_, Arc<Llm>>,
    id: String,
) -> Result<Value> {
    let service = service.inner().clone();
    let ai = ai.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let settings = read_settings(&app)?;
        let secrets = ai.storage_secrets();
        let store = store(&app, &settings)?;
        let loaded = store.load(&id, |replays| service.coach_saved_context(replays).1, &secrets)?;
        match loaded {
            Loaded::Ready(saved, input) => {
                Ok(opened(&service, account(&settings).as_ref(), &id, &saved, input))
            }
            Loaded::Missing => Ok(json!({"status":"missing"})),
            Loaded::Invalid => Ok(json!({"status":"invalid"})),
            Loaded::Unreadable => Ok(json!({"status":"unreadable"})),
        }
    }).await.map_err(|_| err("export"))?
}

/// Carry-over (b) and 5.8 for `coach_saved_list`: each row gains `match_ids` (its stored replays resolved to the
/// current registry ids by `match_ids`, which `coach_saved_list` answers with `coach_saved_context`: stored order,
/// missing ones left out) and `matches_selection` (the one report the ticked set opens, `store::selected`).
pub(crate) fn saved_rows(
    mut rows: Vec<Value>,
    selected: Option<&Input>,
    match_ids: impl Fn(&[Replay]) -> Vec<String>,
) -> Vec<Value> {
    let chosen = selected
        .and_then(|input| {
            let id = input.saved_id().ok()?;
            let language = input.request.data["language"].as_str()?;
            store::selected(&rows, &id, language, &input.replays).map(str::to_owned)
        });
    for row in &mut rows {
        let replays: Vec<Replay> = serde_json::from_value(row["replays"].clone()).unwrap_or_default();
        row["match_ids"] = json!(match_ids(&replays));
        row["matches_selection"] = json!(row["id"].as_str() == chosen.as_deref());
    }
    rows
}

/// The `coach_saved_open` result of a checked report: its own contract, the stored request, the report with its
/// repairs and (2.1) strength replays, and whether its matches were re-analysed since (`Saved::reanalysed`).
pub(crate) fn opened(
    service: &Service,
    me: Option<&AccountKey>,
    id: &str,
    saved: &Saved,
    input: Value,
) -> Value {
    let (picks, _, aliases) = service.coach_saved_context(&saved.replays);
    let full = picks.len() == saved.replays.len();
    let current = full
        .then(|| {
            service
                .coach_input_with_anchor(&picks, me, &saved.config.language, true)
                .ok()
        })
        .flatten();
    let reanalysed = saved.reanalysed(&input, current.as_ref().map(|c| &c.request));
    json!({"status":"ready","reanalysed":reanalysed,"result":{
        "id":id,"contract":saved.contract(),"input":input,"report":saved.report,"repairs":saved.repairs,
        "strength_replays":saved.strength_replays,"usage":saved.usage,
        "aliases":aliases,"anchor_teams":anchor_teams(&saved.replays),
        "replay_hashes":saved.replays.iter().map(|r| &r.replay_hash).collect::<Vec<_>>(),
        "created_at":saved.created_at,"config":saved.config,"save_failed":false
    }})
}

#[tauri::command]
pub fn coach_replay_moment(
    service: State<Arc<Service>>,
    match_id: String,
    anchor_team: Team,
    round: Option<i64>,
    fact: String,
) -> Option<i64> {
    service.coach_moment(&match_id, anchor_team, round?, &fact)
}

/// TA-2b: the stored round replay of one team, language-free; with `round`, that round only.
#[tauri::command]
pub async fn round_replay(
    service: State<'_, Arc<Service>>,
    match_id: String,
    team: Team,
    round: Option<i64>,
) -> std::result::Result<Value, String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.round_replay(&match_id, team, round))
        .await
        .map_err(|_| "error.internal".to_owned())?
}

/// TD-2: the tactical detail level facts of one team (docs/TACTICS_LEVELS.md), language- and level-free.
#[tauri::command]
pub async fn tactics_levels(
    service: State<'_, Arc<Service>>,
    match_id: String,
    team: Team,
) -> std::result::Result<Value, String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.tactics_levels(&match_id, team))
        .await
        .map_err(|_| "error.internal".to_owned())?
}

/// TA-4 phase 2: the local team assessment of one match (both teams) or of 2-5 matches (merged), language-free
/// except the two coach requests it carries (zh-CN and en). No AI call.
#[tauri::command]
/// `me`: the page's session key of the ★ me player (TA-4 fix 1: not the settings file, which may still hold the
/// previous account while a save is in flight).
pub async fn team_assessment(
    service: State<'_, Arc<Service>>,
    selection: Vec<Pick>,
    me: Option<String>,
) -> Result<Value> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.team_assessment(&selection, me.as_deref()))
    .await
    .map_err(|_| err("coach_data"))?
}

/// TA-4 phase 3: the stored static schematics of one team, for the report export only (coordinates stay local).
/// Fix 2: only the rows of the requested keys (`"<lead round>:<principle>"` of the exported cards) are returned.
#[tauri::command]
pub async fn team_schematics(
    service: State<'_, Arc<Service>>,
    match_id: String,
    team: Team,
    keys: Vec<String>,
) -> std::result::Result<Value, String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        service.team_schematics(&match_id, team).map(|answer| crate::coach::local::requested(answer, &keys))
    })
    .await
    .map_err(|_| "error.internal".to_owned())?
}

#[tauri::command]
pub async fn coach_saved_delete<R: Runtime>(app: AppHandle<R>, gate: State<'_, Arc<Gate>>, id: String) -> Result<()> {
    let _pass = gate.enter(work::AI)?;
    tauri::async_runtime::spawn_blocking(move || store(&app, &read_settings(&app)?)?.delete(&id))
        .await
        .map_err(|_| err("export"))?
}


#[tauri::command]
pub async fn coach_saved_manage<R: Runtime>(
    app: AppHandle<R>,
    gate: State<'_, Arc<Gate>>,
    action: String,
) -> Result<usize> {
    let delete = match action.as_str() {
        "count" => false,
        "delete" => true,
        _ => return Err(err("export")),
    };
    // Deleting every saved report runs to its end; counting them needs no pass.
    let _pass = delete.then(|| gate.enter(work::AI)).transpose()?;
    tauri::async_runtime::spawn_blocking(move || store(&app, &read_settings(&app)?)?.manage(delete))
        .await
        .map_err(|_| err("export"))?
}
