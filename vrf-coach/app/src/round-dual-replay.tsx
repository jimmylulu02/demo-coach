// TA-4b phase 1: the round review's dual replay (docs/ROUND_REPLAY.md D, the signed prototype
// `research/ai2/round_replay_proto.html`). Left: the actual replay; right: the ideal (simulation, cue, text or
// nothing), one clock for both. The page reads the reader response (`round_replay`), the round's tracks
// (`replay_round`, 0-based) and the shipped map reference only; the rules live in `round-review.ts`, the sentences in
// `round-review-text.ts` (frozen `teamwork:replay.*` copy), the drawing in `replay-canvas.tsx` (pane hooks).
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { replayOutline, replayRound, roundReplay, teamAssessment, teamSchematics } from "./backend";
import { SchematicFigure } from "./export-schematics";
import { text, type Lang } from "./i18n";
import { ReplayCanvas, defaultLayers, type PaneDraw, type PaneHooks, type PaneState } from "./replay-canvas";
import { mapCallouts } from "./replay-map";
import { indexReplay, roundClock, type ReplayIndex, type ReplayPlayer } from "./replay-model";
import { riotAssets } from "./riot-assets";
import {
  activeMoment,
  anchorTime,
  cropOf,
  FRESH_MS,
  killShown,
  labelMap,
  leftMoments,
  paneClock,
  rightMoments,
  rightState,
  actualState,
  simOn,
  spikeState,
  stopsOf,
  teamState,
  utilShown,
  viewIndex,
  whitelistTimes,
  type ListMoment,
  type Overlay,
  type Round,
  type TeamResponse,
  type View,
} from "./round-review";
import { Ctx, hasSmoker, momentSents, one, say, summaryLine, viewText, type DtoKill, type KP } from "./round-review-text";
import { LinkInvalid, openPlan, parseQuery } from "./round-link";
import { reviewSource } from "./round-review";
import { limitLine, orderCallouts, renderSchematic, retakeLines, storedScene, THEMES, WIDTHS, type StoredSchematic } from "./schematic";
import { useApp } from "./state";
import { Texts } from "./tactics";
import type { MatchFixture, Player } from "./types";
import { levelOf, LevelText, sharedAgents } from "./levels-text";
import { useMatchAssessment } from "./teamwork-assessment";
import { keyNoteText, keySentence } from "./me-part";
import { keySpans, type KeySpan } from "./key-moments";
import { fullNarration, matchLabels, narrationLists, useMatchLevels } from "./levels-data";
import { dotLegend, LevelCorner, noExecReason, TimeRows } from "./levels-view";

type TeamKey = "Red" | "Blue";
const other = (t: TeamKey): TeamKey => (t === "Red" ? "Blue" : "Red");
const SPEEDS = [0.5, 1, 2, 4];
const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The responses of one match, per team (dropped with the page). */
type Loaded<T> = { state: "loading" } | { state: "ok"; value: T } | { state: "error"; code: string };

export function RoundDualReplay({ m, player, ally: allyTeam }: { m: MatchFixture; player?: Player; ally?: string }) {
  const { settings, setSettings } = useApp();
  const lang = settings.lang as Lang;
  const T = (k: string, v: Record<string, unknown> = {}) => text(lang, `round_review.${k}`, v);
  const [params] = useSearchParams();
  const link = useMemo(() => {
    try {
      return { ok: parseQuery(m.id, params) } as const;
    } catch (e) {
      return { error: e instanceof LinkInvalid ? e.code : "bad_version" } as const;
    }
  }, [m.id, params]);
  const map = String(m.match.map_codename ?? m.tactics.map);
  const ally = (allyTeam ?? player?.team ?? ("ok" in link ? link.ok!.team : "Red")) as TeamKey;

  // perspective (team) and its response; a request token drops stale answers (M4)
  const [team, setTeam] = useState<TeamKey>("ok" in link ? (link.ok!.team as TeamKey) : ally);
  const [resp, setResp] = useState<Loaded<TeamResponse>>({ state: "loading" });
  const token = useRef(0);
  const responses = useRef(new Map<TeamKey, Promise<TeamResponse>>());
  const [attempt, setAttempt] = useState(0);
  const [roundNo, setRoundNo] = useState<number>("ok" in link ? link.ok!.r : 1);
  const [viewP, setViewP] = useState<string | null>("ok" in link ? (link.ok!.p ?? null) : null);
  const firstNav = useRef(true);
  const [clockT, setClockT] = useState(0);
  const time = useRef({ current: 0 }).current;
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [autoPause, setAutoPause] = useState(true);
  const [zoom, setZoom] = useState(false);
  const [ready, setReady] = useState<Record<string, boolean>>({});

  const loadTeam = (t: TeamKey) => {
    let p = responses.current.get(t);
    if (!p) {
      p = roundReplay(m.id, t);
      p.catch(() => responses.current.delete(t));
      responses.current.set(t, p);
    }
    return p;
  };
  useEffect(() => {
    if (!("ok" in link)) return;
    const tok = ++token.current;
    setResp({ state: "loading" });
    loadTeam(team).then(
      (value) => tok === token.current && setResp({ state: "ok", value }),
      (e) => tok === token.current && setResp({ state: "error", code: String(e?.message ?? e) }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team, attempt, m.id]);
  const switchTeam = (t: TeamKey) => {
    if (t === team) return;
    setPlaying(false); // pause at once; the stale response is dropped by the token
    firstNav.current = false;
    setViewP(null);
    setTeam(t);
  };

  // the round and its tracks
  const st = resp.state === "ok" ? teamState(resp.value) : null;
  const round: Round | null = resp.state === "ok" && st === "ok" ? (resp.value.rounds.find((x) => x.r === roundNo) ?? null) : null;
  // the tracks state is keyed by its round: a stale answer of the previous round never counts for this one
  const [trackState, setTrackState] = useState<{ r: number; got: Loaded<ReplayIndex> } | null>(null);
  const setTracks = (r: number, got: Loaded<ReplayIndex>) => setTrackState({ r, got });
  const tracks: Loaded<ReplayIndex> =
    round && round.tracks === false
      ? { state: "error", code: round.tracks_why ?? "no_replay" }
      : trackState && round && trackState.r === round.r
        ? trackState.got
        : { state: "loading" };
  const trackCache = useRef(new Map<string, Promise<ReplayIndex>>());
  useEffect(() => {
    if (!round || round.read === "missing") return;
    if (round.tracks === false) return; // no request: the reader says there are none
    let alive = true;
    const key = `${round.r}`;
    let p = trackCache.current.get(key);
    if (!p) {
      p = replayRound(m.id, round.r - 1).then((d) => {
        if (d.round.round_number !== round.r - 1) throw Error("round_mismatch");
        return indexReplay(d);
      });
      p.catch(() => trackCache.current.delete(key));
      trackCache.current.set(key, p);
    }
    const r = round.r;
    p.then(
      (value) => alive && setTracks(r, { state: "ok", value }),
      () => alive && setTracks(r, { state: "error", code: "no_replay" }),
    );
    return () => {
      alive = false;
    };
  }, [round, m.id]);
  const ix = tracks.state === "ok" && round && tracks.value.data.round.round_number === round.r - 1 ? tracks.value : null;
  const [fetchedXm, setFetchedXm] = useState<{ key: string; xm: number } | null>(null);
  const [outline, setOutline] = useState<number[]>([]);
  useEffect(() => {
    let alive = true;
    replayOutline(map).then((c) => alive && setOutline(c), () => alive && setOutline([]));
    return () => {
      alive = false;
    };
  }, [map]);

  // the static scene's x multiplier when this round has no tracks (the stored schematics answer carries it)
  const needXm = !!round && !ix && tracks.state === "error";
  useEffect(() => {
    if (!needXm || !round) return;
    let alive = true;
    const key = `${m.id}|${team}`;
    teamSchematics(m.id, team, [`${round.r}:static`]).then(
      (s) => alive && s.x_multiplier != null && setFetchedXm({ key, xm: s.x_multiplier }),
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [needXm, m.id, team]); // eslint-disable-line react-hooks/exhaustive-deps

  // DTO kill places (the named report projection of this team), when the local assessment answers
  const [dto, setDto] = useState<Record<string, Record<number, DtoKill[]>>>({});
  useEffect(() => {
    let alive = true;
    teamAssessment([{ match_id: m.id, anchor_team: null }], settings.me ?? undefined).then(
      (answer) => {
        if (!alive) return;
        const out: Record<string, Record<number, DtoKill[]>> = {};
        for (const v of answer.views)
          for (const l of ["zh-CN", "en"] as Lang[]) {
            const rounds = v.req?.[l]?.matches?.[0]?.rounds ?? [];
            out[`${v.team}|${l}`] = Object.fromEntries(rounds.map((r: { r: number; kills: DtoKill[] }) => [r.r, r.kills]));
          }
        setDto(out);
      },
      () => undefined, // without the projection the kill sentences use their no-place variants
    );
    return () => {
      alive = false;
    };
  }, [m.id, settings.me]);

  // the view and its derived data
  const vi = round && round.read !== "missing" ? viewIndex(round, viewP) : 0;
  const view: View | null = round && round.read !== "missing" ? (round.views[vi] ?? null) : null;
  const ids = useMemo(() => (ix ? labelMap(ix) : new Map<string, number>()), [ix]);
  const allLeft = useMemo(() => (round && view ? leftMoments(round, view) : []), [round, view]);
  const allRight = useMemo(() => (view ? rightMoments(view) : []), [view]);
  // TD-3 (section 4): the tactical detail level chooses how much of the computed narration is shown; the moments, the
  // view and the simulation are computed above exactly as at every level (U8). Detailed explains every round; Standard
  // its picked rounds (TD-2 `picks`) and an opened one; Simple and the other Standard rounds get one sentence, the
  // first kill / plant / end ticks and no autopause. A round opened from a link with a moment is opened (D3).
  const level = levelOf(settings.tacticsDetail);
  const levels = useMatchLevels(m, loadTeam);
  const shared = useMemo(() => sharedAgents(matchLabels(m)), [m]);
  const tlv = levels[team];
  const lvOk = tlv.state === "ok" ? tlv : null;
  const lvGot = lvOk?.rows.get(roundNo) ?? null;
  const picked = lvOk?.picks ? lvOk.picks.has(roundNo) : null;
  const openKey = `${team}|${roundNo}`;
  const [opened, setOpened] = useState<Set<string>>(() =>
    "ok" in link && (link.ok!.a != null || link.ok!.p != null) ? new Set([`${link.ok!.team}|${link.ok!.r}`]) : new Set(),
  );
  const full = fullNarration(level, !!lvGot, picked, opened.has(openKey));
  const { left, right } = useMemo(() => narrationLists(full, allLeft, allRight), [full, allLeft, allRight]);
  const stops = useMemo(() => (view ? stopsOf(full ? view : { ...view, rm: [] }, left) : []), [view, left, full]);
  // the Detailed time point list: folded when a round opens; its open state is kept per round for the page visit
  const [tlOpen, setTlOpen] = useState<Set<string>>(new Set());
  const white = useMemo(() => (round && view ? whitelistTimes(view, round) : new Set<number>()), [round, view]);
  // POL-1: the key moments of the player in the link (&player=), on their own team's view only (part B is per team)
  const assessed = useMatchAssessment(m, !player);
  const keyRounds = assessed.state === "ready" && player && team === player.team ? assessed.data.me[player.key]?.key : undefined;
  const keyNames = assessed.state === "ready" ? (assessed.data.sections.Red.names[lang] ?? {}) : {};
  const playerKeys: KeySpan[] = useMemo(() => {
    const ks = (keyRounds ?? []).filter((k) => k.r === roundNo);
    if (!ks.length) return [];
    if (ix) return keySpans(ks, ix, player!.key);
    return ks.map((k) => ({ k, start: k.kind === "last" ? null : k.t, end: null }));
  }, [keyRounds, roundNo, ix]); // eslint-disable-line react-hooks/exhaustive-deps
  const ourAgents = useMemo(() => {
    if (ix) return ix.data.players.filter((p) => p.team === team).map((p) => p.agent_en);
    const labs = new Set<string>();
    for (const mo of round?.moments ?? []) for (const a of mo.a ?? []) if (a.startsWith(team + " ")) labs.add(a.slice(team.length + 1));
    return [...labs];
  }, [ix, round, team]);
  const cx = useMemo(
    () => (round && round.clk ? new Ctx(lang, team, round, dto[`${team}|${lang}`]?.[round.r] ?? null, hasSmoker(ourAgents)) : null),
    [round, lang, team, dto, ourAgents],
  );
  // The left pane plays whenever the round's tracks are there; a view's `fb` (the reader's read-time fallback) stops
  // only the right pane, which then shows the static scene or the text card (Neon suggestion 14).
  const leftPlays = !!ix && !!view && round?.tracks !== false;
  // the tracks are still on their way: nothing is judged yet (no reason line, no text fallback, not ready)
  const tracksPending = !!round && round.read !== "missing" && round.tracks !== false && tracks.state === "loading";
  const plays = (v: View | null) => leftPlays && !!v && !v.fb;
  const rightPlays = plays(view);
  const sim = { team, whitelist: white };
  // U8 (TD-3 fix 1, Sol B1): the zoom square follows the computed moments and the simulation, never the level's
  // filtered narration lists, so every level zooms the real minimap to the same area.
  const crop = useMemo(() => (zoom && ix && view ? cropOf(ix, view, allLeft, allRight, sim) : ([0, 0, 1] as const)), [zoom, ix, view, allLeft, allRight]); // eslint-disable-line react-hooks/exhaustive-deps

  // the clock: start parameters apply on the first navigation only (H5 / M4)
  const viewKey = view ? `${team}|${round?.r}|${view.p}` : "";
  const lastRound = useRef<string>("");
  useEffect(() => {
    if (!view || !round) return;
    const roundKey = `${team}|${round.r}`;
    const sameRound = lastRound.current === roundKey;
    lastRound.current = roundKey;
    let t = view.t0;
    if (sameRound) t = time.current; // "看这条" keeps the clock and pauses
    else if (firstNav.current && "ok" in link) {
      const plan = openPlan(link.ok!, reviewSource(resp.state === "ok" ? resp.value : null));
      const at = plan.read === "ok" ? plan.t : anchorTime(round, link.ok!.a);
      if (at != null) t = at - 2000;
      else if (reduced()) t = stops[0] ?? view.t0;
    } else if (reduced()) t = stops[0] ?? view.t0;
    firstNav.current = false;
    t = Math.max(view.t0, Math.min(view.t1, t));
    time.current = t;
    setClockT(t);
    setPlaying(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewKey]);
  const seek = (t: number) => {
    if (!view) return;
    time.current = Math.max(view.t0, Math.min(view.t1, Math.round(t)));
    setClockT(time.current);
    setPlaying(false);
  };
  const jump = (dir: number) => {
    if (!view) return;
    const now = time.current;
    // strict against the (rounded) clock: two moments 1 ms apart are both stops (review fix round 1, b4bb658f Red R2)
    const s = dir > 0 ? stops.find((x) => Math.round(x) > now) : [...stops].reverse().find((x) => Math.round(x) < now);
    seek(s ?? (dir > 0 ? view.t1 : view.t0));
  };
  const play = () => {
    if (!view || !leftPlays) return;
    if (time.current >= view.t1) time.current = view.t0;
    setPlaying(true);
  };
  const state = useRef({ autoPause, speed, stops, view });
  state.current = { autoPause: autoPause && full, speed, stops, view };
  useEffect(() => {
    if (!playing) return;
    let raf = 0,
      last = performance.now();
    const tick = (now: number) => {
      const { autoPause: ap, speed: sp, stops: ss, view: v } = state.current;
      if (!v) return;
      // never backwards: the first frame's timestamp can precede the start time, which stepped the clock back below
      // the stop it rests on, so the next frame paused at the same stop again and 播放 seemed to do nothing (TD-3)
      const dt = Math.max(0, Math.min(250, now - last)) * sp;
      last = now;
      let nt = time.current + dt;
      const hit = ap ? ss.find((s) => s > time.current && s <= nt) : nt >= v.t1 ? v.t1 : undefined;
      let stop = false;
      if (hit !== undefined) {
        nt = hit;
        stop = true;
      }
      time.current = Math.min(v.t1, nt);
      if (time.current >= v.t1) stop = true;
      setClockT(time.current);
      if (stop) setPlaying(false);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.("input, textarea, select")) return;
      if (!state.current.view) return;
      if (e.key === "ArrowRight") jump(1);
      else if (e.key === "ArrowLeft") jump(-1);
      else if (e.key === " ") (playing ? setPlaying(false) : play());
      else return;
      e.preventDefault();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });

  // ---- render --------------------------------------------------------------------------------------------------
  const tx = useMemo(() => new Texts(lang, map), [lang, map]);
  const nameOf = (label: string) => {
    try {
      return tx.agent(label);
    } catch {
      return label.slice(label.indexOf(" ") + 1);
    }
  };
  const labels = useMemo(() => {
    const out = new Set<string>();
    if (ix) for (const p of ix.data.players) out.add(`${p.team} ${p.agent_en}`);
    for (const mo of round?.moments ?? []) for (const a of mo.a ?? []) out.add(a);
    return [...out];
  }, [ix, round]);
  const rich = (s: string) => <Rich text={s} names={labels.map((l) => [nameOf(l), l.startsWith(team + " ") ? "ally" : "enemy"])} />;

  if ("error" in link)
    return (
      <ReadCard title={T("title")} body={T("link_error")} code={link.error ?? "bad_version"} linkOk={false} back={<BackLink m={m} player={player} r={null} team={null} T={T} />} />
    );
  const back = <BackLink m={m} player={player} r={roundNo} team={team} T={T} />;
  if (resp.state === "loading")
    return (
      <section className="card rr-read ta-review" data-link-ok="true" data-phase="loading">
        <p className="muted">{T("loading")}</p>
        {back}
      </section>
    );
  if (resp.state === "error") {
    if (resp.code === "error.not_found" || resp.code === "replay.preview_unavailable")
      return <ReadCard title={T("title")} body={text(lang, "teamwork:replay.read.missing")} code="missing" back={back} />;
    return (
      <ReadCard title={T("title")} body={T("load_error")} code="error" back={back}>
        <button className="btn" onClick={() => setAttempt((x) => x + 1)}>{T("retry")}</button>
      </ReadCard>
    );
  }
  const head = resp.value;
  if (st !== "ok") {
    const body =
      st === "old_version"
        ? text(lang, "teamwork:replay.read.old")
        : st === "unsupported_map"
          ? text(lang, "teamwork:replay.read.unsupported")
          : head.reason === "duplicate_agent"
            ? text(lang, "teamwork:replay.read.duplicate_agent")
            : text(lang, "teamwork:replay.read.missing");
    return <ReadCard title={T("title")} body={body} code={st === "missing" ? (head.reason ?? "missing") : st!} back={back} />;
  }

  const tools = (
    <div className="rr-tools">
      <span>{T("perspective")}</span>
      <span className="seg" role="group">
        {[ally, other(ally)].map((t) => (
          <button key={t} aria-pressed={team === t} data-team={t} onClick={() => switchTeam(t)}>
            {text(lang, t === ally ? "team.ally_long" : "team.enemy_long")}
          </button>
        ))}
      </span>
      {riotAssets.enabled && (
        <>
          <span>{T("map")}</span>
          <span className="seg" role="group">
            {(["official", "outline"] as const).map((s) => (
              <button
                key={s}
                aria-pressed={(settings.replay?.map_style ?? "official") === s}
                onClick={() => setSettings((old) => ({ ...old, replay: { map_style: s } }))}
              >
                {text(lang, `replay.map_${s}`)}
              </button>
            ))}
          </span>
        </>
      )}
      <span className="seg" role="group">
        {[true, false].map((z) => (
          <button key={String(z)} aria-pressed={zoom === z} onClick={() => setZoom(z)}>
            {T(z ? "zoom_in" : "zoom_full")}
          </button>
        ))}
      </span>
      <span>{T("theme")}</span>
      <span className="seg" role="group">
        {(["dark", "light"] as const).map((th) => (
          <button key={th} aria-pressed={resolvedTheme(settings.theme) === th} onClick={() => setSettings((old) => ({ ...old, theme: th }))}>
            {text(lang, `settings.theme_${th}`)}
          </button>
        ))}
      </span>
      {back}
    </div>
  );
  // Standard: a dot on every picked round, its reasons as the tooltip (never recomputed, I7)
  const dots = level === "default" && !!lvOk?.picks;
  const lvLt = lvOk ? new LevelText(lang, lvOk.map, team, shared) : null;
  const oneSide = dots && lvOk!.oneSide ? (head.rounds.find((x) => lvOk!.picks!.has(x.r))?.side ?? null) : null;
  const strip = (
    <>
      <div className="rr-strip" role="list">
        {head.rounds.map((x) => {
          const k = x.read === "missing" ? null : x.read === "not_assessed" ? "na" : (x.views[0]?.st ?? "none");
          const why = dots ? lvOk!.picks!.get(x.r) : undefined;
          return (
            <button
              key={x.r}
              role="listitem"
              className={`rr-chip ${x.won === undefined ? "" : x.won ? "ally" : "enemy"}${x.r === 13 && head.rounds.length >= 24 ? " half" : ""}${why ? " lv-dot" : ""}`}
              title={why ? lvLt!.why(why, lvOk!.bad.get(x.r) ?? 0) : undefined}
              data-picked={why ? "true" : undefined}
              aria-current={x.r === roundNo ? "true" : undefined}
              data-r={x.r}
              onClick={() => {
                firstNav.current = false;
                setViewP(null);
                setRoundNo(x.r);
              }}
            >
              <b>{x.r}</b>
              <small>{k === null ? "—" : T(`strip.${k}`)}</small>
            </button>
          );
        })}
      </div>
      <div className="rr-legend-strip">
        {T("strip_legend")}
        {dots && (
          <span className="lv-dot-legend" data-one-side={oneSide ?? undefined}>
            {" · "}
            {dotLegend(lang, oneSide)}
          </span>
        )}
      </div>
    </>
  );
  if (!round)
    return (
      <section className="rr-page ta-review" data-link-ok="true">
        {tools}
        {strip}
        <ReadCard title={T("round_title", { r: roundNo })} body={text(lang, "teamwork:replay.read.no_round", { r: roundNo })} code="no_round" />
      </section>
    );
  if (round.read === "missing" || !view || !cx)
    return (
      <section className="rr-page ta-review" data-link-ok="true">
        {tools}
        {strip}
        <ReadCard title={T("round_title", { r: round.r })} body={text(lang, "teamwork:replay.read.broken_row", { r: round.r })} code="broken_row" />
      </section>
    );

  // ---- texts ---------------------------------------------------------------------------------------------------
  const ps = (label: string) => ids.get(label);
  // a view that cannot play (its `fb`, or a round without tracks) is described as text; when its stored static scene
  // is drawn the pill and label say "static picture" instead (Neon block 4)
  const asShown = (v: View): View => (v.p && v.st !== "text" && !plays(v) && !tracksPending ? { ...v, st: "text" } : v);
  const xm = ix?.data.minimap?.x_multiplier ?? (fetchedXm?.key === `${m.id}|${team}` ? fetchedXm.xm : null);
  const pictured = (v: View) => !plays(v) && !!v.p && !!v.static && xm != null;
  const vt = viewText(asShown(view), cx, ps, right);
  const stKey = vt.state;
  const pill = paneState(view, plays(view) || tracksPending, pictured(view));
  const others = round.views.filter((x) => x.p && x.p !== view.p);
  const tc = paneClock(view, "R", clockT);
  const strip0 = (s: string) => s.replace(/^\s*(?:\d+:\d{2}|\+\d+\.\d)(?:\s*秒|\s*s\b)?[\s，,]*/, "");
  const clockOf = (t: number) => cx.clock(t);
  const curL = currentIndex(left, clockT);
  const curR = view.st === "sim" && !simOn(view, clockT) ? -1 : currentIndex(right, tc);
  const noReplayKey = tracksPending ? null : noReplayReason(round, view, leftPlays);
  const noReplay = noReplayKey ? text(lang, `teamwork:replay.tracks.${noReplayKey}`) : null;
  const flag = (() => {
    if (!rightPlays) return null;
    if (view.st === "sim" && view.sim) {
      const S = view.sim;
      if (clockT < S.diverge) return { cls: "", s: text(lang, "teamwork:replay.state.corner_same", { s: tenths(S.diverge - clockT) }) };
      if (clockT <= S.t1) return { cls: "sim", s: text(lang, "teamwork:replay.state.corner_running") };
      return { cls: "end", s: text(lang, "teamwork:replay.state.corner_done") };
    }
    if (view.st === "cue") {
      const band = view.cue_draw?.band;
      const inBand = !!band && clockT >= band[0] && clockT <= band[1];
      return { cls: inBand ? "sim" : "", s: T(inBand ? "flag_window" : "flag_cue") };
    }
    return null;
  })();
  const rightLabel = pill === "static"
    ? text(lang, "teamwork:replay.tracks.static_note")
    : vt.label.length
    ? say(lang, vt.label)
    : view.read === "not_assessed"
      ? T("right_label_na")
      : T("right_label_none");
  const canvasRight = rightPlays && full && (view.st === "sim" || view.st === "cue");
  const briefLine = lvLt && lvGot ? lvLt.simple(lvGot.row, lvGot.clk, noExecReason(m, team, round.r, lang)).text : "";
  const timeRows = level === "detailed" && lvLt && lvGot ? lvLt.timeline(lvGot.row, lvGot.clk) : [];
  // a time point keeps the clock running (no pause), unlike the moment list
  const goKeep = (t: number) => {
    time.current = Math.max(view.t0, Math.min(view.t1, Math.round(t)));
    setClockT(time.current);
  };
  const setOpen = (on: boolean) =>
    setOpened((o) => {
      const n = new Set(o);
      if (on) n.add(openKey);
      else n.delete(openKey);
      return n;
    });

  // ---- the panes -----------------------------------------------------------------------------------------------
  const theme = resolvedTheme(settings.theme);
  const mapStyle = riotAssets.enabled ? (settings.replay?.map_style ?? "official") : ("outline" as const);
  const cropUnits: [number, number, number] = [crop[0] * 1000, crop[1] * 1000, crop[2] * 1000];
  const hooks = (side: "L" | "R"): PaneHooks => {
    const idx = ix!;
    return {
      state: (p, t) => (side === "L" ? actualState(idx, p.player_state, t) : rightState(idx, view, p, t, sim)),
      clock: (t) => paneClock(view, side, t),
      kill: (k, t) => killShown(view, k, side, t, white),
      util: (u, t) => utilShown(idx, view, u, side, t),
      spike: (t) => spikeState(idx, view, side, t),
      spikeLabel:
        side === "R" && view.sim?.obj.plant_t != null
          ? T("spike_ref", { clock: roundClock(idx.data, view.sim.obj.plant_t) })
          : undefined,
      name: (p: ReplayPlayer, s: PaneState & { snap?: number | null; refKind?: string }) => {
        const nm = lang === "en" ? p.agent_en : p.agent_zh;
        if (s.snap == null) return nm;
        return T(s.refKind === "kill" ? "snap_kill" : "snap", { name: nm, clock: roundClock(idx.data, s.snap) });
      },
      hot: (t) => {
        const am = activeMoment(view, left, right, side, t);
        const c = paneClock(view, side, t);
        if (!am || c - am.t > FRESH_MS) return null;
        return {
          ids: am.hl.map((l) => ids.get(l)).filter((x): x is number => x !== undefined),
          color: am.slot && am.slot !== "observed" ? "weak" : "accent",
        };
      },
      decorate: (d, t) => decorate(d, t, side),
    };
  };
  const ovLabel = (o: Overlay) => {
    if (o.type === "wait") return text(lang, "teamwork:replay.static.r_l_wait", { who: nameOf(o.who ?? "") });
    if (o.type === "hold")
      return text(lang, `teamwork:replay.overlay.${view.src === "rotate" ? "hold_rotate" : cx.smoker ? "hold_exec" : "hold_exec_no_smoker"}`);
    if (o.type === "ghost") return text(lang, `teamwork:replay.overlay.${view.st === "cue" ? "ghost_cue" : "ghost"}`);
    return text(lang, `teamwork:replay.overlay.${o.type}`);
  };
  function decorate(d: PaneDraw, t: number, side: "L" | "R") {
    const { ctx, color, px } = d;
    const R0 = d.radius;
    const c = paneClock(view!, side, t);
    const weak = color("weak");
    const ov: Overlay[] =
      side === "R" ? (simOn(view!, t) ? (view!.sim?.overlays ?? []) : view!.st === "cue" ? (view!.cue_draw?.overlays ?? []) : []) : [];
    for (const o of ov) {
      if (c < o.from || c > o.to || o.u === undefined || o.v === undefined) continue;
      d.note("ov", o.type);
      const x = o.u * 1000,
        y = o.v * 1000;
      ctx.strokeStyle = weak;
      ctx.fillStyle = weak;
      ctx.lineWidth = 2.5 * px;
      if (o.type === "ring" && o.r) {
        ctx.globalAlpha = 0.16;
        d.circle(x, y, o.r * 1000, true);
        ctx.globalAlpha = 1;
        ctx.setLineDash([7 * px, 5 * px]);
        d.circle(x, y, o.r * 1000);
        ctx.setLineDash([]);
        const ry = o.r * 1000 + 10 * px;
        d.label(ovLabel(o), x, y, weak, 12, [[0, -ry], [0, ry]], 600, 1, true);
      } else if (o.type === "ghost" || o.type === "wait") {
        ctx.globalAlpha = 0.2;
        d.circle(x, y, R0 + 5 * px, true);
        ctx.globalAlpha = 1;
        ctx.setLineDash([5 * px, 4 * px]);
        d.circle(x, y, R0 + 5 * px);
        ctx.setLineDash([]);
        d.reserve(x, y, 2 * R0, 2 * R0);
        const gy = R0 + 16 * px;
        d.label(ovLabel(o), x, y, weak, 12, [[0, gy], [0, -gy], ["r", 0], ["l", 0]], 600, 1, true);
      }
    }
    const am = activeMoment(view!, left, right, side, t);
    const fresh = !!am && c - am.t <= FRESH_MS;
    if (fresh && am!.link) {
      const [la, lb, m] = am!.link;
      const sa = d.stateOf(ids.get(la) ?? -1),
        sb = d.stateOf(ids.get(lb) ?? -1);
      const pa = sa && (sa.pos ?? sa.dead),
        pb = sb && (sb.pos ?? sb.dead);
      if (pa && pb) {
        d.note("link", [ids.get(la), ids.get(lb), m]);
        const col = am!.slot && am!.slot !== "observed" ? weak : color("accent");
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.5 * px;
        ctx.setLineDash([3 * px, 3 * px]);
        d.line(pa.u * 1000, pa.v * 1000, pb.u * 1000, pb.v * 1000, 1.5 * px);
        ctx.setLineDash([]);
        d.label(T("meters", { m }), ((pa.u + pb.u) / 2) * 1000, ((pa.v + pb.v) / 2) * 1000, col, 12.5, [[0, -10 * px], [0, 10 * px]], 700, 1, true);
      }
    }
    const r = ix!.data.round;
    if (fresh && am!.spike && r.plant_u !== null && r.plant_v !== null && spikeState(ix!, view!, side, t) !== "none") {
      d.note("spike_hl", true);
      ctx.strokeStyle = color("accent");
      ctx.lineWidth = 3 * px;
      ctx.globalAlpha = 0.45 + 0.55 * d.pulse;
      d.circle(r.plant_u * 1000, r.plant_v * 1000, (15 + 4 * d.pulse) * px);
      ctx.globalAlpha = 1;
    }
    for (const o of ov) {
      if (c < o.from || c > o.to || o.actor === undefined) continue;
      const s = d.stateOf(o.actor),
        at = s?.pos;
      if (!at) continue;
      d.note("ov", o.type);
      const x = at.u * 1000,
        y = at.v * 1000;
      if (o.type === "star") {
        const sx = x + R0 + 9 * px,
          sy = y - R0 - 9 * px,
          rr = 10 * px;
        ctx.beginPath();
        for (let i = 0; i < 10; i++) {
          const a = -Math.PI / 2 + (i * Math.PI) / 5,
            q = i % 2 ? rr * 0.45 : rr;
          if (i) ctx.lineTo(sx + q * Math.cos(a), sy + q * Math.sin(a));
          else ctx.moveTo(sx + q * Math.cos(a), sy + q * Math.sin(a));
        }
        ctx.closePath();
        ctx.fillStyle = weak;
        ctx.strokeStyle = color("map-bg");
        ctx.lineWidth = 1.5 * px;
        ctx.fill();
        ctx.stroke();
        d.label(ovLabel(o), sx, sy, weak, 12, [[0, -18 * px], ["r", 0]], 600, 1, true);
      }
      if (o.type === "hold") {
        const hy = R0 + 16 * px;
        d.label(ovLabel(o), x, y, weak, 12, [[0, -hy], ["r", 0], ["l", 0], [0, hy + 14 * px]], 600, 1, true);
      }
    }
  }
  const options = (side: "L" | "R") => ({
    ally: team,
    lang,
    theme: settings.theme,
    layers: { ...defaultLayers, shots: false },
    mapStyle,
    outline,
    crop: zoom ? cropUnits : undefined,
    label: T(side === "L" ? "actual" : "ideal"),
    pane: hooks(side),
    onReady: () => setReady((old) => ({ ...old, [`${side}|${viewKey}`]: true })),
  });
  const isReady = !tracksPending && (!leftPlays || (ready[`L|${viewKey}`] && (!canvasRight || ready[`R|${viewKey}`])));

  // ticks
  const span = view.t1 - view.t0 || 1;
  const pos = (t: number) => `${((t - view.t0) / span) * 100}%`;
  const band = view.st === "cue" ? view.cue_draw?.band : view.sim?.band;

  const momentItem = (mo: ListMoment, i: number, fix: boolean, groups: KP[] | null, cur: number) => {
    const s = groups ? strip0(say(lang, groups)) : "";
    return (
      <li key={i}>
        <button data-t={mo.t} className={fix ? "fx" : ""} aria-current={i === cur ? "true" : undefined} onClick={() => seek(mo.t)}>
          <span className="mclock">{clockOf(mo.t).replace(/\s*秒$|\s*s$/, "")}</span>
          <span className={`mtag${mo.scene && !fix ? " scene" : ""}`} data-k={tagKey(mo.k, cx.smoker)}>{T(`tag.${tagKey(mo.k, cx.smoker)}`)}</span>
          <span className="mtext">{rich(s)}</span>
        </button>
      </li>
    );
  };
  const proofOpen = typeof matchMedia === "function" && matchMedia("(min-width: 820px)").matches;
  const staticFig = pictured(view) ? (
    <StaticFigure lang={lang} theme={theme} round={round} view={view} team={team} map={map} xm={xm!} name={nameOf} />
  ) : null;

  return (
    <section
      className="rr-page ta-review"
      data-link-ok="true"
      data-phase={isReady ? "ready" : "loading"}
      data-view={view.p ?? "none"}
      data-state={stKey}
      data-team={team}
      data-r={round.r}
      data-clock={Math.round(clockT)}
      data-level={level}
      data-levels={tlv.state}
      data-narration={full ? "full" : "brief"}
      data-moments={allLeft.length}
      data-fix-moments={allRight.length}
    >
      {tools}
      {strip}
      <div className="rr-head">
        <h2>{T("round_title", { r: round.r })}</h2>
        <span className="meta">
          {T("meta", {
            side: text(lang, `teamwork:replay.summary.${round.side === "attack" ? "attack" : "defense"}`),
            result: T("result_paren", { wl: T(round.won ? "won" : "lost"), res: text(lang, `teamwork:replay.result.${round.res}`) }),
            us: round.score[0],
            them: round.score[1],
          })}
        </span>
      </div>
      <p className="rr-summary">{rich(summaryLine(lang, round, cx))}</p>
      {tlv.state !== "unsupported" && <LevelCorner level={level} />}
      {noReplay && <p className="rr-note" data-noreplay={noReplayKey}>{noReplay}</p>}
      <div className="rr-duo">
        <figure className="rr-pane" data-side="L">
          <header>
            <b>{T("actual")}</b>
            <span className="muted rr-sub">{T("actual_sub")}</span>
            <span className="badge">{leftPlays ? clockOf(clockT) : ""}</span>
          </header>
          <div className="rr-label plain">{T(leftPlays || tracksPending ? "actual_label" : "actual_label_static")}</div>
          {leftPlays ? (
            <div className="rr-stage">
              <ReplayCanvas index={ix!} time={time} options={options("L")} />
            </div>
          ) : tracksPending ? (
            <div className="rr-stage" data-pending />
          ) : (
            // no animation: the left pane is the moment list (brief item 6); the text column below then omits it
            <div className="rr-stage card-mode" data-left="moments">
              <ol className="mlist">{left.map((mo, i) => momentItem(mo, i, false, momentSents(mo, cx), -1))}</ol>
            </div>
          )}
        </figure>
        <figure className="rr-pane" data-side="R">
          <header>
            <b>{T("ideal")}</b>
            <span className={`pill ${pillClass(pill)}`} data-pill={pill}>{T(`state.${pill}`)}</span>
            {view.p && <span className="rr-sub">{vt.title}</span>}
            <span className="badge">{canvasRight ? clockOf(clockT) : ""}</span>
          </header>
          <div className={`rr-label${canvasRight && view.st === "cue" ? " cue" : canvasRight && view.st === "sim" ? "" : " plain"}`}>{rich(rightLabel)}</div>
          <div className={`rr-stage${canvasRight || tracksPending ? "" : " card-mode"}`}>
            {tracksPending ? null : canvasRight ? (
              <>
                <ReplayCanvas index={ix!} time={time} options={options("R")} />
                {flag && <span className={`rr-flag ${flag.cls}`}>{flag.s}</span>}
              </>
            ) : !full ? (
              <div className="rr-card lv-brief" data-card={stKey} data-brief="true">
                <span className={`pill ${pillClass(pill)}`}>{T(`state.${pill}`)}</span>
                <h3>{vt.title}</h3>
              </div>
            ) : (
              <div className="rr-card" data-card={stKey}>
                <h3>{vt.title}</h3>
                <p>{rich(say(lang, vt.what))}</p>
                {stKey === "none" ? (
                  <>
                    {vt.note.length > 0 && <p className="muted">{rich(say(lang, vt.note))}</p>}
                    <p className="muted">{text(lang, `teamwork:replay.card.${leftPlays ? "none_left" : "none_left_noreplay"}`)}</p>
                  </>
                ) : stKey === "not_assessed" ? null : (
                  <>
                    <p>
                      <b>{T("head_colon", { head: text(lang, "teamwork:replay.card.text_head_fix") })}</b>
                      {rich(say(lang, vt.fix))}
                    </p>
                    {vt.reason.length > 0 && <p className="muted">{rich(say(lang, vt.reason))}</p>}
                    {!leftPlays ? (
                      <p className="muted">{text(lang, "teamwork:replay.card.none_left_noreplay")}</p>
                    ) : (
                      // the generic line only when no specific reason is shown (Neon suggestion 16)
                      !staticFig && !noReplay && vt.reason.length === 0 && <p className="muted" data-text-only>{T("text_only")}</p>
                    )}
                  </>
                )}
                {staticFig}
              </div>
            )}
          </div>
        </figure>
      </div>
      <div className="rr-controls">
        <div className="crow">
          <button className="btn" title={T("prev")} aria-label={T("prev")} data-act="prev" onClick={() => jump(-1)} disabled={!leftPlays}>⏮</button>
          <button className="btn primary play" onClick={() => (playing ? setPlaying(false) : play())} disabled={!leftPlays} data-play>
            {playing ? T("pause") : clockT >= view.t1 ? T("replay") : T("play")}
          </button>
          <button className="btn" title={T("next")} aria-label={T("next")} data-act="next" onClick={() => jump(1)} disabled={!leftPlays}>⏭</button>
          <span className="clock">{clockOf(clockT)}</span>
          <span className="seg rr-speed" role="group" aria-label={T("speed")}>
            {SPEEDS.map((s) => (
              <button key={s} data-v={s} aria-pressed={speed === s} onClick={() => setSpeed(s)}>
                {s}×
              </button>
            ))}
          </span>
          {full ? (
            <label className="chk">
              <input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} />
              {/* one full phrase per width (Neon block 1): never a prefix + suffix */}
              <span className="long">{T("autopause_long")}</span>
              <span className="short">{T("autopause")}</span>
            </label>
          ) : (
            <span className="chk faint" data-autopause="off">
              {text(lang, "levels.replay.autopause_off")}
            </span>
          )}
        </div>
        <div className="rr-scrub">
          <div className="rr-ticks">
            {left.map((mo, i) => (
              <i key={`l${i}`} style={{ left: pos(mo.t) }} title={T(`tag.${mo.k}`)} />
            ))}
            {right.map((mo, i) => (
              <i key={`r${i}`} className="fix" style={{ left: pos(mo.t) }} />
            ))}
            {band && <span className="band" style={{ left: pos(band[0]), width: `${((band[1] - band[0]) / span) * 100}%` }} />}
            {playerKeys.map((s, i) =>
              s.start == null || s.start < view.t0 || s.start > view.t1 ? null : (
                <Fragment key={`key${i}`}>
                  {s.end != null && (
                    <span
                      className="key-band"
                      style={{ left: pos(s.start), width: `${((Math.min(s.end, view.t1) - s.start) / span) * 100}%` }}
                    />
                  )}
                  <b className="key-dot" data-key={s.k.kind} style={{ left: pos(s.start) }}>
                    ◆
                  </b>
                </Fragment>
              ),
            )}
            {view.st === "sim" && view.sim && (
              <>
                <i className="div" style={{ left: pos(view.sim.diverge) }} />
                <em style={{ left: pos(view.sim.diverge) }}>{T("sim_start")}</em>
              </>
            )}
          </div>
          <input
            type="range"
            min={view.t0}
            max={view.t1}
            step={1}
            value={Math.round(clockT)}
            aria-label={T("timeline")}
            disabled={!leftPlays}
            onChange={(e) => seek(Number(e.target.value))}
          />
        </div>
        {playerKeys.length > 0 && player && (
          <p className="rr-keyline" data-keys={playerKeys.length}>
            <span className="key-mark" aria-hidden="true">◆</span>
            <span className="faint">
              {text(lang, "replay.key_of", { who: lang === "en" ? player.agent_en : player.agent_zh })}
            </span>
            {playerKeys.map((s, i) => (
              <button
                key={i}
                type="button"
                disabled={s.start == null || !leftPlays}
                onClick={() => s.start != null && seek(s.start)}
                title={text(lang, s.start != null ? "replay.key_jump" : "replay.key_no_time")}
              >
                {keySentence(lang, s.k, lang === "en" ? player.agent_en : player.agent_zh, keyNames)}
                {/* the same note as the replay window's caption (revive, clutch end), POL-1b fix 1 */}
                {ix && keyNoteText(lang, s, ix) && (
                  <span className="faint" data-note="">
                    {lang === "en" ? " " : ""}
                    {keyNoteText(lang, s, ix)}
                  </span>
                )}
              </button>
            ))}
          </p>
        )}
      </div>
      {!full && (
        <div className="rr-texts lv-brief-texts" data-brief="true">
          <section>
            <p>{briefLine ? rich(briefLine) : rich(summaryLine(lang, round, cx))}</p>
            {level === "default" ? (
              <button className="btn" data-expand onClick={() => setOpen(true)}>
                {text(lang, "levels.replay.expand")}
              </button>
            ) : (
              <p className="faint">{text(lang, "levels.replay.brief")}</p>
            )}
          </section>
        </div>
      )}
      {full && opened.has(openKey) && level !== "detailed" && lvGot && (
        <button className="btn ghost lv-collapse" data-collapse onClick={() => setOpen(false)}>
          {text(lang, "levels.replay.collapse")}
        </button>
      )}
      {full && (
      <div className="rr-texts">
        {leftPlays && (
          <section>
            <h3>{T("moments_head")}</h3>
            <ol className="mlist">{left.map((mo, i) => momentItem(mo, i, false, momentSents(mo, cx), curL))}</ol>
          </section>
        )}
        <section>
          <h3>{T("fix_head")}</h3>
          <div className="fixhead">
            <span className={`pill ${pillClass(pill)}`}>{T(`state.${pill}`)}</span>
            <b>{vt.title}</b>
          </div>
          {vt.what.length > 0 && (
            <div className="block">
              <span className="k">{T("this_round")}</span>
              {rich(say(lang, vt.what))}
            </div>
          )}
          {vt.fix.length > 0 && (
            <div className="block">
              <span className="k">{T("fix_head")}</span>
              {rich(say(lang, vt.fix))}
            </div>
          )}
          {vt.reason.length > 0 && <div className="block muted">{rich(say(lang, vt.reason))}</div>}
          {vt.note.length > 0 && <div className="block muted">{rich(say(lang, vt.note))}</div>}
          {right.length > 0 && (
            <ol className="mlist fix">{right.map((mo, i) => momentItem(mo, i, true, vt.right[i] ?? null, curR))}</ol>
          )}
          {vt.proof.length > 0 && (
            <details open={proofOpen}>
              <summary>{T(view.st === "sim" ? "proof_sim" : "proof_cue")}</summary>
              <table className="proof">
                <thead>
                  <tr>
                    <th>{T("proof_cols.element")}</th>
                    <th>{T("proof_cols.real")}</th>
                    <th>{T("proof_cols.unknown")}</th>
                  </tr>
                </thead>
                <tbody>
                  {vt.proof.map((row, i) => (
                    <tr key={i}>
                      {row.map((cell, j) => (
                        <td key={j}>{rich(one(lang, cell))}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          )}
          {others.length > 0 && (
            <div className="block">
              <span className="k">{text(lang, "teamwork:replay.state.more_title")}</span>
              <ul className="others">
                {others.map((o) => {
                  const ot = viewText(asShown(o), cx, ps, rightMoments(o));
                  const opill = paneState(o, plays(o) || tracksPending, pictured(o));
                  return (
                    <li key={o.p!}>
                      <b>{ot.title}</b>
                      {T("after_title", { state: T(`state.${opill}`) })}
                      {rich(say(lang, ot.what))} {rich(say(lang, ot.fix))}
                      <button className="sw" data-p={o.p!} onClick={() => setViewP(o.p)}>
                        {text(lang, "teamwork:replay.state.more_open")}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </section>
      </div>
      )}
      {full && timeRows.length > 0 && (
        <details
          className="lv-timeline"
          data-rows={timeRows.length}
          open={tlOpen.has(openKey)}
          onToggle={(e) => {
            const on = (e.currentTarget as HTMLDetailsElement).open;
            setTlOpen((o) => {
              if (on === o.has(openKey)) return o;
              const n = new Set(o);
              if (on) n.add(openKey);
              else n.delete(openKey);
              return n;
            });
          }}
        >
          <summary>
            <b>{text(lang, "levels.timeline.head")}</b>{" "}
            <span className="faint">{text(lang, "levels.timeline.count", { n: timeRows.length })}</span>
          </summary>
          <p className="faint lv-hint">{text(lang, "levels.timeline.hint")}</p>
          <TimeRows rows={timeRows} lang={lang} onSeek={goKeep} />
        </details>
      )}
      <div className="rr-legend">
        {(["ally", "enemy", "fix"] as const).map((k) => (
          <span key={k}>
            <i style={{ background: `var(--dc-${k === "fix" ? "weak" : k})` }} />
            {T(`legend.${k}`)}
          </span>
        ))}
        {(["dead", "spike", "cone", "still"] as const).map((k) => (
          <span key={k}>{T(`legend.${k}`)}</span>
        ))}
      </div>
      <div className="rr-foot">{T("foot")}</div>
    </section>
  );
}

/** The right pane's state pill (Neon block 4): not assessed; "static" when the stored static scene is drawn; a view
 * that cannot play otherwise reads as text; else the reader's state. */
export function paneState(v: View, canPlay: boolean, picture: boolean): "sim" | "cue" | "text" | "none" | "static" | "not_assessed" {
  if (v.read === "not_assessed") return "not_assessed";
  if (picture) return "static";
  if (v.p && v.st !== "text" && !canPlay) return "text";
  return v.st;
}
/** The moment tag (Neon block 3): "wait for smoke" only when the team has a smoker, else "wait at the doorstep" (the
 * overlay's `hold_exec_no_smoker`). */
export function tagKey(k: string, smoker: boolean) {
  return k === "smoke_hold" && !smoker ? "smoke_hold_no_smoker" : k;
}
/** The one line of reason above the panes when something does not play: the round's tracks first (the reader's
 * `tracks_why`, or `no_replay` when the request failed), else the view's `fb`. `no_table` reads as `no_replay`'s own
 * key (Neon suggestion 6). */
export function noReplayReason(round: Round, view: View, leftPlays: boolean): string | null {
  if (!leftPlays) return round.tracks === false ? (round.tracks_why ?? "no_replay") : "no_replay";
  return view.fb ? `fb_${view.fb}` : null;
}

function currentIndex(list: ListMoment[], t: number) {
  let cur = -1;
  list.forEach((mo, i) => {
    if (mo.t <= t) cur = i;
  });
  return cur;
}
const tenths = (ms: number) => {
  const q = Math.floor((Math.abs(ms) + 50) / 100);
  return `${ms < 0 ? "-" : ""}${Math.floor(q / 10)}.${q % 10}`;
};
const pillClass = (k: string) => (k === "sim" || k === "cue" ? "k-weak rr-sim" : k === "none" ? "rr-none" : "rr-text");
function resolvedTheme(theme: string): "dark" | "light" {
  if (theme === "dark" || theme === "light") return theme;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

/** Text with the agent names in their team colour (names are unique per side; a name both sides share stays bold). */
function Rich({ text: s, names }: { text: string; names: [string, "ally" | "enemy"][] }) {
  const sides = new Map<string, Set<string>>();
  for (const [n, side] of names) {
    if (!n) continue;
    if (!sides.has(n)) sides.set(n, new Set());
    sides.get(n)!.add(side);
  }
  const list = [...sides.keys()].sort((a, b) => b.length - a.length);
  if (!list.length) return <>{s}</>;
  const re = new RegExp(`(${list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
  return (
    <>
      {s.split(re).map((part, i) => {
        const side = sides.get(part);
        if (!side) return <Fragment key={i}>{part}</Fragment>;
        return (
          <b key={i} className={`nm ${side.size === 1 ? [...side][0] : ""}`}>
            {part}
          </b>
        );
      })}
    </>
  );
}

function ReadCard({
  title,
  body,
  code,
  back,
  children,
  linkOk = true,
}: {
  title: string;
  body: string;
  code: string;
  back?: React.ReactNode;
  children?: React.ReactNode;
  linkOk?: boolean;
}) {
  return (
    <section className="card rr-read ta-review" data-read={code} data-phase="ready" data-link-ok={String(linkOk)}>
      <h3>{title}</h3>
      <p>{body}</p>
      {children}
      {back}
    </section>
  );
}

function BackLink({ m, player, r, team, T }: { m: MatchFixture; player?: Player; r: number | null; team: string | null; T: (k: string) => string }) {
  const q = [
    ...(r != null && team ? [`hl=${r}`, `hlteam=${team}`] : []),
    ...(player ? [`player=${encodeURIComponent(player.key)}`] : []),
  ].join("&");
  return (
    <Link className="btn rr-back" to={`/match/${encodeURIComponent(m.id)}/report/rounds?${q}`}>
      {T("back")}
    </Link>
  );
}

/** The static scene of a view (tracks missing or `fb`): the stored elements only (no trails, no time axis), drawn by
 * the export's renderer with the map under it; a retake adds its header lines (carry-over b). */
/** The retake lines of the static figure (carry-over b): the reader response's facts in `retakeLines` (schematic.tsx,
 * the Python `schematics.py` order). Exported for the tests. */
export function retakeStaticLines(lang: Lang, round: Round, view: View, row: StoredSchematic, name: (label: string) => string) {
  const f = view.f ?? {};
  const rm = (view.rm ?? []).find((x) => x.kind === "could_group" || x.kind === "together");
  const go = (view.rm ?? []).find((x) => x.kind === "go");
  const anchors = row.elements.filter((e) => e.label?.[0] === "anchor").map((e) => (e.label![1] as { who: string }).who);
  return retakeLines(
    lang,
    {
      site: round.sum?.plant?.site ?? f.site ?? "",
      clk: round.clk!,
      res: round.res ?? "time",
      alive: f.alive ?? 0,
      arrivals: f.arrivals ?? [],
      anchors,
      utilBefore: !!(view.rt ?? f).util_before,
      budget: rm
        ? rm.kind === "could_group"
          ? { t: rm.t, f: rm.f ?? {} }
          : { t: go?.t ?? rm.t, f: { status: "ok", spare_ms: rm.f?.spare_ms } }
        : null,
    },
    name,
    limitLine(lang, row, name),
  );
}

function StaticFigure({
  lang,
  theme,
  round,
  view,
  team,
  map,
  xm,
  name,
}: {
  lang: Lang;
  theme: "dark" | "light";
  round: Round;
  view: View;
  team: string;
  map: string;
  xm: number;
  name: (label: string) => string;
}) {
  const tx = new Texts(lang, map);
  const callouts = orderCallouts(mapCallouts[map] ?? []).map((c) => ({ u: c.u, v: c.v, text: tx.place(c.lane, c.region) }));
  const row: StoredSchematic = { round: round.r, principle: view.p!, ...view.static };
  const scene = storedScene(lang, row, team, xm, callouts, name);
  if (row.kind === "retake") scene.lines = retakeStaticLines(lang, round, view, row, name);
  const draw = (w: number) => renderSchematic(scene, theme, w, "fix", { background: false });
  const file = riotAssets.enabled ? riotAssets.maps[map] : undefined;
  const mapSrc = file ? `${import.meta.env?.BASE_URL ?? "./"}${file}` : null;
  // the "static picture" line is the pane's label strip (Neon block 4)
  return (
    <div className="rr-static" data-static={row.kind} style={{ background: THEMES[theme].bg }}>
      <SchematicFigure fig={{ key: `${round.r}:${view.p}`, theme, map: mapSrc, desktop: draw(WIDTHS.desktop), mobile: draw(WIDTHS.mobile) }} />
    </div>
  );
}
