use demo_coach_engine::{
    analyze, AccountKey, CancelToken, CliExporter, Combined, EngineError, ErrorKind, Options,
    Result,
};
use serde_json::json;
use std::{ffi::OsString, path::PathBuf};

fn main() {
    if let Err(error) = run() {
        // Raw detail is deliberately not printed by the CLI.
        eprintln!("{}", json!({"error": error.kind}));
        std::process::exit(if error.kind == ErrorKind::Cancelled {
            130
        } else {
            1
        });
    }
}
fn run() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    if args.next() != Some(OsString::from("analyze")) {
        return Err(EngineError::new(ErrorKind::InvalidInput, "usage: demo-coach-engine analyze <replay.vrf|export_dir>... [--vrfkit PATH] [--combined] [--keep] [--out FILE] [--replay-round N]"));
    }
    let mut inputs = Vec::new();
    let mut tool = std::env::var_os("VRFKIT_BIN")
        .map(PathBuf::from)
        .unwrap_or_default();
    let mut combined = false;
    let mut replay_round = None;
    let mut out = None;
    let mut options = Options {
        selected: std::env::var("VRF_COACH_ME")
            .ok()
            .map(AccountKey::from_local),
        ..Default::default()
    };
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--combined") => combined = true,
            Some("--keep") => options.keep = true,
            Some("--replay-round") => {
                replay_round = Some(
                    args.next()
                        .and_then(|s| s.to_str().and_then(|s| s.parse::<i64>().ok()))
                        .filter(|n| *n >= 0)
                        .ok_or_else(|| {
                            EngineError::new(
                                ErrorKind::InvalidInput,
                                "expected zero-based round number",
                            )
                        })?,
                );
            }
            Some("--vrfkit" | "--out") => {
                let value = PathBuf::from(args.next().ok_or_else(|| {
                    EngineError::new(ErrorKind::InvalidInput, "missing option value")
                })?);
                if arg == "--vrfkit" {
                    tool = value;
                } else {
                    out = Some(value);
                }
            }
            Some(s) if s.starts_with('-') => {
                return Err(EngineError::new(ErrorKind::InvalidInput, "unknown option"))
            }
            _ => inputs.push(PathBuf::from(arg)),
        }
    }
    if inputs.is_empty() {
        return Err(EngineError::new(ErrorKind::InvalidInput, "no inputs"));
    }
    let cancel = CancelToken::default();
    let token = cancel.clone();
    ctrlc::set_handler(move || token.cancel())
        .map_err(|e| EngineError::new(ErrorKind::InvalidInput, e.to_string()))?;
    let exporter = CliExporter { vrfkit: tool };
    let mut aggregate = Combined::new()?;
    let mut matches = Vec::new();
    let mut replay_rounds = Vec::new();
    for (index, input) in inputs.iter().enumerate() {
        let analysis = analyze(
            input,
            &exporter,
            &options,
            &|stage| eprintln!("{}", json!({"file":index + 1, "stage": stage})),
            &cancel,
        )?;
        // Append also rejects duplicate inputs when no combined report was requested.
        aggregate.append(&analysis)?;
        if let Some(path) = &analysis.kept_export {
            eprintln!("{}", json!({"kept_export":path}));
        }
        if let Some(n) = replay_round {
            replay_rounds.push(analysis.replay_round(n)?);
        }
        matches.push(analysis.report);
    }
    let combined = if combined {
        Some(aggregate.report(options.selected.as_ref(), &cancel)?)
    } else {
        None
    };
    let mut document = json!({"schema":1,"matches":matches,"combined":combined});
    if replay_round.is_some() {
        document["replay_rounds"] = serde_json::to_value(replay_rounds)?;
    }
    let document = serde_json::to_vec_pretty(&document)?;
    cancel.check()?;
    if let Some(out) = out {
        let parent = out
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(std::path::Path::new("."));
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        use std::io::Write;
        file.write_all(&document)?;
        file.persist(out).map_err(|e| EngineError::from(e.error))?;
    } else {
        use std::io::Write;
        std::io::stdout().lock().write_all(&document)?;
    }
    Ok(())
}
