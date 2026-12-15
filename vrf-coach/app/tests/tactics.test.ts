import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import {
  renderPatterns,
  renderRounds,
  segmentText,
  Texts,
} from "../src/tactics";
import { template, resources } from "../src/i18n";
import {
  confidence,
  evidenceClock,
  fmtNum,
  fmtUnit,
  gapCount,
  metricMax,
} from "../src/format";
import { metadata } from "../src/fixtures/metrics";
import data from "../src/fixtures/data.json";
for (const lang of ["en", "zh-CN"] as const) {
  for (const file of readdirSync("../tests/golden/tactics").filter((f) =>
    f.endsWith(".json"),
  ))
    test(`${file}: all ${lang} cells and notable patterns match Python`, () => {
      const g = JSON.parse(
        readFileSync("../tests/golden/tactics/" + file, "utf8"),
      );
      const tx = new Texts(lang, g.map);
      const columns = [
        "round",
        "score",
        "setup",
        "execute",
        "site",
        "plant",
        "result",
        "defense",
      ];
      const lines = [columns.map((c) => tx.t("column." + c)).join(" | ")];
      for (const r of renderRounds(g, lang)) {
        const cells = {
          ...r.cells,
          setup:
            r.cells.setup
              .map((s) => segmentText(s.segments))
              .join(tx.t("sep")) || tx.t("empty"),
        };
        lines.push(columns.map((c) => (cells as any)[c]).join(" | "));
      }
      for (const p of renderPatterns(g, lang))
        lines.push(
          `${tx.t("team." + p.team)} ${tx.t("side." + p.side)}: ${p.sentence}`,
        );
      const python =
        process.env.VRF_COACH_PYTHON ||
        (process.platform === "win32" ? "python" : "python3");
      const result = spawnSync(
        python,
        [
          "../research/tactics/render_texts.py",
          file.slice(0, -5),
          "--lang",
          lang === "en" ? "en" : "zh",
        ],
        {
          encoding: "utf8",
          env: { ...process.env, PYTHONIOENCODING: "utf-8" },
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(lines.join("\n") + "\n", result.stdout.replace(/\r\n/g, "\n"));
    });
}
test("strict lookup rejects missing keys, objects, variables and malformed placeholders", () => {
  for (const fn of [
    () => template({}, "missing"),
    () => template({ x: {} }, "x"),
    () => template({ x: "{{a}}" }, "x"),
    () => template({ x: "{{" }, "x"),
  ])
    assert.throws(fn);
});
test("all locale keys correspond, including scaffold notices", () => {
  function keys(o: any, p = ""): string[] {
    return Object.entries(o)
      .flatMap(([k, v]) =>
        typeof v === "string" ? [p + k] : keys(v, p + k + "."),
      )
      .sort();
  }
  assert.deepEqual(keys(resources.en), keys(resources["zh-CN"]));
});
test("all ranked fixture metrics have explicit direction and minimum sample", () => {
  for (const m of data.matches)
    for (const p of Object.values(m.ranking))
      for (const f of p.ranked) assert.ok(metadata(f.primary_metric));
  for (const f of data.combined.ranked) assert.ok(metadata(f.primary_metric));
});
test("format, evidence clocks, gap thresholds and confidence match DESIGN.md", () => {
  assert.equal(fmtUnit("aim.recovery_ms", 313.52, "en"), "314 ms");
  assert.equal(fmtNum("aim.hs_pct.rifle", 21.54), "21.5");
  assert.equal(fmtUnit("aim.crosshair_angle", 4.12, "zh-CN"), "4.1°");
  assert.equal(evidenceClock(44999, 45000), null);
  assert.equal(evidenceClock(73000, 45000), "1:12");
  assert.equal(evidenceClock(200000, 45000), "0:00");
  assert.deepEqual(
    [0.24, 0.25, 0.49, 0.5, 1, 1.5].map(gapCount),
    [1, 2, 2, 3, 4, 5],
  );
  assert.equal(confidence(85, 15), "high");
  assert.equal(confidence(67, 33), "medium");
  assert.equal(confidence(66, 34), "low");
  assert.equal(metricMax("aim.hs_pct", 90, 80), 100);
});
test("setup agents are explicit tokens with replay attachment metadata", () => {
  let tokens = 0;
  for (const m of data.matches)
    for (const r of renderRounds(m.tactics, "zh-CN"))
      for (const s of r.cells.setup) {
        assert.ok(Number.isFinite(s.time_ms));
        for (const seg of s.segments)
          if (typeof seg !== "string") {
            tokens++;
            assert.ok(["Red", "Blue"].includes(seg.team));
            assert.ok(seg.agent_en);
          }
      }
  assert.ok(tokens > 100);
});
