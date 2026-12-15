//! Manual update check (P6-1a; the user's decision of 2026-12-13). The app never checks by itself: `update_check` runs
//! only when the player presses "Check for updates" in Settings → About (the only caller, see
//! `tests/update-check.test.ts`); nothing here runs at start-up, on a timer or in the background. A check sends one GET
//! for `latest.json` to the configured endpoint (GitHub Releases); the installer is downloaded only after the player
//! confirms the version the check showed (`update_install`), within `DOWNLOAD_LIMIT`, its minisign signature is
//! verified against the configured public key (signed version required, no downgrades: `tauri.conf.json`
//! `plugins.updater`), and it is installed only while no native task holds a work pass (`work.rs`): the install closes
//! that gate first, because the Windows installer ends the app. Nothing irreversible happens before the installer
//! runs (`keep_app_until_exit`). The plugin's own JavaScript commands stay unreachable: no window has an `updater:`
//! permission.
use crate::work::Gate;
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_updater::{Error as UpdateError, Update, UpdaterBuilder, UpdaterExt};

/// What the base config carried until the user generated the release key pair (P6-1d, 2026-12-14). Still refused here
/// and by `scripts/check-release-config.mjs`, so a build without a real key never checks for updates.
pub const PUBKEY_PLACEHOLDER: &str = "REPLACE_WITH_RELEASE_PUBKEY";
/// A check (one GET of `latest.json`) gives up after this long.
const CHECK_LIMIT: Duration = Duration::from_secs(60);
/// The installer download, in total, gives up after this long. The plugin carries no limit from the check into the
/// download (`Update.timeout` is `None` after `check()`, tauri-plugin-updater 2.12.0 `updater.rs:595`; reqwest has
/// none by default), so without one a download whose connection stays open but stops sending would keep the install,
/// and the About card, busy until the app restarts. Ten minutes lets a slow but working connection finish: the NSIS
/// installer is expected at 20–40 MB (LZMA of what the 61 MiB macOS test build holds), which needs about 70 KB/s
/// (0.55 Mbit/s) at 40 MB; a stalled one ends with a plain error and the offer stays for another try.
const DOWNLOAD_LIMIT: Duration = Duration::from_secs(10 * 60);
/// Release notes longer than this are cut (the full notes are on the release page).
const NOTES_LIMIT: usize = 4000;

pub const OFFLINE: &str = "update.error.offline";
pub const UNAVAILABLE: &str = "update.error.unavailable";
pub const INVALID: &str = "update.error.invalid";
pub const PLATFORM: &str = "update.error.platform";
pub const SIGNATURE: &str = "update.error.signature";
pub const UNCONFIGURED: &str = "update.error.unconfigured";
pub const BUSY: &str = "update.error.busy";
pub const RUNNING: &str = "update.error.running";
pub const STALE: &str = "update.error.stale";
pub const TIMEOUT: &str = "update.error.timeout";
pub const FAILED: &str = "update.error.failed";

/// The update the last check found, kept until the player installs it or checks again, and whether a check or an
/// install is running.
#[derive(Default)]
pub struct Updates {
    pending: Mutex<Option<Update>>,
    running: AtomicBool,
}

struct Running<'a>(&'a AtomicBool);
impl<'a> Running<'a> {
    fn start(flag: &'a AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| Running(flag))
            .map_err(|_| RUNNING.to_owned())
    }
}
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CheckOutcome {
    /// No newer version: the running one.
    Current { version: String },
    /// A newer version, with its release notes (plain text).
    Available { version: String, current: String, notes: String },
}

/// A plain-words error code (`i18n` `update.error.*`) for each plugin error.
fn code(error: &UpdateError) -> &'static str {
    match error {
        UpdateError::Reqwest(e) if e.is_decode() => INVALID,
        UpdateError::Reqwest(e) if e.is_connect() || e.is_timeout() => OFFLINE,
        UpdateError::Reqwest(_) | UpdateError::Network(_) | UpdateError::ReleaseNotFound => UNAVAILABLE,
        UpdateError::Serialization(_) | UpdateError::Semver(_) | UpdateError::UrlParse(_) => INVALID,
        UpdateError::TargetNotFound(_) | UpdateError::TargetsNotFound(_) => PLATFORM,
        UpdateError::Minisign(_)
        | UpdateError::Base64(_)
        | UpdateError::SignatureUtf8(_)
        | UpdateError::SignedVersionMismatch { .. }
        | UpdateError::MissingSignedVersion => SIGNATURE,
        UpdateError::EmptyEndpoints | UpdateError::InsecureTransportProtocol => UNCONFIGURED,
        _ => FAILED,
    }
}

/// The code of a download error: a download that ran out of time (`DOWNLOAD_LIMIT`) says so; anything else as `code`.
fn download_code(error: &UpdateError) -> &'static str {
    match error {
        UpdateError::Reqwest(e) if e.is_timeout() => TIMEOUT,
        other => code(other),
    }
}

/// Whether the configured public key is a real one (not empty, not the placeholder).
fn pubkey_set<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty() && !k.contains(PUBKEY_PLACEHOLDER))
}

fn cut(notes: Option<String>) -> String {
    let notes = notes.unwrap_or_default();
    match notes.char_indices().nth(NOTES_LIMIT) {
        Some((end, _)) => format!("{}…", &notes[..end]),
        None => notes,
    }
}

/// One check through `builder`; an update found replaces the pending one, anything else clears it.
pub(crate) async fn check(
    builder: UpdaterBuilder,
    pubkey_ready: bool,
    current: String,
    updates: &Updates,
) -> Result<CheckOutcome, String> {
    let _running = Running::start(&updates.running)?;
    *updates.pending.lock().unwrap() = None;
    if !pubkey_ready {
        return Err(UNCONFIGURED.into());
    }
    let found = builder
        .build()
        .map_err(|e| code(&e))?
        .check()
        .await
        .map_err(|e| code(&e))?;
    Ok(match found {
        None => CheckOutcome::Current { version: current },
        Some(update) => {
            let outcome = CheckOutcome::Available {
                version: update.version.clone(),
                current: update.current_version.clone(),
                notes: cut(update.body.clone()),
            };
            *updates.pending.lock().unwrap() = Some(update);
            outcome
        }
    })
}

#[cfg(test)]
thread_local! {
    /// Tests: runs between the download and the close of the work gate, on the installing thread.
    static BEFORE_CLOSE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = std::cell::RefCell::new(None);
}

/// Downloads the pending update of `version` (the one the player confirmed) within `limit`, verifies its signature,
/// closes the work gate and hands the bytes to `apply` while holding it closed. Refused with `BUSY` while a native
/// task holds a work pass: quickly before the download, and after it atomically with the close (a task that starts in
/// between either gets its pass first, and the install is refused, or is refused itself). A failed download (not a bad
/// signature) or a failed install keeps the offer for another try, and the gate opens again when this returns.
pub(crate) async fn install(
    updates: &Updates,
    version: &str,
    gate: &Arc<Gate>,
    limit: Duration,
    apply: impl FnOnce(&Update, Vec<u8>) -> Result<(), String>,
) -> Result<(), String> {
    if gate.busy() {
        return Err(BUSY.into());
    }
    let _running = Running::start(&updates.running)?;
    let mut update = {
        let mut pending = updates.pending.lock().unwrap();
        match pending.take() {
            Some(update) if update.version == version => update,
            other => {
                *pending = other;
                return Err(STALE.into());
            }
        }
    };
    let keep = |update: Update| *updates.pending.lock().unwrap() = Some(update);
    update.timeout = Some(limit);
    let bytes = match update.download(|_, _| {}, || {}).await {
        Ok(bytes) => bytes,
        Err(error) => {
            let code = download_code(&error);
            if code != SIGNATURE {
                keep(update);
            }
            return Err(code.into());
        }
    };
    #[cfg(test)]
    if let Some(hook) = BEFORE_CLOSE.with(|hook| hook.borrow_mut().take()) {
        hook();
    }
    let Some(_closed) = gate.close_if_idle() else {
        keep(update);
        return Err(BUSY.into());
    };
    // On Windows a successful install does not return: the installer starts and the process exits with the gate closed.
    let installed = apply(&update, bytes);
    if installed.is_err() {
        keep(update);
    }
    installed
}

/// The updater's `on_before_exit` hook. On Windows it runs after the installer is written to the temp folder and before
/// the plugin starts it (`ShellExecuteW`, tauri-plugin-updater 2.12.0 `updater.rs:849-882`). The plugin's default
/// (`lib.rs:121`) is `AppHandle::cleanup_before_exit`, which hides every window and empties the app's, the windows' and
/// the webviews' resource tables (and the tray icons): when Windows then refused to start the installer, the app was
/// left running without a window and without its error. This hook does nothing, so a refused start returns the install
/// error to the visible About card, the offer stays and the work gate opens again. Skipping the cleanup costs nothing
/// when the installer does start: the plugin ends the process right after (`std::process::exit(0)`), the system frees
/// its memory and handles, this app has no tray icon and keeps nothing in those tables whose drop writes data, and the
/// window closes with the process a moment later while the passive installer shows its own progress.
fn keep_app_until_exit() {}

/// Settings → About → "Check for updates": the only way a check starts. The updater it builds carries the hook into the
/// `Update` the check finds, the one `update_install` installs.
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    updates: State<'_, Arc<Updates>>,
) -> Result<CheckOutcome, String> {
    let current = app.package_info().version.to_string();
    let ready = pubkey_set(&app);
    check(app.updater_builder().timeout(CHECK_LIMIT).on_before_exit(keep_app_until_exit), ready, current, &updates).await
}

/// "Install and restart" after a check showed `version`. On Windows the installer (passive mode) closes the app and
/// starts the new version; the macOS test build replaces itself and relaunches.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    updates: State<'_, Arc<Updates>>,
    gate: State<'_, Arc<Gate>>,
    version: String,
) -> Result<(), String> {
    install(&updates, &version, gate.inner(), DOWNLOAD_LIMIT, |update, bytes| {
        update.install(bytes).map_err(|e| code(&e).to_owned())?;
        app.restart()
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::work;
    use base64::Engine;
    use serde_json::json;
    use std::{
        collections::{HashMap, HashSet},
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        sync::{atomic::AtomicUsize, Barrier},
        time::Instant,
    };
    use tauri::test::{mock_builder, mock_context, noop_assets, MockRuntime};

    type Routes = Arc<Mutex<HashMap<String, (u16, Vec<u8>)>>>;

    /// A local HTTP server answering the routes set on it; it records every requested path. A stalled route sends its
    /// status line and headers (with the body's length) and then nothing, keeping the connection open.
    struct Server {
        base: String,
        routes: Routes,
        hits: Arc<Mutex<Vec<String>>>,
        stalled: Arc<Mutex<HashSet<String>>>,
    }
    impl Server {
        fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let routes: Routes = Default::default();
            let hits = Arc::new(Mutex::new(Vec::new()));
            let stalled: Arc<Mutex<HashSet<String>>> = Default::default();
            let (table, log, stalls) = (routes.clone(), hits.clone(), stalled.clone());
            std::thread::spawn(move || {
                let mut held: Vec<TcpStream> = Vec::new();
                for stream in listener.incoming() {
                    let Ok(mut stream) = stream else { continue };
                    let mut head = Vec::new();
                    let mut chunk = [0u8; 1024];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match stream.read(&mut chunk) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => head.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let path = String::from_utf8_lossy(&head)
                        .split_whitespace()
                        .nth(1)
                        .unwrap_or_default()
                        .to_owned();
                    log.lock().unwrap().push(path.clone());
                    let (status, body) =
                        table.lock().unwrap().get(&path).cloned().unwrap_or((404, Vec::new()));
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    if stalls.lock().unwrap().contains(&path) {
                        let _ = stream.flush();
                        held.push(stream);
                        continue;
                    }
                    let _ = stream.write_all(&body);
                }
            });
            Server { base, routes, hits, stalled }
        }
        fn stall(&self, path: &str, on: bool) {
            let mut stalled = self.stalled.lock().unwrap();
            if on {
                stalled.insert(path.into());
            } else {
                stalled.remove(path);
            }
        }
        fn set(&self, path: &str, status: u16, body: Vec<u8>) {
            self.routes.lock().unwrap().insert(path.into(), (status, body));
        }
        fn hits(&self) -> Vec<String> {
            self.hits.lock().unwrap().clone()
        }
        fn endpoint(&self) -> String {
            format!("{}/latest.json", self.base)
        }
        /// `latest.json` announcing `version` with `signature`, and the installer.
        fn release(&self, version: &str, signature: &str) {
            let manifest = json!({
                "version": version,
                "notes": "Fixes.\n修复。",
                "pub_date": "2027-01-01T00:00:00Z",
                "platforms": {
                    tauri_plugin_updater::target().unwrap(): {
                        "url": format!("{}/setup.exe", self.base),
                        "signature": signature,
                    }
                }
            });
            self.set("/latest.json", 200, serde_json::to_vec(&manifest).unwrap());
            self.set("/setup.exe", 200, INSTALLER.to_vec());
        }
    }

    /// A throwaway key pair made for this test run only. `pubkey` is the config value; `sign` makes `.sig` contents
    /// the way `tauri signer sign` does (CLI 2.12.4: the version in the trusted comment).
    struct Keys(minisign::KeyPair);
    impl Keys {
        fn new() -> Self {
            Keys(minisign::KeyPair::generate_unencrypted_keypair().unwrap())
        }
        fn pubkey(&self) -> String {
            base64::engine::general_purpose::STANDARD.encode(self.0.pk.to_box().unwrap().to_string())
        }
        fn sign(&self, data: &[u8], version: &str) -> String {
            let trusted = format!("timestamp:1765600000\tfile:Demo.Coach_{version}_x64-setup.exe\tversion:{version}");
            let signature = minisign::sign(
                Some(&self.0.pk),
                &self.0.sk,
                std::io::Cursor::new(data),
                Some(&trusted),
                Some("signature from tauri secret key"),
            )
            .unwrap();
            base64::engine::general_purpose::STANDARD.encode(signature.to_string())
        }
    }

    const INSTALLER: &[u8] = b"MZ pretend installer bytes";

    /// The app at 1.0.0 with the updater configured like `tauri.conf.json` (signed version required, no downgrades,
    /// passive Windows install), but pointed at `endpoint` over plain HTTP (tests only) and trusting `pubkey`.
    fn app(endpoint: &str, pubkey: &str) -> tauri::App<MockRuntime> {
        let mut context = mock_context(noop_assets());
        context.package_info_mut().version = "1.0.0".parse().unwrap();
        context.config_mut().plugins.0.insert(
            "updater".into(),
            json!({
                "pubkey": pubkey,
                "endpoints": [endpoint],
                "dangerousInsecureTransportProtocol": true,
                "requireSignedVersion": true,
                "allowDowngrades": false,
                "windows": {"installMode": "passive"},
            }),
        );
        mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap()
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn run_check(app: &tauri::App<MockRuntime>, updates: &Updates) -> Result<CheckOutcome, String> {
        let handle = app.handle();
        block_on(check(
            handle.updater_builder().no_proxy().timeout(Duration::from_secs(10)),
            pubkey_set(handle),
            handle.package_info().version.to_string(),
            updates,
        ))
    }

    const LIMIT: Duration = Duration::from_secs(10);

    /// Install with a recording stand-in for the installer: never a real install.
    fn run_install(updates: &Updates, version: &str, gate: &Arc<Gate>) -> (Result<(), String>, Option<Vec<u8>>) {
        let applied = Mutex::new(None);
        let result = block_on(install(updates, version, gate, LIMIT, |update, bytes| {
            assert_eq!(update.version, version);
            *applied.lock().unwrap() = Some(bytes);
            Ok(())
        }));
        (result, applied.into_inner().unwrap())
    }

    /// Runs `hook` in the next install on this thread, between its download and the close of the work gate.
    fn before_close(hook: impl FnOnce() + 'static) {
        BEFORE_CLOSE.with(|slot| *slot.borrow_mut() = Some(Box::new(hook)));
    }

    fn offered(updates: &Updates) -> bool {
        updates.pending.lock().unwrap().is_some()
    }

    fn available() -> CheckOutcome {
        CheckOutcome::Available { version: "1.0.1".into(), current: "1.0.0".into(), notes: "Fixes.\n修复。".into() }
    }

    /// A newer, correctly signed version: the check is one GET of latest.json and offers it with its notes; nothing is
    /// downloaded before the confirm; after it the verified installer reaches the install step.
    #[test]
    fn a_newer_signed_version_is_offered_then_installed_after_the_confirm() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let gate = Arc::new(Gate::default());
        assert_eq!(run_check(&app, &updates), Ok(available()));
        assert_eq!(server.hits(), ["/latest.json"], "a check downloads nothing else");
        assert_eq!(run_install(&updates, "1.0.0", &gate), (Err(STALE.into()), None), "only the version shown");
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Ok(()), Some(INSTALLER.to_vec())));
        assert_eq!(server.hits(), ["/latest.json", "/setup.exe"]);
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Err(STALE.into()), None), "once");
    }

    /// The same or an older version is "up to date" (no downgrades) and nothing can be installed.
    #[test]
    fn the_same_or_an_older_version_is_up_to_date() {
        let keys = Keys::new();
        let server = Server::start();
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let gate = Arc::new(Gate::default());
        for version in ["1.0.0", "v1.0.0", "0.9.9"] {
            server.release(version, &keys.sign(INSTALLER, version));
            assert_eq!(run_check(&app, &updates), Ok(CheckOutcome::Current { version: "1.0.0".into() }), "{version}");
            assert_eq!(run_install(&updates, version, &gate), (Err(STALE.into()), None));
        }
        assert!(server.hits().iter().all(|p| p == "/latest.json"));
    }

    /// A bad signature (another key, other bytes, a signature for another version, garbage) is an error after the
    /// download, nothing is installed and the offer is gone (another try would download the same file).
    #[test]
    fn a_bad_signature_installs_nothing() {
        let keys = Keys::new();
        let other = Keys::new();
        let server = Server::start();
        let app = app(&server.endpoint(), &keys.pubkey());
        let gate = Arc::new(Gate::default());
        for signature in [
            other.sign(INSTALLER, "1.0.1"),
            keys.sign(b"MZ another installer", "1.0.1"),
            keys.sign(INSTALLER, "1.0.0"),
            "bm90IGEgc2lnbmF0dXJl".into(),
            "%%%".into(),
        ] {
            let updates = Updates::default();
            server.release("1.0.1", &signature);
            assert_eq!(run_check(&app, &updates), Ok(available()));
            assert_eq!(run_install(&updates, "1.0.1", &gate), (Err(SIGNATURE.into()), None), "{signature}");
            assert!(!offered(&updates));
            assert!(!gate.busy() && gate.close_if_idle().is_some(), "the gate was never closed");
        }
    }

    /// Malformed or incomplete update information, an HTTP error and an unreachable server are plain errors.
    #[test]
    fn malformed_json_and_network_failures_are_errors() {
        let keys = Keys::new();
        let server = Server::start();
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let answer = |status: u16, body: &str| {
            server.set("/latest.json", status, body.as_bytes().to_vec());
            run_check(&app, &updates)
        };
        assert_eq!(answer(200, "{\"version\": \"1.0.1\", "), Err(INVALID.into()), "malformed JSON");
        assert_eq!(answer(200, "<html>not json</html>"), Err(INVALID.into()));
        assert_eq!(answer(200, "{\"version\": \"latest\", \"platforms\": {}}"), Err(INVALID.into()));
        assert_eq!(answer(200, "{\"notes\": \"no version\", \"platforms\": {}}"), Err(INVALID.into()));
        assert_eq!(
            answer(200, "{\"version\": \"1.0.1\", \"platforms\": {\"plan9-mips\": {\"url\": \"https://x/y\", \"signature\": \"s\"}}}"),
            Err(PLATFORM.into()),
            "no build for this system"
        );
        assert_eq!(answer(404, ""), Err(UNAVAILABLE.into()), "no release yet");
        assert_eq!(answer(503, "busy"), Err(UNAVAILABLE.into()));
        assert!(updates.pending.lock().unwrap().is_none());

        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}/latest.json", closed.local_addr().unwrap());
        drop(closed);
        let offline = super::tests::app(&endpoint, &keys.pubkey());
        assert_eq!(run_check(&offline, &Updates::default()), Err(OFFLINE.into()), "nothing listening");
    }

    /// While the release key is the placeholder (development and test builds), a check sends nothing.
    #[test]
    fn the_placeholder_key_sends_nothing() {
        let server = Server::start();
        for key in [PUBKEY_PLACEHOLDER, "", "  "] {
            let app = app(&server.endpoint(), key);
            assert_eq!(run_check(&app, &Updates::default()), Err(UNCONFIGURED.into()));
        }
        assert!(server.hits().is_empty());
        assert!(!pubkey_set(app(&server.endpoint(), PUBKEY_PLACEHOLDER).handle()));
        assert!(pubkey_set(app(&server.endpoint(), &Keys::new().pubkey()).handle()));
    }

    /// While a native task holds a work pass, nothing is downloaded or installed and the offer stays; once it is over,
    /// the same version installs. A second check or install while one runs is refused.
    #[test]
    fn busy_refuses_and_keeps_the_offer() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let gate = Arc::new(Gate::default());
        assert_eq!(run_check(&app, &updates), Ok(available()));
        let task = gate.enter(work::APP).unwrap();
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Err(BUSY.into()), None));
        assert_eq!(server.hits(), ["/latest.json"], "nothing downloaded while busy");
        assert!(offered(&updates));
        drop(task);
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Ok(()), Some(INSTALLER.to_vec())));

        let _running = Running::start(&updates.running).unwrap();
        assert_eq!(run_check(&app, &updates), Err(RUNNING.into()));
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Err(RUNNING.into()), None));
    }

    /// Finding 1, the synchronisation point between the last check and the install: a task that starts there (here:
    /// takes its pass in the hook) blocks the install, which installs nothing and keeps the offer; while the install
    /// holds the gate (inside `apply`), every new task is refused; after it the gate is open again.
    #[test]
    fn a_task_started_after_the_download_blocks_the_install() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let gate = Arc::new(Gate::default());
        assert_eq!(run_check(&app, &updates), Ok(available()));
        let started = Arc::new(Mutex::new(None));
        {
            let (gate, started) = (gate.clone(), started.clone());
            before_close(move || *started.lock().unwrap() = Some(gate.enter(work::APP).unwrap()));
        }
        let late = block_on(install(&updates, "1.0.1", &gate, LIMIT, |_, _| panic!("installed while a task runs")));
        assert_eq!(late, Err(BUSY.into()));
        assert!(offered(&updates), "the offer stays");
        assert_eq!(server.hits(), ["/latest.json", "/setup.exe"]);
        drop(started.lock().unwrap().take());

        let applied = AtomicUsize::new(0);
        let done = block_on(install(&updates, "1.0.1", &gate, LIMIT, |_, bytes| {
            assert_eq!(bytes, INSTALLER);
            for code in [work::APP, work::AI, work::EXPORT] {
                assert_eq!(gate.enter(code).err().as_deref(), Some(code), "a task started during the install");
            }
            assert!(gate.close_if_idle().is_none());
            applied.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }));
        assert_eq!((done, applied.load(Ordering::SeqCst)), (Ok(()), 1));
        assert!(gate.enter(work::APP).is_ok(), "open again once the install returned (tests only: Windows exits)");
    }

    /// Finding 1, the race itself: a task and the install reach the gate together (both released by one barrier in the
    /// hook; every third round with no delay, the others with a short delay on one side, so both orders occur).
    /// Exactly one wins each time: the task (the install refuses, installs nothing, keeps the offer) or the install
    /// (the task is refused with the closing text; the install, holding the gate, waits for that attempt before it
    /// returns). Here the install then fails (finding 3: Windows refused to start the installer): the offer stays
    /// and the gate opens again, so work starts again.
    #[test]
    fn a_task_racing_the_install_either_runs_or_is_refused() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        let app = app(&server.endpoint(), &keys.pubkey());
        let (mut task_won, mut install_won) = (0, 0);
        for round in 0..60u64 {
            let delay = move |side: u64| {
                if round % 3 == side {
                    std::thread::sleep(Duration::from_millis(2 + round % 5));
                }
            };
            let updates = Updates::default();
            let gate = Arc::new(Gate::default());
            assert_eq!(run_check(&app, &updates), Ok(available()));
            let barrier = Arc::new(Barrier::new(2));
            let (tried, attempt) = std::sync::mpsc::channel();
            let task = {
                let (gate, barrier) = (gate.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    delay(1);
                    let pass = gate.enter(work::APP);
                    tried.send(pass.as_ref().err().cloned()).unwrap();
                    pass
                })
            };
            before_close(move || {
                barrier.wait();
                delay(2);
            });
            let seen_by_install = Mutex::new(None);
            let applied = AtomicUsize::new(0);
            let result = block_on(install(&updates, "1.0.1", &gate, LIMIT, |_, _| {
                applied.fetch_add(1, Ordering::SeqCst);
                // the gate stays closed until the racing task has tried
                *seen_by_install.lock().unwrap() = Some(attempt.recv().unwrap());
                Err(FAILED.into())
            }));
            let refusal = match seen_by_install.into_inner().unwrap() {
                Some(refusal) => refusal,
                None => attempt.recv().unwrap(),
            };
            let pass = task.join().unwrap();
            match (refusal.as_deref(), result.as_ref().map_err(String::as_str)) {
                (None, Err(BUSY)) => task_won += 1,
                (Some(work::APP), Err(FAILED)) => install_won += 1,
                (refusal, result) => panic!("both or neither won: task refused {refusal:?}, install {result:?}"),
            }
            assert_eq!(pass.is_ok(), refusal.is_none());
            assert_eq!(
                applied.load(Ordering::SeqCst),
                usize::from(pass.is_err()),
                "installed at most once, and only when the task was refused"
            );
            assert!(offered(&updates), "the offer stays for another try");
            drop(pass);
            assert!(!gate.busy());
            let again = gate.enter(work::APP).expect("work starts again after a refused or failed install");
            drop(again);
        }
        eprintln!("race outcomes: task first {task_won}, install first {install_won}");
        assert_eq!(task_won + install_won, 60);
        assert!(task_won > 0 && install_won > 0, "both orders ran");
    }

    /// Finding 3, the app side: when the install step fails (Windows refused to start the installer), the error comes
    /// back, the offer stays and the gate opens again; work starts, and the same version installs afterwards.
    #[test]
    fn a_failed_install_reopens_the_gate_and_keeps_the_offer() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Updates::default();
        let gate = Arc::new(Gate::default());
        assert_eq!(run_check(&app, &updates), Ok(available()));
        let failed = block_on(install(&updates, "1.0.1", &gate, LIMIT, |_, _| {
            assert!(gate.enter(work::EXPORT).is_err());
            Err(FAILED.into())
        }));
        assert_eq!(failed, Err(FAILED.into()));
        assert!(offered(&updates));
        let pass = gate.enter(work::APP).expect("work starts again");
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Err(BUSY.into()), None));
        drop(pass);
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Ok(()), Some(INSTALLER.to_vec())));
    }

    /// Finding 2: the download has a time limit of its own. Headers arrive, the body never does: the install ends with
    /// the timeout error once the limit is over, `running` is released, nothing is installed, the gate never closed,
    /// and the offer stays, so once the connection works the same version installs. (A guard fails the test instead
    /// of hanging it if the download never gives up.)
    #[test]
    fn a_stalled_download_ends_and_can_be_tried_again() {
        let keys = Keys::new();
        let server = Server::start();
        server.release("1.0.1", &keys.sign(INSTALLER, "1.0.1"));
        server.stall("/setup.exe", true);
        let app = app(&server.endpoint(), &keys.pubkey());
        let updates = Arc::new(Updates::default());
        let gate = Arc::new(Gate::default());
        assert_eq!(run_check(&app, &updates), Ok(available()));
        let limit = Duration::from_secs(2);
        let started = Instant::now();
        let (tx, rx) = std::sync::mpsc::channel();
        {
            let (updates, gate) = (updates.clone(), gate.clone());
            std::thread::spawn(move || {
                let applied = AtomicUsize::new(0);
                let result = block_on(install(&updates, "1.0.1", &gate, limit, |_, _| {
                    applied.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }));
                let _ = tx.send((result, applied.load(Ordering::SeqCst)));
            });
        }
        let (result, applied) =
            rx.recv_timeout(Duration::from_secs(30)).expect("the stalled download never gave up");
        let took = started.elapsed();
        assert_eq!((result, applied), (Err(TIMEOUT.into()), 0));
        assert!(took >= limit && took < Duration::from_secs(20), "{took:?}");
        assert!(!updates.running.load(Ordering::SeqCst), "running released");
        assert!(offered(&updates), "the offer stays");
        assert!(!gate.busy() && gate.close_if_idle().is_some(), "the gate was never closed");
        assert_eq!(server.hits(), ["/latest.json", "/setup.exe"]);

        server.stall("/setup.exe", false);
        assert_eq!(run_install(&updates, "1.0.1", &gate), (Ok(()), Some(INSTALLER.to_vec())));
    }

    /// Finding 3: the plugin's default exit hook (`cleanup_before_exit`: hide every window, empty the resource tables,
    /// before the installer is known to start) must not come back. The only updater builder is `update_check`'s, it
    /// sets `keep_app_until_exit`, which does nothing, nothing calls the cleanup, and no other file builds an updater
    /// or sets a hook. `update_install` passes the download limit.
    #[test]
    fn the_installer_hook_hides_nothing() {
        let source = include_str!("updater.rs");
        let production = &source[..source.find("#[cfg(test)]\nmod tests").unwrap()];
        assert_eq!(production.matches("updater_builder()").count(), 1, "one updater builder");
        let command = production.split("pub async fn update_check(").nth(1).unwrap();
        let command = &command[..command.find("\n}\n").unwrap()];
        assert!(
            command.contains("app.updater_builder().timeout(CHECK_LIMIT).on_before_exit(keep_app_until_exit)"),
            "update_check builds the updater with our hook"
        );
        assert!(production.contains("\nfn keep_app_until_exit() {}\n"), "the hook does nothing");
        assert!(!production.contains(".cleanup_before_exit("));
        let mut stack = vec![std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    stack.push(path);
                } else if path.extension().is_some_and(|x| x == "rs") && !path.ends_with("updater.rs") {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for api in ["updater_builder", "UpdaterExt", ".updater()", "on_before_exit"] {
                        assert!(!text.contains(api), "{} uses {api}", path.display());
                    }
                }
            }
        }
        assert_eq!(DOWNLOAD_LIMIT, Duration::from_secs(600));
        assert!(production.contains("install(&updates, &version, gate.inner(), DOWNLOAD_LIMIT,"));
    }

    /// Every plugin error a check or download can return has a plain-words text in both languages.
    #[test]
    fn every_error_code_has_both_texts() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../i18n");
        for lang in ["en", "zh-CN"] {
            let ui: serde_json::Value =
                serde_json::from_slice(&std::fs::read(root.join(format!("ui.{lang}.json"))).unwrap()).unwrap();
            for code in [OFFLINE, UNAVAILABLE, INVALID, PLATFORM, SIGNATURE, UNCONFIGURED, BUSY, RUNNING, STALE, TIMEOUT, FAILED] {
                let key = code.strip_prefix("update.error.").unwrap();
                assert!(ui["update"]["error"][key].as_str().is_some_and(|t| !t.is_empty()), "{lang} {code}");
            }
        }
        let long = "é".repeat(NOTES_LIMIT + 10);
        assert_eq!(cut(Some(long)).chars().count(), NOTES_LIMIT + 1);
        assert_eq!(cut(None), "");
    }
}
