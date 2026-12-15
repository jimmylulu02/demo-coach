import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp } from "./state";
import { has } from "./i18n";
import {
  confidence,
  date,
  evidenceClock,
  fmtNum,
  fmtUnit,
  gapCount,
  metricKey,
  metricMax,
} from "./format";
import type { Finding, MatchFixture, Player, Ranking, Row } from "./types";
import type { Segment } from "./tactics";
import { AgentIcon, type AgentSize } from "./AgentIcon";
import { DEFAULT_PROVIDER, defaultModels, providerKeys } from "./providers";
import type { CoachProvider as Provider } from "./types";
export function Agent({
  name,
  team,
  size,
  iconTeam,
}: {
  name: string;
  team?: string;
  size?: AgentSize;
  iconTeam?: "ally" | "enemy";
}) {
  const { settings, matches } = useApp();
  const p = matches.flatMap((m) => m.players).find((p) => p.agent_en === name);
  const label = (
    <span
      className={`agent ${team ? "ag " + team : ""}`}
      title={settings.lang === "zh-CN" ? name : undefined}
    >
      {settings.lang === "en" ? name : (p?.agent_zh ?? name)}
    </span>
  );
  return size ? (
    <span className="agent-with-icon">
      <AgentIcon
        name={name}
        zh={p?.agent_zh ?? name}
        lang={settings.lang}
        team={iconTeam}
        size={size}
      />
      {label}
    </span>
  ) : (
    label
  );
}
export function Segments({
  segments,
  ally,
}: {
  segments: Segment[];
  ally: string;
}) {
  return (
    <>
      {segments.map((s, i) =>
        typeof s === "string" ? (
          <span key={i}>{s}</span>
        ) : (
          <Agent
            key={i}
            name={s.agent_en}
            team={s.team === ally ? "ally" : "enemy"}
          />
        ),
      )}
    </>
  );
}
export function TeamName({
  team,
  ally,
  long = false,
}: {
  team: string;
  ally: string;
  long?: boolean;
}) {
  const { t } = useApp();
  const relative = team === ally ? "ally" : "enemy";
  return (
    <>
      <span className={`tdot ${relative}`} />
      {t(`team.${relative}${long ? "_long" : ""}`)}
    </>
  );
}
export function PlayerName({
  p,
  ally,
  size,
}: {
  p: Player;
  ally: string;
  size?: AgentSize;
}) {
  return (
    <>
      <TeamName team={p.team} ally={ally} />{" "}
      <Agent
        name={p.agent_en}
        size={size}
        iconTeam={p.team === ally ? "ally" : "enemy"}
      />
    </>
  );
}
export function Flags({ m }: { m: MatchFixture }) {
  const { t } = useApp();
  return (
    <>
      {m.match.flags
        .filter((f: string) => f !== "unranked_player_in_competitive")
        .map((f: string) => (
          <span key={f} className="pill warn" title={t(`flag.${f}_tip`)}>
            {t(`flag.${f}`)}
          </span>
        ))}
    </>
  );
}
export function MatchHeader({
  m,
  player,
}: {
  m: MatchFixture;
  player?: Player;
}) {
  const { settings, t, allyTeam } = useApp();
  const a = allyTeam(m, player);
  return (
    <div className="card match-head">
      <div>
        <h1 className="map">
          {m.match[settings.lang === "en" ? "map_en" : "map_zh"]}
        </h1>
        <div className="meta">
          {t(`queue.${m.match.queue_inferred}`)} ·{" "}
          {date(m.match.started_at, settings.lang, true)} ·{" "}
          {t("scoreboard.rounds", { n: m.match.rounds_played })} ·{" "}
          {t("scoreboard.minutes", {
            n: Math.round(m.match.duration_ms / 60000),
          })}
          <Flags m={m} />
        </div>
      </div>
      <Score m={m} ally={a} />
    </div>
  );
}
export function Score({ m, ally }: { m: MatchFixture; ally: string }) {
  const { t } = useApp();
  const own = m.match[ally === "Blue" ? "blue_score" : "red_score"];
  const opp = m.match[ally === "Blue" ? "red_score" : "blue_score"];
  return (
    <div className="score">
      <span className="ally">{own}</span>
      <small>
        {t("team.ally")} : {t("team.enemy")}
      </small>
      <span className="enemy">{opp}</span>
    </div>
  );
}
export function Button({
  children,
  onClick,
  primary = false,
  disabled = false,
  danger = false,
}: {
  children: ReactNode;
  onClick?: () => void;
  primary?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      className={`btn ${primary ? "primary" : ""} ${danger ? "danger" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}
export function MetricBar({ f }: { f: Finding }) {
  const { t, settings } = useApp();
  const max = metricMax(f.primary_metric, f.value, f.peer);
  const value = 4 + (92 * f.value) / max,
    peer = 4 + (92 * f.peer) / max;
  const color = `var(--dc-${f.kind})`;
  return (
    <div className="mbar">
      <div className="m-label">
        {t(`problems:metric.${f.primary_metric.replaceAll(".", "_")}`)}
      </div>
      <svg
        height="22"
        role="img"
        aria-label={`${fmtUnit(f.primary_metric, f.value, settings.lang)} / ${fmtUnit(f.primary_metric, f.peer, settings.lang)}`}
      >
        <rect x="4%" y="9" width="92%" height="4" fill="var(--dc-surface-3)" />
        <rect
          x={`${Math.min(value, peer)}%`}
          y="9"
          width={`${Math.abs(value - peer)}%`}
          height="4"
          fill={color}
          opacity=".55"
        />
        <line
          x1={`${peer}%`}
          x2={`${peer}%`}
          y1="3"
          y2="19"
          stroke="var(--dc-text)"
          strokeWidth="2"
        />
        <circle
          cx={`${value}%`}
          cy="11"
          r="6"
          fill={color}
          stroke="var(--dc-surface)"
          strokeWidth="2"
        />
      </svg>
      <div className="legend">
        <span>
          <i className="you-k" style={{ background: color }} />
          {t("report.you")}{" "}
          <b>{fmtUnit(f.primary_metric, f.value, settings.lang)}</b>
        </span>
        <span>
          <i className="lob-k" />
          {t("report.lobby")}{" "}
          <b>{fmtUnit(f.primary_metric, f.peer, settings.lang)}</b>
        </span>
        <span className="faint">
          {t(`report.better_${f.better}`)} · 0–
          {fmtUnit(f.primary_metric, max, settings.lang)}
        </span>
      </div>
    </div>
  );
}
export function findingText(
  f: Finding,
  kind: "problem" | "strength",
  t: (k: string, v?: Row) => string,
  lang: "en" | "zh-CN",
) {
  const key = `${kind}.${f.family}.why_by_metric.${metricKey(f.primary_metric)}`;
  return t(
    `problems:${has(lang, `problems:${key}`) ? key : `${kind}.${f.family}.why`}`,
    {
      value: fmtNum(f.primary_metric, f.value),
      peer: fmtNum(f.primary_metric, f.peer),
      n: f.n_total,
    },
  );
}
function Evidence({
  examples,
  m,
  ally,
  account,
}: {
  examples: Row[];
  m?: MatchFixture;
  ally: string;
  account?: string;
}) {
  const { t, settings, matches } = useApp();
  if (!examples.length)
    return <p className="ev-empty">{t("report.evidence_none")}</p>;
  return (
    <ul className={`evidence ${m ? "" : "wide"}`}>
      {examples.map((e, i) => {
        const match = m ?? matches.find((x) => x.id === e.match_id);
        if (!match) return null;
        const r = match.rounds.find((r) => r.round_number === e.round_number)!;
        const clock = evidenceClock(e.time_ms, r.buy_end_ms);
        const other = e.other_player
          ? match.players.find((p) => p.key === e.other_player)
          : undefined;
        const digits = ["moving_shot", "early_shot_while_stopping"].includes(
          e.event_type,
        )
          ? (e.value / 100).toFixed(1)
          : ["long_spray", "solo_buy", "solo_save"].includes(e.event_type)
            ? Math.round(e.value)
            : Number(e.value).toFixed(1);
        const marker = "\uFFF0";
        const description = t(`evidence.${e.event_type}`, {
          value: digits,
          other: marker,
        });
        const parts = description.split(marker);
        return (
          <li key={i}>
            {!m && (
              <span className="ev-match">
                {match.match[settings.lang === "en" ? "map_en" : "map_zh"]} ·{" "}
                {date(match.match.started_at, settings.lang)}
              </span>
            )}
            <span className="ev-when">
              {t("report.round_time", {
                round: e.round_number + 1,
                clock: clock ?? t("report.buy_phase"),
              })}
            </span>
            <span>
              {parts[0]}
              {parts.length > 1 && (
                <>
                  {other && (
                    <PlayerName
                      p={other}
                      ally={
                        m
                          ? ally
                          : (match.players.find((p) => p.account === account)
                              ?.team ?? ally)
                      }
                    />
                  )}
                  {parts[1]}
                </>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
export function TrendChart({
  f,
  staticMode = false,
}: {
  f: Pick<
    Finding,
    "trend" | "better" | "kind" | "primary_metric" | "recurrence" | "matches"
  >;
  staticMode?: boolean;
}) {
  const { t, settings, matches } = useApp();
  const listId = useId();
  const lang = settings.lang;
  const points = [...(f.trend ?? [])].sort((a, b) =>
    (
      matches.find((m) => m.id === a.match_id)?.match.started_at ?? a.match_id
    ).localeCompare(
      matches.find((m) => m.id === b.match_id)?.match.started_at ?? b.match_id,
    ),
  );
  const gap = (p: (typeof points)[number]) =>
    f.better === "higher" ? p.peer - p.value : p.value - p.peer;
  const max = Math.max(...points.map((p) => Math.abs(gap(p))), Number.EPSILON);
  // One local text row per match: the chart's accessible text version, also
  // printed in exports where nobody can hover a bar (DESIGN 7.9 accessibility).
  const rows = points.map((p) => {
    const match = matches.find((m) => m.id === p.match_id);
    const vars = {
      map: match?.match[lang === "en" ? "map_en" : "map_zh"] ?? "",
      date: match ? date(match.match.started_at, lang) : "",
      value: fmtUnit(f.primary_metric, p.value, lang),
      peer: fmtUnit(f.primary_metric, p.peer, lang),
      n: p.n,
    };
    return {
      p,
      tip: t("runtime.trend_tip", vars),
      text: t("combined.trend_row", vars).trim(),
    };
  });
  return (
    <div className="trend">
      <span className="label">{t("combined.trend")}</span>
      <svg
        role="img"
        aria-label={t("combined.trend")}
        aria-describedby={listId}
        viewBox={`0 0 ${Math.max(20, points.length * 20)} 52`}
        style={{ width: Math.max(20, points.length * 20) }}
      >
        <line x1="0" x2="100%" y1="26" y2="26" stroke="var(--dc-line)" />
        {rows.map(({ p, tip }, i) => {
          const g = gap(p),
            height = Math.max(1.5, (Math.abs(g) / max) * 22);
          return (
            <rect
              key={p.match_id}
              data-trend-match={staticMode ? undefined : p.match_id}
              x={3 + i * 20}
              y={g >= 0 ? 26 - height : 26}
              width="14"
              height={height}
              fill={g > 0 ? `var(--dc-${f.kind})` : "var(--dc-text-3)"}
            >
              <title>{tip}</title>
            </rect>
          );
        })}
      </svg>
      <ul
        id={listId}
        className={`trend-values ${staticMode ? "" : "sr-only"}`}
        aria-label={t("combined.trend_values")}
      >
        {rows.map(({ p, text }) => (
          <li key={p.match_id}>{text}</li>
        ))}
      </ul>
      <div className="t-cap">
        {t("combined.recurrence", {
          bad: Math.round(f.recurrence * f.matches),
          of: f.matches,
        })}{" "}
        · {t("combined.trend_legend")}
      </div>
    </div>
  );
}
export function FindingCard({
  f,
  ranking,
  m,
  ally,
  account,
  staticMode = false,
}: {
  staticMode?: boolean;
  f: Finding;
  ranking: Ranking;
  m?: MatchFixture;
  ally: string;
  account?: string;
}) {
  const { t, settings } = useApp();
  const [expanded, setExpanded] = useState(staticMode || f.kind === "problem");
  const [evidence, setEvidence] = useState(staticMode);
  const examples = ranking.examples
    .filter((e) => e.family === f.family)
    .slice(0, 5);
  const conf = confidence(f.n_total, f.min_n);
  const dots = conf === "high" ? 3 : conf === "medium" ? 2 : 1;
  return (
    <article className={`card finding k-${f.kind}`}>
      <div className="f-head">
        <span className="f-rank">{f.rank}</span>
        <span className={`pill k-${f.kind}`}>{t(`report.kind_${f.kind}`)}</span>
        <span className="f-family">{t(`problems:family.${f.family}`)}</span>
        <span className="gauge" title={`s = ${f.s.toFixed(2)}`}>
          <span>{t("report.severity")}</span>
          {Array.from({ length: 5 }, (_, i) => (
            <i key={i} className={i < gapCount(f.s) ? "on" : ""} />
          ))}
        </span>
      </div>
      <h3 className="f-title">{t(`problems:${f.kind}.${f.family}.title`)}</h3>
      <MetricBar f={f} />
      {!m && <TrendChart f={f} staticMode={staticMode} />}
      {expanded && (
        <>
          <p className="f-why">{findingText(f, "problem", t, settings.lang)}</p>
          {staticMode && (
            <Evidence examples={examples} m={m} ally={ally} account={account} />
          )}
          <div className="f-fix">
            <span className="label">{t("report.fix")}</span>
            <p>{t(`problems:problem.${f.family}.fix`)}</p>
          </div>
          {f.supporting.length > 0 && (
            <div className="related">
              <span>{t("report.related")}</span>
              {f.supporting.map((s) => (
                <span key={s.metric_id}>
                  {t(`problems:metric.${s.metric_id.replaceAll(".", "_")}`)}{" "}
                  <b>
                    {fmtUnit(s.metric_id, s.value, settings.lang)} /{" "}
                    {fmtUnit(s.metric_id, s.peer, settings.lang)}
                  </b>
                </span>
              ))}
            </div>
          )}
        </>
      )}
      <div className="f-foot">
        <span className={`conf conf-${conf}`} title={t("report.conf_tip")}>
          {t("report.confidence")} <b>{t(`report.conf_${conf}`)}</b>
          <span className="conf-dots">
            {[0, 1, 2].map((i) => (
              <i key={i} className={i < dots ? "on" : ""} />
            ))}
          </span>
        </span>
        <span>{t("report.sample", { n: f.n_total })}</span>
        {!m && <span>{t("report.matches", { n: f.matches })}</span>}
        <span className="grow" />
        {!staticMode && f.kind === "weak" && (
          <button
            className="link"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t("report.why_fix_toggle")} ▾
          </button>
        )}
        {/* P5-3 (P5-2 proposal 3): no dropdown that opens onto nothing; 0 moments is said in place */}
        {!staticMode && examples.length === 0 && (
          <span className="ev-none" data-evidence="none" title={t("report.evidence_none")}>
            {t("report.evidence_zero")}
          </span>
        )}
        {!staticMode && examples.length > 0 && (
          <button
            className="link"
            aria-expanded={evidence}
            onClick={() => setEvidence(!evidence)}
          >
            {t("report.evidence")} ·{" "}
            {t("report.evidence_count", { n: examples.length })} ▾
          </button>
        )}
      </div>
      {!staticMode && evidence && examples.length > 0 && (
        <Evidence examples={examples} m={m} ally={ally} account={account} />
      )}
    </article>
  );
}
export function Overview({
  ranking,
  m,
  p,
  ally,
  account,
  staticMode = false,
}: {
  staticMode?: boolean;
  ranking: Ranking;
  m?: MatchFixture;
  p?: Player;
  ally: string;
  account?: string;
}) {
  const { t, settings } = useApp();
  const [open, setOpen] = useState("");
  const StrengthTag = staticMode ? "div" : "button";
  const findings = ranking.ranked
    .filter((f) => f.kind !== "strength")
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 3);
  const strengths = ranking.ranked
    .filter((f) => f.kind === "strength")
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 3);
  const problem = findings.find((f) => f.kind === "problem");
  const summary = problem
    ? t(m ? "report.summary_top" : "report.summary_top_combined", {
        title: "\uFFF0",
      })
    : findings.length
      ? t("problems:summary.no_clear_problem", {
          areas: findings
            .map((f) => t(`problems:family.${f.family}`))
            .join(t("common.list_sep")),
        })
      : t(m ? "report.summary_clean" : "report.summary_clean_combined");
  return (
    <>
      <p className="summary">
        {problem ? (
          <>
            {summary.split("\uFFF0")[0]}
            <b>{t(`problems:problem.${problem.family}.title`)}</b>
            {summary.split("\uFFF0")[1]}
          </>
        ) : (
          summary
        )}
      </p>
      <div className="overview">
        <div className="col">
          <div className="sec-title">
            <h2>{t("report.issues")}</h2>
            <span className="faint">{findings.length}</span>
          </div>
          {findings.map((f) => (
            <FindingCard
              key={f.family}
              f={f}
              staticMode={staticMode}
              ranking={ranking}
              account={account}
              m={m}
              ally={ally}
            />
          ))}
          {!findings.length && (
            <p className="muted">{t("report.no_findings")}</p>
          )}
        </div>
        <aside className="col">
          <h2 className="sec-title strengths-title">{t("report.strengths")}</h2>
          <div className="strengths">
            {strengths.length ? (
              strengths.map((f) => (
                <div key={f.family}>
                  <StrengthTag
                    className="schip"
                    aria-expanded={staticMode ? undefined : open === f.family}
                    onClick={() => setOpen(open === f.family ? "" : f.family)}
                  >
                    <span className="s-mark" />
                    <span>
                      <span className="s-title">
                        {t(`problems:strength.${f.family}.title`)}
                      </span>
                      <br />
                      <small className="faint">
                        {t(`problems:family.${f.family}`)}
                      </small>
                    </span>
                    <span className="s-val">
                      {fmtUnit(f.primary_metric, f.value, settings.lang)} /{" "}
                      {fmtUnit(f.primary_metric, f.peer, settings.lang)}
                    </span>
                  </StrengthTag>
                  {(staticMode || open === f.family) && (
                    <div className="s-body k-strength">
                      <MetricBar f={f} />
                      {findingText(f, "strength", t, settings.lang)}
                    </div>
                  )}
                </div>
              ))
            ) : (
              <p className="muted">
                {t(m ? "report.no_strengths" : "report.no_strengths_combined")}
              </p>
            )}
          </div>
          {m && p && (
            <>
              <h2 className="sec-title">{t("report.stats")}</h2>
              <div className="card stats">
                <div className="full">
                  <span className="label">{t("report.stat_agent")}</span>
                  <div>
                    <Agent
                      name={p.agent_en}
                      size={32}
                      iconTeam={p.team === ally ? "ally" : "enemy"}
                    />{" "}
                    · {t(`role.${p.agent_role}`)}
                  </div>
                </div>
                {[
                  ["kda", `${p.kills} / ${p.deaths} / ${p.assists}`],
                  [
                    "rounds",
                    `${m.match[ally === "Blue" ? "blue_score" : "red_score"]} – ${m.match[ally === "Blue" ? "red_score" : "blue_score"]}`,
                  ],
                  ["acs", Math.round(p.acs)],
                  ["adr", Math.round(p.adr)],
                  ["hs", `${p.headshot_pct.toFixed(1)}%`],
                ].map(([key, value]) => (
                  <div key={key}>
                    <div className="label">{t(`report.stat_${key}`)}</div>
                    <div className="v">{value}</div>
                  </div>
                ))}
              </div>
            </>
          )}
        </aside>
      </div>
    </>
  );
}
export interface StripCell {
  round: number;
  tag: string;
  hit: boolean | null;
  won: boolean;
  label: string;
}
// DESIGN 5.15: neutral judgments and team-coloured winner bars for applicable rounds.
export function RoundStrip({
  groups,
  hitWord,
  missWord,
  naWord,
  cellProps,
  staticMode = false,
  htmlCells = false,
  highlight,
  marks,
  winWord,
  lossWord,
}: {
  groups: { title?: string; cells: StripCell[] }[];
  hitWord: string;
  missWord: string;
  naWord?: string;
  /** The legend's round win / loss words when the grid is not in the UI language (the AI report, TA-6). */
  winWord?: string;
  lossWord?: string;
  cellProps?: (cell: StripCell) => Record<string, unknown> | undefined;
  staticMode?: boolean;
  /** P5-5: a static strip drawn as the app's cells (plain spans, no controls) instead of the fixed 14-a-row SVG, so the
   *  export's CSS can lay it out like the app's layout B (the AI report export; the team section keeps its SVG). */
  htmlCells?: boolean;
  /** A round cited by an assessment card: its cell is marked (TEAM_ASSESSMENT Part 4, item 2). */
  highlight?: number;
  /** TA-4 proto r1: the selected player's key rounds (part B "我自己"), marked ◆ in this team's grid. */
  marks?: number[];
}) {
  const { t } = useApp();
  const legend = (
    <div className="rstrip-legend">
      <span>
        <i className="rcell-key done" aria-hidden="true">
          1
        </i>
        {hitWord}
      </span>
      <span>
        <i className="rcell-key" aria-hidden="true">
          1
        </i>
        {missWord}
      </span>
      {naWord && (
        <span>
          <i className="rcell-key na" aria-hidden="true">
            1
          </i>
          {naWord}
        </span>
      )}
      <span>
        <i className="rcell-key won-ally" />
        {winWord ?? t("coach.round_win")}
      </span>
      <span>
        <i className="rcell-key won-enemy" />
        {lossWord ?? t("coach.round_loss")}
      </span>
    </div>
  );
  if (staticMode && !htmlCells) {
    const perRow = 14;
    return (
      <div className="rstrip">
        {groups.map((g, gi) => {
          const rows = Math.max(1, Math.ceil(g.cells.length / perRow));
          return (
            <div key={gi} className="rstrip-group">
              {g.title && <div className="rstrip-title">{g.title}</div>}
              <svg
                role="img"
                aria-label={g.cells.map((c) => c.label).join("; ")}
                width={Math.min(g.cells.length, perRow) * 38}
                height={rows * 48}
                viewBox={`0 0 ${Math.min(g.cells.length, perRow) * 38} ${rows * 48}`}
              >
                {g.cells.map((c, i) => {
                  const x = (i % perRow) * 38 + 1,
                    y = Math.floor(i / perRow) * 48 + 1;
                  if (c.hit === null)
                    return (
                      <text
                        key={i}
                        x={x + 17}
                        y={y + 17}
                        textAnchor="middle"
                        className="svg-cell-n na"
                      >
                        {c.round}
                      </text>
                    );
                  const state = c.hit ? " done" : "";
                  return (
                    <g key={i}>
                      <rect
                        x={x}
                        y={y}
                        width="34"
                        height="42"
                        rx="2"
                        className={`svg-cell${state}`}
                      />
                      <rect
                        x={x}
                        y={y + 38}
                        width="34"
                        height="4"
                        className={c.won ? "svg-ally" : "svg-enemy"}
                      />
                      <text
                        x={x + 17}
                        y={y + 17}
                        textAnchor="middle"
                        className={`svg-cell-n${state}`}
                      >
                        {c.round}
                      </text>
                      <text
                        x={x + 17}
                        y={y + 31}
                        textAnchor="middle"
                        className={`svg-cell-t${state}`}
                      >
                        {c.tag}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          );
        })}
        {legend}
      </div>
    );
  }
  return (
    <div className="rstrip">
      {groups.map((g, gi) => (
        <div key={gi} className="rstrip-group">
          {g.title && <div className="rstrip-title">{g.title}</div>}
          <div className="rstrip-cells">
            {g.cells.map((c, i) => {
              if (c.hit === null)
                return (
                  <span
                    key={i}
                    className={`rcell na${c.round === highlight ? " hl" : ""}${marks?.includes(c.round) ? " mine" : ""}`}
                    data-round={c.round}
                    role="img"
                    aria-label={c.label}
                    title={c.label}
                  >
                    <b>{c.round}</b>
                  </span>
                );
              const result = c.won ? "won-ally" : "won-enemy";
              if (staticMode)
                return (
                  <span key={i} className={`rcell ${c.hit ? "done" : ""} ${result}`} data-round={c.round} role="img" aria-label={c.label} title={c.label}>
                    <b>{c.round}</b>
                    <small>{c.tag}</small>
                  </span>
                );
              const props = cellProps?.(c);
              return (
                <button
                  key={i}
                  type="button"
                  className={`rcell ${c.hit ? "done" : ""} ${result}${c.round === highlight ? " hl" : ""}${marks?.includes(c.round) ? " mine" : ""}`}
                  data-round={c.round}
                  aria-current={c.round === highlight ? "true" : undefined}
                  aria-label={c.label}
                  disabled={!props}
                  {...props}
                >
                  <b>{c.round}</b>
                  <small>{c.tag}</small>
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {legend}
    </div>
  );
}

/** The App's own tooltip for an icon-only mark (TA-6 phase 2, user review 2026-12-05): a native `title` shows late,
 *  says little and may not show in the macOS WebView. The mark is focusable; the tip shows at once on hover, keyboard
 *  focus or a tap, hides on leave, blur, Escape or scroll, and is placed inside the window (below the mark, above it
 *  when there is no room). It renders on <body>, so the sidebar's overflow cannot clip it; the theme lives on <html>. */
export function TipMark({
  className,
  label,
  lines,
  data,
  children,
}: {
  className: string;
  label: string;
  /** one paragraph each; `key` becomes the line's `data-tip-line` */
  lines: { key: string; text: string }[];
  data?: Record<`data-${string}`, string | number>;
  children: ReactNode;
}) {
  const id = useId();
  const mark = useRef<HTMLSpanElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const text = lines.map((l) => l.text).join("\n");
  useLayoutEffect(() => {
    if (!open || !mark.current || !tip.current) return setAt(null);
    const margin = 8;
    const r = mark.current.getBoundingClientRect();
    const box = tip.current.getBoundingClientRect();
    const left = Math.max(margin, Math.min(r.left + r.width / 2 - box.width / 2, innerWidth - margin - box.width));
    const below = r.bottom + 6;
    const top =
      below + box.height <= innerHeight - margin ? below : Math.max(margin, r.top - 6 - box.height);
    setAt({ left, top });
  }, [open, text]);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    const scroll = (e: Event) => e.target !== tip.current && setOpen(false);
    document.addEventListener("keydown", key);
    document.addEventListener("scroll", scroll, true);
    addEventListener("resize", scroll);
    return () => {
      document.removeEventListener("keydown", key);
      document.removeEventListener("scroll", scroll, true);
      removeEventListener("resize", scroll);
    };
  }, [open]);
  return (
    <>
      <span
        ref={mark}
        className={`tip-mark ${className}`}
        role="img"
        tabIndex={0}
        aria-label={label}
        aria-describedby={open ? id : undefined}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
        {...data}
      >
        {children}
      </span>
      {open &&
        createPortal(
          <div
            ref={tip}
            id={id}
            role="tooltip"
            className="tip"
            style={at ? { left: at.left, top: at.top } : { left: 0, top: 0, visibility: "hidden" }}
          >
            {lines.map((line) => (
              <p key={line.key} data-tip-line={line.key}>
                {line.text}
              </p>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}

/** AI2-9: the "Tested" / "Untested" tag after a provider's name (from llm/providers.json `tested`), its one-line
 *  explanation on hover, and "Recommended" on the default provider when `recommend` is set (the Settings picker). */
export function ProviderTag({ provider, recommend = false }: { provider: Provider; recommend?: boolean }) {
  const { t } = useApp();
  const keys = providerKeys(provider);
  return (
    <>
      {recommend && provider === DEFAULT_PROVIDER && (
        <span className="pill neutral provider-tag" data-provider-tag="recommended">
          {t("llm.provider_recommended")}
        </span>
      )}
      <span
        className={`pill provider-tag ${keys.tested ? "neutral" : "warn"}`}
        data-provider-tag={keys.tested ? "tested" : "untested"}
        title={t(keys.help, { model: defaultModels[provider] })}
      >
        {t(keys.tag)}
      </span>
    </>
  );
}
