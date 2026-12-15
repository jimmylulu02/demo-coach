use crate::{CancelToken, EngineError, ErrorKind, Result};
use duckdb::{Connection, Params};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::Duration,
};

pub fn literal(path: &Path) -> Result<String> {
    path.to_str()
        .map(|s| s.replace('\\', "/").replace('\'', "''"))
        .ok_or_else(|| EngineError::new(ErrorKind::InvalidInput, "path is not UTF-8"))
}
pub fn cache_root() -> Result<PathBuf> {
    let path = if let Some(p) = std::env::var_os("VRF_COACH_HOME") {
        PathBuf::from(p)
    } else if cfg!(windows) {
        PathBuf::from(
            std::env::var_os("LOCALAPPDATA")
                .ok_or_else(|| EngineError::new(ErrorKind::InvalidInput, "LOCALAPPDATA missing"))?,
        )
        .join("vrf-coach")
    } else {
        PathBuf::from(
            std::env::var_os("HOME")
                .ok_or_else(|| EngineError::new(ErrorKind::InvalidInput, "HOME missing"))?,
        )
        .join(".vrf-coach")
    };
    validate_cache(path)
}
pub fn validate_cache(path: PathBuf) -> Result<PathBuf> {
    if path.to_string_lossy().to_lowercase().contains("onedrive") {
        return Err(EngineError::new(
            ErrorKind::InvalidInput,
            "cache must be outside OneDrive",
        ));
    }
    std::fs::create_dir_all(&path)?;
    let path = path.canonicalize()?;
    if path.to_string_lossy().to_lowercase().contains("onedrive") {
        return Err(EngineError::new(
            ErrorKind::InvalidInput,
            "cache must be outside OneDrive",
        ));
    }
    Ok(path)
}
pub fn connection() -> Result<Connection> {
    let con = Connection::open_in_memory()?;
    // No spill files containing private account keys; no implicit extension downloads.
    con.execute_batch("SET temp_directory = ''; SET autoinstall_known_extensions = false; SET autoload_known_extensions = false;")?;
    Ok(con)
}

/// Planner setting (PERF-1), scoped to the SQL files where it was measured: never plan an ASOF join as a nested
/// loop join. DuckDB picks the loop when it estimates the probe side below `asof_loop_join_threshold` rows
/// (default 64); its estimates for our probe sides (tens of rows estimated, hundreds to thousands real) turned
/// single lookups into 20-80 M row loops and were most of the import CPU.
///
/// The two plans return the same row only when the right side has no ties on its join keys and time. In these
/// files every ASOF right side is unique per (key, time): movement (`player_movement`, `__mv`, `fast`) is
/// deduplicated per player and millisecond, `pm_sec` per player and second, `player_alive_spans` per player and
/// start, `kills` per victim and time, `tactic_pos` per round, player and sample. Elsewhere (e.g. `90_checks.sql`
/// S2, where one weapon can fire two shots with different owners in the same millisecond) a tie is possible and
/// the plan decides which row wins, so the default stays (PERF-2 Sol review, blocking finding). Re-measure on any
/// DuckDB upgrade (the threshold or the planner may change).
pub const FAST_ASOF_FILES: &[&str] = &[
    "60_detector_base.sql",
    "61_aim.sql",
    "62_trigger.sql",
    "64_positioning.sql",
    "80_replay.sql",
    "81_player_facts.sql",
];
pub const FAST_ASOF_ON: &str = "SET asof_loop_join_threshold = 0;";
pub const FAST_ASOF_OFF: &str = "RESET asof_loop_join_threshold;";

pub fn uses_fast_asof(file: &str) -> bool {
    FAST_ASOF_FILES.contains(&file)
}

pub(crate) fn compact(con: &mut Connection, retained: &[&str]) -> Result<()> {
    // Inspect the catalog rather than querying raw views: their Parquet may already
    // have been discarded. Require materialized tables, including empty ones.
    let tables = rows(
        con,
        "SELECT schema_name, table_name FROM duckdb_tables() WHERE NOT internal",
        [],
    )?;
    for name in retained {
        if !tables
            .iter()
            .any(|t| t["schema_name"] == "main" && t["table_name"] == *name)
        {
            return Err(EngineError::new(
                ErrorKind::PipelineFailed,
                format!("missing retained table: {name}"),
            ));
        }
    }
    // DROP frees live table blocks but leaves substantial pipeline allocations in
    // the instance. Rebuild only the small contract in a fresh in-memory instance
    // so closing the old instance also releases its allocator and thread pool.
    // Until every copy succeeds the original connection remains untouched.
    let compacted = connection()?;
    compacted.execute_batch("SET threads = 1")?;
    let quote = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
    for table in retained {
        let name = quote(table);
        let columns = con
            .prepare(&format!("DESCRIBE {name}"))?
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let definition = columns
            .iter()
            .map(|(name, ty)| format!("{} {ty}", quote(name)))
            .collect::<Vec<_>>()
            .join(",");
        compacted.execute_batch(&format!("CREATE TABLE {name} ({definition})"))?;
        let mut query = con.prepare(&format!("SELECT * FROM {name}"))?;
        let mut appender = compacted.appender(table)?;
        for batch in query.query_arrow([])? {
            appender.append_record_batch(batch)?;
        }
        appender.flush()?;
    }
    // Dropping this instance discards all other tables/views without resolving
    // their now-missing Parquet inputs. No account-bearing data touches disk.
    *con = compacted;
    Ok(())
}

pub fn rows(con: &Connection, query: &str, params: impl Params) -> Result<Vec<Value>> {
    let mut statement = con.prepare(&format!("SELECT to_json(r)::VARCHAR FROM ({query}) r"))?;
    let mut cursor = statement.query(params)?;
    let mut values = Vec::new();
    while let Some(row) = cursor.next()? {
        values.push(serde_json::from_str(&row.get::<_, String>(0)?)?);
    }
    Ok(values)
}
pub fn round(value: &mut Value, places: usize) {
    match value {
        Value::Number(n) if n.is_f64() => {
            if let Some(f) = n.as_f64() {
                *value = format!("{f:.places$}")
                    .parse::<f64>()
                    .map(Value::from)
                    .unwrap_or(Value::Null);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|x| round(x, places)),
        Value::Object(items) => items.values_mut().for_each(|x| round(x, places)),
        _ => (),
    }
}
pub fn rounded(mut value: Value, places: usize) -> Value {
    round(&mut value, places);
    value
}

/// Active only while this connection is executing a job. Drop joins the monitor.
pub struct InterruptGuard {
    done: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl InterruptGuard {
    pub fn new(con: &Connection, cancel: &CancelToken) -> Self {
        let done = Arc::new(AtomicBool::new(false));
        let finished = done.clone();
        let cancel = cancel.clone();
        let handle = con.interrupt_handle();
        let thread = thread::spawn(move || {
            while !finished.load(Ordering::Acquire) {
                if cancel.is_cancelled() {
                    handle.interrupt();
                }
                thread::sleep(Duration::from_millis(20));
            }
        });
        Self {
            done,
            thread: Some(thread),
        }
    }
}
impl Drop for InterruptGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compaction_validates_before_dropping_and_keeps_only_contract_tables() {
        let mut con = connection().unwrap();
        con.execute_batch("CREATE TABLE extra(i INTEGER); CREATE VIEW raw AS SELECT * FROM extra")
            .unwrap();
        assert!(compact(&mut con, crate::replay::RETAINED_TABLES).is_err());
        assert!(con.prepare("SELECT * FROM extra").is_ok());
        for name in crate::replay::RETAINED_TABLES {
            con.execute_batch(&format!("CREATE TABLE {name}(i INTEGER)"))
                .unwrap();
        }
        con.execute_batch("CREATE TABLE \"extra\"\"quoted\"(i INTEGER); CREATE VIEW \"raw\"\"quoted\" AS SELECT * FROM extra").unwrap();
        compact(&mut con, crate::replay::RETAINED_TABLES).unwrap();
        compact(&mut con, crate::replay::RETAINED_TABLES).unwrap();
        let actual = rows(
            &con,
            "SELECT table_name FROM duckdb_tables() WHERE NOT internal ORDER BY table_name",
            [],
        )
        .unwrap();
        let mut expected = crate::replay::RETAINED_TABLES.to_vec();
        expected.sort();
        assert_eq!(
            actual
                .iter()
                .map(|r| r["table_name"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(
            rows(&con, "SELECT * FROM duckdb_views() WHERE NOT internal", [])
                .unwrap()
                .len(),
            0
        );
    }
    #[test]
    fn bundled_version_and_running_query_cancellation() {
        let con = connection().unwrap();
        let version: String = con.query_row("SELECT version()", [], |r| r.get(0)).unwrap();
        assert_eq!(version, "v1.4.5");
        let cancel = CancelToken::default();
        let guard = InterruptGuard::new(&con, &cancel);
        let token = cancel.clone();
        let worker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(50));
            token.cancel();
        });
        let started = std::time::Instant::now();
        assert!(con
            .execute_batch("SELECT sum(sin(i)) FROM range(100000000000) t(i)")
            .is_err());
        worker.join().unwrap();
        assert_eq!(cancel.check().unwrap_err().kind, ErrorKind::Cancelled);
        drop(guard);
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
