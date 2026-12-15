import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useApp } from "./state";
import { replayOutline, replayRound } from "./backend";
import {
  clock,
  displayRound,
  floorIndex,
  indexReplay,
  roundClock,
  RoundCache,
  type ReplayEvent,
  type ReplayIndex,
} from "./replay-model";
import {
  defaultLayers,
  eventCenter,
  ReplayCanvas,
  type Layers,
} from "./replay-canvas";
import { riotAssets } from "./riot-assets";
import { nearestCallout } from "./replay-map";
import { Segments } from "./components";
import { records, Texts, type AgentToken, type SetupItem } from "./tactics";
import type { MatchFixture } from "./types";

export function MapStyleControl() {
  const { settings, setSettings, t } = useApp();
  if (!riotAssets.enabled) return null;
  return (
    <div className="seg replay-map-style" aria-label={t("replay.map_style")}>
      {(["official", "outline"] as const).map((style) => (
        <button
          key={style}
          aria-pressed={(settings.replay?.map_style ?? "official") === style}
          onClick={() =>
            setSettings((old) => ({ ...old, replay: { map_style: style } }))
          }
        >
          {t(`replay.map_${style}`)}
        </button>
      ))}
    </div>
  );
}
function useRound(cache: RoundCache, round: number | undefined) {
  const [state, setState] = useState<{ index?: ReplayIndex; error?: string }>(
    {},
  );
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setState({});
    if (round !== undefined)
      void cache
        .get(round)
        .then((data) => {
          if (alive) setState({ index: indexReplay(data) });
        })
        .catch((e) => {
          if (alive)
            setState({
              error: String(e).includes("preview_unavailable")
                ? "replay.preview_unavailable"
                : "replay.load_error",
            });
        });
    return () => {
      alive = false;
    };
  }, [cache, round, attempt]);
  // Never show the previous round while an effect for the next round is pending.
  return {
    ...(state.index?.data.round.round_number === round
      ? state
      : { error: state.error }),
    retry: () => setAttempt((n) => n + 1),
  };
}
export interface SnapshotTarget {
  round: number;
  item: SetupItem;
  rect: DOMRect;
  element: HTMLElement;
  focused: boolean;
}
export interface OpenReplay {
  round: number;
  time?: number;
}
export function useReplay(
  m: MatchFixture, ally: string, focus?: number,
  initial?: OpenReplay, onClose?: () => void,
) {
  const { settings, matches, t } = useApp();
  const [open, setOpen] = useState<OpenReplay | undefined>(initial);
  const [snapshot, setSnapshot] = useState<SnapshotTarget>();
  const cache = useMemo(
    () => new RoundCache((n) => replayRound(m.id, n)),
    [m.id],
  );
  const supported = m.match.replay_supported !== false;
  const active = !!open || !!snapshot;
  const [outline, setOutline] = useState<number[]>([]);
  const outlineCache = useRef<
    { key: string; value: Promise<number[]> } | undefined
  >(undefined);
  const map = String(m.match.map_codename ?? m.tactics.map);
  const signature = matches
    .filter((x) => (x.match.map_codename ?? x.tactics.map) === map)
    .map((x) => x.id)
    .sort()
    .join(",");
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const key = `${map}:${signature}`;
    if (outlineCache.current?.key !== key)
      outlineCache.current = { key, value: replayOutline(map) };
    void outlineCache.current.value
      .then((c) => {
        if (alive) setOutline(c);
      })
      .catch(() => {
        outlineCache.current = undefined;
        if (alive) setOutline([]);
      });
    return () => {
      alive = false;
    };
  }, [map, signature, active]);
  useEffect(() => {
    const hide = () =>
      setSnapshot((old) =>
        old?.focused && document.activeElement === old.element
          ? { ...old, rect: old.element.getBoundingClientRect() }
          : undefined,
      );
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, []);
  const options = {
    ally,
    focus,
    lang: settings.lang,
    theme: settings.theme,
    mapStyle: riotAssets.enabled
      ? (settings.replay?.map_style ?? "official")
      : ("outline" as const),
    outline,
    layers: defaultLayers,
    label: t("replay.map_label"),
  };
  const show = (round: number, item: SetupItem, el: HTMLElement) => {
    if (supported)
      setSnapshot({
        round,
        item,
        rect: el.getBoundingClientRect(),
        element: el,
        focused: document.activeElement === el,
      });
  };
  const launch = (round: number, time?: number) => {
    if (supported) {
      setSnapshot(undefined);
      setOpen({ round, time });
    }
  };
  return {
    launch,
    hide: () => setSnapshot(undefined),
    snapshotProps: (round: number, item: SetupItem) => ({
      onMouseEnter: (e: React.MouseEvent<HTMLElement>) =>
        show(round, item, e.currentTarget),
      onMouseLeave: () =>
        setSnapshot((old) => (old?.focused ? old : undefined)),
      onFocus: (e: React.FocusEvent<HTMLElement>) =>
        show(round, item, e.currentTarget),
      onBlur: () => setSnapshot(undefined),
      onClick: () => launch(round, item.time_ms),
    }),
    overlay: (
      <>
        {snapshot && !open && (
          <Snapshot
            key={`${m.id}-${snapshot.round}`}
            cache={cache}
            target={snapshot}
            m={m}
            options={options}
          />
        )}
        {open && (
          <ReplayDialog
            cache={cache}
            m={m}
            request={open}
            navigate={setOpen}
            close={() => { setOpen(undefined); onClose?.(); }}
            options={options}
          />
        )}
      </>
    ),
  };
}
type Options = React.ComponentProps<typeof ReplayCanvas>["options"];
function snapshotEvent(
  index: ReplayIndex,
  item: SetupItem,
  m: MatchFixture,
): ReplayEvent {
  const state =
    m.players.find((p) => p.key === item.player)?.player_state ??
    index.data.players.find((p) => `${p.team} ${p.agent_en}` === item.player)
      ?.player_state;
  const events = index.events.filter((e) =>
    item.kind === "utility"
      ? e.type === "util" &&
        e.player === state &&
        e.utility?.kind === item.detail
      : item.kind === "opening"
        ? e.type === "kill"
        : false,
  );
  const closest = events.sort(
    (a, b) => Math.abs(a.t - item.time_ms) - Math.abs(b.t - item.time_ms),
  )[0];
  return closest && Math.abs(closest.t - item.time_ms) < 800
    ? closest
    : { id: "snapshot", t: item.time_ms, type: "barrier", player: state };
}
function Snapshot({
  cache,
  target,
  m,
  options,
}: {
  cache: RoundCache;
  target: SnapshotTarget;
  m: MatchFixture;
  options: Options;
}) {
  const { t } = useApp();
  const { index, error } = useRound(cache, target.round);
  const time = useRef(target.item.time_ms);
  time.current = target.item.time_ms;
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    const r = target.rect;
    el.style.left = `${Math.min(innerWidth - 352, Math.max(12, r.left))}px`;
    const h = el.getBoundingClientRect().height;
    el.style.top = `${r.bottom + 8 + h < innerHeight - 12 ? r.bottom + 8 : Math.max(12, r.top - h - 8)}px`;
  }, [target, index, error]);
  const e = index && snapshotEvent(index, target.item, m);
  const center = index ? eventCenter(index, e) : [500, 500];
  const crop: [number, number, number] = [
    Math.max(0, Math.min(440, center[0] - 280)),
    Math.max(0, Math.min(440, center[1] - 280)),
    560,
  ];
  return createPortal(
    <div className="replay-snapshot" role="tooltip" ref={box}>
      <div className="snapshot-head">
        <b className="num">
          {index ? roundClock(index.data, time.current) : ""}
        </b>
        <span>
          <Segments segments={target.item.segments} ally={options.ally} />
        </span>
      </div>
      {index ? (
        <ReplayCanvas
          index={index}
          time={time}
          options={{
            ...options,
            crop,
            highlight: e,
            layers: { ...defaultLayers, shots: false },
          }}
        />
      ) : (
        <p role="status">{t(error ?? "replay.loading")}</p>
      )}
      <div className="snapshot-foot">{t("rounds.snap_hint")}</div>
    </div>,
    document.body,
  );
}
export function ReplayDialog({
  cache,
  m,
  request,
  navigate,
  close,
  options,
}: {
  cache: RoundCache;
  m: MatchFixture;
  request: OpenReplay;
  navigate: (v: OpenReplay) => void;
  close: () => void;
  options: Options;
}) {
  const { t, settings } = useApp();
  const dialog = useRef<HTMLDialogElement>(null);
  const { index, error, retry } = useRound(cache, request.round);
  const [layers, setLayers] = useState<Layers>(defaultLayers);
  const [filter, setFilter] = useState("all");
  const [playing, setPlaying] = useState(false),
    [speed, setSpeed] = useState(1);
  const [now, setNow] = useState(0);
  const time = useRef(0);
  const current = useRef({ index, playing, speed });
  current.current = { index, playing, speed };
  const eventList = useRef<HTMLOListElement>(null);
  const tx = new Texts(settings.lang, m.tactics.map);
  const rows = records(m.tactics, "round_columns", "rounds").filter(
    (r) => r.team === options.ally,
  );
  const row = rows.find((r) => r.round_number === request.round);
  const nums = rows.map((r) => r.round_number);
  useLayoutEffect(() => {
    const opener = document.activeElement as HTMLElement;
    dialog.current!.showModal();
    return () => {
      dialog.current?.close();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    setPlaying(false);
    if (index) {
      time.current = Math.max(
        index.data.round.t0,
        Math.min(index.data.round.t1, request.time ?? index.data.round.t0),
      );
      setNow(time.current);
    }
  }, [index, request]);
  useEffect(() => {
    let raf = 0,
      last = 0,
      lastUi = 0;
    const tick = (stamp: number) => {
      const { index, playing, speed } = current.current;
      if (index && playing && last) {
        time.current = Math.min(
          index.data.round.t1,
          time.current + (stamp - last) * speed,
        );
        if (time.current >= index.data.round.t1) setPlaying(false);
      }
      last = stamp;
      if (stamp - lastUi > 80) {
        setNow(time.current);
        lastUi = stamp;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  function seek(t: number) {
    if (!index) return;
    setPlaying(false);
    time.current = Math.max(
      index.data.round.t0,
      Math.min(index.data.round.t1, t),
    );
    setNow(time.current);
  }
  function play() {
    if (!index) return;
    if (time.current >= index.data.round.t1) {
      time.current = index.data.round.t0;
      setNow(time.current);
    }
    setPlaying((p) => !p);
  }
  function step(dir: number) {
    if (!index) return;
    // Equal-time events are one visible moment; step moves strictly in time.
    const event =
      dir > 0
        ? index.events.find((e) => e.t > time.current + 1)
        : [...index.events].reverse().find((e) => e.t < time.current - 1);
    seek(event?.t ?? (dir > 0 ? index.data.round.t1 : index.data.round.t0));
  }
  const visible =
    index?.events.filter(
      (e) =>
        filter === "all" || e.type === (filter === "kills" ? "kill" : "util"),
    ) ?? [];
  const activeIndex = floorIndex(visible, now),
    active = visible[activeIndex];
  useEffect(() => {
    if (playing)
      eventList.current
        ?.querySelector('[aria-current="true"]')
        ?.scrollIntoView({ block: "nearest" });
  }, [active?.id, playing]);
  function eventText(e: ReplayEvent): ReactNode {
    const token = (id: number | null | undefined): AgentToken | string => {
      const p = index?.players.get(id!);
      return p
        ? {
            agent_en: p.agent_en,
            label: settings.lang === "en" ? p.agent_en : p.agent_zh,
            team: p.team,
          }
        : t("replay.unknown_player");
    };
    const parts = (
      key: string,
      vars: Record<string, AgentToken | string> = {},
    ) => {
      const template = t(
        key,
        Object.fromEntries(
          Object.keys(vars).map((k) => [k, `\uFFF0${k}\uFFF0`]),
        ),
      );
      return template.split(/(\uFFF0\w+\uFFF0)/).map((s, i) => {
        const value = vars[s.slice(1, -1)];
        return typeof value === "object" ? (
          <span
            key={i}
            className={`agent ${value.team === options.ally ? "ally" : "enemy"}`}
          >
            {value.label}
          </span>
        ) : (
          (value ?? s)
        );
      });
    };
    if (e.kill) {
      const place =
        e.kill.victim_u !== null && e.kill.victim_v !== null
          ? nearestCallout(
              index!.data.meta.map,
              e.kill.victim_u,
              e.kill.victim_v,
            )
          : undefined;
      return (
        <>
          {e.kill.weapon === "fall"
            ? // a void death (pipeline 80_replay.sql): a fall, credited to an enemy or to nobody
              e.kill.killer === null
              ? parts("replay.ev_fall", { victim: token(e.kill.victim) })
              : parts("replay.ev_fall_credited", {
                  killer: token(e.kill.killer),
                  victim: token(e.kill.victim),
                })
            : parts("replay.ev_kill", {
                killer: token(e.kill.killer),
                victim: token(e.kill.victim),
              })}
          {place && (
            <span className="faint">
              {" "}
              · {tx.place(place.lane, place.region)}
            </span>
          )}
        </>
      );
    }
    if (e.utility) {
      const u = e.utility;
      return (
        <>
          {parts("replay.ev_util_text", {
            who: token(u.player_state),
            kind: tx.t(`kind.${u.kind}`),
            place: u.lane
              ? tx.place(u.lane, u.region_en)
              : t("replay.unknown_place"),
          })}
          {u.ult && <span className="pill neutral">{t("replay.ev_ult")}</span>}
        </>
      );
    }
    if (e.type === "plant")
      return t("replay.ev_plant", {
        who: "",
        site: index?.data.round.plant_site ?? "",
      });
    if (e.type === "end")
      return t("replay.ev_end", {
        result: row
          ? tx.t(`result.${row.result}.${row.won ? "won" : "lost"}`)
          : "",
      });
    return t(`replay.ev_${e.type}`);
  }
  const r = index?.data.round;
  const title = t("replay.title", { n: displayRound(request.round) });
  return createPortal(
    <dialog
      className="replay-dialog"
      ref={dialog}
      aria-labelledby="replay-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") return;
        if (e.key === " " && e.target instanceof HTMLSelectElement) return;
        if (e.key === " ") {
          e.preventDefault();
          play();
        }
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          const dir = e.key === "ArrowRight" ? 1 : -1;
          e.shiftKey ? seek(time.current + dir * 5000) : step(dir);
        }
      }}
    >
      <header className="replay-header">
        <div>
          <h2 id="replay-title">{title}</h2>
          {row && (
            <>
              <span className={`res ${row.won ? "ally" : "enemy"}`}>
                {tx.t(`result_cell.${row.won ? "won" : "lost"}`, {
                  how: tx.t(`result.${row.result}.${row.won ? "won" : "lost"}`),
                })}
              </span>
              <span className="muted">
                {t(`replay.side_${row.side}`)} · {row.score_own}-{row.score_opp}
              </span>
            </>
          )}
        </div>
        <nav className="replay-nav">
          <button
            className="btn ghost"
            disabled={!nums.includes(request.round - 1)}
            onClick={() => navigate({ round: request.round - 1 })}
          >
            ‹ {t("replay.prev_round")}
          </button>
          <button
            className="btn ghost"
            disabled={!nums.includes(request.round + 1)}
            onClick={() => navigate({ round: request.round + 1 })}
          >
            {t("replay.next_round")} ›
          </button>
          <button
            className="btn ghost"
            aria-label={t("replay.close")}
            onClick={close}
          >
            ✕
          </button>
        </nav>
      </header>
      {!index ? (
        <div className="replay-loading" role="status">
          <p>{t(error ?? "replay.loading")}</p>
          {error && (
            <button className="btn" onClick={retry}>
              {t("replay.retry")}
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="replay-body">
            <div className="replay-stage">
              <ReplayCanvas
                index={index}
                time={time}
                options={{ ...options, layers }}
              />
              <div className="replay-clock num">
                <b>{roundClock(index.data, now)}</b>
                {r?.plant_ms != null &&
                  now >= r.plant_ms &&
                  !(r.defuse_ms !== null && now >= r.defuse_ms) &&
                  !(r.explode_ms !== null && now >= r.explode_ms) && (
                    <span>
                      {t("replay.spike_timer", {
                        t: clock(45000 - (now - r.plant_ms)),
                      })}
                    </span>
                  )}
              </div>
            </div>
            <aside className="replay-side">
              <div className="replay-layers">
                <span className="label">{t("replay.layers")}</span>
                <div className="chips">
                  {(Object.keys(layers) as (keyof Layers)[]).map((k) => (
                    <label key={k}>
                      <input
                        type="checkbox"
                        checked={layers[k]}
                        onChange={(e) =>
                          setLayers((old) => ({
                            ...old,
                            [k]: e.target.checked,
                          }))
                        }
                      />
                      {t(`replay.layer_${k}`)}
                    </label>
                  ))}
                </div>
                <MapStyleControl />
              </div>
              <div className="replay-event-head">
                <span className="label">{t("replay.events")}</span>
                <div className="seg">
                  {["all", "kills", "util"].map((f) => (
                    <button
                      key={f}
                      aria-pressed={filter === f}
                      onClick={() => setFilter(f)}
                    >
                      {t(`replay.ev_${f}`)}
                    </button>
                  ))}
                </div>
              </div>
              <ol className="replay-events" ref={eventList}>
                {visible.map((e) => (
                  <li key={e.id}>
                    <button
                      aria-current={active?.id === e.id ? "true" : undefined}
                      className={`${e.t < now ? "past" : ""} ${e.player == null ? "" : index.players.get(e.player)?.team === options.ally ? "ally" : "enemy"}`}
                      onClick={() => seek(e.t)}
                      data-event={e.id}
                      data-time={e.t}
                    >
                      <time className="num">{roundClock(index.data, e.t)}</time>
                      <span className="event-symbol">
                        {
                          {
                            kill: "✕",
                            util: "◇",
                            plant: "△",
                            barrier: "│",
                            end: "■",
                            explode: "✦",
                            defuse: "○",
                          }[e.type]
                        }
                      </span>
                      <span>{eventText(e)}</span>
                    </button>
                  </li>
                ))}
              </ol>
              <p className="replay-note faint">{t("replay.map_note")}</p>
            </aside>
          </div>
          <footer className="replay-controls">
            <div className="replay-buttons">
              <button
                className="btn"
                onClick={() => step(-1)}
                aria-label={t("replay.prev_event")}
              >
                ⏮ <span>{t("replay.prev_event")}</span>
              </button>
              <button className="btn primary replay-play" onClick={play}>
                {playing ? `❚❚ ${t("replay.pause")}` : `▶ ${t("replay.play")}`}
              </button>
              <button
                className="btn"
                onClick={() => step(1)}
                aria-label={t("replay.next_event")}
              >
                <span>{t("replay.next_event")}</span> ⏭
              </button>
            </div>
            <div className="replay-timeline">
              <div className="replay-ticks" aria-hidden="true">
                {index.events
                  .filter((e) => ["kill", "util", "plant"].includes(e.type))
                  .map((e) => (
                    <i
                      key={e.id}
                      className={`tick-${e.type} ${e.player == null ? "" : index.players.get(e.player)?.team === options.ally ? "ally" : "enemy"}`}
                      style={{
                        left: `${Math.max(0, ((e.t - r!.t0) / (r!.t1 - r!.t0)) * 100)}%`,
                      }}
                    />
                  ))}
              </div>
              <input
                type="range"
                min={r!.t0}
                max={r!.t1}
                step={1}
                value={Math.max(r!.t0, now)}
                aria-label={t("replay.timeline")}
                aria-valuetext={roundClock(index.data, now)}
                onChange={(e) => seek(Number(e.target.value))}
              />
            </div>
            <div className="replay-speed">
              <span className="label">{t("replay.speed")}</span>
              <div className="seg">
                {[0.5, 1, 2, 4].map((s) => (
                  <button
                    key={s}
                    aria-pressed={speed === s}
                    onClick={() => setSpeed(s)}
                  >
                    {s}×
                  </button>
                ))}
              </div>
            </div>
          </footer>
          <p className="replay-keys faint">{t("replay.keys")}</p>
        </>
      )}
    </dialog>,
    document.body,
  );
}
