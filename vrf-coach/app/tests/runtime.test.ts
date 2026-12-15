import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Provider } from "../src/state";
import { Overview } from "../src/components";
import { Rounds } from "../src/rounds";
import { renderRounds, renderPatterns, segmentText } from "../src/tactics";
import type { MatchFixture, Ranking } from "../src/types";

test("production report components read runtime metadata and never import golden data", () => {
  for (const file of ["state.tsx", "pages.tsx", "components.tsx"]) {
    const source = readFileSync("src/" + file, "utf8");
    assert.doesNotMatch(
      source,
      /from ["'][^"']*fixtures|combinedFixture|metadata\(f\.primary_metric\)/,
    );
  }
  const source = readFileSync("src/backend.ts", "utf8");
  assert.match(source, /import\.meta\.env\?\.DEV \? import\("\.\/preview"\)/);
});
// Opt-in native acceptance artifact; ordinary npm test never depends on local user data.
if (process.env.VRF_COACH_APP_QA)
  test("all real IPC reports render; every zh/en round and notable pattern equals golden", () => {
    const runtime = JSON.parse(
      readFileSync(process.env.VRF_COACH_APP_QA!, "utf8"),
    ) as { matches: MatchFixture[]; combined: Ranking };
    assert.equal(runtime.matches.length, 13);
    for (const m of runtime.matches) {
      const golden = JSON.parse(
        readFileSync(
          `../tests/golden/tactics/${m.id.slice(0, 8)}.json`,
          "utf8",
        ),
      );
      for (const lang of ["en", "zh-CN"] as const) {
        const projection = (g: any) =>
          renderRounds(g, lang).map((r) => ({
            ...r,
            cells: {
              ...r.cells,
              setup: r.cells.setup.map((s) => segmentText(s.segments)),
            },
          }));
        // Runtime rows include additional SQL columns; compare the rendered content and explicit coordinates.
        const a = projection(m.tactics),
          b = projection(golden);
        assert.equal(a.length, b.length);
        for (let i = 0; i < a.length; i++) {
          assert.deepEqual(
            a[i].cells,
            b[i].cells,
            `${m.id} ${lang} round ${i}`,
          );
          assert.equal(a[i].round, b[i].round);
        }
        assert.deepEqual(
          renderPatterns(m.tactics, lang),
          renderPatterns(golden, lang),
        );
      }
      for (const p of m.players) {
        assert.match(p.account, /^player-\d+$/);
        const ranking = m.ranking[p.key];
        for (const f of ranking.ranked) {
          assert.ok(Number.isInteger(f.min_n));
          assert.ok(["lower", "higher", "none"].includes(f.better));
        }
        assert.doesNotMatch(
          renderToStaticMarkup(
            createElement(
              Provider,
              null,
              createElement(Overview, { ranking, m, p, ally: p.team }),
            ),
          ),
          /\{\{/,
        );
      }
      assert.ok(
        renderToStaticMarkup(
          createElement(
            Provider,
            null,
            createElement(Rounds, { m, ally: "Blue" }),
          ),
        ).includes("data-round"),
      );
    }
    assert.ok(
      renderToStaticMarkup(
        createElement(
          Provider,
          null,
          createElement(Overview, { ranking: runtime.combined, ally: "Blue" }),
        ),
      ).includes("data-trend-match"),
    );
  });
