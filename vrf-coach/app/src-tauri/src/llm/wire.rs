//! Three distinct wire formats; a single attempt, fixed HTTPS hosts and no redirects.
use super::{err, privacy, Config, Provider, Result};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime},
};
use tokio_util::sync::CancellationToken;
pub const CONNECTION_LIMIT: usize = 256;

pub fn price_checked_on() -> String {
    let settings: Value =
        serde_json::from_str(include_str!("../../../../llm/providers.json")).unwrap();
    settings["checked_on"].as_str().unwrap().to_owned()
}

pub fn connection_body(c: &Config) -> String {
    let schema = json!({"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false});
    let prompt = "Return JSON only: {\"ok\":true}. This is a connection test with no game data.";
    let limit = CONNECTION_LIMIT;
    let v = match c.provider {
        Provider::Anthropic => json!({
            "model":c.model,"max_tokens":limit,"stream":true,"system":prompt,
            "messages":[{"role":"user","content":"{}"}],
            "output_config":{"format":{"type":"json_schema","schema":schema}}
        }),
        Provider::Openai => json!({
            "model":c.model,"max_output_tokens":limit,"stream":true,"store":false,
            "reasoning":{"effort":"low"},"instructions":prompt,"input":[{"role":"user","content":"{}"}],
            "text":{"format":{"type":"json_schema","name":"demo_coach_connection","strict":true,"schema":schema}}
        }),
        Provider::Deepseek => json!({
            "model":c.model,"max_tokens":limit,"stream":true,"stream_options":{"include_usage":true},
            "messages":[{"role":"system","content":format!("{prompt}\nRequired JSON schema: {schema}")},{"role":"user","content":"{}"}],
            "response_format":{"type":"json_object"},"thinking":{"type":"disabled"}
        }),
    };
    v.to_string()
}
pub struct Response {
    pub text: String,
    pub usage: Value,
}
pub(crate) fn status(code: u16) -> String {
    err(match code {
        401 | 403 => "auth",
        402 => "quota",
        429 => "rate_limit",
        400 | 404 | 422 => "model_config",
        _ => "network",
    })
}
pub fn client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .https_only(true)
        .retry(reqwest::retry::never())
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|_| err("network"))
}
pub async fn send_connection(
    c: &Config,
    body: &str,
    key: &str,
    cancel: &CancellationToken,
    retry_after: &AtomicU64,
) -> Result<Response> {
    let client = client()?;
    let request = request(&client, c, body, key);
    transport_observed(
        request,
        c.provider.clone(),
        cancel,
        Duration::from_secs(60),
        Duration::from_secs(180),
        retry_after,
    )
    .await
}
fn request(client: &reqwest::Client, c: &Config, body: &str, key: &str) -> reqwest::RequestBuilder {
    let mut request = client
        .post(c.provider.endpoint())
        .header("Content-Type", "application/json")
        .header("Accept", "text/event-stream")
        .body(body.to_owned());
    if c.provider == Provider::Anthropic {
        request = request.header("x-api-key", key).header(
            "anthropic-version",
            c.provider.config()["api_version"].as_str().unwrap(),
        );
    } else {
        request = request.bearer_auth(key);
    }
    request
}
#[cfg(test)]
async fn transport(
    request: reqwest::RequestBuilder,
    provider: Provider,
    cancel: &CancellationToken,
    idle: Duration,
    total: Duration,
) -> Result<Response> {
    transport_observed(request, provider, cancel, idle, total, &AtomicU64::new(0)).await
}
async fn transport_observed(
    request: reqwest::RequestBuilder,
    provider: Provider,
    cancel: &CancellationToken,
    idle: Duration,
    total: Duration,
    retry_after: &AtomicU64,
) -> Result<Response> {
    tokio::select! {
        biased;
        _=cancel.cancelled()=>Err(err("cancelled")),
        r=tokio::time::timeout(total,async{
            let response=tokio::time::timeout(idle,request.send()).await.map_err(|_|err("network"))?.map_err(|_|err("network"))?;
            if !response.status().is_success(){
                if response.status().as_u16()==429 {
                    let wait=response.headers().get("retry-after").and_then(|v|v.to_str().ok()).and_then(|v|v.parse::<u64>().ok().or_else(||httpdate::parse_http_date(v).ok().map(|date|date.duration_since(SystemTime::now()).unwrap_or_default().as_secs().saturating_add(1)))).unwrap_or(60);
                    retry_after.store(wait.max(1),Ordering::Relaxed);
                }
                return Err(status(response.status().as_u16()))
            }
            let content_type=response.headers().get("content-type").and_then(|v|v.to_str().ok()).unwrap_or("");
            if !content_type.starts_with("text/event-stream"){return Err(err("invalid_output"))}
            if response.content_length().is_some_and(|n|n>2*1024*1024){return Err(err("invalid_output"))}
            let mut stream=response.bytes_stream();let mut parser=Sse::new(provider);
            loop {
                let next=tokio::time::timeout(idle,stream.next()).await.map_err(|_|err("network"))?;
                match next {Some(chunk)=>parser.push(&chunk.map_err(|_|err("network"))?)?,None=>break}
            }
            parser.finish()
        })=>r.map_err(|_|err("network"))?
    }
}
// Bytes stay buffered until a complete line, so fragmented UTF-8 never gets lossy-decoded.
pub struct Sse {
    provider: Provider,
    pending: Vec<u8>,
    data: Vec<String>,
    text: String,
    usage: Value,
    total: usize,
    terminal: bool,
    done: bool,
}
impl Sse {
    pub fn new(provider: Provider) -> Self {
        Self {
            provider,
            pending: vec![],
            data: vec![],
            text: String::new(),
            usage: json!({}),
            total: 0,
            terminal: false,
            done: false,
        }
    }
    pub fn push(&mut self, chunk: &[u8]) -> Result<()> {
        self.total += chunk.len();
        if self.total > 2 * 1024 * 1024 {
            return Err(err("invalid_output"));
        }
        self.pending.extend_from_slice(chunk);
        while let Some(i) = self.pending.iter().position(|b| *b == b'\n') {
            let bytes: Vec<_> = self.pending.drain(..=i).collect();
            let line = std::str::from_utf8(&bytes)
                .map_err(|_| err("invalid_output"))?
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            if line.is_empty() {
                self.dispatch()?
            } else if let Some(d) = line.strip_prefix("data:") {
                self.data.push(d.strip_prefix(' ').unwrap_or(d).into())
            }
        }
        Ok(())
    }
    fn append(&mut self, s: &str) -> Result<()> {
        if self.terminal || self.text.len() + s.len() > privacy::MAX_OUTPUT {
            return Err(err("invalid_output"));
        }
        self.text.push_str(s);
        Ok(())
    }
    fn usage(&mut self, v: &Value) {
        for k in [
            "input_tokens",
            "output_tokens",
            "total_tokens",
            "prompt_tokens",
            "completion_tokens",
        ] {
            if let Some(n) = v[k].as_u64() {
                self.usage[k] = json!(n)
            }
        }
    }
    fn dispatch(&mut self) -> Result<()> {
        if self.data.is_empty() {
            return Ok(());
        }
        let data = self.data.join("\n");
        self.data.clear();
        if data == "[DONE]" {
            if self.provider != Provider::Deepseek || !self.terminal || self.done {
                return Err(err("invalid_output"));
            }
            self.done = true;
            return Ok(());
        }
        if self.done {
            return Err(err("invalid_output"));
        }
        let v = privacy::parse(&data)?;
        if !v["error"].is_null() || v["type"] == "error" {
            return Err(err("network"));
        }
        match self.provider {
            Provider::Anthropic => match v["type"].as_str().unwrap_or("") {
                "message_start" => self.usage(&v["message"]["usage"]),
                "content_block_start" => match v["content_block"]["type"].as_str().unwrap_or("") {
                    "text" => {
                        if let Some(s) = v["content_block"]["text"].as_str() {
                            self.append(s)?
                        }
                    }
                    "thinking" | "redacted_thinking" => (),
                    _ => return Err(err("refused")),
                },
                "content_block_delta" => match v["delta"]["type"].as_str().unwrap_or("") {
                    "text_delta" => self.append(
                        v["delta"]["text"]
                            .as_str()
                            .ok_or_else(|| err("invalid_output"))?,
                    )?,
                    "thinking_delta" | "signature_delta" => (),
                    _ => return Err(err("refused")),
                },
                "message_delta" => {
                    self.usage(&v["usage"]);
                    if let Some(reason) = v["delta"]["stop_reason"].as_str() {
                        if reason != "end_turn" || !v["delta"]["stop_details"].is_null() {
                            return Err(err("refused"));
                        }
                        self.terminal = true
                    }
                }
                "message_stop" => {
                    if !self.terminal {
                        return Err(err("invalid_output"));
                    }
                    self.done = true
                }
                "ping" | "content_block_stop" => (),
                _ => return Err(err("invalid_output")),
            },
            Provider::Openai => match v["type"].as_str().unwrap_or("") {
                "response.output_text.delta" => {
                    self.append(v["delta"].as_str().ok_or_else(|| err("invalid_output"))?)?
                }
                "response.refusal.delta"
                | "response.refusal.done"
                | "response.failed"
                | "response.incomplete" => return Err(err("refused")),
                "response.output_item.added" | "response.output_item.done" => {
                    if !matches!(v["item"]["type"].as_str(), Some("message" | "reasoning")) {
                        return Err(err("refused"));
                    }
                }
                "response.content_part.added" | "response.content_part.done" => {
                    if v["part"]["type"] != "output_text" {
                        return Err(err("refused"));
                    }
                }
                "response.completed" => {
                    let r = &v["response"];
                    if r["status"] != "completed"
                        || !r["error"].is_null()
                        || !r["incomplete_details"].is_null()
                    {
                        return Err(err("refused"));
                    }
                    for item in r["output"]
                        .as_array()
                        .ok_or_else(|| err("invalid_output"))?
                    {
                        match item["type"].as_str() {
                            Some("reasoning") => (),
                            Some("message") => {
                                for part in item["content"]
                                    .as_array()
                                    .ok_or_else(|| err("invalid_output"))?
                                {
                                    if part["type"] != "output_text" {
                                        return Err(err("refused"));
                                    }
                                }
                            }
                            _ => return Err(err("refused")),
                        }
                    }
                    self.usage(&r["usage"]);
                    self.terminal = true;
                    self.done = true;
                }
                "response.created" | "response.in_progress" | "response.output_text.done" => (),
                kind if kind.starts_with("response.reasoning") => (),
                _ => return Err(err("invalid_output")),
            },
            Provider::Deepseek => {
                self.usage(&v["usage"]);
                for choice in v["choices"]
                    .as_array()
                    .ok_or_else(|| err("invalid_output"))?
                {
                    if choice["index"].as_u64().unwrap_or(0) != 0 {
                        return Err(err("invalid_output"));
                    }
                    let delta = &choice["delta"];
                    if !delta["tool_calls"].is_null()
                        || !delta["function_call"].is_null()
                        || !delta["refusal"].is_null()
                    {
                        return Err(err("refused"));
                    }
                    if let Some(s) = delta["content"].as_str() {
                        self.append(s)?
                    }
                    if let Some(reason) = choice["finish_reason"].as_str() {
                        if reason != "stop" {
                            return Err(err("refused"));
                        }
                        self.terminal = true;
                    }
                }
            }
        }
        Ok(())
    }
    pub fn finish(self) -> Result<Response> {
        if !self.pending.is_empty()
            || !self.data.is_empty()
            || !self.terminal
            || !self.done
            || self.text.trim().is_empty()
        {
            return Err(err("invalid_output"));
        }
        Ok(Response {
            text: self.text,
            usage: self.usage,
        })
    }

    // 2.0 permits a blank final text through to its JSON validation step.
    pub(crate) fn coach_response(self) -> Result<Response> {
        if !self.pending.is_empty() || !self.data.is_empty() || !self.terminal || !self.done {
            return Err(err("network"));
        }
        Ok(Response {
            text: self.text,
            usage: self.usage,
        })
    }

    pub(crate) fn coach_text_bytes(&self) -> usize {
        self.text.len()
    }

    pub(crate) fn coach_event(&mut self, data: String) -> Result<()> {
        self.data.push(data);
        self.dispatch()
    }

    pub(crate) fn coach_done(&self) -> bool {
        self.done
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        task::JoinHandle,
        time::timeout,
    };
    // Bounds for the mock servers: a client that fails before it connects or finishes sending (the cancellation and
    // timeout cases) must not leave the test awaiting an `accept`, a `read` or the server task forever.
    const ACCEPT: Duration = Duration::from_secs(2);
    const READ: Duration = Duration::from_secs(2);
    const JOIN: Duration = Duration::from_secs(5);
    /// A one-shot mock: `None` when no client connected within `ACCEPT`, else the request bytes it read.
    async fn server(
        code: u16,
        payload: String,
        delay: Duration,
    ) -> (String, JoinHandle<Option<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mock", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut socket, _) = timeout(ACCEPT, listener.accept()).await.ok()?.ok()?;
            let mut bytes = vec![];
            let mut buffer = [0u8; 4096];
            loop {
                let n = match timeout(READ, socket.read(&mut buffer)).await {
                    Ok(Ok(n)) if n > 0 => n,
                    _ => break,
                };
                bytes.extend_from_slice(&buffer[..n]);
                if let Some(i) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let h = String::from_utf8_lossy(&bytes[..i]).to_lowercase();
                    let len = h
                        .lines()
                        .find_map(|s| s.strip_prefix("content-length: "))
                        .and_then(|s| s.parse::<usize>().ok())
                        .unwrap_or(0);
                    if bytes.len() >= i + 4 + len {
                        break;
                    }
                }
            }
            tokio::time::sleep(delay).await;
            let header=format!("HTTP/1.1 {code} Mock\r\nContent-Type: text/event-stream\r\nLocation: http://127.0.0.1:1/forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",payload.len());
            let _ = socket.write_all(header.as_bytes()).await;
            let _ = socket.write_all(payload.as_bytes()).await;
            Some(String::from_utf8(bytes).unwrap())
        });
        (url, task)
    }
    /// Awaits a mock server task for at most `JOIN`; on expiry aborts it and fails naming the provider and case.
    async fn finish<T>(mut task: JoinHandle<T>, case: &str) -> T {
        match timeout(JOIN, &mut task).await {
            Ok(done) => done.unwrap_or_else(|e| panic!("{case}: mock server task failed: {e}")),
            Err(_) => {
                task.abort();
                panic!("{case}: mock server still running after {JOIN:?}")
            }
        }
    }
    /// The server of a request that reached it.
    async fn received(task: JoinHandle<Option<String>>, case: &str) -> String {
        finish(task, case)
            .await
            .unwrap_or_else(|| panic!("{case}: no client connected within {ACCEPT:?}"))
    }
    fn mock_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap()
    }
    fn mock_request(
        client: &reqwest::Client,
        url: &str,
        p: &Provider,
        body: String,
    ) -> reqwest::RequestBuilder {
        let c = Config {
            provider: p.clone(),
            model: p.config()["model"].as_str().unwrap().into(),
            language: "en".into(),
            effort: None,
            detail: None,
        };
        let mut req = super::request(client, &c, &body, "synthetic-canary-key")
            .build()
            .unwrap();
        assert_eq!(req.url().as_str(), p.endpoint());
        *req.url_mut() = url.parse().unwrap();
        reqwest::RequestBuilder::from_parts(client.clone(), req)
    }
    #[tokio::test]
    async fn all_three_mock_http_headers_status_redirect_no_retries() {
        for p in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
            let c = Config {
                provider: p.clone(),
                model: p.config()["model"].as_str().unwrap().into(),
                language: "en".into(),
                effort: None,
                detail: None,
            };
            let raw = connection_body(&c);
            for code in [401, 403, 402, 429, 500, 503, 307] {
                let (url, task) = server(
                    code,
                    "private raw error: synthetic-canary-key".into(),
                    Duration::ZERO,
                )
                .await;
                let result = transport(
                    mock_request(&mock_client(), &url, &p, raw.clone()),
                    p.clone(),
                    &CancellationToken::new(),
                    Duration::from_secs(1),
                    Duration::from_secs(1),
                )
                .await;
                assert_eq!(result.err().unwrap(), status(code));
                let received = received(task, &format!("{p:?} status {code}")).await;
                let header = received.split("\r\n\r\n").next().unwrap().to_lowercase();
                if p == Provider::Anthropic {
                    assert!(header.contains("x-api-key: synthetic-canary-key"));
                    assert!(header.contains("anthropic-version: 2026-10-21"));
                } else {
                    assert!(header.contains("authorization: bearer synthetic-canary-key"));
                }
                assert!(!received
                    .split("\r\n\r\n")
                    .nth(1)
                    .unwrap()
                    .contains("synthetic-canary-key"));
            }
            let stream = super::super::tests::success(p.clone(), "{\"ok\":true}");
            let (url, task) = server(200, stream, Duration::ZERO).await;
            let r = transport(
                mock_request(&mock_client(), &url, &p, raw.clone()),
                p.clone(),
                &CancellationToken::new(),
                Duration::from_secs(1),
                Duration::from_secs(1),
            )
            .await
            .unwrap();
            assert_eq!(privacy::parse(&r.text).unwrap(), json!({"ok":true}));
            received(task, &format!("{p:?} success")).await;
            let (url, task) = server(
                200,
                "data: {\"error\":{\"message\":\"synthetic-canary-key\"}}\n\n".into(),
                Duration::ZERO,
            )
            .await;
            assert!(transport(
                mock_request(&mock_client(), &url, &p, raw.clone()),
                p.clone(),
                &CancellationToken::new(),
                Duration::from_secs(1),
                Duration::from_secs(1)
            )
            .await
            .is_err());
            received(task, &format!("{p:?} stream error")).await;
            let token = CancellationToken::new();
            let (url, task) = server(200, "".into(), Duration::from_millis(100)).await;
            let t = token.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(10)).await;
                t.cancel()
            });
            assert!(transport(
                mock_request(&mock_client(), &url, &p, raw.clone()),
                p.clone(),
                &token,
                Duration::from_secs(1),
                Duration::from_secs(1)
            )
            .await
            .is_err());
            // The client may give up before it connects: the server then ends at ACCEPT, not never.
            finish(task, &format!("{p:?} cancelled")).await;
            let (url, task) = server(200, "".into(), Duration::from_millis(50)).await;
            assert!(transport(
                mock_request(&mock_client(), &url, &p, raw.clone()),
                p.clone(),
                &CancellationToken::new(),
                Duration::from_secs(1),
                Duration::from_millis(5)
            )
            .await
            .is_err());
            finish(task, &format!("{p:?} total timeout")).await;
        }
        assert!(client()
            .unwrap()
            .get("http://127.0.0.1:1/no-tls")
            .send()
            .await
            .is_err());
    }
    #[tokio::test]
    async fn idle_timeout_after_successful_headers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/idle", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut s, _) = timeout(ACCEPT, listener.accept())
                .await
                .expect("idle: no client connected")
                .unwrap();
            let mut buf = [0; 4096];
            let read = timeout(READ, s.read(&mut buf))
                .await
                .expect("idle: no request")
                .unwrap();
            assert!(read > 0);
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            tokio::time::sleep(Duration::from_millis(500)).await;
        });
        assert!(transport(
            mock_client().post(url),
            Provider::Openai,
            &CancellationToken::new(),
            Duration::from_millis(100),
            Duration::from_secs(2)
        )
        .await
        .is_err());
        finish(task, "Openai idle timeout").await;
    }
    /// A client that never connects (a transport that fails before the request) ends the mock at ACCEPT and the join
    /// stays bounded; an unbounded `accept` would leave this test waiting forever.
    #[tokio::test]
    async fn mock_server_without_a_client_is_bounded() {
        let started = std::time::Instant::now();
        let (_url, task) = server(200, "".into(), Duration::ZERO).await;
        assert_eq!(finish(task, "never contacted").await, None);
        assert!(started.elapsed() < JOIN, "{:?}", started.elapsed());
    }
}
