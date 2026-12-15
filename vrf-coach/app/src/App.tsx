import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  HashRouter,
  Link,
  Navigate,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useParams,
} from "react-router-dom";
import { useApp, Provider } from "./state";
import { ImportPage, Report, Scoreboard, Combined } from "./pages";
import { Settings } from "./settings";
import { CoachPage, useSavedReportCounts } from "./coach";
import { marksWidth, MatchMarks, ROW_FLAGS } from "./side-marks";
import { native } from "./backend";
import { date } from "./format";
import { Agent, Flags } from "./components";
import brand from "../../design/icon.svg?raw";
// P6-1b: the legal pages and their texts load only when opened (own chunk, offline).
const LegalPage = lazy(() => import("./legal").then((m) => ({ default: m.LegalPage })));
function NavIcon({
  name,
}: {
  name: "import" | "combined" | "coach" | "settings";
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      {name === "import" && <path d="M8 3v10M3 8h10" />}
      {name === "combined" && <path d="M3.5 13V8.5M8 13V3M12.5 13V6" />}
      {name === "coach" && <path d="M2 2.5h12v8H8l-4 3v-3H2zM5 6.5h6" />}
      {name === "settings" && (
        <>
          <path d="M2.5 5h11M2.5 11h11" />
          <circle cx="6" cy="5" r="1.6" fill="currentColor" />
          <circle cx="10.5" cy="11" r="1.6" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
function MatchRoute({ report = false }: { report?: boolean }) {
  const { id, tab } = useParams();
  const { matches, t, jobs } = useApp();
  const m = matches.find((m) => m.id === id);
  if (!m)
    return jobs.some(
      (j) => j.status === "reading" || j.status === "analyzing",
    ) ? (
      <>
        <p>{t("report.loading")}</p>
        {[1, 2, 3].map((i) => (
          <div key={i} className="skeleton" />
        ))}
      </>
    ) : (
      <Navigate to="/import" replace />
    );
  return report ? (
    <Report m={m} tab={tab ?? "overview"} />
  ) : (
    <Scoreboard m={m} />
  );
}
function CombinedRoute() {
  const { tab } = useParams();
  if (tab === "ai") return <Navigate replace to="/combined/overview" />;
  return <Combined tab={tab ?? "overview"} />;
}
function Frame() {
  const {
    t,
    settings,
    setSettings,
    ready,
    matches,
    remove,
    selection,
    mePlayer,
    allyTeam,
    addFiles,
    over,
    setOver,
    error,
  } = useApp();
  const location = useLocation();
  const navigate = useNavigate();
  const [restored, setRestored] = useState(false);
  const main = useRef<HTMLElement>(null);
  const meMatches = matches.filter((m) => mePlayer(m));
  // TA-6 proto rev 1: the blue AI mark on matches that are in a saved AI report
  const aiReports = useSavedReportCounts(
    matches.map((m) => m.id).join(","),
    location.pathname,
  );
  const countedMatches = meMatches.filter(
    (m) => !m.match.flags.includes("kill_outlier"),
  ).length;
  useEffect(() => {
    if (ready && !restored) {
      setRestored(true);
      if (matches.length && settings.route && location.pathname === "/")
        navigate(settings.route, { replace: true });
    }
  }, [ready]);
  useEffect(() => {
    if (ready && restored)
      setSettings((old) => ({
        ...old,
        route: location.pathname + location.search,
      }));
  }, [location.pathname, location.search, ready, restored]);
  if (!ready)
    return (
      <main>
        <p>{t("report.loading")}</p>
      </main>
    );
  return (
    <div
      className={`app ${location.pathname === "/coach" ? "coach-frame" : ""}`}
      onDragOver={(e) => {
        if (!native) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!native) addFiles(Array.from(e.dataTransfer.files, (f) => f.name));
      }}
    >
      <aside className="side">
        <button className="skip-link" onClick={() => main.current?.focus()}>
          {t("nav.skip")}
        </button>
        <div className="brand">
          <span
            className="brand-mark"
            dangerouslySetInnerHTML={{
              __html: brand
                .replaceAll('id="g"', 'id="sidebar-brand"')
                .replaceAll("url(#g)", "url(#sidebar-brand)"),
            }}
          />
          <b>{t("app.short")}</b>
        </div>
        <Link
          className="nav"
          aria-current={location.pathname === "/import" ? "true" : undefined}
          to="/import"
        >
          <NavIcon name="import" />
          {t("nav.import")}
        </Link>
        <button
          className="nav"
          aria-current={
            location.pathname.startsWith("/combined") ? "true" : undefined
          }
          disabled={meMatches.length < 2}
          title={meMatches.length < 2 ? t("nav.combined_disabled") : undefined}
          onClick={() => navigate("/combined/overview")}
        >
          <NavIcon name="combined" />
          {t("nav.combined")}
          <span className="count">{countedMatches}</span>
        </button>
        <Link
          className="nav"
          to="/coach"
          aria-current={location.pathname === "/coach" ? "page" : undefined}
        >
          <NavIcon name="coach" />
          {t("coach.title")}
        </Link>
        <div className="label side-label">
          <span>{t("nav.replays")}</span>
          <span>{matches.length}</span>
        </div>
        <ul className="mlist">
          {[...matches]
            .sort((a, b) =>
              b.match.started_at.localeCompare(a.match.started_at),
            )
            .map((m) => {
              const p =
                mePlayer(m) ??
                m.players.find((p) => selection(m).includes(p.key));
              const ally = allyTeam(m, p);
              const won = m.match.winning_team === ally;
              const warns = ROW_FLAGS.filter((f) => m.match.flags.includes(f));
              return (
                <li key={m.id}>
                  <button
                    className="mitem"
                    aria-current={
                      location.pathname.includes(m.id) ? "true" : undefined
                    }
                    onClick={() =>
                      navigate(
                        p
                          ? `/match/${m.id}/report/overview?player=${encodeURIComponent(p.key)}`
                          : `/match/${m.id}/scoreboard`,
                      )
                    }
                  >
                    <span className="m-map">
                      <span className="m-name">
                        {m.match[settings.lang === "en" ? "map_en" : "map_zh"]}
                      </span>
                      {/* the marks themselves are the row's siblings (MatchMarks): kept free here */}
                      {warns.length + (aiReports[m.id] ? 1 : 0) > 0 && (
                        <span
                          className="m-marks-slot"
                          aria-hidden="true"
                          style={{ width: marksWidth((warns.length ? 1 : 0) + (aiReports[m.id] ? 1 : 0)) }}
                        />
                      )}
                    </span>
                    <span className="m-sub">
                      <span className="m-meta">
                        {date(m.match.started_at, settings.lang)} ·{" "}
                        {t(`queue.${m.match.queue_inferred}`)}
                      </span>
                      {p && (
                        <>
                          <span>·</span>
                          <Agent
                            name={p.agent_en}
                            size={16}
                            iconTeam={p.team === ally ? "ally" : "enemy"}
                          />
                        </>
                      )}
                    </span>
                    <span className="m-score">
                      {m.match[ally === "Blue" ? "blue_score" : "red_score"]}–
                      {m.match[ally === "Blue" ? "red_score" : "blue_score"]}
                      <span className={`wl ${won ? "w" : "l"}`}>
                        {t(won ? "common.won" : "common.lost")}
                      </span>
                    </span>
                  </button>
                  <MatchMarks flags={m.match.flags} reports={aiReports[m.id] ?? 0} />
                  <button
                    className="remove-match"
                    aria-label={t("file.remove")}
                    onClick={() => remove(m.id)}
                  >
                    ×
                  </button>
                </li>
              );
            })}
        </ul>
        <div className="side-foot">
          <Link
            className="nav"
            aria-current={
              location.pathname === "/settings" || location.pathname.startsWith("/legal/")
                ? "true"
                : undefined
            }
            to="/settings"
          >
            <NavIcon name="settings" />
            {t("nav.settings")}
          </Link>
          <button
            className="nav"
            onClick={() =>
              setSettings((old) => ({
                ...old,
                lang: old.lang === "en" ? "zh-CN" : "en",
              }))
            }
          >
            {t("scaffold.lang_switch")}
          </button>
        </div>
      </aside>
      <main className="main" ref={main} tabIndex={-1}>
        <div className="page">
          {import.meta.env.DEV && !native && (
            <small className="label">{t("scaffold.fixture")}</small>
          )}
          {error && (
            <p className="banner" role="alert">
              {t("error.settings")}
            </p>
          )}
          <Routes>
            <Route path="/import" element={<ImportPage />} />
            <Route path="/match/:id/scoreboard" element={<MatchRoute />} />
            <Route
              path="/match/:id/report/:tab?"
              element={<MatchRoute report />}
            />
            <Route path="/combined/:tab?" element={<CombinedRoute />} />
            <Route path="/coach" element={<CoachPage />} />
            <Route path="/settings" element={<Settings />} />
            <Route
              path="/legal/:doc"
              element={
                <Suspense fallback={null}>
                  <LegalPage />
                </Suspense>
              }
            />
            <Route path="*" element={<Navigate to="/import" replace />} />
          </Routes>
        </div>
      </main>
    </div>
  );
}
export default function App() {
  return (
    <Provider>
      <HashRouter>
        <Frame />
      </HashRouter>
    </Provider>
  );
}
