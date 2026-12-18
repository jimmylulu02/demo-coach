// TA-4 part B "我自己" of the round review — one player's part (the ★ me player by default, any player through
// ?player=). Only facts with a verified source (teamwork-build.ts meParts, the Python reference's me_parts):
// the cards' "你的部分" (only the player marked ★ me), entries / utility for a teammate's entry / 3 s trades from the coach request
// round blocks, and key rounds from the team_round_replay moments (clutch, first kill / first death, last round).
import { text, type Lang } from "./i18n";
import { keyNote, type KeySpan } from "./key-moments";
import type { ReplayIndex } from "./replay-model";
import { encodeLink, type Team } from "./round-link";
import { useApp } from "./state";
import {
  linkOf,
  roundRef,
  sentence,
  type Item,
  type KeyRound,
  type MatchAssessment,
  type MePart,
  type Section,
} from "./teamwork-assessment";
import type { MatchFixture, Player } from "./types";

/** The rounds to mark with ◆ in the round strip and the player's team grid. */
export function keyRounds(me: MePart | undefined): number[] {
  return [...new Set((me?.key ?? []).map((k) => k.r))];
}

/** Whose part this is: the ★ me player, a teammate of the recorder's team, or a player of the other team. */
export function whose(player: Player, me: Player | undefined): "me" | "ally" | "enemy" {
  if (me && player.key === me.key) return "me";
  return !me || player.team === me.team ? "ally" : "enemy";
}

function clock(lang: Lang, c: string | null | undefined) {
  if (!c) return "";
  return c.startsWith("+") ? text(lang, "teamwork:assessment.clock_plus", { s: c.slice(1) }) : c;
}

/** The sentence of a key round, finished in the UI language. */
export function keySentence(lang: Lang, k: KeyRound, who: string, names: Record<string, string>) {
  const other = k.other ? (names[k.other] ?? k.other.split(" ").slice(1).join(" ")) : "";
  const T = (key: string, v: Record<string, unknown>) => text(lang, `assessment_ui.me.${key}`, v);
  if (k.kind === "clutch") return T("clutch", { clock: clock(lang, k.clock), who, n_opp: k.n_opp });
  if (k.kind === "first_kill") return T("first_kill", { clock: clock(lang, k.clock), who, other });
  if (k.kind === "first_death")
    return T(k.traded ? "first_death_traded" : "first_death_untraded", { clock: clock(lang, k.clock), who, other });
  return k.died
    ? T("last_died", { who, k: k.kills ?? 0, clock: clock(lang, k.died) })
    : T("last_alive", { who, k: k.kills ?? 0 });
}

/** POL-1b fix 1: the note after a key moment's sentence on the replay (key-moments.ts `keyNote`) in the UI language,
 *  with part B's clock wording (`m:ss`, "+N.N s" after the plant); "" when there is none. */
export function keyNoteText(lang: Lang, s: KeySpan, index: ReplayIndex) {
  const n = keyNote(s, index);
  if (!n) return "";
  const down = n.vars.down?.split(", ").map((c) => clock(lang, c)).join(lang === "en" ? ", " : "、");
  return text(lang, n.key, { clock: clock(lang, n.vars.clock), ...(down ? { down } : {}) });
}

/** The cards of the player's team that hold a "你的部分" slot (only the player marked ★ me has one). */
export function partItems(section: Section | undefined): Item[] {
  if (!section || section.status !== "ok") return [];
  return section.items.filter((i) => i.card["zh-CN"].some((s) => s[0] === "part"));
}

export function MeSection({
  m,
  player,
  assessment,
  failed = false,
  onMark,
  onReplay,
}: {
  m: MatchFixture;
  player: Player;
  /** The match's assessment (undefined while the App computes it). */
  assessment: MatchAssessment | undefined;
  failed?: boolean;
  /** Show round r of `team` in the team grid (part A), as an assessment card's round chip does. */
  onMark: (team: string, r: number) => void;
  /** Open the replay of a key round at that key moment (POL-1b fix 1: the moment itself, not only its time). */
  onReplay: (k: KeyRound) => void;
}) {
  const { settings, mePlayer } = useApp();
  const lang = settings.lang as Lang;
  const T = (key: string, v: Record<string, unknown> = {}) => text(lang, key, v);
  const data: MePart | undefined = assessment?.me[player.key];
  const names = assessment?.sections.Red.names[lang] ?? {};
  const agent = lang === "en" ? player.agent_en : player.agent_zh;
  const rel = whose(player, mePlayer(m));
  const head = (
    <div className="ta-head">
      <h3>{T(`assessment_ui.me.title_${rel}`, { agent: rel === "me" ? `${agent} ★` : agent })}</h3>
    </div>
  );
  if (!data)
    return (
      <section className="ta me-part" data-part="me" data-status={assessment ? "missing" : failed ? "failed" : "loading"}>
        {head}
        <p className="ta-grey">
          {T(assessment ? "assessment_ui.me.missing" : failed ? "assessment_ui.failed" : "assessment_ui.loading")}
        </p>
      </section>
    );
  const c = data.coord;
  const chips = (rounds: number[]) =>
    rounds.length > 0 && (
      <span className="ta-cites">
        {rounds.map((r) => (
          <button
            key={r}
            type="button"
            className="ta-cite"
            data-round={r}
            aria-label={T("assessment_ui.cite_aria", { round: roundRef(lang, r) })}
            onClick={() => onMark(data.team, r)}
          >
            {roundRef(lang, r)}
          </button>
        ))}
      </span>
    );
  const rows: [string, string, number[]][] = [
    ["entry_first", T("assessment_ui.me.entry_first", { n: c.first.length, of: c.exec_rounds }), c.first],
    ["entry_follow", T("assessment_ui.me.entry_follow", { n: c.follow.length, of: c.exec_rounds }), c.follow],
    ["support", T("assessment_ui.me.support", { n: c.support.length }), c.support],
    ["traded", T("assessment_ui.me.traded", { d: c.deaths, n: c.traded.length }), c.traded],
    ["trader", T("assessment_ui.me.trader", { n: c.trader.length }), c.trader],
  ];
  const parts = data.focus ? partItems(assessment?.sections[data.team]) : [];
  const sectionNames = assessment?.sections[data.team]?.names[lang] ?? names;
  return (
    <section className="ta me-part" data-part="me" data-whose={rel} data-status="ok">
      {head}
      <p className="muted">
        {rel === "me" ? T("assessment_ui.me.intro_me") : T("assessment_ui.me.intro_other", { agent })}
      </p>

      <div className="ta-part" data-block="cards">
        <h4 className="label">{T("assessment_ui.me.cards_head")}</h4>
        {!data.focus ? (
          <p className="ta-grey" data-line="cards-none">
            {T("assessment_ui.me.cards_none", { agent })}
          </p>
        ) : parts.length === 0 ? (
          <p className="ta-grey">{T("assessment_ui.me.cards_empty")}</p>
        ) : (
          <ul className="me-cards">
            {parts.map((i) => {
              const rowsOf = (slot: string) => i.card[lang].filter((s) => s[0] === slot);
              const title = rowsOf("title").map((s) => sentence(lang, s, sectionNames)).join("");
              const part = rowsOf("part")
                .map((s) => sentence(lang, s, sectionNames))
                .join(lang === "zh-CN" ? "" : " ");
              const lead = typeof i.lead === "number" ? i.lead : null;
              const link = lead != null ? linkOf(i, { key: String(lead), r: lead }) : null;
              return (
                <li key={i.principle} className={`me-card ta-${i.verdict}`} data-principle={i.principle}>
                  <b>{title}</b>
                  <span>{part}</span>
                  {link && (
                    <a className="btn ta-btn" data-action="review" data-link={encodeLink(link)} href={"#" + encodeLink(link)}>
                      {T("assessment_ui.review")} ↗
                    </a>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="ta-part" data-block="coord">
        <h4 className="label">{T("assessment_ui.me.coord_head")}</h4>
        <ul className="me-coord">
          {rows.map(([k, line, rounds]) => (
            <li key={k} data-fact={k}>
              <span>{line}</span>
              {chips(rounds)}
            </li>
          ))}
        </ul>
      </div>

      <div className="ta-part" data-block="key">
        <h4 className="label">{T("assessment_ui.me.key_head")}</h4>
        {data.key.filter((k) => k.kind !== "last").length === 0 && (
          <p className="ta-grey">{T("assessment_ui.me.key_none", { agent })}</p>
        )}
        <ul className="me-keys">
          {data.key.map((k) => {
            const link = k.a ? encodeLink({ m: m.id, team: data.team as Team, r: k.r, a: k.a }) : null;
            return (
              <li key={`${k.kind}-${k.r}-${k.a}`} className={`me-key me-${k.kind}`} data-kind={k.kind} data-round={k.r}>
                <div className="me-key-head">
                  <span className="me-mark" aria-hidden="true">◆</span>
                  <b>{roundRef(lang, k.r)}</b>
                  <span className={`pill ${k.kind === "clutch" ? "warn" : "neutral"}`}>
                    {T(`assessment_ui.me.kind.${k.kind}`, { n: k.n_opp ?? 0 })}
                  </span>
                  <span className={`res ${k.won ? "ally" : "enemy"}`}>
                    {T(k.won ? "assessment_ui.me.won" : "assessment_ui.me.lost")}
                  </span>
                </div>
                <p>{keySentence(lang, k, agent, names)}</p>
                <div className="ta-actions">
                  {k.t != null && (
                    <button type="button" className="btn ta-btn" data-action="replay" onClick={() => onReplay(k)}>
                      ▶ {T("assessment_ui.replay", { round: roundRef(lang, k.r) })}
                    </button>
                  )}
                  {link && (
                    <a className="btn ta-btn" data-action="review" data-link={link} href={"#" + link}>
                      {T("assessment_ui.review")} ↗
                    </a>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
      <p className="ta-grey" data-line="left-out">
        {T("assessment_ui.me.left_out")}
      </p>
    </section>
  );
}
