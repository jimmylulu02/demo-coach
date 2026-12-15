// The places that carry the app version (P6-1d-prep): one list, read by the release gate (check-release-config.mjs)
// and rewritten by set-version.mjs, so the two cannot drift. A place is one string value in one file; rewriting
// replaces only the characters of that value, so every other byte of the file stays as it is.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isSemver } from "./release-config.mjs";

/** The string literal at `keys` in a JSON text: [start, end) of its characters without the quotes, or undefined. */
export function jsonStringSpan(text, keys) {
  let i = 0;
  let found;
  const fail = (what) => {
    throw Error(`JSON: ${what} at offset ${i}`);
  };
  const ws = () => {
    while (i < text.length && " \t\r\n".includes(text[i])) i++;
  };
  const string = () => {
    if (text[i] !== '"') fail("expected a string");
    const start = ++i;
    while (text[i] !== '"') {
      if (i >= text.length) fail("unterminated string");
      i += text[i] === "\\" ? 2 : 1;
    }
    return [start, i++];
  };
  const same = (a, b) => a.length === b.length && a.every((k, n) => k === b[n]);
  const value = (at) => {
    ws();
    const c = text[i];
    if (c === "{" || c === "[") {
      const close = c === "{" ? "}" : "]";
      i++;
      ws();
      if (text[i] === close) return void i++;
      for (let n = 0; ; n++) {
        ws();
        let key = n;
        if (c === "{") {
          const [s, e] = string();
          key = JSON.parse(`"${text.slice(s, e)}"`);
          ws();
          if (text[i++] !== ":") fail("expected ':'");
        }
        value([...at, key]);
        ws();
        if (text[i] === ",") i++;
        else if (text[i++] === close) return;
        else fail(`expected ',' or '${close}'`);
      }
    }
    if (c === '"') {
      const span = string();
      if (same(at, keys)) found = span;
      return;
    }
    const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
    if (!m) fail("unexpected character");
    i += m[0].length;
  };
  value([]);
  ws();
  if (i !== text.length) fail("trailing characters");
  return found;
}

/** The first capture group of `re` (which needs the `d` flag) in `text`: [start, end), or undefined. */
const groupSpan = (re) => (text) => re.exec(text)?.indices?.[1];
const json = (...keys) => (text) => jsonStringSpan(text, keys);
/**
 * `version = "…"` of a Cargo.toml's `[package]` table: [start, end), or undefined. Only inside that table (up to the
 * next table header), so a package without a version never yields a dependency's `version` (P6-1d-prep review 1). A
 * `[package]` table with a multi-line string counts as having none: a line of that string could look like the field.
 */
export function cargoPackageSpan(text) {
  const head = /^\[package\][ \t]*(?:#[^\r\n]*)?\r?$/m.exec(text);
  if (!head) return undefined;
  const from = head.index + head[0].length;
  const next = /^[ \t]*\[/m.exec(text.slice(from));
  const table = text.slice(from, next ? from + next.index : text.length);
  if (/"""|'''/.test(table)) return undefined;
  const m = /^version[ \t]*=[ \t]*"([^"\r\n]+)"/dm.exec(table);
  return m ? [from + m.indices[1][0], from + m.indices[1][1]] : undefined;
}
const cargoPackage = cargoPackageSpan;
const lockPackage = (name) => groupSpan(new RegExp(`\\[\\[package\\]\\]\\r?\\nname = "${name}"\\r?\\nversion = "([^"]+)"`, "d"));

/** Every place of the app version, by the name the release gate reports. */
export const VERSION_PLACES = [
  { name: "tauri.conf.json", file: "app/src-tauri/tauri.conf.json", span: json("version") },
  { name: "app/package.json", file: "app/package.json", span: json("version") },
  { name: "app/package-lock.json", file: "app/package-lock.json", span: json("version") },
  { name: 'app/package-lock.json packages[""]', file: "app/package-lock.json", span: json("packages", "", "version") },
  { name: "app/src-tauri/Cargo.toml", file: "app/src-tauri/Cargo.toml", span: cargoPackage },
  { name: "engine/Cargo.toml", file: "engine/Cargo.toml", span: cargoPackage },
  { name: "app/src-tauri/Cargo.lock demo-coach", file: "app/src-tauri/Cargo.lock", span: lockPackage("demo-coach") },
  { name: "app/src-tauri/Cargo.lock demo-coach-engine", file: "app/src-tauri/Cargo.lock", span: lockPackage("demo-coach-engine") },
  { name: "engine/Cargo.lock demo-coach-engine", file: "engine/Cargo.lock", span: lockPackage("demo-coach-engine") },
];

/** The version at each place of a copy of vrf-coach/ (`root`); undefined where the field is missing. */
export function readVersions(root) {
  const texts = new Map();
  const text = (file) => texts.get(file) ?? texts.set(file, readFileSync(path.join(root, file), "utf8")).get(file);
  return Object.fromEntries(
    VERSION_PLACES.map((p) => {
      const t = text(p.file);
      const s = p.span(t);
      return [p.name, s ? t.slice(s[0], s[1]) : undefined];
    }),
  );
}

/**
 * Replaces whole files without leaving a half-written one (P6-1d-prep review 2): every new text goes to a temporary
 * file beside its target and is read back first; only then are the targets swapped in by rename, and when a rename
 * fails the files already swapped get their old text back (again by temporary file and rename). `io` is for tests.
 */
export function replaceFiles(root, texts, io = { writeFileSync, renameSync, readFileSync }) {
  const temps = new Map();
  const tempOf = (target) => path.join(path.dirname(target), `.${path.basename(target)}.set-version-${process.pid}.tmp`);
  const stage = (target, text) => {
    const temp = tempOf(target);
    io.writeFileSync(temp, text, { flag: "wx" });
    if (io.readFileSync(temp, "utf8") !== text) throw Error(`${temp}: the text read back differs from the text written`);
    return temp;
  };
  const originals = new Map();
  try {
    for (const [file, text] of texts) {
      const target = path.join(root, file);
      originals.set(file, readFileSync(target, "utf8"));
      temps.set(file, tempOf(target));
      stage(target, text);
    }
  } catch (error) {
    for (const temp of temps.values()) rmSync(temp, { force: true });
    throw Error(`nothing was changed: ${error.message}`);
  }
  const swapped = [];
  try {
    for (const [file, temp] of temps) {
      io.renameSync(temp, path.join(root, file));
      swapped.push(file);
    }
  } catch (error) {
    const lost = [];
    for (const file of swapped) {
      const target = path.join(root, file);
      try {
        rmSync(tempOf(target), { force: true });
        io.renameSync(stage(target, originals.get(file)), target);
      } catch {
        lost.push(file);
      }
    }
    for (const [file, temp] of temps) if (!swapped.includes(file)) rmSync(temp, { force: true });
    throw Error(
      lost.length
        ? `${error.message}; could not restore ${lost.join(", ")}: restore them from git (git checkout -- <file>)`
        : `nothing was changed (the files already replaced were restored): ${error.message}`,
    );
  }
}

/**
 * Sets every place to `version` (strict SemVer). Checks everything before writing: a missing field writes nothing.
 * Returns the files it changed.
 */
export function writeVersion(root, version, io) {
  if (!isSemver(version)) throw Error(`${JSON.stringify(version)} is not a strict SemVer version (x.y.z or x.y.z-pre, no build metadata)`);
  const texts = new Map();
  const missing = [];
  for (const p of VERSION_PLACES) {
    const t = texts.get(p.file) ?? readFileSync(path.join(root, p.file), "utf8");
    const s = p.span(t);
    if (!s) missing.push(`${p.name} (${p.file})`);
    else texts.set(p.file, t.slice(0, s[0]) + version + t.slice(s[1]));
    if (!texts.has(p.file)) texts.set(p.file, t);
  }
  if (missing.length) throw Error(`no version field in:\n- ${missing.join("\n- ")}`);
  const changes = new Map([...texts].filter(([file, t]) => readFileSync(path.join(root, file), "utf8") !== t));
  replaceFiles(root, changes, io);
  const changed = [...changes.keys()];
  const after = readVersions(root);
  const wrong = Object.entries(after).filter(([, v]) => v !== version);
  if (wrong.length) throw Error(`after writing, these places are not ${version}: ${JSON.stringify(Object.fromEntries(wrong))}`);
  return changed;
}
