use super::*;

fn frame(v: Value) -> String {
    format!("data: {v}\n\n")
}
pub(super) fn success(provider: Provider, raw: &str) -> String {
    match provider {
        Provider::Anthropic => {
            frame(json!({"type":"message_start","message":{"usage":{"input_tokens":12}}}))
                + &frame(
                    json!({"type":"content_block_start","content_block":{"type":"text","text":""}}),
                )
                + &frame(
                    json!({"type":"content_block_delta","delta":{"type":"text_delta","text":raw}}),
                )
                + &frame(
                    json!({"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}),
                )
                + &frame(json!({"type":"message_stop"}))
        }
        Provider::Openai => {
            frame(json!({"type":"response.output_text.delta","delta":raw}))
                + &frame(
                    json!({"type":"response.completed","response":{"status":"completed","output":[{"type":"reasoning"},{"type":"message","content":[{"type":"output_text","text":raw}]}],"usage":{"input_tokens":12,"output_tokens":3}}}),
                )
        }
        Provider::Deepseek => {
            frame(
                json!({"choices":[{"index":0,"delta":{"content":raw,"reasoning_content":"ignored"},"finish_reason":null}]}),
            ) + &frame(json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}))
                + &frame(json!({"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}))
                + "data: [DONE]\n\n"
        }
    }
}
#[test]
fn sse_all_three_fragmented_utf8_terminal_errors_limits() {
    for provider in [Provider::Anthropic, Provider::Openai, Provider::Deepseek] {
        let output = json!({"text":"中文结构测试。"});
        let stream =
            ": keepalive\r\n\r\n".to_string() + &success(provider.clone(), &output.to_string());
        let mut parser = wire::Sse::new(provider.clone());
        for b in stream.as_bytes().chunks(1) {
            parser.push(b).unwrap()
        }
        let response = parser.finish().unwrap();
        assert_eq!(privacy::parse(&response.text).unwrap(), output);
        assert!(!response.text.contains("ignored"));
        assert!(response.usage.is_object());
        for raw in [" ", "{\"x\":1,\"x\":2}", "not json"] {
            let mut parser = wire::Sse::new(provider.clone());
            let result = parser
                .push(success(provider.clone(), raw).as_bytes())
                .and_then(|_| parser.finish());
            assert!(result.and_then(|r| privacy::parse(&r.text)).is_err())
        }
        let mut parser = wire::Sse::new(provider.clone());
        assert!(parser.push(&vec![b'x'; 2 * 1024 * 1024 + 1]).is_err());
        let mut parser = wire::Sse::new(provider.clone());
        assert!(parser
            .push(success(provider.clone(), &"x".repeat(privacy::MAX_OUTPUT + 1)).as_bytes())
            .is_err());
        let mut parser = wire::Sse::new(provider.clone());
        assert!(parser
            .push(frame(json!({"error":{"message":"canary-secret"}})).as_bytes())
            .is_err());
        let mut parser = wire::Sse::new(provider.clone());
        let cut = stream.len() - 10;
        parser.push(&stream.as_bytes()[..cut]).unwrap();
        assert!(parser.finish().is_err());
    }
    for (provider, event) in [
        (
            Provider::Anthropic,
            json!({"type":"message_delta","delta":{"stop_reason":"max_tokens"}}),
        ),
        (
            Provider::Anthropic,
            json!({"type":"content_block_start","content_block":{"type":"tool_use"}}),
        ),
        (
            Provider::Openai,
            json!({"type":"response.refusal.delta","delta":"refused"}),
        ),
        (
            Provider::Openai,
            json!({"type":"response.output_item.added","item":{"type":"function_call"}}),
        ),
        (
            Provider::Deepseek,
            json!({"choices":[{"delta":{},"finish_reason":"length"}]}),
        ),
    ] {
        assert!(wire::Sse::new(provider)
            .push(frame(event).as_bytes())
            .is_err())
    }
}

#[tokio::test]
async fn connection_checks_exact_approval_and_requires_a_key() {
    let llm = Llm::default();
    let cfg = Config {
        provider: Provider::Openai,
        model: "gpt-6.1-sol".into(),
        language: "en".into(),
        effort: None,
        detail: None,
    };
    let preview = llm.connection_preview(cfg.clone()).unwrap();
    assert_eq!(preview.hash, hash(&preview.body));
    assert_eq!(preview.bytes, preview.body.len());
    assert!(preview.estimated_usd.unwrap() > 0.0);
    assert_eq!(
        llm.connection_send(preview.id, "wrong-hash", preview.revision, cfg.clone())
            .await,
        Err(err("consent"))
    );
    assert_eq!(
        llm.connection_send(preview.id, &preview.hash, preview.revision, cfg.clone())
            .await,
        Err(err("missing_key"))
    );
    assert_eq!(
        llm.connection_send(preview.id, &preview.hash, preview.revision, cfg.clone())
            .await,
        Err(err("consent"))
    );
    let preview = llm.connection_preview(cfg.clone()).unwrap();
    llm.invalidate();
    assert_eq!(
        llm.connection_send(preview.id, &preview.hash, preview.revision, cfg)
            .await,
        Err(err("consent"))
    );
}

#[test]
fn keychain_failure_is_explicit() {
    let entry = key_entry(&Provider::Openai).unwrap();
    let mock: &keyring::mock::MockCredential = entry.get_credential().downcast_ref().unwrap();
    mock.set_error(keyring::Error::NoEntry);
    assert_eq!(
        persist_key(entry, "synthetic-canary-key").unwrap_err(),
        err("keychain")
    );
    let ai = Llm::default();
    assert!(!ai.key_status(Provider::Openai));
    ai.save_key(Provider::Openai, "synthetic-canary-key".into(), true)
        .unwrap();
    assert!(ai.key_status(Provider::Openai));
}
