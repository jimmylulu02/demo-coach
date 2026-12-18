import {
  useEffect,
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import { useApp } from "./state";
import {
  cacheAction,
  cacheInfo,
  native,
  saveSettings,
  coachSavedManage,
} from "./backend";
import { Agent, Button, PlayerName } from "./components";
import { date } from "./format";
import { DEFAULT_PROVIDER, defaultModels } from "./llm";
import { COACH_DETAILS, DEFAULT_DETAIL } from "./coach-model";
import type { CoachDetail } from "./types";
import { riotAssets } from "./riot-assets";
import { MapStyleControl } from "./replay";
import { LEVELS, levelOf, type Level } from "./levels-text";
import { appVersion, buildVersion } from "./app-version";
import { UpdateCheck } from "./update-check";
import { LEGAL_DOCS } from "./legal-text";
import { FEEDBACK_FORM, SUPPORT_EMAIL } from "./support";
const ConnectionSettings = lazy(() =>
  import("./connection-settings").then((m) => ({
    default: m.ConnectionSettings,
  })),
);
function SavedReportsControls() {
  const { settings, setSettings, t } = useApp();
  const [count, setCount] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [offer, setOffer] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    void coachSavedManage("count")
      .then(setCount)
      .catch(() => setError(true));
  }, []);
  async function keep(enabled: boolean) {
    const ai = {
      provider: settings.ai?.provider ?? DEFAULT_PROVIDER,
      model: settings.ai?.model ?? defaultModels[DEFAULT_PROVIDER],
      ...settings.ai,
      keep_reports: enabled,
    };
    const updated = { ...settings, ai };
    try {
      await saveSettings(updated);
      setSettings(updated);
      setOffer(!enabled && count > 0);
      setError(false);
    } catch {
      setError(true);
    }
  }
  async function remove() {
    try {
      setCount(await coachSavedManage("delete"));
      setConfirm(false);
      setOffer(false);
      setError(false);
    } catch {
      setError(true);
    }
  }
  return (
    <div className="set-row">
      <div className="col">
        <label>
          <input
            type="checkbox"
            checked={settings.ai?.keep_reports ?? true}
            onChange={(e) => void keep(e.target.checked)}
          />
          {t("coach.storage.keep_reports")}
        </label>
        {offer && <p className="help">{t("coach.storage.off_offer")}</p>}
        <Button disabled={!count} danger onClick={() => setConfirm(true)}>
          {t("coach.storage.delete_saved", { n: count })}
        </Button>
        {confirm && (
          <div className="ctl">
            <span>{t("coach.storage.delete_confirm")}</span>
            <Button danger onClick={() => void remove()}>
              {t("coach.storage.delete_action")}
            </Button>
            <Button onClick={() => setConfirm(false)}>
              {t("common.cancel")}
            </Button>
          </div>
        )}
        {error && <p role="alert">{t("coach.storage.storage_error")}</p>}
      </div>
    </div>
  );
}
/** Mounts with the lazy AI section's content and reports it once, so the `#ai` anchor can be positioned again after
 *  the section reaches its full height (before that it is only its heading, at the very end of the page, and the
 *  first scroll cannot bring it to the top). */
function Mounted({ onMount }: { onMount: () => void }) {
  useLayoutEffect(onMount, []);
  return null;
}
/** TD-A: the AI report's default detail level ("detailed" unless changed here); the "+" panel starts from it and can
 *  pick another level for one report without changing this. */
function CoachDetailSetting() {
  const { settings, setSettings, t } = useApp();
  const [error, setError] = useState(false);
  const current = settings.ai?.detail ?? DEFAULT_DETAIL;
  async function choose(detail: CoachDetail) {
    const ai = {
      provider: settings.ai?.provider ?? DEFAULT_PROVIDER,
      model: settings.ai?.model ?? defaultModels[DEFAULT_PROVIDER],
      ...settings.ai,
      detail,
    };
    const updated = { ...settings, ai };
    try {
      await saveSettings(updated);
      setSettings(updated);
      setError(false);
    } catch {
      setError(true);
    }
  }
  return (
    <div className="set-row" data-coach="detail-setting">
      <div>
        <b id="coach-detail-setting">{t("coach.detail_setting")}</b>
        <p className="help">{t(`coach.detail_help_${current}`)}</p>
      </div>
      <div className="ctl">
        <div className="seg" role="group" aria-labelledby="coach-detail-setting">
          {COACH_DETAILS.map((level) => (
            <button
              key={level}
              type="button"
              aria-pressed={current === level}
              data-level={level}
              onClick={() => void choose(level)}
            >
              {t(`coach.detail_${level}`)}
            </button>
          ))}
        </div>
        {error && <p role="alert">{t("coach.storage.storage_error")}</p>}
      </div>
    </div>
  );
}
/** TD-3: the tactics detail level (round review table, patterns, dual replay narration, export). The three names are
 *  the AI level's (`coach.detail_*`, one name set); the AI row above stays a separate setting (U2). */
function TacticsDetailSetting() {
  const { settings, setSettings, t } = useApp();
  const [error, setError] = useState(false);
  const current = levelOf(settings.tacticsDetail);
  async function choose(tacticsDetail: Level) {
    const updated = { ...settings, tacticsDetail };
    try {
      await saveSettings(updated);
      setSettings(updated);
      setError(false);
    } catch {
      setError(true);
    }
  }
  return (
    <div className="set-row" id="tactics-detail" data-levels="setting">
      <div>
        <b id="tactics-detail-title">{t("levels.settings.title")}</b>
        <p className="help">{t("levels.settings.help")}</p>
        <p className="help" data-levels="desc">
          {t(`levels.settings.desc.${current}`)}
        </p>
      </div>
      <div className="ctl">
        <div className="seg" role="group" aria-labelledby="tactics-detail-title">
          {LEVELS.map((level) => (
            <button
              key={level}
              type="button"
              aria-pressed={current === level}
              data-level={level}
              onClick={() => void choose(level)}
            >
              {t(`coach.detail_${level}`)}
            </button>
          ))}
        </div>
        {error && <p role="alert">{t("coach.storage.storage_error")}</p>}
      </div>
    </div>
  );
}
/** POL-1: the usage guide moved to its own page (/guide, guide.tsx); Settings keeps a link to it. An old
 *  `#/settings#guide` link lands on the page. */
function Guide() {
  const { t } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  useLayoutEffect(() => {
    if (location.hash === "#guide") navigate("/guide", { replace: true });
  }, [location.key, location.hash]);
  return (
    <section className="card set-sec settings-guide" id="guide" aria-labelledby="settings-guide-title">
      <h2 id="settings-guide-title">{t("settings.guide.title")}</h2>
      <div className="set-row">
        <p className="help">{t("guide.settings_help")}</p>
        <div className="ctl">
          <Link className="btn" to="/guide" data-guide-link>
            {t("guide.open")} →
          </Link>
        </div>
      </div>
    </section>
  );
}
/** POL-1b: Support & feedback: the feedback mailbox and the public GitHub feedback form, one line each with a copy
 *  button (the App has no opener plugin: it cannot open a browser or a mail program, so the player copies and pastes).
 *  The address lives only in support.json (through support.ts). The value is plain selectable text; when the clipboard
 *  refuses, it is selected for Ctrl+C / ⌘C. POL-1c: with no mailbox (`email: null`, user 2026-12-18) only the form's
 *  line shows, and the intro and notes name only the form and the browser (the `*_form` strings). `contact` defaults to
 *  support.json; tests pass a mailbox to check the other state. */
export function SupportCard({ contact = { email: SUPPORT_EMAIL, form: FEEDBACK_FORM } }: { contact?: { email: string | null; form: string } }) {
  const { t } = useApp();
  const [copied, setCopied] = useState<{ what: string; ok: boolean } | null>(null);
  const fields = useRef<Record<string, HTMLElement | null>>({});
  const mailbox = contact.email !== null;
  /** The mailbox's text, or the form-only one. */
  const say = (key: "intro" | "paste" | "privacy") => t(`settings.support.${key}${mailbox ? "" : "_form"}`);
  async function copy(what: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied({ what, ok: true });
    } catch {
      const el = fields.current[what];
      if (el) window.getSelection()?.selectAllChildren(el);
      setCopied({ what, ok: false });
    }
  }
  const line = (what: "email" | "form", value: string) => (
    <div className="set-row" data-support={what}>
      <div>
        <b>{t(`settings.support.${what}`)}</b>
      </div>
      <div className="col">
        <div className="ctl support-ctl">
          <code
            ref={(el) => {
              fields.current[what] = el;
            }}
            className="path support-value"
          >
            {value}
          </code>
          <Button onClick={() => void copy(what, value)}>{t("settings.support.copy")}</Button>
        </div>
        {copied?.what === what && (
          <small className="faint" role="status">
            {t(copied.ok ? "settings.support.copied" : "settings.support.copy_failed")}
          </small>
        )}
      </div>
    </div>
  );
  return (
    <section className="card set-sec" id="support" aria-labelledby="settings-support-title">
      <h2 id="settings-support-title">{t("settings.support.title")}</h2>
      <p className="help support-intro">{say("intro")}</p>
      {contact.email !== null && line("email", contact.email)}
      {line("form", contact.form)}
      <p className="help support-note">{say("paste")}</p>
      <p className="help support-note">{say("privacy")}</p>
    </section>
  );
}
/** The element that scrolls `el` (the App's `.main`, or the document on layouts where the page scrolls). */
function scroller(el: HTMLElement): Element {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const y = getComputedStyle(n).overflowY;
    if ((y === "auto" || y === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement ?? document.documentElement;
}
export function Settings() {
  const { t, settings, setSettings, matches, mePlayer } = useApp();
  const [cache, setCache] = useState({ path: "", size: 0 });
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const location = useLocation();
  const aiSection = useRef<HTMLElement>(null);
  const [aiLoaded, setAiLoaded] = useState(false);
  // P6-1a: the native App's own version (tauri.conf.json); the preview shows package.json's, set at build time
  const [version, setVersion] = useState(buildVersion);
  useEffect(() => {
    if (native) void appVersion(true).then(setVersion, () => {});
  }, []);
  // the navigation the effect last ran for, and where the anchor left the page in it
  const lastKey = useRef("");
  const placed = useRef<number | null>(null);
  useLayoutEffect(() => {
    // a navigation (also Back to an earlier entry) always aligns; a re-run within it only re-aligns (below)
    const fresh = lastKey.current !== location.key;
    lastKey.current = location.key;
    if (fresh) placed.current = null;
    if (!["#ai", "#tactics-detail", "#support", "#about"].includes(location.hash)) return;
    // History traversal restores scroll after the router commits. Position the
    // anchor on the next frame so that restoration cannot overwrite it.
    const target = () =>
      location.hash === "#tactics-detail" || location.hash === "#support" || location.hash === "#about"
        ? document.getElementById(location.hash.slice(1))
        : aiSection.current;
    const frame = requestAnimationFrame(() => {
      const el = target();
      if (!el) return;
      const box = scroller(el);
      // Sol BT-1: a re-alignment within the same navigation (text, cache path or the lazy AI section changed the
      // layout) only while the player has not scrolled away from where the anchor left the page.
      if (!fresh && placed.current !== null && Math.abs(box.scrollTop - placed.current) > 1) return;
      el.scrollIntoView({ block: "start", behavior: "instant" });
      placed.current = box.scrollTop;
    });
    // A new history entry can request the same anchor while Settings stays mounted.
    // Reposition after translated text, the loaded cache path or the lazy AI section changes its layout.
    return () => cancelAnimationFrame(frame);
  }, [location.key, location.hash, settings.lang, cache.path, aiLoaded]);
  const last = [...matches]
    .sort((a, b) => b.match.started_at.localeCompare(a.match.started_at))
    .find((m) => mePlayer(m));
  const me = last && mePlayer(last);
  useEffect(() => {
    void cacheInfo()
      .then(setCache)
      .catch(() => setError(t("scaffold.cache_error")));
  }, [settings.cache]);
  async function action(name: string) {
    try {
      await cacheAction(name);
      setCache(await cacheInfo());
      setConfirm("");
      setError("");
    } catch {
      setError(t("scaffold.cache_error"));
    }
  }
  async function change() {
    if (!native) return;
    try {
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked !== "string") return;
      const updated = { ...settings, cache: picked };
      // Native cache commands read the persisted setting. Commit it before refreshing.
      await saveSettings(updated);
      setSettings(updated);
      setCache(await cacheInfo());
      setError("");
    } catch {
      setError(t("scaffold.cache_error"));
    }
  }
  function row(title: string, help: string | null, control: ReactNode) {
    return (
      <div className="set-row">
        <div>
          <b>{t(title)}</b>
          {help && <p className="help">{t(help)}</p>}
        </div>
        <div className="ctl">{control}</div>
      </div>
    );
  }
  function confirmation(kind: string, doIt: () => void) {
    return (
      confirm === kind && (
        <div className="ctl">
          <span>
            {t(
              kind === "clear"
                ? "settings.cache_clear_confirm"
                : "scaffold.confirm",
            )}
          </span>
          <Button danger onClick={doIt}>
            {t(`scaffold.confirm_${kind}`)}
          </Button>
          <Button onClick={() => setConfirm("")}>{t("common.cancel")}</Button>
        </div>
      )
    );
  }
  return (
    <>
      <h1>{t("settings.title")}</h1>
      <Guide />
      <section className="card set-sec">
        <h2>{t("settings.general")}</h2>
        {row(
          "settings.language",
          "settings.language_help",
          <div className="seg">
            {(["zh-CN", "en"] as const).map((lang) => (
              <button
                key={lang}
                aria-pressed={settings.lang === lang}
                onClick={() => setSettings((old) => ({ ...old, lang }))}
              >
                {t(lang === "en" ? "settings.lang_en" : "settings.lang_zh")}
              </button>
            ))}
          </div>,
        )}
        {row(
          "settings.theme",
          null,
          <div className="seg">
            {(["system", "dark", "light"] as const).map((theme) => (
              <button
                key={theme}
                aria-pressed={settings.theme === theme}
                onClick={() => setSettings((old) => ({ ...old, theme }))}
              >
                {t("settings.theme_" + theme)}
              </button>
            ))}
          </div>,
        )}
        {riotAssets.enabled &&
          row("replay.map_style", "replay.map_style_help", <MapStyleControl />)}
        <TacticsDetailSetting />
      </section>
      <section className="card set-sec">
        <h2>{t("settings.me")}</h2>
        <div className="set-row">
          <div className="help">
            {me && last ? (
              <>
                {t("settings.me_set", {
                  agent: "\uFFF0",
                  map: last.match[settings.lang === "en" ? "map_en" : "map_zh"],
                  date: date(last.match.started_at, settings.lang),
                })
                  .split("\uFFF0")
                  .map((part, i) => (
                    <span key={i}>
                      {i > 0 && <PlayerName p={me} ally={me.team} size={20} />}
                      {part}
                    </span>
                  ))}
              </>
            ) : (
              t("settings.me_none")
            )}
          </div>
          <div className="col">
            {settings.me && (
              <Button danger onClick={() => setConfirm("forget")}>
                {t("settings.me_clear")}
              </Button>
            )}
            {confirmation("forget", () => {
              setSettings((old) => ({ ...old, me: undefined }));
              setConfirm("");
            })}
          </div>
        </div>
      </section>
      <section className="card set-sec">
        <h2>{t("settings.cache")}</h2>
        {row(
          "runtime.keep_cache",
          "runtime.keep_help",
          <input
            type="checkbox"
            checked={!!settings.keepCache}
            onChange={(e) =>
              setSettings((old) => ({ ...old, keepCache: e.target.checked }))
            }
          />,
        )}
        {row(
          "settings.cache_location",
          "settings.cache_help",
          <div className="col">
            <div className="path">{cache.path}</div>
            <small className="faint">
              {t("settings.cache_size", {
                size: new Intl.NumberFormat(settings.lang, {
                  maximumFractionDigits: 1,
                  style: "unit",
                  unit: "megabyte",
                }).format(cache.size / 1048576),
              })}
            </small>
            <div className="ctl">
              <Button disabled={!native} onClick={() => void action("open")}>
                {t("settings.cache_open")}
              </Button>
              <Button disabled={!native} onClick={() => void change()}>
                {t("settings.cache_change")}
              </Button>
              <Button
                disabled={!native}
                danger
                onClick={() => setConfirm("clear")}
              >
                {t("settings.cache_clear")}
              </Button>
            </div>
            {confirmation("clear", () => void action("clear"))}
            {error && <p className="faint">{error}</p>}
          </div>,
        )}
      </section>
      <section className="card set-sec" id="ai" ref={aiSection}>
        <h2>{t("settings.ai")}</h2>
        <Suspense fallback={null}>
          <ConnectionSettings />
          <CoachDetailSetting />
          <SavedReportsControls />
          <Mounted onMount={() => setAiLoaded(true)} />
        </Suspense>
      </section>
      <SupportCard />
      <section className="card set-sec" id="about">
        <h2>{t("settings.about")}</h2>
        {row(
          "app.name",
          null,
          <div className="col">
            <span>{t("settings.version", { v: version })}</span>
            <UpdateCheck />
            <p className="muted">{t("settings.privacy")}</p>
            <p className="legal">{t("settings.legal")}</p>
            {riotAssets.enabled && (
              <p className="legal assets-credit">
                {t("settings.assets_credit")}
              </p>
            )}
            {/* P6-1b: the four bundled texts (docs/public), offline */}
            <nav className="legal-links" aria-label={t("legal.nav")}>
              {LEGAL_DOCS.map((d) => (
                <Link key={d} to={`/legal/${d}`}>
                  {t(`legal.${d}`)}
                </Link>
              ))}
            </nav>
          </div>,
        )}
      </section>
    </>
  );
}
