use serde::{Deserialize, Serialize};
use std::{fmt, sync::OnceLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorKind {
    NotFound,
    Unreadable,
    UnsupportedBuild,
    Corrupt,
    ExportFailed,
    ToolMissing,
    Cancelled,
    PipelineFailed,
    CheckFailed,
    DuplicateMatch,
    InvalidInput,
}

/// Machine-readable category; detail is sanitized diagnostic text, never a UI message.
#[derive(Debug)]
pub struct EngineError {
    pub kind: ErrorKind,
    pub detail: String,
    /// Validated game version only; never raw parser text or a file path.
    pub build: Option<String>,
}
pub type ExportError = EngineError;
pub type Result<T> = std::result::Result<T, EngineError>;
impl EngineError {
    pub fn new(kind: ErrorKind, detail: impl AsRef<str>) -> Self {
        Self {
            kind,
            detail: sanitize(detail.as_ref()),
            build: if kind == ErrorKind::UnsupportedBuild {
                unsupported_build(detail.as_ref())
            } else {
                None
            },
        }
    }
}

fn unsupported_build(detail: &str) -> Option<String> {
    // Match the pinned vrfkit diagnostic exactly, including its branch boundary.
    // Do not search known-branch suggestions or accept arbitrary replay metadata.
    let branch = detail.lines().find_map(|line| {
        line.strip_prefix(
            "error: unsupported branch: no payload transform is registered for replay branch '",
        )
    })?;
    let branch = branch.split_once("'; known branches:")?.0;
    let version = branch.strip_prefix("++Ares-Core+release-")?;
    let (major, minor) = version.split_once('.')?;
    if !(1..=3).contains(&major.len())
        || minor.len() != 2
        || !major
            .bytes()
            .chain(minor.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(version.to_owned())
}
impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.kind)
    }
}
impl std::error::Error for EngineError {}
impl From<std::io::Error> for EngineError {
    fn from(e: std::io::Error) -> Self {
        Self::new(ErrorKind::Unreadable, e.to_string())
    }
}
impl From<duckdb::Error> for EngineError {
    fn from(e: duckdb::Error) -> Self {
        Self::new(ErrorKind::PipelineFailed, e.to_string())
    }
}
impl From<serde_json::Error> for EngineError {
    fn from(e: serde_json::Error) -> Self {
        Self::new(ErrorKind::Corrupt, e.to_string())
    }
}
/// UUIDs and long hexadecimal runs (including UUID fragments) are never logged.
pub fn sanitize(text: &str) -> String {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    PATTERN
        .get_or_init(|| {
            regex::Regex::new(r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{8,}")
                .unwrap()
        })
        .replace_all(text, "[redacted]")
        .into_owned()
}
