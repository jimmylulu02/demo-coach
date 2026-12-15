// P5-3 (P5-2 proposal 5): UI strings have one source, i18n/ui.*.json. A second ui.*.json that overlays it
// (app/src/locales did, so P5-2 edits to i18n/ui.*.json error.* never showed) must not come back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resources } from "../src/i18n";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const I18N = path.resolve(APP, "../i18n");
const LANGS = ["en", "zh-CN"] as const;

function uiFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "target") continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) uiFiles(p, out);
    else if (/^ui\.(en|zh-CN)\.json$/.test(name)) out.push(p);
  }
  return out;
}

type Leaves = Map<string, string>;
function leaves(node: unknown, prefix = "", out: Leaves = new Map()): Leaves {
  if (node && typeof node === "object" && !Array.isArray(node))
    for (const [k, v] of Object.entries(node)) leaves(v, prefix ? `${prefix}.${k}` : k, out);
  else out.set(prefix, String(node));
  return out;
}

// The check itself, kept separate so it can be shown to fail on a made-up overlay.
function conflicts(sources: Record<string, unknown>): string[] {
  const seen = new Map<string, { file: string; text: string }>();
  const bad: string[] = [];
  for (const [file, json] of Object.entries(sources))
    for (const [key, text] of leaves(json)) {
      const first = seen.get(key);
      if (first && first.text !== text) bad.push(`${key}: ${first.file} ≠ ${file}`);
      if (!first) seen.set(key, { file, text });
    }
  return bad;
}

test("P5-3: the duplicate-key check catches the same key with different text in two UI files", () => {
  const bad = conflicts({
    "i18n/ui.en.json": { settings: { model_help: "Leave empty for the default model." } },
    "app/src/locales/ui.en.json": { settings: { model_help: "Enter the exact model ID." } },
  });
  assert.deepEqual(bad, ["settings.model_help: i18n/ui.en.json ≠ app/src/locales/ui.en.json"]);
});

test("P5-3: no UI key is defined twice with different text across the app's ui.*.json files", () => {
  for (const lang of LANGS) {
    const files = [...uiFiles(path.join(APP, "src")), ...uiFiles(I18N)].filter((f) => f.endsWith(`ui.${lang}.json`));
    const sources = Object.fromEntries(files.map((f) => [path.relative(APP, f), JSON.parse(readFileSync(f, "utf8"))]));
    assert.deepEqual(conflicts(sources), [], lang);
  }
});

test("P5-3: i18n/ui.*.json is the only ui source, loaded as it is (no overlay in i18n.ts)", () => {
  for (const lang of LANGS) {
    assert.deepEqual(uiFiles(path.join(APP, "src")), [], "no ui.*.json under app/src");
    const file = JSON.parse(readFileSync(path.join(I18N, `ui.${lang}.json`), "utf8"));
    assert.deepEqual(resources[lang].ui, file, lang);
  }
  const src = readFileSync(path.join(APP, "src/i18n.ts"), "utf8");
  assert.doesNotMatch(src, /locales\//);
});
