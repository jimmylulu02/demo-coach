// P6-1d-prep: set-version.mjs rewrites the nine version places of version-files.mjs (the list the release gate reads),
// changing nothing else; --check only reports. Tests run on a temporary copy of the files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(root, "app/scripts/set-version.mjs");
const V = await import(String(new URL("../scripts/version-files.mjs", import.meta.url)));
const FILES: string[] = [...new Set<string>(V.VERSION_PLACES.map((p: { file: string }) => p.file))];
const current: string = JSON.parse(readFileSync(path.join(root, "app/src-tauri/tauri.conf.json"), "utf8")).version;

function copy() {
  const dir = mkdtempSync(path.join(tmpdir(), "set-version-"));
  for (const f of FILES) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    copyFileSync(path.join(root, f), path.join(dir, f));
  }
  return dir;
}
const run = (dir: string, ...args: string[]) =>
  spawnSync(process.execPath, [script, ...args, "--root", dir], { encoding: "utf8" });
const snapshot = (dir: string) => Object.fromEntries(FILES.map((f) => [f, readFileSync(path.join(dir, f))]));

test("the version places are the files the release gate reads, nine of them, all present today", () => {
  assert.equal(V.VERSION_PLACES.length, 9);
  assert.deepEqual(FILES, [
    "app/src-tauri/tauri.conf.json", "app/package.json", "app/package-lock.json", "app/src-tauri/Cargo.toml",
    "engine/Cargo.toml", "app/src-tauri/Cargo.lock", "engine/Cargo.lock",
  ]);
  // the gate imports the same list: no second copy of the places in check-release-config.mjs
  const gate = readFileSync(path.join(root, "app/scripts/check-release-config.mjs"), "utf8");
  assert.match(gate, /import \{ readVersions \} from "\.\/version-files\.mjs"/);
  assert.doesNotMatch(gate, /Cargo\.lock|package-lock/);
  assert.deepEqual(new Set(Object.values(V.readVersions(root))), new Set([current]));
});

test("round trip 1.0.0 → 1.0.0-rc.1 → 1.0.0 leaves the files byte-identical; only the version values change", () => {
  const dir = copy();
  try {
    assert.equal(run(dir, "1.0.0").status, 0);
    const before = snapshot(dir);
    const rc = run(dir, "1.0.0-rc.1");
    assert.equal(rc.status, 0, rc.stdout + rc.stderr);
    assert.deepEqual(new Set(Object.values(V.readVersions(dir))), new Set(["1.0.0-rc.1"]));
    // every file changed, and nothing but the version strings: JSON equal after swapping them back
    for (const f of FILES) assert.notDeepEqual(readFileSync(path.join(dir, f)), before[f], f);
    for (const f of ["app/package.json", "app/package-lock.json", "app/src-tauri/tauri.conf.json"]) {
      const a = JSON.parse(before[f].toString("utf8"));
      const b = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      assert.equal(b.version, "1.0.0-rc.1", f);
      b.version = "1.0.0";
      if (f === "app/package-lock.json") {
        assert.equal(b.packages[""].version, "1.0.0-rc.1");
        b.packages[""].version = "1.0.0";
      }
      assert.deepEqual(b, a, f);
    }
    for (const f of ["app/src-tauri/Cargo.toml", "engine/Cargo.toml", "app/src-tauri/Cargo.lock", "engine/Cargo.lock"]) {
      const a = before[f].toString("utf8").split("\n");
      const b = readFileSync(path.join(dir, f), "utf8").split("\n");
      assert.equal(a.length, b.length, f);
      const diff = a.flatMap((line, i) => (line === b[i] ? [] : [[line, b[i]]]));
      assert.ok(diff.length >= 1 && diff.length <= 2, `${f}: ${JSON.stringify(diff)}`);
      for (const [x, y] of diff) assert.equal(y, x.replace('"1.0.0"', '"1.0.0-rc.1"'), f);
    }
    const check = run(dir, "--check", "1.0.0-rc.1");
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.equal(check.stdout.split("\n").filter((l) => l.startsWith("1.0.0-rc.1 ")).length, 9);
    assert.equal(run(dir, "--check", "1.0.0").status, 1, "--check with another version fails");
    assert.equal(run(dir, "1.0.0").status, 0);
    assert.deepEqual(snapshot(dir), before, "back to 1.0.0: byte-identical");
    // --check changes nothing
    assert.equal(run(dir, "--check").status, 0);
    assert.deepEqual(snapshot(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a non-SemVer argument is refused and nothing is written; bad options are usage errors", () => {
  const dir = copy();
  try {
    const before = snapshot(dir);
    for (const bad of ["1.0", "v1.0.0", "01.0.0", "1.0.0+build.1", "1.0.0-", "1.0.0-rc..1", "1.0.0-01", "latest", ""]) {
      const r = run(dir, bad);
      assert.equal(r.status, 2, `${JSON.stringify(bad)}: ${r.stdout}${r.stderr}`);
    }
    for (const args of [[], ["1.0.0", "1.0.1"], ["--check", "--check"], ["--verbose"], ["--check", "1.0"]])
      assert.equal(run(dir, ...args).status, 2, args.join(" "));
    assert.throws(() => V.writeVersion(dir, "1.0"), /not a strict SemVer version/);
    assert.deepEqual(snapshot(dir), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file whose version field is missing is an error, and no file is written", () => {
  for (const [file, edit] of [
    ["app/package.json", (t: string) => t.replace(/\n {2}"version": "[^"]+",/, "")],
    ["app/package-lock.json", (t: string) => t.replace(/("": \{\n\s+"name": "demo-coach",)\n\s+"version": "[^"]+",/, "$1")],
    ["engine/Cargo.toml", (t: string) => t.replace(/^version = "[^"]+"\n/m, "")],
    ["app/src-tauri/Cargo.lock", (t: string) => t.replace(/(name = "demo-coach-engine"\n)version = "[^"]+"\n/, "$1")],
  ] as [string, (t: string) => string][]) {
    const dir = copy();
    try {
      const original = readFileSync(path.join(dir, file), "utf8");
      const edited = edit(original);
      assert.notEqual(edited, original, `the test edit applies to ${file}`);
      writeFileSync(path.join(dir, file), edited);
      const before = snapshot(dir);
      const r = run(dir, "1.0.0-rc.9");
      assert.equal(r.status, 1, `${file}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /no version field in/);
      assert.ok(r.stderr.includes(file), r.stderr);
      assert.deepEqual(snapshot(dir), before, `${file}: nothing written`);
      const check = run(dir, "--check");
      assert.equal(check.status, 1, `${file}: --check fails`);
      assert.match(check.stdout, /\(missing\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("the JSON reader finds the string at a path and ignores look-alikes elsewhere", () => {
  const text = '{"a": {"version": "x"}, "packages": {"": {"version": "1.2.3"}, "node_modules/v": {"version": "9"}}, "version": "1.2.3", "n": [1, -2.5e3, true, null, "s\\"q"]}';
  const at = (...k: string[]) => {
    const s = V.jsonStringSpan(text, k);
    return s && text.slice(s[0], s[1]);
  };
  assert.equal(at("version"), "1.2.3");
  assert.equal(at("packages", "", "version"), "1.2.3");
  assert.equal(at("a", "version"), "x");
  assert.equal(at("missing"), undefined);
  assert.throws(() => V.jsonStringSpan('{"version": "1.0.0"', ["version"]), /JSON/);
});

// P6-1d-prep review 1 (Sol): a [package] table without a version never yields a dependency's version.
test("Cargo.toml: only the [package] table's version counts, never a dependency's", () => {
  const toml = (pkg: string) => `[package]\nname = "x"\n${pkg}edition = "2021"\n\n[dependencies.serde]\nversion = "1.0.200"\nfeatures = ["derive"]\n`;
  const withVersion = toml('version = "1.2.3"\n');
  const s = V.cargoPackageSpan(withVersion);
  assert.equal(withVersion.slice(s[0], s[1]), "1.2.3");
  assert.equal(V.cargoPackageSpan(toml("")), undefined, "no package version: not the serde table's");
  const crlf = withVersion.replace(/\n/g, "\r\n");
  const c = V.cargoPackageSpan(crlf);
  assert.equal(crlf.slice(c[0], c[1]), "1.2.3");
  const commented = withVersion.replace("[package]\n", "[package] # the app\n");
  const k = V.cargoPackageSpan(commented);
  assert.equal(commented.slice(k[0], k[1]), "1.2.3");
  assert.equal(V.cargoPackageSpan('[dependencies]\nversion = "1"\n'), undefined, "no [package] table");
  // a multi-line string could hold a line that looks like the field: refused, not guessed
  for (const q of ['"""', "'''"])
    assert.equal(V.cargoPackageSpan(toml(`description = ${q}\nversion = "9.9.9"\n${q}\nversion = "1.2.3"\n`)), undefined, q);

  const dir = copy();
  try {
    const file = "engine/Cargo.toml";
    const original = readFileSync(path.join(dir, file), "utf8");
    const edited = original
      .replace(/^version = "[^"]+"\n/m, "")
      .replace(/^serde = \{ version = "1", features = \["derive"\] \}\n/m, "")
      .concat('\n[dependencies.serde]\nversion = "1"\nfeatures = ["derive"]\n');
    assert.notEqual(edited, original);
    writeFileSync(path.join(dir, file), edited);
    const before = snapshot(dir);
    const r = run(dir, "1.0.0");
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /no version field in[\s\S]*engine\/Cargo\.toml/);
    assert.deepEqual(snapshot(dir), before, "nothing written; the serde version is untouched");
    assert.equal(V.readVersions(dir)["engine/Cargo.toml"], undefined, "the gate reads it as missing too");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P6-1d-prep review 2 (Sol): a failure part-way leaves every file as it was and no temporary file behind.
const temps = (dir: string) =>
  FILES.flatMap((f) => readdirSync(path.dirname(path.join(dir, f))).filter((n) => n.includes(".set-version-")));
test("a write that fails part-way changes no file and leaves no temporary file", () => {
  const dir = copy();
  try {
    const before = snapshot(dir);
    let writes = 0;
    const io = {
      readFileSync,
      renameSync,
      writeFileSync: (file: string, text: string, opts: object) => {
        if (++writes === 3) {
          writeFileSync(file, text.slice(0, 10), opts); // a truncated temporary file, as on a full disk
          throw Object.assign(Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
        return writeFileSync(file, text, opts);
      },
    };
    assert.throws(() => V.writeVersion(dir, "1.0.0-rc.7", io), /nothing was changed: ENOSPC/);
    assert.deepEqual(snapshot(dir), before);
    assert.deepEqual(temps(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a rename that fails part-way restores the files already replaced", () => {
  const dir = copy();
  try {
    const before = snapshot(dir);
    let renames = 0;
    const io = {
      readFileSync,
      writeFileSync,
      renameSync: (from: string, to: string) => {
        if (++renames === 3) throw Object.assign(Error("EPERM: operation not permitted"), { code: "EPERM" });
        return renameSync(from, to);
      },
    };
    assert.throws(() => V.writeVersion(dir, "1.0.0-rc.7", io), /files already replaced were restored/);
    assert.deepEqual(snapshot(dir), before);
    assert.deepEqual(temps(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
