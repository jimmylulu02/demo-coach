import { Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useApp } from "./state";
import { renderPatterns, renderRounds, segmentText, Texts } from "./tactics";
import { Segments, TeamName } from "./components";
import type { MatchFixture, Player, RoundSide } from "./types";
import { keyRounds, keySentence, MeSection, whose } from "./me-part";
import { text, type Lang } from "./i18n";
import { displayRound } from "./replay-model";
import { encodeLink } from "./round-link";
import { useReplay, type ReplayKeys } from "./replay";
import { Teamwork } from "./teamwork";
import {
  AssessmentSection,
  TrendLine,
  useMatchAssessment,
  type MatchAssessment,
  type Section,
} from "./teamwork-assessment";
import type { ExportFigures } from "./export-schematics";
import { levelOf, LevelText, sharedAgents, type Level } from "./levels-text";
import { matchLabels, useMatchLevels, type MatchLevels, type Team } from "./levels-data";
import { CantSee, CoachView, LevelCorner, LevelLines, ReadLine, reasonOf, TimeRows } from "./levels-view";
export function Rounds({
  m,
  ally,
  unsupported = false,
  focus,
  staticMode = false,
  player,
  assessment,
  figures,
  levels,
}: {
  staticMode?: boolean;
  /** TD-3: the export passes the tactical detail level and both teams' level states (loaded and validated before). */
  levels?: { level: Level; teams: MatchLevels };
  /** The static export computes the assessment before it renders and passes it in. */
  assessment?: MatchAssessment;
  /** The static export's schematic figures per team (TA-4 phase 3, NAV_EXPORT_SPEC 3). */
  figures?: ExportFigures;
  m: MatchFixture;
  ally: string;
  unsupported?: boolean;
  focus?: number;
  /** The report's selected player (?player=): part B "我自己" follows them (TA-4 proto r1). */
  player?: Player;
}) {
  const { settings, t, mePlayer } = useApp();
  const replayDisabled =
    m.match.replay_supported === false ||
    (unsupported && m.match.replay_supported !== true);
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [all, setAll] = useState(staticMode);
  // The static export renders this page outside the router: read the query only when there is one.
  const location = useContext(UNSAFE_LocationContext)?.location;
  const params = new URLSearchParams(location?.search ?? "");
  // Grid link (TEAM_ASSESSMENT Part 4 item 2): a round cited in a card marks its column in that team's grid.
  const [hl, setHl] = useState<{ team: string; r: number; nonce: number }>();
  const nonce = useRef(0);
  const mark = (team: string, r: number) =>
    setHl({ team, r, nonce: ++nonce.current });
  // The App's own assessment of this match (both teams and part B), computed once per match.
  const loaded = useMatchAssessment(m, staticMode || !!assessment);
  const data = assessment ?? (loaded.state === "ready" ? loaded.data : undefined);
  // POL-1: the selected player's key moments go with every replay this page opens (◆ chips, grid cells, key cards)
  const meData = staticMode || !player ? undefined : data?.me[player.key];
  const keys = useMemo<ReplayKeys | undefined>(() => {
    if (!meData || !player) return undefined;
    const lang = settings.lang as Lang;
    const who = lang === "en" ? player.agent_en : player.agent_zh;
    const names = data?.sections.Red.names[lang] ?? {};
    return {
      label: player.key,
      of: (round) => meData.key.filter((k) => k.r === displayRound(round)),
      caption: (k) => keySentence(lang, k, who, names),
      kind: (k) => text(lang, `assessment_ui.me.kind.${k.kind}`, { n: k.n_opp ?? 0 }),
    };
  }, [meData, player?.key, settings.lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const replay = useReplay(m, ally, focus, undefined, undefined, keys);
  const sectionOf = (team: string): Section | undefined => data?.sections[team as "Red" | "Blue"];
  // The round review has two parts (TA-4 proto r1): A the team assessment (as before), B "我自己" — the selected
  // player's coordination with the team and key rounds. ?part=me opens part B.
  const [part, setPart] = useState<"team" | "me">(
    params.get("part") === "me" ? "me" : "team",
  );
  useEffect(() => {
    setPart(params.get("part") === "me" ? "me" : "team");
  }, [params.get("part")]);
  const mine = staticMode || !player ? [] : keyRounds(data?.me[player.key]);
  const showMe = !staticMode && !!player && part === "me";
  // Links from a merged report or the review placeholder: ?hl=13&hlteam=Blue (&play=<ms>) and ?focus=Blue.
  useEffect(() => {
    if (staticMode) return;
    const r = Number(params.get("hl"));
    const team = params.get("hlteam") ?? ally;
    if (r > 0) mark(team, r);
    const play = params.get("play");
    if (r > 0 && play !== null && !replayDisabled)
      replay.launch(r - 1, play ? Number(play) : undefined);
    const focusTeam = params.get("focus") ?? (r > 0 ? team : null);
    if (focusTeam)
      requestAnimationFrame(() =>
        document
          .getElementById(`ta-${m.id}-${focusTeam}`)
          ?.scrollIntoView({ block: "start" }),
      );
  }, [m.id, params.get("hl"), params.get("hlteam"), params.get("focus"), params.get("play")]);
  const tx = new Texts(settings.lang, m.tactics.map);
  // TD-3: the tactical detail level (Settings only, U2) chooses the columns, the coach view and the pattern lines. The
  // facts are loaded once per match; changing the level never refetches. A team without level facts stays as today.
  const level: Level = levels?.level ?? levelOf(settings.tacticsDetail);
  const loadedLevels = useMatchLevels(m, undefined, !staticMode && !unsupported);
  const shared = useMemo(() => sharedAgents(matchLabels(m)), [m]);
  const head = (c: string) =>
    c === "side"
      ? `${tx.t("side.attack")} / ${tx.t("side.defense")}`
      : c === "line" || c === "extra"
        ? t(`levels.col.${c}`)
        : tx.t(`column.${c}`);
  const rows = renderRounds(m.tactics, settings.lang);
  const patterns = renderPatterns(m.tactics, settings.lang);
  const own = rows.filter((r) => r.team === ally);
  const allowed = new Set(
    own
      .filter((r) => filter === "all" || r.row.won === (filter === "won"))
      .map((r) => r.round),
  );
  const teams = [ally, ally === "Blue" ? "Red" : "Blue"];
  function toggle(key: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  const RoundTag = staticMode ? "span" : "button";
  const rel = player ? whose(player, mePlayer(m)) : "me";
  const agentName = player ? (settings.lang === "en" ? player.agent_en : player.agent_zh) : "";
  return (
    <>
      {!staticMode && player && (
        <div className="rr-parts" role="group" aria-label={t("assessment_ui.part_label")}>
          <div className="seg">
            <button aria-pressed={part === "team"} data-part="team" onClick={() => setPart("team")}>
              {t("assessment_ui.part_team")}
            </button>
            <button aria-pressed={part === "me"} data-part="me" onClick={() => setPart("me")}>
              {rel === "me" ? t("assessment_ui.part_me") : t("assessment_ui.part_other", { agent: agentName })}
            </button>
          </div>
        </div>
      )}
      {unsupported && (
        <div className="banner">
          <span>⚠</span>
          <div>
            <b>{tx.t("unsupported_map")}</b>
            <p>{t("rounds.unsupported_detail")}</p>
          </div>
        </div>
      )}
      <div className="card rstrip">
        <div className="rs-head">
          <span className="label">{t("rounds.strip")}</span>
          <span className="num">
            {m.match[ally === "Blue" ? "blue_score" : "red_score"]} :{" "}
            {m.match[ally === "Blue" ? "red_score" : "blue_score"]}
          </span>
        </div>
        <div className="rs-row">
          {own.map((r, i) => (
            <Fragment key={r.round}>
              {i > 0 && own[i - 1].row.side !== r.row.side && (
                <span className="rs-half" title={t("rounds.strip_half")} />
              )}
              <RoundTag
                className={`rchip ${r.row.won ? "ally" : "enemy"}${mine.includes(displayRound(r.round)) ? " mine" : ""}`}
                data-round={staticMode ? undefined : r.round}
                disabled={replayDisabled}
                onClick={() => replay.launch(r.round)}
                title={
                  replayDisabled
                    ? t("replay.unsupported_map")
                    : t("rounds.strip_tip", {
                        n: displayRound(r.round),
                        result: t(`rounds.${r.row.won ? "won" : "lost"}_short`),
                      })
                }
                aria-label={t("rounds.play_round", {
                  n: displayRound(r.round),
                })}
              >
                <b>{displayRound(r.round)}</b>
                <small>{t(`scaffold.${r.row.side}_short`)}</small>
              </RoundTag>
            </Fragment>
          ))}
        </div>
        {!staticMode && (
          // TA-4b ruling 4: the round review's entry without a card link — one per round, no principle, no anchor
          // (the round opens its default view).
          <div className="rs-review" data-entry="round-review">
            <span className="label">{t("round_review.open")}</span>
            {own.map((r) => (
              <a
                key={r.round}
                className="rr-entry"
                data-r={displayRound(r.round)}
                title={t("round_review.open_title", { r: displayRound(r.round) })}
                href={`#${encodeLink({ m: m.id, team: ally as "Red" | "Blue", r: displayRound(r.round) })}${player ? `&player=${encodeURIComponent(player.key)}` : ""}`}
              >
                {displayRound(r.round)}
              </a>
            ))}
          </div>
        )}
        {mine.length > 0 && (
          <small className="rs-mark" data-marks={mine.join(",")}>
            {t("assessment_ui.me.mark", { who: agentName })}
          </small>
        )}
      </div>
      {showMe && (
        <MeSection
          m={m}
          player={player!}
          assessment={data}
          failed={loaded.state === "error"}
          onMark={(team, r) => {
            setPart("team");
            mark(team, r);
          }}
          onReplay={(k) => replay.launch(k.r - 1, k.t ?? undefined, k)}
        />
      )}
      {!staticMode && !showMe && (
        <>
          <div className="rr-tools">
            <div className="seg">
              {["all", "won", "lost"].map((f) => (
                <button
                  key={f}
                  aria-pressed={filter === f}
                  onClick={() => setFilter(f)}
                >
                  {t(`rounds.filter_${f}`)}
                </button>
              ))}
            </div>
            {!unsupported && (
              <button
                className="btn ghost"
                onClick={() => {
                  setAll(!all);
                  setExpanded(new Set());
                }}
              >
                {t(`rounds.${all ? "collapse" : "expand"}_all`)}
              </button>
            )}
            <span className="grow" />
            <span className="legend-inline">
              <span>
                <TeamName team={ally} ally={ally} />
              </span>
              <span>
                <TeamName team={teams[1]} ally={ally} />
              </span>
            </span>
          </div>
          <p className="muted" style={{ fontSize: "var(--dc-text-sm)" }}>
            {t("rounds.note")}
          </p>
        </>
      )}
      {!showMe && !unsupported && <LevelCorner level={level} staticMode={staticMode} />}
      {!showMe && teams.map((team) => {
        const tl = unsupported ? null : (levels?.teams ?? loadedLevels)[team as Team];
        const ok = tl?.state === "ok" ? tl : null;
        const lt = ok ? new LevelText(settings.lang, ok.map, team, shared) : null;
        const got = (round: number) => ok?.rows.get(displayRound(round));
        const teamRows = rows
          .filter((r) => r.team === team)
          .map((r) => {
            const x = got(r.round);
            if (!lt) return r;
            const reason = reasonOf(tx, r.row);
            // a round without a valid row (`invalid`, no clock) keeps today's cells (D5)
            const line: ReactNode = x
              ? lt.simple(x.row, x.clk, reason).text
              : r.row.side === "attack"
                ? r.cells.execute
                : r.cells.defense;
            const extra: ReactNode = x ? <LevelLines items={lt.items("default", x.row, x.clk, reason)} /> : tx.t("empty");
            return { ...r, cells: { ...r.cells, line, extra } };
          });
        // Detailed: the folded coach view under each round (open in the export, with the round's time points as text)
        const coachRow = (round: number, row: (typeof teamRows)[number]["row"]): ReactNode => {
          const x = got(round);
          if (level !== "detailed" || !lt || !x) return null;
          const reason = reasonOf(tx, row);
          if (!staticMode) return <CoachView lt={lt} row={x.row} clk={x.clk} reason={reason} />;
          const tl = lt.timeline(x.row, x.clk);
          return (
            <>
              <CoachView lt={lt} row={x.row} clk={x.clk} reason={reason} staticMode />
              {tl.length > 0 && (
                <div className="lv-tl-export" data-rows={tl.length}>
                  <b>{t("levels.timeline.head")}</b> <span className="faint">{t("levels.timeline.count", { n: tl.length })}</span>
                  <TimeRows rows={tl} lang={settings.lang} />
                </div>
              )}
            </>
          );
        };
        const relative = team === ally ? "ally" : "enemy";
        const sides: RoundSide[] = [
          teamRows[0].row.side,
          teamRows[0].row.side === "attack" ? "defense" : "attack",
        ];
        const teamPatterns = patterns.filter((p) => p.team === team);
        return (
          <section key={team} className={`card team-block team-${relative}`} data-team={team} data-levels={tl?.state ?? "none"}>
            <div className="team-head">
              <h2>
                <TeamName team={team} ally={ally} long />
              </h2>
              <span className="rec">
                {sides
                  .map((side) => {
                    const rs = teamRows.filter((r) => r.row.side === side);
                    return `${tx.t("side." + side)} ${rs.filter((r) => r.row.won).length}/${rs.length}`;
                  })
                  .join(" · ")}
              </span>
            </div>
            {staticMode && sectionOf(team) && (
              // the export: both teams' sections, open, each card with its own lead-round figure
              <div className="ta-anchor">
                <AssessmentSection
                  section={sectionOf(team)}
                  staticMode
                  figures={figures?.[team]}
                  onCite={() => {}}
                  onReplay={() => {}}
                />
              </div>
            )}
            {!staticMode && (
              <div id={`ta-${m.id}-${team}`} className="ta-anchor">
                <AssessmentSection
                  key={`${m.id}-${team}`}
                  section={sectionOf(team)}
                  failed={loaded.state === "error"}
                  startOpen={team === ally || params.get("focus") === team}
                  onCite={({ r }) => mark(team, r)}
                  onReplay={({ r, t }) => replay.launch(r - 1, t)}
                />
              </div>
            )}
            <Teamwork
              key={`${m.id}-${relative}`}
              match={m}
              team={team}
              isAlly={team === ally}
              sides={sides}
              unsupported={unsupported}
              staticMode={staticMode}
              replayDisabled={replayDisabled}
              replay={replay}
              highlight={hl?.team === team ? hl : undefined}
              assessed={!staticMode && sectionOf(team)?.status === "ok"}
              marks={player && team === player.team ? mine : undefined}
            />
            {!unsupported && (
              <>
                <div className="label">{t("rounds.patterns")}</div>
                <ul className="patterns">
                  {sectionOf(team) && (
                    <TrendLine
                      section={sectionOf(team)!}
                      staticMode={staticMode}
                      onCite={({ r }) => mark(team, r)}
                      onReplay={({ r, t }) => replay.launch(r - 1, t)}
                    />
                  )}
                  {lt &&
                    ok?.match &&
                    lt.patterns(ok.match, level).map((p) => (
                      <li key={p.key} className="lv-pattern" data-key={p.key}>
                        <span>{p.text}</span>
                      </li>
                    ))}
                  {teamPatterns.length ? (
                    teamPatterns.map((p, i) => (
                      <li key={i}>
                        <span className="pside">{tx.t("side." + p.side)}</span>
                        <span>{p.sentence}</span>
                      </li>
                    ))
                  ) : (
                    <li>{t("rounds.patterns_none")}</li>
                  )}
                </ul>
              </>
            )}
            {tl && <ReadLine state={tl.state} />}
            {(unsupported ? ["all"] : sides).map((side) => {
              const sideRows = teamRows.filter(
                (r) => side === "all" || r.row.side === side,
              );
              const filtered = sideRows.filter((r) => allowed.has(r.round));
              const base = unsupported
                ? ["round", "score", "side", "plant", "result"]
                : side === "attack"
                  ? [
                      "round",
                      "score",
                      "setup",
                      "execute",
                      "site",
                      "plant",
                      "result",
                    ]
                  : ["round", "score", "setup", "defense", "plant", "result"];
              const columns = !lt
                ? base
                : level === "simple"
                  ? ["round", "score", "line", "result"]
                  : [...base.slice(0, -1), "extra", "result"];
              const widths: Record<string, string> = {
                line: "c-line",
                extra: "c-extra",
                round: "c-rn",
                score: "c-sc",
                execute: "c-ex",
                site: "c-site",
                plant: "c-pl",
                result: "c-res",
                defense: "c-def",
              };
              return (
                <div key={side}>
                  {!unsupported && (
                    <h3 className="rr-sub">
                      {t(`rounds.${side}_rounds`, {
                        n: sideRows.length,
                        won: sideRows.filter((r) => r.row.won).length,
                      })}
                    </h3>
                  )}
                  <div className="tbl-wrap">
                    {staticMode ? (
                      <StaticRoundTable
                        rows={filtered}
                        columns={columns}
                        widths={widths}
                        tx={tx}
                        ally={ally}
                        head={head}
                        after={coachRow}
                      />
                    ) : (
                      <table className="rr">
                        <colgroup>
                          {columns.map((c) => (
                            <col key={c} className={widths[c]} />
                          ))}
                        </colgroup>
                        <thead>
                          <tr>
                            {columns.map((c) => (
                              <th key={c}>{head(c)}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {filtered.length ? (
                            filtered.map((r) => {
                              const key = `${team}-${r.round}`;
                              const open =
                                staticMode || all || expanded.has(key);
                              const items = r.cells.setup;
                              const resultAlly = r.row.won
                                ? team === ally
                                : team !== ally;
                              const coach = coachRow(r.round, r.row);
                              return (
                                <Fragment key={r.round}>
                                <tr data-r={displayRound(r.round)}>
                                  {columns.map((c) => (
                                    <td
                                      key={c}
                                      className={
                                        c === "round"
                                          ? "rn"
                                          : c === "score"
                                            ? "sc"
                                            : c === "setup"
                                              ? "setup"
                                              : ""
                                      }
                                    >
                                      {c === "round" ? (
                                        <RoundTag
                                          className="rbtn"
                                          data-round={
                                            staticMode ? undefined : r.round
                                          }
                                          disabled={replayDisabled}
                                          title={
                                            replayDisabled
                                              ? t("replay.unsupported_map")
                                              : undefined
                                          }
                                          onClick={() => replay.launch(r.round)}
                                          aria-label={t("rounds.play_round", {
                                            n: displayRound(r.round),
                                          })}
                                        >
                                          {staticMode ? "" : "▶ "}
                                          {displayRound(r.round)}
                                        </RoundTag>
                                      ) : c === "side" ? (
                                        tx.t("side." + r.row.side)
                                      ) : c === "setup" ? (
                                        <>
                                          {items.length
                                            ? items
                                                .slice(0, open ? Infinity : 3)
                                                .map((item, i) => (
                                                  <Fragment key={i}>
                                                    {i > 0 && (
                                                      <span className="sep">
                                                        {tx.t("sep")}
                                                      </span>
                                                    )}
                                                    <RoundTag
                                                      className={`sitem it-${item.kind}`}
                                                      data-round={
                                                        staticMode
                                                          ? undefined
                                                          : r.round
                                                      }
                                                      data-item-index={
                                                        staticMode
                                                          ? undefined
                                                          : item.index
                                                      }
                                                      data-time-ms={
                                                        staticMode
                                                          ? undefined
                                                          : item.time_ms
                                                      }
                                                      disabled={replayDisabled}
                                                      {...(staticMode
                                                        ? {}
                                                        : replay.snapshotProps(
                                                            r.round,
                                                            item,
                                                          ))}
                                                      aria-label={segmentText(
                                                        item.segments,
                                                      )}
                                                    >
                                                      <Segments
                                                        segments={item.segments}
                                                        ally={ally}
                                                      />
                                                    </RoundTag>
                                                  </Fragment>
                                                ))
                                            : tx.t("empty")}
                                          {!staticMode && items.length > 3 && (
                                            <button
                                              className="more"
                                              aria-expanded={open}
                                              onClick={() => {
                                                if (all) {
                                                  setAll(false);
                                                  setExpanded(
                                                    new Set(
                                                      rows
                                                        .filter(
                                                          (x) =>
                                                            `${x.team}-${x.round}` !==
                                                            key,
                                                        )
                                                        .map(
                                                          (x) =>
                                                            `${x.team}-${x.round}`,
                                                        ),
                                                    ),
                                                  );
                                                } else toggle(key);
                                              }}
                                            >
                                              {open
                                                ? t("rounds.less")
                                                : t("rounds.more", {
                                                    n: items.length - 3,
                                                  })}
                                            </button>
                                          )}
                                        </>
                                      ) : c === "result" ? (
                                        <span
                                          className={`res ${resultAlly ? "ally" : "enemy"}`}
                                        >
                                          {r.cells.result}
                                        </span>
                                      ) : (
                                        (r.cells as any)[c]
                                      )}
                                    </td>
                                  ))}
                                </tr>
                                {coach && (
                                  <tr className="lv-coach-row">
                                    <td colSpan={columns.length}>{coach}</td>
                                  </tr>
                                )}
                                </Fragment>
                              );
                            })
                          ) : (
                            <tr>
                              <td colSpan={columns.length} className="faint">
                                {t("rounds.empty_filter")}
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              );
            })}
            {staticMode && level === "detailed" && lt && <CantSee />}
          </section>
        );
      })}
      {m.match.replay_supported === false && (
        <p className="muted">{t("replay.unsupported_map")}</p>
      )}
      {!staticMode && replay.overlay}
    </>
  );
}

// WebKit's native printer can split a table row despite tr break-inside: avoid.
// A block around each one-row table is an actual pagination boundary. Every
// table shares the same fixed colgroup, so the exported columns stay aligned.
function StaticRoundTable({
  rows,
  columns,
  widths,
  tx,
  ally,
  head,
  after,
}: {
  rows: (ReturnType<typeof renderRounds>[number] & { cells: Record<string, any> })[];
  columns: string[];
  widths: Record<string, string>;
  tx: Texts;
  ally: string;
  head: (c: string) => string;
  /** TD-3 Detailed: the open coach view (and time points) under a round. */
  after: (round: number, row: ReturnType<typeof renderRounds>[number]["row"]) => ReactNode;
}) {
  const colgroup = (
    <colgroup>
      {columns.map((c) => (
        <col key={c} className={widths[c]} />
      ))}
    </colgroup>
  );
  return (
    <>
      <table className="rr print-round-heading">
        {colgroup}
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c}>{head(c)}</th>
            ))}
          </tr>
        </thead>
      </table>
      {rows.map((r) => (
        <div className="print-round-row" key={r.round}>
          <table className="rr">
            {colgroup}
            <tbody>
              <tr>
                {columns.map((c) => (
                  <td
                    key={c}
                    className={
                      c === "round" ? "rn" : c === "setup" ? "setup" : ""
                    }
                  >
                    {c === "round" ? (
                      displayRound(r.round)
                    ) : c === "side" ? (
                      tx.t("side." + r.row.side)
                    ) : c === "setup" ? (
                      r.cells.setup.length ? (
                        r.cells.setup.map((item, i) => (
                          <Fragment key={i}>
                            {i > 0 && (
                              <span className="sep">{tx.t("sep")}</span>
                            )}
                            <span className={`sitem it-${item.kind}`}>
                              <Segments segments={item.segments} ally={ally} />
                            </span>
                          </Fragment>
                        ))
                      ) : (
                        tx.t("empty")
                      )
                    ) : c === "result" ? (
                      <span
                        className={`res ${(r.row.won ? r.team === ally : r.team !== ally) ? "ally" : "enemy"}`}
                      >
                        {r.cells.result}
                      </span>
                    ) : (
                      (r.cells as any)[c]
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
          {after(r.round, r.row)}
        </div>
      ))}
    </>
  );
}
