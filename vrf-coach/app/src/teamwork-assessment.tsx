// TA-4: the local team assessment section (TEAM_ASSESSMENT Part 4). The App computes it itself: the native
// `team_assessment` command (coach/local.rs) reads the stored data, teamwork-build.ts builds the cards in the frozen
// TA-3f copy (sentence for sentence the Python reference app/tests/assessment_proto.py). Links to the round review
// use round-link.ts.
import { useEffect, useId, useState, type ReactNode } from "react";
import { teamAssessment } from "./backend";
import { text, type Lang } from "./i18n";
import { encodeLink, type RoundLink, type Team } from "./round-link";
import { useApp } from "./state";
import {
  buildMatch,
  killEvents,
  mergedSection,
  type Item,
  type MePart,
  type Section,
  type Sentence,
} from "./teamwork-build";
import type { MatchFixture } from "./types";
import { figureKey, SchematicFigure, type ExportFigure } from "./export-schematics";

export type { Item, KeyRound, MePart, Section, Sentence } from "./teamwork-build";

/** Both teams' sections and part B of all ten players of one match. */
export type MatchAssessment = { sections: Record<Team, Section>; me: Record<string, MePart> };
type Loaded<T> = { state: "loading" } | { state: "ready"; data: T } | { state: "error"; error: string };

// One answer per match (and local account): the stored data does not change while the match stays imported. The
// account in the key is the one sent with the request (TA-4 fix 1), so a cached answer is always that account's.
const singles = new Map<string, Promise<MatchAssessment>>();
const mergedCache = new Map<string, Promise<Section>>();
/** Forget the cached assessments (a match was removed or the local account changed). */
export function forgetAssessments() {
  singles.clear();
  mergedCache.clear();
}

export function loadMatchAssessment(m: MatchFixture, me?: string): Promise<MatchAssessment> {
  const key = `${m.id}|${me ?? ""}`;
  let got = singles.get(key);
  if (!got) {
    got = teamAssessment([{ match_id: m.id, anchor_team: null }], me).then((answer) =>
      buildMatch(answer, m.id, killEvents(m.tactics), m.match.rounds_played),
    );
    got.catch(() => singles.delete(key));
    singles.set(key, got);
  }
  return got;
}

/** The merged section of 2-5 matches, each with the team of the local account (the picker lists only those). */
export function loadMergedAssessment(picks: { m: string; team: Team }[], me?: string): Promise<Section> {
  const key = `${picks.map((p) => `${p.m}:${p.team}`).join(",")}|${me ?? ""}`;
  let got = mergedCache.get(key);
  if (!got) {
    got = teamAssessment(
      picks.map((p) => ({ match_id: p.m, anchor_team: p.team })),
      me,
    ).then((answer) =>
      mergedSection(answer.views[0], answer.matches),
    );
    got.catch(() => mergedCache.delete(key));
    mergedCache.set(key, got);
  }
  return got;
}

function useLoaded<T>(key: string | null, load: () => Promise<T>): Loaded<T> {
  const [got, setGot] = useState<{ key: string; value: Loaded<T> }>();
  useEffect(() => {
    if (key === null) return;
    let gone = false;
    load().then(
      (data) => !gone && setGot({ key, value: { state: "ready", data } }),
      (e) => !gone && setGot({ key, value: { state: "error", error: String(e?.message ?? e) } }),
    );
    return () => {
      gone = true;
    };
  }, [key]);
  return got?.key === key ? got.value : { state: "loading" };
}

/** The assessment of one match for the report pages. `skip`: the static export passes its data in instead. */
export function useMatchAssessment(m: MatchFixture, skip = false): Loaded<MatchAssessment> {
  const { settings } = useApp();
  return useLoaded(skip ? null : `${m.id}|${settings.me ?? ""}`, () => loadMatchAssessment(m, settings.me));
}

export function useMergedAssessment(picks: { m: string; team: Team }[] | null): Loaded<Section> {
  const { settings } = useApp();
  const key = picks ? `${picks.map((p) => `${p.m}:${p.team}`).join(",")}|${settings.me ?? ""}` : null;
  return useLoaded(key, () => loadMergedAssessment(picks!, settings.me));
}

/**
 * TA-4 proto r1, the user's "显示做的很好了": one line above "做得好的" when this team has nothing to fix — no bad card
 * and no "也没做到" row — and at least one principle was actually judged (a card, a list row or the trend line).
 * Not when every principle is "样本太少" / "不适用", nor on the one-line unsupported reason.
 */
export function didWell(section: Section | undefined): boolean {
  if (!section || section.status !== "ok") return false;
  const judged = section.items.some((i) => i.place && ["card", "list", "list_hidden", "trend"].includes(i.place));
  const toFix = section.items.some(
    (i) => i.verdict === "bad" && ["card", "list", "list_hidden"].includes(i.place),
  );
  return judged && !toFix;
}

/** One sentence of the frozen copy, finished (names swapped, count nouns, Chinese spacing). */
export function sentence(lang: Lang, s: Sentence, names: Record<string, string>) {
  const [, key, params] = s;
  if (key === "raw") return String(params.text);
  return text(lang, `teamwork:${key}`, params, names);
}
/** The UI round reference: "第 13 回合" / "R13", or "M2 第 13 回合" in a merged report. */
export function roundRef(lang: Lang, r: number, alias?: string) {
  return alias
    ? text(lang, "assessment_ui.match_round", { m: alias, r })
    : text(lang, "assessment_ui.round", { r });
}
type Cite = { key: string; alias?: string; r: number };
function cites(item: Item): Cite[] {
  return item.cited
    .map((c) =>
      Array.isArray(c)
        ? c[1] == null
          ? null
          : { key: `${c[0]}:${c[1]}`, alias: c[0], r: c[1] }
        : { key: String(c), r: c },
    )
    .filter((c): c is Cite => c !== null);
}
function leadCite(item: Item): Cite | null {
  const l = item.lead;
  if (l == null) return null;
  return Array.isArray(l) ? { key: `${l[0]}:${l[1]}`, alias: l[0], r: l[1] } : { key: String(l), r: l };
}
/** The round review link of a cited round (§5.7 / B.7): the five fields plus the merged sub-anchor. */
export function linkOf(item: Item, cite: Cite): RoundLink | null {
  const f = item.links?.[cite.key];
  if (!f || item.verdict !== "bad") return null;
  const link: RoundLink = { m: f.m, team: f.team, r: f.r, p: f.p };
  if (f.a) link.a = f.a;
  if (f.sub) link.sub = f.sub;
  return link;
}

export type CiteTarget = (cite: { m: string; team: string; r: number }) => void;
export type ReplayTarget = (cite: { m: string; team: string; r: number; t?: number }) => void;

function groupSlots(rows: Sentence[]) {
  const by = new Map<string, Sentence[]>();
  for (const row of rows) {
    const slot = row[0].startsWith("round:") ? row[0] : row[0];
    by.set(slot, [...(by.get(slot) ?? []), row]);
  }
  return by;
}

function Card({
  item,
  section,
  aliasOf,
  onCite,
  onReplay,
  startOpen = false,
  compact = false,
  staticMode = false,
  figures,
}: {
  item: Item;
  section: Section;
  aliasOf: Record<string, { m: string; team: Team }>;
  onCite: CiteTarget;
  onReplay: ReplayTarget;
  startOpen?: boolean;
  compact?: boolean;
  /** The report export (NAV_EXPORT_SPEC 3): body open, no buttons or links, cited rounds as text, own figure. */
  staticMode?: boolean;
  figures?: Record<string, ExportFigure>;
}) {
  const { settings } = useApp();
  const lang = settings.lang as Lang;
  const [opened, setOpen] = useState(startOpen);
  const open = staticMode || opened;
  const id = useId();
  const names = section.names[lang];
  const rows = item.card[lang];
  const T = (key: string, vars: Record<string, unknown> = {}) => text(lang, key, vars);
  const S = (s: Sentence) => sentence(lang, s, names);
  const by = groupSlots(rows);
  const title = by.get("title")?.map(S).join("");
  const label = by.get("label")?.map(S).join(" · ");
  const join = (xs: Sentence[] = []) => xs.map(S).join(lang === "zh-CN" ? "" : " ");
  const line1 = join(by.get("line1"));
  const ref = by.get("ref")?.map(S).join("");
  const line2 = by.get("line2") ?? [];
  const roundSlots = [...by.keys()].filter((k) => k.startsWith("round:"));
  const target = (c: Cite) => {
    const a = c.alias ? aliasOf[c.alias] : { m: section.match!, team: section.team as Team };
    return { m: a.m, team: a.team, r: c.r };
  };
  const lead = leadCite(item);
  const leadLink = lead ? linkOf(item, lead) : null;
  const leadTime = lead ? item.links?.[lead.key]?.t : undefined;
  const list = cites(item);
  const split = (item.split ?? [])
    .filter(([, , of]) => of > 0)
    .map(([m, n, of]) => T("assessment_ui.split_item", { m, n, of }))
    .join(lang === "zh-CN" ? "，" : ", ");
  const heads = (k: string) => T(`teamwork:assessment.head.${k}`);
  // The export scanner admits no h5: the static card writes its body headings as bold paragraphs.
  const H5 = ({ children }: { children: ReactNode }) =>
    staticMode ? (
      <p className="ta-sub">
        <b>{children}</b>
      </p>
    ) : (
      <h5>{children}</h5>
    );
  const key = staticMode ? figureKey(item) : null;
  const figure = key ? figures?.[key] : undefined;
  return (
    <article
      className={`ta-card ta-${item.verdict} ${compact ? "compact" : ""}`}
      data-principle={item.principle}
      data-place={item.place}
      aria-labelledby={id}
    >
      <header className="ta-card-head">
        <h4 id={id}>{title}</h4>
        {label && <span className="ta-label">{label}</span>}
      </header>
      <p className="ta-line1">
        {line1}
        {ref && <span className="ta-ref"> {ref}</span>}
      </p>
      {split && <p className="ta-split">{T("assessment_ui.split_line", { list: split })}</p>}
      {staticMode && list.length > 0 && (
        <p className="ta-cites-text">
          {T("assessment_ui.export_cited", {
            list: list.map((c) => roundRef(lang, c.r, c.alias)).join(lang === "zh-CN" ? "、" : ", "),
          })}
        </p>
      )}
      {staticMode &&
        (figure ? (
          <SchematicFigure fig={figure} />
        ) : (
          item.verdict === "bad" && (
            <p className="ta-no-fig" data-figure-missing={key ?? ""}>
              {T("assessment_ui.export_no_schematic")}
            </p>
          )
        ))}
      {!staticMode && (
      <div className="ta-actions">
        {lead && (
          <button
            type="button"
            className="btn ta-btn"
            data-action="replay"
            onClick={() => onReplay({ ...target(lead), t: leadTime })}
          >
            ▶ {T("assessment_ui.replay", { round: roundRef(lang, lead.r, lead.alias) })}
          </button>
        )}
        {leadLink && (
          // A plain hash link: the HashRouter follows it, and the page also renders outside a router.
          <a
            className="btn ta-btn"
            data-action="review"
            data-link={encodeLink(leadLink)}
            href={"#" + encodeLink(leadLink)}
          >
            {T("assessment_ui.review")} ↗
          </a>
        )}
        {list.length > 0 && (
          <span className="ta-cites">
            {list.map((c) => (
              <button
                key={c.key}
                type="button"
                className={`ta-cite ${lead?.key === c.key ? "lead" : ""}`}
                data-round={c.r}
                title={lead?.key === c.key ? T("assessment_ui.lead") : undefined}
                aria-label={T(c.alias ? "assessment_ui.cite_open" : "assessment_ui.cite_aria", {
                  round: roundRef(lang, c.r, c.alias),
                })}
                onClick={() => onCite(target(c))}
              >
                {roundRef(lang, c.r, c.alias)}
              </button>
            ))}
          </span>
        )}
        {!compact && (
          <button
            type="button"
            className="btn ghost ta-more"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {T(open ? "assessment_ui.less" : "assessment_ui.details")}
          </button>
        )}
      </div>
      )}
      {open && (
        <div className="ta-body">
          <H5>{heads("what")}</H5>
          {line2.length > 0 && <p>{join(line2)}</p>}
          {roundSlots.length > 0 && (
            <ul className="ta-rounds">
              {roundSlots.map((slot) => {
                const key = slot.slice("round:".length);
                const alias = key.includes(":") ? key.split(":")[0] : undefined;
                return (
                  <li key={slot} data-round={key}>
                    {alias && <b className="ta-alias">{alias} </b>}
                    {join(by.get(slot))}
                  </li>
                );
              })}
            </ul>
          )}
          <H5>{heads("why")}</H5>
          <p>
            {join(by.get("why"))}
            {by.get("solo") && (
              <span className="ta-solo">
                {" "}
                <span className="pill neutral">{S(by.get("solo")![0])}</span>{" "}
                {by.get("solo")!.slice(1).map(S).join("")}
              </span>
            )}
          </p>
          {by.get("step") && (
            <>
              <H5>{heads("fix")}</H5>
              <ol className="ta-steps">
                {by.get("step")!.map((s, i) => (
                  <li key={i}>{S(s)}</li>
                ))}
              </ol>
            </>
          )}
          {by.get("keep") && (
            <>
              <H5>{heads("keep")}</H5>
              <ul className="ta-steps">
                {by.get("keep")!.map((s, i) => (
                  <li key={i}>{S(s)}</li>
                ))}
              </ul>
            </>
          )}
          {by.get("budget") && (
            <>
              <H5>{heads("budget")}</H5>
              <p>{join(by.get("budget"))}</p>
            </>
          )}
          {by.get("part_head") && (
            <>
              <H5>{join(by.get("part_head"))}</H5>
              <p>{join(by.get("part"))}</p>
            </>
          )}
          <H5>{heads("limit")}</H5>
          <p className="ta-limit">{join(by.get("limit"))}</p>
        </div>
      )}
    </article>
  );
}

function ListLine({
  head,
  items,
  section,
  aliasOf,
  onCite,
  onReplay,
  staticMode = false,
}: {
  head: string;
  items: Item[];
  section: Section;
  aliasOf: Record<string, { m: string; team: Team }>;
  onCite: CiteTarget;
  onReplay: ReplayTarget;
  staticMode?: boolean;
  figures?: Record<string, ExportFigure>;
}) {
  const { settings } = useApp();
  const lang = settings.lang as Lang;
  const [more, setMore] = useState(false);
  const [shown, setShown] = useState<string>();
  if (!items.length) return null;
  const names = section.names[lang];
  const visible = items.filter((i) => i.place === "list" || more);
  const hidden = items.filter((i) => i.place === "list_hidden").length;
  const row = (i: Item) => {
    const rows = i.line?.[lang] ?? [];
    const main = rows.filter((r) => r[0] === "list_row").map((r) => sentence(lang, r, names)).join("");
    const label = rows.filter((r) => r[0] === "label").map((r) => sentence(lang, r, names)).join("");
    return label ? text(lang, "teamwork:assessment.list_label", { row: main, label }) : main;
  };
  const open = items.find((i) => i.principle === shown);
  if (staticMode)
    // the export: every row (the "+N" ones too) as text, no chips
    return (
      <div className="ta-list" data-head={head}>
        <p className="ta-list-head">{text(lang, `teamwork:assessment.section.${head}`)}</p>
        <ul className="ta-list-rows">
          {items.map((i) => (
            <li key={i.principle} data-principle={i.principle}>
              {row(i)}
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className="ta-list" data-head={head}>
      <div className="ta-list-row">
        <span className="ta-list-head">{text(lang, `teamwork:assessment.section.${head}`)}</span>
        <span className="ta-chips">
          {visible.map((i) => (
            <button
              key={i.principle}
              type="button"
              className="ta-chip"
              data-principle={i.principle}
              aria-expanded={shown === i.principle}
              onClick={() => setShown(shown === i.principle ? undefined : i.principle)}
            >
              {row(i)}
            </button>
          ))}
          {hidden > 0 && !more && (
            <button
              type="button"
              className="ta-chip ta-plus"
              aria-label={text(lang, "teamwork:assessment.section.more", { n: hidden })}
              onClick={() => setMore(true)}
            >
              {text(lang, "assessment_ui.plus", { n: hidden })}
            </button>
          )}
        </span>
      </div>
      {open && (
        <Card
          key={open.principle}
          item={open}
          section={section}
          aliasOf={aliasOf}
          onCite={onCite}
          onReplay={onReplay}
          startOpen
          compact
        />
      )}
    </div>
  );
}

/** The flash-timing line of "整场规律" (1.7). Opens to the same content as a card. */
export function TrendLine({
  section,
  onCite,
  onReplay,
  staticMode = false,
}: {
  section: Section;
  onCite: CiteTarget;
  onReplay: ReplayTarget;
  /** The export: the line as text, no button. */
  staticMode?: boolean;
}) {
  const { settings } = useApp();
  const lang = settings.lang as Lang;
  const [open, setOpen] = useState(false);
  if (section.status !== "ok") return null;
  const items = section.items.filter((i) => i.place === "trend");
  const aliasOf = aliases(section);
  return (
    <>
      {items.map((i) => (
        <li key={i.principle} className="ta-trend" data-principle={i.principle}>
          <div className="ta-trend-row">
            <span>
              {(i.line?.[lang] ?? []).map((s) => sentence(lang, s, section.names[lang])).join("")}
            </span>
            {!staticMode && (
            <button
              type="button"
              className="btn ghost ta-more"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {text(lang, open ? "assessment_ui.less" : "assessment_ui.details")}
            </button>
            )}
          </div>
          {open && (
            <Card
              item={i}
              section={section}
              aliasOf={aliasOf}
              onCite={onCite}
              onReplay={onReplay}
              startOpen
              compact
            />
          )}
        </li>
      ))}
    </>
  );
}

function aliases(section: Section) {
  return Object.fromEntries(
    (section.merged ?? []).map(([a, m, team]) => [a, { m, team }]),
  ) as Record<string, { m: string; team: Team }>;
}

/** The assessment section of a single-match report or a merged report. */
export function AssessmentSection({
  section,
  failed = false,
  onCite,
  onReplay,
  startOpen = true,
  title,
  staticMode = false,
  figures,
}: {
  /** undefined while the App computes it. */
  section: Section | undefined;
  /** The computation failed (the section stays undefined). */
  failed?: boolean;
  onCite: CiteTarget;
  onReplay: ReplayTarget;
  startOpen?: boolean;
  title?: string;
  /** The report export (NAV_EXPORT_SPEC 3): open, no buttons or links; each card with its own figure. */
  staticMode?: boolean;
  /** The export's figures of this team, by "<lead_round>:<principle>". */
  figures?: Record<string, ExportFigure>;
}) {
  const { settings } = useApp();
  const lang = settings.lang as Lang;
  const [opened, setOpen] = useState(startOpen);
  const open = staticMode || opened;
  const id = useId();
  const T = (key: string, vars: Record<string, unknown> = {}) => text(lang, key, vars);
  const head = (
    <div className="ta-head">
      <h3 id={id}>{title ?? T("assessment_ui.title")}</h3>
      {section?.status === "ok" && !staticMode && (
        <button type="button" className="btn ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {T(open ? "assessment_ui.close" : "assessment_ui.open")}
        </button>
      )}
    </div>
  );
  if (!section)
    return (
      <section className="ta" aria-labelledby={id} data-status={failed ? "failed" : "loading"}>
        {head}
        <p className="ta-grey" role={failed ? "alert" : "status"}>
          {T(failed ? "assessment_ui.failed" : "assessment_ui.loading")}
        </p>
      </section>
    );
  if (section.status !== "ok")
    return (
      <section className="ta" aria-labelledby={id} data-status={section.status}>
        {head}
        <p className="ta-grey">{T(`teamwork:assessment.${section.status}`)}</p>
      </section>
    );
  const aliasOf = aliases(section);
  const of = (verdict: string, places: string[]) =>
    section.items.filter((i) => i.verdict === verdict && places.includes(i.place));
  const badCards = of("bad", ["card"]);
  const well = didWell(section);
  const goodCards = of("good", ["card"]);
  const names = section.names[lang];
  const props = { section, aliasOf, onCite, onReplay, staticMode, figures };
  return (
    <section className="ta" aria-labelledby={id} data-status="ok">
      {head}
      {open && (
        <>
          {(badCards.length > 0 || of("bad", ["list", "list_hidden"]).length > 0) && (
            <div className="ta-part" data-verdict="bad">
              <h4 className="label">{T("teamwork:assessment.section.bad")}</h4>
              {badCards.map((i) => (
                <Card key={i.principle} item={i} {...props} />
              ))}
              <ListLine head="bad_list" items={of("bad", ["list", "list_hidden"])} {...props} />
            </div>
          )}
          {well && (
            <p className="ta-well" data-line="did-well">
              {T(section.merged ? "teamwork:assessment.all_good_merged" : "teamwork:assessment.all_good")}
            </p>
          )}
          {(goodCards.length > 0 || of("good", ["list", "list_hidden"]).length > 0) && (
            <div className="ta-part" data-verdict="good">
              <h4 className="label">{T("teamwork:assessment.section.good")}</h4>
              {goodCards.map((i) => (
                <Card key={i.principle} item={i} {...props} />
              ))}
              <ListLine head="good_list" items={of("good", ["list", "list_hidden"])} {...props} />
            </div>
          )}
          {(["thin", "na"] as const).map((k) =>
            section.lines[k] ? (
              <p key={k} className="ta-grey" data-line={k}>
                {section.lines[k]![lang].map((s) => sentence(lang, s, names)).join("")}
              </p>
            ) : null,
          )}
          <p className="ta-note">
            {T("assessment_ui.ref_note", { name: T("teamwork:assessment.ref_name") })}
          </p>
        </>
      )}
    </section>
  );
}
