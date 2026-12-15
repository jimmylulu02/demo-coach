import "./system-zh"; // P6-1d: static renders without saved settings start in Chinese (pins the system language)
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Provider } from "../src/state";
import { Overview } from "../src/components";
import { Rounds } from "../src/rounds";
import { fixtures, combinedFixture } from "../src/preview";
import type { Ranking } from "../src/types";
test("all 130 player overviews and combined golden fixture render without missing templates", () => {
  for (const m of fixtures)
    for (const p of m.players) {
      const html = renderToStaticMarkup(
        createElement(
          Provider,
          null,
          createElement(Overview, {
            ranking: m.ranking[p.key],
            m,
            p,
            ally: p.team,
          }),
        ),
      );
      assert.ok(html.includes("summary"));
      assert.doesNotMatch(html, /00000000-0000|\{\{/);
    }
  assert.ok(
    renderToStaticMarkup(
      createElement(
        Provider,
        null,
        createElement(Overview, {
          ranking: combinedFixture as Ranking,
          ally: "Blue",
        }),
      ),
    ).includes("trend"),
  );
});
test("all full round reviews render; unsupported maps omit tactical columns and preserve results", () => {
  for (const m of fixtures)
    assert.ok(
      renderToStaticMarkup(
        createElement(
          Provider,
          null,
          createElement(Rounds, { m, ally: "Blue" }),
        ),
      ).includes("data-item-index"),
    );
  const html = renderToStaticMarkup(
    createElement(
      Provider,
      null,
      createElement(Rounds, {
        m: fixtures[0],
        ally: "Blue",
        unsupported: true,
      }),
    ),
  );
  assert.ok(html.includes("unsupported") || html.includes("还没有"));
  assert.ok(!html.includes("data-item-index"));
  assert.ok(!html.includes('class="patterns"'));
  assert.ok(html.includes("res ally"));
  assert.ok(html.includes("res enemy"));
});
test("synthetic accounts retain UUID identity: one repeated me and 117 distinct other players", () => {
  const players = fixtures.flatMap((m) => m.players);
  const mine = players.filter((p) => p.is_me);
  assert.equal(new Set(mine.map((p) => p.account)).size, 1);
  assert.equal(
    new Set(players.filter((p) => !p.is_me).map((p) => p.account)).size,
    117,
  );
  for (const p of players)
    assert.match(p.account, /^00000000-0000-4000-8000-\d{12}$/);
});
