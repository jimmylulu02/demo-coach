//! Dev-only offline preview / explicitly authorized live evaluation. Contract 2.1 (TA-5): the two examples of
//! llm/coach/examples-2.1/ (`--examples`) or the ten eval cases of llm/coach/eval-2.1/. Without `--live` nothing is
//! sent and no key is read: the exact request bodies are written and the run ends.
#[allow(dead_code, unused_imports)]
#[path = "../coach/mod.rs"]
mod coach;
#[allow(dead_code)]
#[path = "../llm/mod.rs"]
mod llm;

use coach::{
    dto::Request,
    flow,
    transport::{Reporter, StreamError},
    wire::{self, Body},
};
use llm::{Config, Provider};
use serde_json::{json, Value};
use std::{
    env,
    ffi::OsString,
    fs,
    io::{self, BufRead, IsTerminal, Write},
    path::{Path, PathBuf},
    time::Instant,
};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const PROVIDERS: [Provider; 3] = [Provider::Anthropic, Provider::Openai, Provider::Deepseek];
const USAGE: &str = "usage: coach-eval [--examples] [--out FOLDER] [--live] [--provider <anthropic|openai|deepseek>]... [--deepseek-thinking <enabled|disabled>] [--key-from-app --approve <batch hash> --max-usd <amount>]";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Thinking {
    Enabled,
    Disabled,
}

impl Thinking {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "enabled" => Some(Self::Enabled),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }

    fn id(self) -> &'static str {
        match self {
            Self::Enabled => "enabled",
            Self::Disabled => "disabled",
        }
    }
}

struct Job {
    id: String,
    request: Request,
    config: Config,
    preview: Body,
    deepseek_thinking: Option<Thinking>,
}

struct Options {
    live: bool,
    examples: bool,
    out: Option<PathBuf>,
    providers: Vec<Provider>,
    deepseek_thinking: Option<Thinking>,
    /// Read each provider's key from the App's keychain entry instead of the hidden prompt (macOS asks the user to
    /// allow it). Only together with `approve`: an unattended run never reads a key it was not approved to use.
    key_from_app: bool,
    /// The batch hash a dry run printed, given by the user's approval: the live run sends only if the requests built
    /// now hash to exactly this, and sends no repair (no interactive REPAIR approval exists in this mode).
    approve: Option<String>,
    /// The dollar ceiling the user approved with the batch hash: the run stops before reading any key if the sum of
    /// the requests' envelope estimates, computed now with the current rates, is above it.
    max_usd: Option<f64>,
}

fn options(mut args: impl Iterator<Item = OsString>) -> Result<Options> {
    let mut options = Options {
        live: false,
        examples: false,
        out: None,
        providers: Vec::new(),
        deepseek_thinking: None,
        key_from_app: false,
        approve: None,
        max_usd: None,
    };
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--live") => options.live = true,
            Some("--examples") => options.examples = true,
            Some("--key-from-app") => options.key_from_app = true,
            Some("--approve") if options.approve.is_none() => {
                let value = args.next().ok_or(USAGE)?;
                let value = value.to_str().ok_or(USAGE)?;
                if value.len() != 64 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err("--approve takes the 64-hex batch hash a dry run printed".into());
                }
                options.approve = Some(value.to_ascii_lowercase());
            }
            Some("--max-usd") if options.max_usd.is_none() => {
                let value = args.next().ok_or(USAGE)?;
                let usd = value
                    .to_str()
                    .and_then(|v| v.parse::<f64>().ok())
                    .filter(|v| v.is_finite() && *v > 0.0 && *v <= 100.0)
                    .ok_or("--max-usd takes the approved dollar ceiling (0 < amount <= 100)")?;
                options.max_usd = Some(usd);
            }
            Some("--out") if options.out.is_none() => {
                options.out = Some(args.next().ok_or("--out requires a folder")?.into())
            }
            Some("--provider") => {
                let value = args.next().ok_or(USAGE)?;
                let provider = PROVIDERS
                    .into_iter()
                    .find(|provider| value == provider.id())
                    .ok_or(USAGE)?;
                if !options.providers.contains(&provider) {
                    options.providers.push(provider);
                }
            }
            Some("--deepseek-thinking") if options.deepseek_thinking.is_none() => {
                let value = args.next().ok_or(USAGE)?;
                options.deepseek_thinking =
                    Some(value.to_str().and_then(Thinking::parse).ok_or(USAGE)?);
            }
            _ => return Err(USAGE.into()),
        }
    }
    if options.key_from_app != options.approve.is_some() || options.approve.is_some() != options.max_usd.is_some() {
        return Err("--key-from-app, --approve and --max-usd go together".into());
    }
    if options.approve.is_some() && !options.live {
        return Err("--approve needs --live".into());
    }
    if options.providers.is_empty() {
        options.providers.extend(PROVIDERS);
    }
    if options.providers.contains(&Provider::Deepseek) {
        if options.deepseek_thinking.is_none() {
            options.deepseek_thinking = Some(
                Provider::Deepseek.config()["coach_thinking"]
                    .as_str()
                    .and_then(Thinking::parse)
                    .ok_or("invalid DeepSeek coach_thinking configuration")?,
            );
        }
    } else if options.deepseek_thinking.is_some() {
        return Err("--deepseek-thinking requires a DeepSeek job".into());
    }
    Ok(options)
}

fn checked_root(dir: &Path) -> Result<PathBuf> {
    // Reject OneDrive even when the output path has a symlink in an ancestor.
    let abs = std::path::absolute(dir)?;
    let in_onedrive = |p: &Path| p.to_string_lossy().to_lowercase().contains("onedrive");
    for p in abs.ancestors() {
        if in_onedrive(p) || (p.exists() && in_onedrive(&p.canonicalize()?)) {
            return Err("choose an output folder outside OneDrive".into());
        }
    }
    fs::create_dir_all(&abs)?;
    Ok(abs.canonicalize()?)
}

fn clean_id(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn request_body(
    config: &Config,
    request: &Request,
    repair: Option<&coach::validate::Failure>,
    deepseek_thinking: Option<Thinking>,
) -> Result<Body> {
    let mut preview = wire::body(config, request, repair)?;
    if let Some(mode) = deepseek_thinking {
        // The app reads its bundled setting. Override that one field in the runner.
        let mut value: Value = serde_json::from_str(&preview.body)?;
        let thinking = value
            .pointer_mut("/thinking/type")
            .ok_or("missing DeepSeek thinking setting in request")?;
        if *thinking != mode.id() {
            *thinking = json!(mode.id());
            preview.body = value.to_string();
            preview.bytes = preview.body.len();
            preview.hash = llm::hash(&preview.body);
            preview.cost = wire::cost(config, preview.bytes);
        }
    }
    Ok(preview)
}

fn jobs(options: &Options) -> Result<Vec<Job>> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../llm/coach");
    let cases = if options.examples {
        vec![
            (
                "example-one-zh".into(),
                root.join("examples-2.1/bb7cd1af.zh-CN.input.json"),
            ),
            (
                "example-three-en".into(),
                root.join("examples-2.1/three.en.input.json"),
            ),
        ]
    } else {
        let eval = root.join("eval-2.1");
        let spec: Value = serde_json::from_str(&fs::read_to_string(eval.join("cases.json"))?)?;
        let cases = spec["cases"].as_array().ok_or("invalid eval cases")?;
        let mut paths = Vec::new();
        let mut ids = std::collections::BTreeSet::new();
        for case in cases {
            let id = case["id"]
                .as_str()
                .filter(|id| clean_id(id))
                .ok_or("invalid case ID")?;
            if !ids.insert(id) {
                return Err("duplicate case ID".into());
            }
            let expected = format!("inputs/{id}.input.json");
            if case["input"] != expected {
                return Err("invalid eval input path".into());
            }
            paths.push((id.to_owned(), eval.join(expected)));
        }
        if paths.is_empty() {
            return Err("no eval cases".into());
        }
        paths
    };
    let mut jobs = Vec::new();
    for provider in &options.providers {
        let deepseek_thinking = if *provider == Provider::Deepseek {
            options.deepseek_thinking
        } else {
            None
        };
        for (id, file) in &cases {
            let raw = fs::read_to_string(file)?;
            let data = llm::privacy::parse(&raw).map_err(|_| "invalid eval input JSON")?;
            let request = coach::dto::from_value(data, &[]).map_err(|_| "invalid eval DTO")?;
            let config = Config {
                language: request.data["language"].as_str().unwrap().into(),
                model: provider.config()["model"]
                    .as_str()
                    .ok_or("provider model missing")?
                    .into(),
                provider: provider.clone(),
                effort: None,
                detail: None,
            };
            let preview = request_body(&config, &request, None, deepseek_thinking)?;
            llm::privacy::privacy(&preview.body, &[], &[])?;
            jobs.push(Job {
                id: id.clone(),
                request,
                config,
                preview,
                deepseek_thinking,
            });
        }
    }
    Ok(jobs)
}

fn write_preview(root: &Path, job: &Job, preview: &Body, suffix: &str) -> Result<()> {
    let id = format!("{}-{}{}", job.id, job.config.provider.id(), suffix);
    let cost = preview
        .cost
        .ok_or("eval providers must have a known price")?;
    fs::write(root.join(format!("{id}-body.json")), &preview.body)?;
    println!(
        "{id} {} bytes {} USD {:.4}–{:.4}",
        preview.bytes, preview.hash, cost.typical_usd, cost.envelope_usd
    );
    Ok(())
}

/// One hash over every request of the run, in run order: job id, provider, endpoint, the provider's whole price and
/// wire configuration (rates, long-request tier, API version), the price date, the exact body hash and its typical /
/// envelope estimate. What a user approves for an unattended `--approve` run: a change in any of them (a new rate
/// included) gives another hash.
fn batch_hash(jobs: &[Job]) -> String {
    let mut lines = String::new();
    for job in jobs {
        let provider = &job.config.provider;
        let (typical, envelope) = job
            .preview
            .cost
            .as_ref()
            .map_or((f64::NAN, f64::NAN), |c| (c.typical_usd, c.envelope_usd));
        lines.push_str(&format!(
            "{} {} {} {} {} {} {:.4} {:.4}\n",
            job.id,
            provider.id(),
            provider.endpoint(),
            llm::hash(&provider.config().to_string()),
            job.preview.price_checked_on,
            job.preview.hash,
            typical,
            envelope,
        ));
    }
    llm::hash(&lines)
}

/// The sum of the requests' envelope estimates (every request at its output limit), in dollars.
fn batch_ceiling(jobs: &[Job]) -> Option<f64> {
    jobs.iter()
        .map(|job| job.preview.cost.as_ref().map(|c| c.envelope_usd))
        .sum()
}

/// Spend an approval once (PERF review of the unattended run): a marker named after the batch hash is created with
/// `create_new` under `$VRF_COACH_HOME/coach-eval/approvals/`, so a second run with the same approval, at the same
/// time or later, stops before reading any key. A rerun of the same batch needs a new approval from the user, who
/// then removes the marker.
fn spend_approval(batch: &str) -> Result<()> {
    let home = env::var_os("VRF_COACH_HOME").ok_or("--approve needs VRF_COACH_HOME (source vrf-coach/scripts/env.sh)")?;
    let dir = checked_root(&PathBuf::from(home).join("coach-eval").join("approvals"))?;
    fs::create_dir_all(&dir)?;
    let marker = dir.join(format!("{batch}.used"));
    match fs::OpenOptions::new().write(true).create_new(true).open(&marker) {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(format!(
            "this approval was already used ({}): nothing was sent; a rerun needs a new approval",
            marker.display()
        )
        .into()),
        Err(e) => Err(e.into()),
    }
}

/// The key the App saved for `provider` (its keychain entry). The value is never printed or written.
fn app_key(provider: &Provider) -> Result<Zeroizing<String>> {
    let key = llm::key_entry(provider)
        .map_err(|_| format!("{}: cannot open the App's keychain entry", provider.id()))?
        .get_password()
        .map(Zeroizing::new)
        .map_err(|_| format!("{}: no key saved in the App (or access was denied)", provider.id()))?;
    if key.trim().is_empty() || key.len() > 4096 || key.contains(['\r', '\n']) {
        return Err(format!("{}: the saved key is not usable", provider.id()).into());
    }
    Ok(key)
}

fn terminal() -> Result<()> {
    if !io::stdin().is_terminal() || !io::stderr().is_terminal() {
        Err("--live requires an interactive terminal".into())
    } else {
        Ok(())
    }
}

fn confirmation(prompt: &str, word: &str) -> Result<bool> {
    terminal()?;
    eprint!("{prompt} Type {word} to approve: ");
    io::stderr().flush()?;
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    Ok(line.trim() == word)
}

fn password(provider: &Provider) -> Result<Zeroizing<String>> {
    terminal()?;
    eprint!("{} API key (hidden): ", provider.id());
    io::stderr().flush()?;
    let restore = echo::hide()?;
    let mut key = Zeroizing::new(String::new());
    let mut stdin = io::stdin().lock();
    stdin.read_line(&mut key)?;
    drop(restore);
    eprintln!();
    let end = key.trim_end_matches(['\r', '\n']).len();
    key.truncate(end);
    if key.trim().is_empty() || key.len() > 4096 || key.contains(['\r', '\n']) {
        return Err("invalid key input".into());
    }
    Ok(key)
}

#[cfg(unix)]
mod echo {
    use std::{io, mem::MaybeUninit};

    pub struct Restore(libc::termios);
    impl Drop for Restore {
        fn drop(&mut self) {
            unsafe {
                libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &self.0);
            }
        }
    }
    pub fn hide() -> io::Result<Restore> {
        // Only valid for the interactive, already-checked stdin. Restore the saved mode on drop.
        unsafe {
            let mut mode = MaybeUninit::uninit();
            if libc::tcgetattr(libc::STDIN_FILENO, mode.as_mut_ptr()) != 0 {
                return Err(io::Error::last_os_error());
            }
            let previous = mode.assume_init();
            let mut mode = previous;
            mode.c_lflag &= !(libc::ECHO | libc::ECHONL);
            if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &mode) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Restore(previous))
        }
    }
}

#[cfg(windows)]
mod echo {
    use std::{ffi::c_void, io};

    type Handle = *mut c_void;
    const STD_INPUT_HANDLE: u32 = -10_i32 as u32;
    const ENABLE_ECHO_INPUT: u32 = 0x0004;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(id: u32) -> Handle;
        fn GetConsoleMode(handle: Handle, mode: *mut u32) -> i32;
        fn SetConsoleMode(handle: Handle, mode: u32) -> i32;
    }

    pub struct Restore(Handle, u32);
    impl Drop for Restore {
        fn drop(&mut self) {
            unsafe {
                SetConsoleMode(self.0, self.1);
            }
        }
    }
    pub fn hide() -> io::Result<Restore> {
        // The console mode belongs to the interactive stdin checked by the caller.
        unsafe {
            let input = GetStdHandle(STD_INPUT_HANDLE);
            let mut mode = 0;
            if GetConsoleMode(input, &mut mode) == 0
                || SetConsoleMode(input, mode & !ENABLE_ECHO_INPUT) == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(Restore(input, mode))
        }
    }
}

enum Outcome {
    Finished,
    Invalid(coach::validate::Failure),
    RateLimited,
}

async fn attempt(
    root: &Path,
    job: &Job,
    body: &Body,
    token: &str,
    suffix: &str,
) -> Result<Outcome> {
    let timer = Instant::now();
    let no_progress = |_| {};
    let progress = Reporter {
        id: 0,
        started: timer,
        emit: &no_progress,
    };
    let keys = Zeroizing::new(vec![token.to_owned()]);
    let generated = flow::generate(
        &job.config,
        body,
        &job.request,
        &[],
        &keys,
        token,
        &CancellationToken::new(),
        &progress,
    )
    .await;
    let mut record = json!({
        "body_sha256":body.hash,"elapsed_ms":timer.elapsed().as_millis() as u64,
        "provider":job.config.provider,"model":job.config.model,
    });
    if let Some(mode) = job.deepseek_thinking {
        record["coach_thinking"] = json!(mode.id());
    }
    let mut outcome = Outcome::Finished;
    match generated {
        Ok(attempt) => {
            record["usage"] = attempt.usage;
            record["longest_gap_ms"] = json!(attempt.longest_gap.as_millis() as u64);
            match attempt.verdict {
                Ok(ok) => {
                    record["verdict"] = json!("valid");
                    record["report"] = ok.report;
                    record["repairs"] = json!(ok.repairs);
                }
                Err(fail) => {
                    record["verdict"] = json!(fail.key());
                    outcome = Outcome::Invalid(fail);
                }
            }
        }
        Err(error) => {
            record["verdict"] = json!(error.key());
            record["usage"] = Value::Null;
            record["longest_gap_ms"] = Value::Null;
            outcome = match error {
                StreamError::Invalid(fail) => Outcome::Invalid(fail),
                StreamError::RateLimited(_) => Outcome::RateLimited,
                _ => Outcome::Finished,
            };
        }
    }
    let raw = serde_json::to_string_pretty(&record)?;
    llm::privacy::privacy(&raw, &[], &keys)?;
    let id = format!("{}-{}{}", job.id, job.config.provider.id(), suffix);
    fs::write(root.join(format!("{id}-result.json")), raw)?;
    println!("{id} {}", record["verdict"]);
    Ok(outcome)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let options = options(env::args_os().skip(1))?;
    // An unattended run (`--approve`) needs no terminal; any other live run still asks SEND / REPAIR / the key.
    if options.live && options.approve.is_none() {
        terminal()?;
    }
    let jobs = jobs(&options)?;
    let base = options
        .out
        .unwrap_or_else(|| env::temp_dir().join("vrf-coach-eval"));
    let base = checked_root(&base)?;
    let prefix = match options.deepseek_thinking {
        Some(mode) => format!("run-deepseek-thinking-{}-", mode.id()),
        None => "run-".to_owned(),
    };
    let run = tempfile::Builder::new()
        .prefix(&prefix)
        .tempdir_in(base)?
        .keep();
    for job in &jobs {
        write_preview(&run, job, &job.preview, "")?;
    }
    println!("Exact previews: {}", run.display());
    let batch = batch_hash(&jobs);
    let ceiling = batch_ceiling(&jobs).ok_or("eval providers must have a known price")?;
    println!("Batch hash ({} requests): {batch}", jobs.len());
    println!("Batch ceiling (every request at its output limit): USD {ceiling:.4}");
    if !options.live {
        return Ok(());
    }
    let unattended = options.approve.is_some();
    if let Some(approved) = &options.approve {
        if *approved != batch {
            return Err("the requests differ from the approved batch hash: nothing was sent".into());
        }
        let max_usd = options.max_usd.ok_or(USAGE)?;
        if ceiling > max_usd {
            return Err(format!(
                "the batch ceiling USD {ceiling:.4} is above the approved USD {max_usd:.2}: nothing was sent"
            )
            .into());
        }
        spend_approval(&batch)?;
        println!("Approved batch hash matches: sending {} paid requests, no repairs", jobs.len());
    } else if !confirmation(
        &format!("Send {} paid requests with the hashes above?", jobs.len()),
        "SEND",
    )? {
        return Ok(());
    }
    for provider in options.providers {
        let secret = if options.key_from_app {
            app_key(&provider)?
        } else {
            password(&provider)?
        };
        for job in jobs.iter().filter(|job| job.config.provider == provider) {
            let fail = match attempt(&run, job, &job.preview, &secret, "").await? {
                Outcome::Invalid(fail) => fail,
                Outcome::RateLimited => break,
                Outcome::Finished => continue,
            };
            let body = request_body(
                &job.config,
                &job.request,
                Some(&fail),
                job.deepseek_thinking,
            )?;
            let secrets = Zeroizing::new(vec![secret.to_string()]);
            llm::privacy::privacy(&body.body, &[], &secrets)?;
            write_preview(&run, job, &body, "-repair")?;
            if unattended {
                println!("{}: invalid report, repair not sent (unattended run)", job.id);
                continue;
            }
            if confirmation("Send this one paid repair with the hash above?", "REPAIR")?
                && matches!(
                    attempt(&run, job, &body, &secret, "-repair").await?,
                    Outcome::RateLimited
                )
            {
                break;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Options> {
        options(args.iter().copied().map(OsString::from))
    }

    #[test]
    fn provider_defaults_and_repeatable_filter() {
        let defaults = parse(&[]).unwrap();
        assert_eq!(defaults.providers, PROVIDERS);
        assert_eq!(
            defaults.deepseek_thinking.unwrap().id(),
            Provider::Deepseek.config()["coach_thinking"]
        );
        let selected = parse(&[
            "--provider",
            "openai",
            "--provider",
            "deepseek",
            "--provider",
            "openai",
            "--deepseek-thinking",
            "disabled",
        ])
        .unwrap();
        assert_eq!(selected.providers, [Provider::Openai, Provider::Deepseek]);
        assert_eq!(selected.deepseek_thinking, Some(Thinking::Disabled));
        assert_eq!(
            parse(&["--deepseek-thinking", "enabled"])
                .unwrap()
                .deepseek_thinking,
            Some(Thinking::Enabled)
        );
        assert_eq!(
            parse(&["--provider", "anthropic"])
                .unwrap()
                .deepseek_thinking,
            None
        );
    }

    #[test]
    fn rejects_invalid_provider_and_thinking_arguments() {
        for args in [
            &["--provider", "unknown"][..],
            &["--provider"],
            &["--deepseek-thinking", "auto"],
            &["--deepseek-thinking"],
            &[
                "--deepseek-thinking",
                "enabled",
                "--deepseek-thinking",
                "disabled",
            ],
        ] {
            assert_eq!(parse(args).err().unwrap().to_string(), USAGE);
        }
        let error = parse(&["--deepseek-thinking", "enabled", "--provider", "openai"])
            .err()
            .unwrap();
        assert_eq!(
            error.to_string(),
            "--deepseek-thinking requires a DeepSeek job"
        );
    }

    #[test]
    fn unattended_run_needs_live_key_from_app_a_batch_hash_and_a_ceiling() {
        let hash = "ab".repeat(32);
        let ok = parse(&["--live", "--key-from-app", "--approve", &hash, "--max-usd", "6", "--provider", "anthropic"])
            .unwrap();
        assert!(ok.key_from_app);
        assert_eq!(ok.approve.as_deref(), Some(hash.as_str()));
        assert_eq!(ok.max_usd, Some(6.0));
        let upper = parse(&["--live", "--key-from-app", "--approve", &hash.to_uppercase(), "--max-usd", "6"]).unwrap();
        assert_eq!(upper.approve.as_deref(), Some(hash.as_str()));
        for args in [
            &["--live", "--key-from-app"][..],
            &["--live", "--approve", hash.as_str()],
            &["--live", "--key-from-app", "--approve", hash.as_str()],
            &["--live", "--max-usd", "6"],
            &["--key-from-app", "--approve", hash.as_str(), "--max-usd", "6"],
            &["--live", "--key-from-app", "--approve", "abc", "--max-usd", "6"],
            &["--live", "--key-from-app", "--approve", &"zz".repeat(32), "--max-usd", "6"],
            &["--live", "--key-from-app", "--approve", hash.as_str(), "--max-usd", "0"],
            &["--live", "--key-from-app", "--approve", hash.as_str(), "--max-usd", "101"],
            &["--live", "--key-from-app", "--approve", hash.as_str(), "--max-usd", "NaN"],
        ] {
            assert!(parse(args).is_err(), "{args:?}");
        }
        let plain = parse(&[]).unwrap();
        assert!(!plain.key_from_app && plain.approve.is_none() && plain.max_usd.is_none());
    }

    #[test]
    fn batch_hash_covers_every_request_body() {
        let built = jobs(&parse(&["--provider", "anthropic"]).unwrap()).unwrap();
        let batch = batch_hash(&built);
        assert_eq!(batch.len(), 64);
        assert_eq!(batch, batch_hash(&built), "deterministic");
        let mut changed = jobs(&parse(&["--provider", "anthropic"]).unwrap()).unwrap();
        changed[0].preview.hash = llm::hash("another body");
        assert_ne!(batch_hash(&changed), batch);
        let fewer = &built[1..];
        assert_ne!(batch_hash(fewer), batch);
    }

    #[test]
    fn jobs_match_the_selected_providers() {
        let only_deepseek = parse(&["--provider", "deepseek"]).unwrap();
        let filtered = jobs(&only_deepseek).unwrap();
        assert_eq!(filtered.len(), 10);
        assert!(filtered.iter().all(|job| job.request.data["contract"] == "2.1"));
        assert!(filtered.iter().all(|job| {
            job.config.provider == Provider::Deepseek
                && job.deepseek_thinking == only_deepseek.deepseek_thinking
        }));

        let mixed = parse(&[
            "--examples",
            "--provider",
            "anthropic",
            "--provider",
            "openai",
        ])
        .unwrap();
        let filtered = jobs(&mixed).unwrap();
        assert_eq!(filtered.len(), 4);
        assert_eq!(
            filtered
                .iter()
                .map(|job| job.config.provider.id())
                .collect::<Vec<_>>(),
            ["anthropic", "anthropic", "openai", "openai"]
        );
        assert!(filtered.iter().all(|job| job.deepseek_thinking.is_none()));
    }

    #[test]
    fn thinking_override_matches_app_wire_for_initial_and_repair_bodies() {
        let selected = parse(&["--examples", "--provider", "deepseek"]).unwrap();
        let examples = jobs(&selected).unwrap();
        let failure = coach::validate::Failure::new("evidence_unknown", "/issues/0/evidence");
        let app_mode = selected.deepseek_thinking.unwrap().id();
        for job in examples {
            for repair in [None, Some(&failure)] {
                let app = wire::body(&job.config, &job.request, repair).unwrap();
                for mode in [Thinking::Enabled, Thinking::Disabled] {
                    // In the app's wire serializer this setting feeds only thinking.type.
                    let expected = app.body.replacen(
                        &format!(r#""thinking":{{"type":"{app_mode}"}}"#),
                        &format!(r#""thinking":{{"type":"{}"}}"#, mode.id()),
                        1,
                    );
                    let actual =
                        request_body(&job.config, &job.request, repair, Some(mode)).unwrap();
                    assert!(
                        actual.body == expected,
                        "wire body differs for {}",
                        mode.id()
                    );
                    assert_eq!(actual.bytes, expected.len());
                    assert_eq!(actual.hash, llm::hash(&expected));
                    assert_eq!(actual.cost, wire::cost(&job.config, expected.len()));
                    let value: Value = serde_json::from_str(&actual.body).unwrap();
                    assert_eq!(value["thinking"]["type"], mode.id());
                }
            }
        }
    }
}
