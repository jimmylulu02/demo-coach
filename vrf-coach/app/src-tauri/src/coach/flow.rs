use super::{
    dto::{Request, Team},
    store::{self, Replay, Saved, Store},
    transport::{self, Progress, Reporter, Stage, StreamError},
    validate::{self, Failure},
    wire::{self, Body},
};
use crate::llm::{privacy, err, hash, Config, Llm, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Pick {
    pub match_id: String,
    pub anchor_team: Option<Team>,
}

pub struct Input {
    pub request: Request,
    pub accounts: Vec<String>,
    pub replays: Vec<Replay>,
    pub aliases: BTreeMap<String, String>,
}

impl Input {
    pub fn saved_id(&self) -> Result<String> {
        store::key(
            super::CONTRACT,
            super::string(&self.request.data["language"]),
            super::string(&self.request.data["catalog_version"]),
            &self.replays,
        )
    }
}

#[derive(Clone, Serialize)]
pub struct Preview {
    pub id: u64,
    pub revision: u64,
    pub saved_id: String,
    #[serde(flatten)]
    pub body: Body,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Approval {
    pub id: u64,
    pub hash: String,
    pub revision: u64,
    pub config: Config,
    pub selection: Vec<Pick>,
}

struct Frozen {
    preview: Preview,
    config: Config,
    selection: Vec<Pick>,
    input: Input,
    repair: bool,
}

struct Repair {
    id: u64,
    config: Config,
    selection: Vec<Pick>,
    input: Input,
    reason: Failure,
}

#[derive(Default)]
struct State {
    revision: u64,
    next: u64,
    pending: Option<Frozen>,
    active: Option<(u64, CancellationToken)>,
    repair: Option<Repair>,
    retry_at: HashMap<String, Instant>,
}

#[derive(Default)]
pub struct Coach {
    state: Mutex<State>,
}

#[derive(Clone, Copy)]
pub struct Ticket {
    pub id: u64,
    revision: u64,
}

fn reserve(state: &mut State) -> Result<Ticket> {
    if state.active.is_some() {
        return Err(err("network"));
    }
    state.pending = None;
    state.next += 1;
    Ok(Ticket {
        id: state.next,
        revision: state.revision,
    })
}

impl Coach {
    pub fn begin(&self) -> Result<Ticket> {
        let mut state = self.state.lock().unwrap();
        let ticket = reserve(&mut state)?;
        state.repair = None;
        Ok(ticket)
    }

    pub fn invalidate(&self) {
        let mut state = self.state.lock().unwrap();
        state.revision += 1;
        state.pending = None;
        state.repair = None;
        if let Some((_, active)) = state.active.take() {
            active.cancel();
        }
    }

    pub fn cancel(&self, id: u64) {
        let mut state = self.state.lock().unwrap();
        if let Some((active_id, token)) = &state.active {
            if *active_id == id {
                token.cancel();
            }
        }
        if state.pending.as_ref().is_some_and(|f| f.preview.id == id) {
            state.pending = None;
        }
        if state.next == id {
            // Also invalidate a preview that is still being prepared off-thread.
            state.next += 1;
        }
        if state.repair.as_ref().is_some_and(|r| r.id == id) {
            state.repair = None;
        }
    }

    pub fn preview(
        &self,
        ticket: Ticket,
        config: Config,
        selection: Vec<Pick>,
        input: Input,
        reason: Option<&Failure>,
    ) -> Result<Preview> {
        let body = wire::body(&config, &input.request, reason)?;
        privacy::privacy(&body.body, &input.accounts, &[])?;
        let preview = Preview {
            id: ticket.id,
            revision: ticket.revision,
            saved_id: input.saved_id()?,
            body,
        };
        let mut state = self.state.lock().unwrap();
        if state.next != ticket.id || state.revision != ticket.revision || state.active.is_some() {
            return Err(err("consent"));
        }
        check_retry(&state, &config)?;
        state.pending = Some(Frozen {
            preview: preview.clone(),
            config,
            selection,
            input,
            repair: reason.is_some(),
        });
        Ok(preview)
    }

    pub fn repair(&self, id: u64, emit: &(dyn Fn(Progress) + Send + Sync)) -> Result<Preview> {
        let (ticket, repair) = {
            let mut state = self.state.lock().unwrap();
            let repair = state
                .repair
                .as_ref()
                .filter(|r| r.id == id)
                .ok_or_else(|| err("consent"))?;
            check_retry(&state, &repair.config)?;
            let ticket = reserve(&mut state)?;
            (ticket, state.repair.take().unwrap())
        };
        let reporter = Reporter {
            id: ticket.id,
            started: Instant::now(),
            emit,
        };
        reporter.report(Stage::Prepare, 0.0, false);
        let preview = self.preview(
            ticket,
            repair.config,
            repair.selection,
            repair.input,
            Some(&repair.reason),
        )?;
        reporter.report(Stage::Prepare, 5.0, false);
        Ok(preview)
    }

    fn approve(&self, approval: &Approval) -> Result<(Frozen, CancellationToken)> {
        let mut state = self.state.lock().unwrap();
        if state.active.is_some() {
            return Err(err("network"));
        }
        let f = state.pending.as_ref().ok_or_else(|| err("consent"))?;
        let p = &f.preview;
        if p.id != approval.id
            || p.body.hash != approval.hash
            || p.revision != approval.revision
            || p.revision != state.revision
            || f.config != approval.config
            || f.selection != approval.selection
        {
            return Err(err("consent"));
        }
        check_retry(&state, &f.config)?;
        let frozen = state.pending.take().unwrap();
        let cancel = CancellationToken::new();
        state.active = Some((frozen.preview.id, cancel.clone()));
        Ok((frozen, cancel))
    }

    pub async fn send(
        &self,
        approval: Approval,
        llm: &Llm,
        store: &Store,
        emit: &(dyn Fn(Progress) + Send + Sync),
    ) -> Result<Value> {
        let (f, cancel) = self.approve(&approval)?;
        let p = &f.preview;
        let progress = Reporter {
            id: p.id,
            started: Instant::now(),
            emit,
        };
        let generated = async {
            let key = llm.key(&f.config.provider).map_err(StreamError::Provider)?;
            let mut secrets = llm.storage_secrets();
            secrets.push(key.to_string());
            let report = generate(
                &f.config,
                &p.body,
                &f.input.request,
                &f.input.accounts,
                &secrets,
                &key,
                &cancel,
                &progress,
            )
            .await?;
            let normalized = report.verdict.map_err(StreamError::Invalid)?;
            Ok::<_, StreamError>((normalized, report.usage, secrets))
        }
        .await;
        let mut state = self.state.lock().unwrap();
        if state.active.as_ref().is_none_or(|(id, _)| *id != p.id) || state.revision != p.revision {
            return Err(err("cancelled"));
        }
        state.active = None;
        if cancel.is_cancelled() {
            return Err(err("cancelled"));
        }

        match generated {
            Ok((normalized, usage, secrets)) => {
                let saved = Saved::new(
                    f.config,
                    f.input.replays,
                    &p.body,
                    hash(&f.input.request.compact),
                    normalized,
                    usage,
                );
                let failed = store.save(&saved, &f.input.accounts, &secrets).is_err();
                let anchor_teams = anchor_teams(&saved.replays);
                progress.report(Stage::Validating, 100.0, false);
                Ok(
                    json!({"id":p.saved_id,"contract":saved.contract(),"input":f.input.request.data,
                    "report":saved.report,"repairs":saved.repairs,"strength_replays":saved.strength_replays,"usage":saved.usage,"aliases":f.input.aliases,"anchor_teams":anchor_teams,
                    "replay_hashes":saved.replays.iter().map(|r| &r.replay_hash).collect::<Vec<_>>(),
                    "created_at":saved.created_at,"config":saved.config,"save_failed":failed}),
                )
            }
            Err(StreamError::Invalid(reason)) if !f.repair => {
                let key = reason.key();
                state.repair = Some(Repair {
                    id: p.id,
                    config: f.config,
                    selection: f.selection,
                    input: f.input,
                    reason,
                });
                Err(key)
            }
            Err(StreamError::RateLimited(wait)) => {
                let now = Instant::now();
                state.retry_at.insert(
                    f.config.provider.id().into(),
                    now.checked_add(wait)
                        .unwrap_or_else(|| now + std::time::Duration::from_secs(31_536_000)),
                );
                Err(err("rate_limit"))
            }
            Err(error) => Err(error.key()),
        }
    }
}

pub fn anchor_teams(replays: &[Replay]) -> BTreeMap<String, Team> {
    replays
        .iter()
        .enumerate()
        .map(|(i, r)| (format!("M{}", i + 1), r.anchor_team))
        .collect()
}

fn check_retry(state: &State, config: &Config) -> Result<()> {
    if state
        .retry_at
        .get(config.provider.id())
        .is_some_and(|&time| time > Instant::now())
    {
        Err(err("rate_limit"))
    } else {
        Ok(())
    }
}

pub struct Generated {
    pub verdict: std::result::Result<validate::Validated, Failure>,
    pub usage: Value,
    #[cfg_attr(not(feature = "coach-eval"), allow(dead_code))]
    pub longest_gap: std::time::Duration,
}

pub async fn generate(
    config: &Config,
    body: &Body,
    request: &Request,
    accounts: &[String],
    secrets: &[String],
    key: &str,
    cancel: &CancellationToken,
    progress: &Reporter<'_>,
) -> std::result::Result<Generated, StreamError> {
    privacy::privacy(&request.compact, accounts, secrets).map_err(StreamError::Provider)?;
    privacy::privacy(&body.body, accounts, secrets).map_err(StreamError::Provider)?;
    progress.report(Stage::Waiting, 5.0, false);
    let reply = transport::send(config, &body.body, key, cancel, progress).await?;
    if cancel.is_cancelled() {
        return Err(StreamError::Provider(err("cancelled")));
    }
    progress.report(Stage::Validating, 92.0, false);
    let verdict = validate::response(&request.data, &reply.text, reply.bytes, accounts, secrets);
    if cancel.is_cancelled() {
        return Err(StreamError::Provider(err("cancelled")));
    }
    if verdict.is_ok() {
        progress.report(Stage::Validating, 98.0, false);
    }
    Ok(Generated {
        verdict,
        usage: reply.usage,
        longest_gap: reply.longest_gap,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coach::{
        dto::Team,
        tests::{config, en_request},
    };
    use crate::llm::Provider;

    fn input() -> Input {
        let replays = [1, 2, 3]
            .into_iter()
            .map(|i| Replay {
                replay_hash: format!("{i:064x}"),
                anchor_team: Team::Blue,
            })
            .collect();
        Input {
            request: en_request(),
            accounts: vec![],
            replays,
            aliases: BTreeMap::new(),
        }
    }

    #[test]
    fn approval_is_bound_to_body_and_revision_and_consumed_once() {
        let coach = Coach::default();
        let config = config(Provider::Openai);
        let first = coach.begin().unwrap();
        let old = coach
            .preview(first, config.clone(), vec![], input(), None)
            .unwrap();
        coach.invalidate();
        let approved = coach.begin().unwrap();
        let now = coach
            .preview(approved, config.clone(), vec![], input(), None)
            .unwrap();
        let mut approval = Approval {
            id: now.id,
            hash: now.body.hash,
            revision: old.revision,
            config,
            selection: vec![],
        };
        assert!(matches!(coach.approve(&approval),Err(e) if e == err("consent")));
        approval.revision = now.revision;
        let sha = std::mem::replace(&mut approval.hash, "unapproved body".into());
        assert!(matches!(coach.approve(&approval),Err(e) if e == err("consent")));
        approval.hash = sha;
        let (_, cancel) = coach.approve(&approval).unwrap();
        assert!(coach.approve(&approval).is_err());
        coach.cancel(now.id);
        assert!(cancel.is_cancelled());
        coach.invalidate();
        assert!(coach.approve(&approval).is_err());
    }

    /// TA-6 phase 2: the effort and the detail level are part of the frozen config, so an approval that names other
    /// ones (a change after the confirm dialog) is refused, and the right one is accepted.
    #[test]
    fn approval_is_bound_to_the_chosen_effort_and_detail() {
        use crate::llm::{Detail, Effort};
        let coach = Coach::default();
        let config = crate::llm::Config {
            effort: Some(Effort::High),
            detail: Some(Detail::Detailed),
            ..config(Provider::Anthropic)
        };
        let ticket = coach.begin().unwrap();
        let now = coach
            .preview(ticket, config.clone(), vec![], input(), None)
            .unwrap();
        assert_eq!(now.body.summary.effort, Some(Effort::High));
        assert_eq!(now.body.summary.detail, Some(Detail::Detailed));
        let approval = |config: crate::llm::Config| Approval {
            id: now.id,
            hash: now.body.hash.clone(),
            revision: now.revision,
            config,
            selection: vec![],
        };
        for changed in [
            crate::llm::Config { effort: Some(Effort::Low), ..config.clone() },
            crate::llm::Config { effort: None, ..config.clone() },
            crate::llm::Config { detail: Some(Detail::Simple), ..config.clone() },
            crate::llm::Config { detail: None, ..config.clone() },
        ] {
            assert!(matches!(coach.approve(&approval(changed)),Err(e) if e == err("consent")));
        }
        assert!(coach.approve(&approval(config)).is_ok());
    }

    #[test]
    fn preview_scans_the_full_body_and_repair_needs_fresh_approval() {
        let coach = Coach::default();
        let mut c = config(Provider::Anthropic);
        let mut selected = input();
        selected
            .accounts
            .push("affacebb-cafe-dead-beef-aaaaabcdefaa".into());
        c.model = "model-affacebb".into();
        let ticket = coach.begin().unwrap();
        let verdict = coach.preview(ticket, c.clone(), vec![], selected, None);
        assert!(matches!(verdict,Err(e) if e == err("privacy")));
        c = config(Provider::Anthropic);
        let original = coach
            .preview(ticket, c.clone(), vec![], input(), None)
            .unwrap();
        coach.state.lock().unwrap().repair = Some(Repair {
            id: ticket.id,
            config: c.clone(),
            selection: vec![],
            input: input(),
            reason: Failure::new("json", ""),
        });
        let repair = coach.repair(ticket.id, &|_| {}).unwrap();
        assert_ne!(repair.body.hash, original.body.hash);
        assert!(coach.repair(ticket.id, &|_| {}).is_err());
        let wrong = Approval {
            id: repair.id,
            hash: original.body.hash,
            revision: repair.revision,
            config: c,
            selection: vec![],
        };
        assert!(matches!(coach.approve(&wrong),Err(e) if e == err("consent")));
    }
}
