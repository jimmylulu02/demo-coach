// TD-3 phase 2: the small views the tactical detail levels share (round review table, dual replay, export). The
// facts and sentences come from levels-text.ts, the page states from levels-data.ts. Every string is a `levels.*` key.
import { createContext, useContext } from "react";
import { useApp } from "./state";
import { text, type Lang } from "./i18n";
import { records, Texts } from "./tactics";
import { coachView, source, type Clk, type CoachNote, type Item, type Level, type LevelText, type TimeRow } from "./levels-text";
import type { TeamLevels } from "./levels-data";
import type { LevelRow, MatchFixture } from "./types";

/** The level's shared name (简单 / 标准 / 详细; TA-6w, the AI report row uses the same keys). */
export const levelName = (lang: Lang, level: Level) => text(lang, `coach.detail_${level}`);

/** "战术分析详细程度：标准 · 去设置里改" — a link to the setting (the only switch, U2). The export writes the header
 *  line instead (it records the level of the file). */
export function LevelCorner({ level, staticMode = false }: { level: Level; staticMode?: boolean }) {
  const { settings, t } = useApp();
  const name = levelName(settings.lang, level);
  if (staticMode)
    return (
      <p className="lv-header" data-tactics-detail={level}>
        {t("levels.header", { level: name })}
      </p>
    );
  return (
    <p className="lv-corner-wrap">
      <a className="lv-corner" href="#/settings#tactics-detail" data-level={level}>
        {t("levels.corner", { level: name })}
      </a>
    </p>
  );
}

/** The grey line of a team whose level facts cannot be shown (D5): re-import, or a read error (the error style of the
 *  assessment section). Nothing for `ok`, `loading` and `unsupported`. */
export function ReadLine({ state }: { state: TeamLevels["state"] }) {
  const { t } = useApp();
  if (state === "reimport")
    return (
      <p className="lv-read faint" data-levels-read="reimport">
        {t("levels.read.reimport")}
      </p>
    );
  if (state === "error")
    return (
      <p className="lv-read ta-grey" role="alert" data-levels-read="error">
        {t("levels.read.error")}
      </p>
    );
  return null;
}

/** The strip legend of the Standard dots; with every pick on one side it says which (the two parts are separated by
 *  " · ": `dot_legend` has no final stop, Neon TD-3). */
export function dotLegend(lang: Lang, oneSide: "attack" | "defense" | null): string {
  const dot = text(lang, "levels.replay.dot_legend");
  if (!oneSide) return dot;
  return `${dot} · ${text(lang, "levels.replay.one_side", { side: text(lang, `levels.replay.side_${oneSide}`) })}`;
}

/** Today's no-execute reason of an attack round (the tactics row's `no_exec_reason`, as the execute column words
 *  it), so the Simple sentence says the same as the table at every page (I1 / I6). `round`: 1-based. */
export function noExecReason(m: MatchFixture, team: string, round: number, lang: Lang): string | null {
  const g = m.tactics;
  if (!g?.round_columns || !g?.rounds) return null;
  const row = records(g, "round_columns", "rounds").find((r) => r.round_number === round - 1 && r.team === team);
  return row ? reasonOf(new Texts(lang, g.map), row) : null;
}
/** The same reason from a tactics row the page already has (the round review table). */
export function reasonOf(tx: Texts, row: Record<string, any>): string | null {
  if (row.side !== "attack" || row.exec_class !== "none") return null;
  // "no full entry (no full entry)" says nothing: without a specific reason the Simple sentence has none (Neon TD-3)
  if (!row.no_exec_reason || row.no_exec_reason === "no_commit") return null;
  return tx.t(`no_exec.${row.no_exec_reason}`);
}

/** The level's lines of one round in the table: Simple's sentence, or Standard's "补充" (the Simple sentence first,
 *  D8, then Standard's additions). */
export function LevelLines({ items }: { items: Item[] }) {
  return (
    <ul className="lv-extra">
      {items.map((it) => (
        <li key={it.key} data-key={it.key}>
          {it.text}
        </li>
      ))}
    </ul>
  );
}

/** One coach note under its fact: head (rule of thumb / practice, confidence, source tier), the note, the solo-queue
 *  line, then the sources as outlet and title in a small fold (D4; no links in the App, the export lists URLs). */
function Note({ lt, note, staticMode }: { lt: LevelText; note: CoachNote; staticMode: boolean }) {
  const { t } = useApp();
  return (
    <div className="lv-note" data-concept={note.concept}>
      <small className="faint">{lt.noteHead(note)}</small>
      <p>{note.text}</p>
      {note.solo_queue_note && (
        <small className="lv-solo">
          {t("levels.note.solo")}
          {note.solo_queue_note}
        </small>
      )}
      {note.sources.length > 0 && (
        <details className="lv-src" open={staticMode}>
          <summary>{t("levels.note.sources", { n: note.sources.length })}</summary>
          <ul>
            {note.sources.map((id) => (
              <li key={id}>{lt.sourceLine(id)}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** TD-4b: the Detailed export prints each coach note once. The rounds keep the measured line and a numbered reference
 *  ("→ 教练说法 3（见附录）"); the notes appendix after the rounds prints each cited note once, numbered in order of
 *  first appearance. One registry per export: the static render is synchronous and in document order, so every
 *  reference in the rounds is numbered before the appendix (rendered after the rounds section) reads the list. */
export class NoteRefs {
  readonly list: { n: number; lt: LevelText; note: CoachNote }[] = [];
  private byConcept = new Map<string, number>();
  /** The note's number (the first reference adds it to the appendix). */
  ref(lt: LevelText, note: CoachNote): number {
    let n = this.byConcept.get(note.concept);
    if (n === undefined) {
      n = this.list.length + 1;
      this.byConcept.set(note.concept, n);
      this.list.push({ n, lt, note });
    }
    return n;
  }
}
/** Set only by the Detailed export; the App and the other levels render the note inline (null). */
export const NoteRefsContext = createContext<NoteRefs | null>(null);

/** The export's appendix of the coach notes: each cited note once, numbered as the references in the rounds (the
 *  same pieces as the inline note: head, text, solo-queue line, sources as outlet and title; URLs stay in the sources
 *  appendix). */
export function NotesAppendix({ refs }: { refs: NoteRefs }) {
  const { t } = useApp();
  if (!refs.list.length) return null;
  return (
    <section className="lv-notes-appendix" data-notes={refs.list.length}>
      <h2>{t("levels.notes.head")}</h2>
      <p className="faint">{t("levels.notes.intro")}</p>
      <ol>
        {refs.list.map(({ n, lt, note }) => (
          <li key={note.concept} className="lv-note-entry" data-note={n} data-concept={note.concept}>
            <b>{t("levels.notes.entry", { n })}</b>
            <Note lt={lt} note={note} staticMode />
          </li>
        ))}
      </ol>
    </section>
  );
}

/** "回放看不到的：…" — what a replay cannot show (once per coach view in the App, once per team table in the export). */
export function CantSee() {
  const { t } = useApp();
  return (
    <p className="lv-cantsee faint">
      <b>{t("levels.cant_see.head")}</b>
      {t("levels.cant_see.body")}
    </p>
  );
}

/** Detailed: the "教练视角" of one round — every measured fact of the round (the Simple and Standard ones first), the
 *  coach note of each concept once, and (in the App) the "回放看不到的" line. Folded in the App, open in the export,
 *  where the note is a reference to the notes appendix (TD-4b). */
export function CoachView({
  lt,
  row,
  clk,
  reason,
  staticMode = false,
}: {
  lt: LevelText;
  row: LevelRow;
  clk: Clk;
  reason?: string | null;
  staticMode?: boolean;
}) {
  const { t } = useApp();
  // the Detailed export: a numbered reference to the notes appendix instead of the note (TD-4b)
  const refs = useContext(NoteRefsContext);
  const view = coachView(lt, row, clk, reason);
  return (
    <details className="lv-coach" open={staticMode} data-r={row.r}>
      <summary>
        <b>{t("levels.coach.title")}</b> <span className="faint">{t("levels.coach.hint")}</span>
      </summary>
      {view.length ? (
        <ul>
          {view.map(({ item, note }) => {
            const n = note && staticMode && refs ? refs.ref(lt, note) : null;
            return (
              <li key={item.key} data-key={item.key} data-concept={item.concept ?? undefined}>
                <span className="lv-measured">{t("levels.coach.measured")}</span> {item.text}
                {note && n !== null ? (
                  <>
                    {" "}
                    <span className="lv-note-ref" data-note={n} data-concept={note.concept}>
                      {t("levels.note.ref", { n })}
                    </span>
                  </>
                ) : (
                  note && <Note lt={lt} note={note} staticMode={staticMode} />
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="faint">{t("levels.coach.nothing")}</p>
      )}
      {!staticMode && <CantSee />}
    </details>
  );
}

/** The clock column of one time point: "买枪阶段" for buy-phase rows (the replay starts at the buy phase's end); the
 *  round timer as is; from the plant on "+N.N 秒" / "+N.N s" with its unit (P5-2: the unit was cut, so "+12.3" read as
 *  a timer), explained once by the "after the plant" note above the list. */
function clockCell(lang: Lang, r: TimeRow) {
  return r.phase === "buy" ? text(lang, "levels.timeline.buy_phase") : r.clock;
}

/** The rows of the Detailed time point list (rule 12): seekable rows are buttons (a click moves the clock and keeps
 *  playing); buy-phase rows are grouped at the top under one note; rows after the round carry a tag. Non-seekable rows
 *  are plain, muted and not focusable (D1). The export passes no `onSeek`: every row is text. */
export function TimeRows({ rows, lang, onSeek }: { rows: TimeRow[]; lang: Lang; onSeek?: (t: number) => void }) {
  const buy = rows.filter((r) => r.phase === "buy");
  const rest = rows.filter((r) => r.phase !== "buy");
  const row = (r: TimeRow, i: number) => {
    const inner = (
      <>
        <span className="mclock">{clockCell(lang, r)}</span>
        {r.who && <span className={`mtag lv-who ${r.ours === null ? "" : r.ours ? "ally" : "enemy"}`}>{r.who}</span>}
        <span className="mtext">
          {r.text}
          {r.phase === "after" && <small className="lv-after">{text(lang, "levels.timeline.after_end")}</small>}
        </span>
      </>
    );
    return (
      <li key={i} data-k={r.k} data-phase={r.phase} data-seek={r.seek ? "true" : "false"} className={r.seek ? "" : "lv-ns"}>
        {r.seek && onSeek ? (
          <button data-t={r.t} onClick={() => onSeek(r.t)}>
            {inner}
          </button>
        ) : (
          <div className="lv-row">{inner}</div>
        )}
      </li>
    );
  };
  return (
    <>
      {buy.length > 0 && (
        <>
          <p className="lv-buy-note faint">{text(lang, "levels.timeline.buy_note")}</p>
          <ol className="mlist lv-tl" data-group="buy">
            {buy.map(row)}
          </ol>
        </>
      )}
      {rest.some((r) => r.clock.startsWith("+")) && <p className="lv-plus-note faint">{text(lang, "levels.timeline.plus_note")}</p>}
      <ol className="mlist lv-tl" data-group="round">
        {rest.map(row)}
      </ol>
    </>
  );
}

/** The export's appendix of the coach notes' sources: id, outlet, title, tier, URL as plain text (no links,
 *  NAV_EXPORT_SPEC 3). */
export function SourcesAppendix({ lang, ids }: { lang: Lang; ids: string[] }) {
  if (!ids.length) return null;
  return (
    <section className="lv-appendix" data-sources={ids.length}>
      <h2>{text(lang, "levels.sources.head")}</h2>
      <ol>
        {ids.map((id) => {
          const s = source(lang, id);
          return (
            <li key={id}>
              {s
                ? text(lang, "levels.sources.item", { id, outlet: s.outlet, title: s.title, tier: text(lang, `levels.note.tier.${s.tier}`), url: s.url })
                : id}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
