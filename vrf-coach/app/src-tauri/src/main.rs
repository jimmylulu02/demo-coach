#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod coach;
#[path = "coach/commands.rs"]
mod coach_commands;
mod llm;
// Used by the Windows PDF export only; unit-tested everywhere.
#[cfg_attr(not(windows), allow(dead_code))]
mod print_page;
mod report_export;
#[cfg(windows)]
mod report_pdf_windows;
mod service;
mod updater;
mod work;
use coach::flow::Coach;
use coach_commands::*;
use demo_coach_engine::AccountKey;
use serde_json::{json, Value};
use service::{Job, Service};
use std::{path::PathBuf, sync::Arc, thread};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use work::Gate;

fn sidecar_path() -> Result<PathBuf, String> {
    // Tauri installs the external binary next to the native executable on desktop.
    std::env::current_exe()
        .ok()
        .and_then(|p| {
            p.parent().map(|p| {
                p.join(if cfg!(windows) {
                    "vrfkit.exe"
                } else {
                    "vrfkit"
                })
            })
        })
        .ok_or("error.tool_missing".into())
}
/// Each job holds a work pass (`work.rs`) from its registration here to its final event in the worker, so an update
/// install can neither start while one runs nor be followed by a new one.
#[tauri::command]
fn analyze_files<R: Runtime>(
    app: AppHandle<R>,
    gate: State<Arc<Gate>>,
    state: State<Arc<Service>>,
    paths: Vec<String>,
    file_ids: Option<Vec<String>>,
) -> Result<String, String> {
    // Held until every job below is registered and handed to its worker (or ended, if its thread did not start).
    let pass = gate.enter(work::APP)?;
    if paths.len() > 100
        || file_ids
            .as_ref()
            .is_some_and(|ids| ids.len() != paths.len())
    {
        return Err("error.internal".into());
    }
    if file_ids
        .as_ref()
        .is_some_and(|ids| ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len())
    {
        return Err("error.internal".into());
    }
    let next = state.next();
    let ids = file_ids.unwrap_or_else(|| {
        (0..paths.len())
            .map(|i| format!("file-{next}-{i}"))
            .collect()
    });
    let cache = cache_path(&app)?.join("demo-coach-intermediate");
    let keep = read_settings(&app)?["keepCache"].as_bool().unwrap_or(false);
    let sidecar = sidecar_path()?;
    let tokens = state.register_many(&ids)?;
    for ((path, id), cancel) in paths.into_iter().zip(ids).zip(tokens) {
        let job = Job {
            path: path.into(),
            id,
            cancel,
            cache: cache.clone(),
            keep,
        };
        let id = job.id.clone();
        // A worker thread the system refuses to create ends its job here, with the final event `run` would send.
        if !start_job(&app, state.inner().clone(), job, sidecar.clone(), pass.another()) {
            let _ = app.emit("analysis-progress", state.not_started(&id));
        }
    }
    Ok(format!("job-{next}"))
}
/// Starts the worker of one registered job. `Service::run` is the worker boundary (PERF-5): every job it gets ends
/// with one final event, a panic included, and the worker holds the job's work `pass` until then. `false` when the
/// system refuses to create the thread.
fn start_job<R: Runtime>(app: &AppHandle<R>, service: Arc<Service>, job: Job, sidecar: PathBuf, pass: work::Pass) -> bool {
    let app = app.clone();
    thread::Builder::new()
        .name("import-job".into())
        .spawn(move || {
            let _pass = pass;
            service.run(job, &sidecar, |event| {
                let _ = app.emit("analysis-progress", event);
            })
        })
        .is_ok()
}
#[tauri::command]
fn cancel_file(state: State<Arc<Service>>, file_id: String) {
    state.cancel(&file_id);
}
#[tauri::command]
fn remove_match(
    state: State<Arc<Service>>,
    ai: State<Arc<llm::Llm>>,
    coach: State<Arc<Coach>>,
    match_id: String,
) -> Result<(), String> {
    // Saved AI reports are kept (LLM_DESIGN 6.7): dropping the same replay
    // in again finds its report by content hash.
    ai.invalidate();
    coach.invalidate();
    state.remove(&match_id);
    Ok(())
}
#[tauri::command]
async fn combined_report(
    state: State<'_, Arc<Service>>,
    match_ids: Vec<String>,
    player_key: String,
) -> Result<Value, String> {
    let service = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.combined(&match_ids, &player_key))
        .await
        .map_err(|_| "error.internal".to_owned())?
}
#[tauri::command]
async fn replay_round(
    state: State<'_, Arc<Service>>,
    match_id: String,
    round: i64,
) -> Result<demo_coach_engine::RoundReplay, String> {
    let service = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.replay_round(&match_id, round))
        .await
        .map_err(|_| "error.internal".to_owned())?
}
#[tauri::command]
async fn replay_outline(state: State<'_, Arc<Service>>, map: String) -> Result<Vec<i64>, String> {
    let service = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.replay_outline(&map))
        .await
        .map_err(|_| "error.internal".to_owned())?
}
fn keep_reports_default() -> bool {
    true
}
fn retire_contract_11(root: &std::path::Path) {
    let marker = root.join("contract-1.1-retired");
    if marker.is_file() {
        return;
    }
    // Only mark retirement after cleanup succeeds, so a blocked deletion can be retried.
    if let Err(error) = std::fs::remove_dir_all(root.join("ai-reports")) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return;
        }
    }
    if std::fs::create_dir_all(root).is_ok() {
        let _ = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(marker);
    }
}

/// P6-1a: one identifier for the bundle, the config / data folders and the keychain service name.
#[cfg(test)]
#[test]
fn identifier_is_one_value() {
    let config: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(config["identifier"], llm::APP_ID);
    assert_eq!(config["version"], env!("CARGO_PKG_VERSION"));
}

#[cfg(test)]
#[test]
fn retire_contract_11_only_once() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("ai-reports");
    let coach = root.path().join("ai-coach-reports");
    std::fs::create_dir(&old).unwrap();
    std::fs::create_dir(&coach).unwrap();
    std::fs::write(coach.join("saved.json"), "saved").unwrap();
    retire_contract_11(root.path());
    assert!(!old.exists());
    std::fs::create_dir(&old).unwrap();
    retire_contract_11(root.path());
    assert!(old.is_dir());
    assert_eq!(
        std::fs::read_to_string(coach.join("saved.json")).unwrap(),
        "saved"
    );
}

#[cfg(test)]
#[test]
fn retire_contract_11_retries_after_cleanup_failure() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("ai-reports");
    let marker = root.path().join("contract-1.1-retired");
    std::fs::write(&old, "blocks directory removal").unwrap();
    retire_contract_11(root.path());
    assert!(old.is_file());
    assert!(!marker.exists());

    std::fs::remove_file(&old).unwrap();
    std::fs::create_dir(&old).unwrap();
    retire_contract_11(root.path());
    assert!(!old.exists());
    assert!(marker.is_file());
}

fn settings_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| "error.internal".to_owned())?
        .join("settings.json"))
}
fn read_settings<R: Runtime>(app: &AppHandle<R>) -> Result<Value, String> {
    let path = settings_path(app)?;
    if !path.exists() {
        return Ok(json!({}));
    }
    let bytes = std::fs::read(path).map_err(|_| "error.internal".to_owned())?;
    Ok(stored_settings(&bytes).unwrap_or_else(|| json!({})))
}
/// The settings in a settings file. None when it holds no JSON object: a power cut can leave it empty or cut off. The
/// app then starts with its default settings, and the next save replaces the file, instead of never starting again.
fn stored_settings(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes).ok().filter(Value::is_object)
}
/// Writes the settings under another name, flushes them to the disk and renames them over the old file in one step
/// (Windows too), so a crash or a power cut leaves the old settings or the new ones, never half a file.
fn write_settings(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("tmp");
    let mut file = std::fs::File::create(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(tmp, path)
}
#[tauri::command]
fn load_settings(app: tauri::AppHandle, state: State<Arc<Service>>) -> Result<Value, String> {
    let mut settings = read_settings(&app)?;
    let me = settings
        .as_object_mut()
        .and_then(|s| s.remove("localAccount"))
        .and_then(|v| v.as_str().map(str::to_owned));
    if let Some(ai) = settings.get_mut("ai").and_then(Value::as_object_mut) {
        ai.remove("practice_tools");
    }
    // Do not restore ephemeral sessions/keys. The remembered account gets a new session alias.
    settings["imported"] = json!([]);
    settings["selected"] = json!({});
    settings["me"] = me
        .map(|v| json!(state.opaque(&AccountKey::from_local(v))))
        .unwrap_or(Value::Null);
    Ok(settings)
}
/// TD-2: the tactical review's detail level (`tacticsDetail`), the page's filter only: the engine and the
/// `tactics_levels` reader never see it (S3).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum TacticsDetail {
    Simple,
    #[default]
    Default,
    Detailed,
}
fn public_settings(settings: &Value) -> Result<Value, String> {
    let mut clean = json!({});
    for key in ["lang", "theme", "cache", "keepCache", "route", "replay"] {
        if let Some(value) = settings.get(key) {
            clean[key] = value.clone();
        }
    }
    // TD-2: the tactics detail level (TD-3 reads it; absent = "default"); a closed enum like `PublicAi`
    if let Some(value) = settings.get("tacticsDetail") {
        let level: TacticsDetail =
            serde_json::from_value(value.clone()).map_err(|_| "error.internal")?;
        clean["tacticsDetail"] = serde_json::to_value(level).map_err(|_| "error.internal")?;
    }
    if let Some(value) = settings.get("ai") {
        #[derive(serde::Deserialize, serde::Serialize)]
        #[serde(deny_unknown_fields)]
        struct PublicAi {
            provider: llm::Provider,
            model: String,
            #[serde(default = "keep_reports_default")]
            keep_reports: bool,
            /// TD-A: the AI report's default detail level in Settings ("detailed" when absent, in the page).
            #[serde(default, skip_serializing_if = "Option::is_none")]
            detail: Option<llm::Detail>,
        }
        let public: PublicAi =
            serde_json::from_value(value.clone()).map_err(|_| "error.internal")?;
        clean["ai"] = serde_json::to_value(public).map_err(|_| llm::err("model_config"))?;
    }
    Ok(clean)
}
#[cfg(test)]
mod settings_tests {
    use super::{public_settings, stored_settings, write_settings};
    use serde_json::{json, Value};

    /// What `save_settings` writes (pretty JSON of the public settings) and `load_settings` reads back.
    fn round_trip(settings: &Value) -> Value {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        write_settings(&path, &serde_json::to_vec_pretty(&public_settings(settings).unwrap()).unwrap()).unwrap();
        stored_settings(&std::fs::read(path).unwrap()).unwrap()
    }

    /// P6-1d: a power cut can leave the file empty, cut off or full of zero bytes; it then counts as no settings.
    #[test]
    fn a_damaged_settings_file_counts_as_none() {
        for damaged in [&b""[..], b"{\"lang\": \"zh-", &[0u8; 64][..], b"[]", b"null", b"\"en\""] {
            assert_eq!(stored_settings(damaged), None, "{damaged:?}");
        }
        assert_eq!(stored_settings(b"{\"lang\": \"en\"}"), Some(json!({"lang": "en"})));
    }

    /// The new file takes the old one's place in one step (Windows too), also over a leftover of a cut-off save.
    #[test]
    fn a_save_replaces_the_settings_file_and_leaves_nothing_else() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(dir.path().join("settings.tmp"), b"cut off, and longer than the new text").unwrap();
        for text in [&b"{\"lang\": \"zh-CN\"}"[..], b"{}"] {
            write_settings(&path, text).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), text);
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// TD-2: `tacticsDetail` round-trips for each level next to the unchanged `ai.detail`; absent stays absent (the
    /// page's default is "default"); an unknown value or type is rejected like `PublicAi`.
    #[test]
    fn tactics_detail_round_trips_beside_ai_detail() {
        for level in ["simple", "default", "detailed"] {
            for ai in ["simple", "default", "detailed"] {
                let saved = round_trip(&json!({
                    "lang": "en", "tacticsDetail": level, "stray": 1,
                    "ai": {"provider": "openai", "model": "m", "keep_reports": true, "detail": ai},
                }));
                assert_eq!(saved["tacticsDetail"], level);
                assert_eq!(saved["ai"]["detail"], ai);
                assert_eq!(saved["lang"], "en");
                assert_eq!(saved.get("stray"), None, "only whitelisted keys are saved");
            }
        }
        let saved = round_trip(&json!({"lang": "zh-CN", "ai": {"provider": "deepseek", "model": "m"}}));
        assert_eq!(saved.get("tacticsDetail"), None);
        assert_eq!(saved["ai"].get("detail"), None, "ai.detail stays optional");
        for bad in [json!("verbose"), json!("Simple"), json!(1), json!(null), json!({"level": "simple"})] {
            assert!(public_settings(&json!({"tacticsDetail": bad})).is_err(), "{bad} must be rejected");
        }
    }
}
#[tauri::command]
fn save_settings<R: Runtime>(
    app: AppHandle<R>,
    gate: State<Arc<Gate>>,
    state: State<Arc<Service>>,
    settings: Value,
    ai: State<Arc<llm::Llm>>,
    coach: State<Arc<Coach>>,
) -> Result<(), String> {
    // Not while an update installs: it closes the app.
    let _pass = gate.enter(work::APP)?;
    let mut clean = public_settings(&settings)?;
    let previous = read_settings(&app)?;
    if previous["ai"] != clean["ai"] || previous["lang"] != clean["lang"] {
        ai.invalidate();
    }
    if let Some(key) = settings["me"].as_str() {
        let account = state.identity(key).ok_or("error.internal")?;
        clean["localAccount"] = json!(account.local_settings_value());
    }
    let coach_changed = previous["ai"] != clean["ai"]
        || previous["lang"] != clean["lang"]
        || previous["localAccount"] != clean["localAccount"];
    if coach_changed {
        coach.invalidate();
    }
    let path = settings_path(&app)?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|_| "error.internal")?;
    let bytes = serde_json::to_vec_pretty(&clean).map_err(|_| "error.internal")?;
    write_settings(&path, &bytes).map_err(|_| "error.internal".to_owned())?;
    if coach_changed {
        coach.invalidate();
    }
    Ok(())
}
fn cache_path<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let settings = read_settings(app)?;
    if let Some(path) = settings["cache"].as_str() {
        return Ok(PathBuf::from(path));
    }
    // The default cache sits in the app's own local data folder (`%LOCALAPPDATA%\<identifier>` on Windows), so the
    // uninstaller's "Delete the application data" removes it too: it holds the replays' data, account IDs included
    // (P6-1b acceptance, before any public install, so nothing to migrate).
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|_| "error.internal".to_owned())?
        .join("cache"))
}
#[tauri::command]
fn cache_info(app: tauri::AppHandle) -> Result<Value, String> {
    let path = cache_path(&app)?;
    fn size(p: &std::path::Path) -> u64 {
        std::fs::read_dir(p)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|e| {
                        let p = e.path();
                        if p.is_symlink() {
                            0
                        } else if p.is_dir() {
                            size(&p)
                        } else {
                            e.metadata().map(|m| m.len()).unwrap_or(0)
                        }
                    })
                    .sum()
            })
            .unwrap_or(0)
    }
    Ok(json!({"path":path.to_string_lossy(),"size":size(&path)}))
}
#[tauri::command]
fn cache_action<R: Runtime>(
    app: AppHandle<R>,
    gate: State<Arc<Gate>>,
    state: State<Arc<Service>>,
    action: String,
) -> Result<(), String> {
    let _pass = gate.enter(work::APP)?;
    let path = cache_path(&app)?;
    std::fs::create_dir_all(&path).map_err(|_| "error.internal".to_owned())?;
    if action == "open" {
        #[cfg(target_os = "macos")]
        let mut cmd = std::process::Command::new("open");
        #[cfg(target_os = "windows")]
        let mut cmd = std::process::Command::new("explorer");
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(path)
            .spawn()
            .map_err(|_| "error.internal".to_owned())?;
    } else if action == "clear" {
        // Saved AI reports are not part of the replay cache (LLM_DESIGN 6.7).
        state.clear_cache(&path)?;
    } else {
        return Err("Unknown cache action".into());
    }
    Ok(())
}
#[tauri::command]
fn llm_connection_preview(
    ai: State<Arc<llm::Llm>>,
    config: llm::Config,
) -> Result<llm::ConnectionPreview, String> {
    ai.connection_preview(config)
}

#[tauri::command]
async fn llm_connection_send(
    gate: State<'_, Arc<Gate>>,
    ai: State<'_, Arc<llm::Llm>>,
    id: u64,
    hash: String,
    revision: u64,
    config: llm::Config,
) -> Result<(), String> {
    let _pass = gate.enter(work::AI)?;
    ai.connection_send(id, &hash, revision, config).await
}

#[tauri::command]
fn llm_invalidate(ai: State<Arc<llm::Llm>>) {
    ai.invalidate()
}
#[tauri::command]
fn llm_cancel(ai: State<Arc<llm::Llm>>, id: u64) {
    ai.cancel(id)
}
#[tauri::command]
async fn llm_key(
    gate: State<'_, Arc<Gate>>,
    ai: State<'_, Arc<llm::Llm>>,
    coach: State<'_, Arc<Coach>>,
    provider: llm::Provider,
    action: String,
    key: Option<String>,
    memory_only: Option<bool>,
) -> Result<bool, String> {
    let changed = matches!(action.as_str(), "save" | "delete");
    // A keychain write or delete runs to its end; a status read needs no pass.
    let _pass = changed.then(|| gate.enter(work::AI)).transpose()?;
    if changed {
        coach.invalidate();
    }
    let ai = ai.inner().clone();
    let result = tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        "save" => ai
            .save_key(
                provider,
                key.ok_or_else(|| llm::err("auth"))?,
                memory_only.unwrap_or(false),
            )
            .map(|_| true),
        "delete" => ai.delete_key(provider).map(|_| false),
        "status" => Ok(ai.key_status(provider)),
        _ => Err(llm::err("auth")),
    })
    .await
    .map_err(|_| llm::err("keychain"))?;
    if changed {
        coach.invalidate();
    }
    result
}
fn main() {
    let builder = tauri::Builder::default();
    // Windows PDF export: the hidden print window reads its one-time page here (`print_page.rs`), and no other webview.
    #[cfg(windows)]
    let builder = builder
        .manage(Arc::new(print_page::PrintPages::default()))
        .register_uri_scheme_protocol(print_page::SCHEME, |ctx, request| {
            ctx.app_handle()
                .state::<Arc<print_page::PrintPages>>()
                .respond(&request, ctx.webview_label())
        });
    builder
        .plugin(tauri_plugin_dialog::init())
        // Manual checks only: the plugin is never asked by itself (`updater.rs`), and no window may call its commands.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Arc::new(Service::default()))
        .manage(Arc::new(llm::Llm::default()))
        .manage(Arc::new(Coach::default()))
        .manage(Arc::new(updater::Updates::default()))
        .manage(Arc::new(Gate::default()))
        .setup(|app| {
            if let Ok(root) = app.path().app_local_data_dir() {
                retire_contract_11(&root);
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(event, tauri::WindowEvent::CloseRequested { .. })
            {
                window.state::<Arc<llm::Llm>>().invalidate();
                window.state::<Arc<Coach>>().invalidate();
                window.state::<Arc<Service>>().shutdown();
            }
        })
        .invoke_handler(tauri::generate_handler![
            coach_preview,
            coach_repair_preview,
            coach_send,
            coach_cancel,
            coach_invalidate,
            coach_replay_moment,
            round_replay,
            tactics_levels,
            team_assessment,
            team_schematics,
            coach_saved_list,
            coach_saved_open,
            coach_saved_delete,
            coach_saved_manage,
            report_export::export_report,
            report_export::coach_export,
            report_export::export_open_folder,
            updater::update_check,
            updater::update_install,
            llm_connection_preview,
            llm_connection_send,
            llm_invalidate,
            llm_cancel,
            llm_key,
            analyze_files,
            cancel_file,
            remove_match,
            combined_report,
            replay_round,
            replay_outline,
            load_settings,
            save_settings,
            cache_info,
            cache_action
        ])
        .run(tauri::generate_context!())
        .expect("app runtime failed");
}
