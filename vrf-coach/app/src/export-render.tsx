import { renderToStaticMarkup } from "react-dom/server";
import { ReportSnapshot } from "./state";
import { Overview, Agent, PlayerName } from "./components";
import { ExportPortraits } from "./AgentIcon";
import { CoachReportBody, coachExportFooter } from "./coach-report";
import { Rounds } from "./rounds";
import { date } from "./format";
import { text, type Lang } from "./i18n";
import type { CoachResult, MatchFixture, Ranking } from "./types";
import type { MatchAssessment } from "./teamwork-assessment";
import type { ExportFigures } from "./export-schematics";
import { citedSources, coachView, LevelText, sharedAgents, type Level } from "./levels-text";
import { matchLabels, type MatchLevels } from "./levels-data";
import { NoteRefs, NoteRefsContext, NotesAppendix, SourcesAppendix, reasonOf } from "./levels-view";
import { records, Texts } from "./tactics";

export interface ExportReportData {
  matches: MatchFixture[];
  account: string;
  ranking: Ranking;
  lang: Lang;
  me?: string;
  rounds: boolean;
  generatedAt: Date;
  version: string;
  /** TA-4 phase 3: the team section of the round review export (single match, rounds on): the App's own
   * assessment and each card's static figure, both prepared before rendering (NAV_EXPORT_SPEC 3). */
  teamwork?: { assessment: MatchAssessment; figures: ExportFigures };
  /** TD-3: the rounds section's tactical detail level (the current setting) and both teams' level states, loaded
   *  through the validated reader before rendering (single match, rounds on). */
  levels?: { level: Level; teams: MatchLevels };
}
/** TD-3: every coach note source the Detailed rounds section cites (both teams, first-seen order). */
function exportSources(m: MatchFixture, lang: Lang, levels: { level: Level; teams: MatchLevels }): string[] {
  if (levels.level !== "detailed") return [];
  const shared = sharedAgents(matchLabels(m));
  const tx = new Texts(lang, m.tactics.map);
  const rows = m.tactics?.round_columns ? records(m.tactics, "round_columns", "rounds") : [];
  const views = [];
  for (const team of ["Red", "Blue"] as const) {
    const ok = levels.teams[team];
    if (ok.state !== "ok") continue;
    const lt = new LevelText(lang, ok.map, team, shared);
    for (const [r, x] of ok.rows) {
      const row = rows.find((y) => y.round_number === r - 1 && y.team === team);
      views.push(coachView(lt, x.row, x.clk, row ? reasonOf(tx, row) : null));
    }
  }
  return citedSources(views);
}
export interface ExportAssets {
  css: string;
  portraits: Record<string, string>;
  icon: string;
}
export function exportFilename(data: ExportReportData, format: "html" | "pdf") {
  const map = String(data.matches[0].match.map_en)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  // Use the user's local calendar date, rather than UTC around midnight.
  const d = data.generatedAt;
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `demo-coach-${data.matches.length === 1 ? map : `combined-${data.matches.length}-matches`}-${day}.${format}`;
}
export function exportStyles(
  tokens: string,
  app: string,
  print: string,
  fonts: string[],
) {
  // The app's screen-only chrome (direction B, UI-R2) never reaches an export: exports keep their fixed look.
  const clean = app
    .replace(/\/\* screen-only:start[\s\S]*?screen-only:end[^*]*\*\//g, "")
    .replace(/@import\s+[^;]+;/g, "")
    .replace(/@font-face\s*\{[^}]*\}/g, "")
    .replace(/[^{}]*:hover[^{}]*\{[^{}]*\}/g, "");
  return (
    tokens +
    clean +
    fonts
      .map(
        (font, i) =>
          `@font-face{font-family:'Chakra Petch';src:url('${font}') format('woff2');font-weight:${i === 0 ? 500 : 600};font-display:block}`,
      )
      .join("\n") +
    print
  );
}
export function renderExport(data: ExportReportData, assets: ExportAssets) {
  const { matches, account, ranking, lang, me } = data;
  const t = (key: string, vars = {}) => text(lang, key, vars);
  const m = matches[0];
  const p = m.players.find((p) => p.account === account);
  if (!p || matches.some((m) => !m.players.some((p) => p.account === account)))
    throw Error("export.error.privacy");
  const single = matches.length === 1;
  // Match the on-screen report's team perspective, including an opponent selected
  // while another player is remembered as me.
  const ally = single
    ? (m.players.find((p) => p.account === me)?.team ?? p.team)
    : p.team;
  const excluded = ranking.excluded_match_ids.length;
  const title = single
    ? `${m.match[lang === "en" ? "map_en" : "map_zh"]} · ${t("report.tab_overview")}`
    : t("combined.title");
  const score = (m: MatchFixture, team: string) =>
    `${m.match[team === "Blue" ? "blue_score" : "red_score"]} : ${m.match[team === "Blue" ? "red_score" : "blue_score"]}`;
  const roundsSupported = m.tactics.supported !== false && m.tactics.callouts !== 0;
  const lv = single && data.rounds && roundsSupported ? data.levels : undefined;
  // TD-4b: Detailed prints each coach note once, in the notes appendix after the rounds (the rounds cite it by number)
  const refs = lv?.level === "detailed" ? new NoteRefs() : null;
  const body = renderToStaticMarkup(
    <ReportSnapshot lang={lang} me={me} matches={matches}>
      <NoteRefsContext.Provider value={refs}>
      <ExportPortraits.Provider value={assets.portraits}>
        <header className="export-header">
          <div className="brand">
            {assets.icon && (
              <img src={assets.icon} width="32" height="32" alt="" />
            )}
            <b>Demo Coach for Valorant</b>
          </div>
          <h1>{title}</h1>
          <p className="muted">
            {single
              ? `${score(m, ally)} · ${t("queue." + m.match.queue_inferred)} · ${date(m.match.started_at, lang, true)}`
              : `${t("combined.subtitle", { who: account === me ? t("combined.who_me") : t("scoreboard.col_me"), n: matches.length - excluded })} · ${t("combined.excluded", { n: excluded })}`}
          </p>
          <p className="export-player">
            <PlayerName p={p} ally={ally} size={24} />
            {account === me && ` · ${t("scoreboard.me_badge")}`}
          </p>
        </header>
        {single && m.match.flags.includes("kill_outlier") && (
          <p className="banner">{t("report.anomaly_banner")}</p>
        )}
        {single && p.flags?.includes("view_hit_mismatch") && (
          <p className="hint">{t("flag.view_mismatch")}</p>
        )}
        <Overview
          ranking={ranking}
          m={single ? m : undefined}
          p={single ? p : undefined}
          ally={ally}
          account={account}
          staticMode
        />
        {!single && (
          <section className="export-matches">
            <h2>{t("combined.matches_title")}</h2>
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
                {matches.map((m, i) => {
                  const p = m.players.find((p) => p.account === account)!;
                  const out = ranking.excluded_match_ids.includes(m.id);
                  return (
                    <tr key={i} className={out ? "out" : ""}>
                      <td>{m.match[lang === "en" ? "map_en" : "map_zh"]}</td>
                      <td>{date(m.match.started_at, lang, true)}</td>
                      <td>{t("queue." + m.match.queue_inferred)}</td>
                      <td>
                        {score(m, p.team)} ·{" "}
                        {t(
                          p.team === m.match.winning_team
                            ? "common.won"
                            : "common.lost",
                        )}
                      </td>
                      <td>
                        <Agent name={p.agent_en} size={20} iconTeam="ally" />
                      </td>
                      <td>
                        {t(
                          `combined.status_${out ? "out_kill_outlier" : "in"}`,
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}
        {single && data.rounds && (
          <section className="export-rounds">
            <h2>{t("report.tab_rounds")}</h2>
            <Rounds
              m={m}
              ally={ally}
              unsupported={!roundsSupported}
              staticMode
              assessment={data.teamwork?.assessment}
              figures={data.teamwork?.figures}
              levels={lv}
            />
          </section>
        )}
        {refs && <NotesAppendix refs={refs} />}
        {lv && <SourcesAppendix lang={lang} ids={exportSources(m, lang, lv)} />}
        <footer className="export-footer">
          <p>
            {t("export.generated", {
              date: data.generatedAt.toLocaleString(lang),
              version: data.version,
            })}
          </p>
          <p>{t("export.footer_local")}</p>
          <p>{t("settings.legal")}</p>
        </footer>
      </ExportPortraits.Provider>
      </NoteRefsContext.Provider>
    </ReportSnapshot>,
  );
  // the file records its level (a machine-readable mark on the root; the visible line is in the rounds section)
  return exportDocument(lang, title, body, assets.css, lv ? lv.level : undefined);
}
export function renderCoachExport(result: CoachResult, assets: ExportAssets) {
  const lang = result.report.language;
  const t = (key: string) => text(lang, key);
  const title = t("coach.title");
  const body = renderToStaticMarkup(
    <ReportSnapshot lang={lang} matches={[]}>
      <header className="export-header">
        <div className="brand">
          {assets.icon && (
            <img src={assets.icon} width="32" height="32" alt="" />
          )}
          <b>{t("app.name")}</b>
        </div>
        <h1>{title}</h1>
        <p>{t("llm.ai_label")}</p>
        {/* TD-3: the saved report's own level, as the report page says it (absent on old reports: no line) */}
        {result.config.detail && (
          <p className="coach-detail-line">
            {text(lang, "coach.detail_line", { level: text(lang, `coach.detail_${result.config.detail}`) })}
          </p>
        )}
        <p>
          {result.input.matches
            .map((m) => m.map)
            .join(lang === "en" ? ", " : "、")}
        </p>
      </header>
      <CoachReportBody result={result} />
      <footer className="export-footer">
        <p>{coachExportFooter(result)}</p>
        <p>{t("settings.legal")}</p>
      </footer>
    </ReportSnapshot>,
  );
  return exportDocument(lang, title, body, assets.css);
}

export function exportDocument(lang: Lang, title: string, body: string, css: string, tacticsDetail?: Level) {
  // No application identifiers or routes are serialized; values are escaped by React.
  const escapedTitle = title
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;");
  // `tacticsDetail` is one of three enum values (never data): the rounds section's level
  const mark = tacticsDetail && ["simple", "default", "detailed"].includes(tacticsDetail) ? ` data-tactics-detail="${tacticsDetail}"` : "";
  return `<!doctype html><html lang="${lang}" data-theme="light"${mark}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><title>${escapedTitle}</title><style>${css}</style></head><body class="export-document"><main>${body}</main></body></html>`;
}
