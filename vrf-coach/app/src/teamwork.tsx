import { useEffect, useId, useRef, useState } from "react";
import { RoundStrip } from "./components";
import { displayRound } from "./replay-model";
import type { useReplay } from "./replay";
import { useApp } from "./state";
import { teamReview } from "./teamwork-model";
import type { MatchFixture, RoundSide } from "./types";

export function Teamwork({
  match,
  team,
  isAlly,
  sides,
  unsupported,
  staticMode,
  replayDisabled,
  replay,
  highlight,
  assessed = false,
  marks,
}: {
  match: MatchFixture;
  team: string;
  isAlly: boolean;
  sides: RoundSide[];
  unsupported: boolean;
  staticMode: boolean;
  replayDisabled: boolean;
  replay: ReturnType<typeof useReplay>;
  /** A round an assessment card cited; nonce changes on every click so the same round scrolls again. */
  highlight?: { r: number; nonce: number };
  /** The assessment section is shown above (its note points there). */
  assessed?: boolean;
  /** The selected player's key rounds (part B), marked ◆ in every row of this grid. */
  marks?: number[];
}) {
  const { t } = useApp();
  const id = useId();
  const [open, setOpen] = useState(isAlly);
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!highlight) return;
    setOpen(true);
    // After the grid has rendered: bring the first marked cell into view (the column is marked in every row).
    const frame = requestAnimationFrame(() => {
      const cell = box.current?.querySelector<HTMLElement>(".rcell.hl");
      const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      cell?.scrollIntoView({ block: "center", inline: "center", behavior: still ? "auto" : "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [highlight?.nonce]);
  const expanded = staticMode || open || !!highlight;
  if (!match.teamwork) return null;
  const review = expanded
    ? teamReview(match.teamwork, match.rounds, match.tactics, team)
    : null;
  const buyList = review?.buys
    .filter(({ count }) => count > 0)
    .map(({ label, count }) => t(`rounds.team.buy.${label}`, { n: count }))
    .join(" · ");
  const roleList = review?.roles
    .filter(({ count }) => count > 0)
    .map(({ role, count }) =>
      t("rounds.team.role_count", { role: t(`role.${role}`), n: count }),
    )
    .join(" · ");
  const missing = review?.roles.filter(
    ({ role, count }) =>
      count === 0 && (role === "controller" || role === "initiator"),
  );
  return (
    <section className="teamwork" aria-labelledby={id} ref={box}>
      <div className="teamwork-head">
        <h3 id={id}>{t("rounds.team.title")}</h3>
        {!staticMode && (
          <button
            type="button"
            className="btn ghost"
            aria-expanded={expanded}
            onClick={() => setOpen(!open)}
          >
            {t(`rounds.team.${open ? "collapse" : "expand"}`)}
          </button>
        )}
      </div>
      {review && (
        <>
          {!unsupported && (
            <>
              {staticMode ? (
                <p className="teamwork-note">{t("rounds.team.note_static")}</p>
              ) : (
                <>
                  {assessed && <p className="teamwork-note">{t("rounds.team.note")}</p>}
                  <p className="teamwork-note teamwork-legend">{t("rounds.team.legend")}</p>
                </>
              )}
              {sides.map((side) => (
                <div className="teamwork-side" key={side}>
                  <h4 className="label">{t(`tactics:side.${side}`)}</h4>
                  {review.grid(side).map((row) => {
                    const label = t(`rounds.team.row.${row.key}`);
                    const cells = row.cells.map((c) => {
                      const round = displayRound(c.round);
                      const won = c.won === isAlly;
                      const hit = c.fact?.hit ?? null;
                      const answer = c.afk
                        ? t("rounds.team.afk")
                        : t(
                            `rounds.team.${hit === null ? "na" : hit ? "yes" : "no"}`,
                          );
                      const aria = t("rounds.team.cell_aria", {
                        round,
                        row: label,
                        answer,
                        winner: t(`team.${won ? "ally" : "enemy"}_long`),
                      });
                      return {
                        round,
                        won,
                        hit,
                        tag: c.fact?.tag ?? "",
                        time: c.fact?.time,
                        label:
                          row.key === "left_early" &&
                          hit !== null &&
                          !staticMode &&
                          !replayDisabled
                            ? t(
                                `rounds.team.${hit ? "first_departure" : "enemy_execute"}`,
                                { cell: aria },
                              )
                            : aria,
                      };
                    });
                    return (
                      <div
                        className="teamwork-row"
                        key={row.key}
                        data-fact={row.key}
                      >
                        <span className="teamwork-label">{label}</span>
                        <strong className="teamwork-count num">
                          {row.hits} / {row.eligible}
                        </strong>
                        <RoundStrip
                          groups={[{ cells }]}
                          hitWord={t("rounds.team.yes")}
                          missWord={t("rounds.team.no")}
                          naWord={t("rounds.team.na")}
                          staticMode={staticMode}
                          highlight={highlight?.r}
                          marks={marks}
                          cellProps={({ round, label }) => {
                            const time = cells.find(
                              (c) => c.round === round,
                            )?.time;
                            if (replayDisabled || time == null)
                              return undefined;
                            return {
                              "data-time-ms": time,
                              ...replay.snapshotProps(round - 1, {
                                kind: "moment",
                                detail: "",
                                segments: [label],
                                time_ms: time,
                                player: null,
                                ref: null,
                                index: 0,
                              }),
                            };
                          }}
                        />
                      </div>
                    );
                  })}
                  {side === "attack" && review.secondGap != null && (
                    <p className="teamwork-note">
                      {t("rounds.team.second_gap", {
                        s: review.secondGap.toFixed(1),
                      })}
                    </p>
                  )}
                </div>
              ))}
            </>
          )}
          <div className="teamwork-summary">
            <p>{t("rounds.team.buys", { list: buyList })}</p>
            <p>
              {t("rounds.team.trades", {
                deaths: review.deaths,
                traded: review.traded,
              })}
            </p>
            <p>
              {t("rounds.team.comp", { list: roleList })}
              {missing?.map(({ role }) => (
                <span key={role}>
                  {" "}
                  {t("rounds.team.comp_missing", { role: t(`role.${role}`) })}
                </span>
              ))}
            </p>
          </div>
        </>
      )}
    </section>
  );
}
