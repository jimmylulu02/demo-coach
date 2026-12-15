//! Local replay fingerprint and report timestamp.
use crate::llm::{err, Result};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn hash_replay(path: &Path) -> Result<String> {
    let file = fs::File::open(path).map_err(|_| err("export"))?;
    hash_reader(file, &|| false).map_err(|_| err("export"))
}

/// Why a replay hash ended without a digest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HashFailure {
    /// `stop` said so before a block read: the job is cancelled or its analysis already failed.
    Stopped,
    /// A block read failed.
    Unreadable,
}

/// SHA-256 of a replay, read in 64 KiB blocks. `stop` is checked before every block read, so a job that no longer
/// needs the hash ends the read loop within one block (PERF-3).
pub fn hash_reader(
    mut reader: impl Read,
    stop: &dyn Fn() -> bool,
) -> std::result::Result<String, HashFailure> {
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 65536];
    loop {
        if stop() {
            return Err(HashFailure::Stopped);
        }
        let n = reader
            .read(&mut buffer)
            .map_err(|_| HashFailure::Unreadable)?;
        if n == 0 {
            break;
        }
        digest.update(&buffer[..n]);
    }
    Ok(format!("{:x}", digest.finalize()))
}
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
