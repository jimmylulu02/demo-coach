import { useLayoutEffect, useRef, useState } from "react";
import { AiGlyph, WarnGlyph } from "./coach";
import { TipMark } from "./components";
import { useApp } from "./state";

/** The data warnings the sidebar row marks, in this order. */
export const ROW_FLAGS = ["kill_outlier", "afk_penalty"] as const;
const MARK = 15;
const GAP = 5;
/** Width the row's button keeps free after the map name for `n` marks. */
export const marksWidth = (n: number) => (n ? n * MARK + (n - 1) * GAP : 0);

/** The sidebar row's icon-only marks (TA-6 phase 2): a warning triangle naming each data flag and the AI mark for
 *  saved AI reports, each with the App's tooltip. They are siblings of the row's button (a focusable mark inside a
 *  button is not allowed), drawn over the `.m-marks-slot` the button keeps free after the map name. */
export function MatchMarks({ flags, reports }: { flags: string[]; reports: number }) {
  const { t, settings } = useApp();
  const self = useRef<HTMLSpanElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const warns = ROW_FLAGS.filter((f) => flags.includes(f));
  useLayoutEffect(() => {
    const row = self.current?.parentElement;
    const slot = row?.querySelector<HTMLElement>(".m-marks-slot");
    if (!row || !slot) return;
    const place = () => setAt({ left: slot.offsetLeft, top: slot.offsetTop });
    place();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(place);
    watch.observe(row);
    return () => watch.disconnect();
  }, [warns.length, reports, settings.lang]);
  if (!warns.length && !reports) return null;
  const sep = settings.lang === "en" ? ": " : "：";
  const warnLines = warns.map((f) => ({ key: f, text: `${t(`flag.${f}`)}${sep}${t(`flag.${f}_tip`)}` }));
  return (
    <span
      ref={self}
      className="m-marks"
      style={at ? { left: at.left, top: at.top } : { visibility: "hidden" }}
    >
      {warns.length > 0 && (
        <TipMark
          className="warn-mark"
          label={warnLines.map((l) => l.text).join(" ")}
          lines={warnLines}
          data={{ "data-flags": warns.join(" ") }}
        >
          <WarnGlyph />
        </TipMark>
      )}
      {reports > 0 && (
        <TipMark
          className="ai-mark"
          label={t(reports === 1 ? "nav.ai_mark_one" : "nav.ai_mark", { n: reports })}
          lines={[
            // TA-6w: a whole sentence, so English needs its singular
            { key: "count", text: t(reports === 1 ? "nav.ai_mark_one" : "nav.ai_mark", { n: reports }) },
            { key: "where", text: t("coach.ai_mark_where") },
          ]}
          data={{ "data-ai-reports": reports }}
        >
          <AiGlyph />
        </TipMark>
      )}
    </span>
  );
}
