// P6-1b: the third-party list and license texts are generated (scripts/third-party.mjs), the committed copies are
// current, a stale copy is caught, and the license files ship in the installer; the project's own license metadata.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const json = (file: string) => JSON.parse(read(file));
const script = path.join(root, "app/scripts/third-party.mjs");
const home = process.env.VRF_COACH_HOME || path.join(homedir(), ".vrf-coach");
// The generator reads the pinned vrfkit checkout that the native build clones; a copy of the repository without
// any local build (no $VRF_COACH_HOME/src/vrfkit) cannot regenerate the list, so only these two tests skip there.
const inputs = existsSync(path.join(home, "src/vrfkit/Cargo.toml"))
  ? null
  : "needs the vrfkit checkout in $VRF_COACH_HOME/src/vrfkit (any native build makes it)";
const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: process.env });

test("THIRD_PARTY_LIST.md and THIRD_PARTY_LICENSES.txt are what the generator writes today", { skip: inputs ?? false }, () => {
  const r = run("--check");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /up to date \(\d+ entries; \d+ DuckDB source files swept\)/);
});

test("a stale or missing list fails the check; a fresh copy passes and is byte-identical", { skip: inputs ?? false }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "third-party-"));
  try {
    for (const f of ["THIRD_PARTY_LIST.md", "THIRD_PARTY_LICENSES.txt"])
      copyFileSync(path.join(root, "docs/public", f), path.join(dir, f));
    assert.equal(run("--check", "--dir", dir).status, 0, "an exact copy passes");
    const list = path.join(dir, "THIRD_PARTY_LIST.md");
    writeFileSync(list, readFileSync(list, "utf8").replace(/\| serde \| [^|]+ \|/, "| serde | 0.0.1 |"));
    const stale = run("--check", "--dir", dir);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /stale THIRD_PARTY_LIST\.md/);
    rmSync(path.join(dir, "THIRD_PARTY_LICENSES.txt"));
    assert.match(run("--check", "--dir", dir).stderr, /THIRD_PARTY_LICENSES\.txt/);
    // writing twice gives the same bytes as the committed files
    for (let i = 0; i < 2; i++) assert.equal(run("--dir", dir).status, 0);
    for (const f of ["THIRD_PARTY_LIST.md", "THIRD_PARTY_LICENSES.txt"])
      assert.ok(readFileSync(path.join(dir, f)).equals(readFileSync(path.join(root, "docs/public", f))), f);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the list covers app crates, DuckDB's own libraries, vrfkit, the frontend packages and the font", () => {
  const list = read("docs/public/THIRD_PARTY_LIST.md");
  for (const section of ["Rust crates in the app", "DuckDB and the C/C++ libraries", "vrfkit v0.8.0", "JavaScript packages", "Fonts"])
    assert.ok(list.includes(`## ${section}`), section);
  for (const row of ["| tauri | 2.11.6 |", "| tauri-plugin-updater | 2.12.0 |", "| libduckdb-sys | 1.4.5 |", "| DuckDB | 1.4.5 | MIT |",
    "| RE2 | in DuckDB 1.4.5 |", "| vrfkit | 0.8.0 | Apache-2.0 |", "| react | ", "| i18next | ", "| OFL-1.1 |"])
    assert.ok(list.includes(row), row);
  // shipped means: no development, build or test tool
  for (const tool of ["vite", "typescript", "tsx", "happy-dom", "sharp", "prettier", "@tauri-apps/cli", "tauri-build", "minisign", "cc"])
    assert.doesNotMatch(list, new RegExp(`^\\| ${tool.replace(/[/@.]/g, "\\$&")} \\|`, "m"), tool);
  // no local path, user or machine in either file
  const texts = read("docs/public/THIRD_PARTY_LICENSES.txt");
  for (const text of [list, texts]) assert.doesNotMatch(text, /\/Users\/|\\Users\\|\.cargo[/\\]registry|app-workspace|OneDrive/);
  // the texts carry what the licenses ask to keep with a binary
  for (const needle of ["Stichting DuckDB Foundation", "vrfkit contributors", "ValorantReplayParser", "SIL OPEN FONT LICENSE",
    "Apache Thrift", "Apache Parquet Format", "Mozilla Public License Version 2.0", "Boost Software License", "PostgreSQL"])
    assert.ok(texts.includes(needle), needle);
});

test("LICENSE is the exact Apache-2.0 text; NOTICE, Cargo.toml and package.json name Apache-2.0", () => {
  const sha = createHash("sha256").update(readFileSync(path.join(root, "docs/public/LICENSE"))).digest("hex");
  assert.equal(sha, "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"); // apache.org LICENSE-2.0.txt
  const notice = read("docs/public/NOTICE");
  assert.match(notice, /^Demo Coach for Valorant\nCopyright © 2026 Demo Coach for Valorant contributors\n/);
  assert.match(notice, /Riot Games assets/);
  assert.match(notice, /THIRD_PARTY_LIST\.md/);
  const conf = json("app/src-tauri/tauri.conf.json");
  assert.equal(conf.bundle.copyright, "Copyright © 2026 Demo Coach for Valorant contributors");
  assert.equal(conf.bundle.publisher, "Demo Coach for Valorant contributors");
  for (const f of ["app/src-tauri/Cargo.toml", "engine/Cargo.toml"])
    assert.match(read(f), /^\[package\][\s\S]*?^license = "Apache-2\.0"$/m, f);
  assert.equal(json("app/package.json").license, "Apache-2.0");
  assert.equal(json("app/package-lock.json").packages[""].license, "Apache-2.0");
});

test("the installer carries LICENSE, NOTICE, the list, the texts, the font license and vrfkit's files; no click-through page", () => {
  const conf = json("app/src-tauri/tauri.conf.json");
  const resources = conf.bundle.resources as Record<string, string>;
  assert.deepEqual(resources, {
    "../../docs/public/LICENSE": "licenses/LICENSE",
    "../../docs/public/NOTICE": "licenses/NOTICE",
    "../../docs/public/THIRD_PARTY_LIST.md": "licenses/THIRD_PARTY_LIST.md",
    "../../docs/public/THIRD_PARTY_LICENSES.txt": "licenses/THIRD_PARTY_LICENSES.txt",
    "../src/assets/fonts/OFL.txt": "licenses/fonts/ChakraPetch-OFL.txt",
    "resources/vrfkit/LICENSE": "licenses/vrfkit/LICENSE",
    "resources/vrfkit/NOTICE.md": "licenses/vrfkit/NOTICE.md",
  });
  for (const from of Object.keys(resources).filter((f) => !f.startsWith("resources/vrfkit/")))
    assert.ok(existsSync(path.join(root, "app/src-tauri", from)), from);
  // Apache-2.0 needs no acceptance: no license page in the NSIS installer
  assert.equal(conf.bundle.licenseFile, undefined);
  assert.equal(conf.bundle.windows?.nsis?.license, undefined);
});

// Text without comment marks at line starts and with single spaces: a notice wraps differently in each source.
const flat = (s: string) => s.replace(/^[ \t]*(?:\/\/+|\/?\*+\/?)?/gm, " ").replace(/\s+/g, " ").trim();
// P6-1b-fix: one block of THIRD_PARTY_LICENSES.txt — its "[n] files" line, its "From:" line and its text.
function blocks() {
  const parts = read("docs/public/THIRD_PARTY_LICENSES.txt").split(/^={80}$/m);
  const out: { files: string; from: string; text: string }[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const head = parts[i].trim().split("\n");
    if (!/^\[\d+\] /.test(head[0])) continue;
    out.push({ files: head[0], from: head[1] ?? "", text: flat(parts[i + 1]) });
  }
  return out;
}

test("P6-1b-fix: the texts carry the notices code inside DuckDB, the zstd C library, regex-syntax and ring require", () => {
  const all = blocks();
  // the required copyright line and license paragraph sit in one block that names the component it comes from
  const has = (from: string, ...needles: string[]) => {
    const hit = all.find((b) => b.from.includes(from) && needles.every((n) => b.text.includes(flat(n))));
    assert.ok(hit, `${from}: ${needles.join(" / ")}`);
    return hit!;
  };
  has("RE2 in DuckDB 1.4.5", "Copyright (c) 2002 by Lucent Technologies.", "provided that this entire notice is included in all copies of any software which is or includes a copy or modification of this software and in all copies of the supporting documentation for such software");
  has("Zstandard 1.5.6 in DuckDB 1.4.5", "Copyright (c) 2003-2008 Yuta Mori All Rights Reserved.", "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.");
  has("robin-hood-hashing", "Copyright (c) 2018-2021 Martin Ankerl");
  has("Merge sort tree", "Copyright 2022 salesforce.com, inc.", "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.");
  has("Apache Arrow nanoarrow", "Licensed to the Apache Software Foundation (ASF) under one");
  has("Apache Arrow ADBC", "Licensed to the Apache Software Foundation (ASF) under one");
  has("Apache Arrow ADBC", "This product includes software developed at The Apache Software Foundation (http://www.apache.org/).");
  // the projects' own NOTICE.txt (orchestrator re-check, read upstream): product line and copyright line, not only the ASF sentence
  has("Apache Arrow nanoarrow", "Apache Arrow nanoarrow Copyright 2023 The Apache Software Foundation", "This product includes software developed at The Apache Software Foundation (http://www.apache.org/).");
  has("Apache Arrow ADBC", "Apache Arrow ADBC Copyright 2022-2026 The Apache Software Foundation");
  // the Zstandard BSD text for both C copies: DuckDB's 1.5.6 and vrfkit's 1.5.7
  const zstd = has("Zstandard 1.5.6 in DuckDB 1.4.5", "For Zstandard software", "Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.", "Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation");
  assert.ok(zstd.from.includes("Zstandard C library (compiled into vrfkit by zstd-sys) 1.5.7"), zstd.from);
  has("Zstandard 1.5.6 in DuckDB 1.4.5", "Copyright (c) 2012-2020, Yann Collet, Facebook, Inc.");
  has("Zstandard 1.5.6 in DuckDB 1.4.5", "Copyright (c) 2016 Tino Reichardt");
  // the Rust wrappers keep their own license files
  assert.ok(all.some((b) => b.from.includes("zstd-sys 2.0.16+zstd.1.5.7") && !b.text.includes("For Zstandard software")), "zstd-sys own license");
  // regex-syntax's Unicode data license
  has("regex-syntax 0.8.11", "Copyright © 1991-2018 Unicode, Inc. All rights reserved.", "(b) this copyright and permission notice appear in associated Documentation.");
  // ring: the once_cell code and the fiat-crypto sources its license file points to
  has("ring 0.17.14", "Copyright 2015-2020 the fiat-crypto authors (see the AUTHORS file)");
  assert.ok(all.some((b) => b.files.includes("once_cell/LICENSE-MIT") && b.from.includes("ring 0.17.14")), "ring's once_cell MIT text");
  assert.ok(all.some((b) => b.files.includes("once_cell/LICENSE-APACHE") && b.from.includes("ring 0.17.14")), "ring's once_cell Apache text");
  // the list names the new entries
  const list = read("docs/public/THIRD_PARTY_LIST.md");
  for (const row of ["| Zstandard 1.5.6 | in DuckDB 1.4.5 | BSD-3-Clause OR GPL-2.0-only (used under BSD-3-Clause) |",
    "| Zstandard C library (compiled into vrfkit by zstd-sys) | 1.5.7 | BSD-3-Clause OR GPL-2.0-only (used under BSD-3-Clause) |",
    "| robin-hood-hashing (hash functions in DuckDB src/common) | in DuckDB 1.4.5 | MIT |",
    "| Apache Arrow nanoarrow (in DuckDB src/common/adbc and src/common/arrow) | in DuckDB 1.4.5 | Apache-2.0 |",
    "| Apache Arrow ADBC (driver manager and headers in DuckDB src/common/adbc) | in DuckDB 1.4.5 | Apache-2.0 |"])
    assert.ok(list.includes(row), row);
  const vrfkitSection = list.slice(list.indexOf("## vrfkit"), list.indexOf("## JavaScript"));
  assert.ok(vrfkitSection.includes("| Zstandard C library (compiled into vrfkit by zstd-sys) | 1.5.7 |"), "listed with the sidecar");
});

test("P6-1b-fix: a registered notice that is missing or changed, or a copyright holder nobody reviewed, fails the run", { skip: inputs ?? false }, () => {
  const base = json("app/scripts/third-party/components.json");
  const dir = mkdtempSync(path.join(tmpdir(), "third-party-comp-"));
  const fails = (what: string, change: (c: any) => void, expect: RegExp) => {
    const c = structuredClone(base);
    change(c);
    const f = path.join(dir, "components.json");
    writeFileSync(f, JSON.stringify(c));
    const r = run("--check", "--components", f);
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.match(r.stderr, expect, what);
  };
  try {
    const re2 = (c: any) => c.duckdb.find((d: any) => d.dir === "re2").notices[0];
    fails("file gone", (c) => (re2(c).path = "third_party/re2/util/gone.cc"), /does not compile it/);
    fails("text changed", (c) => (re2(c).require = ["Copyright (c) 2002 by Somebody Else"]), /required text "Copyright \(c\) 2002 by Somebody Else" not found/);
    fails("crate file gone", (c) => (c.crateNotices.find((n: any) => n.crate === "regex-syntax").path = "src/unicode_tables/NOPE"), /regex-syntax 0\.8\.11: src\/unicode_tables\/NOPE is missing/);
    fails("crate version moved on", (c) => (c.crateNotices.find((n: any) => n.crate === "regex-syntax").version = "0.8.99"), /regex-syntax 0\.8\.99 is not in the shipped dependencies/);
    // the sweep: dropping a notice or a review brings its copyright line back as unaccounted for
    fails("notice dropped", (c) => (c.duckdbSrc = c.duckdbSrc.filter((d: any) => !/salesforce/.test(d.name))), /copyright lines in DuckDB's compiled sources[\s\S]*Copyright 2022 salesforce\.com, inc\./);
    fails("review dropped", (c) => delete c.duckdbCopyrightsReviewed["Copyright 2023 The RE2 Authors.  All Rights Reserved."], /Copyright 2023 The RE2 Authors/);
    fails("stale review", (c) => (c.duckdbCopyrightsReviewed["Copyright 1999 Nobody"] = "x"), /duckdbCopyrightsReviewed lists lines that are now in the texts or no longer in the sources: copyright 1999 nobody/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P6-1c: the list and texts cover what the Windows installer adds: NSIS, nsis_tauri_utils, Tauri's script, the WebView2 loader", () => {
  const list = read("docs/public/THIRD_PARTY_LIST.md");
  const texts = read("docs/public/THIRD_PARTY_LICENSES.txt");
  const section = list.slice(list.indexOf("## Windows installer and Microsoft libraries"), list.indexOf("## Licenses by count"));
  for (const row of ["| NSIS (installer and uninstaller", "| 3.13 | Zlib AND CPL-1.0", "| nsis_tauri_utils (NSIS plug-in of the Tauri installer) | 0.5.3 |",
    "| Tauri installer template (NSIS script and translations of tauri-bundler) | 2.10.4 |", "| Microsoft Edge WebView2 loader (WebView2LoaderStatic.lib"])
    assert.ok(section.includes(row), row);
  assert.match(section, /Microsoft C\/C\+\+ runtime is linked statically/);
  for (const needle of ["SPECIAL EXCEPTION FOR LZMA COMPRESSION MODULE", "https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/", "Copyright © 2002-2026 Joost Verburg",
    "Copyright (C) 2001-2002 Yaroslav Faybishenko & Justin Frankel", "Copyright (c) 2019 - 2022 Tauri Programme within The Commons Conservancy", "Copyright 2017 Cargo-Bundle developers",
    "webview2-com-sys 0.38.2 links Microsoft's static WebView2 loader"])
    assert.ok(texts.includes(needle), needle);
  // the plug-in's own crates carry their texts too (shared blocks name it among their users)
  assert.match(texts, /^From: .*windows-sys 0\.61\.2.*nsis_tauri_utils \(NSIS plug-in of the Tauri installer\) 0\.5\.3/m);
  // the notices pages say the same in both languages
  for (const [lang, title, vc] of [["en", "## Windows installer and Microsoft libraries", /Visual Studio license, which asks for no notice/], ["zh-CN", "## Windows 安装程序和 Microsoft 组件", /Visual Studio 许可证[^。]*不要求附声明/]] as const) {
    const md = read(`docs/public/THIRD_PARTY_NOTICES.${lang}.md`);
    assert.ok(md.includes(title), lang);
    for (const n of ["**NSIS** 3.13", "**nsis_tauri_utils**", "**WebView2", "Microsoft.Web.WebView2 1.0.3650.58", "https://sourceforge.net/projects/nsis/files/NSIS%203/3.13/"]) assert.ok(md.includes(n), `${lang}: ${n}`);
    assert.match(md, vc);
  }
  // what the CLI downloads is pinned by the CLI version the entries were checked against
  const installer = json("app/scripts/third-party/components.json").installer;
  assert.equal(installer.tauriCli, json("app/package-lock.json").packages["node_modules/@tauri-apps/cli"].version);
});

test("P6-1c: an installer notice that changed, a different Tauri CLI or a different WebView2 loader fails the run", { skip: inputs ?? false }, () => {
  const base = json("app/scripts/third-party/components.json");
  const dir = mkdtempSync(path.join(tmpdir(), "third-party-inst-"));
  const fails = (what: string, change: (c: any) => void, expect: RegExp) => {
    const c = structuredClone(base);
    change(c);
    const f = path.join(dir, "components.json");
    writeFileSync(f, JSON.stringify(c));
    const r = run("--check", "--components", f);
    assert.equal(r.status, 2, `${what}: ${r.stderr}`);
    assert.match(r.stderr, expect, what);
  };
  const entry = (c: any, name: RegExp) => c.installer.entries.find((e: any) => name.test(e.name));
  try {
    fails("required line", (c) => (entry(c, /^NSIS/).notices[0].require = ["Copyright (C) 1999-2099 Contributors"]), /required text "Copyright \(C\) 1999-2099 Contributors" not found/);
    fails("upstream file gone", (c) => (entry(c, /^NSIS/).notices[2].file = "nsis-gone.txt"), /nsis-gone\.txt is missing/);
    fails("Tauri CLI", (c) => (c.installer.tauriCli = "2.99.0"), /the Tauri CLI is 2\.12\.4, components\.json installer was checked against 2\.99\.0/);
    fails("WebView2 loader", (c) => (entry(c, /WebView2/).check.sha256 = "0".repeat(64)), /x64\/WebView2LoaderStatic\.lib changed/);
    fails("crate moved on", (c) => (entry(c, /nsis_tauri_utils/).alsoUses[0].version = "0.61.99"), /windows-sys 0\.61\.99 is not in the resolved dependencies/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
