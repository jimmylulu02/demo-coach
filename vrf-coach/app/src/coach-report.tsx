import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import catalog from "../../llm/tactics.json";
import { RoundStrip, type StripCell } from "./components";
import { AgentIcon } from "./AgentIcon";
import { has, text, type Lang } from "./i18n";
import { useApp } from "./state";
import { mapList } from "./format";
import {
  configParts,
  factMoment,
  lookupTuple,
  providerLabel,
  reportDate,
  resolveFact,
  type CoachMatch,
  type Principle,
} from "./coach-model";
import { localIssuesEmpty, localMore, roundState } from "./coach-link";
import type {
  CoachIssue21,
  CoachResult,
  CoachResult20,
  CoachResult21,
  CoachRound,
  CoachTuple,
} from "./types";

type ReplayControls = {
  canReplay: (tuple: CoachTuple) => boolean;
  replay: (tuple: CoachTuple) => void;
  /** 2.1 only: "回合复盘里看" (TA-6 B). `can` false → no button. */
  canReview?: (issue: CoachIssue21) => boolean;
  review?: (issue: CoachIssue21) => void;
  /** The report has no saved id (a fresh result whose save failed): it cannot be reopened after leaving. */
  reopenLost?: boolean;
  /** The local assessment's route for the "团队配合评估里还有 N 条" line; undefined → plain text. */
  localRoute?: string;
};

function Fold({
  label,
  children,
  staticMode,
}: {
  label: string;
  children: ReactNode;
  staticMode: boolean;
}) {
  if (staticMode)
    return (
      <section>
        <h4>{label}</h4>
        {children}
      </section>
    );
  return (
    <details>
      <summary>{label}</summary>
      {children}
    </details>
  );
}

function momentLabel(lang: Lang, value: string) {
  return value.startsWith("+")
    ? text(lang, "coach.post_plant", { time: value })
    : value;
}

function factText(
  lang: Lang,
  match: CoachMatch,
  round: CoachRound | undefined,
  fact: string,
) {
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const { value, ours } = resolveFact(match, round, fact);
  const player = (alias: string) =>
    match.players.find((p) => p.player === alias)?.name ?? "";
  const label = `coach.fact.${fact.replaceAll(".", "_")}`;
  const role = (id: string) =>
    has(lang, `ui:role.${id}`) ? t(`role.${id}`) : id;
  let detail: string;
  if (value == null || (Array.isArray(value) && !value.length))
    detail = t("coach.none");
  else if (typeof value === "boolean")
    detail = t(value ? "coach.yes" : "coach.no");
  else if (typeof value === "number")
    detail = fact.endsWith("_s")
      ? t("coach.seconds", { n: value })
      : fact.endsWith("_m")
        ? t("coach.meters", { n: value })
        : String(value);
  else if (fact.startsWith("comp."))
    detail = (value as CoachMatch["players"])
      .map((p) => `${p.name} (${role(p.role)})`)
      .join(" · ");
  else if (fact === "round.deaths_traded" && round)
    detail = t("coach.trade_count", {
      n: round.deaths.us_traded_3s,
      total: round.deaths.us,
    });
  else if (fact === "buy.label" && has(lang, `ui:coach.buy.${value}`))
    detail = t(`coach.buy.${value}`);
  else if (fact === "entry.role") detail = role(String(value));
  else if (fact === "exec.kinds")
    detail = (value as string[])
      .map((kind) =>
        has(lang, `ui:coach.utility.${kind}`)
          ? t(`coach.utility.${kind}`)
          : kind,
      )
      .join(" · ");
  else if (fact === "retake.arrivals")
    detail = (value as NonNullable<CoachRound["retake"]>["arrivals"])
      .map((a) => `${player(a.who)} ${momentLabel(lang, a.t)}`)
      .join(" · ");
  else if (fact === "def.left_early")
    detail = (value as NonNullable<CoachRound["def"]["left_early"]>)
      .map((d) =>
        t("coach.departure", {
          player: player(d.who),
          from: d.from,
          to: d.to,
          clock: d.left,
          n: d.attackers_seen,
          utility: t(d.att_util_there ? "coach.yes" : "coach.no"),
        }),
      )
      .join(" · ");
  else if (fact === "death_context.nearest_teammate_m")
    detail = (value as number[])
      .map((n) => t("coach.meters", { n }))
      .join(" · ");
  else if (typeof value === "object" && !Array.isArray(value))
    detail = Object.entries(value)
      .filter(([, count]) => count != null)
      .map(([site, count]) => `${site} ${count}`)
      .join(" · ");
  else detail = Array.isArray(value) ? value.join(" · ") : String(value);
  const owner =
    !ours && !fact.startsWith("comp.") ? `${t("coach.opponent")} · ` : "";
  return `${owner}${has(lang, `ui:${label}`) ? t(label) : fact} · ${detail}`;
}

/** The replay moment a tuple opens (match, round, 7.7 time); null without one. */
function momentKey(result: CoachResult, tuple: CoachTuple) {
  const time = factMoment(lookupTuple(result.input, tuple).round, tuple.fact);
  return time == null ? null : `${tuple.match}:${tuple.round}:${time}`;
}

/** The evidence list. A row whose moment is already a button on the card (`shown`, the card's replay) or on an
 *  earlier row keeps its text and gets no second button for the same moment (phase 1 acceptance note). */
function Evidence({
  result,
  tuples,
  controls,
  shown = [],
}: {
  result: CoachResult;
  tuples: CoachTuple[];
  controls?: ReplayControls;
  shown?: (CoachTuple | null | undefined)[];
}) {
  const lang = result.report.language;
  const multi = result.input.matches.length > 1;
  const seen = new Set(shown.flatMap((tuple) => (tuple ? [momentKey(result, tuple)] : [])));
  return (
    <ul className="coach-evidence">
      {tuples.map((tuple, index) => {
        const { match, round } = lookupTuple(result.input, tuple);
        if (!match) return null;
        const key = momentKey(result, tuple);
        const repeat = key != null && seen.has(key);
        if (key != null) seen.add(key);
        const prefix = [
          multi ? match.map : undefined,
          round && text(lang, "coach.evidence_round", { n: round.r }),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <li key={index}>
            <span>
              {prefix && <b>{prefix} · </b>}
              {factText(lang, match, round, tuple.fact)}
            </span>
            {!repeat && <ReplayAction result={result} tuple={tuple} controls={controls} />}
          </li>
        );
      })}
    </ul>
  );
}

function ReplayAction({
  result,
  tuple,
  controls,
  primary = false,
  asText = false,
  card = asText,
}: {
  result: CoachResult;
  tuple: CoachTuple;
  controls?: ReplayControls;
  primary?: boolean;
  /** A card's own replay (2.1: in static mode the 7.7 moment as plain text, 5.7 / NAV 3); else an evidence row's. */
  asText?: boolean;
  /** The card's own replay button (not an evidence row's): `data-replay="card"`. */
  card?: boolean;
}) {
  const { match, round } = lookupTuple(result.input, tuple);
  const time = factMoment(round, tuple.fact);
  const lang = result.report.language;
  if (!controls && asText && match && round && time != null)
    return (
      <p className="coach-replay-text" data-coach="replay-text">
        {result.input.matches.length > 1 && `${match.map} · `}
        {text(lang, "coach.replay_text", {
          round: round.r,
          time: momentLabel(lang, time),
        })}
      </p>
    );
  if (!controls || !round || time == null) return null;
  const available = controls.canReplay(tuple);
  return (
    <span
      title={available ? undefined : text(lang, "coach.replay_unavailable")}
    >
      <button
        type="button"
        className={`btn ${primary ? "primary" : ""}`}
        disabled={!available}
        data-coach="replay"
        data-replay={card ? "card" : "row"}
        data-moment={`${tuple.match}:${round.r}:${time}`}
        onClick={() => controls.replay(tuple)}
      >
        ▶{" "}
        {text(lang, "coach.replay", {
          round: round.r,
          time: momentLabel(lang, time),
        })}
      </button>
    </span>
  );
}

function PrincipleGrid({
  result,
  principle,
  controls,
  large,
}: {
  result: CoachResult;
  principle: Principle;
  controls?: ReplayControls;
  large: boolean;
}) {
  const { input } = result;
  const lang = input.language;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const metric = input.aggregates.find(
    (a) =>
      a.principle === principle.id &&
      a.scope === (input.matches.length > 1 ? "all" : input.matches[0].match),
  );
  const composition = principle.min_evidence.unit === "matches";
  const groups = input.matches.map((match) => ({
    title: input.matches.length > 1 ? match.map : undefined,
    cells: match.rounds.map((round): StripCell & { tuple?: CoachTuple } => {
      const judgement = roundState(result, principle, match, round);
      const hit =
        judgement?.polarity === "not_done"
          ? true
          : judgement?.polarity === "done"
            ? false
            : null;
      const status =
        hit === null
          ? judgement
            ? "unrated"
            : "na"
          : hit
            ? "not_done"
            : "done";
      const details = judgement?.facts
        .map((fact) => factText(lang, match, round, fact))
        .join(" · ");
      const label = [
        match.map,
        t("coach.evidence_round", { n: round.r }),
        t(`coach.${status}`),
        details,
        t(round.won ? "coach.round_win" : "coach.round_loss"),
      ]
        .filter(Boolean)
        .join(" · ");
      return {
        round: round.r,
        hit,
        label,
        won: round.won,
        tag: round.exec?.site ?? round.plant?.site ?? "",
        tuple:
          judgement?.fact && hit !== null
            ? { match: match.match, round: round.r, fact: judgement.fact }
            : undefined,
      };
    }),
  }));
  return (
    <aside className="coach-grid">
      <p className="label">{principle.short}</p>
      {metric && (
        <p className={large ? "coach-count display" : "coach-count compact"}>
          {t("coach.count", { n: metric.not_done, total: metric.of })}{" "}
          <small>{t("coach.not_done")}</small>
        </p>
      )}
      {composition ? (
        <Evidence
          result={result}
          tuples={input.matches.map((m) => ({
            match: m.match,
            round: null,
            fact: "comp.us",
          }))}
        />
      ) : (
        <RoundStrip
          groups={groups}
          hitWord={t("coach.not_done")}
          missWord={t("coach.done")}
          naWord={t("coach.na")}
          winWord={t("coach.round_win")}
          lossWord={t("coach.round_loss")}
          staticMode={!controls}
          htmlCells
          cellProps={(raw) => {
            const { tuple } = raw as (typeof groups)[number]["cells"][number];
            return {
              title: raw.label,
              disabled: !tuple || !controls?.canReplay(tuple),
              onClick: tuple ? () => controls?.replay(tuple) : undefined,
            };
          }}
        />
      )}
    </aside>
  );
}

/** TA-6 C: dispatch on the result's contract; a report whose own contract differs is unreadable. */
export function CoachReportBody({
  result,
  controls,
}: {
  result: CoachResult;
  controls?: ReplayControls;
}) {
  if (result.report?.contract !== result.contract)
    return (
      <p className="banner" data-coach="unreadable">
        {text(result.input?.language ?? "zh-CN", "coach.saved_invalid")}
      </p>
    );
  if (result.contract === "2.1")
    return <Report21Body result={result} controls={controls} />;
  if (result.contract === "2.0")
    return <LegacyReportBody result={result} controls={controls} />;
  return (
    <p className="banner" data-coach="unreadable">
      {text("zh-CN", "coach.saved_invalid")}
    </p>
  );
}

function focusAgents(result: CoachResult) {
  return [
    ...new Map(
      result.input.matches.flatMap((m) =>
        m.focus
          ? m.players
              .filter((p) => p.player === m.focus?.player)
              .map((p) => [p.player, p] as const)
          : [],
      ),
    ).values(),
  ];
}

function Summary({ result }: { result: CoachResult }) {
  const { report, input } = result;
  const lang = report.language;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const rounds = input.matches.flatMap((match) => match.rounds);
  return (
    <section className="card coach-section">
      <h2>{t("coach.judgement")}</h2>
      <p className="coach-text">{report.summary}</p>
      <p className="muted">
        {t("coach.judgement_basis", {
          n: input.matches.length,
          exec: rounds.filter(
            (round) => round.exec?.team === "us" && !round.afk.us,
          ).length,
          retake: rounds.filter(
            (round) => round.retake?.team === "us" && !round.afk.us,
          ).length,
        })}
      </p>
    </section>
  );
}

function Limits({ result, stat }: { result: CoachResult; stat: boolean }) {
  const { report, input } = result;
  const lang = report.language;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const rounds = input.matches.flatMap((match) => match.rounds);
  return (
    <section className="card coach-section">
      <Fold label={t("coach.limits")} staticMode={stat}>
        <h3>{t("coach.limit_title")}</h3>
        <ul>
          {Array.from({ length: 7 }, (_, i) => (
            <li key={i}>{t(`coach.limit_lines.${i + 1}`)}</li>
          ))}
        </ul>
        <p>
          {t("coach.afk_excluded", {
            n: rounds.filter((round) => round.afk.us).length,
          })}
        </p>
        <p>{t("coach.unsupported_excluded")}</p>
        <p>{t("coach.catalog_version", { version: input.catalog_version })}</p>
      </Fold>
    </section>
  );
}

function Sources({ id, lang, stat }: { id: string; lang: Lang; stat: boolean }) {
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const sources = catalog.principles.find((p) => p.id === id)?.sources ?? [];
  if (!sources.length) return null;
  return (
    <Fold label={t("coach.principle_sources")} staticMode={stat}>
      <ul className="coach-sources">
        {sources.map((source, i) => (
          <li key={i}>
            {stat ? (
              source.title
            ) : (
              <a className="link" target="_blank" rel="noreferrer" href={source.url}>
                {source.title}
              </a>
            )}
            {" · "}
            {source.author_or_site}
            {source.date && ` · ${source.date}`}
            {" · "}
            {t(`coach.source_kind.${source.kind}`)}
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function YouPart({
  result,
  label,
  value,
  stat,
}: {
  result: CoachResult;
  label: string;
  value: string;
  stat: boolean;
}) {
  const lang = result.report.language;
  return (
    <section className="coach-fix coach-fix-you" data-coach="you">
      <h3>{label}</h3>
      <p className="coach-text">
        {!stat &&
          focusAgents(result).map((p) => (
            <AgentIcon
              key={p.player}
              name={p.player.slice(3)}
              zh={p.name}
              lang={lang}
              size={24}
              team="ally"
            />
          ))}{" "}
        {value}
      </p>
    </section>
  );
}

function IssueChips({
  result,
  principle,
  rank,
  confidence,
}: {
  result: CoachResult;
  principle: Principle;
  rank: number;
  confidence: string;
}) {
  const lang = result.report.language;
  const t = (key: string) => text(lang, key);
  return (
    <header className="coach-chips">
      <span className="f-rank">{rank}</span>
      <span className="pill neutral">{t(`coach.topic.${principle.topic}`)}</span>
      {principle.source_kinds.map((kind) => (
        <span key={kind} className="pill neutral">
          {t(`coach.source_kind.${kind}`)}
        </span>
      ))}
      <span className="muted">{t(`coach.confidence_${confidence}`)}</span>
    </header>
  );
}

function PrincipleText({
  result,
  principle,
  stat,
}: {
  result: CoachResult;
  principle: Principle;
  stat: boolean;
}) {
  const lang = result.report.language;
  return (
    <section data-coach="principle">
      <h3>{text(lang, "coach.principle")}</h3>
      <p>{principle.text}</p>
      {principle.solo_queue_note && <p className="muted">{principle.solo_queue_note}</p>}
      <Sources id={principle.id} lang={lang} stat={stat} />
    </section>
  );
}

/** "下一场记住": each item scrolls to its issue card (text only in an export). */
function NextMatch({ result, stat }: { result: CoachResult; stat: boolean }) {
  const lang = result.report.language;
  return (
    <section className="card coach-section" data-coach="next">
      <h2>{text(lang, "coach.next_match")}</h2>
      <ol className="coach-next">
        {result.report.next_match.map((next, i) => (
          <li key={i} data-coach="next-item">
            {stat ? (
              <span className="coach-text">{next.text}</span>
            ) : (
              <button
                className="link coach-text"
                onClick={() =>
                  document.getElementById(`coach-issue-${next.issue}`)?.scrollIntoView({ block: "start" })
                }
              >
                {next.text}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** TA-6 A: the contract 2.1 report (TEAM_ASSESSMENT Part 4 "/coach AI 报告（2.1）", 5.1, 5.7). */
function Report21Body({
  result,
  controls,
}: {
  result: CoachResult21;
  controls?: ReplayControls;
}) {
  const { report, input } = result;
  const lang = report.language;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const stat = !controls;
  const empty = localIssuesEmpty(result);
  const more = localMore(result) ?? 0;
  const many = input.matches.length > 1;
  return (
    <div className="coach-report" lang={lang} data-contract="2.1">
      <Summary result={result} />
      <section className="coach-group" data-coach="issues">
        <h2 className="coach-group-title">{t("coach.section_issues")}</h2>
        {empty ? (
          <p className="card coach-section coach-none" data-coach="no-local-issues">
            {t("coach.no_local_issues")}
          </p>
        ) : (
          report.issues.map((issue, index) => {
            const principle = input.catalog.find((entry) => entry.id === issue.principle);
            if (!principle) return null;
            const reviewable = !!controls?.canReview?.(issue);
            return (
              <article
                key={issue.principle}
                id={`coach-issue-${index}`}
                data-coach="issue"
                data-principle={issue.principle}
                className={`card coach-section coach-issue ${index === 0 ? "lead" : ""}`}
              >
                <IssueChips result={result} principle={principle} rank={index + 1} confidence={issue.confidence} />
                <h2 className="coach-issue-title display coach-text">{issue.title}</h2>
                <div className="coach-issue-body">
                  <div className="coach-copy">
                    <section data-coach="observed">
                      <h3>{t(many ? "coach.observed_many" : "coach.observed")}</h3>
                      <p className="coach-text">{issue.observed}</p>
                    </section>
                    <section data-coach="why">
                      <h3>{t("coach.why")}</h3>
                      <p className="coach-text">{issue.why}</p>
                    </section>
                    <section className="coach-fix" data-coach="steps">
                      <h3>{t("coach.steps")}</h3>
                      <ol className="coach-steps">
                        {issue.steps.map((step, i) => (
                          <li key={i} className="coach-text">
                            {step}
                          </li>
                        ))}
                      </ol>
                    </section>
                    {issue.fix_you && (
                      <YouPart result={result} label={t("coach.you")} value={issue.fix_you} stat={stat} />
                    )}
                    <PrincipleText result={result} principle={principle} stat={stat} />
                  </div>
                  <PrincipleGrid result={result} principle={principle} controls={controls} large={index === 0} />
                </div>
                <Fold label={t("coach.evidence", { n: issue.evidence.length })} staticMode={stat}>
                  <Evidence result={result} tuples={issue.evidence} controls={controls} shown={[issue.replay]} />
                </Fold>
                <div className="ctl coach-actions">
                  <ReplayAction
                    result={result}
                    tuple={issue.replay}
                    controls={controls}
                    primary={index === 0}
                    asText
                  />
                  {reviewable && (
                    <button
                      type="button"
                      className="btn"
                      data-coach="review"
                      onClick={() => controls?.review?.(issue)}
                    >
                      {t("coach.review")}
                    </button>
                  )}
                </div>
                {reviewable && controls?.reopenLost && (
                  <p className="muted" data-coach="reopen-lost">
                    {t("coach.reopen_lost")}
                  </p>
                )}
              </article>
            );
          })
        )}
      </section>
      {!!report.strengths.length && (
        <section className="coach-group" data-coach="strengths">
          <h2 className="coach-group-title">{t("coach.section_strengths")}</h2>
          {report.strengths.map((strength, i) => {
            const principle = input.catalog.find((entry) => entry.id === strength.principle);
            const replay = result.strength_replays?.[i];
            return (
              <article
                key={strength.principle}
                data-coach="strength"
                data-principle={strength.principle}
                className="card coach-section coach-strength"
              >
                <header className="coach-chips">
                  <span className="coach-strength-mark" aria-hidden="true">
                    ◆
                  </span>
                  {principle && <span className="pill neutral">{t(`coach.topic.${principle.topic}`)}</span>}
                </header>
                <h2 className="coach-issue-title display coach-text">{strength.title}</h2>
                <div className="coach-copy">
                  <section data-coach="observed">
                    <h3>{t(many ? "coach.observed_many" : "coach.observed")}</h3>
                    <p className="coach-text">{strength.observed}</p>
                  </section>
                  <section data-coach="why">
                    <h3>{t("coach.why")}</h3>
                    <p className="coach-text">{strength.why}</p>
                  </section>
                  <section className="coach-fix coach-keep" data-coach="keep">
                    <h3>{t("coach.keep")}</h3>
                    <ol className="coach-steps">
                      {strength.keep.map((step, k) => (
                        <li key={k} className="coach-text">
                          {step}
                        </li>
                      ))}
                    </ol>
                  </section>
                  {strength.you && (
                    <YouPart result={result} label={t("coach.you")} value={strength.you} stat={stat} />
                  )}
                </div>
                <Fold label={t("coach.evidence", { n: strength.evidence.length })} staticMode={stat}>
                  <Evidence result={result} tuples={strength.evidence} controls={controls} shown={[replay]} />
                </Fold>
                {replay && (
                  <div className="ctl coach-actions">
                    <ReplayAction result={result} tuple={replay} controls={controls} asText />
                  </div>
                )}
              </article>
            );
          })}
        </section>
      )}
      {!empty && report.next_match.length > 0 && <NextMatch result={result} stat={stat} />}
      {more > 0 && (
        <p className="coach-local-more" data-coach="local-more" data-n={more}>
          {controls?.localRoute ? (
            <Link className="link" to={controls.localRoute}>
              {t("coach.local_more", { n: more })}
            </Link>
          ) : (
            t("coach.local_more", { n: more })
          )}
        </p>
      )}
      <Limits result={result} stat={stat} />
    </div>
  );
}

/** TA-6 C: the frozen 2.0 layout of an old saved report, labelled "旧版报告" (5.8): 2.0's own slots (observed, the
 *  principle, the team fix, your part), the 2.0 strengths card with its first evidence, always "下一场记住"; only 7.7
 *  replay buttons, no "回合复盘里看", no local-more line. It shares only the neutral parts with the 2.1 renderer. */
function LegacyReportBody({
  result,
  controls,
}: {
  result: CoachResult20;
  controls?: ReplayControls;
}) {
  const { report, input } = result;
  const lang = report.language;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const stat = !controls;
  return (
    <div className="coach-report" lang={lang} data-contract="2.0">
      <p className="banner coach-legacy" data-coach="legacy">
        <span className="pill warn">{t("coach.legacy")}</span> {t("coach.legacy_hint")}
      </p>
      <Summary result={result} />
      {report.issues.map((issue, index) => {
        const principle = input.catalog.find((entry) => entry.id === issue.principle);
        if (!principle) return null;
        return (
          <article
            key={issue.principle}
            id={`coach-issue-${index}`}
            data-coach="legacy-issue"
            data-principle={issue.principle}
            className={`card coach-section coach-issue ${index === 0 ? "lead" : ""}`}
          >
            <IssueChips result={result} principle={principle} rank={index + 1} confidence={issue.confidence} />
            <h2 className="coach-issue-title display coach-text">{issue.title}</h2>
            <div className="coach-issue-body">
              <div className="coach-copy">
                <section>
                  <h3>{t(input.matches.length === 1 ? "coach.observed" : "coach.observed_many")}</h3>
                  <p className="coach-text">{issue.observed}</p>
                </section>
                <PrincipleText result={result} principle={principle} stat={stat} />
                <section className="coach-fix">
                  <h3>{t("coach.fix_team")}</h3>
                  <p className="coach-text">{issue.fix_team}</p>
                </section>
                {issue.fix_you && (
                  <YouPart result={result} label={t("coach.fix_you")} value={issue.fix_you} stat={stat} />
                )}
              </div>
              <PrincipleGrid result={result} principle={principle} controls={controls} large={index === 0} />
            </div>
            <Fold label={t("coach.evidence", { n: issue.evidence.length })} staticMode={stat}>
              <Evidence result={result} tuples={issue.evidence} controls={controls} shown={[issue.replay]} />
            </Fold>
            <ReplayAction result={result} tuple={issue.replay} controls={controls} primary={index === 0} card />
          </article>
        );
      })}
      {!!report.strengths.length && (
        <section className="card coach-section coach-strengths">
          <h2>{t("coach.strengths")}</h2>
          {report.strengths.map((strength) => (
            <article key={strength.principle}>
              <h3 className="coach-text">
                <span aria-hidden="true">◆</span> {strength.title}
              </h3>
              <p className="coach-text">{strength.text}</p>
              <Evidence result={result} tuples={strength.evidence.slice(0, 1)} controls={controls} />
            </article>
          ))}
        </section>
      )}
      <NextMatch result={result} stat={stat} />
      <Limits result={result} stat={stat} />
    </div>
  );
}

export function CoachReportHeader({
  result,
  children,
}: {
  result: CoachResult;
  children: ReactNode;
}) {
  const { t, settings } = useApp();
  const matches = result.input.matches;
  const maps = mapList(
    matches.map((m) => m.map),
    settings.lang,
  );
  const score =
    matches.length === 1
      ? ` · ${matches[0].score.us} : ${matches[0].score.them}`
      : "";
  return (
    <header className="coach-toolbar">
      <h1>{t("coach.title")}</h1>
      <div className="coach-chips">
        {configParts(settings.lang, result.config).map((part, i) => (
          <span key={i} className="pill neutral" data-coach={i ? "config-choice" : undefined}>
            {part}
          </span>
        ))}
        <span className="pill neutral">{t("llm.ai_label")}</span>
        <span className="pill neutral">
          {t("coach.selection", { n: matches.length, maps })}
          {score}
        </span>
      </div>
      <div className="ctl">{children}</div>
    </header>
  );
}

export function coachExportFooter(result: CoachResult) {
  const lang = result.report.language;
  return text(lang, "coach.export_footer", {
    provider: providerLabel(lang, result.config.provider),
    model: result.config.model,
    date: reportDate(lang, result.created_at),
    version: result.input.catalog_version,
  });
}
