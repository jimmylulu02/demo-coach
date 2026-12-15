// P6-1c: the release workflow's rules (scripts/release-assets.mjs): asset names, the updater signature against the
// release public key (with a real `tauri signer` signature as the fixture), latest.json, SHA256SUMS.txt, the release
// body, and the check that the Windows executables need no Visual C++ runtime DLL.
// P6-1c-fix: the signing key reaches only sign-updater (a fake signer records what it sees), the four-file check, the
// signer project from the lock, strict arguments and SemVer, repeated trusted-comment fields, bounds-checked PE tables.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const R = await import(String(new URL("../scripts/release-assets.mjs", import.meta.url)));
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (f: string) => readFileSync(path.join(here, "updater-fixture", f));
const root = path.resolve(here, "../..");
const conf = JSON.parse(readFileSync(path.join(root, "app/src-tauri/tauri.conf.json"), "utf8"));

test("installer asset names are what GitHub stores unchanged, and the URL is under this repository's release", () => {
  assert.equal(R.tauriInstallerName("Demo Coach for Valorant", "1.0.0"), "Demo Coach for Valorant_1.0.0_x64-setup.exe");
  assert.equal(R.installerName("Demo Coach for Valorant", "1.0.0"), "Demo-Coach-for-Valorant_1.0.0_x64-setup.exe");
  assert.equal(R.installerName(conf.productName, conf.version), `Demo-Coach-for-Valorant_${conf.version}_x64-setup.exe`);
  assert.throws(() => R.installerName("Demo Coach (beta)", "1.0.0"), /characters GitHub would change/);
  assert.equal(
    R.downloadUrl("v1.0.0", "Demo-Coach-for-Valorant_1.0.0_x64-setup.exe"),
    "https://github.com/jimmylulu02/demo-coach/releases/download/v1.0.0/Demo-Coach-for-Valorant_1.0.0_x64-setup.exe",
  );
  // the app's endpoint reads the latest release's latest.json from the same repository
  assert.deepEqual(conf.plugins.updater.endpoints, [`https://github.com/${R.REPO}/releases/latest/download/latest.json`]);
});

test("a real tauri signer signature verifies against its public key and binds the version; anything else fails", () => {
  const data = fixture("fixture.bin");
  const sigFile = fixture("fixture.bin.sig").toString("utf8");
  const pubkey = fixture("fixture.pub").toString("utf8").trim();
  assert.deepEqual(R.checkUpdaterSignature({ data, sigFile, pubkey, version: "1.2.3" }), []);
  const parsed = R.parseSignature(sigFile);
  assert.equal(parsed.prehashed, true, "tauri signs the BLAKE2b-512 prehash (minisign ED)");
  assert.equal(parsed.fields.file, "fixture.bin");
  assert.equal(parsed.fields.version, "1.2.3");
  assert.match(parsed.fields.timestamp, /^\d+$/);
  // another version, a changed file, another key, a changed trusted comment, garbage
  assert.match(R.checkUpdaterSignature({ data, sigFile, pubkey, version: "1.2.4" }).join(), /carries version "1\.2\.3", not 1\.2\.4/);
  assert.match(R.checkUpdaterSignature({ data: Buffer.concat([data, Buffer.from("x")]), sigFile, pubkey, version: "1.2.3" }).join(), /does not match the file/);
  assert.match(R.checkUpdaterSignature({ data, sigFile: fixture("other-key.sig").toString("utf8"), pubkey, version: "1.2.3" }).join(), /signed with key [0-9A-F]{16}, but tauri\.conf\.json holds key [0-9A-F]{16}/);
  const lines = Buffer.from(sigFile, "base64").toString("utf8").split("\n");
  lines[2] = lines[2].replace("version:1.2.3", "version:9.9.9");
  const forged = Buffer.from(lines.join("\n")).toString("base64");
  const problems = R.checkUpdaterSignature({ data, sigFile: forged, pubkey, version: "9.9.9" });
  assert.deepEqual(problems, ["the trusted comment's signature does not match"]);
  assert.match(R.checkUpdaterSignature({ data, sigFile: "not base64!", pubkey, version: "1.2.3" }).join(), /not base64/);
  assert.match(R.checkUpdaterSignature({ data, sigFile, pubkey: "REPLACE_WITH_RELEASE_PUBKEY", version: "1.2.3" }).join(), /not a minisign public key|not base64/);
});

test("the verifier follows minisign for both signature kinds (legacy Ed and prehashed ED), checked with fresh keys", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const keyId = Buffer.from("0123456789abcdef", "hex");
  const pubkey = Buffer.from(`untrusted comment: minisign public key: test\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`).toString("base64");
  const data = Buffer.from("installer bytes");
  for (const alg of ["Ed", "ED"]) {
    const message = alg === "ED" ? createHash("blake2b512").update(data).digest() : data;
    const sig = sign(null, message, privateKey);
    const trusted = "timestamp:1\tfile:x.exe\tversion:1.0.0";
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
    const sigFile = Buffer.from(
      `untrusted comment: signature from tauri secret key\n${Buffer.concat([Buffer.from(alg), keyId, sig]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`,
    ).toString("base64");
    assert.deepEqual(R.checkUpdaterSignature({ data, sigFile, pubkey, version: "1.0.0" }), [], alg);
    assert.equal(R.checkUpdaterSignature({ data: Buffer.from("other"), sigFile, pubkey, version: "1.0.0" }).length, 1, alg);
  }
});

test("latest.json is Tauri's static manifest for windows-x86_64 with the uploaded asset's URL", () => {
  const sigFile = fixture("fixture.bin.sig").toString("utf8");
  const m = R.latestJson({ version: "1.0.0", tag: "v1.0.0", asset: "Demo-Coach-for-Valorant_1.0.0_x64-setup.exe", signature: sigFile + "\n", pubDate: "2026-12-20T10:00:00Z" });
  assert.deepEqual(Object.keys(m), ["version", "notes", "pub_date", "platforms"]);
  assert.equal(m.version, "1.0.0");
  assert.deepEqual(Object.keys(m.platforms), ["windows-x86_64"]);
  assert.equal(m.platforms["windows-x86_64"].signature, sigFile.trim(), "the .sig file content, as the updater expects");
  assert.equal(m.platforms["windows-x86_64"].url, "https://github.com/jimmylulu02/demo-coach/releases/download/v1.0.0/Demo-Coach-for-Valorant_1.0.0_x64-setup.exe");
  // the app shows notes as plain text: a short line and the release page, never the Markdown body
  assert.equal(m.notes, "Demo Coach for Valorant 1.0.0\nRelease notes / 发布说明: https://github.com/jimmylulu02/demo-coach/releases/tag/v1.0.0");
  assert.throws(() => R.latestJson({ version: "1.0.0", tag: "v1.0.1", asset: "a.exe", signature: "x", pubDate: "2026-12-20T10:00:00Z" }), /does not match/);
  assert.throws(() => R.latestJson({ version: "1.0.0", tag: "v1.0.0", asset: "Demo Coach.exe", signature: "x", pubDate: "2026-12-20T10:00:00Z" }), /not URL-safe/);
  assert.throws(() => R.latestJson({ version: "1.0.0", tag: "v1.0.0", asset: "a.exe", signature: "x", pubDate: "20 Dec 2026" }), /RFC 3339/);
});

test("SHA256SUMS.txt lists every file in the coreutils format, sorted by name", () => {
  const sums = R.sha256sums({ "b.exe.sig": Buffer.from("sig"), "a.exe": Buffer.from("exe"), "latest.json": Buffer.from("{}") });
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  assert.equal(sums, `${sha("exe")}  a.exe\n${sha("sig")}  b.exe.sig\n${sha("{}")}  latest.json\n`);
});

test("the release body drops the notes' comments, fills the installer name and checksum, and refuses open placeholders", () => {
  const notes = "<!--\nwriting notes\n-->\n\n# App 1.0.0\n\n| `{{EXE_FILE_NAME}}` | `{{EXE_SHA256}}` |\n";
  assert.equal(R.releaseBody(notes, { asset: "a.exe", digest: "ab12" }), "# App 1.0.0\n\n| `a.exe` | `ab12` |\n");
  assert.throws(() => R.releaseBody(notes + "Released {{RELEASE_DATE}}\n", { asset: "a.exe", digest: "ab12" }), /placeholder \{\{RELEASE_DATE\}\} is not filled/);
  assert.throws(() => R.releaseBody("<!-- P6-1d: fill the date -->\n# x\n", { asset: "a.exe", digest: "ab12" }), /open release-step comment/);
  // the real notes: today only the release-day items are open, and the workflow fills the installer name and checksum
  const real = readFileSync(path.join(root, R.notesSource(`v${conf.version}`).file), "utf8");
  assert.match(real, /\{\{EXE_FILE_NAME\}\}/);
  assert.match(real, /\{\{EXE_SHA256\}\}/);
  assert.deepEqual(R.FILLED_BY_WORKFLOW, ["EXE_FILE_NAME", "EXE_SHA256"]);
  // the version in the config can be tagged: the gate a tag push runs accepts its notes (a manual dry run does not
  // look at them, so a signed dry run could pass and the tag still fail; P6-1d fixes review 1)
  assert.doesNotThrow(() => R.gateNotes(`v${conf.version}`, { productName: conf.productName, version: conf.version }));
});

// P6-1d-prep: a prerelease tag without notes of its own borrows the final release's notes, with one fixed line under
// each language part's heading; notes of its own win; a final tag still needs its own file.
test("a prerelease tag uses the final release's notes with one release-candidate line per language (gate and publish)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rc-notes-"));
  try {
    mkdirSync(path.join(dir, "docs/public"), { recursive: true });
    const notes = (name: string, text: string) => writeFileSync(path.join(dir, "docs/public", name), text);
    const base =
      "<!--\nwriting notes\n-->\n\n# App 1.0.0\n\nReleased today.\n\n| `{{EXE_FILE_NAME}}` | `{{EXE_SHA256}}` |\n\n---\n\n# App 1.0.0（中文）\n\n今天发布。\n";
    notes("RELEASE_NOTES_v1.0.0.md", base);
    const en = "**Release candidate for testing.** Not for general use; the final release is v1.0.0.";
    const zh = "**候选测试版。** 不供一般使用；正式版是 v1.0.0。";
    assert.equal(R.PRERELEASE_BANNER.en("v1.0.0"), en);
    assert.equal(R.PRERELEASE_BANNER["zh-CN"]("v1.0.0"), zh);
    const settings = { productName: "Demo Coach for Valorant", version: "1.0.0-rc.1" };
    // publish: the body of the release-candidate draft
    const body = R.notesBody("v1.0.0-rc.1", { asset: "a.exe", digest: "ab12" }, dir);
    assert.equal(
      body,
      `# App 1.0.0\n\n${en}\n\nReleased today.\n\n| \`a.exe\` | \`ab12\` |\n\n---\n\n# App 1.0.0（中文）\n\n${zh}\n\n今天发布。\n`,
    );
    assert.equal(body.split(en).length, 2, "the English line once");
    assert.equal(body.split(zh).length, 2, "the Chinese line once");
    assert.ok(body.indexOf(en) < body.indexOf("---") && body.indexOf(zh) > body.indexOf("---"), "each line in its own part");
    // gate: the same notes are checked before the build, and the source is reported
    assert.deepEqual(R.gateNotes("v1.0.0-rc.1", settings, dir), { file: "docs/public/RELEASE_NOTES_v1.0.0.md", final: "v1.0.0" });
    assert.deepEqual(R.notesSource("v1.0.0-beta.2.x", dir), { file: "docs/public/RELEASE_NOTES_v1.0.0.md", final: "v1.0.0" });
    // the final release: its own notes, no banner
    const final = R.notesBody("v1.0.0", { asset: "a.exe", digest: "ab12" }, dir);
    assert.ok(!final.includes(en) && !final.includes(zh));
    // the borrowed notes keep their checks: an open placeholder stops the gate for the release candidate too
    notes("RELEASE_NOTES_v1.0.0.md", base + "Released {{RELEASE_DATE}}\n");
    assert.throws(() => R.gateNotes("v1.0.0-rc.1", settings, dir), /placeholder \{\{RELEASE_DATE\}\} is not filled/);
    notes("RELEASE_NOTES_v1.0.0.md", base);
    // the banner needs one English and one Chinese part
    for (const bad of ["# App 1.0.0\n\nonly English\n", "# App\n\n# App 2\n\n# App（中文）\n", "# 应用\n\n# App（中文）\n"]) {
      notes("RELEASE_NOTES_v2.0.0.md", bad);
      assert.throws(() => R.notesBody("v2.0.0-rc.1", { asset: "a.exe", digest: "ab12" }, dir), /one English and one Chinese part/, bad);
      assert.doesNotThrow(() => R.notesBody("v2.0.0", { asset: "a.exe", digest: "ab12" }, dir), "a final release needs no banner");
    }
    // notes of the prerelease's own win, without a banner
    notes("RELEASE_NOTES_v1.0.0-rc.1.md", "# RC 1\n\nOwn notes.\n");
    assert.equal(R.notesBody("v1.0.0-rc.1", { asset: "a.exe", digest: "ab12" }, dir), "# RC 1\n\nOwn notes.\n");
    assert.deepEqual(R.gateNotes("v1.0.0-rc.1", settings, dir), { file: "docs/public/RELEASE_NOTES_v1.0.0-rc.1.md", final: undefined });
    // missing files: a final tag needs its own; a prerelease needs its own or the final release's
    assert.throws(() => R.notesBody("v1.0.1", { asset: "a.exe", digest: "ab12" }, dir), /no release notes docs\/public\/RELEASE_NOTES_v1\.0\.1\.md$/);
    assert.throws(() => R.gateNotes("v1.0.1-rc.1", settings, dir), /no release notes docs\/public\/RELEASE_NOTES_v1\.0\.1-rc\.1\.md or docs\/public\/RELEASE_NOTES_v1\.0\.1\.md/);
    assert.throws(() => R.notesSource("1.0.0-rc.1", dir), /not v<version>/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // the real V1.0 notes have the two parts the banner needs
  const real = readFileSync(path.join(root, "docs/public/RELEASE_NOTES_v1.0.0.md"), "utf8").replace(/<!--[\s\S]*?-->\n?/g, "");
  const banner = R.prereleaseBody(real, "v1.0.0");
  assert.equal(banner.split("**Release candidate for testing.**").length, 2);
  assert.equal(banner.split("**候选测试版。**").length, 2);
});

// A minimal PE32+ file: one section holding the import descriptors (and optionally delay-load ones) and DLL names.
function pe(imports: string[], delayed: string[] = [], signed = false) {
  const buf = Buffer.alloc(0x600);
  buf.writeUInt16LE(0x5a4d, 0);
  buf.writeUInt32LE(0x80, 0x3c);
  buf.writeUInt32LE(0x4550, 0x80);
  const coff = 0x84;
  buf.writeUInt16LE(0x8664, coff);
  buf.writeUInt16LE(1, coff + 2);
  buf.writeUInt16LE(240, coff + 16);
  const opt = coff + 20;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeUInt32LE(16, opt + 108);
  const dirs = opt + 112;
  const sec = opt + 240;
  const VA = 0x1000, RAW = 0x200;
  buf.write(".idata\0\0", sec, "latin1");
  buf.writeUInt32LE(0x400, sec + 8);
  buf.writeUInt32LE(VA, sec + 12);
  buf.writeUInt32LE(0x400, sec + 16);
  buf.writeUInt32LE(RAW, sec + 20);
  let names = 0x200; // offset inside the section for the strings
  const name = (s: string) => {
    buf.write(s + "\0", RAW + names, "latin1");
    const rva = VA + names;
    names += s.length + 1;
    return rva;
  };
  imports.forEach((dll, i) => buf.writeUInt32LE(name(dll), RAW + i * 20 + 12));
  buf.writeUInt32LE(VA, dirs + 8);
  buf.writeUInt32LE((imports.length + 1) * 20, dirs + 12);
  if (delayed.length) {
    const at = 0x100;
    delayed.forEach((dll, i) => buf.writeUInt32LE(name(dll), RAW + at + i * 32 + 4));
    buf.writeUInt32LE(VA + at, dirs + 13 * 8);
    buf.writeUInt32LE((delayed.length + 1) * 32, dirs + 13 * 8 + 4);
  }
  if (signed) {
    buf.writeUInt32LE(0x580, dirs + 4 * 8);
    buf.writeUInt32LE(0x40, dirs + 4 * 8 + 4);
    buf.writeUInt32LE(0x40, 0x580); // WIN_CERTIFICATE: length, revision 2.0, PKCS#7
    buf.writeUInt16LE(0x0200, 0x584);
    buf.writeUInt16LE(0x0002, 0x586);
  }
  return buf;
}
// offsets in pe(): optional header at 0x98, directories at 0x108, section header at 0x188, section data at 0x200
const OPT = 0x98, DIRS = 0x108, SEC = 0x188, RAW = 0x200;

test("PE imports: a static C runtime passes, a vcruntime140 / msvcp140 dependency (also delay-loaded) fails", () => {
  const ok = pe(["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "WebView2Loader.dll", "ucrtbase.dll"]);
  assert.deepEqual(R.peInfo(ok), { imports: ["KERNEL32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "WebView2Loader.dll", "ucrtbase.dll"], signed: false });
  assert.deepEqual(R.vcRuntimeImports(ok), []);
  assert.deepEqual(R.vcRuntimeImports(pe(["KERNEL32.dll", "VCRUNTIME140.dll", "vcruntime140_1.dll"])), ["VCRUNTIME140.dll", "vcruntime140_1.dll"]);
  assert.deepEqual(R.vcRuntimeImports(pe(["KERNEL32.dll"], ["MSVCP140.dll"])), ["MSVCP140.dll"]);
  assert.deepEqual(R.vcRuntimeImports(pe(["msvcp140_atomic_wait.dll", "VCRUNTIME140D.dll", "ucrtbased.dll"])), ["msvcp140_atomic_wait.dll", "VCRUNTIME140D.dll", "ucrtbased.dll"]);
  assert.deepEqual(R.vcRuntimeImports(pe(["KERNEL32.dll", "VCOMP140.DLL"], ["vcomp140d.dll", "concrt140.dll"])), ["VCOMP140.DLL", "vcomp140d.dll", "concrt140.dll"]);
  assert.equal(R.peInfo(pe(["KERNEL32.dll"], [], true)).signed, true, "an Authenticode certificate table is seen");
  assert.throws(() => R.peInfo(Buffer.from("#!/bin/sh\n")), /not a valid PE file/);
});

test("a tag push is a signed release; a manual run is a dry run that signs only when asked", () => {
  assert.deepEqual(R.runKind({ GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "v1.0.0" }), { tag: "v1.0.0", sign: true, publish: true });
  assert.deepEqual(R.runKind({ GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "v1.0.0-rc.1" }), { tag: "v1.0.0-rc.1", sign: true, publish: true });
  assert.throws(() => R.runKind({ GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "main" }), /not v<version>/);
  // strict SemVer (P6-1c-fix B4): no build metadata, no leading zeros, no empty pre-release parts
  for (const bad of ["v1.0.0+build.1", "v01.0.0", "v1.0", "v1.0.0-", "v1.0.0-rc..1", "v1.0.0-01", "V1.0.0", "v1.0.0 "])
    assert.throws(() => R.runKind({ GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: bad }), /not v<version>/, bad);
  assert.deepEqual(R.runKind({ GITHUB_EVENT_NAME: "workflow_dispatch", DC_SIGN: "false" }), { tag: undefined, sign: false, publish: false });
  assert.deepEqual(R.runKind({ GITHUB_EVENT_NAME: "workflow_dispatch", DC_SIGN: "true" }), { tag: undefined, sign: true, publish: false });
});

test("PE tables are bounds-checked: malformed directories, tables and names are refused, never read past", () => {
  const ok = pe(["KERNEL32.dll"], ["USER32.dll"], true);
  assert.deepEqual(R.peInfo(ok), { imports: ["KERNEL32.dll", "USER32.dll"], signed: true });
  const broken = (why: string, edit: (b: Buffer) => void, re = /not a valid PE file/) => {
    const b = Buffer.from(ok);
    edit(b);
    assert.throws(() => R.peInfo(b), re, why);
  };
  broken("e_lfanew past the end", (b) => b.writeUInt32LE(0xfffffff0, 0x3c), /no PE signature|past the end/);
  broken("optional header longer than the file", (b) => b.writeUInt16LE(0xfff0, 0x84 + 16), /optional header/);
  broken("too many data directories", (b) => b.writeUInt32LE(17, OPT + 108), /data directories/);
  broken("data directories past the optional header", (b) => b.writeUInt16LE(150, 0x84 + 16), /data directories|too short/);
  broken("no sections", (b) => b.writeUInt16LE(0, 0x84 + 2), /0 sections/);
  broken("section data past the end of the file", (b) => b.writeUInt32LE(0x4000, SEC + 16), /section 0 runs past/);
  broken("import directory outside every section", (b) => b.writeUInt32LE(0x9000, DIRS + 8), /outside every section/);
  broken("import directory smaller than one entry", (b) => b.writeUInt32LE(10, DIRS + 12), /import directory/);
  broken("import name outside the file data", (b) => b.writeUInt32LE(0x9000, RAW + 12), /outside every section/);
  broken("import name not terminated in its section", (b) => b.fill(0x41, RAW + 0x200, RAW + 0x400), /not terminated|not a DLL name/);
  broken("import name with control characters", (b) => b.write("\x01bad.dll\0", RAW + 0x200, "latin1"), /not a DLL name/);
  broken("import entry without a name", (b) => (b.writeUInt32LE(0, RAW + 12), b.writeUInt32LE(0x1300, RAW + 16)), /no DLL name/);
  broken("no terminating import entry", (b) => {
    for (let o = RAW; o < RAW + 0x100; o += 20) b.writeUInt32LE(0x1200, o + 12);
    b.writeUInt32LE(0x1000, DIRS + 8);
    b.writeUInt32LE(0x100 - 0x100 % 20, DIRS + 12);
  }, /no terminating entry|runs past|delay/);
  // a section shorter than the file: tables and names must stay inside its own data, not just inside the file
  broken("import table crosses the end of its section", (b) => {
    b.writeUInt32LE(0x300, SEC + 16);
    b.writeUInt32LE(0x1000 + 0x2f8, DIRS + 8);
    b.writeUInt32LE(20, DIRS + 12);
  }, /runs past the end of its section/);
  broken("import name runs past the end of its section", (b) => {
    b.writeUInt32LE(0x300, SEC + 16);
    b.write("KERNEL32.dll\0", RAW + 0x2fa, "latin1");
    b.writeUInt32LE(0x1000 + 0x2fa, RAW + 12);
  }, /not terminated inside its section/);
  broken("certificate table past the end", (b) => b.writeUInt32LE(0x5f0, DIRS + 32), /certificate table lies outside the file/);
  broken("certificate table inside the headers", (b) => b.writeUInt32LE(0x100, DIRS + 32), /certificate table lies outside the file/);
  broken("certificate table with a wrong type", (b) => b.writeUInt16LE(0x0001, 0x586), /certificate table is malformed/);
  // the old Visual C++ 6 delay-load form: attribute 0 and a virtual address (PE32+ image base 0x140000000 here)
  const old = pe(["KERNEL32.dll"], ["OLE32.dll"]);
  const base = 0x140000000n;
  old.writeBigUInt64LE(base, OPT + 24);
  const d = RAW + 0x100;
  assert.equal(old.readUInt32LE(d), 0, "delay attributes 0");
  assert.deepEqual(R.peInfo(old).imports, ["KERNEL32.dll", "OLE32.dll"], "an RVA name in a 0-attribute entry on PE32+ stays an RVA");
  old.writeUInt32LE(1, d);
  assert.deepEqual(R.peInfo(old).imports, ["KERNEL32.dll", "OLE32.dll"], "attribute 1: RVA");
});

test("a .sig whose trusted comment repeats a field is refused", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const keyId = Buffer.from("0123456789abcdef", "hex");
  const pubkey = Buffer.from(`untrusted comment: minisign public key: test\n${Buffer.concat([Buffer.from("Ed"), keyId, raw]).toString("base64")}\n`).toString("base64");
  const data = Buffer.from("installer bytes");
  const sigFor = (trusted: string) => {
    const sig = sign(null, createHash("blake2b512").update(data).digest(), privateKey);
    const global = sign(null, Buffer.concat([sig, Buffer.from(trusted)]), privateKey);
    return Buffer.from(`untrusted comment: x\n${Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`).toString("base64");
  };
  assert.deepEqual(R.checkUpdaterSignature({ data, sigFile: sigFor("timestamp:1\tfile:x.exe\tversion:1.0.0"), pubkey, version: "1.0.0" }), []);
  // a validly signed comment with two version fields: either reading would be a guess
  for (const trusted of ["timestamp:1\tversion:1.0.0\tversion:0.9.0", "version:0.9.0\tfile:x.exe\tversion:1.0.0", "file:a\tfile:b\tversion:1.0.0"])
    assert.match(R.checkUpdaterSignature({ data, sigFile: sigFor(trusted), pubkey, version: "1.0.0" }).join(), /repeats the field/, trusted);
  assert.throws(() => R.parseSignature(sigFor("version:1.0.0\tversion:1.0.0")), /repeats the field "version"/);
});

test("strict options: known options once, with values; no positional arguments", () => {
  assert.deepEqual(R.parseOptions(["--dir", "a", "--tag", "v1.0.0"], ["--dir", "--tag"], ["--dir"]), { "--dir": "a", "--tag": "v1.0.0" });
  for (const [args, re] of [
    [["extra"], /unexpected argument "extra"/],
    [["--dir", "a", "b"], /unexpected argument "b"/],
    [["--dirs", "a"], /unknown option --dirs/],
    [["--dir"], /--dir needs a value/],
    [["--dir", "--tag", "v1"], /--dir needs a value/],
    [["--dir", ""], /--dir needs a value/],
    [["--dir", "a", "--dir", "b"], /--dir given twice/],
    [["--tag", "v1.0.0"], /--dir <value> is required/],
  ] as [string[], RegExp][])
    assert.throws(() => R.parseOptions(args, ["--dir", "--tag"], ["--dir"]), (e: Error) => e instanceof R.UsageError && re.test(e.message), args.join(" "));
});

const script = path.join(root, "app/scripts/release-assets.mjs");
const runScript = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });

test("every command except sign-updater refuses to run while a signing key variable is set", () => {
  assert.deepEqual(R.COMMANDS, ["gate", "build", "check-binaries", "collect", "key-check", "signer-install", "sign-updater", "manifest", "verify", "publish"]);
  for (const command of R.COMMANDS.filter((c: string) => c !== "sign-updater"))
    for (const v of ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY_PATH"]) {
      const r = runScript([command], { [v]: v.endsWith("PASSWORD") ? "" : "secret-value" });
      assert.equal(r.status, 1, `${command} with ${v}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, new RegExp(`${command} must not see the signing key, but ${v} is set`));
      assert.doesNotMatch(r.stdout + r.stderr, /secret-value/);
    }
  assert.deepEqual(R.keyVarsIn({ tauri_signing_private_key: "x", PATH: "/bin" }), ["tauri_signing_private_key"], "Windows names are case-insensitive");
  // key-check learns a boolean only
  assert.equal(runScript(["key-check"], { DC_SIGNING_KEY_SET: "false" }).status, 1);
  assert.equal(runScript(["key-check"], {}).status, 1);
  const ok = runScript(["key-check"], { DC_SIGNING_KEY_SET: "true" });
  assert.equal(ok.status, 0, ok.stderr);
  // unknown commands and stray arguments are usage errors
  assert.equal(runScript(["sign"], {}).status, 2);
  assert.equal(runScript(["verify", "--dir", "x", "extra"], {}).status, 2);
});

test("the signer project pins the Tauri CLI and its platform builds from package-lock.json, nothing else", () => {
  const lock = JSON.parse(readFileSync(path.join(root, "app/package-lock.json"), "utf8"));
  const project = R.signerProject(lock);
  const cli = lock.packages["node_modules/@tauri-apps/cli"];
  assert.equal(project.version, cli.version);
  assert.deepEqual(project.pkg.dependencies, { "@tauri-apps/cli": cli.version });
  const names = Object.keys(project.lock.packages).filter((k) => k);
  assert.deepEqual(names, ["node_modules/@tauri-apps/cli", ...Object.keys(cli.optionalDependencies).map((d) => `node_modules/${d}`)]);
  assert.ok(names.includes("node_modules/@tauri-apps/cli-win32-x64-msvc") && names.includes("node_modules/@tauri-apps/cli-linux-x64-gnu"));
  for (const n of names) {
    const e = project.lock.packages[n];
    assert.equal(e.integrity, lock.packages[n].integrity, n);
    assert.equal(e.dev, undefined, n);
    assert.match(e.resolved, /^https:\/\/registry\.npmjs\.org\//, n);
  }
  const tampered = structuredClone(lock);
  delete tampered.packages["node_modules/@tauri-apps/cli-linux-x64-gnu"].integrity;
  assert.throws(() => R.signerProject(tampered), /pins no @tauri-apps\/cli-linux-x64-gnu/);
  const elsewhere = structuredClone(lock);
  elsewhere.packages["node_modules/@tauri-apps/cli"].resolved = "https://example.com/cli.tgz";
  assert.throws(() => R.signerProject(elsewhere), /from the npm registry/);
});

// A stand-in for the pinned CLI: signs like `tauri signer sign --app-version` with a test key passed the same way
// (TAURI_SIGNING_PRIVATE_KEY + _PASSWORD), and records the arguments and environment it was given.
const FAKE_SIGNER = `
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const args = process.argv.slice(2);
fs.writeFileSync(path.join(__dirname, "seen.json"), JSON.stringify({ args, env: process.env, cwd: process.cwd() }));
const [signer, sub, flag, version, file] = args;
if (signer !== "signer" || sub !== "sign" || flag !== "--app-version") process.exit(9);
const key = JSON.parse(process.env.TAURI_SIGNING_PRIVATE_KEY);
if (process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD !== key.password) { console.error("wrong password"); process.exit(1); }
const priv = crypto.createPrivateKey({ key: Buffer.from(key.pkcs8, "base64"), format: "der", type: "pkcs8" });
const keyId = Buffer.from(key.keyId, "hex");
const data = fs.readFileSync(file);
const sig = crypto.sign(null, crypto.createHash("blake2b512").update(data).digest(), priv);
const trusted = "timestamp:1\\tfile:" + path.basename(file) + "\\tversion:" + (key.forceVersion || version);
const global = crypto.sign(null, Buffer.concat([sig, Buffer.from(trusted)]), priv);
const text = "untrusted comment: signature from tauri secret key\\n" + Buffer.concat([Buffer.from("ED"), keyId, sig]).toString("base64") + "\\ntrusted comment: " + trusted + "\\n" + global.toString("base64") + "\\n";
fs.writeFileSync(file + ".sig", Buffer.from(text).toString("base64"));
`;
function signWorld(t: { after: (fn: () => void) => void }) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "release-sign-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = "0123456789abcdef";
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const pubkey = Buffer.from(`untrusted comment: minisign public key: test\n${Buffer.concat([Buffer.from("Ed"), Buffer.from(keyId, "hex"), raw]).toString("base64")}\n`).toString("base64");
  const key = (extra = {}) => JSON.stringify({ keyId, pkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), password: "pw", ...extra });
  const signer = path.join(dir, "signer");
  const cli = path.join(signer, "node_modules/@tauri-apps/cli");
  mkdirSync(cli, { recursive: true });
  writeFileSync(path.join(cli, "package.json"), JSON.stringify({ name: "@tauri-apps/cli", version: "2.12.4" }));
  writeFileSync(path.join(cli, "tauri.js"), FAKE_SIGNER);
  const settings = { productName: "Demo Coach for Valorant", version: "1.0.0", pubkey };
  const asset = R.installerName(settings.productName, settings.version);
  const release = (bytes: Buffer = pe(["KERNEL32.dll"])) => {
    const d = mkdtempSync(path.join(dir, "rel-"));
    writeFileSync(path.join(d, asset), bytes);
    return d;
  };
  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env.PATH ?? "", HOME: "/home/runner", TAURI_SIGNING_PRIVATE_KEY: key(), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "pw",
    GITHUB_TOKEN: "ghs_x", NPM_TOKEN: "npm_x", SIGNPATH_API_TOKEN: "sp", NODE_OPTIONS: "--require /evil.js", ...extra,
  });
  const seen = () => JSON.parse(readFileSync(path.join(cli, "seen.json"), "utf8"));
  return { dir, signer, settings, asset, release, env, key, seen };
}

test("sign-updater: the pinned CLI signs the final file with the key and a minimal environment, then the .sig is verified", (t) => {
  const w = signWorld(t);
  const dir = w.release();
  R.signUpdater({ dir, signer: w.signer, settings: w.settings, env: w.env(), cliVersion: "2.12.4" });
  assert.deepEqual(readdirSync(dir).sort(), [w.asset, `${w.asset}.sig`]);
  const seen = w.seen();
  assert.deepEqual(seen.args, ["signer", "sign", "--app-version", "1.0.0", path.join(dir, w.asset)]);
  // Windows gives every child process these, whatever environment the parent names (libuv); they hold no secret
  const windows = ["HOMEDRIVE", "HOMEPATH", "LOGONSERVER", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "USERDOMAIN", "USERNAME", "USERPROFILE", "WINDIR"];
  const allowed = ["PATH", "HOME", "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "CI", "__CF_USER_TEXT_ENCODING", ...(process.platform === "win32" ? windows : [])];
  assert.deepEqual(Object.keys(seen.env).filter((k) => !allowed.includes(k)), [], "no token, no NODE_OPTIONS");
  assert.equal(seen.cwd, w.signer, "the signer runs in its own folder, not the checkout");
  // the manifest and the four-file check
  R.writeManifest({ dir, settings: w.settings, pubDate: "2026-12-20T10:00:00Z" });
  assert.deepEqual(R.checkReleaseFiles({ dir, settings: w.settings }), []);
  const latest = JSON.parse(readFileSync(path.join(dir, "latest.json"), "utf8"));
  assert.equal(latest.platforms["windows-x86_64"].signature, readFileSync(path.join(dir, `${w.asset}.sig`), "utf8").trim());
  assert.equal(latest.platforms["windows-x86_64"].url, `https://github.com/jimmylulu02/demo-coach/releases/download/v1.0.0/${w.asset}`);
  // every kind of drift in the four files is found
  const drift = (why: string, edit: (d: string) => void, re: RegExp) => {
    const d = mkdtempSync(path.join(w.dir, "drift-"));
    for (const f of readdirSync(dir)) writeFileSync(path.join(d, f), readFileSync(path.join(dir, f)));
    edit(d);
    assert.match(R.checkReleaseFiles({ dir: d, settings: w.settings }).join("\n"), re, why);
  };
  drift("an extra file", (d) => writeFileSync(path.join(d, "notes.md"), "x"), /exactly/);
  drift("a missing file", (d) => rmSync(path.join(d, "SHA256SUMS.txt")), /exactly/);
  drift("another installer", (d) => writeFileSync(path.join(d, w.asset), "MZ other"), /does not match the file/);
  drift("latest.json for another version", (d) => {
    const l = JSON.parse(readFileSync(path.join(d, "latest.json"), "utf8"));
    l.version = "1.0.1";
    writeFileSync(path.join(d, "latest.json"), JSON.stringify(l, null, 2) + "\n");
  }, /latest\.json is not the manifest/);
  drift("latest.json with another URL", (d) => writeFileSync(path.join(d, "latest.json"), readFileSync(path.join(d, "latest.json"), "utf8").replace("releases/download", "releases/x")), /latest\.json is not the manifest|SHA256SUMS/);
  drift("stale checksums", (d) => writeFileSync(path.join(d, "SHA256SUMS.txt"), "0  x\n"), /SHA256SUMS\.txt does not list/);
  drift("latest.json not JSON", (d) => writeFileSync(path.join(d, "latest.json"), "{"), /not JSON/);
  // the release key, the version, the folder, the signer version
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, settings: w.settings, env: w.env({ TAURI_SIGNING_PRIVATE_KEY: w.key({ forceVersion: "0.9.0" }) }), cliVersion: "2.12.4" }), /carries version "0\.9\.0", not 1\.0\.0/);
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, settings: w.settings, env: w.env({ TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "wrong" }), cliVersion: "2.12.4" }), /signer sign failed/);
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, settings: w.settings, env: w.env({ TAURI_SIGNING_PRIVATE_KEY: "" }), cliVersion: "2.12.4" }), /TAURI_SIGNING_PRIVATE_KEY is empty/);
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, settings: w.settings, env: w.env(), cliVersion: "2.12.5" }), /holds @tauri-apps\/cli 2\.12\.4, package-lock\.json pins 2\.12\.5/);
  const other = w.release();
  writeFileSync(path.join(other, "stale.sig"), "x");
  assert.throws(() => R.signUpdater({ dir: other, signer: w.signer, settings: w.settings, env: w.env(), cliVersion: "2.12.4" }), /expected only/);
  const otherKey = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  assert.throws(
    () => R.signUpdater({ dir: w.release(), signer: w.signer, settings: w.settings, env: w.env({ TAURI_SIGNING_PRIVATE_KEY: JSON.stringify({ keyId: "0123456789abcdef", pkcs8: otherKey, password: "pw" }) }), cliVersion: "2.12.4" }),
    /signature does not match/,
  );
});

test("sign-updater with SignPath: the Authenticode-signed file replaces the unsigned one before the updater signature", (t) => {
  const w = signWorld(t);
  const signedDir = mkdtempSync(path.join(w.dir, "signed-"));
  const signedPe = pe(["KERNEL32.dll"], [], true);
  writeFileSync(path.join(signedDir, w.asset), signedPe);
  const dir = w.release();
  R.signUpdater({ dir, signer: w.signer, signed: signedDir, signpath: true, settings: w.settings, env: w.env(), cliVersion: "2.12.4" });
  assert.deepEqual(readFileSync(path.join(dir, w.asset)), signedPe, "the release holds the signed bytes");
  R.writeManifest({ dir, settings: w.settings, pubDate: "2026-12-20T10:00:00Z" });
  assert.deepEqual(R.checkReleaseFiles({ dir, settings: w.settings }), [], "the .sig covers the signed file");
  // SignPath on without its output, off with it, or an output without a certificate: refused
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, signpath: true, settings: w.settings, env: w.env(), cliVersion: "2.12.4" }), /--signed <dir>.*is required/);
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, signed: signedDir, settings: w.settings, env: w.env(), cliVersion: "2.12.4" }), /only for SignPath runs/);
  const unsignedOut = mkdtempSync(path.join(w.dir, "unsigned-"));
  writeFileSync(path.join(unsignedOut, w.asset), pe(["KERNEL32.dll", "USER32.dll"]));
  assert.throws(() => R.signUpdater({ dir: w.release(), signer: w.signer, signed: unsignedOut, signpath: true, settings: w.settings, env: w.env(), cliVersion: "2.12.4" }), /carries no Authenticode signature/);
});
