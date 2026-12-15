import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  analyze,
  cancel,
  previewMatches,
  removeMatch,
  loadSettings,
  onDrop,
  saveSettings,
  subscribe,
} from "./backend";
import { text, type Lang } from "./i18n";
import { startLang, systemLang, webviewLanguages } from "./system-lang";
import type { FileJob, MatchFixture, Player } from "./types";
interface Settings {
  lang: Lang;
  theme: "system" | "dark" | "light";
  me?: string;
  cache?: string;
  keepCache?: boolean;
  selected: Record<string, string[]>;
  imported: string[];
  route?: string;
  replay?: { map_style: "official" | "outline" };
  ai?: import("./llm").AiSettings;
  /** TD-3: the tactics detail level (docs/TACTICS_LEVELS.md 7b); absent = Standard ("default"). */
  tacticsDetail?: "simple" | "default" | "detailed";
}
// Files handed to the native service at once: the ceiling of its job policy (`MAX_JOBS` in src-tauri/src/service.rs,
// a Rust test keeps the two equal). The native gate decides how many of them run (cores, available RAM); the rest
// wait there and stay "queued" here until their first progress event.
const MAX_PARALLEL_IMPORTS = 6;
// No saved language (first run, or a settings file without the field): the system language (system-lang.ts), so
// the loading text and the first save already use it.
const defaults: Settings = {
  lang: systemLang(webviewLanguages()),
  theme: "system",
  selected: {},
  imported: [],
};
function useModel() {
  const [settings, setSettings] = useState<Settings>(defaults);
  const [ready, setReady] = useState(false);
  const [jobs, setJobs] = useState<FileJob[]>([]);
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Pick<FileJob, "file_id" | "path">[]>([]);
  const running = useRef(new Set<string>());
  const serial = useRef(0);
  const knownMatches = useRef(new Set<string>());
  const [matches, setMatches] = useState<MatchFixture[]>([]);
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | undefined;
    let dropOff: (() => void) | undefined;
    void (async () => {
      // Settings that cannot be read must not keep the app on its loading screen: it starts with the defaults and
      // shows the settings banner (P6-1d).
      const saved = await loadSettings().catch((e): Record<string, any> => {
        setError(String(e));
        return {};
      });
      const loaded = { ...defaults, ...saved, lang: startLang(saved.lang, webviewLanguages()) };
      if (disposed) return;
      // The saved language at once (P6-1d-prep review 3): the loading text and the page's `lang` (screen readers)
      // while the matches are restored. Nothing is saved before `ready`.
      document.documentElement.lang = loaded.lang;
      setSettings((s) => (s.lang === loaded.lang ? s : { ...s, lang: loaded.lang }));
      const restored = await previewMatches(loaded.imported);
      loaded.imported = restored.map((m) => m.id);
      knownMatches.current = new Set(loaded.imported);
      setSettings(loaded);
      setMatches(restored);
      setReady(true);
      off = await subscribe((event) => {
        if (disposed) return;
        if (event.status === "done" && event.fixture) {
          if (knownMatches.current.has(event.fixture.id))
            event = {
              ...event,
              status: "failed",
              error: { code: "duplicate" },
            };
          else knownMatches.current.add(event.fixture.id);
        }
        setJobs((old) =>
          old.map((j) =>
            j.file_id === event.file_id ? { ...j, ...event } : j,
          ),
        );
        if (event.status === "done" && event.fixture) {
          const fixture = event.fixture;
          setMatches((old) =>
            old.some((m) => m.id === fixture.id) ? old : [fixture, ...old],
          );
          setSettings((old) => ({
            ...old,
            imported: [...new Set([...old.imported, fixture.id])],
          }));
        }
        if (["done", "failed", "cancelled"].includes(event.status || "")) {
          running.current.delete(event.file_id);
          pump();
        }
      });
      dropOff = await onDrop(addFiles, setOver);
      if (disposed) {
        off?.();
        dropOff?.();
      }
    })().catch((e) => setError(String(e)));
    return () => {
      disposed = true;
      off?.();
      dropOff?.();
    };
  }, []);
  const lastSaved = useRef("");
  useEffect(() => {
    if (!ready) return;
    const value = JSON.stringify(settings);
    if (lastSaved.current === value) return;
    lastSaved.current = value;
    void saveSettings(settings).catch((e) => setError(String(e)));
    document.documentElement.lang = settings.lang;
    if (settings.theme === "system")
      delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = settings.theme;
  }, [settings, ready]);
  function pump() {
    while (running.current.size < MAX_PARALLEL_IMPORTS && pending.current.length) {
      const task = pending.current.shift()!;
      running.current.add(task.file_id);
      void analyze([task.path], [task.file_id]).catch((e) => {
        running.current.delete(task.file_id);
        // Refused while an update is being installed (the app is about to close): the row says so instead of
        // staying "queued"; any other refusal is the generic IPC failure.
        const error =
          String(e) === "error.updating"
            ? { code: "updating" }
            : { code: "internal", detail: "IPC" };
        setJobs((old) =>
          old.map((j) =>
            j.file_id === task.file_id ? { ...j, status: "failed", error } : j,
          ),
        );
        pump();
      });
    }
  }
  function addFiles(paths: string[]) {
    const fresh = paths.map((path) => ({
      file_id: `file-${Date.now()}-${++serial.current}`,
      path,
      name: path.split(/[\\/]/).pop()!,
      status: "queued" as const,
      pct: 0,
    }));
    setJobs((old) => [...fresh, ...old]);
    pending.current.push(...fresh);
    pump();
  }
  function cancelFile(id: string) {
    pending.current = pending.current.filter((p) => p.file_id !== id);
    setJobs((old) =>
      old.map((j) => (j.file_id === id ? { ...j, status: "cancelled" } : j)),
    );
    void cancel(id);
  }
  function remove(id: string) {
    void removeMatch(id).catch(() => setError("error.internal"));
    knownMatches.current.delete(id);
    setMatches((old) => old.filter((m) => m.id !== id));
    setJobs((old) => old.filter((j) => j.fixture?.id !== id));
    setSettings((old) => {
      const selected = { ...old.selected };
      delete selected[id];
      return {
        ...old,
        selected,
        imported: old.imported.filter((x) => x !== id),
      };
    });
  }
  function mePlayer(m: MatchFixture) {
    return m.players.find((p) => p.account === settings.me);
  }
  function selection(m: MatchFixture) {
    return settings.selected[m.id] ?? (mePlayer(m) ? [mePlayer(m)!.key] : []);
  }
  function allyTeam(m: MatchFixture, p?: Player) {
    return mePlayer(m)?.team ?? p?.team ?? m.match.winning_team ?? "Blue";
  }
  const t = (key: string, vars: Record<string, unknown> = {}) =>
    text(settings.lang, key, vars);
  return {
    settings,
    setSettings,
    ready,
    jobs,
    setJobs,
    matches,
    setMatches,
    remove,
    over,
    setOver,
    error,
    setError,
    addFiles,
    cancelFile,
    mePlayer,
    selection,
    allyTeam,
    t,
  };
}
type Model = ReturnType<typeof useModel>;
const Context = createContext<Model | null>(null);
export const useApp = () => useContext(Context)!;
export function Provider({ children }: { children: ReactNode }) {
  const value = useModel();
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

// Read-only context for the same report components during static export.
export function ReportSnapshot({
  lang,
  me,
  matches,
  children,
}: {
  lang: Lang;
  me?: string;
  matches: MatchFixture[];
  children: ReactNode;
}) {
  const snapshot = {
    settings: { ...defaults, lang, me, theme: "light" },
    matches,
    t: (key: string, vars = {}) => text(lang, key, vars),
    allyTeam: (m: MatchFixture, p?: Player) =>
      m.players.find((p) => p.account === me)?.team ?? p?.team ?? "Blue",
  } as Model;
  return <Context.Provider value={snapshot}>{children}</Context.Provider>;
}
