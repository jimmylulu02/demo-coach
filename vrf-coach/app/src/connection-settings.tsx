import { useEffect, useRef, useState } from "react";
import { useApp } from "./state";
import { Button, ProviderTag } from "./components";
import {
  configOf,
  previewConnection,
  sendConnection,
  cancelConnection,
  invalidateConnection,
  keyAction,
  defaultModels,
  PROVIDERS,
  providerKeys,
  errorKey,
  errorText,
  type ConnectionPreview,
} from "./llm";

export function ConnectionReview({
  preview,
  busy,
  onSend,
  onClose,
}: {
  preview: ConnectionPreview;
  busy: boolean;
  onSend: () => void;
  onClose: () => void;
}) {
  const { t } = useApp();
  const [consent, setConsent] = useState(false);
  return (
    <section
      className="card connection-review"
      role="region"
      aria-label={t("llm.preview")}
    >
      <h3>{t("llm.preview")}</h3>
      <p>{t("llm.connection_disclosure")}</p>
      <dl>
        <dt>{t("llm.target")}</dt>
        <dd>{preview.endpoint}</dd>
        <dt>{t("settings.model")}</dt>
        <dd>{JSON.parse(preview.body).model}</dd>
        <dt>{t("llm.bytes")}</dt>
        <dd>{preview.bytes.toLocaleString()}</dd>
        <dt>{t("llm.estimate")}</dt>
        <dd>
          {preview.input_tokens_estimate.toLocaleString()} /{" "}
          {preview.max_output_tokens.toLocaleString()}
        </dd>
        <dt>{t("llm.cost")}</dt>
        <dd>
          {preview.estimated_usd === null
            ? t("llm.unknown_price")
            : `$${preview.estimated_usd.toFixed(4)} USD`}
        </dd>
        <dt>{t("llm.price_date")}</dt>
        <dd>{preview.price_checked_on}</dd>
      </dl>

      <details>
        <summary>{t("llm.exact_json")}</summary>
        <p>
          SHA-256 <code>{preview.hash}</code>
        </p>
        <pre className="connection-json">{preview.body}</pre>
      </details>
      <label className="connection-consent">
        <input
          type="checkbox"
          checked={consent}
          disabled={busy}
          onChange={(e) => setConsent(e.target.checked)}
        />
        {t("llm.consent")}
      </label>
      <div className="ctl">
        <Button primary disabled={busy || !consent} onClick={onSend}>
          {t("llm.send")}
        </Button>
        <Button onClick={onClose}>
          {t(busy ? "llm.cancel" : "common.cancel")}
        </Button>
      </div>
    </section>
  );
}
export function ConnectionSettings() {
  const { settings, setSettings, t } = useApp();
  const config = configOf(settings.ai, settings.lang);
  const [key, setKey] = useState("");
  const [memory, setMemory] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState<ConnectionPreview>();
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const sending = useRef<number | undefined>(undefined);
  const signature = JSON.stringify(config);
  useEffect(() => {
    const rev = ++generation.current;
    setKey("");
    setNotice("");
    setPreview(undefined);
    setHasKey(false);
    setBusy(false);
    void invalidateConnection();
    void keyAction(config.provider, "status")
      .then((v) => {
        if (generation.current === rev) setHasKey(v);
      })
      .catch(() => {});
    return () => {
      generation.current++;
      void invalidateConnection();
    };
  }, [signature]);
  async function save(action: "save" | "delete") {
    const rev = generation.current;
    const secret = key;
    setKey("");
    setError("");
    setNotice("");
    setPreview(undefined);
    try {
      const result = await keyAction(config.provider, action, secret, memory);
      if (generation.current === rev) {
        setHasKey(result);
        setNotice(
          t(
            action === "delete"
              ? "llm.key_deleted"
              : memory
                ? "llm.key_memory"
                : "llm.key_saved",
          ),
        );
      }
    } catch (e) {
      if (generation.current === rev) setError(errorKey(e));
    }
  }
  async function test() {
    const rev = ++generation.current;
    setPreview(undefined);
    setError("");
    setNotice("");
    try {
      const p = await previewConnection(config);
      if (generation.current === rev) setPreview(p);
    } catch (e) {
      if (generation.current === rev) setError(errorKey(e));
    }
  }
  async function send() {
    if (!preview || busy) return;
    const rev = generation.current;
    setBusy(true);
    sending.current = preview.id;
    try {
      await sendConnection(preview, config);
      if (generation.current === rev) setNotice(t("llm.test_ok"));
    } catch (e) {
      if (generation.current === rev) setError(errorKey(e));
    } finally {
      if (generation.current === rev) {
        setBusy(false);
        setPreview(undefined);
      }
      sending.current = undefined;
    }
  }
  return (
    <>
      <div className="set-row">
        <div>
          <b>{t("settings.provider")}</b>
          <p className="help" id="provider-help">
            {t("settings.provider_help")}
          </p>
        </div>
        <div className="seg provider-seg" aria-describedby="provider-help">
          {PROVIDERS.map(({ id: p }) => (
            <button
              key={p}
              data-provider={p}
              aria-pressed={config.provider === p}
              onClick={() =>
                setSettings((s) => ({
                  ...s,
                  ai: { ...s.ai, provider: p, model: defaultModels[p] },
                }))
              }
            >
              {t(providerKeys(p).name)}
              <ProviderTag provider={p} recommend />
            </button>
          ))}
        </div>
      </div>
      <div className="set-row">
        <div>
          <b>{t("settings.model")}</b>
          <p className="help">{t("settings.model_help")}</p>
        </div>
        <input
          className="input"
          aria-label={t("settings.model")}
          value={config.model}
          onChange={(e) =>
            setSettings((s) => ({
              ...s,
              ai: { ...s.ai, provider: config.provider, model: e.target.value },
            }))
          }
        />
      </div>
      <div className="set-row">
        <div>
          <b>{t("settings.key")}</b>
          <p className="help">{t("llm.key_help")}</p>
          <p>{t(hasKey ? "llm.key_present" : "llm.key_absent")}</p>
        </div>
        <div className="col">
          <input
            className="input"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-label={t("settings.key")}
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
          <label>
            <input
              type="checkbox"
              checked={memory}
              onChange={(e) => setMemory(e.target.checked)}
            />
            {t("llm.memory_only")}
          </label>
          <div className="ctl">
            <Button disabled={!key || busy} onClick={() => void save("save")}>
              {t("common.save")}
            </Button>
            <Button disabled={busy} danger onClick={() => void save("delete")}>
              {t("llm.delete_key")}
            </Button>
            <Button disabled={!hasKey || busy} onClick={() => void test()}>
              {t("settings.test")}
            </Button>
          </div>
        </div>
      </div>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{errorText(t, error)}</p>}
      {preview && (
        <ConnectionReview
          key={preview.id}
          preview={preview}
          busy={busy}
          onSend={() => void send()}
          onClose={() => {
            if (sending.current) void cancelConnection(sending.current);
            generation.current++;
            setPreview(undefined);
            setBusy(false);
            void invalidateConnection();
          }}
        />
      )}
    </>
  );
}
