import "./system-zh"; // P6-1d: static renders without saved settings start in Chinese (pins the system language)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { renderToStaticMarkup } from "react-dom/server";
import {
  indexReplay,
  positionAt,
  spreadAge,
  utilityInterval,
  wallSegments,
  RoundCache,
  displayRound,
  type RoundReplay,
} from "../src/replay-model";
import { fixtures } from "../src/preview";
import { Rounds } from "../src/rounds";
import { Provider, useApp } from "../src/state";
import { ReplayDialog } from "../src/replay";
import { defaultLayers } from "../src/replay-canvas";
import { text } from "../src/i18n";
import { Texts } from "../src/tactics";
import { parseMapCallouts, nearestCallout } from "../src/replay-map";

const golden = JSON.parse(
  readFileSync(
    new URL("../../tests/golden/replay/e79d7399.json", import.meta.url),
    "utf8",
  ),
);
test("map labels and kill locations use the checked-in transform and translate on all maps", () => {
  const read=(name:string) => readFileSync(new URL(`../../pipeline/ref/${name}.csv`,import.meta.url),"utf8");
  const maps=parseMapCallouts(read("map_minimap"),read("map_callouts"));
  assert.equal(Object.keys(maps).length,13);
  for(const [map,callouts] of Object.entries(maps)) for(const lang of ["en","zh-CN"] as const) {
    const tx=new Texts(lang,map);
    for(const c of callouts) assert.ok(tx.place(c.lane,c.region));
  }
  const first=maps.Canyon[0];
  assert.equal(nearestCallout("Canyon",first.u,first.v,maps),first);
  assert.equal(nearestCallout("Unknown",0,0,maps),undefined);
  const projected=parseMapCallouts("map_codename,x_multiplier,y_multiplier,x_scalar_add,y_scalar_add\nTest,0.1,-0.2,0.3,0.4", "map_codename,super_region,region_en,x,y\nTest,A,Site,2,3");
  assert.ok(Math.abs(projected.Test[0].u-.6)<1e-10); assert.equal(projected.Test[0].v,0);
});
function realRound(n: number): RoundReplay {
  const rows = (table: string) =>
    golden.full_rounds[n][table].map((r: unknown[]) =>
      Object.fromEntries(
        golden.tables[table].columns.map((c: string, i: number) => [c, r[i]]),
      ),
    );
  return {
    schema: 1,
    meta: { map: "Canyon", supported: true },
    minimap: { x_multiplier: 0.000078, y_multiplier: -0.000078 },
    round: rows("replay_rounds")[0],
    players: [],
    frames: rows("replay_frames"),
    utility: rows("replay_utility"),
    utility_active: rows("replay_utility_active"),
    utility_points: rows("replay_utility_points"),
    kills: rows("replay_kills"),
    shots: rows("replay_shots"),
  };
}
function sample() {
  const d = realRound(0);
  d.kills = [];
  d.frames = [
    { t: 1000, player_state: 1, u: 0.1, v: 0.2, angle: 350, alive: true },
    { t: 1200, player_state: 1, u: 0.3, v: 0.4, angle: 10, alive: true },
  ];
  return d;
}
test("interpolation takes the short arc across 0°, uses the sample at exact boundaries", () => {
  const i = indexReplay(sample());
  const p = positionAt(i, 1, 1100)!;
  assert.ok(Math.abs(p.u - 0.2) < 1e-10);
  assert.ok(Math.abs(p.v - 0.3) < 1e-10);
  assert.equal(p.angle, 0);
  assert.equal(positionAt(i, 1, 1200)?.angle, 10);
  i.data.frames[0].angle = 10;
  i.data.frames[1].angle = 350;
  assert.equal(positionAt(i, 1, 1100)?.angle, 0);
});
test("death mid-interval hides immediately; missing samples never bridge gaps or invent a death", () => {
  const d = sample();
  d.kills = [
    {
      t: 1150,
      killer: 2,
      victim: 1,
      killer_u: 0.4,
      killer_v: 0.4,
      victim_u: 0.2,
      victim_v: 0.3,
      weapon: null,
    },
  ];
  let i = indexReplay(d);
  assert.ok(positionAt(i, 1, 1149));
  assert.equal(positionAt(i, 1, 1150), null);
  assert.equal(positionAt(i, 1, 1199), null);
  d.frames[1] = { ...d.frames[1], u: null, v: null, angle: null, alive: false };
  i = indexReplay(d);
  assert.equal(positionAt(i, 1, 1149)?.u, 0.1);
  assert.equal(positionAt(i, 1, 1200), null);
  d.kills = [];
  d.frames[1] = { ...d.frames[1], alive: true };
  i = indexReplay(d);
  assert.equal(positionAt(i, 1, 1100)?.u, 0.1);
  assert.equal(positionAt(i, 1, 1200), null);
  assert.equal(positionAt(i, 1, 999), null);
  assert.equal(positionAt(i, 999, 1100), null);
  d.frames = [d.frames[0], { ...d.frames[0], t: 2000, u: 0.9 }];
  i = indexReplay(d);
  assert.equal(positionAt(i, 1, 1100)?.u, 0.1);
  assert.equal(positionAt(i, 1, 1300), null);
  assert.equal(positionAt(i, 1, 2000)?.u, 0.9);
});
test("real e79d7399 round 1 Viper wall obeys every on/off pair, not actor lifetime", () => {
  for (const n of [0, 1]) {
    const i = indexReplay(realRound(n));
    const wall = i.data.utility.find((u) =>
      u.class_short.includes("Pandemic_E_SmokeScreen"),
    )!;
    assert.ok(wall);
    const pairs = i.active.get(wall.util_seq)!;
    assert.equal(utilityInterval(i, wall, wall.t), undefined);
    for (const pair of pairs) {
      assert.ok(utilityInterval(i, wall, pair.on_t));
      assert.ok(utilityInterval(i, wall, pair.off_t - 1));
      assert.equal(utilityInterval(i, wall, pair.off_t), undefined);
      assert.equal(spreadAge(i, wall, pair.on_t), 0);
      if (pair.off_t - pair.on_t > 1000)
        assert.equal(spreadAge(i, wall, pair.on_t + 1000), null);
    }
    assert.equal(utilityInterval(i, wall, wall.end_t - 1), undefined);
    const points = i.points.get(wall.util_seq)!;
    assert.equal(wallSegments(i, wall, points[0].t - 1).length, 0);
    assert.equal(wallSegments(i, wall, points[0].t).flat().length, 1);
    assert.equal(wallSegments(i, wall, points[1].t).flat().length, 2);
  }
});
test("destroyed Sage segments split polylines; pre-barrier traps have no spread at t0", () => {
  const i = indexReplay(realRound(0)),
    wall = i.data.utility.find((u) => u.class_short.includes("Thorne_E_Wall"))!;
  const points = i.points.get(wall.util_seq)!;
  const broken = points[1].end_t!;
  const runs = wallSegments(i, wall, broken);
  assert.equal(runs.length, 2);
  assert.deepEqual(
    runs.map((r) => r.length),
    [1, 2],
  );
  const trap = {
    ...wall,
    util_seq: 999,
    t: i.data.round.t0 - 2000,
    end_t: i.data.round.t1,
  };
  i.active.set(999, [{ util_seq: 999, on_t: trap.t, off_t: trap.end_t }]);
  assert.ok(utilityInterval(i, trap, i.data.round.t0));
  assert.equal(spreadAge(i, trap, i.data.round.t0), null);
});
test("round cache deduplicates concurrent hover/click reads, evicts outside current ±1 and retries failures", async () => {
  const calls: number[] = [];
  let fail = true;
  const cache = new RoundCache(async (n) => {
    calls.push(n);
    if (n === 9 && fail) {
      fail = false;
      throw Error("unavailable");
    }
    return realRound(0);
  });
  const a = cache.get(0),
    b = cache.get(0);
  assert.equal(a, b);
  await a;
  await cache.get(1);
  await cache.get(2);
  assert.equal(cache.size, 2);
  await cache.get(1);
  assert.deepEqual(calls, [0, 1, 2]);
  await cache.get(0);
  assert.deepEqual(calls, [0, 1, 2, 0]);
  await assert.rejects(cache.get(9));
  await cache.get(9);
  assert.equal(cache.size, 1);
  assert.equal(displayRound(0), 1);
});
test("actual replay dialogs render both real Fracture rounds in both languages, including plant/explosion text", async () => {
  const window = new Window({
    url: "http://localhost/",
    settings: { enableImageFileLoading: false },
  });
  const previous = Object.getOwnPropertyDescriptors(globalThis);
  const globals = {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLSelectElement: window.HTMLSelectElement,
    localStorage: window.localStorage,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  Object.assign(globalThis, globals);
  // This test exercises the real dialog renderer; frame timing is tested separately.
  window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  window.HTMLCanvasElement.prototype.getContext = (() => null) as any;
  const host = window.document.createElement("div");
  window.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  const m = fixtures.find((m) => m.id.startsWith("e79d7399"))!;
  function Language({ lang }: { lang: "en" | "zh-CN" }) {
    const { setSettings, settings } = useApp();
    useEffect(() => {
      if(settings.lang !== lang) setSettings((old) => ({ ...old, lang }));
    }, [lang, settings.lang]);
    return null;
  }
  try {
    for (const lang of ["en", "zh-CN"] as const)
      for (const n of [0, 1]) {
        const data = realRound(n),
          cache = new RoundCache(async () => data);
        await act(async () =>
          root.render(
            createElement(
              Provider,
              null,
              createElement(Language, { lang }),
              createElement(ReplayDialog, {
                key: `${lang}-${n}`,
                cache,
                m,
                request: { round: n },
                navigate: () => {},
                close: () => {},
                options: {
                  ally: "Blue",
                  lang,
                  theme: "dark",
                  layers: defaultLayers,
                  mapStyle: "outline",
                  outline: [],
                  label: "map",
                },
              }),
            ),
          ),
        );
        const dialog = window.document.querySelector("dialog")!;
        assert.ok(dialog);
        assert.equal(
          dialog.querySelectorAll(".replay-events button").length,
          indexReplay(data).events.length,
        );
        assert.ok(
          dialog.textContent!.includes(text(lang, "replay.ev_barrier")),
        );
        if (n === 1) {
          assert.ok(
            dialog.textContent!.includes(
              text(lang, "replay.ev_plant", { who: "", site: "A" }),
            ),
          );
          assert.ok(
            dialog.textContent!.includes(text(lang, "replay.ev_explode")),
          );
        }
        assert.doesNotMatch(dialog.textContent!, /\{\{/);
      }
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
test("unsupported minimap disables every replay entry while preserving round results", () => {
  const m = structuredClone(fixtures[0]);
  m.match.map_codename = "UnknownFutureMap";
  m.match.replay_supported = false;
  const html = renderToStaticMarkup(
    createElement(
      Provider,
      null,
      createElement(Rounds, { m, ally: "Blue", unsupported: true }),
    ),
  );
  assert.match(html, /rchip[^>]+disabled/);
  assert.match(html, /rbtn[^>]+disabled/);
  assert.ok(html.includes(text("zh-CN", "replay.unsupported_map")));
  assert.ok(html.includes("res ally"));
  for (const lang of ["en", "zh-CN"] as const)
    for (const key of [
      "map_style",
      "map_official",
      "map_outline",
      "loading",
      "timeline",
      "map_note",
      "unsupported_map",
    ])
      assert.ok(text(lang, `replay.${key}`).length > 1);
});
