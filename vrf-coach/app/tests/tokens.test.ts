// UI-R2: the colour tokens are defined once per theme block (dark default, light by OS, light chosen, dark chosen);
// every block sets the same colour names exactly once, so a theme can never fall back to the other theme's value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync("../design/tokens.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const block = (start: string) => {
  const i = css.indexOf(start);
  assert.ok(i >= 0, `block ${start}`);
  let depth = 0;
  for (let j = css.indexOf("{", i); j < css.length; j++) {
    if (css[j] === "{") depth++;
    if (css[j] === "}" && --depth === 0) return css.slice(i, j);
  }
  throw Error(`unclosed ${start}`);
};
const names = (body: string) => [...body.matchAll(/(--dc-[a-z0-9-]+)\s*:/g)].map((m) => m[1]);
const colours = (body: string) =>
  names(body).filter((n) => !/^--dc-(font|text-(xs|sm|md|base|lg|xl|2xl|3xl|page|report|hero)$|leading|weight|tracking|space|radius|chamfer|border|sidebar|content|report-side|row-h|window|ease|dur)/.test(n));

test("tokens.css: every theme block sets the same colour tokens once", () => {
  const root = colours(block(":root {"));
  const blocks = {
    "light (OS)": names(block(':root:not([data-theme="dark"])')),
    "light (chosen)": names(block(':root[data-theme="light"]')),
    "dark (chosen)": names(block(':root[data-theme="dark"]')),
  };
  assert.ok(root.includes("--dc-focus-inset") && root.includes("--dc-problem-text"), "direction B tokens are in the default block");
  for (const [label, list] of Object.entries(blocks)) {
    assert.deepEqual(list.filter((n, i) => list.indexOf(n) !== i), [], `${label}: no token set twice`);
    assert.deepEqual([...list].sort(), [...root].sort(), `${label}: same colour tokens as the default (dark) block`);
  }
});

// Neon review of UI-R2 (fix round 1): the default block itself sets nothing twice, and the two dark blocks (default,
// chosen) and the two light blocks (OS, chosen) give every colour token the same value, so the theme the player sees
// never depends on how it was reached.
const values = (body: string) =>
  new Map([...body.matchAll(/(--dc-[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1], m[2].replace(/\s+/g, " ").trim()]));
const colourPairs = (body: string) => {
  const map = values(body);
  return colours(body).map((n) => `${n}: ${map.get(n)}`).sort();
};

test("tokens.css: no token is set twice inside the default :root block", () => {
  const all = names(block(":root {"));
  assert.ok(all.length > 50, "default block parsed");
  assert.deepEqual(all.filter((n, i) => all.indexOf(n) !== i), [], ":root: no token set twice");
});

test("tokens.css: dark default = dark chosen and light by OS = light chosen, name for name and value for value", () => {
  assert.deepEqual(colourPairs(block(':root[data-theme="dark"]')), colourPairs(block(":root {")), "dark (chosen) = dark (default)");
  assert.deepEqual(
    colourPairs(block(':root[data-theme="light"]')),
    colourPairs(block(':root:not([data-theme="dark"])')),
    "light (chosen) = light (OS)",
  );
});
