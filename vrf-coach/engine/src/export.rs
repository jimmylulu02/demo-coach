use crate::{EngineError, ErrorKind, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);
impl CancelToken {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            Err(EngineError::new(ErrorKind::Cancelled, ""))
        } else {
            Ok(())
        }
    }
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Exporting,
    Analyzing,
    Ranking,
    Done,
}
#[derive(Debug)]
pub struct ExportSummary {
    pub directory: PathBuf,
    pub seconds: f64,
}
pub trait Exporter {
    fn export(
        &self,
        replay: &Path,
        out: &Path,
        progress: &dyn Fn(Stage),
        cancel: &CancelToken,
    ) -> Result<ExportSummary>;
}
pub struct CliExporter {
    pub vrfkit: PathBuf,
}
impl Exporter for CliExporter {
    fn export(
        &self,
        replay: &Path,
        out: &Path,
        progress: &dyn Fn(Stage),
        cancel: &CancelToken,
    ) -> Result<ExportSummary> {
        export(&self.vrfkit, replay, out, progress, cancel)
    }
}

/// Export into a fresh destination. Private staging owns every child-created sibling,
/// so killing vrfkit cannot leave its transactional staging directories behind.
pub fn export(
    vrfkit: &Path,
    replay: &Path,
    out: &Path,
    progress: &dyn Fn(Stage),
    cancel: &CancelToken,
) -> Result<ExportSummary> {
    cancel.check()?;
    fs::File::open(replay).map_err(|e| {
        EngineError::new(
            if e.kind() == std::io::ErrorKind::NotFound {
                ErrorKind::NotFound
            } else {
                ErrorKind::Unreadable
            },
            e.to_string(),
        )
    })?;
    if !vrfkit.is_file() {
        return Err(EngineError::new(ErrorKind::ToolMissing, ""));
    }
    // A bare executable name would implicitly search PATH on some platforms.
    let tool = vrfkit
        .canonicalize()
        .map_err(|e| EngineError::new(ErrorKind::ToolMissing, e.to_string()))?;
    if out.exists() {
        return Err(EngineError::new(
            ErrorKind::InvalidInput,
            "destination already exists",
        ));
    }
    let parent = out
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent)?;
    let staging = tempfile::Builder::new()
        .prefix("engine-export-")
        .tempdir_in(parent)?;
    let destination = staging.path().join("export");
    let start = Instant::now();
    progress(Stage::Exporting);
    cancel.check()?;
    let mut command = Command::new(tool);
    command
        .arg("export")
        .arg(replay)
        .arg("--out")
        .arg(&destination)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|e| EngineError::new(ErrorKind::ToolMissing, e.to_string()))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| EngineError::new(ErrorKind::ExportFailed, "stderr unavailable"))?;
    // Drain continuously to avoid deadlock; retain at most 1 MiB of diagnostics.
    let reader = thread::spawn(move || {
        let mut kept = Vec::new();
        let mut buffer = [0u8; 8192];
        loop {
            match stderr.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let remaining = (1024 * 1024usize).saturating_sub(kept.len());
                    kept.extend_from_slice(&buffer[..n.min(remaining)]);
                }
            }
        }
        String::from_utf8_lossy(&kept).into_owned()
    });
    let status = loop {
        if cancel.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader.join();
            return Err(EngineError::new(ErrorKind::Cancelled, ""));
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(EngineError::new(ErrorKind::ExportFailed, e.to_string()));
            }
        }
    };
    let detail = reader.join().unwrap_or_default();
    cancel.check()?;
    if !status.success() {
        return Err(EngineError::new(classify(&detail), detail));
    }
    validate_manifest(&destination)?;
    cancel.check()?;
    // vrfkit has only just closed these files: on Windows an antivirus scan may still have one open (`files`).
    if let Err(e) = crate::files::rename_dir(&destination, out, &|| cancel.is_cancelled()) {
        cancel.check()?;
        return Err(e.into());
    }
    Ok(ExportSummary {
        directory: out.to_path_buf(),
        seconds: start.elapsed().as_secs_f64(),
    })
}

pub fn classify(stderr: &str) -> ErrorKind {
    if stderr.contains("error: unsupported branch:") {
        ErrorKind::UnsupportedBuild
    } else if stderr.contains("error: container error:") || stderr.contains("error: frame error:") {
        ErrorKind::Corrupt
    } else if stderr.contains("error: I/O error:") {
        ErrorKind::Unreadable
    } else {
        ErrorKind::ExportFailed
    }
}

/// Use pinned upstream quality counters, including the oracle's non-payload failures.
/// Raw/unresolved RPCs that were preserved are explicitly not loss.
pub fn validate_manifest(dir: &Path) -> Result<Value> {
    let manifest: Value = serde_json::from_slice(&fs::read(dir.join("manifest.json"))?)?;
    let q = &manifest["quality"];
    let required_zero = [
        "content_blocks_lost",
        "replay_data_trailing_bytes",
        "event_layout_mismatches",
        "event_trailing_bytes",
        "frame_non_finite_times",
    ];
    for key in required_zero {
        if q[key].as_u64() != Some(0) {
            return Err(EngineError::new(
                ErrorKind::Corrupt,
                format!("quality.{key}"),
            ));
        }
    }
    let net = &q["net"];
    for key in [
        "malformed_packets",
        "unfinished_partials",
        "channel_state_limit_failures",
        "partial_resource_limit_failures",
        "bunch_header_failures",
        "bunches_on_unopened_channel",
        "package_map_exports",
    ] {
        if net[key].as_u64() != Some(0) {
            return Err(EngineError::new(
                ErrorKind::Corrupt,
                format!("quality.net.{key}"),
            ));
        }
    }
    if net["rep_layout_blocks"]
        .as_u64()
        .unwrap_or(0)
        .saturating_add(net["class_net_cache_blocks"].as_u64().unwrap_or(0))
        == 0
    {
        return Err(EngineError::new(
            ErrorKind::Corrupt,
            "no classified content blocks",
        ));
    }
    for name in [
        "fields",
        "movement",
        "actors",
        "net_guids",
        "events",
        "partials",
    ] {
        if !dir.join(format!("{name}.parquet")).is_file() {
            return Err(EngineError::new(ErrorKind::Corrupt, "incomplete export"));
        }
    }
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn error_categories_and_private_details() {
        for (message, expected) in [
            (
                "error: unsupported branch: future",
                ErrorKind::UnsupportedBuild,
            ),
            ("error: container error: truncated", ErrorKind::Corrupt),
            ("error: frame error: invalid", ErrorKind::Corrupt),
            ("error: I/O error: denied", ErrorKind::Unreadable),
            ("error: export error: writer", ErrorKind::ExportFailed),
            ("thread panicked", ErrorKind::ExportFailed),
        ] {
            assert_eq!(classify(message), expected);
        }
        let error = EngineError::new(ErrorKind::ExportFailed, "account 12345678-abcd-4321-abcd-123456789abc fragment 12345678 compact 12345678abcd4321abcd123456789abc");
        assert!(!error.detail.contains("12345678"));
        assert!(!format!("{error}").contains("account"));
    }
    #[test]
    fn rejects_quality_loss_and_unknown_quality() {
        let root = crate::db::cache_root().unwrap();
        let job = tempfile::Builder::new()
            .prefix("engine-quality-")
            .tempdir_in(root)
            .unwrap();
        for table in [
            "fields",
            "movement",
            "actors",
            "net_guids",
            "events",
            "partials",
        ] {
            fs::write(job.path().join(format!("{table}.parquet")), []).unwrap();
        }
        let mut manifest = serde_json::json!({"quality":{
            "content_blocks_lost":0,"replay_data_trailing_bytes":0,"event_layout_mismatches":0,
            "event_trailing_bytes":0,"frame_non_finite_times":0,
            "net":{"malformed_packets":0,"unfinished_partials":0,"channel_state_limit_failures":0,
            "partial_resource_limit_failures":0,"bunch_header_failures":0,"bunches_on_unopened_channel":0,
            "package_map_exports":0,"rep_layout_blocks":1,"class_net_cache_blocks":0,
            "rpc_stream_failures":5,"unresolved_rpc_payloads_preserved":5}
        }});
        let path = job.path().join("manifest.json");
        fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_manifest(job.path()).is_ok());
        for key in [
            "content_blocks_lost",
            "replay_data_trailing_bytes",
            "event_layout_mismatches",
        ] {
            manifest["quality"][key] = 1.into();
            fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
            assert_eq!(
                validate_manifest(job.path()).unwrap_err().kind,
                ErrorKind::Corrupt
            );
            manifest["quality"][key] = 0.into();
        }
        manifest["quality"]
            .as_object_mut()
            .unwrap()
            .remove("content_blocks_lost");
        fs::write(&path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert_eq!(
            validate_manifest(job.path()).unwrap_err().kind,
            ErrorKind::Corrupt
        );
    }
}
