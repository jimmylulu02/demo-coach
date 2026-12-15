import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { fixtures } from "../src/preview";
import { Rounds } from "../src/rounds";
import { ReportSnapshot } from "../src/state";
import { teamReview } from "../src/teamwork-model";
import type { MatchFixture } from "../src/types";

const lotus = fixtures.find((m) => m.id === "bb7cd1af")!;
const swift = fixtures.find((m) => m.id === "1ec8306c")!;

test("every applicable teamwork cell has a playable moment across the 13 goldens", () => {
  assert.equal(fixtures.length, 13);
  let eligible = 0;
  for (const m of fixtures) {
    for (const team of ["Blue", "Red"]) {
      const review = teamReview(m.teamwork!, m.rounds, m.tactics, team);
      for (const side of ["attack", "defense"] as const) {
        for (const row of review.grid(side)) {
          for (const c of row.cells) {
            const where = `${m.id} ${team}: ${row.key}, R${c.round + 1}`;
            if (c.afk) assert.equal(c.fact, undefined, where);
            if (c.fact == null) continue;
            eligible++;
            const board = m.rounds.find((r) => r.round_number === c.round)!;
            const time = c.fact.time;
            assert.ok(Number.isInteger(time), where);
            assert.ok(
              time! >= board.buy_end_ms && time! <= board.end_ms + 3000,
              where,
            );
          }
        }
      }
    }
  }
  assert.equal(eligible, 1379);
});

test("Lotus entries, departures, retake and headlines agree with the team facts", () => {
  const tables = lotus.teamwork!;
  const blue = teamReview(tables, lotus.rounds, lotus.tactics, "Blue");
  const red = teamReview(tables, lotus.rounds, lotus.tactics, "Red");
  const headlines = (r: typeof blue) =>
    [...r.grid("attack"), ...r.grid("defense")].map((row) => [
      row.hits,
      row.eligible,
    ]);
  assert.deepEqual(headlines(blue), [
    [6, 11],
    [1, 11],
    [6, 11],
    [1, 1],
    [5, 7],
    [4, 15],
    [1, 14],
    [1, 6],
    [2, 6],
  ]);
  assert.deepEqual(headlines(red), [
    [9, 13],
    [2, 13],
    [4, 14],
    [0, 1],
    [6, 8],
    [8, 15],
    [1, 11],
    [1, 4],
    [1, 4],
  ]);
  const at = (key: string, round: number) =>
    [...blue.grid("attack"), ...blue.grid("defense")]
      .find((row) => row.key === key)
      ?.cells.find((c) => c.round === round - 1)?.fact;
  const r18 = tables.team_exec_facts.find((r) => r.round_number === 17)!;
  assert.equal(r18.entry_first, "Blue Phoenix");
  assert.equal(r18.entry_second_s, 3.6);
  assert.deepEqual(at("support", 18), { hit: false, time: 1836111 });
  assert.deepEqual(at("flash_for", 20), { hit: true, time: 2046457 });
  assert.deepEqual(at("retake_util", 27), { hit: false, time: 2878281 });
  assert.deepEqual(at("retake_alone", 27), { hit: false, time: 2879458 });
  const redPostPlant = red.grid("attack").find((r) => r.key === "post_util")!;
  assert.deepEqual(redPostPlant.cells.find((c) => c.round === 1)?.fact, {
    hit: true,
    time: 203281,
  });
  assert.deepEqual(at("left_early", 1), { hit: false, tag: "", time: 54703 });
  assert.deepEqual(at("left_early", 29), {
    hit: true,
    tag: "3",
    time: 3102979,
  });
});

function render(m: MatchFixture, staticMode: boolean, unsupported = false) {
  const dom = new Window();
  dom.document.write(
    renderToStaticMarkup(
      createElement(
        ReportSnapshot,
        { lang: "en", matches: [m], children: null },
        createElement(Rounds, { m, ally: "Blue", staticMode, unsupported }),
      ),
    ),
  );
  return dom;
}

test("inapplicable rounds show only the number and a tooltip; the opponents start collapsed", () => {
  const dom = render(swift, false);
  const doc = dom.document;
  const teams = doc.querySelectorAll(".teamwork");
  assert.equal(teams.length, 2);
  assert.equal(
    teams[0].querySelector("button")?.getAttribute("aria-expanded"),
    "true",
  );
  assert.equal(
    teams[1].querySelector("button")?.getAttribute("aria-expanded"),
    "false",
  );
  assert.equal(teams[1].querySelectorAll(".teamwork-row").length, 0);
  const unavailable = [
    ...teams[0].querySelectorAll('[data-fact="empty15"] .rcell.na'),
  ].find((c) => c.querySelector("b")?.textContent === "11")!;
  assert.equal(unavailable.tagName, "SPAN");
  assert.equal(unavailable.className, "rcell na");
  assert.equal(unavailable.textContent, "11");
  assert.equal(unavailable.children.length, 1);
  assert.equal(unavailable.getAttribute("tabindex"), null);
  assert.match(unavailable.getAttribute("title")!, /Round 11:.*Not applicable/);
  assert.equal(
    unavailable.getAttribute("title"),
    unavailable.getAttribute("aria-label"),
  );
  dom.happyDOM.abort();

  const sample = render(lotus, false);
  const left = sample.document.querySelector(
    '[data-fact="left_early"] button[data-time-ms="54703"]',
  )!;
  assert.match(
    left.getAttribute("aria-label")!,
    /Round 1:.*Opens at the enemy execute/,
  );
  const filled = sample.document.querySelector(
    '[data-fact="left_early"] button.done',
  )!;
  assert.match(
    filled.getAttribute("aria-label")!,
    /Opens at the first departure/,
  );
  sample.happyDOM.abort();
});

test("static export opens both teams and unsupported maps keep only three summary lines", () => {
  for (const unsupported of [false, true]) {
    const dom = render(lotus, true, unsupported);
    for (const section of dom.document.querySelectorAll(".teamwork")) {
      assert.equal(
        section.querySelectorAll("button, [data-time-ms]").length,
        0,
      );
      assert.equal(section.querySelectorAll("svg").length, unsupported ? 0 : 9);
      assert.equal(section.querySelectorAll(".teamwork-summary p").length, 3);
      assert.equal(
        section.querySelector(".teamwork-note") == null,
        unsupported,
      );
    }
    dom.happyDOM.abort();
  }
});

test("the static grid preserves round order and draws bars only for applicable rounds", () => {
  const dom = render(swift, true);
  const grid = dom.document.querySelector('[data-fact="empty15"] svg')!;
  const numbers = [...grid.querySelectorAll(".svg-cell-n")];
  const applicable = numbers.filter((n) => !n.classList.contains("na")).length;
  assert.ok(applicable > 0 && applicable < numbers.length);
  assert.equal(grid.querySelectorAll("rect.svg-cell").length, applicable);
  assert.equal(
    grid.querySelectorAll("rect.svg-ally, rect.svg-enemy").length,
    applicable,
  );
  const unavailable = numbers.find((n) => n.textContent === "11")!;
  assert.equal(unavailable.tagName, "text");
  assert.equal(unavailable.parentElement, grid);
  assert.ok(unavailable.classList.contains("na"));
  dom.happyDOM.abort();
});
