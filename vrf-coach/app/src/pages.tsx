import { coachLink } from "./coach-model";
import { ExportButton } from "./export";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { useApp } from "./state";
import {
  cacheAction,
  cacheInfo,
  combinedReport,
  native,
  pickFiles,
} from "./backend";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Agent,
  Button,
  Flags,
  MatchHeader,
  Overview,
  PlayerName,
  Score,
  TeamName,
} from "./components";
import { date } from "./format";
import { Rounds } from "./rounds";
import { RoundDualReplay } from "./round-dual-replay";
import { CoachPage } from "./coach";
import { AssessmentSection, useMergedAssessment } from "./teamwork-assessment";
import type { MatchFixture, Player, Ranking } from "./types";
const safeFilename = (name: string) =>
  name
    .replace(
      /([a-f\d]{8})-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{8}([a-f\d]{4})/gi,
      "$1…$2",
    )
    .replace(/^(.{8}).*(.{4}\.vrf)$/i, "$1…$2");
export function ImportPage() {
  const { t, jobs, setJobs, over, matches, addFiles, cancelFile, settings } =
    useApp();
  const input = useRef<HTMLInputElement>(null);
  const running = jobs.filter((j) =>
    ["queued", "reading", "analyzing"].includes(j.status),
  );
  async function pick() {
    if (native) addFiles(await pickFiles());
    else input.current?.click();
  }
  return (
    <>
      <input
        ref={input}
        hidden
        type="file"
        multiple
        accept=".vrf"
        onChange={(e) =>
          addFiles(Array.from(e.target.files ?? [], (f) => f.name))
        }
      />
      <div
        className={`drop ${jobs.length ? "compact" : ""} ${over ? "over" : ""}`}
      >
        <svg
          className="reticle"
          viewBox="0 0 72 72"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
        >
          <path d="M23 9H9V23M49 9H63V23M9 49V63H23M63 49V63H49M36 22V50M22 36H50" />
          <circle cx="36" cy="36" r="10" />
        </svg>
        {!jobs.length ? (
          <>
            <h1>{t(over ? "drop.over" : "drop.title")}</h1>
            <p>{t("drop.subtitle")}</p>
          </>
        ) : (
          <p>
            <b>{t(over ? "drop.over" : "drop.add_more")}</b> ·{" "}
            {t("drop.subtitle")}
          </p>
        )}
        <Button primary={!jobs.length} onClick={() => void pick()}>
          {t("drop.pick")}
        </Button>
        {/* POL-1: first-time users find the illustrated guide from the empty import page */}
        {!jobs.length && (
          <Link className="link guide-first" to="/guide">
            {t("guide.import_link")}
          </Link>
        )}
      </div>
      {jobs.length > 0 && (
        <section className="card">
          <div className="list-head">
            <b>{t("drop.files", { n: jobs.length })}</b>
            <small className="muted grow">
              {t("drop.summary", {
                done: jobs.filter((j) => j.status === "done").length,
                running: running.length,
                failed: jobs.filter((j) => j.status === "failed").length,
              })}
            </small>
            {running.length > 0 && (
              <button
                className="btn ghost"
                onClick={() => running.forEach((j) => cancelFile(j.file_id))}
              >
                {t("drop.cancel_all")}
              </button>
            )}
          </div>
          <ul className="files">
            {[...jobs]
              .sort(
                (a, b) =>
                  Number(a.status === "done") - Number(b.status === "done") ||
                  (b.fixture?.match.started_at ?? "").localeCompare(
                    a.fixture?.match.started_at ?? "",
                  ),
              )
              .map((j) => (
                <li key={j.file_id} className="frow">
                  <div className="f-name">
                    <b>
                      {j.fixture
                        ? `${j.fixture.match[settings.lang === "en" ? "map_en" : "map_zh"]} · ${j.fixture.match[j.fixture.players.find((p) => p.account === settings.me)?.team === "Red" ? "red_score" : "blue_score"]}:${j.fixture.match[j.fixture.players.find((p) => p.account === settings.me)?.team === "Red" ? "blue_score" : "red_score"]} · ${t("queue." + j.fixture.match.queue_inferred)}`
                        : safeFilename(j.name)}
                    </b>
                    <small>
                      {j.fixture
                        ? date(
                            j.fixture.match.started_at,
                            settings.lang,
                            true,
                          ) + " · "
                        : ""}
                      {safeFilename(j.name)}
                    </small>
                    {j.fixture && (
                      <div className="f-flags">
                        <Flags m={j.fixture} />
                      </div>
                    )}
                  </div>
                  <div className="fstat" aria-live="polite">
                    <span className={`st ${j.status}`}>
                      {j.status === "failed" ? "✕ " : ""}
                      {t("file." + j.status)}{" "}
                      {["reading", "analyzing"].includes(j.status)
                        ? `${j.pct}%`
                        : ""}
                    </span>
                    {["reading", "analyzing", "queued"].includes(j.status) && (
                      <div
                        className="prog"
                        role="progressbar"
                        aria-valuenow={j.pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={t("file." + j.status)}
                      >
                        <i style={{ width: j.pct + "%" }} />
                      </div>
                    )}
                    {j.error && (
                      <small className="err">
                        {t(`error.${j.error.code}`, {
                          build: j.error.build ?? "",
                          detail: j.error.detail ?? "",
                        })}
                      </small>
                    )}
                  </div>
                  <div>
                    {["queued", "reading", "analyzing"].includes(j.status) ? (
                      <button
                        className="btn ghost"
                        onClick={() => cancelFile(j.file_id)}
                      >
                        {t("file.cancel")}
                      </button>
                    ) : j.status === "done" && j.fixture ? (
                      <Link
                        className="btn"
                        to={`/match/${j.fixture.id}/scoreboard`}
                      >
                        {t("file.open")}
                      </Link>
                    ) : (
                      <>
                        <button
                          className="btn ghost"
                          onClick={() =>
                            setJobs((old) =>
                              old.filter((f) => f.file_id !== j.file_id),
                            )
                          }
                        >
                          {t("file.remove")}
                        </button>
                        {j.error?.code === "internal" && (
                          <button
                            className="btn"
                            onClick={() => {
                              setJobs((old) =>
                                old.filter((f) => f.file_id !== j.file_id),
                              );
                              addFiles([j.path]);
                            }}
                          >
                            {t("file.retry")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </li>
              ))}
          </ul>
        </section>
      )}
    </>
  );
}
export function Scoreboard({ m }: { m: MatchFixture }) {
  const { settings, setSettings, t, selection, mePlayer, allyTeam } = useApp();
  const navigate = useNavigate();
  const selected = selection(m);
  const ally = allyTeam(m);
  const me = mePlayer(m);
  const teams = [
    me?.team ?? m.match.winning_team ?? "Blue",
    me?.team === "Red"
      ? "Blue"
      : me?.team === "Blue"
        ? "Red"
        : m.match.winning_team === "Blue"
          ? "Red"
          : "Blue",
  ];
  function select(p: Player) {
    setSettings((old) => ({
      ...old,
      selected: {
        ...old.selected,
        [m.id]: selected.includes(p.key)
          ? selected.filter((k) => k !== p.key)
          : [...selected, p.key],
      },
    }));
  }
  return (
    <>
      <MatchHeader m={m} />
      <p className="hint">ⓘ {t("scoreboard.hint")}</p>
      <section className="card tbl-wrap">
        <table className="sb">
          <thead>
            <tr>
              <th />
              <th>{t("scoreboard.col_agent")}</th>
              {["kda", "acs", "adr", "hs", "me"].map((k) => (
                <th className="n" key={k}>
                  {t(`scoreboard.col_${k}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {teams.map((team) => (
              <Fragment key={team}>
                <tr className="team-row">
                  <td colSpan={7}>
                    <TeamName team={team} ally={ally} /> ·{" "}
                    {m.match[team === "Blue" ? "blue_score" : "red_score"]}{" "}
                    <span className={`res ${team === ally ? "ally" : "enemy"}`}>
                      {t(
                        team === m.match.winning_team
                          ? "common.won"
                          : "common.lost",
                      )}
                    </span>{" "}
                    {me?.team === team && (
                      <span className="pill neutral">
                        {t("scoreboard.your_team")}
                      </span>
                    )}
                  </td>
                </tr>
                {m.players
                  .filter((p) => p.team === team)
                  .sort((a, b) => b.acs - a.acs)
                  .map((p) => (
                    <tr
                      key={p.key}
                      className={selected.includes(p.key) ? "sel" : ""}
                      onClick={() => select(p)}
                    >
                      <td>
                        <input
                          className="cbox"
                          type="checkbox"
                          checked={selected.includes(p.key)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() => select(p)}
                          aria-label={`${t("scoreboard.col_agent")} ${settings.lang === "en" ? p.agent_en : p.agent_zh}`}
                        />
                      </td>
                      <td>
                        <Agent
                          name={p.agent_en}
                          size={24}
                          iconTeam={p.team === ally ? "ally" : "enemy"}
                        />
                        <small className="role">
                          {t(`role.${p.agent_role}`)}
                        </small>{" "}
                        {p.account === settings.me && (
                          <span className="pill neutral">
                            {t("scoreboard.me_badge")}
                          </span>
                        )}
                      </td>
                      <td className="n">
                        {p.kills} / {p.deaths} / {p.assists}
                      </td>
                      <td className="n">{Math.round(p.acs)}</td>
                      <td className="n">{Math.round(p.adr)}</td>
                      <td className="n">{p.headshot_pct.toFixed(1)}%</td>
                      <td className="n">
                        <button
                          className="star"
                          aria-label={`${t("scoreboard.me_tip")} · ${settings.lang === "en" ? p.agent_en : p.agent_zh}`}
                          aria-pressed={p.account === settings.me}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSettings((old) => ({
                              ...old,
                              me: p.account,
                              selected: {
                                ...old.selected,
                                [m.id]: [...new Set([...selected, p.key])],
                              },
                            }));
                          }}
                        >
                          ★
                        </button>
                      </td>
                    </tr>
                  ))}
              </Fragment>
            ))}
          </tbody>
        </table>
        <div className="sticky-foot">
          <span className="muted">
            {t(
              selected.length
                ? "scoreboard.selected"
                : "scoreboard.select_none",
              { n: selected.length },
            )}
          </span>
          <Button
            primary
            disabled={!selected.length}
            onClick={() =>
              navigate(
                `/match/${m.id}/report/overview?player=${encodeURIComponent(selected.includes(me?.key ?? "") ? me!.key : selected[0])}`,
              )
            }
          >
            {t("scoreboard.open_report")}
          </Button>
        </div>
      </section>
    </>
  );
}
export function Report({ m, tab }: { m: MatchFixture; tab: string }) {
  const { settings, t, selection, allyTeam, mePlayer } = useApp();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const chosen = selection(m);
  // A valid player of the match named in ?player= (a "回合复盘里看" or key-round link) is shown even when they are
  // not ticked on the scoreboard; an unknown key falls back to the first ticked player (TA-4 phase 2 fix).
  const asked = m.players.find((p) => p.key === params.get("player"));
  // TA-4 fix 1: the AI tab and a round-review link open without the scoreboard gate. With no valid ?player= and
  // nobody ticked, the page shows the match's ★ me player, else the first player of the link's team (?team=),
  // else the match's first player.
  const opened =
    asked ??
    (!chosen.length && (tab === "ai" || tab === "review")
      ? (mePlayer(m) ??
        m.players.find((p) => p.team === params.get("team")) ??
        m.players[0])
      : undefined);
  const players = m.players.filter((p) => chosen.includes(p.key) || p === opened);
  const p = opened ?? players[0];
  if (!p) return <Scoreboard m={m} />;
  const ally = allyTeam(m, p);
  return (
    <>
      <header className="report-head">
        <Link className="crumb" to={`/match/${m.id}/scoreboard`}>
          ← {t("report.back")}
        </Link>
        <div className="report-title">
          <h1>{m.match[settings.lang === "en" ? "map_en" : "map_zh"]}</h1>
          <span className="muted">
            {m.match[ally === "Blue" ? "blue_score" : "red_score"]} :{" "}
            {m.match[ally === "Blue" ? "red_score" : "blue_score"]} ·{" "}
            {t("queue." + m.match.queue_inferred)} ·{" "}
            {date(m.match.started_at, settings.lang, true)}
          </span>
        </div>
        <ExportButton
          key={`${m.id}-${p.account}-${settings.lang}`}
          matches={[m]}
          account={p.account}
          ranking={m.ranking[p.key]}
        />
        <div className="players">
          {players.map((player) => (
            <button
              key={player.key}
              className="pchip"
              aria-pressed={p.key === player.key}
              onClick={() =>
                navigate(
                  `/match/${m.id}/report/${tab}?player=${encodeURIComponent(player.key)}`,
                )
              }
            >
              <PlayerName p={player} ally={ally} size={20} />
              {player.account === settings.me && (
                <span className="me">★ {t("scoreboard.me_badge")}</span>
              )}
            </button>
          ))}
        </div>
        <Tabs
          tab={tab}
          base={`/match/${m.id}/report`}
          query={`?player=${encodeURIComponent(p.key)}`}
        />
      </header>
      {m.match.flags.includes("kill_outlier") && (
        <div className="banner">⚠ {t("report.anomaly_banner")}</div>
      )}
      {tab === "ai" ? (
        // TA-4 proto r1: the single-match AI coach is the report's third tab (the coach page fixed to this match).
        <CoachPage key={m.id} only={m.id} />
      ) : tab === "review" ? (
        // TA-4b: the round review (dual replay); a new link (new match or new query) opens it afresh — the match is in
        // the key, so its per-team responses and per-round tracks never carry over to another match (review fix round 1)
        <RoundDualReplay key={`${m.id}?${params.toString()}`} m={m} player={p} ally={ally} />
      ) : tab === "rounds" ? (
        <Rounds
          m={m}
          ally={ally}
          player={p}
          focus={p.player_state}
          unsupported={
            m.tactics.supported === false || m.tactics.callouts === 0
          }
        />
      ) : (
        <>
          {p.flags?.includes("view_hit_mismatch") && (
            <p className="hint">ⓘ {t("flag.view_mismatch")}</p>
          )}
          <Overview
            key={p.key}
            ranking={m.ranking[p.key]}
            m={m}
            p={p}
            ally={ally}
          />
        </>
      )}
    </>
  );
}
export function Tabs({
  tab,
  base,
  query = "",
  combined = false,
}: {
  tab: string;
  base: string;
  query?: string;
  combined?: boolean;
}) {
  const { t } = useApp();
  return (
    <nav className="tabs" role="tablist">
      {(combined ? ["overview"] : ["overview", "rounds", "ai"]).map((k) => (
        <Link
          key={k}
          className="tab"
          role="tab"
          aria-selected={tab === k}
          to={`${base}/${k}${query}`}
        >
          {t("report.tab_" + k)}
        </Link>
      ))}
    </nav>
  );
}
// TA-4 prototype: the merged assessment of a chosen set (?ids=a,b,c), TEAM_ASSESSMENT Part 4 "多场合并报告".
/** The 综合报告 match picker (TA-4 proto r1): tick 2-5 of the imported matches, newest first; the choice is the
 *  `?ids=` link, so links and the M1… aliases keep working. */
export const PICK_MIN = 2;
/** Matches newest first (P5-2 / P5-3, Neon suggestion 3): the picker, the "计入的比赛" table and the accounts' lists. */
export const newestFirst = (list: readonly MatchFixture[]): MatchFixture[] =>
  [...list].sort((a, b) => b.match.started_at.localeCompare(a.match.started_at));
export const PICK_MAX = 5;
export function pickState(n: number): "few" | "ok" | "many" {
  return n < PICK_MIN ? "few" : n > PICK_MAX ? "many" : "ok";
}
export function MergedPicker({
  initial = [],
  startOpen = true,
  options,
}: {
  initial?: string[];
  startOpen?: boolean;
  /** The matches to pick from (tests); default the imported ones. */
  options?: MatchFixture[];
}) {
  const { t, matches: imported, settings, mePlayer, allyTeam } = useApp();
  const matches = options ?? imported;
  const navigate = useNavigate();
  const [open, setOpen] = useState(startOpen);
  const [ticked, setTicked] = useState<string[]>(initial);
  const panelId = useId();
  const list = newestFirst(matches.filter((m) => mePlayer(m)));
  const state = pickState(ticked.length);
  const go = () =>
    navigate(
      `/combined/overview?ids=${list
        .filter((m) => ticked.includes(m.id))
        .map((m) => encodeURIComponent(m.id))
        .join(",")}`,
    );
  return (
    <section className="ta ta-pick" data-status="picker" data-state={state}>
      <div className="ta-head">
        <h3>{t("combined.pick_title")}</h3>
        {!startOpen && (
          <button
            type="button"
            className="btn ghost"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={() => setOpen(!open)}
          >
            {open ? t("assessment_ui.close") : t(initial.length ? "combined.pick_change" : "combined.pick_open")}
          </button>
        )}
      </div>
      {/* P5-4 (Neon P5-3 suggestion 4): the folded button names the panel it opens */}
      {open && (
        <div className="ta-pick-panel" id={panelId}>
          <p className="muted">{t("combined.pick_hint")}</p>
          <ul className="ta-picks">
            {list.map((m) => {
              const p = mePlayer(m)!;
              const ally = allyTeam(m, p);
              const on = ticked.includes(m.id);
              return (
                <li key={m.id}>
                  <label className={`ta-pick-row${on ? " on" : ""}`}>
                    <input
                      type="checkbox"
                      className="cbox"
                      checked={on}
                      data-match={m.id}
                      onChange={() =>
                        setTicked((old) => (on ? old.filter((x) => x !== m.id) : [...old, m.id]))
                      }
                    />
                    <b>{m.match[settings.lang === "en" ? "map_en" : "map_zh"]}</b>
                    <span className="muted">{date(m.match.started_at, settings.lang, true)}</span>
                    <span className="num">
                      {m.match[ally === "Blue" ? "blue_score" : "red_score"]}–
                      {m.match[ally === "Blue" ? "red_score" : "blue_score"]}
                    </span>
                    <Agent name={p.agent_en} size={20} iconTeam="ally" />
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="ta-pick-foot">
            <span className="muted" role="status" data-pick={state}>
              {state === "few"
                ? t("combined.pick_few", { n: ticked.length })
                : state === "many"
                  ? t("combined.pick_many", { n: ticked.length, k: ticked.length - PICK_MAX })
                  : t("combined.pick_count", { n: ticked.length })}
            </span>
            <Button primary disabled={state !== "ok"} onClick={go}>
              {t("combined.pick_go", { n: ticked.length })}
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
/** A cited round of the merged report: the rounds tab of that match with its ★ me player (TA-4b carry-over c). */
export function mergedRoundUrl(m: string, team: string, r: number, player: string | undefined, play?: number) {
  return (
    `/match/${encodeURIComponent(m)}/report/rounds?hl=${r}&hlteam=${team}` +
    (player ? `&player=${encodeURIComponent(player)}` : "") +
    (play === undefined ? "" : `&play=${play}`)
  );
}
export function MergedAssessment({ ids }: { ids: string[] }) {
  const { t, matches, settings, mePlayer, allyTeam } = useApp();
  const navigate = useNavigate();
  // Each match with the local account's team (the picker lists only matches where "me" played).
  const found = ids.map((id) => matches.find((m) => m.id === id));
  const picks =
    pickState(ids.length) === "ok" && found.every((m) => m && mePlayer(m))
      ? found.map((m) => ({ m: m!.id, team: allyTeam(m!, mePlayer(m!)) as "Red" | "Blue" }))
      : null;
  const merged = useMergedAssessment(picks);
  const section = merged.state === "ready" ? merged.data : undefined;
  const chosen = section?.merged?.map(([a, id, team]) => ({ a, team, m: matches.find((m) => m.id === id) }));
  // TA-4b carry-over (c): the link names that match's ★ me player, so a match with nobody ticked opens its rounds
  // tab, not the scoreboard (the merged picks are the ★ me team, so the player always exists).
  const go = (m: string, team: string, r: number, play?: number) => {
    const fx = matches.find((x) => x.id === m);
    navigate(mergedRoundUrl(m, team, r, fx ? mePlayer(fx)?.key : undefined, play));
  };
  const setKey = ids.join(",");
  return (
    <>
      <header className="report-head">
        <Link className="crumb" to="/combined/overview">
          ← {t("combined.title")}
        </Link>
        <h1>{t("combined.title")}</h1>
      </header>
      <MergedPicker key={`picker:${setKey}`} initial={ids} startOpen={false} />
      {picks && merged.state === "ready" ? (
        <AssessmentSection
          key={`section:${setKey}`}
          title={t("assessment_ui.merged_title", { n: ids.length })}
          section={section}
          onCite={({ m, team, r }) => go(m, team, r)}
          onReplay={({ m, team, r, t: time }) => go(m, team, r, time ?? 0)}
        />
      ) : (
        <p className="banner" data-merged={merged.state}>
          {pickState(ids.length) === "few"
            ? t("combined.pick_few", { n: ids.length })
            : pickState(ids.length) === "many"
              ? t("combined.pick_many", { n: ids.length, k: ids.length - PICK_MAX })
              : !picks
                ? t("assessment_ui.merged_unknown")
                : merged.state === "loading"
                  ? t("assessment_ui.merged_loading")
                  : t("error" in merged && merged.error === "assessment_ui.preview_missing" ? "assessment_ui.preview_missing" : "assessment_ui.failed")}
        </p>
      )}
      {chosen && (
        <div className="card tbl-wrap">
          <table className="mt">
            <tbody>
              {chosen.map(({ a, team, m }) => (
                <tr key={a}>
                  <td>
                    <b>{a}</b>
                  </td>
                  <td>
                    {m ? (
                      <Link className="link" to={`/match/${encodeURIComponent(m.id)}/report/rounds?focus=${team}`}>
                        {m.match[settings.lang === "en" ? "map_en" : "map_zh"]}
                      </Link>
                    ) : null}
                  </td>
                  <td>{m && date(m.match.started_at, settings.lang, true)}</td>
                  <td>
                    <TeamName team={team} ally={team} long />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
export function Combined({ tab }: { tab: string }) {
  const [query] = useSearchParams();
  const ids = query.get("ids")?.split(",").filter(Boolean);
  if (ids?.length) return <MergedAssessment ids={ids} />;
  return <CombinedReport tab={tab} />;
}
function CombinedReport({ tab }: { tab: string }) {
  const { t, matches, settings, mePlayer, selection, allyTeam } = useApp();
  // P5-2: newest first, as the other accounts' lists below (the "计入的比赛" table was in import order)
  const eligible = newestFirst(matches.filter((m) => mePlayer(m)));
  const grouped = new Map<string, MatchFixture[]>();
  for (const m of newestFirst(matches))
    for (const p of m.players.filter((p) => selection(m).includes(p.key))) {
      const list = grouped.get(p.account) ?? [];
      list.push(m);
      grouped.set(p.account, list);
    }
  const accounts = [...grouped]
    .filter(([, ms]) => ms.length >= 2)
    .map(([id]) => id);
  if (settings.me && !accounts.includes(settings.me) && eligible.length >= 2)
    accounts.unshift(settings.me);
  const [account, setAccount] = useState(settings.me ?? accounts[0]);
  const active = accounts.includes(account ?? "") ? account : accounts[0];
  const display =
    active === settings.me ? eligible : (grouped.get(active ?? "") ?? []);
  const request = JSON.stringify({
    ids: display.map((m) => m.id).sort(),
    key: active,
  });
  const [combined, setCombined] = useState<{
    request: string;
    report?: Ranking;
    error?: boolean;
  }>();
  useEffect(() => {
    let disposed = false;
    const { ids, key } = JSON.parse(request);
    if (ids.length >= 2 && key)
      void combinedReport(ids, key)
        .then((report) => {
          if (!disposed) setCombined({ request, report });
        })
        .catch(() => {
          if (!disposed) setCombined({ request, error: true });
        });
    return () => {
      disposed = true;
    };
  }, [request]);
  const report = combined?.request === request ? combined.report : undefined;
  if (display.length < 2)
    return (
      <section className="card finding" style={{ maxWidth: 720 }}>
        <h2>{t("combined.title")}</h2>
        <p className="muted">{t("combined.need_two")}</p>
      </section>
    );
  const reportMatches = display;
  const excluded = reportMatches.filter((m) =>
    m.match.flags.includes("kill_outlier"),
  );
  return (
    <>
      <header className="report-head">
        <h1>{t("combined.title")}</h1>
        <p className="muted">
          {t("combined.subtitle", {
            who:
              active === settings.me
                ? t("combined.who_me")
                : t("scoreboard.col_me"),
            n: reportMatches.length - excluded.length,
          })}{" "}
          · {t("combined.excluded", { n: excluded.length })}
        </p>
        <ExportButton
          key={`${active}-${settings.lang}-${request}`}
          matches={reportMatches}
          account={active!}
          ranking={report}
        />
        {accounts.length > 1 && (
          <div className="players">
            {accounts.map((id, i) => {
              const recent = grouped.get(id)?.[0] ?? display[0];
              const player = recent.players.find((p) => p.account === id)!;
              return (
                <button
                  className="pchip"
                  aria-pressed={active === id}
                  key={id}
                  onClick={() => setAccount(id)}
                >
                  {id === settings.me
                    ? t("combined.who_me")
                    : `${t("settings.me")} ${i + 1}`}{" "}
                  ·{" "}
                  <Agent
                    name={player.agent_en}
                    size={20}
                    iconTeam={
                      player.team === allyTeam(recent, player)
                        ? "ally"
                        : "enemy"
                    }
                  />
                </button>
              );
            })}
          </div>
        )}
        <Tabs base="/combined" tab={tab} combined />
      </header>
      <Link className="card coach-entry" to={coachLink(reportMatches)}>
        {t("coach.combined_link")}
      </Link>
      {/* P5-3 (P5-2 proposal 2): folded, so "what to work on first" stays on the first screen */}
      <MergedPicker startOpen={false} />
      <>
        {report ? (
          <Overview
            account={active}
            ranking={report}
            ally={display[0].players.find((p) => p.account === active)!.team}
          />
        ) : (
          <p className="banner">
            {t(
              combined?.request === request && combined.error
                ? "error.internal"
                : "file.analyzing",
              { detail: "Combined" },
            )}
          </p>
        )}
        <h2 className="sec-title">{t("combined.matches_title")}</h2>
        <div className="card tbl-wrap">
          <table className="mt">
            <thead>
              <tr>
                {["map", "date", "mode", "score", "agent", "status"].map(
                  (k) => (
                    <th key={k}>{t(`combined.col_${k}`)}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {reportMatches.map((m) => {
                const player = m.players.find((p) => p.account === active)!;
                const out = m.match.flags.includes("kill_outlier");
                return (
                  <tr key={m.id} className={out ? "out" : ""}>
                    <td>
                      <Link className="link" to={`/match/${m.id}/scoreboard`}>
                        {m.match[settings.lang === "en" ? "map_en" : "map_zh"]}
                      </Link>
                    </td>
                    <td>{date(m.match.started_at, settings.lang, true)}</td>
                    <td>{t("queue." + m.match.queue_inferred)}</td>
                    <td>
                      {
                        m.match[
                          player.team === "Blue" ? "blue_score" : "red_score"
                        ]
                      }{" "}
                      –{" "}
                      {
                        m.match[
                          player.team === "Blue" ? "red_score" : "blue_score"
                        ]
                      }{" "}
                      <span
                        className={`res ${player.team === m.match.winning_team ? "ally" : "enemy"}`}
                      >
                        {t(
                          player.team === m.match.winning_team
                            ? "common.won"
                            : "common.lost",
                        )}
                      </span>
                    </td>
                    <td>
                      <Agent
                        name={player.agent_en}
                        size={20}
                        iconTeam={
                          player.team === allyTeam(m, player) ? "ally" : "enemy"
                        }
                      />
                    </td>
                    <td>
                      <span className={`pill ${out ? "warn" : "neutral"}`}>
                        {t(
                          `combined.status_${out ? "out_kill_outlier" : "in"}`,
                        )}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </>
    </>
  );
}
