//! Separate, atomically updated storage for coach reports (§7.14), by contract (TEAM_ASSESSMENT 5.8):
//! - `"2.1"`: written by every new run; valid only with the current catalog (an older one is deleted on open).
//! - `"2.0"`: written before TA-5; checked with the frozen 2.0 schemas and validator against the stored request's own
//!   catalog, never deleted for a catalog difference.
//! - any other contract: deleted on open.
//!
//! The storage key hashes the file's own contract string, so a 2.0 and a 2.1 report over the same matches are both
//! kept; a ticked set opens its 2.1 report if there is one, else its newest 2.0 report (`selected`).
use super::files::now;
use super::{
    dto::{Request, Team},
    input_valid, items, string, validate,
    wire::Body,
    CONTRACT, CONTRACT_2_0,
};
use crate::llm::{privacy, err, hash, Config, Provider, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{LazyLock, Mutex};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

const LIMIT: usize = 200;
const MAX_FILE: u64 = 4 * 1024 * 1024;
static FILES: Mutex<()> = Mutex::new(());

static CATALOG_VERSION: LazyLock<String> = LazyLock::new(|| {
    let catalog: Value =
        serde_json::from_str(include_str!("../../../../llm/tactics.json")).expect("coach catalog");
    string(&catalog["catalog_version"]).to_owned()
});

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Replay {
    pub replay_hash: String,
    pub anchor_team: Team,
}

/// The file id: the SHA-256 of contract, catalog version, language and the matches (sorted by replay hash).
pub fn key(contract: &str, language: &str, catalog: &str, replays: &[Replay]) -> Result<String> {
    let mut ordered = replays.to_vec();
    ordered.sort_by(|a, b| a.replay_hash.cmp(&b.replay_hash));
    if !(1..=5).contains(&ordered.len())
        || ordered.iter().any(|m| !is_hash(&m.replay_hash))
        || ordered
            .windows(2)
            .any(|p| p[0].replay_hash == p[1].replay_hash)
    {
        return Err(err("invalid_output"));
    }
    Ok(hash(
        &json!({"contract":contract,"catalog_version":catalog,"language":language,"matches":ordered})
            .to_string(),
    ))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Saved {
    contract: String,
    catalog_version: String,
    pub config: Config,
    pub replays: Vec<Replay>,
    body: String,
    body_sha256: String,
    request_sha256: String,
    prompt_hash: String,
    schema_hash: String,
    pub created_at: u64,
    pub usage: Value,
    pub report: Value,
    pub repairs: Vec<Value>,
    /// 2.1: the locally derived replay of each retained strength (5.4), recomputed whenever the file is checked;
    /// never stored.
    #[serde(skip)]
    pub strength_replays: Vec<Value>,
}

impl Saved {
    pub fn new(
        config: Config,
        replays: Vec<Replay>,
        body: &Body,
        request_sha256: String,
        normalized: validate::Validated,
        usage: Value,
    ) -> Self {
        Self {
            contract: CONTRACT.into(),
            catalog_version: CATALOG_VERSION.clone(),
            config,
            replays,
            body: body.body.clone(),
            body_sha256: body.hash.clone(),
            request_sha256,
            prompt_hash: body.prompt_hash.clone(),
            schema_hash: body.schema_hash.clone(),
            created_at: now(),
            usage,
            report: normalized.report,
            repairs: normalized.repairs,
            strength_replays: normalized.strength_replays,
        }
    }

    pub fn contract(&self) -> &str {
        &self.contract
    }

    fn key(&self) -> Result<String> {
        key(
            &self.contract,
            &self.config.language,
            &self.catalog_version,
            &self.replays,
        )
    }

    pub fn input(&self) -> Result<Value> {
        let body = privacy::parse(&self.body)?;
        let raw = match self.config.provider {
            Provider::Anthropic => &body["messages"][0]["content"],
            Provider::Openai => &body["input"][0]["content"],
            Provider::Deepseek => &body["messages"][1]["content"],
        }
        .as_str()
        .ok_or_else(|| err("invalid_output"))?;
        if self.body_sha256 != hash(&self.body)
            || self.request_sha256 != hash(raw)
            || body["model"] != self.config.model
        {
            return Err(err("invalid_output"));
        }
        privacy::parse(raw)
    }

    /// Whether the matches changed since the report (a fresh build of the same picks, when all are imported). 2.1
    /// compares the whole request (its SHA-256). 2.0 compares only the canonical `matches` of the stored request with
    /// the fresh build's: catalog, aggregates and the 2.1 additions are derived or versioned (TA-5 ruling 3).
    pub fn reanalysed(&self, input: &Value, current: Option<&Request>) -> bool {
        let Some(current) = current else {
            return false;
        };
        if self.contract == CONTRACT_2_0 {
            input["matches"].to_string() != current.data["matches"].to_string()
        } else {
            hash(&current.compact) != self.request_sha256
        }
    }

    /// 5.8 dispatch: the file's own contract picks the schema and validator; only 2.1 must carry the current catalog.
    fn validate(&mut self, id: &str, accounts: &[String], keys: &[String]) -> Result<Value> {
        let input = self.input()?;
        let catalog_ok = match self.contract.as_str() {
            CONTRACT => self.catalog_version == *CATALOG_VERSION,
            CONTRACT_2_0 => true,
            _ => false,
        };
        if !catalog_ok
            || input["contract"] != self.contract.as_str()
            || !input_valid(&input)
            || input["language"] != self.config.language
            || input["catalog_version"] != self.catalog_version
            || self.key()? != id
            || items(&input["matches"]).len() != self.replays.len()
            || !is_hash(&self.schema_hash)
            || !is_hash(&self.prompt_hash)
            || !self
                .usage
                .as_object()
                .is_some_and(|u| u.values().all(|n| n.as_u64().is_some()))
        {
            return Err(err("invalid_output"));
        }
        let checked =
            validate::validate(&input, self.report.clone(), accounts, keys).map_err(|f| f.key())?;
        if !checked.repairs.is_empty() || checked.report != self.report {
            return Err(err("invalid_output"));
        }
        self.strength_replays = checked.strength_replays;
        Ok(input)
    }
}

#[derive(Clone)]
pub struct Store {
    root: PathBuf,
    enabled: bool,
}

pub enum Loaded {
    Missing,
    Invalid,
    Unreadable,
    Ready(Box<Saved>, Value),
}

impl Store {
    pub fn new(root: PathBuf, enabled: bool) -> Result<Self> {
        let onedrive = |p: &Path| p.to_string_lossy().to_lowercase().contains("onedrive");
        for p in root.ancestors().take_while(|p| !p.as_os_str().is_empty()) {
            if onedrive(p) || (p.is_symlink() && fs::canonicalize(p).map_or(true, |p| onedrive(&p)))
            {
                return Err(err("export"));
            }
        }
        if root.is_symlink() {
            return Err(err("export"));
        }
        Ok(Self { root, enabled })
    }

    fn path(&self, id: &str) -> Result<PathBuf> {
        if !is_hash(id) {
            return Err(err("export"));
        }
        Ok(self.root.join(format!("{id}.json")))
    }

    fn files(&self) -> Result<Vec<(String, PathBuf)>> {
        let iter = match fs::read_dir(&self.root) {
            Ok(iter) => iter,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            Err(_) => return Err(err("export")),
        };
        let mut paths = Vec::new();
        for dir in iter {
            let dir = dir.map_err(|_| err("export"))?;
            let path = dir.path();
            if path.extension().is_some_and(|x| x == "json") {
                if let Some(id) = path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| is_hash(s))
                {
                    paths.push((id.to_owned(), path));
                }
            }
        }
        Ok(paths)
    }

    pub fn save(&self, saved: &Saved, accounts: &[String], keys: &[String]) -> Result<bool> {
        if !self.enabled {
            return Ok(false);
        }
        let raw = serde_json::to_string(saved).map_err(|_| err("export"))?;
        scan(&raw, accounts, keys)?;
        let id = saved.key()?;
        let path = self.path(&id)?;
        let _files = FILES.lock().unwrap();
        fs::create_dir_all(&self.root).map_err(|_| err("export"))?;
        let mut file = tempfile::NamedTempFile::new_in(&self.root).map_err(|_| err("export"))?;
        file.write_all(raw.as_bytes())
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| err("export"))?;
        file.persist(path).map_err(|_| err("export"))?;
        let mut files = self.files()?;
        if files.len() > LIMIT {
            files.sort_by_cached_key(|(key, path)| {
                (
                    key == &id,
                    fs::metadata(path).ok().and_then(|m| m.modified().ok()),
                    key.clone(),
                )
            });
            for (_, path) in files.iter().take(files.len() - LIMIT) {
                fs::remove_file(path).map_err(|_| err("export"))?;
            }
        }
        Ok(true)
    }

    pub fn list(&self) -> Result<Vec<Value>> {
        let _files = FILES.lock().unwrap();
        let mut rows = Vec::new();
        for (id, path) in self.files()? {
            let Some(saved) = read(&path, &[], &[]).ok() else {
                continue;
            };
            let Ok(input) = saved.input() else { continue };
            if input["contract"] != saved.contract.as_str() || !input_valid(&input) {
                continue;
            }
            let maps: Vec<_> = items(&input["matches"]).iter().map(|m| &m["map"]).collect();
            rows.push(json!({"id":id,"maps":maps,"created_at":saved.created_at,
                "matches":maps.len(),"config":saved.config,"contract":saved.contract,
                "replays":saved.replays}));
        }
        rows.sort_by(|a, b| {
            b["created_at"]
                .as_u64()
                .cmp(&a["created_at"].as_u64())
                .then_with(|| string(&a["id"]).cmp(string(&b["id"])))
        });
        Ok(rows)
    }

    pub fn load(
        &self,
        id: &str,
        accounts_for: impl FnOnce(&[Replay]) -> Vec<String>,
        keys: &[String],
    ) -> Result<Loaded> {
        let path = self.path(id)?;
        let _files = FILES.lock().unwrap();
        let failure = match read(&path, &[], keys) {
            Ok(mut saved) => {
                let accounts = accounts_for(&saved.replays);
                let full = serde_json::to_string(&saved).map_err(|_| err("export"))?;
                match scan(&full, &accounts, keys).and_then(|_| saved.validate(id, &accounts, keys))
                {
                    Ok(input) => return Ok(Loaded::Ready(Box::new(saved), input)),
                    Err(_) => ReadFail::Invalid,
                }
            }
            Err(failure) => failure,
        };
        Ok(match failure {
            ReadFail::Missing => Loaded::Missing,
            ReadFail::Unreadable => Loaded::Unreadable,
            ReadFail::Invalid => {
                remove(&path)?;
                Loaded::Invalid
            }
        })
    }

    pub fn manage(&self, delete: bool) -> Result<usize> {
        let _files = FILES.lock().unwrap();
        let files = self.files()?;
        if !delete {
            return Ok(files.len());
        }
        for (_, path) in files {
            remove(&path)?;
        }
        Ok(0)
    }

    pub fn delete(&self, id: &str) -> Result<()> {
        let _files = FILES.lock().unwrap();
        remove(&self.path(id)?)
    }
}

/// 5.8: the listed report a ticked set opens. Its 2.1 report of the current catalog (`current`, the set's key) when
/// listed, else the newest listed 2.0 report over the same matches (replay hash and anchor team) and language. `rows`
/// come from `Store::list`, newest first.
pub fn selected<'a>(
    rows: &'a [Value],
    current: &str,
    language: &str,
    replays: &[Replay],
) -> Option<&'a str> {
    let set = |r: &[Replay]| {
        let mut r = r.to_vec();
        r.sort_by(|a, b| a.replay_hash.cmp(&b.replay_hash));
        r
    };
    let wanted = set(replays);
    rows.iter()
        .find(|row| row["id"] == current && row["contract"] == CONTRACT)
        .or_else(|| {
            rows.iter().find(|row| {
                row["contract"] == CONTRACT_2_0
                    && row["config"]["language"] == language
                    && serde_json::from_value::<Vec<Replay>>(row["replays"].clone())
                        .is_ok_and(|r| set(&r) == wanted)
            })
        })
        .and_then(|row| row["id"].as_str())
}

fn remove(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(err("export")),
    }
}

fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn scan(raw: &str, accounts: &[String], keys: &[String]) -> Result<()> {
    if raw.len() as u64 > MAX_FILE {
        return Err(err("export"));
    }
    privacy::privacy(raw, accounts, keys)
}

enum ReadFail {
    Missing,
    Unreadable,
    Invalid,
}

fn read(path: &Path, accounts: &[String], keys: &[String]) -> std::result::Result<Saved, ReadFail> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ReadFail::Missing
        } else {
            ReadFail::Unreadable
        }
    })?;
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(ReadFail::Invalid);
    }
    let raw = fs::read_to_string(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::InvalidData {
            ReadFail::Invalid
        } else {
            ReadFail::Unreadable
        }
    })?;
    scan(&raw, accounts, keys).map_err(|_| ReadFail::Invalid)?;
    let value = privacy::parse(&raw).map_err(|_| ReadFail::Invalid)?;
    serde_json::from_value(value).map_err(|_| ReadFail::Invalid)
}
