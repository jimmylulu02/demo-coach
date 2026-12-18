// POL-1 (prototype): the usage guide as its own page (/guide), every step with a picture of the real screen and the
// place to click outlined. The pictures are live illustrations: drawn by the App from its own classes and icons with a
// made-up match (no account IDs, no player names), so they follow the UI language and theme, use the build-time agent
// icons (or the letter fallback when Riot assets are off) and contain no Riot pixels in the repository.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useApp } from "./state";
import { NavIcon } from "./nav-icon";
import { AgentIcon } from "./AgentIcon";
import { marksWidth, MatchMarks } from "./side-marks";
import { TeamName } from "./components";
import { Texts } from "./tactics";
import brand from "../../design/icon.svg?raw";

// ---- the picture frame -------------------------------------------------------------------------------------------

type Spot = { n: number; x: number; y: number; w: number; h: number };

/** A picture of part of the App: `w` × `h` logical pixels drawn with the App's own CSS, scaled down to fit (never up).
 *  Elements marked `data-hl="<n>"` get a red outline and a numbered badge; the numbers match `notes` below it. */
function Shot({ w, h, notes, label, children }: { w: number; h: number; notes: string[]; label: string; children: ReactNode }) {
  const outer = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [spots, setSpots] = useState<Spot[]>([]);
  const { settings } = useApp();
  useLayoutEffect(() => {
    const el = outer.current!;
    const fit = () => setScale(Math.min(1, el.clientWidth / w));
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(fit);
    watch.observe(el);
    return () => watch.disconnect();
  }, [w]);
  useLayoutEffect(() => {
    const box = inner.current!;
    inner.current!.setAttribute("inert", "");
    const measure = () => {
      const b = box.getBoundingClientRect();
      const k = b.width / w || 1;
      const next = [...box.querySelectorAll<HTMLElement>("[data-hl]")].map((el) => {
        const r = el.getBoundingClientRect();
        return { n: Number(el.dataset.hl), x: (r.left - b.left) / k, y: (r.top - b.top) / k, w: r.width / k, h: r.height / k };
      });
      // unchanged: keep the old array (no new render)
      setSpots((old) => (JSON.stringify(old) === JSON.stringify(next) ? old : next));
    };
    measure();
    // fonts and agent icons can move things after the first layout (POL-1b fix 1: measured again when the fonts are
    // ready, when an icon loads and when a target or the picture changes size, not after a fixed delay)
    let live = true;
    const again = () => live && measure();
    void document.fonts?.ready.then(again);
    box.addEventListener("load", again, true);
    const watch = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(again);
    watch?.observe(box);
    box.querySelectorAll("[data-hl]").forEach((el) => watch?.observe(el));
    return () => {
      live = false;
      box.removeEventListener("load", again, true);
      watch?.disconnect();
    };
  }, [scale, settings.lang, settings.theme, w]);
  const pad = 5;
  return (
    <figure className="gshot" style={{ maxWidth: w + 2 }}>
      <div ref={outer} className="gshot-fit" style={{ height: h * scale }} role="img" aria-label={label}>
        <div ref={inner} className="gshot-win" style={{ width: w, height: h, transform: `scale(${scale})` }} aria-hidden="true">
          {children}
          <svg className="gshot-over" viewBox={`0 0 ${w} ${h}`} width={w} height={h}>
            <defs>
              <mask id={`gm-${label.length}-${w}-${h}`}>
                <rect width={w} height={h} fill="white" />
                {spots.map((s, i) => (
                  <rect key={i} x={s.x - pad} y={s.y - pad} width={s.w + 2 * pad} height={s.h + 2 * pad} rx="6" fill="black" />
                ))}
              </mask>
            </defs>
            <rect className="gshot-dim" width={w} height={h} mask={`url(#gm-${label.length}-${w}-${h})`} />
            {spots.map((s, i) => (
              <g key={i}>
                <rect className="gshot-ring" x={s.x - pad} y={s.y - pad} width={s.w + 2 * pad} height={s.h + 2 * pad} rx="6" />
                <circle className="gshot-badge" cx={Math.min(w - 14, s.x + s.w + pad)} cy={Math.max(14, s.y - pad)} r="12" />
                <text className="gshot-badge-n" x={Math.min(w - 14, s.x + s.w + pad)} y={Math.max(14, s.y - pad)} textAnchor="middle" dominantBaseline="central">
                  {s.n}
                </text>
              </g>
            ))}
          </svg>
        </div>
      </div>
      <figcaption>
        <ol className="gshot-notes">
          {notes.map((n, i) => (
            <li key={i}>
              <span className="gshot-num" aria-hidden="true">{i + 1}</span>
              <span>{n}</span>
            </li>
          ))}
        </ol>
      </figcaption>
    </figure>
  );
}

// ---- made-up data ------------------------------------------------------------------------------------------------

const OURS = ["Sage", "Jett", "Omen", "Sova", "Killjoy"];
const THEIRS = ["Reyna", "Viper", "Breach", "Cypher", "Skye"];
const ROLE: Record<string, string> = {
  Sage: "sentinel", Jett: "duelist", Omen: "controller", Sova: "initiator", Killjoy: "sentinel",
  Reyna: "duelist", Viper: "controller", Breach: "initiator", Cypher: "sentinel", Skye: "initiator",
};
const STATS: Record<string, [number, number, number, number, number, number]> = {
  Sage: [14, 12, 9, 188, 121, 22.4], Jett: [21, 15, 3, 262, 165, 27.9], Omen: [16, 14, 7, 205, 134, 19.6],
  Sova: [12, 16, 11, 161, 109, 15.2], Killjoy: [11, 15, 5, 149, 98, 24.1],
  Reyna: [19, 15, 2, 241, 152, 25.0], Viper: [15, 15, 6, 198, 127, 18.3],
};

function useNames() {
  const { settings } = useApp();
  const tx = new Texts(settings.lang, "Ascent");
  const name = (agent: string) => {
    try {
      return tx.agent(`Red ${agent}`);
    } catch {
      return agent;
    }
  };
  return { lang: settings.lang, name };
}

function Ag({ a, team, size = 20 }: { a: string; team: "ally" | "enemy"; size?: 16 | 20 | 24 }) {
  const { lang, name } = useNames();
  return (
    <span className="agent-with-icon">
      <AgentIcon name={a} zh={name(a)} lang={lang} team={team} size={size} />
      <span className="agent">{name(a)}</span>
    </span>
  );
}

// ---- pieces of the App, drawn small ----------------------------------------------------------------------------

function MiniSide({ hl = {} }: { hl?: Partial<Record<"import" | "combined" | "coach" | "match" | "marks" | "guide", number>> }) {
  const { t, settings } = useApp();
  const zh = settings.lang !== "en";
  const rows: [string, string, string, string, number, number, boolean, string[], number][] = [
    [zh ? "亚海悬城" : "Ascent", zh ? "12月16日" : "Dec 16", "Sage", "ally", 13, 9, true, [], 0],
    // both marks on one row (a data warning and a saved AI report): box 3 holds both, outside box 1 (the open match)
    [zh ? "霓虹町" : "Split", zh ? "12月15日" : "Dec 15", "Jett", "ally", 10, 13, false, ["kill_outlier"], 1],
    [zh ? "隐世修所" : "Haven", zh ? "12月14日" : "Dec 14", "Omen", "ally", 13, 11, true, [], 0],
  ];
  return (
    <aside className="side">
      <div className="brand">
        <span className="brand-mark" dangerouslySetInnerHTML={{ __html: brand.replaceAll('id="g"', 'id="gshot-brand"').replaceAll("url(#g)", "url(#gshot-brand)") }} />
        <b>{t("app.short")}</b>
      </div>
      <span className="nav" data-hl={hl.import}>
        <NavIcon name="import" />
        {t("nav.import")}
      </span>
      <span className="nav" data-hl={hl.combined}>
        <NavIcon name="combined" />
        {t("nav.combined")}
        <span className="count">3</span>
      </span>
      <span className="nav" data-hl={hl.coach}>
        <NavIcon name="coach" />
        {t("coach.title")}
      </span>
      <div className="label side-label">
        <span>{t("nav.replays")}</span>
        <span>3</span>
      </div>
      <ul className="mlist">
        {rows.map(([map, day, agent, team, a, b, won, flags, ai], i) => {
          const marks = flags.length + ai;
          return (
            <li key={i}>
              <span className="mitem" aria-current={i === 0 ? "true" : undefined} data-hl={i === 0 ? hl.match : undefined}>
                <span className="m-map">
                  <span className="m-name">{map}</span>
                  {marks > 0 && <span className="m-marks-slot" style={{ width: marksWidth(marks) }} data-hl={hl.marks} />}
                </span>
                <span className="m-sub">
                  <span className="m-meta">
                    {day} · {t("queue.competitive")}
                  </span>
                  <span>·</span>
                  <Ag a={agent} team={team as "ally"} size={16} />
                </span>
                <span className="m-score">
                  {a}–{b}
                  <span className={`wl ${won ? "w" : "l"}`}>{t(won ? "common.won" : "common.lost")}</span>
                </span>
              </span>
              <MatchMarks flags={flags} reports={ai} />
            </li>
          );
        })}
      </ul>
      <div className="side-foot">
        <span className="nav" data-hl={hl.guide}>
          <NavIcon name="guide" />
          {t("guide.nav")}
        </span>
        <span className="nav">
          <NavIcon name="settings" />
          {t("nav.settings")}
        </span>
      </div>
    </aside>
  );
}

function ReportHead({ tabs, exportHl }: { tabs?: number; exportHl?: number }) {
  const { t, settings } = useApp();
  const zh = settings.lang !== "en";
  return (
    <header className="report-head">
      <span className="crumb">← {t("report.back")}</span>
      <div className="report-title">
        <h1>{zh ? "亚海悬城" : "Ascent"}</h1>
        <span className="muted">13 : 9 · {t("queue.competitive")} · {zh ? "12月16日 21:40" : "Dec 16, 21:40"}</span>
      </div>
      <span className="btn export-trigger" data-hl={exportHl}>
        {t("export.button")}
      </span>
      <div className="players">
        <span className="pchip" aria-pressed="true">
          <Ag a="Sage" team="ally" />
          <span className="me">★ {t("scoreboard.me_badge")}</span>
        </span>
      </div>
      <nav className="tabs" data-hl={tabs}>
        {["overview", "rounds", "ai"].map((k, i) => (
          <span key={k} className="tab" aria-selected={i === 1}>
            {t("report.tab_" + k)}
          </span>
        ))}
      </nav>
    </header>
  );
}

// ---- the pictures --------------------------------------------------------------------------------------------------

function PicImport() {
  const { t } = useApp();
  return (
    <Shot w={780} h={360} label={t("settings.guide.import_head")} notes={[t("guide.c.import_nav"), t("guide.c.import_drop"), t("guide.c.import_pick")]}>
      <div className="gshot-app">
        <MiniSide hl={{ import: 1 }} />
        <main className="main">
          <div className="drop" data-hl="2">
            <svg className="reticle" viewBox="0 0 72 72" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M23 9H9V23M49 9H63V23M9 49V63H23M63 49V63H49M36 22V50M22 36H50" />
              <circle cx="36" cy="36" r="10" />
            </svg>
            <h1>{t("drop.title")}</h1>
            <p>{t("drop.subtitle")}</p>
            <span className="btn primary" data-hl="3">
              {t("drop.pick")}
            </span>
          </div>
        </main>
      </div>
    </Shot>
  );
}

function PicMe() {
  const { t } = useApp();
  const row = (a: string, team: "ally" | "enemy", me = false) => {
    const s = STATS[a];
    return (
      <tr key={a} className={me ? "sel" : ""}>
        <td>
          <input className="cbox" type="checkbox" readOnly checked={me} data-hl={me ? 1 : undefined} />
        </td>
        <td>
          <Ag a={a} team={team} size={24} />
          <small className="role">{t(`role.${ROLE[a]}`)}</small>
        </td>
        <td className="n">
          {s[0]} / {s[1]} / {s[2]}
        </td>
        <td className="n">{s[3]}</td>
        <td className="n">{s[4]}</td>
        <td className="n">{s[5].toFixed(1)}%</td>
        <td className="n">
          <span className="star" aria-pressed={me} data-hl={me ? 2 : undefined}>
            ★
          </span>
        </td>
      </tr>
    );
  };
  return (
    <Shot w={760} h={372} label={t("settings.guide.me_head")} notes={[t("guide.c.me_tick"), t("guide.c.me_star")]}>
      <div className="gshot-pad">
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
              <tr className="team-row">
                <td colSpan={7}>
                  <TeamName team="Red" ally="Red" /> · 13 <span className="res ally">{t("common.won")}</span>
                </td>
              </tr>
              {["Jett", "Omen", "Sage", "Sova"].map((a) => row(a, "ally", a === "Sage"))}
              <tr className="team-row">
                <td colSpan={7}>
                  <TeamName team="Blue" ally="Red" /> · 9 <span className="res enemy">{t("common.lost")}</span>
                </td>
              </tr>
              {["Reyna"].map((a) => row(a, "enemy"))}
            </tbody>
          </table>
        </section>
      </div>
    </Shot>
  );
}

function PicReport() {
  const { t } = useApp();
  return (
    <Shot
      w={820}
      h={340}
      label={t("settings.guide.report_head")}
      notes={[t("guide.c.report_match"), t("guide.c.report_tabs"), t("settings.guide.marks")]}
    >
      <div className="gshot-app">
        <MiniSide hl={{ match: 1, marks: 3 }} />
        <main className="main">
          <div className="page">
            <ReportHead tabs={2} />
          </div>
        </main>
      </div>
    </Shot>
  );
}

const STRIP: [number, "ally" | "enemy", "A" | "D", boolean][] = [
  [1, "ally", "A", true], [2, "enemy", "A", false], [3, "ally", "A", false], [4, "ally", "A", true], [5, "enemy", "A", false],
  [6, "ally", "A", false], [7, "ally", "A", false], [8, "enemy", "A", true], [9, "ally", "A", false], [10, "ally", "A", false],
  [11, "enemy", "A", false], [12, "ally", "A", false], [13, "ally", "D", false], [14, "enemy", "D", true], [15, "ally", "D", false],
];

function PicRounds() {
  const { t } = useApp();
  return (
    <Shot w={760} h={210} label={t("settings.guide.report_rounds")} notes={[t("guide.c.rounds_chip"), t("guide.c.rounds_review")]}>
      <div className="gshot-pad">
        <div className="card rstrip">
          <div className="rs-head">
            <span className="label">{t("rounds.strip")}</span>
            <span className="num">13 : 9</span>
          </div>
          <div className="rs-row">
            {STRIP.map(([n, team, side, mine], i) => (
              <span key={n} style={{ display: "contents" }}>
                {i > 0 && STRIP[i - 1][2] !== side && <span className="rs-half" />}
                <span className={`rchip ${team}${mine ? " mine" : ""}`} data-hl={n === 4 ? 1 : undefined}>
                  <b>{n}</b>
                  <small>{t(`scaffold.${side === "A" ? "attack" : "defense"}_short`)}</small>
                </span>
              </span>
            ))}
          </div>
          <div className="rs-review">
            <span className="label">{t("round_review.open")}</span>
            {STRIP.map(([n]) => (
              <span key={n} className="rr-entry" data-hl={n === 4 ? 2 : undefined}>
                {n}
              </span>
            ))}
          </div>
          <small className="rs-mark">{t("assessment_ui.me.mark", { who: useNames().name("Sage") })}</small>
        </div>
      </div>
    </Shot>
  );
}

function PicReplayKeys() {
  const { t, settings } = useApp();
  const { name } = useNames();
  const lang = settings.lang;
  // a made-up round: 1:40 of timeline, kills and utility ticks, the player's clutch from 0:41 to the round's end
  const ticks = [8, 14, 19, 27, 33, 41, 46, 55, 58, 63];
  const kills = [22, 37, 52, 58.5, 71, 88];
  const caption =
    lang === "en"
      ? `0:41 ${name("Sage")} was the last one alive; 2 left on the other side.`
      : `0:41，只剩${name("Sage")}一个人，对面还有 2 人。`;
  return (
    <Shot w={800} h={150} label={t("guide.key_moments_head")} notes={[t("guide.c.replay_caption"), t("guide.c.replay_key")]}>
      <div className="gshot-dialog">
        <div className="replay-key" data-active="" data-hl="1">
          <span className="replay-key-mark">◆</span>
          <span className="label">{t("replay.key_label")} 2/2</span>
          <span className="pill warn">{t("assessment_ui.me.kind.clutch", { n: 2 })}</span>
          <span className="replay-key-text">
            <span>{caption}</span> <span className="faint">{t("replay.key_end_round", { clock: "0:12" })}</span>
          </span>
          <span className="res ally">{t("assessment_ui.me.won")}</span>
        </div>
        <footer className="replay-controls">
          <div className="replay-buttons">
            <span className="btn">⏮</span>
            <span className="btn primary replay-play">▶ {t("replay.play")}</span>
            <span className="btn">⏭</span>
          </div>
          <div className="replay-timeline">
            <div className="replay-ticks" data-hl="2">
              {ticks.map((x) => (
                <i key={`u${x}`} className={`tick-util ${x % 2 ? "ally" : "enemy"}`} style={{ left: `${x}%` }} />
              ))}
              {kills.map((x, i) => (
                <i key={`k${x}`} className={`tick-kill ${i % 2 ? "ally" : "enemy"}`} style={{ left: `${x}%` }} />
              ))}
              <span className="key-band" style={{ left: "58.5%", width: "29.5%" }} />
              <b className="key-dot" style={{ left: "22%" }}>◆</b>
              <b className="key-dot" style={{ left: "58.5%" }}>◆</b>
            </div>
            <input type="range" min={0} max={100} value={58.5} readOnly />
          </div>
        </footer>
      </div>
    </Shot>
  );
}

function PicCombined() {
  const { t } = useApp();
  return (
    <Shot w={300} h={250} label={t("settings.guide.combined_head")} notes={[t("guide.c.combined_nav")]}>
      <div className="gshot-app gshot-side-only">
        <MiniSide hl={{ combined: 1 }} />
      </div>
    </Shot>
  );
}

function PicAi() {
  const { t } = useApp();
  return (
    <Shot w={760} h={300} label={t("settings.guide.ai_head")} notes={[t("guide.c.ai_key"), t("guide.c.ai_new")]}>
      <div className="gshot-pad gshot-col">
        <section className="card set-sec">
          <h2>{t("settings.ai")}</h2>
          <div className="gshot-group" data-hl="1">
            <div className="set-row">
              <div>
                <b>{t("settings.provider")}</b>
              </div>
              <div className="ctl">
                <div className="seg">
                  <button aria-pressed="true">Claude</button>
                  <button>OpenAI</button>
                  <button>DeepSeek</button>
                </div>
              </div>
            </div>
            <div className="set-row">
              <div>
                <b>{t("settings.key")}</b>
              </div>
              <div className="ctl">
                <input className="input" type="password" readOnly value="••••••••••••" style={{ width: 240 }} />
                <span className="btn">{t("common.save")}</span>
              </div>
            </div>
          </div>
        </section>
        <div className="page-head coach-list-head">
          <h1>{t("coach.title")}</h1>
          <span className="btn primary coach-new-btn" data-hl="2">
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 2.5v11M2.5 8h11" />
            </svg>
            {t("coach.new_report")}
          </span>
        </div>
      </div>
    </Shot>
  );
}

function PicExport() {
  const { t } = useApp();
  return (
    <Shot w={760} h={330} label={t("settings.guide.export_head")} notes={[t("guide.c.export_btn"), t("guide.c.export_format")]}>
      <div className="gshot-pad">
        <div className="page">
          <ReportHead exportHl={1} />
        </div>
        <div className="card gshot-export">
          <h2>{t("export.title")}</h2>
          <div className="gshot-export-row">
            <span className="label">{t("export.format")}</span>
            <div className="seg" data-hl="2">
              <button aria-pressed="true">{t("export.html")}</button>
              <button>{t("export.pdf")}</button>
            </div>
          </div>
          <div className="gshot-export-row">
            <span className="btn">{t("export.cancel")}</span>
            <span className="btn primary">{t("export.save")}</span>
          </div>
        </div>
      </div>
    </Shot>
  );
}

// ---- the page ------------------------------------------------------------------------------------------------------

const STEPS = ["replays", "import", "me", "report", "combined", "ai", "export", "privacy"] as const;

export function GuidePage() {
  const { t } = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const top = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const id = location.hash.slice(1);
    if (id) document.getElementById(`guide-${id}`)?.scrollIntoView({ block: "start" });
    else top.current?.scrollIntoView({ block: "start" });
  }, [location.key]);
  // the App's history: back when there is a page to go back to, else the import page
  const back = () => (location.key !== "default" && window.history.length > 1 ? navigate(-1) : navigate("/import"));
  const head = (key: string) => (
    <h2>
      <span className="guide-n">{STEPS.indexOf(key as (typeof STEPS)[number]) + 1}</span>
      {t(`settings.guide.${key}_head`)}
    </h2>
  );
  return (
    <article className="guide-page" ref={top}>
      <button type="button" className="crumb" onClick={back}>
        ← {t("guide.back")}
      </button>
      <div className="page-head">
        <h1>{t("settings.guide.title")}</h1>
      </div>
      <p className="muted">{t("settings.guide.intro")}</p>
      <nav className="guide-toc" aria-label={t("guide.toc")}>
        {STEPS.map((k, i) => (
          <a key={k} href={`#/guide#${k}`} onClick={(e) => {
            e.preventDefault();
            document.getElementById(`guide-${k}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
          }}>
            <span className="guide-n">{i + 1}</span>
            {t(`settings.guide.${k}_head`)}
          </a>
        ))}
      </nav>
      <p className="faint guide-pic-note">{t("guide.pic_note")}</p>

      <section className="card guide-step" id="guide-replays" data-guide="replays">
        {head("replays")}
        <p>{t("settings.guide.replays")}</p>
      </section>

      <section className="card guide-step" id="guide-import" data-guide="import">
        {head("import")}
        <p>{t("settings.guide.import")}</p>
        <PicImport />
      </section>

      <section className="card guide-step" id="guide-me" data-guide="me">
        {head("me")}
        <p>{t("settings.guide.me")}</p>
        <PicMe />
      </section>

      <section className="card guide-step" id="guide-report" data-guide="report">
        {head("report")}
        <p>{t("settings.guide.report")}</p>
        <ul>
          {["report_overview", "report_rounds", "report_ai"].map((key) => (
            <li key={key}>{t(`settings.guide.${key}`)}</li>
          ))}
        </ul>
        <PicReport />
        <h3>{t("guide.rounds_head")}</h3>
        <p>{t("settings.guide.report_review")}</p>
        <PicRounds />
        <h3>{t("guide.key_moments_head")}</h3>
        <p>{t("guide.key_moments")}</p>
        <PicReplayKeys />
        <p className="help" data-guide="levels">
          {t("guide.levels")}
        </p>
      </section>

      <section className="card guide-step" id="guide-combined" data-guide="combined">
        {head("combined")}
        <p>{t("settings.guide.combined")}</p>
        <PicCombined />
      </section>

      <section className="card guide-step" id="guide-ai" data-guide="ai">
        {head("ai")}
        <p>{t("guide.ai")}</p>
        <PicAi />
      </section>

      <section className="card guide-step" id="guide-export" data-guide="export">
        {head("export")}
        <p>{t("settings.guide.export")}</p>
        <PicExport />
      </section>

      <section className="card guide-step" id="guide-privacy" data-guide="privacy">
        {head("privacy")}
        <p>{t("settings.guide.privacy")}</p>
        <p className="guide-support">
          {t("guide.support")}{" "}
          <Link className="link" to="/settings#support" data-support-link>
            {t("settings.support.title")} →
          </Link>
        </p>
      </section>

      <button type="button" className="crumb" onClick={back}>
        ← {t("guide.back")}
      </button>
    </article>
  );
}

/** The link to the guide (left nav, Settings, the empty import page). */
export function GuideLink({ className = "link", children }: { className?: string; children?: ReactNode }) {
  const { t } = useApp();
  return (
    <Link className={className} to="/guide">
      {children ?? t("guide.open")}
    </Link>
  );
}
