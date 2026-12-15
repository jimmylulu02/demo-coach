//! Bounded SSE transport, progress and timers for contract 2.0.
use super::{string, validate::Failure, wire::expected_bytes};
use crate::llm::{self, err, privacy, wire::Sse, Config, Provider};
use futures_util::StreamExt;
use serde::Serialize;
use serde_json::{json, Value};
use std::time::{Duration, Instant, SystemTime};
use tokio_util::sync::CancellationToken;

pub const CONNECT: Duration = Duration::from_secs(15);
pub const IDLE: Duration = Duration::from_secs(60);
pub const TOTAL: Duration = Duration::from_secs(300);
pub(super) const MAX_TRANSPORT: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Prepare,
    Waiting,
    Generating,
    Validating,
}

#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub id: u64,
    pub stage: Stage,
    pub pct: f64,
    pub elapsed_ms: u64,
    pub thinking: bool,
}

pub struct Reporter<'a> {
    pub id: u64,
    pub started: Instant,
    pub emit: &'a (dyn Fn(Progress) + Send + Sync),
}

impl Reporter<'_> {
    pub fn report(&self, stage: Stage, pct: f64, thinking: bool) {
        (self.emit)(Progress {
            id: self.id,
            stage,
            pct,
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            thinking,
        });
    }
}

#[derive(Debug)]
pub enum StreamError {
    Provider(String),
    Invalid(Failure),
    RateLimited(Duration),
}

impl StreamError {
    pub fn key(&self) -> String {
        match self {
            Self::Provider(key) => key.clone(),
            Self::Invalid(failure) => failure.key(),
            Self::RateLimited(_) => err("rate_limit"),
        }
    }
}

fn network() -> StreamError {
    StreamError::Provider(err("network"))
}

pub struct Reply {
    pub text: String,
    pub usage: Value,
    pub bytes: usize,
    pub longest_gap: Duration,
}

pub async fn send(
    c: &Config,
    body: &str,
    key: &str,
    cancel: &CancellationToken,
    progress: &Reporter<'_>,
) -> Result<Reply, StreamError> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .retry(reqwest::retry::never())
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT)
        .build()
        .map_err(|_| network())?;
    let settings = c.provider.config();
    let request = client
        .post(c.provider.endpoint())
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .body(body.to_owned());
    let request = if c.provider == Provider::Anthropic {
        request
            .header("x-api-key", key)
            .header("anthropic-version", string(&settings["api_version"]))
    } else {
        request.bearer_auth(key)
    };
    receive(request, c, cancel, progress, IDLE, TOTAL).await
}

async fn receive(
    request: reqwest::RequestBuilder,
    c: &Config,
    cancel: &CancellationToken,
    progress: &Reporter<'_>,
    idle: Duration,
    total: Duration,
) -> Result<Reply, StreamError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(StreamError::Provider(err("cancelled"))),
        result = tokio::time::timeout(total, async {
            let mut ticker = tokio::time::interval(Duration::from_millis(250));
            let mut response = std::pin::pin!(tokio::time::timeout(idle, request.send()));
            let response = loop {
                tokio::select! {
                    result = &mut response => break result.map_err(|_| network())?.map_err(|_| network())?,
                    _ = ticker.tick() => progress.report(Stage::Waiting, waiting(progress.started.elapsed()), false)
                }
            };
            if !response.status().is_success() {
                let status = response.status().as_u16();
                if status == 429 {
                    let retry = response.headers().get("retry-after").and_then(|v| v.to_str().ok())
                        .and_then(|v| v.parse::<u64>().ok().or_else(|| {
                            httpdate::parse_http_date(v).ok().map(|d| d.duration_since(SystemTime::now())
                                .unwrap_or_default().as_secs().saturating_add(1))
                        })).unwrap_or(60);
                    return Err(StreamError::RateLimited(Duration::from_secs(retry.max(1))));
                }
                return Err(StreamError::Provider(llm::wire::status(status)));
            }
            if !response.headers().get("content-type").and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.split(';').next() == Some("text/event-stream"))
            {
                return Err(network());
            }
            consume(response.bytes_stream(), c, progress, idle).await
        }) => result.map_err(|_| network())?
    }
}

async fn consume<T: AsRef<[u8]>, E>(
    stream: impl futures_util::Stream<Item = Result<T, E>>,
    c: &Config,
    progress: &Reporter<'_>,
    idle: Duration,
) -> Result<Reply, StreamError> {
    let mut stream = std::pin::pin!(stream);
    let mut ticker = tokio::time::interval(Duration::from_millis(250));
    let mut state = StreamState::new(c.provider.clone());
    let mut last = tokio::time::Instant::now();
    let mut longest = last.duration_since(last);
    let mut first = None;
    let mut pct = 5.0_f64;
    let expected = expected_bytes(c);
    loop {
        tokio::select! {
            biased;
            _ = tokio::time::sleep_until(last + idle) => return Err(network()),
            chunk = stream.next() => {
                let Some(chunk) = chunk else {
                    state.finish_frame()?;
                    break;
                };
                let chunk = chunk.map_err(|_| network())?;
                let seen = state.push(chunk.as_ref())?;
                if seen {
                    let now = tokio::time::Instant::now();
                    longest = longest.max(now.duration_since(last));
                    last = now;
                    first.get_or_insert(now);
                    pct = pct.max(generating(state.counted_bytes(), expected));
                    progress.report(Stage::Generating, pct, state.thinking());
                }
                if state.decoder.coach_done() { break; }
            }
            _ = ticker.tick() => match first {
                None => progress.report(Stage::Waiting, waiting(progress.started.elapsed()), false),
                Some(first) => {
                    if state.thinking() {
                        let elapsed = first.elapsed().as_secs_f64();
                        pct = pct.max(12.0 + 8.0 * elapsed / (elapsed + 12.0));
                    }
                    progress.report(Stage::Generating, pct, state.thinking());
                }
            }
        }
    }
    let response = state
        .decoder
        .coach_response()
        .map_err(StreamError::Provider)?;
    Ok(Reply {
        text: response.text,
        usage: state.usage.merge(response.usage),
        bytes: state.bytes,
        longest_gap: longest,
    })
}

fn waiting(elapsed: Duration) -> f64 {
    let s = elapsed.as_secs_f64();
    5.0 + 7.0 * s / (s + 10.0)
}

fn generating(bytes: usize, expected: usize) -> f64 {
    let x = bytes as f64 / expected.max(1) as f64;
    if x <= 0.9 {
        12.0 + 80.0 * x
    } else {
        (92.0 - 8.0 / (1.0 + 10.0 * (x - 0.9))).min(91.999)
    }
}

struct ReasoningUsage(Option<u64>);

impl ReasoningUsage {
    fn merge(self, mut usage: Value) -> Value {
        if let Some(tokens) = self.0 {
            usage["reasoning_tokens"] = json!(tokens);
        }
        usage
    }
}

struct StreamState {
    provider: Provider,
    decoder: Sse,
    usage: ReasoningUsage,
    line: Vec<u8>,
    data: Vec<String>,
    bytes: usize,
    reasoning_bytes: usize,
    after_cr: bool,
    fields: bool,
}

impl StreamState {
    fn new(provider: Provider) -> Self {
        Self {
            decoder: Sse::new(provider.clone()),
            provider,
            usage: ReasoningUsage(None),
            line: vec![],
            data: vec![],
            bytes: 0,
            reasoning_bytes: 0,
            after_cr: false,
            fields: false,
        }
    }

    fn counted_bytes(&self) -> usize {
        self.reasoning_bytes + self.decoder.coach_text_bytes()
    }

    fn thinking(&self) -> bool {
        self.provider != Provider::Deepseek && self.decoder.coach_text_bytes() == 0
    }

    fn push(&mut self, chunk: &[u8]) -> Result<bool, StreamError> {
        self.bytes += chunk.len();
        if self.bytes > MAX_TRANSPORT {
            return Err(StreamError::Invalid(Failure::new("too_large", "")));
        }
        let mut event = false;
        for &b in chunk {
            let after_cr = std::mem::replace(&mut self.after_cr, b == b'\r');
            match b {
                b'\r' => event |= self.line()?,
                b'\n' if !after_cr => event |= self.line()?,
                b'\n' => {}
                _ => self.line.push(b),
            }
        }
        Ok(event)
    }

    fn finish_frame(&mut self) -> Result<(), StreamError> {
        if !self.line.is_empty() || !self.data.is_empty() {
            return Err(network());
        }
        Ok(())
    }

    fn line(&mut self) -> Result<bool, StreamError> {
        let line = std::str::from_utf8(&self.line).map_err(|_| network())?;
        let event = if line.is_empty() {
            let seen = self.fields;
            self.fields = false;
            if !self.data.is_empty() {
                let data = self.data.join("\n");
                self.data.clear();
                self.event(data)?;
            }
            seen
        } else if line.starts_with(':') {
            true
        } else {
            self.fields = true;
            let (name, value) = line.split_once(':').unwrap_or((line, ""));
            if name == "data" {
                self.data
                    .push(value.strip_prefix(' ').unwrap_or(value).to_owned());
            }
            false
        };
        self.line.clear();
        Ok(event)
    }

    fn event(&mut self, data: String) -> Result<(), StreamError> {
        if data != "[DONE]" {
            let v = privacy::parse(&data).map_err(|_| network())?;
            self.observe(&v)?;
        }
        self.decoder.coach_event(data).map_err(|key| {
            if key == err("invalid_output") {
                network()
            } else {
                StreamError::Provider(key)
            }
        })
    }

    fn observe(&mut self, v: &Value) -> Result<(), StreamError> {
        let kind = string(&v["type"]);
        let mut incoming = 0;
        match self.provider {
            Provider::Anthropic => {
                incoming = match kind {
                    "content_block_start" => string(&v["content_block"]["text"]).len(),
                    "content_block_delta" => string(&v["delta"]["text"]).len(),
                    _ => 0,
                };
            }
            Provider::Openai => {
                if kind == "response.failed" {
                    return Err(StreamError::Provider(err(
                        match v["response"]["error"]["code"].as_str() {
                            Some("insufficient_quota") => "quota",
                            Some("invalid_prompt") => "model_config",
                            _ => "network",
                        },
                    )));
                }
                if kind == "response.output_text.delta" {
                    incoming = string(&v["delta"]).len();
                }
                if let Some(n) =
                    v["response"]["usage"]["output_tokens_details"]["reasoning_tokens"].as_u64()
                {
                    self.usage.0 = Some(n);
                }
            }
            Provider::Deepseek => {
                for choice in super::items(&v["choices"]) {
                    let delta = &choice["delta"];
                    self.reasoning_bytes += string(&delta["reasoning_content"]).len();
                    incoming += string(&delta["content"]).len();
                    if choice["finish_reason"] == "insufficient_system_resource" {
                        return Err(network());
                    }
                }
                if let Some(n) =
                    v["usage"]["completion_tokens_details"]["reasoning_tokens"].as_u64()
                {
                    self.usage.0 = Some(n);
                }
            }
        }
        if self.decoder.coach_text_bytes() + incoming > privacy::MAX_OUTPUT {
            return Err(StreamError::Invalid(Failure::new("too_large", "")));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coach::{
        tests::{config, zh_report},
        validate,
    };
    use futures_util::stream;
    use std::sync::Mutex;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    fn frame(value: Value) -> Vec<u8> {
        format!("data: {value}\n\n").into_bytes()
    }

    async fn read(
        provider: Provider,
        chunks: impl IntoIterator<Item = Vec<u8>>,
    ) -> Result<Reply, StreamError> {
        consume(
            stream::iter(chunks.into_iter().map(Ok::<_, ()>)),
            &config(provider),
            &Reporter {
                id: 1,
                started: Instant::now(),
                emit: &|_| {},
            },
            IDLE,
        )
        .await
    }

    fn assert_valid(input: &Value, expected: &str, reply: Reply) {
        assert_eq!(reply.text, expected);
        let validated = validate::response(input, &reply.text, reply.bytes, &[], &[]).unwrap();
        assert!(validated.repairs.is_empty());
    }

    #[tokio::test]
    async fn deepseek_small_deltas_can_exceed_two_mib() {
        fn chunk(delta: Value, finish_reason: Option<&str>) -> Vec<u8> {
            frame(json!({
                "id": "chatcmpl-test",
                "object": "chat.completion.chunk",
                "created": 1795200000,
                "model": "deepseek-flash",
                "system_fingerprint": "fp_test",
                "choices": [{
                    "index": 0, "delta": delta, "logprobs": null, "finish_reason": finish_reason
                }]
            }))
        }
        let (input, report) = zh_report();
        let reasoning = chunk(json!({"reasoning_content":" so"}), None);
        let characters = report.chars().collect::<Vec<_>>();
        let chunks = std::iter::repeat_n(reasoning, 15_000)
            .chain(characters.chunks(3).map(|part| {
                let content = part.iter().collect::<String>();
                chunk(json!({"content":content}), None)
            }))
            .chain([chunk(json!({}), Some("stop")), b"data: [DONE]\n\n".to_vec()]);
        let reply = read(Provider::Deepseek, chunks).await.unwrap();
        assert!(reply.bytes > 2 * 1024 * 1024);
        assert_valid(&input, &report, reply);
    }

    #[tokio::test]
    async fn anthropic_small_text_deltas_and_thinking_signature_are_valid() {
        let (input, mut report) = zh_report();
        // Pad with JSON whitespace to exercise a long stream with the same valid report.
        report.push_str(&" ".repeat(30_000 - report.len()));
        let text_start = [
            frame(json!({"type":"message_start","message":{"usage":{}}})),
            frame(json!({"type":"content_block_start","index":0,
                "content_block":{"type":"thinking","thinking":"","signature":""}})),
            frame(json!({"type":"content_block_delta","index":0,
                "delta":{"type":"thinking_delta","thinking":"Checking the facts."}})),
            frame(json!({"type":"content_block_delta","index":0,
                "delta":{"type":"signature_delta","signature":"synthetic-signature"}})),
            frame(json!({"type":"content_block_stop","index":0})),
            frame(json!({"type":"content_block_start","index":1,
                "content_block":{"type":"text","text":""}})),
        ];
        let characters = report.chars().collect::<Vec<_>>();
        let chunks = text_start
            .into_iter()
            .chain(characters.chunks(3).map(|part| {
                let text = part.iter().collect::<String>();
                frame(json!({"type":"content_block_delta","index":1,
                    "delta":{"type":"text_delta","text":text}}))
            }))
            .chain([
                frame(json!({"type":"content_block_stop","index":1})),
                frame(json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}})),
                frame(json!({"type":"message_stop"})),
            ]);
        assert_valid(
            &input,
            &report,
            read(Provider::Anthropic, chunks).await.unwrap(),
        );
    }

    #[tokio::test]
    async fn openai_responses_text_deltas_are_valid() {
        let (input, report) = zh_report();
        let characters = report.chars().collect::<Vec<_>>();
        let parts = characters.chunks(3);
        let sequence = parts.len();
        let chunks = parts
            .enumerate()
            .map(|(i, part)| {
                let delta = part.iter().collect::<String>();
                frame(
                    json!({"type":"response.output_text.delta","item_id":"msg_test",
                "sequence_number":i,"output_index":0,"content_index":0,"delta":delta}),
                )
            })
            .chain([frame(json!({
                "type":"response.completed","sequence_number":sequence,
                "response":{"status":"completed","output":[{"id":"msg_test","type":"message",
                    "content":[{"type":"output_text","text":report}]}]}
            }))]);
        assert_valid(
            &input,
            &report,
            read(Provider::Openai, chunks).await.unwrap(),
        );
    }

    #[tokio::test]
    async fn raw_stream_over_32_mib_is_rejected() {
        let mut comment = vec![b' '; 32 * 1024];
        comment[0] = b':';
        *comment.last_mut().unwrap() = b'\n';
        let chunks = std::iter::repeat_n(comment, 1024).chain([b":\n".to_vec()]);
        let reply = read(Provider::Deepseek, chunks).await;
        assert!(matches!(reply, Err(StreamError::Invalid(f)) if f.code == "too_large"));
    }

    #[tokio::test]
    async fn extracted_report_over_128_kib_is_rejected() {
        let chunks = [
            frame(json!({"type":"response.output_text.delta","delta":"x".repeat(128 * 1024)})),
            frame(json!({"type":"response.output_text.delta","delta":"x"})),
        ];
        let reply = read(Provider::Openai, chunks).await;
        assert!(matches!(reply, Err(StreamError::Invalid(f)) if f.code == "too_large"));
    }

    #[tokio::test]
    async fn deepseek_reasoning_counts_without_appearing_in_result() {
        let c = config(Provider::Deepseek);
        let private = "non-public reasoning".repeat(4_000);
        let a = frame(json!({"choices":[{"delta":{"reasoning_content":private}}]}));
        let b = frame(json!({"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}]}));
        let usage = frame(json!({"choices":[],"usage":{"completion_tokens":30020,
            "completion_tokens_details":{"reasoning_tokens":30000}}}));
        let chunks = [a, b, usage, b"data: [DONE]\n\n".to_vec()];
        let progress = Mutex::new(Vec::new());
        let emit = |p| progress.lock().unwrap().push(p);
        let r = consume(
            stream::iter(chunks.into_iter().map(Ok::<_, ()>)),
            &c,
            &Reporter {
                id: 2,
                started: Instant::now(),
                emit: &emit,
            },
            IDLE,
        )
        .await
        .unwrap();
        assert_eq!(r.text, "{}");
        assert_eq!(r.usage["reasoning_tokens"], 30_000);
        assert!(r.bytes > expected_bytes(&c));
        let progress = progress.lock().unwrap();
        assert!(progress
            .iter()
            .all(|p| p.stage == Stage::Generating && p.pct < 92.0 && !p.thinking));
        assert!(progress.first().unwrap().pct > 84.0);
        assert!(progress.windows(2).all(|p| p[0].pct <= p[1].pct));
    }

    #[tokio::test(start_paused = true)]
    async fn complete_events_and_pings_reset_idle_but_a_sixty_second_gap_stops() {
        let c = config(Provider::Anthropic);
        let clock = tokio::time::Instant::now();
        let emit = |_: Progress| {};
        let input = stream::unfold(0, |n| async move {
            let (delay, event) = match n {
                0 => (0, b"data: {\"type\":\"ping\"}\r\n\r\n".as_slice()),
                1 => (59, b": ping\r\n".as_slice()),
                2 => (30, b"data: unfinished".as_slice()),
                _ => (31, b"\n\n".as_slice()),
            };
            tokio::time::sleep(Duration::from_secs(delay)).await;
            Some((Ok::<_, ()>(event), n + 1))
        });
        let response = consume(
            input,
            &c,
            &Reporter {
                id: 1,
                started: Instant::now(),
                emit: &emit,
            },
            IDLE,
        )
        .await;
        assert!(matches!(response, Err(e) if e.key() == err("network")));
        assert_eq!(clock.elapsed(), Duration::from_secs(119));
    }

    async fn mock_request(
        status: u16,
        headers: &'static str,
        hold: bool,
    ) -> reqwest::RequestBuilder {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut connection, _) = listener.accept().await.unwrap();
            let mut header = [0u8; 4096];
            let _ = connection.read(&mut header).await;
            let response = format!("HTTP/1.1 {status} Mock\r\n{headers}\r\n");
            connection.write_all(response.as_bytes()).await.unwrap();
            if hold {
                let _ = connection.write_all(b": heartbeat\n\n").await;
                let _ = connection.read(&mut header).await;
            }
        });
        reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("http://{addr}"))
    }

    #[tokio::test]
    async fn request_error_mapping_cancel_and_total_limit() {
        let c = config(Provider::Openai);
        let cancel = CancellationToken::new();
        let emit = |_: Progress| {};
        let reporter = Reporter {
            id: 1,
            started: Instant::now(),
            emit: &emit,
        };
        for (code, expected) in [
            (401, "auth"),
            (403, "auth"),
            (402, "quota"),
            (400, "model_config"),
            (404, "model_config"),
            (429, "rate_limit"),
            (500, "network"),
        ] {
            let request =
                mock_request(code, "Content-Length: 0\r\nRetry-After: 12\r\n", false).await;
            let result = receive(request, &c, &cancel, &reporter, IDLE, TOTAL).await;
            let Err(error) = result else {
                panic!("accepted unsuccessful status");
            };
            assert_eq!(error.key(), err(expected));
            if let StreamError::RateLimited(wait) = error {
                assert_eq!(wait, Duration::from_secs(12));
            }
        }
        let request = mock_request(200, "Content-Type: text/event-stream\r\n", true).await;
        let cancel_copy = cancel.clone();
        let emit = move |p: Progress| {
            if p.stage == Stage::Generating {
                cancel_copy.cancel();
            }
        };
        let cancel_reporter = Reporter {
            id: 1,
            started: Instant::now(),
            emit: &emit,
        };
        let result = receive(request, &c, &cancel, &cancel_reporter, IDLE, TOTAL).await;
        assert!(matches!(result,Err(e) if e.key() == err("cancelled")));

        let request = mock_request(200, "Content-Type: text/event-stream\r\n", true).await;
        let result = receive(
            request,
            &c,
            &CancellationToken::new(),
            &reporter,
            IDLE,
            Duration::from_millis(30),
        )
        .await;
        assert!(matches!(result,Err(e) if e.key() == err("network")));
        assert_eq!(
            (CONNECT, IDLE, TOTAL),
            (
                Duration::from_secs(15),
                Duration::from_secs(60),
                Duration::from_secs(300)
            )
        );
    }

    #[test]
    fn terminal_errors_and_limits_precede_report_validation() {
        for (provider, event, code) in [
            (
                Provider::Anthropic,
                json!({"type":"message_delta","delta":{"stop_reason":"refusal"}}),
                "refused",
            ),
            (
                Provider::Openai,
                json!({"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}),
                "refused",
            ),
            (
                Provider::Openai,
                json!({"type":"response.failed","response":{"error":{"code":"invalid_prompt"}}}),
                "model_config",
            ),
            (
                Provider::Deepseek,
                json!({"choices":[{"delta":{},"finish_reason":"insufficient_system_resource"}]}),
                "network",
            ),
            (
                Provider::Deepseek,
                json!({"choices":[{"delta":{},"finish_reason":"length"}]}),
                "refused",
            ),
        ] {
            let mut s = StreamState::new(provider);
            assert_eq!(s.push(&frame(event)).unwrap_err().key(), err(code));
        }
        let mut s = StreamState::new(Provider::Deepseek);
        s.push(&frame(
            json!({"choices":[{"delta":{},"finish_reason":"stop"}]}),
        ))
        .unwrap();
        s.push(b"data: [DONE]\n\n").unwrap();
        let response = s.decoder.coach_response().unwrap();
        let fail = crate::coach::validate::response(&Value::Null, &response.text, 0, &[], &[])
            .unwrap_err();
        assert_eq!(fail.code, "json");
    }
}
