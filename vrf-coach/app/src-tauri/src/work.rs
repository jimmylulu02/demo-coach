//! One gate between the native work that must not be cut off and the update install (P6-1a fix, Sol review
//! finding 1). On Windows the updater starts the installer and ends this process at once (`std::process::exit` in
//! tauri-plugin-updater 2.12.0), so whatever runs at that moment is cut off: an import half written to the cache, an
//! export half written, an AI request that was billed but whose report is not saved yet, a settings, key or saved
//! report change half done. Every such task holds a [`Pass`] from its start to its end (the call sites are listed in
//! `tests::every_listed_entry_refuses_while_closed`). The install takes the gate with [`Gate::close_if_idle`]: in one
//! step under one lock it checks that no pass is out and refuses every new one, and it keeps the gate closed until the
//! process exits (the installer started) or the install fails ([`Closed`] dropped: the gate opens again).
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// The refusal while an update is being installed, in the error vocabulary of each caller (one text in both
/// languages: "Demo Coach is installing an update and will close."): imports, settings and the cache.
pub const APP: &str = "error.updating";
/// The same for AI requests, API keys and saved AI reports (`llm_error.*`).
pub const AI: &str = "llm_error.updating";
/// The same for report exports (`export.error.*`).
pub const EXPORT: &str = "export.error.updating";

#[derive(Default)]
pub struct Gate {
    state: Mutex<State>,
}

#[derive(Default, Debug)]
struct State {
    /// Passes out: tasks running.
    passes: usize,
    /// Closed by an install; no new pass until it is dropped.
    closed: bool,
}

impl Gate {
    fn lock(&self) -> MutexGuard<'_, State> {
        // Every critical section is a counter or a flag: a panic elsewhere cannot leave it half done.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
    /// A pass for one task, held until the task is over; `refused` while an update is being installed.
    pub fn enter(self: &Arc<Self>, refused: &str) -> Result<Pass, String> {
        let mut state = self.lock();
        if state.closed {
            return Err(refused.to_owned());
        }
        state.passes += 1;
        Ok(Pass(self.clone()))
    }
    /// Whether a task holds a pass (the install's quick refusal before it downloads anything).
    pub fn busy(&self) -> bool {
        self.lock().passes > 0
    }
    /// Closes the gate when no task holds a pass, atomically with refusing new ones; `None` while a task runs (or
    /// another install holds it). The gate opens again when the returned guard is dropped.
    pub fn close_if_idle(self: &Arc<Self>) -> Option<Closed> {
        let mut state = self.lock();
        if state.passes > 0 || state.closed {
            return None;
        }
        state.closed = true;
        Some(Closed(self.clone()))
    }
}

/// One task's permission to run; the gate cannot close while it is out.
pub struct Pass(Arc<Gate>);

impl Pass {
    /// One more pass for a part of this task that outlives it (each import job of one `analyze_files` call, held by
    /// its worker thread until the job's final event). Never refused: while `self` is out the gate cannot be closed.
    pub fn another(&self) -> Pass {
        let mut state = self.0.lock();
        debug_assert!(!state.closed, "a pass is out, so the gate is open");
        state.passes += 1;
        Pass(self.0.clone())
    }
}

impl Drop for Pass {
    fn drop(&mut self) {
        self.0.lock().passes -= 1;
    }
}

/// The install's hold on the closed gate: until the process exits, or, when the install fails, until it is dropped.
pub struct Closed(Arc<Gate>);

impl Drop for Closed {
    fn drop(&mut self) {
        self.0.lock().closed = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Barrier;
    use tauri::{
        test::{mock_builder, mock_context, noop_assets, MockRuntime},
        Manager,
    };

    /// A task blocks the close; the close blocks new tasks (and a second close) until it is dropped; a pass's extra
    /// passes keep the gate open until the last one is dropped.
    #[test]
    fn passes_and_the_close_exclude_each_other() {
        let gate = Arc::new(Gate::default());
        assert!(!gate.busy());
        let pass = gate.enter(APP).unwrap();
        assert!(gate.busy());
        assert!(gate.close_if_idle().is_none(), "closed while a task runs");
        let job = pass.another();
        drop(pass);
        assert!(gate.close_if_idle().is_none(), "the job's pass still blocks it");
        drop(job);
        assert!(!gate.busy());

        let closed = gate.close_if_idle().expect("idle");
        for code in [APP, AI, EXPORT] {
            assert_eq!(gate.enter(code).err().as_deref(), Some(code));
        }
        assert!(gate.close_if_idle().is_none(), "one install at a time");
        assert!(!gate.busy(), "a refused task holds nothing");
        drop(closed);
        let again = gate.enter(AI).expect("open again after a failed install");
        drop(again);
        assert!(gate.close_if_idle().is_some());
    }

    /// A task and the install reaching the gate together (one barrier; a short spin on one side or the other in most
    /// rounds, so both orders occur): exactly one of them wins, every time.
    #[test]
    fn a_task_and_the_close_race_and_exactly_one_wins() {
        let spin = |n: u32| (0..n).for_each(|_| std::hint::spin_loop());
        let (mut tasks, mut installs) = (0, 0);
        for round in 0..500u32 {
            let gate = Arc::new(Gate::default());
            let start = Arc::new(Barrier::new(2));
            let task = {
                let (gate, start) = (gate.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    if round % 3 == 1 {
                        spin(round * 20);
                    }
                    gate.enter(APP).ok()
                })
            };
            start.wait();
            if round % 3 == 2 {
                std::thread::sleep(std::time::Duration::from_micros(200 + u64::from(round)));
            }
            let closed = gate.close_if_idle();
            let pass = task.join().unwrap();
            assert!(pass.is_some() != closed.is_some(), "exactly one wins");
            if pass.is_some() {
                tasks += 1;
            } else {
                installs += 1;
            }
        }
        eprintln!("gate race: task first {tasks}, close first {installs}");
        assert_eq!(tasks + installs, 500);
        assert!(tasks > 0 && installs > 0, "both orders ran");
    }

    /// The refusal reads the same in each vocabulary, in both languages (the import row shows `error.<code>`).
    #[test]
    fn the_closing_text_is_one_text_in_both_languages() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../i18n");
        for (lang, expected) in [
            ("en", "Demo Coach is installing an update and will close."),
            ("zh-CN", "Demo Coach 正在安装更新，马上会关闭。"),
        ] {
            let ui: serde_json::Value =
                serde_json::from_slice(&std::fs::read(root.join(format!("ui.{lang}.json"))).unwrap()).unwrap();
            for code in [APP, AI, EXPORT] {
                let text = code.split('.').fold(&ui, |node, key| &node[key]);
                assert_eq!(text.as_str(), Some(expected), "{lang} {code}");
            }
        }
    }

    /// The app with the states the gated commands read, its config and data folders under an identifier of its own.
    fn app() -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.config_mut().identifier = "io.github.jimmylulu02.democoach.gate-test".into();
        mock_builder()
            .manage(Arc::new(crate::service::Service::default()))
            .manage(Arc::new(crate::llm::Llm::default()))
            .manage(Arc::new(crate::coach::flow::Coach::default()))
            .manage(Arc::new(Gate::default()))
            .build(context)
            .unwrap()
    }

    /// An import job holds its pass from its registration (`analyze_files` hands it over) to its final event: the
    /// gate is still busy when the worker sends that event, and idle only after it.
    #[test]
    fn an_import_job_holds_its_pass_until_its_final_event() {
        use tauri::Listener;
        let app = app();
        let gate = app.state::<Arc<Gate>>().inner().clone();
        let service = app.state::<Arc<crate::service::Service>>().inner().clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let seen = gate.clone();
        app.listen("analysis-progress", move |event| {
            let _ = tx.send((event.payload().to_owned(), seen.busy()));
        });
        // not a replay: the job ends with `failed` / `not_vrf` before it reads anything; its log goes to the temp cache
        let dir = tempfile::tempdir().unwrap();
        let job = crate::service::Job {
            path: dir.path().join("notes.txt"),
            id: "gate-job".into(),
            cancel: service.register("gate-job").unwrap(),
            cache: dir.path().join("cache"),
            keep: false,
        };
        assert!(crate::start_job(app.handle(), service, job, dir.path().join("vrfkit"), gate.enter(APP).unwrap()));
        let busy_at_final_event = loop {
            let (payload, busy) = rx.recv_timeout(std::time::Duration::from_secs(20)).expect("no final event");
            if ["\"done\"", "\"failed\"", "\"cancelled\""].iter().any(|s| payload.contains(s)) {
                assert!(payload.contains("not_vrf"), "{payload}");
                break busy;
            }
        };
        assert!(busy_at_final_event, "the job's pass was given back before its final event");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while gate.busy() {
            assert!(std::time::Instant::now() < deadline, "the job never gave its pass back");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(future)
    }

    /// While an install holds the gate, every native entry that writes or sends refuses at once with the closing
    /// text of its own vocabulary, before it reads, writes or sends anything: imports (registration to final event),
    /// both export commands (HTML, macOS PDF, Windows PDF), the connection test, the AI coach request (until its
    /// report is saved), settings writes, the cache action, key saves and deletes, saved-report deletes. The
    /// arguments are ones that fail harmlessly past the gate (too many replays, settings that do not validate, an
    /// unknown cache action, an export whose extension does not match its format, an approval nobody previewed, a
    /// memory-only key). Once the gate opens again the same entries get past it (all but the cache action, which
    /// would create the real cache folder first).
    #[test]
    fn every_listed_entry_refuses_while_closed() {
        let app = app();
        let handle = app.handle().clone();
        let gate = app.state::<Arc<Gate>>().inner().clone();
        let dir = tempfile::tempdir().unwrap();
        let out = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        let config = || crate::llm::Config {
            provider: crate::llm::Provider::Openai,
            model: "m".into(),
            language: "en".into(),
            effort: None,
            detail: None,
        };
        let approval = || crate::coach::flow::Approval {
            id: 1,
            hash: "h".into(),
            revision: 0,
            config: config(),
            selection: vec![],
        };
        let wrong = std::cell::RefCell::new(Vec::new());
        let entries = |expect_closed: bool| {
            let check = |name: &str, result: Result<(), String>, code: &str| {
                if (result == Err(code.to_owned())) != expect_closed {
                    wrong.borrow_mut().push(format!("{name} (gate closed: {expect_closed}): {result:?}"));
                }
            };
            check(
                "analyze_files",
                crate::analyze_files(handle.clone(), app.state(), app.state(), vec![out("m.vrf"); 101], None).map(drop),
                APP,
            );
            check(
                "save_settings",
                crate::save_settings(handle.clone(), app.state(), app.state(), json!({"tacticsDetail": "x"}), app.state(), app.state()),
                APP,
            );
            if expect_closed {
                check("cache_action", crate::cache_action(handle.clone(), app.state(), app.state(), "probe".into()), APP);
            }
            check(
                "llm_connection_send",
                block_on(crate::llm_connection_send(app.state(), app.state(), 1, "h".into(), 0, config())),
                AI,
            );
            for action in ["save", "delete"] {
                check(
                    &format!("llm_key {action}"),
                    block_on(crate::llm_key(
                        app.state(),
                        app.state(),
                        app.state(),
                        crate::llm::Provider::Openai,
                        action.into(),
                        Some("gate-test-key".into()),
                        Some(true),
                    ))
                    .map(drop),
                    AI,
                );
            }
            check(
                "coach_send",
                block_on(crate::coach_commands::coach_send(handle.clone(), app.state(), app.state(), app.state(), approval())).map(drop),
                AI,
            );
            check(
                "coach_saved_delete",
                block_on(crate::coach_commands::coach_saved_delete(handle.clone(), app.state(), "0".repeat(64))),
                AI,
            );
            check(
                "coach_saved_manage delete",
                block_on(crate::coach_commands::coach_saved_manage(handle.clone(), app.state(), "delete".into())).map(drop),
                AI,
            );
            check(
                "export_report",
                block_on(crate::report_export::export_report(
                    handle.clone(),
                    app.state(),
                    app.state(),
                    app.state(),
                    "<p>x</p>".into(),
                    "html".into(),
                    vec![],
                    "k".into(),
                    out("report.pdf"),
                ))
                .map(drop),
                EXPORT,
            );
            check(
                "coach_export",
                block_on(crate::report_export::coach_export(
                    handle.clone(),
                    app.state(),
                    app.state(),
                    app.state(),
                    "<p>x</p>".into(),
                    "pdf".into(),
                    vec![],
                    out("coach.html"),
                ))
                .map(drop),
                EXPORT,
            );
        };
        let closed = gate.close_if_idle().expect("idle");
        entries(true);
        assert_eq!(wrong.borrow().as_slice(), [] as [String; 0], "entries that did not refuse while closed");
        assert!(!gate.busy(), "refused entries hold no pass");
        assert!(std::fs::read_dir(dir.path()).unwrap().next().is_none(), "nothing was written");
        drop(closed);
        entries(false);
        assert_eq!(wrong.borrow().as_slice(), [] as [String; 0], "entries refused with the gate open");
        assert!(!gate.busy(), "every pass was given back");
    }
}
