//! Optional, explicitly consented coaching. No network or key access at construction.
pub mod privacy;
#[cfg(test)]
pub(crate) mod tests;
pub(crate) mod wire;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::Mutex};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;
pub type Result<T> = std::result::Result<T, String>;
pub fn err(code: &str) -> String {
    format!("llm_error.{code}")
}
pub fn hash(raw: &str) -> String {
    format!("{:x}", Sha256::digest(raw.as_bytes()))
}
pub(crate) fn price(cfg: &Value, input: f64, output: usize) -> f64 {
    let rates = &cfg["long_request"];
    let rates = if rates["above_input_tokens"]
        .as_f64()
        .is_some_and(|limit| input > limit)
    {
        rates
    } else {
        cfg
    };
    (input * rates["input_usd_per_million"].as_f64().unwrap()
        + output as f64 * rates["output_usd_per_million"].as_f64().unwrap())
        / 1e6
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Anthropic,
    Openai,
    Deepseek,
}
impl Provider {
    pub fn id(&self) -> &str {
        match self {
            Self::Anthropic => "anthropic",
            Self::Openai => "openai",
            Self::Deepseek => "deepseek",
        }
    }
    pub fn config(&self) -> Value {
        let p: Value =
            serde_json::from_str(include_str!("../../../../llm/providers.json")).unwrap();
        p["providers"][self.id()].clone()
    }
    pub fn endpoint(&self) -> &'static str {
        match self {
            Self::Anthropic => "https://api.anthropic.com/v1/messages",
            Self::Openai => "https://api.openai.com/v1/responses",
            Self::Deepseek => "https://api.deepseek.com/chat/completions",
        }
    }
}
/// The thinking effort chosen for one AI report (TA-6 phase 2). Anthropic `output_config.effort` and OpenAI
/// `reasoning.effort`; DeepSeek only turns thinking on or off, so it never carries one.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
}
impl Effort {
    pub fn id(&self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}
/// The AI report's detail level (TD-A, TD-0-plan 3.2): one fixed paragraph after the system prompt; "default" (or
/// none) is today's prompt unchanged, so the contract 2.1 references still describe it.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Detail {
    Simple,
    Default,
    Detailed,
}
impl Detail {
    pub fn id(&self) -> &'static str {
        match self {
            Self::Simple => "simple",
            Self::Default => "default",
            Self::Detailed => "detailed",
        }
    }
}
/// `effort` and `detail` are the AI report's own choices (the "+" panel); absent in saved reports from before TA-6
/// phase 2 and in the connection test, which ignores them. Never serialized when absent, so older stored configs and
/// hashes stay as they were.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub provider: Provider,
    pub model: String,
    pub language: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<Detail>,
}
#[derive(Clone, Serialize)]
pub struct ConnectionPreview {
    pub id: u64,
    pub hash: String,
    pub revision: u64,
    pub body: String,
    pub endpoint: String,
    pub bytes: usize,
    pub input_tokens_estimate: usize,
    pub max_output_tokens: usize,
    pub estimated_usd: Option<f64>,
    pub price_checked_on: String,
}
struct Frozen {
    preview: ConnectionPreview,
    config: Config,
}
struct Active {
    id: u64,
    cancel: CancellationToken,
}
#[derive(Default)]
struct Inner {
    revision: u64,
    next: u64,
    preview: Option<Frozen>,
    active: Option<Active>,
    keys: HashMap<String, Zeroizing<String>>,
    retry_not_before: HashMap<String, std::time::Instant>,
}
#[derive(Default)]
pub struct Llm {
    inner: Mutex<Inner>,
}
impl Llm {
    pub fn invalidate(&self) {
        let mut s = self.inner.lock().unwrap();
        s.revision += 1;
        s.preview = None;
        if let Some(a) = s.active.take() {
            a.cancel.cancel()
        }
    }
    pub fn cancel(&self, id: u64) {
        let mut s = self.inner.lock().unwrap();
        if s.active.as_ref().is_some_and(|a| a.id == id) {
            s.active.take().unwrap().cancel.cancel()
        }
    }
    pub fn key_status(&self, p: Provider) -> bool {
        self.inner.lock().unwrap().keys.contains_key(p.id())
            || key_entry(&p)
                .and_then(|e| e.get_password().map_err(|_| err("missing_key")))
                .is_ok()
    }
    pub fn save_key(&self, p: Provider, key: String, memory_only: bool) -> Result<()> {
        let secret = Zeroizing::new(key);
        if secret.trim().is_empty() || secret.len() > 4096 || secret.contains(['\r', '\n']) {
            return Err(err("auth"));
        }
        self.invalidate();
        if !memory_only {
            persist_key(key_entry(&p)?, &secret)?;
        }
        self.inner
            .lock()
            .unwrap()
            .keys
            .insert(p.id().into(), secret);
        Ok(())
    }
    pub fn delete_key(&self, p: Provider) -> Result<()> {
        self.invalidate();
        self.inner.lock().unwrap().keys.remove(p.id());
        match key_entry(&p)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(err("keychain")),
        }
    }
    pub(crate) fn key(&self, p: &Provider) -> Result<Zeroizing<String>> {
        if let Some(k) = self.inner.lock().unwrap().keys.get(p.id()) {
            return Ok(k.clone());
        }
        key_entry(p)?
            .get_password()
            .map(Zeroizing::new)
            .map_err(|_| err("missing_key"))
    }
    pub fn connection_preview(&self, config: Config) -> Result<ConnectionPreview> {
        if !crate::coach::wire::config_ok(&config) {
            return Err(err("model_config"));
        }
        let body = wire::connection_body(&config);
        privacy::privacy(&body, &[], &[])?;
        let cfg = config.provider.config();
        let tokens = body.len() + 2048;
        let mut state = self.inner.lock().unwrap();
        if state.active.is_some() {
            return Err(err("network"));
        }
        if state
            .retry_not_before
            .get(config.provider.id())
            .is_some_and(|until| *until > std::time::Instant::now())
        {
            return Err(err("rate_limit"));
        }
        state.next += 1;
        let preview = ConnectionPreview {
            id: state.next,
            revision: state.revision,
            hash: hash(&body),
            bytes: body.len(),
            body,
            endpoint: config.provider.endpoint().into(),
            input_tokens_estimate: tokens,
            max_output_tokens: wire::CONNECTION_LIMIT,
            estimated_usd: (cfg["model"] == config.model)
                .then(|| price(&cfg, tokens as f64, wire::CONNECTION_LIMIT)),
            price_checked_on: wire::price_checked_on(),
        };
        state.preview = Some(Frozen {
            preview: preview.clone(),
            config,
        });
        Ok(preview)
    }
    pub(crate) fn storage_secrets(&self) -> Zeroizing<Vec<String>> {
        let mut secrets = Zeroizing::new(
            self.inner
                .lock()
                .unwrap()
                .keys
                .values()
                .map(|k| k.to_string())
                .collect::<Vec<_>>(),
        );
        for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
            if let Ok(key) =
                key_entry(&provider).and_then(|e| e.get_password().map_err(|_| err("missing_key")))
            {
                secrets.push(key);
            }
        }
        secrets
    }
    pub fn scan_export(&self, raw: &str, accounts: &[String]) -> Result<()> {
        privacy::privacy(raw, accounts, &self.storage_secrets())
    }

    pub async fn connection_send(
        &self,
        id: u64,
        sha: &str,
        revision: u64,
        config: Config,
    ) -> Result<()> {
        let (frozen, cancel) = {
            let mut state = self.inner.lock().unwrap();
            if state.active.is_some() {
                return Err(err("network"));
            }
            let frozen = state.preview.as_ref().ok_or_else(|| err("consent"))?;
            let preview = &frozen.preview;
            if preview.id != id
                || preview.hash != sha
                || preview.revision != revision
                || state.revision != revision
                || frozen.config != config
            {
                return Err(err("consent"));
            }
            let frozen = state.preview.take().unwrap();
            let cancel = CancellationToken::new();
            state.active = Some(Active {
                id,
                cancel: cancel.clone(),
            });
            (frozen, cancel)
        };
        let retry_after = std::sync::atomic::AtomicU64::new(0);
        let result = async {
            let key = self.key(&config.provider)?;
            let secrets = self.storage_secrets();
            privacy::privacy(&frozen.preview.body, &[], &secrets)?;
            let response =
                wire::send_connection(&config, &frozen.preview.body, &key, &cancel, &retry_after)
                    .await
                    .map_err(|e| {
                        if e == err("invalid_output") {
                            err("invalid_output|stream")
                        } else {
                            e
                        }
                    })?;
            privacy::privacy(&response.text, &[], &secrets)?;
            if privacy::parse(&response.text).ok() != Some(json!({"ok":true})) {
                return Err(err("invalid_output|connection_test"));
            }
            Ok(())
        }
        .await;
        let mut state = self.inner.lock().unwrap();
        let wait = retry_after.load(std::sync::atomic::Ordering::Relaxed);
        if wait > 0 {
            let now = std::time::Instant::now();
            state.retry_not_before.insert(
                config.provider.id().to_owned(),
                now.checked_add(std::time::Duration::from_secs(wait))
                    .unwrap_or(now + std::time::Duration::from_secs(31_536_000)),
            );
        }
        if state.active.as_ref().is_none_or(|active| active.id != id)
            || cancel.is_cancelled()
            || state.revision != revision
        {
            return Err(err("cancelled"));
        }
        state.active = None;
        result
    }
}

/// The bundle identifier (`tauri.conf.json`), also the keychain service name of the AI keys; the config and data
/// folders follow it. Changing it after a public release would orphan players' settings, saved reports and keys.
pub(crate) const APP_ID: &str = "io.github.jimmylulu02.democoach";
fn persist_key(entry: keyring::Entry, secret: &str) -> Result<()> {
    entry.set_password(secret).map_err(|_| err("keychain"))
}
#[cfg(test)]
pub(crate) fn key_entry(_p: &Provider) -> Result<keyring::Entry> {
    // Native tests never touch the user's credential store.
    Ok(keyring::Entry::new_with_credential(Box::<
        keyring::mock::MockCredential,
    >::default()))
}
#[cfg(not(test))]
pub(crate) fn key_entry(p: &Provider) -> Result<keyring::Entry> {
    keyring::Entry::new(APP_ID, p.id()).map_err(|_| err("keychain"))
}
