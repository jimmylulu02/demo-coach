// P6-1b: writes the list of third-party components that ship in the Windows release and their license texts.
//
//   node vrf-coach/app/scripts/third-party.mjs          rewrite docs/public/THIRD_PARTY_LIST.md + THIRD_PARTY_LICENSES.txt
//   node vrf-coach/app/scripts/third-party.mjs --check  exit 1 when the committed files differ from a fresh run
//   (exit 2: an input is missing or changed shape, e.g. no vrfkit checkout or DuckDB's bundled libraries changed,
//   a registered notice file or line is gone, or the DuckDB sweep finds a copyright line the texts do not carry)
//   --dir <folder> reads / writes the two files there; --components <file> reads another components.json (tests).
//
// Offline: reads `cargo metadata --offline --locked` (app and the pinned vrfkit checkout, both resolved for
// x86_64-pc-windows-msvc, normal dependencies only), the crates in the cargo registry, the app's node_modules
// (production dependencies only), DuckDB's bundled source archive and scripts/third-party/. The output holds no
// local path, date or machine name, so two runs on any machine with the same lock files give the same bytes.
// P6-1b-fix: notices a license asks for that sit outside a component's top-level license files (code DuckDB embeds,
// the zstd C library, regex-syntax's Unicode data, ring's embedded code) are registered in components.json and checked;
// every copyright line in the C/C++ files the DuckDB build compiles must be in the texts or reviewed there.
// P6-1c: the Windows installer's own parts (NSIS, nsis_tauri_utils, Tauri's installer script) and the WebView2 loader,
// registered in components.json installer; a different Tauri CLI or WebView2 loader fails the run until re-checked.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const TARGET = "x86_64-pc-windows-msvc";
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(app, ".."); // vrf-coach/
const data = path.join(app, "scripts/third-party");
// --dir <folder>: read / write the two files there instead of docs/public (the stale-list test uses a copy).
const dirArg = process.argv.indexOf("--dir");
const outDir = dirArg > 0 ? path.resolve(process.argv[dirArg + 1] ?? "") : path.join(repo, "docs/public");
const out = {
  list: path.join(outDir, "THIRD_PARTY_LIST.md"),
  texts: path.join(outDir, "THIRD_PARTY_LICENSES.txt"),
};
const home =
  process.env.VRF_COACH_HOME ||
  (process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? "", "vrf-coach") : path.join(homedir(), ".vrf-coach"));
const fail = (msg) => {
  console.error(`third-party: ${msg}`);
  process.exit(2);
};
// --components <file>: read another copy of components.json (the tests check that a broken record fails the run).
const compArg = process.argv.indexOf("--components");
const components = JSON.parse(readFileSync(compArg > 0 ? path.resolve(process.argv[compArg + 1] ?? "") : path.join(data, "components.json"), "utf8"));
const lock = Object.fromEntries(
  readFileSync(path.join(repo, "scripts/vrfkit.lock"), "utf8")
    .split(/\r?\n/)
    .filter((x) => /^VRFKIT_\w+=/.test(x))
    .map((x) => x.split("=")),
);

// ---------- text helpers ----------
// One spelling for every text: no BOM, LF, tabs as spaces, no trailing blanks (git diff --check stays clean).
function clean(text) {
  return (
    text
      .replace(/^﻿/, "")
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) => l.replace(/\t/g, "    ").replace(/\s+$/, ""))
      .join("\n")
      .replace(/^\n+/, "")
      .replace(/\n+$/, "") + "\n"
  );
}
const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const noMail = (s) => s.replace(/\s*<[^>]*@[^>]*>/g, "").trim();
function sourceUrl(url, fallback) {
  if (!url) return fallback;
  let u = String(url).trim().replace(/^git\+/, "").replace(/\.git$/, "").replace(/^git:\/\//, "https://");
  if (/^github:/.test(u)) u = "https://github.com/" + u.slice(7);
  if (/^[\w.-]+\/[\w.-]+$/.test(u)) u = "https://github.com/" + u;
  return u;
}
function licenseFiles(dir) {
  const files = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (!/^(licen[cs]e|copying|copyright|notice|unlicense)([-_. ].*)?$/i.test(name)) continue;
    if (/\.(rs|toml|json|html?|py|js|ts|sh)$/i.test(name)) continue;
    if (statSync(full).isDirectory()) {
      for (const inner of readdirSync(full).sort())
        if (statSync(path.join(full, inner)).isFile()) files.push({ name: `${name}/${inner}`, text: readFileSync(path.join(full, inner), "utf8") });
    } else files.push({ name, text: readFileSync(full, "utf8") });
  }
  return files;
}
const standardText = (id) => {
  const f = path.join(data, "licenses", `${id}.txt`);
  if (!existsSync(f)) fail(`no standard text for ${id} in scripts/third-party/licenses`);
  return clean(readFileSync(f, "utf8"));
};
// The first SPDX id of an expression that we hold a standard text for (MIT before Apache-2.0: shorter, same effect).
const PREFERRED = ["MIT", "Apache-2.0", "BSD-3-Clause", "BSD-2-Clause", "Zlib", "BSL-1.0", "MPL-2.0", "Unicode-3.0"];
function pickStandard(expr) {
  const ids = String(expr).split(/\s*(?:\bOR\b|\bAND\b|\/|\(|\))\s*/).filter(Boolean);
  const and = /\bAND\b/.test(expr) && !/\bOR\b|\//.test(expr);
  if (and) return ids;
  return [PREFERRED.find((id) => ids.includes(id)) ?? fail(`no standard text for "${expr}"`)];
}

// ---------- Cargo ----------
// Crate folders by "name version", from every cargo metadata the run reads (app and vrfkit).
const crateDirs = new Map();
function crateNotice(rec, where) {
  const dir = crateDirs.get(`${rec.crate} ${rec.version}`) ?? fail(`${where}: crate ${rec.crate} ${rec.version} is not in the resolved dependencies`);
  return notice({ ...rec, label: rec.label ?? `${rec.crate}/${rec.path}` }, (p) => (existsSync(path.join(dir, p)) ? readFileSync(path.join(dir, p), "utf8") : null), where);
}
// Notices a crate's license points to that are not in its top-level license files (components.json crateNotices).
const usedCrateNotices = new Set();
function cargoMetadata(dir) {
  const r = spawnSync(
    "cargo",
    ["+1.86.0", "metadata", "--format-version", "1", "--offline", "--locked", "--filter-platform", TARGET],
    { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 },
  );
  if (r.status !== 0) fail(`cargo metadata failed in ${path.basename(dir)}:\n${r.stderr}`);
  const meta = JSON.parse(r.stdout);
  for (const p of meta.packages) if (p.source) crateDirs.set(`${p.name} ${p.version}`, path.dirname(p.manifest_path));
  return meta;
}
// Normal (shipped) dependencies of `root`, without dev or build dependencies and without local path crates.
function cargoClosure(meta, root) {
  const pkgs = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const start = meta.packages.find((p) => p.name === root && !p.source)?.id ?? fail(`${root} not in cargo metadata`);
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const d of nodes.get(id).deps) if (d.dep_kinds.some((k) => k.kind === null)) stack.push(d.pkg);
  }
  return [...seen].map((id) => pkgs.get(id)).filter((p) => p.source);
}
function crateEntry(p) {
  const dir = path.dirname(p.manifest_path);
  const files = licenseFiles(dir);
  for (const rec of components.crateNotices.filter((r) => r.crate === p.name && r.version === p.version)) {
    usedCrateNotices.add(rec);
    files.push(crateNotice(rec, `${p.name} ${p.version}`));
  }
  const fallback =
    files.length === 0
      ? {
          note:
            `The published package ${p.name} ${p.version} contains no license file. Its license is ${p.license.replace(/\s*\/\s*/g, " OR ")}; ` +
            `the standard text${pickStandard(p.license).length > 1 ? "s" : ""} (${pickStandard(p.license).join(", ")}) ` +
            `${pickStandard(p.license).length > 1 ? "are" : "is"} under "Standard license texts" below.` +
            (p.authors?.length ? ` Authors named in the package: ${p.authors.map(noMail).join(", ")}.` : ""),
          standard: pickStandard(p.license),
        }
      : null;
  if (!p.license) fail(`${p.name} ${p.version} has no license expression`);
  return {
    name: p.name,
    version: p.version,
    license: p.license.replace(/\s*\/\s*/g, " OR "),
    url: sourceUrl(p.repository, `https://crates.io/crates/${p.name}/${p.version}`),
    files,
    fallback,
  };
}

// ---------- DuckDB bundled C/C++ ----------
function untar(buf) {
  const files = new Map();
  let longName = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, b) => h.subarray(a, b).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(str(124, 136).trim() || "0", 8);
    const type = String.fromCharCode(h[156] || 48);
    let name = str(0, 100);
    const prefix = str(345, 500);
    if (str(257, 263).startsWith("ustar") && prefix) name = `${prefix}/${name}`;
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = body.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      const m = body.toString("utf8").match(/\d+ path=([^\n]*)\n/);
      if (m) longName = m[1];
      continue;
    }
    if (longName) (name = longName), (longName = null);
    if (type === "0" || type === "\0") files.set(name, body);
  }
  return files;
}
function leadingComments(text) {
  const lines = clean(text).split("\n");
  const outLines = [];
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (s === "" || s.startsWith("//")) outLines.push(lines[i]);
    else if (s.startsWith("/*")) {
      for (; i < lines.length; i++) {
        outLines.push(lines[i]);
        if (lines[i].includes("*/")) break;
      }
    } else break;
  }
  return clean(outLines.join("\n"));
}
// The comment block that holds `marker`: a /* ... */ block around it, or the run of // lines it sits in.
function commentBlock(text, marker, where) {
  const lines = clean(text).split("\n");
  const at = lines.findIndex((l) => l.includes(marker));
  if (at < 0) fail(`${where}: "${marker}" not found`);
  let open = -1;
  for (let i = at; i >= 0; i--) {
    if (i < at && lines[i].includes("*/")) break;
    if (lines[i].includes("/*")) {
      open = i;
      break;
    }
  }
  if (open >= 0) {
    let close = at;
    while (close < lines.length - 1 && !lines[close].includes("*/")) close++;
    return clean(lines.slice(open, close + 1).join("\n"));
  }
  if (!lines[at].trim().startsWith("//")) fail(`${where}: "${marker}" is not inside a comment`);
  let a = at;
  let b = at;
  while (a > 0 && lines[a - 1].trim().startsWith("//")) a--;
  while (b < lines.length - 1 && lines[b + 1].trim().startsWith("//")) b++;
  return clean(lines.slice(a, b + 1).map((l) => l.replace(/^\s+/, "")).join("\n"));
}
// Compare texts without comment marks at line starts, spacing or case (a notice wraps differently in each copy).
const squash = (s) => s.replace(/^[ \t]*(?:\/\/+|\/?\*+\/?)?/gm, " ").replace(/\s+/g, " ").trim().toLowerCase();
// One registered notice (scripts/third-party/components.json): the text taken from `read(path)` as the record says
// (whole file, leading comment or the comment block holding `marker`). Every `require` line must be in it, so a
// changed or missing source fails the run instead of dropping a notice.
function notice(rec, read, where) {
  const raw = read(rec.path);
  if (raw == null) fail(`${where}: ${rec.path} is missing`);
  const text =
    rec.extract === "file" ? clean(raw) : rec.extract === "leading" ? leadingComments(raw) : rec.extract === "block" ? commentBlock(raw, rec.marker, `${where} ${rec.path}`) : fail(`${where}: unknown extract "${rec.extract}"`);
  if (!rec.require?.length) fail(`${where} ${rec.path}: no required lines registered`);
  for (const r of rec.require) if (!squash(text).includes(squash(r))) fail(`${where} ${rec.path}: required text "${r}" not found`);
  const how = rec.extract === "file" ? "" : rec.extract === "leading" ? " (leading comment)" : " (comment)";
  return { name: `${rec.label ?? rec.path}${how}`, text, fullName: true };
}
// Files the DuckDB build compiles: the manifest's sources for the base and the three extensions, and every file they
// #include that exists in the archive (resolved against the including folder, the root and the include dirs).
function compiledFiles(manifest, tar) {
  const parts = [manifest.base, ...["core_functions", "parquet", "json"].map((e) => manifest.extensions[e])];
  const inc = [...new Set(parts.flatMap((p) => p.include_dirs ?? []))];
  const has = (f) => tar.has(`duckdb/${f}`);
  const seen = new Set();
  const stack = parts.flatMap((p) => p.cpp_files ?? []).map((f) => f.replace(/^duckdb\//, ""));
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f) || !has(f)) continue;
    seen.add(f);
    for (const m of tar.get(`duckdb/${f}`).toString("utf8").matchAll(/^\s*#\s*include\s*[<"]([^>"]+)[>"]/gm)) {
      const cand = [path.posix.join(path.posix.dirname(f), m[1]), m[1], ...inc.map((d) => path.posix.join(d, m[1]))].map((c) => path.posix.normalize(c));
      const hit = cand.find(has);
      if (hit) stack.push(hit);
    }
  }
  return [...seen].sort();
}
// Copyright lines in the comments of the compiled files: each must appear in the generated texts or be listed, with
// the reason, in components.json duckdbCopyrightsReviewed. A new holder after a DuckDB upgrade fails the run.
function copyrightLines(files, tar) {
  const lines = new Map();
  for (const f of files)
    for (const c of tar.get(`duckdb/${f}`).toString("utf8").matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g))
      for (const l of c[0].split("\n")) {
        const m = l.match(/(copyright\b.*|\(c\)\s*\d.*)/i);
        if (!m) continue;
        const s = m[1].replace(/[\s*/]+$/, "").trim();
        if (s.length > 12 && !lines.has(squash(s))) lines.set(squash(s), { line: s, file: f });
      }
  return lines;
}

function duckdbEntries(meta) {
  const sys = meta.packages.find((p) => p.name === "libduckdb-sys") ?? fail("libduckdb-sys not in the app's dependencies");
  const dir = path.dirname(sys.manifest_path);
  const tar = untar(gunzipSync(readFileSync(path.join(dir, "duckdb.tar.gz"))));
  const file = (rel) => tar.get(`duckdb/${rel}`) ?? fail(`duckdb.tar.gz has no ${rel}`);
  const manifest = JSON.parse(file("manifest.json").toString("utf8"));
  const version = file("src/function/table/version/pragma_version.cpp").toString("utf8").match(/DUCKDB_VERSION "(v[\d.]+)"/)?.[1];
  // The build compiles the base sources and the core_functions, parquet and json extensions (libduckdb-sys build.rs
  // with the engine's features); every third_party folder they reference must be in components.json and vice versa.
  const used = new Set();
  const walk = (s) => {
    for (const f of [...(s.cpp_files ?? []), ...(s.include_dirs ?? [])]) {
      const m = f.match(/^third_party\/([^/]+)/);
      if (m) used.add(m[1]);
    }
  };
  walk(manifest.base);
  for (const e of ["core_functions", "parquet", "json"]) walk(manifest.extensions[e] ?? fail(`duckdb manifest lacks ${e}`));
  const listed = new Set(components.duckdb.map((c) => c.dir));
  const missing = [...used].filter((d) => !listed.has(d));
  const extra = [...listed].filter((d) => !used.has(d));
  if (missing.length || extra.length)
    fail(`DuckDB's compiled third_party folders changed: add ${missing.join(", ") || "-"}; remove ${extra.join(", ") || "-"} (scripts/third-party/components.json)`);
  if (version !== components.duckdbVersion) fail(`bundled DuckDB is ${version}, components.json says ${components.duckdbVersion}`);
  const own = {
    name: "DuckDB",
    version: version.slice(1),
    license: "MIT",
    url: "https://github.com/duckdb/duckdb",
    files: licenseFiles(dir).map((f) => ({ name: `libduckdb-sys/${f.name}`, text: f.text })),
    fallback: null,
  };
  const compiled = compiledFiles(manifest, tar);
  const isCompiled = new Set(compiled);
  const readTar = (rel) => {
    if (!isCompiled.has(rel)) fail(`${rel} is registered in components.json but this DuckDB build does not compile it`);
    return file(rel).toString("utf8");
  };
  const lib = (c) => ({
    name: c.name,
    version: `in DuckDB ${version.slice(1)}`,
    license: c.license,
    url: c.url,
    files: [
      ...(c.header ?? []).map((h) => {
        const t = leadingComments(file(h).toString("utf8"));
        if (!/copyright|licen[cs]e|permission/i.test(t)) fail(`${h}: no license comment`);
        return { name: `${h} (leading comment)`, text: t };
      }),
      ...(c.notices ?? []).map((rec) => (rec.crate ? crateNotice(rec, c.name) : notice(rec, readTar, c.name))),
      ...(c.upstream ?? []).map((u) => ({ name: `${u} (from ${c.url})`, text: readFileSync(path.join(data, "upstream", u), "utf8") })),
    ],
    fallback: c.standard || c.note ? { note: c.note ?? null, standard: c.standard ?? [] } : null,
  });
  const libs = [...components.duckdb, ...components.duckdbSrc].map(lib);
  return { own, libs, compiled, tar };
}

// ---------- npm ----------
function npmEntries() {
  const nodeModules = [path.join(app, "node_modules"), path.join(home, "app-workspace/vrf-coach/app/node_modules")].find(
    (d) => existsSync(path.join(d, "react")),
  );
  if (!nodeModules) fail("node_modules not found: run `node vrf-coach/app/scripts/run.mjs setup` first");
  const pkgLock = JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8"));
  const root = JSON.parse(readFileSync(path.join(app, "package.json"), "utf8"));
  // Production dependencies and what they need (no devDependencies, no peers): what Vite can put in the bundle.
  const seen = new Map();
  const stack = Object.keys(root.dependencies ?? {}).map((n) => [n, ""]);
  while (stack.length) {
    const [name, from] = stack.pop();
    // Node's lookup: the requiring package's own node_modules first, then each parent's, then the top level.
    let base = from;
    let key = null;
    for (;;) {
      const k = `${base ? base + "/" : ""}node_modules/${name}`;
      if (pkgLock.packages[k]) {
        key = k;
        break;
      }
      if (!base) break;
      const i = base.lastIndexOf("/node_modules/");
      base = i < 0 ? "" : base.slice(0, i);
    }
    if (!key) fail(`${name} (needed by ${from || "package.json"}) not in package-lock.json`);
    if (seen.has(key)) continue;
    const entry = pkgLock.packages[key];
    if (entry.dev) fail(`${name} is a dev package but reachable from dependencies`);
    seen.set(key, entry);
    for (const dep of Object.keys({ ...(entry.dependencies ?? {}), ...(entry.optionalDependencies ?? {}) })) stack.push([dep, key]);
  }
  return [...seen.keys()].map((key) => {
    const dir = path.join(nodeModules, key.replace(/^node_modules\//, ""));
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    if (pkg.version !== seen.get(key).version) fail(`${pkg.name}: node_modules has ${pkg.version}, lock has ${seen.get(key).version}`);
    const license = typeof pkg.license === "string" ? pkg.license : pkg.license?.type ?? fail(`${pkg.name} has no license`);
    const files = licenseFiles(dir);
    return {
      name: pkg.name,
      version: pkg.version,
      license,
      url: sourceUrl(typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url, `https://www.npmjs.com/package/${pkg.name}`),
      files,
      fallback: files.length ? null : { note: `The npm package ${pkg.name} ${pkg.version} contains no license file.`, standard: pickStandard(license) },
    };
  });
}

// ---------- vrfkit and fonts ----------
function vrfkitDir() {
  const dir = path.join(home, "src/vrfkit");
  if (!existsSync(path.join(dir, "Cargo.toml"))) fail(`no vrfkit checkout at $VRF_COACH_HOME/src/vrfkit (build the app once)`);
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).stdout.trim();
  if (head !== lock.VRFKIT_COMMIT) fail(`vrfkit checkout is ${head}, scripts/vrfkit.lock pins ${lock.VRFKIT_COMMIT}`);
  return dir;
}
function fontEntries() {
  const pkgLock = JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8"));
  return components.fonts.map((f) => ({
    name: f.name,
    version: `Fontsource ${pkgLock.packages[`node_modules/${f.versionFrom}`]?.version ?? fail(`${f.versionFrom} not in package-lock.json`)}`,
    license: f.license,
    url: f.url,
    files: [{ name: f.file.replace(/^app\//, "vrf-coach/app/"), text: readFileSync(path.join(repo, f.file), "utf8") }],
    fallback: null,
  }));
}

// ---------- the Windows installer (P6-1c) ----------
// What the NSIS installer adds besides the app's files: NSIS itself, the nsis_tauri_utils plug-in and Tauri's installer
// script, all downloaded by the Tauri bundler at versions the CLI fixes, and Microsoft's WebView2 loader that a crate
// links into the app. Texts come from scripts/third-party/upstream/ (registered, with required lines).
function installerEntries() {
  const spec = components.installer ?? fail("components.json has no installer section");
  const pkgLock = JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8"));
  const cli = pkgLock.packages["node_modules/@tauri-apps/cli"]?.version ?? fail("@tauri-apps/cli not in package-lock.json");
  if (cli !== spec.tauriCli)
    fail(`the Tauri CLI is ${cli}, components.json installer was checked against ${spec.tauriCli}: check what its bundler puts in the installer (NSIS, nsis_tauri_utils, the installer script) and update the entries`);
  const upstream = (p) => (existsSync(path.join(data, "upstream", p)) ? readFileSync(path.join(data, "upstream", p), "utf8") : null);
  return spec.entries.map((e) => {
    const files = e.notices.map((rec) => notice({ ...rec, path: rec.file, extract: "file" }, upstream, e.name));
    for (const c of e.alsoUses ?? []) {
      const dir = crateDirs.get(`${c.crate} ${c.version}`) ?? fail(`${e.name}: crate ${c.crate} ${c.version} is not in the resolved dependencies`);
      files.push(...licenseFiles(dir));
    }
    if (e.check) {
      const dir = crateDirs.get(`${e.check.crate} ${e.check.version}`) ?? fail(`${e.name}: crate ${e.check.crate} ${e.check.version} is not in the resolved dependencies`);
      const file = path.join(dir, e.check.path);
      if (!existsSync(file)) fail(`${e.name}: ${e.check.crate} ${e.check.version} has no ${e.check.path}`);
      const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
      if (sha !== e.check.sha256) fail(`${e.name}: ${e.check.crate}/${e.check.path} changed (sha256 ${sha}): check which SDK version it comes from and its license`);
    }
    if (e.note) files.push({ name: "note", text: e.note, fullName: true });
    return { name: e.name, version: e.version, license: e.license, url: e.url, files, fallback: null };
  });
}

// ---------- build ----------
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0);
function generate() {
  const appMeta = cargoMetadata(path.join(app, "src-tauri"));
  const vdir = vrfkitDir();
  const vMeta = cargoMetadata(vdir);
  const vrfkitPkg = vMeta.packages.find((p) => p.name === "vrfkit" && !p.source) ?? fail("vrfkit package not found");
  const duck = duckdbEntries(appMeta);
  const sections = [
    {
      title: "Rust crates in the app (Windows x64 release build)",
      intro:
        "Normal dependencies of the app and its analysis engine, resolved for x86_64-pc-windows-msvc from `vrf-coach/app/src-tauri/Cargo.lock` (no development or build-only crates). Compile-time crates such as procedural macros are listed too.",
      items: cargoClosure(appMeta, "demo-coach").map(crateEntry).sort(byName),
    },
    {
      title: "DuckDB and the C/C++ libraries compiled into it",
      intro:
        "The engine builds DuckDB from the source bundled in the `libduckdb-sys` crate, with its core functions, Parquet and JSON extensions. DuckDB includes these libraries, and code from other projects inside its own `src` folder (the entries that say \"in DuckDB src\"). The generator checks every copyright line in the C/C++ files this build compiles against the license texts.",
      items: [duck.own, ...[...duck.libs].sort(byName)],
    },
    {
      title: `vrfkit ${lock.VRFKIT_VERSION} (replay reader, shipped as a separate program) and the Rust crates in it`,
      intro: `vrfkit is built unchanged from ${lock.VRFKIT_REPO} at the commit pinned in \`vrf-coach/scripts/vrfkit.lock\`; dependencies resolved for x86_64-pc-windows-msvc from its own Cargo.lock.`,
      items: [
        {
          name: "vrfkit",
          version: lock.VRFKIT_VERSION.replace(/^v/, ""),
          license: vrfkitPkg.license,
          url: lock.VRFKIT_REPO,
          files: ["LICENSE", "NOTICE.md"].map((n) => ({ name: `vrfkit/${n}`, text: readFileSync(path.join(vdir, n), "utf8") })),
          fallback: null,
        },
        ...components.vrfkitExtra.map((x) => ({
          name: x.name,
          version: x.version,
          license: x.license,
          url: x.url,
          files: x.notices.map((rec) => crateNotice(rec, x.name)),
          fallback: null,
        })),
        ...cargoClosure(vMeta, "vrfkit").map(crateEntry).sort(byName),
      ],
    },
    {
      title: "JavaScript packages in the app's interface",
      intro: "Production dependencies in `vrf-coach/app/package.json` and the packages they need (from `package-lock.json`); build and test tools are not shipped and not listed.",
      items: npmEntries().sort(byName),
    },
    { title: "Fonts", intro: "", items: fontEntries() },
    {
      title: "Windows installer and Microsoft libraries",
      intro:
        "The installer is built by the Tauri bundler with NSIS and Tauri's NSIS plug-in and script; the app links Microsoft's WebView2 loader. The Microsoft C/C++ runtime is linked statically under the Visual Studio license, which asks for no notice, and the Universal C Runtime is part of Windows. The WebView2 Runtime is not included: when it is missing, the installer downloads Microsoft's installer for it.",
      items: installerEntries(),
    },
  ];

  // texts: one block per distinct text, in order of first use
  const blocks = new Map(); // text -> {names:Set, files:Set, order}
  const standards = new Set();
  const add = (text, file, who) => {
    const t = clean(text);
    if (!blocks.has(t)) blocks.set(t, { users: [], files: new Set(), order: blocks.size });
    const b = blocks.get(t);
    if (!b.users.includes(who)) b.users.push(who);
    b.files.add(file);
  };
  for (const s of sections)
    for (const it of s.items) {
      const who = `${it.name} ${it.version}`;
      for (const f of it.files)
        add(f.text, f.fullName ? f.name : path.basename(f.name.replace(/ \(.*$/, "")) + (f.name.includes(" (") ? f.name.slice(f.name.indexOf(" (")) : ""), who);
      if (it.fallback) {
        if (it.fallback.note) add(it.fallback.note, "note", who);
        for (const id of it.fallback.standard) standards.add(id);
        it.standardRef = it.fallback.standard;
      }
    }

  const counts = new Map();
  let total = 0;
  for (const s of sections)
    for (const it of s.items) {
      counts.set(it.license, (counts.get(it.license) ?? 0) + 1);
      total++;
    }
  const L = [];
  L.push("# Third-party components — Demo Coach for Valorant", "");
  L.push("<!-- Generated by vrf-coach/app/scripts/third-party.mjs. Do not edit by hand: run the script. -->", "");
  L.push(
    `Open-source components in the Windows release of Demo Coach for Valorant: ${total} entries. The full license texts and the copyright and NOTICE texts their licenses ask to keep are in \`THIRD_PARTY_LICENSES.txt\`, which is also installed with the app. Agent portraits and minimaps are Riot Games assets, not open-source software, and are not listed here (see the disclaimer).`,
    "",
  );
  for (const s of sections) {
    L.push(`## ${s.title} (${s.items.length})`, "");
    if (s.intro) L.push(s.intro, "");
    L.push("| Component | Version | License | Source |", "|---|---|---|---|");
    for (const it of s.items) L.push(`| ${cell(it.name)} | ${cell(it.version)} | ${cell(it.license)} | ${cell(it.url)} |`);
    L.push("");
  }
  L.push("## Licenses by count", "", "| License | Entries |", "|---|---|");
  for (const [lic, n] of [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) L.push(`| ${cell(lic)} | ${n} |`);
  const list = L.join("\n").replace(/\n+$/, "") + "\n";

  const RULE = "=".repeat(80);
  const T = [];
  T.push("Third-party license texts — Demo Coach for Valorant", "");
  T.push("Generated by vrf-coach/app/scripts/third-party.mjs. Do not edit by hand.");
  T.push("The components are listed in THIRD_PARTY_LIST.md. Each text below appears once, followed by the");
  T.push("components it comes from. Where a component ships no license file of its own, its entry points to");
  T.push('the standard text of its license under "Standard license texts" at the end.', "");
  let n = 0;
  for (const [text, b] of [...blocks].sort((a, b) => a[1].order - b[1].order)) {
    n++;
    T.push(RULE, `[${n}] ${[...b.files].join("; ")}`, `From: ${b.users.join(", ")}`, RULE, "", text);
  }
  T.push(RULE, "Standard license texts", RULE, "");
  const refs = new Map();
  for (const s of sections) for (const it of s.items) for (const id of it.standardRef ?? []) refs.set(id, [...(refs.get(id) ?? []), `${it.name} ${it.version}`]);
  for (const id of [...standards].sort()) {
    T.push("-".repeat(80), `Standard text: ${id}`, `For: ${refs.get(id).join(", ")}`, "-".repeat(80), "", standardText(id));
  }
  const texts = clean(T.join("\n"));

  for (const rec of components.crateNotices)
    if (!usedCrateNotices.has(rec)) fail(`crateNotices: ${rec.crate} ${rec.version} is not in the shipped dependencies any more`);
  // Sweep: every copyright line in the C/C++ files DuckDB compiles is in the texts or reviewed by hand.
  const reviewed = new Map(Object.entries(components.duckdbCopyrightsReviewed).filter(([k]) => k !== "_about").map(([k, v]) => [squash(k), v]));
  const inTexts = squash(texts);
  const found = copyrightLines(duck.compiled, duck.tar);
  const unseen = [...found].filter(([k]) => !inTexts.includes(k) && !reviewed.has(k));
  if (unseen.length)
    fail(`copyright lines in DuckDB's compiled sources that the texts do not carry (add a notice or review them in components.json duckdbCopyrightsReviewed):\n${unseen.map(([, v]) => `  ${v.line}  (${v.file})`).join("\n")}`);
  const stale = [...reviewed.keys()].filter((k) => inTexts.includes(k) || !found.has(k));
  if (stale.length) fail(`duckdbCopyrightsReviewed lists lines that are now in the texts or no longer in the sources: ${stale.join(" | ")}`);
  return { list, texts, total, counts, swept: duck.compiled.length };
}

const result = generate();
const norm = (s) => s.replace(/\r\n/g, "\n");
if (process.argv.includes("--check")) {
  const stale = [];
  for (const [k, f] of Object.entries(out)) if (!existsSync(f) || norm(readFileSync(f, "utf8")) !== result[k]) stale.push(path.basename(f));
  if (stale.length) {
    console.error(`third-party: stale ${stale.join(", ")}; run node vrf-coach/app/scripts/third-party.mjs`);
    process.exit(1);
  }
  console.log(`third-party: up to date (${result.total} entries; ${result.swept} DuckDB source files swept)`);
} else {
  writeFileSync(out.list, result.list);
  writeFileSync(out.texts, result.texts);
  console.log(`third-party: wrote ${result.total} entries (${result.swept} DuckDB source files swept)`);
  for (const [lic, n] of [...result.counts].sort((a, b) => b[1] - a[1])) console.log(`  ${n}\t${lic}`);
}
