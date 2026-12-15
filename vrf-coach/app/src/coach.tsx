import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  coachBrowserMatches,
  coachCancel,
  coachHasKey,
  coachInvalidate,
  coachOnProgress,
  coachPreview,
  coachRepairPreview,
  coachReplayMoment,
  coachSavedDelete,
  coachSavedList,
  coachSavedOpen,
  coachSend,
  roundReplay,
} from "./backend";
import {
  duplicates,
  replayRows,
  reportCounts,
  reviewRoute,
  reviewTarget,
  splitSaved,
} from "./coach-link";
import { Agent, Button, ProviderTag } from "./components";
import {
  COACH_DETAILS,
  COACH_EFFORTS,
  COACH_MODELS,
  configParts,
  DEFAULT_DETAIL,
  DEFAULT_EFFORT,
  effortBlock,
  estimate,
  factMoment,
  lookupTuple,
  matchBlock,
  MAX_COACH_MATCHES,
  providerLabel,
  reportDate,
  requestSize,
  selectionError,
} from "./coach-model";
import { CoachReportBody, CoachReportHeader } from "./coach-report";
import { CoachExportButton } from "./export";
import { date, mapList } from "./format";
import { configOf, defaultModels, errorKey, errorText, providerKeys } from "./llm";
import { useReplay } from "./replay";
import { useApp } from "./state";
import type {
  CoachConfig,
  CoachDetail,
  CoachEffort,
  CoachIssue21,
  CoachPick,
  CoachPreview,
  CoachProgress,
  CoachResult,
  CoachSavedSummary,
  CoachTeam,
  CoachTuple,
  MatchFixture,
} from "./types";

type ScopedPreview = { scope: string; preview: CoachPreview };
type Failure = { key: string; repairId?: number };
type ReplayTarget = {
  match: MatchFixture;
  team: CoachTeam;
  round: number;
  time: number;
};

function Confirm({
  preview,
  close,
  send,
}: {
  preview: CoachPreview;
  close: () => void;
  send: () => void;
}) {
  const { t, settings } = useApp();
  const dialog = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(
    document.activeElement as HTMLElement,
  );
  useLayoutEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => {
      modal?.close();
      opener.current?.focus();
    };
  }, []);
  const { summary } = preview;
  const size = requestSize(settings.lang, preview.bytes);
  return (
    <dialog
      className="card coach-confirm"
      ref={dialog}
      aria-labelledby="coach-confirm-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <h2 id="coach-confirm-title">
        {t(summary.repair ? "coach.confirm_repair" : "coach.confirm")}
      </h2>
      <p data-coach="confirm-provider">
        {/* Neon (AI2-9 review): the tag belongs to the provider, so it sits before the model, and a model other than
            the tested default says so (only the default model was run through the AI coach eval). */}
        <b>{providerLabel(settings.lang, summary.provider)}</b> <ProviderTag provider={summary.provider} />{" "}
        <b>· {summary.model}</b>
      </p>
      <p className="muted" data-coach="confirm-tested">
        {t(providerKeys(summary.provider).help, { model: defaultModels[summary.provider] })}
        {providerKeys(summary.provider).tested && summary.model !== defaultModels[summary.provider] && (
          <span data-coach="confirm-model-untested">
            {" "}
            {t("llm.provider_model_untested", { model: summary.model })}
          </span>
        )}
      </p>
      {summary.effort && (
        <p data-coach="confirm-effort">
          {t("coach.effort_line", { level: t(`coach.effort_${summary.effort}`) })}
        </p>
      )}
      {summary.detail && (
        <p data-coach="confirm-detail">
          {t("coach.detail_line", { level: t(`coach.detail_${summary.detail}`) })}
        </p>
      )}
      <p>
        {t("coach.confirm_language", {
          language: t(
            `settings.${summary.language === "en" ? "lang_en" : "lang_zh"}`,
          ),
        })}
      </p>
      <p>
        {t("coach.selection", {
          n: summary.matches.length,
          maps: mapList(
            summary.matches.map((m) => m.map),
            settings.lang,
          ),
        })}
      </p>
      <p>{t("coach.request_size", { size })}</p>
      <p className="coach-confirm-cost">
        {preview.cost
          ? t("coach.estimated_cost", {
              cost: estimate(settings.lang, preview.cost),
            })
          : t("coach.unknown_price")}
      </p>
      <ul>
        <li>{t("coach.request_facts")}</li>
        <li>{t("coach.request_principles", { n: summary.principles })}</li>
        {summary.repair && <li>{t("coach.request_repair")}</li>}
      </ul>
      <p className="muted">{t("coach.request_limit")}</p>
      <details>
        <summary>{t("coach.request_fold", { size })}</summary>
        <p>
          SHA-256 <code>{preview.hash}</code>
        </p>
        <pre>{preview.body}</pre>
      </details>
      <div className="ctl">
        <Button onClick={close}>{t("export.cancel")}</Button>
        <Button primary onClick={send}>
          {t(summary.repair ? "coach.repair" : "coach.send")}
        </Button>
      </div>
    </dialog>
  );
}

function ProgressCard({
  progress,
  cancel,
  cancelling,
}: {
  progress: CoachProgress;
  cancel: () => void;
  cancelling: boolean;
}) {
  const { t } = useApp();
  const pct = Math.floor(progress.pct);
  const stage = t(
    progress.thinking ? "coach.thinking" : `coach.stage.${progress.stage}`,
  );
  return (
    <section
      className="card coach-section coach-progress"
      data-stage={progress.stage}
    >
      <header>
        <h2>{stage}</h2>
        <b className="display num">{pct}%</b>
      </header>
      <progress value={pct} max={100} aria-label={stage} />
      <p className="muted">
        {t("coach.elapsed", {
          seconds: Math.floor(progress.elapsed_ms / 1000),
        })}{" "}
        · {t("coach.progress_estimate")}
      </p>
      <Button disabled={cancelling} onClick={cancel}>
        {t("coach.cancel_generation")}
      </Button>
    </section>
  );
}

function MatchOption({
  match,
  checked,
  capped,
  team,
  focus,
  block,
  toggle,
  choose,
}: {
  match: MatchFixture;
  checked: boolean;
  capped: boolean;
  team?: CoachTeam;
  focus: ReturnType<ReturnType<typeof useApp>["mePlayer"]>;
  block?: string;
  toggle: () => void;
  choose: (team: CoachTeam) => void;
}) {
  const { settings, t } = useApp();
  const map = match.match[settings.lang === "en" ? "map_en" : "map_zh"];
  const visibleTeam = team ?? "Blue";
  const blue = match.match.blue_score;
  const red = match.match.red_score;
  const reasonId = useId();
  const reason = block ?? (capped ? "coach.limit" : undefined);
  return (
    <li className="coach-match" data-checked={checked} data-match={match.id.slice(0, 8)}>
      <label title={reason ? t(reason) : undefined}>
        <input
          type="checkbox"
          aria-label={`${map} · ${date(match.match.started_at, settings.lang, true)}`}
          aria-describedby={reason ? reasonId : undefined}
          checked={checked}
          disabled={!!block || capped}
          onChange={toggle}
        />
        <span className="coach-match-meta">
          <span className="coach-chips">
            <b className="coach-map">{map}</b>
            <span className="num coach-score">
              <b className="ally">{visibleTeam === "Blue" ? blue : red}</b>
              {" : "}
              <b className="enemy">{visibleTeam === "Blue" ? red : blue}</b>
            </span>
            {focus && (
              <span className="coach-agent" title={t("scoreboard.me_badge")}>
                ★ <Agent name={focus.agent_en} size={16} iconTeam="ally" />
              </span>
            )}
          </span>
          <span className="muted">
            {date(match.match.started_at, settings.lang, true)} ·{" "}
            {t(`queue.${match.match.queue_inferred}`)}
            {" · "}
            {t("coach.round_count", { n: match.rounds.length })}
          </span>
          {!checked && !focus && !reason && (
            <span className="muted coach-team-hint">{t("coach.choose_team")}</span>
          )}
          {["kill_outlier", "afk_penalty"]
            .filter((flag) => match.match.flags.includes(flag))
            .map((flag) => (
              <span
                className="pill warn"
                key={flag}
                title={t(`flag.${flag}_tip`)}
              >
                {t(`flag.${flag}`)}
              </span>
            ))}
          {reason && (
            <span
              id={reasonId}
              className={`pill warn${block ? "" : " coach-match-cap"}`}
            >
              {t(reason)}
            </span>
          )}
        </span>
      </label>
      {checked && !focus && !block && (
        <fieldset className="coach-team-choice">
          <legend>{t("coach.choose_team")}</legend>
          {(["Blue", "Red"] as const).map((side) => (
            <label key={side}>
              <input
                type="radio"
                name={`coach-team-${match.id}`}
                checked={team === side}
                onChange={() => choose(side)}
              />
              <span>
                <span
                  className={`tdot ${side === "Blue" ? "ally" : "enemy"}`}
                />{" "}
                {t(side === "Blue" ? "coach.team_blue" : "coach.team_red")}
                {" · "}
                {match.players
                  .filter((p) => p.team === side)
                  .map(
                    (p) => p[settings.lang === "en" ? "agent_en" : "agent_zh"],
                  )
                  .join(", ")}
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </li>
  );
}

/** The saved list, the AI coach's first view (TA-6 proto rev 1). In a match report's AI tab (`only`) it is split
 *  (TA-6 D): "包含这场的报告" (rows whose `match_ids` include this match, newest first) then "其他已保存的报告";
 *  `/coach` keeps one list. With nothing to list it says so in one line; the new-report action is the header's
 *  primary button (UI-R2), so the empty list adds no second red button. */
function SavedReports({
  saved,
  only,
  ...rest
}: {
  only?: string;
  saved: CoachSavedSummary[];
  open: (id: string) => void;
  remove: (id: string) => void;
  busy: boolean;
}) {
  if (!only) return <SavedList title="coach.saved" saved={saved} group="all" {...rest} />;
  const { mine, other } = splitSaved(saved, only);
  return (
    <>
      <SavedList
        title="coach.saved_this_match"
        empty="coach.saved_this_match_empty"
        saved={mine}
        group="this"
        {...rest}
      />
      {!!other.length && (
        <SavedList title="coach.saved_other" saved={other} group="other" {...rest} />
      )}
    </>
  );
}

export function SavedList({
  saved,
  open,
  remove,
  busy,
  title,
  group,
  empty = "coach.saved_empty",
}: {
  title: string;
  group: string;
  empty?: string;
  saved: CoachSavedSummary[];
  open: (id: string) => void;
  remove: (id: string) => void;
  busy: boolean;
}) {
  const { t, settings } = useApp();
  const [deleting, setDeleting] = useState<string>();
  return (
    <section className="card coach-section coach-saved" data-coach-saved={group}>
      <h2>{t(title)}</h2>
      {!saved.length && <p className="muted" data-coach="saved-empty">{t(empty)}</p>}
      <ul>
        {saved.map((item) => {
          const maps = mapList(item.maps, settings.lang);
          const model = configParts(settings.lang, item.config).join(" · ");
          return (
            <li key={item.id} data-saved-id={item.id} data-contract={item.contract}>
              <p className="muted">
                {reportDate(settings.lang, item.created_at)}
                {item.contract === "2.0" && (
                  <>
                    {" "}
                    <span className="pill warn" data-coach="legacy-row">
                      {t("coach.legacy_row")}
                    </span>
                  </>
                )}
              </p>
              <b className="coach-saved-maps" title={maps}>
                {maps}
              </b>
              <p className="muted">{t("coach.match_count", { n: item.matches })}</p>
              <p className="muted coach-saved-model" title={model}>
                {model}
              </p>
              <div className="ctl">
                <Button disabled={busy} onClick={() => open(item.id)}>
                  {t("coach.saved_open")}
                </Button>
                <Button danger disabled={busy} onClick={() => setDeleting(item.id)}>
                  {t("coach.delete")}
                </Button>
              </div>
              {deleting === item.id && (
                <div className="coach-saved-confirm">
                  <p>{t("coach.delete_confirm")}</p>
                  <div className="ctl">
                    <Button
                      danger
                      disabled={busy}
                      onClick={() => {
                        setDeleting(undefined);
                        remove(item.id);
                      }}
                    >
                      {t("coach.delete")}
                    </Button>
                    <Button onClick={() => setDeleting(undefined)}>
                      {t("export.cancel")}
                    </Button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** TA-6 proto rev 1 (2): the ticked set already has saved reports (same matches, order ignored). Shown before
 *  anything is sent: which reports cover it, "打开已有报告" first; generating again is the secondary action. */
function DuplicateNotice({ same }: { same: CoachSavedSummary[] }) {
  const { t, settings } = useApp();
  return (
    <div className="coach-dup" role="status" data-coach="duplicate">
      <p className="coach-dup-title">
        <WarnGlyph />
        {t("coach.dup_title", { n: same.length })}
      </p>
      <ul>
        {same.map((item) => (
          <li key={item.id} data-saved-id={item.id}>
            {[reportDate(settings.lang, item.created_at), ...configParts(settings.lang, item.config)].join(" · ")}
            {item.contract === "2.0" && (
              <>
                {" "}
                <span className="pill warn">{t("coach.legacy_row")}</span>
              </>
            )}
          </li>
        ))}
      </ul>
      <p className="muted">{t("coach.dup_paid")}</p>
    </div>
  );
}

/** The warning triangle the sidebar and the duplicate notice share (TA-6 proto rev 1 (3)). */
export function WarnGlyph() {
  return (
    <svg className="warn-glyph" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.6 15.2 14.2H.8z" fill="currentColor" />
      <path d="M8 6v4" stroke="var(--dc-bg)" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="8" cy="12.1" r="1" fill="var(--dc-bg)" />
    </svg>
  );
}

/** TA-6 proto rev 1 (1): our own four-point spark (not any company's logo) for "this match is in a saved AI report". */
export function AiGlyph() {
  return (
    <svg className="ai-glyph" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 .8C8.5 5 11 7.5 15.2 8 11 8.5 8.5 11 8 15.2 7.5 11 5 8.5.8 8 5 7.5 7.5 5 8 .8Z"
        fill="currentColor"
      />
      <circle cx="13.3" cy="2.7" r="1.25" fill="currentColor" />
    </svg>
  );
}

const SAVED_CHANGED = "coach-saved-changed";
/** The sidebar's AI mark counts (TA-6 proto rev 1 (1)): saved reports per loaded match, read again when a report is
 *  generated or deleted here (the page announces it), when the loaded matches change and on every page change (the
 *  settings page can delete all saved reports). */
export function useSavedReportCounts(matchIds: string, page: string) {
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let gone = false;
    const load = () =>
      void coachSavedList()
        .then((rows) => {
          if (!gone) setCounts(reportCounts(rows));
        })
        .catch(() => {});
    load();
    window.addEventListener(SAVED_CHANGED, load);
    return () => {
      gone = true;
      window.removeEventListener(SAVED_CHANGED, load);
    };
  }, [matchIds, page]);
  return counts;
}

/** This report's model, thinking effort and detail level (TA-6 proto rev 1 (5), TD-A). All three go into the frozen
 *  request; none is remembered: each "+" starts from Settings (model, detail level) and medium effort. */
function GenerateOptions({
  provider,
  settingsModel,
  model,
  setModel,
  effort,
  setEffort,
  detail,
  setDetail,
}: {
  provider: CoachConfig["provider"];
  settingsModel: string;
  model: string;
  setModel: (model: string) => void;
  effort: CoachEffort | null;
  setEffort: (effort: CoachEffort) => void;
  detail: CoachDetail;
  setDetail: (detail: CoachDetail) => void;
}) {
  const { t, settings } = useApp();
  const listed = [...new Set([settingsModel, ...COACH_MODELS[provider]])];
  const [other, setOther] = useState(!listed.includes(model));
  // the typed name stays as typed; an empty one falls back to the Settings model in the request
  const [custom, setCustom] = useState(listed.includes(model) ? "" : model);
  const block = effortBlock(provider);
  const modelId = useId();
  return (
    <section className="coach-options" data-coach="options" aria-label={t("coach.options")}>
      <div className="coach-option">
        <label htmlFor={modelId}>
          <b>{t("coach.model")}</b>
          <span className="muted">
            {" "}
            {t("coach.model_provider", { provider: providerLabel(settings.lang, provider) })}
          </span>{" "}
          <ProviderTag provider={provider} />
        </label>
        <div className="coach-option-row">
          <select
            id={modelId}
            value={other ? "" : model}
            onChange={(e) => {
              const next = e.target.value;
              setOther(!next);
              setModel(next || custom.trim());
            }}
          >
            {listed.map((m) => (
              <option key={m} value={m}>
                {m}
                {m === settingsModel ? ` · ${t("coach.model_default")}` : ""}
              </option>
            ))}
            <option value="">{t("coach.model_other")}</option>
          </select>
          {other && (
            <input
              type="text"
              aria-label={t("coach.model_other_input")}
              placeholder={t("coach.model_other_input")}
              value={custom}
              onChange={(e) => {
                setCustom(e.target.value);
                setModel(e.target.value.trim());
              }}
            />
          )}
        </div>
      </div>
      <div className="coach-option">
        <b id="coach-effort-label">{t("coach.effort")}</b>
        <div className="seg" role="group" aria-labelledby="coach-effort-label">
          {COACH_EFFORTS.map((level) => (
            <button
              key={level}
              type="button"
              aria-pressed={!block && effort === level}
              disabled={!!block}
              aria-describedby={block ? "coach-effort-reason" : undefined}
              onClick={() => setEffort(level)}
            >
              {t(`coach.effort_${level}`)}
            </button>
          ))}
        </div>
        {block && (
          <p className="muted" id="coach-effort-reason">
            {t(block)}
          </p>
        )}
      </div>
      {!block && <p className="muted coach-options-help">{t("coach.effort_help")}</p>}
      <div className="coach-option">
        <b id="coach-detail-label">{t("coach.detail")}</b>
        <div className="seg" role="group" aria-labelledby="coach-detail-label" data-coach="detail">
          {COACH_DETAILS.map((level) => (
            <button
              key={level}
              type="button"
              aria-pressed={detail === level}
              data-level={level}
              onClick={() => setDetail(level)}
            >
              {t(`coach.detail_${level}`)}
            </button>
          ))}
        </div>
        <p className="muted coach-options-help">{t(`coach.detail_help_${detail}`)}</p>
      </div>
    </section>
  );
}

function CoachReplay({
  target,
  close,
}: {
  target: ReplayTarget;
  close: () => void;
}) {
  return useReplay(
    target.match,
    target.team,
    undefined,
    {
      round: target.round,
      time: target.time,
    },
    close,
  ).overlay;
}

/**
 * The AI coach. `/coach` coaches any chosen matches (sidebar, merged report). With `only` it is the third tab of a
 * single-match report (TA-4 proto r1): the same page, its list led by the reports that contain that match, without
 * its own page title. TA-6 proto rev 1: three views, kept in the address so Back and the round review round trip work:
 *   list (default): the saved reports, newest first, and a round "+" fixed at the bottom right;
 *   new (`?new=1`, or `/coach?match=…` from the merged report): the match picker and the generate flow with the
 *     duplicate warning; in the AI tab the match is pre-ticked and listed first;
 *   report (`?report=<saved id>`, or a fresh result whose save failed): the report, with a way back to the list.
 */
export function CoachPage({ only }: { only?: string } = {}) {
  const { matches, mePlayer, settings, t } = useApp();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  // `?report=<saved id>` (TA-6 B): the open report survives a "回合复盘里看" round trip; it is not part of the selection.
  const query = only
    ? new URLSearchParams([["match", only]]).toString()
    : new URLSearchParams(params.getAll("match").map((m) => ["match", m])).toString();
  const reportParam = params.get("report");
  const newOpen = params.has("new") || (!only && params.getAll("match").length > 0);
  // With `only` the match is ticked from the first render on (the report's own query has no `match`).
  const [selection, setSelection] = useState(() => ({
    query,
    ids: new URLSearchParams(query).getAll("match"),
    teams: {} as Record<string, CoachTeam>,
  }));
  useEffect(() => {
    setSelection({
      query,
      ids: new URLSearchParams(query).getAll("match"),
      teams: {},
    });
  }, [query]);
  const [previewMatches, setPreviewMatches] = useState<MatchFixture[]>([]);
  useEffect(() => {
    let gone = false;
    void coachBrowserMatches().then((rows) => {
      if (!gone) setPreviewMatches(rows);
    });
    return () => {
      gone = true;
    };
  }, []);
  const usingSamples = matches.length === 0 && previewMatches.length > 0;
  const rows = (usingSamples ? previewMatches : matches)
    .slice()
    .sort((a, b) => b.match.started_at.localeCompare(a.match.started_at))
    // in a match's AI tab that match leads the picker, ticked; others can be added (TA-6 proto rev 1)
    .sort((a, b) => Number(b.id === only) - Number(a.id === only))
    .map((match) => {
      const focus = usingSamples
        ? match.players.find((p) => p.is_me)
        : mePlayer(match);
      return {
        match,
        focus,
        team: focus?.team ?? selection.teams[match.id],
        block: matchBlock(match),
      };
    });
  const selected = rows.filter(
    (row) => !row.block && selection.ids.includes(row.match.id),
  );
  const localReason = selectionError(selected);
  const base = configOf(settings.ai, settings.lang);
  // This report's model, thinking effort and detail level, chosen in the "+" panel; the defaults come from Settings
  // (model, detail level) and the provider's coach effort; nothing is remembered (the user, 2026-12-04).
  type Choice = { provider: string; model: string; effort: CoachEffort; detail: CoachDetail };
  const [choice, setChoice] = useState<Choice>();
  // TA-6w (Sol's TA-6 reviews): every opening of the new-report flow starts from the defaults, never from the last
  // run's choice; this also covers openings by address (Back / Forward, the merged report's `/coach?match=…`) and a
  // move between two different new-report addresses (`?new=1` ↔ `?match=…`), which is a new opening too.
  const opening = newOpen ? `${params.has("new")}|${query}` : "";
  const [lastOpening, setLastOpening] = useState(opening);
  if (lastOpening !== opening) {
    setLastOpening(opening);
    if (opening) setChoice(undefined);
  }
  const chosen = choice?.provider === base.provider ? choice : undefined;
  const effort: CoachEffort | null = effortBlock(base.provider)
    ? null
    : (chosen?.effort ?? DEFAULT_EFFORT);
  const detail: CoachDetail = chosen?.detail ?? settings.ai?.detail ?? DEFAULT_DETAIL;
  const config: CoachConfig = {
    ...base,
    model: chosen?.model || base.model,
    ...(effort ? { effort } : {}),
    detail,
  };
  const choose = (next: Partial<Omit<Choice, "provider">>) =>
    setChoice({
      provider: base.provider,
      model: next.model ?? config.model,
      effort: next.effort ?? chosen?.effort ?? DEFAULT_EFFORT,
      detail: next.detail ?? detail,
    });
  const scope = JSON.stringify({
    config,
    selected: selected.map(({ match, team }) => ({
      match_id: match.id,
      anchor_team: team ?? null,
    })),
    me: settings.me,
    localReason,
    query,
  });
  const latest = useRef(scope);
  latest.current = scope;
  const [keyStatus, setKeyStatus] = useState<{
    provider: CoachConfig["provider"];
    available: boolean;
  }>();
  useEffect(() => {
    let gone = false;
    void coachHasKey(config.provider)
      .then((available) => {
        if (!gone) setKeyStatus({ provider: config.provider, available });
      })
      .catch(() => {
        if (!gone)
          setKeyStatus({ provider: config.provider, available: false });
      });
    return () => {
      gone = true;
    };
  }, [config.provider]);
  const keyReady = keyStatus?.provider === config.provider;
  const hasKey = keyReady && keyStatus.available;

  const [fresh, setFresh] = useState<ScopedPreview>();
  const [previewError, setPreviewError] = useState<{
    scope: string;
    key: string;
  }>();
  const [confirm, setConfirm] = useState<ScopedPreview>();
  const [progress, setProgress] = useState<CoachProgress>();
  const [cancelling, setCancelling] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [result, setResult] = useState<CoachResult>();
  const [notice, setNotice] = useState("");
  const [opened, setOpened] = useState(false);
  const [saved, setSaved] = useState<CoachSavedSummary[]>([]);
  const [saveVersion, setSaveVersion] = useState(0);
  const [savedBusy, setSavedBusy] = useState(false);
  const [replay, setReplay] = useState<ReplayTarget>();
  const main = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (result) main.current?.closest(".main")?.scrollTo({ top: 0 });
  }, [result]);

  const active = useRef<number | undefined>(undefined);
  const pendingId = useRef<number | undefined>(undefined);
  const cancelled = useRef<number | undefined>(undefined);
  const invalidation = useRef<Promise<void>>(Promise.resolve());
  const life = useRef(true);
  useEffect(() => {
    life.current = true;
    return () => {
      life.current = false;
      void coachInvalidate().catch(() => {});
    };
  }, []);

  useEffect(() => {
    let gone = false;
    setConfirm(undefined);
    pendingId.current = undefined;
    setFresh(undefined);
    setPreviewError(undefined);
    setFailure(undefined);
    setPreparing(false);
    // Preview is keyless. Invalidate before preparing anything for the new selection.
    const cleared = coachInvalidate();
    invalidation.current = cleared;
    const timer = setTimeout(() => {
      if (localReason) return;
      const selected: CoachPick[] = JSON.parse(scope).selected;
      void cleared
        .then(() => coachPreview(config, selected))
        .then((preview) => {
          if (!gone && latest.current === scope) {
            pendingId.current = preview.id;
            setFresh({ scope, preview });
            setPreviewError(undefined);
          }
        })
        .catch((e) => {
          if (!gone && latest.current === scope)
            setPreviewError({ scope, key: errorKey(e) });
        });
    }, 250);
    void cleared.catch(() => {});
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [scope]);

  const preview = fresh?.scope === scope ? fresh.preview : undefined;
  useEffect(() => {
    let gone = false;
    const selected: CoachPick[] | undefined = preview
      ? JSON.parse(scope).selected
      : undefined;
    void coachSavedList(selected, config.language)
      .then((rows) => {
        if (!gone) setSaved(rows);
      })
      .catch((e) => {
        if (!gone) setNotice(errorKey(e));
      });
    return () => {
      gone = true;
    };
  }, [scope, preview?.saved_id, saveVersion]);
  // the sidebar's AI marks read the saved list again after a generate or a delete here
  useEffect(() => {
    if (saveVersion) window.dispatchEvent(new Event(SAVED_CHANGED));
  }, [saveVersion]);

  const problem = previewError?.scope === scope ? previewError.key : undefined;
  const blocked =
    localReason ??
    (!keyReady
      ? "coach.key_check"
      : !hasKey
        ? "llm_error.missing_key"
        : undefined) ??
    (!preview ? (problem ?? "coach.estimating") : undefined);
  const working = !!progress || preparing || savedBusy;
  const modal =
    confirm?.scope === scope && hasKey ? confirm.preview : undefined;
  // TA-6 proto rev 1 (2): saved reports over exactly the ticked matches (order ignored), and wider ones (a hint)
  const dups = duplicates(
    saved,
    selected.map((row) => row.match.id),
  );

  /** Move between the page's views in the address. "push" records where it came from, so "back" returns there
   *  with the browser's own Back when that is the same place; otherwise "back" replaces the entry. */
  const backTo = (location.state as { coachBack?: string } | null)?.coachBack;
  function go(
    change: (next: URLSearchParams) => void,
    how: "push" | "replace" | "back",
  ) {
    const next = new URLSearchParams(params);
    change(next);
    if (how === "back" && backTo === next.toString()) {
      navigate(-1);
      return;
    }
    setParams(
      next,
      how === "push"
        ? { state: { coachBack: params.toString() } }
        : { replace: true, state: how === "replace" ? location.state : null },
    );
  }
  const leaveNew = (next: URLSearchParams) => {
    next.delete("new");
    if (!only) next.delete("match");
  };
  /** "+": the picker with these matches ticked (none on `/coach`; this match in its AI tab; a report's own
   *  matches and teams for "重新生成"). */
  function openNew(ids: string[], teams: Record<string, CoachTeam> = {}) {
    setSelection({ query, ids, teams });
    setChoice(undefined);
    setFailure(undefined);
    setNotice("");
    go((next) => next.set("new", "1"), "push");
  }
  const startNew = () => openNew(only ? [only] : []);

  async function review(repairId?: number, refresh = false) {
    if (active.current != null || working || !hasKey || localReason) return;
    if (!repairId && !refresh && preview && preview.id === pendingId.current) {
      setConfirm({ scope, preview });
      return;
    }
    setPreparing(true);
    pendingId.current = undefined;
    setPreviewError(undefined);
    if (repairId) setFailure((old) => old && { key: old.key });
    try {
      await invalidation.current;
      const next = repairId
        ? await coachRepairPreview(repairId)
        : await coachPreview(config, JSON.parse(scope).selected);
      if (life.current && latest.current === scope) {
        if (!repairId) {
          pendingId.current = next.id;
          setFresh({ scope, preview: next });
        }
        setConfirm({ scope, preview: next });
      }
    } catch (e) {
      if (life.current && latest.current === scope)
        setFailure({ key: errorKey(e) });
    } finally {
      if (life.current && latest.current === scope) setPreparing(false);
    }
  }

  async function send() {
    if (!modal || latest.current !== scope || active.current != null || !hasKey)
      return;
    const { id, hash, revision } = modal;
    active.current = id;
    pendingId.current = undefined;
    setConfirm(undefined);
    setFailure(undefined);
    setNotice("");
    setProgress({
      id,
      stage: "prepare",
      pct: 5,
      elapsed_ms: 0,
      thinking: false,
    });
    setCancelling(false);
    let off: (() => void) | undefined;
    try {
      off = await coachOnProgress((event) => {
        if (life.current && active.current === event.id && event.id === id)
          setProgress(event);
      });
      if (!life.current || latest.current !== scope) return;
      if (cancelled.current === id) throw "llm_error.cancelled";
      const next = await coachSend({
        id,
        hash,
        revision,
        config,
        selection: JSON.parse(scope).selected,
      });
      if (life.current && latest.current === scope) {
        setResult(next);
        setOpened(false);
        setSaveVersion((old) => old + 1);
        // the new report replaces the picker in the history; a report whose save failed has no address
        go((url) => {
          leaveNew(url);
          if (next.save_failed) url.delete("report");
          else url.set("report", next.id);
        }, "replace");
      }
    } catch (e) {
      if (life.current && latest.current === scope) {
        const key = errorKey(e);
        setFailure({
          key,
          repairId:
            !modal.summary.repair && key.startsWith("llm_error.invalid_output|")
              ? id
              : undefined,
        });
      }
    } finally {
      off?.();
      if (active.current === id) active.current = undefined;
      if (life.current) {
        setProgress(undefined);
        setCancelling(false);
      }
    }
  }

  // The address decides which saved report is open: on load, after "回合复盘里看" and Back, after a list row or
  // "打开已有报告"; without `report` the list shows (a fresh report whose save failed stays until left).
  useEffect(() => {
    if (reportParam) {
      if (reportParam !== result?.id) void savedAction(reportParam);
    } else if (result && !result.save_failed && !progress) {
      setResult(undefined);
      setOpened(false);
    }
  }, [reportParam]);
  function backToList() {
    setNotice("");
    if (!reportParam) {
      setResult(undefined);
      setOpened(false);
      return;
    }
    go((next) => next.delete("report"), "back");
  }

  async function cancelGeneration(id: number) {
    cancelled.current = id;
    setCancelling(true);
    try {
      await coachCancel(id);
    } catch (e) {
      if (life.current) {
        setCancelling(false);
        setNotice(errorKey(e));
      }
    }
  }
  async function savedAction(id: string, remove = false) {
    if (working) return;
    setSavedBusy(true);
    setNotice("");
    try {
      if (remove) await coachSavedDelete(id);
      else {
        const saved = await coachSavedOpen(id);
        if (!life.current) return;
        if (saved.status === "ready") {
          setFailure(undefined);
          setResult(saved.result);
          setOpened(true);
          if (saved.reanalysed) setNotice("coach.reanalysed");
        } else {
          setNotice(`coach.saved_${saved.status}`);
          go((next) => next.delete("report"), "replace");
        }
      }
      if (life.current) setSaveVersion((old) => old + 1);
    } catch (e) {
      if (life.current) setNotice(errorKey(e));
    } finally {
      if (life.current) setSavedBusy(false);
    }
  }

  const canReplay = (tuple: CoachTuple) =>
    !!result?.aliases[tuple.match] &&
    matches.some(
      (m) =>
        m.id === result.aliases[tuple.match] &&
        m.match.replay_supported !== false,
    ) &&
    !!factMoment(lookupTuple(result.input, tuple).round, tuple.fact);
  async function openReplay(tuple: CoachTuple) {
    if (!result || !canReplay(tuple) || tuple.round == null) return;
    const match = matches.find(
      (match) => match.id === result.aliases[tuple.match],
    )!;
    const team = result.anchor_teams[tuple.match];
    try {
      const time = await coachReplayMoment(
        match.id,
        team,
        tuple.round,
        tuple.fact,
      );
      // the replay overlay counts rounds from 0 (replay_round), the AI tuples from 1 (TA-6 phase 1 fix)
      if (life.current && time != null)
        setReplay({ match, team, round: tuple.round - 1, time });
      else if (life.current) setNotice("coach.replay_unavailable");
    } catch {
      if (life.current) setNotice("coach.replay_unavailable");
    }
  }

  const loaded = (id: string) => matches.some((m) => m.id === id);
  const canReview = (issue: CoachIssue21) =>
    !!result && !!reviewTarget(result, issue, loaded);
  /** "回合复盘里看": read that team's round_replay rows for the TA-4 anchor (ruling 1), then open the review page;
   *  a failed read still opens it, without `a`, and the page shows its own read state. */
  async function openReview(issue: CoachIssue21) {
    if (!result) return;
    const target = reviewTarget(result, issue, loaded);
    if (!target) return;
    let rows;
    try {
      rows = replayRows(await roundReplay(target.m, target.team));
    } catch {
      rows = undefined;
    }
    if (!life.current) return;
    const m = matches.find((x) => x.id === target.m)!;
    const me = mePlayer(m);
    const player =
      (me?.team === target.team ? me : undefined) ??
      m.players.find((p) => p.team === target.team);
    const route = reviewRoute(target, rows);
    navigate(player ? `${route}&player=${encodeURIComponent(player.key)}` : route);
  }
  /** "团队配合评估里还有 N 条" (`coach.local_more`): one match → its 回合复盘 tab with the anchor team's player; several → the merged report when
   *  every alias resolves; else no link (TA-6 ruling 4). */
  const localRoute = (() => {
    if (!result) return undefined;
    const ids = result.input.matches.map((m) => result.aliases[m.match]);
    if (!ids.every((id) => id && loaded(id))) return undefined;
    if (ids.length > 1)
      return `/combined/overview?ids=${ids.map(encodeURIComponent).join(",")}`;
    const m = matches.find((x) => x.id === ids[0])!;
    const team = result.anchor_teams[result.input.matches[0].match];
    const me = mePlayer(m);
    const player =
      (me?.team === team ? me : undefined) ?? m.players.find((p) => p.team === team);
    return `/match/${encodeURIComponent(m.id)}/report/rounds${player ? `?player=${encodeURIComponent(player.key)}` : ""}`;
  })();
  /** "重新生成" on a report: the picker with that report's matches and teams ticked (the duplicate warning then
   *  offers the report itself first); only matches the picker can tick. */
  const again = (() => {
    if (!result) return { ids: [] as string[], teams: {} as Record<string, CoachTeam> };
    const pairs = result.input.matches.flatMap((m) => {
      const id = result.aliases[m.match];
      return id && rows.some((row) => row.match.id === id && !row.block)
        ? [[id, result.anchor_teams[m.match]] as const]
        : [];
    });
    return { ids: pairs.map(([id]) => id), teams: Object.fromEntries(pairs) };
  })();

  const n = selected.length;
  const maps = selected
    .map(
      ({ match }) => match.match[settings.lang === "en" ? "map_en" : "map_zh"],
    )
    .join(", ");
  const provider = providerLabel(settings.lang, config.provider);
  const keyNoticeIsReason = blocked === "llm_error.missing_key";
  const footer = preview?.cost
    ? t("coach.selection_estimate", {
        n,
        cost: estimate(settings.lang, preview.cost),
        provider,
      })
    : preview
      ? t("coach.unknown_cost", { n, provider })
      : t("coach.selected", { n });
  const view = newOpen ? "new" : result ? "report" : "list";
  const Title = only ? "h2" : "h1";
  const noticeLine = notice && (
    <p className="banner" role="status">
      {t(notice)}
    </p>
  );
  const progressCard = progress && (
    <ProgressCard
      progress={progress}
      cancelling={cancelling}
      cancel={() => void cancelGeneration(progress.id)}
    />
  );
  return (
    <div
      className={`coach-page${only ? " coach-in-report" : ""}`}
      data-only={only}
      data-view={view}
    >
      {view === "list" && (
        <>
          {/* UI-R2 (direction B): the new-report action is a labelled primary button in the list's header row
              (was a floating "+" that covered the last rows); in a match report's AI tab the row holds only it. */}
          <div className="page-head coach-list-head">
            {!only && <h1>{t("coach.title")}</h1>}
            <button
              type="button"
              className="btn primary coach-new-btn"
              data-coach="new"
              onClick={startNew}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.5v11M2.5 8h11" />
              </svg>
              {t(only ? "coach.new_for_match" : "coach.new_report")}
            </button>
          </div>
          <div className="coach-layout coach-layout-wide coach-list">
            <div className="coach-main">
              {noticeLine}
              {progressCard}
            </div>
            <div className="coach-picker">
              <SavedReports
                saved={saved}
                only={only}
                open={(id) => go((next) => next.set("report", id), "push")}
                remove={(id) => void savedAction(id, true)}
                busy={working}
              />
            </div>
          </div>
        </>
      )}
      {view === "new" && (
        <>
          <header className="coach-new-head">
            <Title>{t("coach.new_title")}</Title>
            <Button
              disabled={!!progress}
              onClick={() => go(leaveNew, "back")}
            >
              {t("coach.close_new")}
            </Button>
          </header>
          <div className="coach-layout coach-layout-wide">
            <aside className="coach-picker">
              <section className="coach-picker-wide-section">
                <GenerateOptions
                  key={base.provider}
                  provider={base.provider}
                  settingsModel={base.model}
                  model={config.model}
                  setModel={(model) => choose({ model })}
                  effort={effort}
                  setEffort={(effort) => choose({ effort })}
                  detail={detail}
                  setDetail={(detail) => choose({ detail })}
                />
                <h2 className="coach-wide-picker">{t("coach.picker")}</h2>
                <div id="coach-picker-panel" className="coach-picker-panel">
                  {!rows.length && (
                    <p className="muted">{t("coach.picker_empty")}</p>
                  )}
                  {rows.length > 0 &&
                    rows.every((row) => row.block === "coach.unsupported_map") && (
                      <p className="banner">{t("tactics:unsupported_map")}</p>
                    )}
                  <ul className="coach-matches">
                    {rows.map((row) => {
                      const m = row.match;
                      const checked = !row.block && selection.ids.includes(m.id);
                      return (
                        <MatchOption
                          key={m.id}
                          {...row}
                          checked={checked}
                          capped={!checked && n >= MAX_COACH_MATCHES}
                          toggle={() =>
                            setSelection((old) => ({
                              ...old,
                              ids: checked
                                ? old.ids.filter((id) => id !== m.id)
                                : [...old.ids, m.id],
                            }))
                          }
                          choose={(team) =>
                            setSelection((old) => ({
                              ...old,
                              teams: { ...old.teams, [m.id]: team },
                            }))
                          }
                        />
                      );
                    })}
                  </ul>
                  <div
                    className="coach-picker-footer"
                    data-duplicate={dups.same.length ? "true" : undefined}
                  >
                    <div className="coach-picker-info">
                      <p className="coach-estimate display" role="status">
                        {footer}
                      </p>
                      {!!dups.same.length && <DuplicateNotice same={dups.same} />}
                      {!dups.same.length && !!dups.wider.length && (
                        <p className="muted" data-coach="wider">
                          {t("coach.dup_wider", { n: dups.wider.length })}
                        </p>
                      )}
                      {keyReady && !hasKey && (
                        <div
                          className="banner coach-no-key"
                          id={keyNoticeIsReason ? "coach-generation-reason" : undefined}
                        >
                          <p>{t("ai.no_key")}</p>
                          <Link to="/settings#ai" className="link">
                            {t("ai.go_settings")}
                          </Link>
                        </div>
                      )}
                      {blocked && !keyNoticeIsReason && (
                        <p className="muted" id="coach-generation-reason">
                          {t(blocked)}
                        </p>
                      )}
                    </div>
                    <div className="ctl">
                      {!!dups.same.length && (
                        <Button
                          primary
                          disabled={working}
                          onClick={() =>
                            go((next) => {
                              leaveNew(next);
                              next.set("report", dups.same[0].id);
                            }, "replace")
                          }
                        >
                          {t("coach.dup_open")}
                        </Button>
                      )}
                      <button
                        type="button"
                        className={`btn ${dups.same.length ? "" : "primary"}`}
                        data-coach="generate"
                        aria-describedby={
                          blocked ? "coach-generation-reason" : undefined
                        }
                        disabled={!!blocked || working}
                        onClick={() => void review()}
                      >
                        {t(dups.same.length ? "coach.dup_generate" : "coach.generate")}
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            </aside>
            <div className="coach-main">
              {noticeLine}
              {progressCard ??
                (failure && (
                  <section className="card coach-section coach-error" role="alert">
                    <p>{errorText(t, failure.key)}</p>
                    <div className="ctl">
                      <Button
                        disabled={working || !hasKey || !!localReason}
                        onClick={() => void review(undefined, true)}
                      >
                        {t("coach.regenerate")}
                      </Button>
                      {failure.repairId != null && (
                        <Button
                          disabled={working || !hasKey}
                          onClick={() => void review(failure.repairId)}
                        >
                          {t("coach.repair")}
                        </Button>
                      )}
                    </div>
                  </section>
                ))}
            </div>
          </div>
        </>
      )}
      {view === "report" && result && (
        <div className="coach-main coach-report-view" ref={main}>
          <button type="button" className="link coach-back" data-coach="back" onClick={backToList}>
            ← {t("coach.back_to_list")}
          </button>
          {noticeLine}
          {progressCard}
          <CoachReportHeader result={result}>
            <Button
              disabled={working || !again.ids.length}
              onClick={() => openNew(again.ids, again.teams)}
            >
              {t("coach.regenerate")}
            </Button>
            <CoachExportButton
              key={`${result.id}-${result.created_at}`}
              result={result}
            />
          </CoachReportHeader>
          {opened && (
            <p className="muted">
              {t("coach.saved_date", {
                date: reportDate(settings.lang, result.created_at),
                model: result.config.model,
              })}
            </p>
          )}
          {result.save_failed && (
            <p className="banner">{t("coach.save_failed")}</p>
          )}
          <CoachReportBody
            result={result}
            controls={{
              canReplay,
              replay: (tuple) => void openReplay(tuple),
              canReview,
              review: (issue) => void openReview(issue),
              reopenLost: result.save_failed,
              localRoute,
            }}
          />
        </div>
      )}
      {modal && (
        <Confirm
          key={modal.id}
          preview={modal}
          close={() => setConfirm(undefined)}
          send={() => void send()}
        />
      )}
      {replay && (
        <CoachReplay target={replay} close={() => setReplay(undefined)} />
      )}
    </div>
  );
}
