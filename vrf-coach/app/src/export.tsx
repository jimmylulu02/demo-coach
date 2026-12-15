import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { useApp } from "./state";
import { native } from "./backend";
import { agentImage, riotAssets } from "./riot-assets";
import type { ExportReportData, ExportAssets } from "./export-render";
import tokens from "../../design/tokens.css?raw";
import appCss from "./styles.css?raw";
import printCss from "./export-print.css?raw";
import font500 from "./assets/fonts/chakra-petch-latin-500-normal.woff2?inline";
import font600 from "./assets/fonts/chakra-petch-latin-600-normal.woff2?inline";
import icon from "../src-tauri/icons/32x32.png?inline";
import { version } from "../package.json";
import type { CoachResult, MatchFixture, Ranking } from "./types";
import type { Lang } from "./i18n";
import { levelOf } from "./levels-text";
import { roundsHintLevel, roundsPagesHint } from "./export-pages";
import { useMatchLevels } from "./levels-data";

async function inlinePortraits(matches: MatchFixture[]) {
  const entries = await Promise.all(
    [...new Set(matches.flatMap((m) => m.players.map((p) => p.agent_en)))].map(
      async (name) => {
        const source = agentImage(name);
        if (!source) return [name, ""];
        try {
          const response = await fetch(source);
          if (!response.ok) return [name, ""];
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (
            bytes.length > 128 * 1024 ||
            ![137, 80, 78, 71].every((v, i) => bytes[i] === v)
          )
            return [name, ""];
          return [
            name,
            `data:image/png;base64,${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`,
          ];
        } catch {
          return [name, ""];
        }
      },
    ),
  );
  return Object.fromEntries(entries.filter(([, value]) => value));
}
/** The map image of the export's schematics as a data URI (PNG only, like the portraits), or null. */
async function inlineMap(map: string | null): Promise<string | null> {
  const file = map && riotAssets.enabled && Object.hasOwn(riotAssets.maps, map) ? riotAssets.maps[map] : undefined;
  if (!file) return null;
  const source = `${import.meta.env?.BASE_URL ?? "./"}${file}`;
  try {
    const response = await fetch(source);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > 2 * 1024 * 1024 || ![137, 80, 78, 71].every((v, i) => bytes[i] === v)) return null;
    return `data:image/png;base64,${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`;
  } catch {
    return null;
  }
}
/** TA-4 phase 3: the team section of a single-match export with rounds: the App's assessment of both teams and each
 * card's own static figure (NAV_EXPORT_SPEC 3). The coordinates stay in memory; the figures are drawn SVG. */
export async function teamworkExport(m: MatchFixture, lang: Lang, me?: string) {
  const [{ loadMatchAssessment }, { teamSchematics }, { buildFigures, exportKeys }] = await Promise.all([
    import("./teamwork-assessment"),
    import("./backend"),
    import("./export-schematics"),
  ]);
  const assessment = await loadMatchAssessment(m, me);
  // no stored pictures (an old import, a failed read): every card exports its text only
  const none = { state: "old" as const, map: null, x_multiplier: null, rows: [] };
  // ask only for the exported cards' own pictures; a team without a card that could have one is not asked at all
  const keys = exportKeys(assessment.sections);
  const [red, blue] = await Promise.all(
    (["Red", "Blue"] as const).map((team) =>
      keys[team]?.length ? teamSchematics(m.id, team, keys[team]).catch(() => none) : none,
    ),
  );
  const map = await inlineMap(red.map ?? blue.map);
  const figures = buildFigures({ lang, sections: assessment.sections, schematics: { Red: red, Blue: blue }, map });
  return { assessment, figures };
}
type Format = "html" | "pdf";
type ExportJob = {
  filename: string;
  html: string;
  command: "coach_export" | "export_report";
  source: Record<string, unknown>;
};

/** TD-3: the rounds section's level (the current setting) and both teams' level facts, through the validated reader.
 *  A rejected payload or a failed read fails the export (the existing export error; nothing is written). */
export async function levelsExport(m: MatchFixture, tacticsDetail: unknown) {
  const { loadMatchLevels, strictLevels } = await import("./levels-data");
  return { level: levelOf(tacticsDetail), teams: strictLevels(await loadMatchLevels(m)) };
}
/** The export's stylesheet, fonts, portraits and icon (exported for the browser suite's export preview). */
export async function exportAssets(matches: MatchFixture[]): Promise<ExportAssets> {
  const { exportStyles } = await import("./export-render");
  return {
    css: exportStyles(tokens, appCss, printCss, [font500, font600]),
    portraits: await inlinePortraits(matches),
    icon,
  };
}

/** The rounds section shows the levels only on a supported map (as the round review page). */
const levelsShown = (m: MatchFixture) => m.tactics.supported !== false && m.tactics.callouts !== 0;
/** The rounds option's page estimate and level line (TD-4b; Sol B1): read when the dialog opens (options mount only
 *  then), so an old import shows today's estimate instead of the level's. */
function ExportRoundsHint({ match }: { match: MatchFixture }) {
  const { t, settings } = useApp();
  const supported = levelsShown(match);
  const teams = useMatchLevels(match, undefined, supported);
  const level = levelOf(settings.tacticsDetail);
  const use = roundsHintLevel(supported, teams, level);
  return (
    <>
      {use !== undefined && (
        <small data-export-pages>
          {t("export.rounds_help", { n: roundsPagesHint(match.rounds.length, use, settings.lang) })}
        </small>
      )}
      {supported && use !== null && (
        <small data-export-level={level}>{t("levels.export_option", { level: t(`coach.detail_${level}`) })}</small>
      )}
    </>
  );
}
/** The text key of a failed export: a native export error code as it is (the closing text while an update installs,
 *  P6-1a fix), anything else the write error. */
export function exportErrorKey(e: unknown): string {
  const code = String(e);
  return /^export\.error\.(privacy|write|cancelled|updating)$/.test(code)
    ? code
    : "export.error.write";
}
export function ExportButton({
  matches,
  account,
  ranking,
}: {
  matches: MatchFixture[];
  account: string;
  ranking?: Ranking;
}) {
  const { t, settings } = useApp();
  const [rounds, setRounds] = useState(false);
  return (
    <ExportDialog
      disabled={!ranking}
      reset={() => setRounds(false)}
      options={
        <>
          <legend>{t("export.content")}</legend>
          <label>
            <input type="checkbox" checked disabled />
            {t("export.overview")}
          </label>
          {matches.length === 1 && (
            <label>
              <input
                type="checkbox"
                checked={rounds}
                onChange={(e) => setRounds(e.target.checked)}
              />
              {t("export.rounds")}
              <ExportRoundsHint match={matches[0]} />
            </label>
          )}
        </>
      }
      prepare={async (format) => {
        const { exportFilename, renderExport } =
          await import("./export-render");
        const data: ExportReportData = {
          matches,
          account,
          ranking: ranking!,
          lang: settings.lang,
          me: settings.me,
          rounds,
          generatedAt: new Date(),
          version,
          teamwork:
            rounds && matches.length === 1
              ? await teamworkExport(matches[0], settings.lang, settings.me)
              : undefined,
          levels:
            rounds && matches.length === 1 && levelsShown(matches[0])
              ? await levelsExport(matches[0], settings.tacticsDetail)
              : undefined,
        };
        return {
          filename: exportFilename(data, format),
          html: renderExport(data, await exportAssets(matches)),
          command: "export_report",
          source: { matchIds: matches.map((m) => m.id), playerKey: account },
        };
      }}
    />
  );
}

export function CoachExportButton({ result }: { result: CoachResult }) {
  return (
    <ExportDialog
      prepare={async (format) => {
        const { renderCoachExport } = await import("./export-render");
        return {
          filename: `demo-coach-tactics-${new Date(result.created_at * 1000).toISOString().slice(0, 10)}.${format}`,
          html: renderCoachExport(result, await exportAssets([])),
          command: "coach_export",
          source: { replayHashes: result.replay_hashes },
        };
      }}
    />
  );
}

function ExportDialog({
  disabled,
  reset,
  options,
  prepare,
}: {
  disabled?: boolean;
  reset?: () => void;
  options?: React.ReactNode;
  prepare: (format: Format) => Promise<ExportJob>;
}) {
  const { t } = useApp();
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<Format>("html");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [path, setPath] = useState("");
  const [downloaded, setDownloaded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else if (wasOpen.current) trigger.current?.focus();
    wasOpen.current = open;
  }, [open]);
  async function run() {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    setPath("");
    setDownloaded(false);
    try {
      const job = await prepare(format);
      if (!native) {
        if (
          !import.meta.env.DEV ||
          job.command !== "coach_export" ||
          format !== "html"
        )
          throw Error("export.error.write");
        const url = URL.createObjectURL(
          new Blob([job.html], { type: "text/html" }),
        );
        const link = document.createElement("a");
        link.href = url;
        link.download = job.filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setDownloaded(true);
        return;
      }
      const target = await save({
        defaultPath: job.filename,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (!target) throw Error("export.error.cancelled");
      const status = await invoke<string>(job.command, {
        html: job.html,
        format,
        ...job.source,
        path: target,
      });
      // macOS and Windows both write the PDF straight to the chosen path (P6-1a).
      if (status !== "written") throw Error("export.error.write");
      setPath(target);
    } catch (e) {
      setError(exportErrorKey(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        className="btn export-trigger"
        ref={trigger}
        disabled={disabled}
        onClick={() => {
          reset?.();
          setFormat("html");
          setError("");
          setPath("");
          setDownloaded(false);
          setOpen(true);
        }}
      >
        {t("export.button")}
      </button>
      {open && (
        <dialog
          ref={dialog}
          className="export-dialog card"
          aria-labelledby="export-title"
          onCancel={(e) => {
            if (busy) e.preventDefault();
            else setOpen(false);
          }}
        >
          <h2 id="export-title">{t("export.title")}</h2>
          {options && <fieldset disabled={busy}>{options}</fieldset>}
          <p className="label">{t("export.format")}</p>
          <div className="seg">
            {(["html", "pdf"] as const).map((f) => (
              <button
                key={f}
                disabled={busy || (!native && f === "pdf")}
                aria-pressed={format === f}
                onClick={() => setFormat(f)}
              >
                {t(`export.${f}`)}
              </button>
            ))}
          </div>
          {error && (
            <p className="export-error" role="alert">
              {t(error)}
            </p>
          )}
          {downloaded && <p role="status">{t("export.success")}</p>}
          {path && (
            <p role="status">
              {t("export.success")}{" "}
              <button
                className="link"
                onClick={() =>
                  void invoke("export_open_folder", { path }).catch(() =>
                    setError("export.error.write"),
                  )
                }
              >
                {t("export.open_folder")}
              </button>
            </p>
          )}
          <div className="ctl">
            <button
              className="btn primary"
              disabled={busy}
              onClick={() => void run()}
            >
              {t(busy ? "export.busy" : "export.save")}
            </button>
            <button
              className="btn"
              disabled={busy}
              onClick={() => setOpen(false)}
            >
              {t("export.cancel")}
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
