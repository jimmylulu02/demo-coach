// Release helpers for the public repository's .github/workflows/release.yml (P6-1c; P6-1c-fix: the signing key never
// meets dependency code). The workflow stays thin: the rules for asset names, the updater signature, latest.json,
// checksums, the release notes and the draft release live here, with unit tests in tests/release-assets.test.ts.
//
// Job "build" (no secrets, no environment; also the whole of a manual dry run without "sign"):
//   gate                        release config check for this run (check-release-config.mjs); a tag run also checks
//                               that the release notes are ready, before the long build (a prerelease tag without
//                               notes of its own uses the final release's, with a release-candidate line on top)
//   build                       unsigned NSIS build (setup, then tauri build --locked; Riot images required)
//   check-binaries              the app and vrfkit executables need no Visual C++ runtime DLL
//   collect --out <dir>         the installer under its release asset name
// Job "sign" (environment "release"; only for a tag, or a manual run with "sign"):
//   key-check                   the signing key is configured: the job passes a boolean (DC_SIGNING_KEY_SET), never the key
//   signer-install --out <dir>  the pinned Tauri CLI alone, from package-lock.json (npm ci --ignore-scripts)
//   sign-updater --dir <dir> --signer <dir> [--signed <dir>]
//                               the only command that holds the key: takes SignPath's Authenticode-signed installer
//                               when SignPath is on (DC_SIGNPATH), signs the final file with the pinned CLI's
//                               `signer sign --app-version`, then verifies the .sig against the release public key
//   manifest --dir <dir>        latest.json and SHA256SUMS.txt for the signed installer, then the four-file check
//   verify --dir <dir>          the four-file check: exactly the installer, its .sig, latest.json and SHA256SUMS.txt, all
//                               consistent, the signature valid for the release key and version
// Job "publish" (tags only):
//   publish --dir <dir> --tag <tag>
//                               draft GitHub release (gh CLI) with the four files; GitHub's stored names and sizes checked
//
// Every command except sign-updater refuses to run while a signing key variable is set, so `npm ci`, the build and the
// PE check can never see it. Version, product name and public key come from the merged Windows release configuration
// (release-config.mjs), as in the release gate.
// Environment the workflow sets: GITHUB_EVENT_NAME, GITHUB_REF_NAME, GITHUB_REPOSITORY, DC_SIGN ("true" when this run
// signs), DC_SIGNPATH ("true" when SignPath signs the installer first), DC_SIGNING_KEY_SET (key-check only).
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isReleaseTag, releaseSettings } from "./release-config.mjs";

export const REPO = "jimmylulu02/demo-coach";
export const PLATFORM = "windows-x86_64";
const script = fileURLToPath(import.meta.url);
const app = path.resolve(path.dirname(script), "..");
const root = path.resolve(app, ".."); // vrf-coach/

export class UsageError extends Error {}
const fail = (message) => {
  throw Error(message);
};

// ---------- names ----------
/** The installer the Tauri bundler writes for Windows x64 (bundle/nsis/). */
export const tauriInstallerName = (productName, version) => `${productName}_${version}_x64-setup.exe`;
/** The name it is uploaded under: GitHub renames assets with spaces, so latest.json could not predict the URL. */
export function installerName(productName, version) {
  const name = tauriInstallerName(productName, version).replace(/ /g, "-");
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw Error(`release asset name ${JSON.stringify(name)} has characters GitHub would change`);
  return name;
}
export const downloadUrl = (tag, asset) => `https://github.com/${REPO}/releases/download/${tag}/${asset}`;
export const releasePage = (tag) => `https://github.com/${REPO}/releases/tag/${tag}`;
/** The four files of a release, in upload order. */
export const releaseFiles = (asset) => [asset, `${asset}.sig`, "latest.json", "SHA256SUMS.txt"];

// ---------- updater signature (minisign, as written by `tauri signer sign`) ----------
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const b64 = (s, what) => {
  const t = String(s).trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(t)) throw Error(`${what} is not base64`);
  return Buffer.from(t, "base64");
};
/** The public key from tauri.conf.json (base64 of a minisign .pub file): key id and Ed25519 key. */
export function parsePublicKey(pubkey) {
  const lines = b64(pubkey, "the updater public key").toString("utf8").trim().split(/\r?\n/);
  if (lines.length !== 2 || !lines[0].startsWith("untrusted comment:")) throw Error("the updater public key is not a minisign public key");
  const raw = b64(lines[1], "the updater public key line");
  if (raw.length !== 42 || raw.toString("latin1", 0, 2) !== "Ed") throw Error("the updater public key is not an Ed25519 minisign key");
  return { keyId: raw.subarray(2, 10), key: createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw.subarray(10)]), format: "der", type: "spki" }) };
}
/**
 * The .sig file (base64 of a minisign signature): signature, key id, trusted comment and its fields. A trusted comment
 * that repeats a field is refused: which of two `version:` values a reader takes is not defined.
 */
export function parseSignature(sigFile) {
  const lines = b64(sigFile, "the .sig file").toString("utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
  if (lines.length !== 4 || !lines[0].startsWith("untrusted comment:") || !lines[2].startsWith("trusted comment: "))
    throw Error("the .sig file is not a minisign signature");
  const sig = b64(lines[1], "the signature line");
  const alg = sig.toString("latin1", 0, 2);
  if (sig.length !== 74 || (alg !== "ED" && alg !== "Ed")) throw Error("the signature is not an Ed25519 minisign signature");
  const trusted = lines[2].slice("trusted comment: ".length);
  const fields = Object.create(null);
  for (const part of trusted.split("\t")) {
    const i = part.indexOf(":");
    if (i <= 0) continue;
    const name = part.slice(0, i);
    if (name in fields) throw Error(`the trusted comment repeats the field ${JSON.stringify(name)}`);
    fields[name] = part.slice(i + 1);
  }
  return { prehashed: alg === "ED", keyId: sig.subarray(2, 10), signature: sig.subarray(10), trusted, fields, global: b64(lines[3], "the global signature") };
}
/**
 * Checks an updater signature the way the updater plugin does, plus what the release needs: signed by the release key
 * (key id and both Ed25519 signatures), and the trusted comment binds the version (`requireSignedVersion`).
 * Returns a list of problems (empty = valid).
 */
export function checkUpdaterSignature({ data, sigFile, pubkey, version }) {
  const problems = [];
  let pk, sig;
  try {
    pk = parsePublicKey(pubkey);
    sig = parseSignature(sigFile);
  } catch (error) {
    return [error.message];
  }
  if (!sig.keyId.equals(pk.keyId))
    return [`signed with key ${Buffer.from(sig.keyId).reverse().toString("hex").toUpperCase()}, but tauri.conf.json holds key ${Buffer.from(pk.keyId).reverse().toString("hex").toUpperCase()}`];
  const message = sig.prehashed ? createHash("blake2b512").update(data).digest() : data;
  if (!verifySignature(null, message, pk.key, sig.signature)) problems.push("the signature does not match the file");
  if (!verifySignature(null, Buffer.concat([sig.signature, Buffer.from(sig.trusted, "utf8")]), pk.key, sig.global))
    problems.push("the trusted comment's signature does not match");
  if (version !== undefined && sig.fields.version !== version)
    problems.push(`the trusted comment carries version ${JSON.stringify(sig.fields.version ?? null)}, not ${version}`);
  return problems;
}

// ---------- latest.json, checksums, notes ----------
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
/** Tauri's static updater manifest for one Windows x64 installer. */
export function latestJson({ version, tag, asset, signature, pubDate, productName = "Demo Coach for Valorant" }) {
  if (!/^[A-Za-z0-9._-]+$/.test(asset)) throw Error(`asset name ${JSON.stringify(asset)} is not URL-safe`);
  if (tag !== `v${version}`) throw Error(`tag ${tag} does not match version ${version}`);
  if (!RFC3339_UTC.test(pubDate)) throw Error(`pub_date ${pubDate} is not RFC 3339 UTC`);
  return {
    version,
    // The app shows this as plain text (Settings → About): a link to the full bilingual notes.
    notes: `${productName} ${version}\nRelease notes / 发布说明: ${releasePage(tag)}`,
    pub_date: pubDate,
    platforms: { [PLATFORM]: { signature: String(signature).trim(), url: downloadUrl(tag, asset) } },
  };
}
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
/** SHA256SUMS.txt in the coreutils format (`sha256sum -c` and PowerShell `Get-FileHash` compare against it). */
export function sha256sums(files) {
  return (
    Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, data]) => `${sha256(data)}  ${name}`)
      .join("\n") + "\n"
  );
}
// Filled from the built installer by `publish`; every other placeholder must be filled in the notes before the tag.
export const FILLED_BY_WORKFLOW = ["EXE_FILE_NAME", "EXE_SHA256"];
/** The release body: the notes file without its HTML comments, with the installer name and checksum filled in. */
export function releaseBody(notes, { asset, digest }) {
  const problems = [];
  for (const m of notes.matchAll(/<!--([\s\S]*?)-->/g))
    if (/\bP6-\d|\bTODO\b|PLACEHOLDER/i.test(m[1])) problems.push(`an open release-step comment: ${m[1].trim().split("\n")[0].slice(0, 80)}`);
  const body = notes
    .replace(/<!--[\s\S]*?-->\n?/g, "")
    .replace(/\{\{EXE_FILE_NAME\}\}/g, asset)
    .replace(/\{\{EXE_SHA256\}\}/g, digest)
    .replace(/^\n+/, "");
  for (const m of new Set(body.match(/\{\{[^}\n]*\}\}/g) ?? [])) problems.push(`placeholder ${m} is not filled`);
  if (problems.length) throw Error(`release notes not ready:\n- ${problems.join("\n- ")}`);
  return body;
}
// P6-1d-prep: a prerelease tag vX.Y.Z-<pre> without notes of its own uses the final release's notes, with one fixed line
// on top of each language part, so a release candidate can never be mistaken for the release.
/** The line under each language part's heading of a prerelease that borrows the final release's notes. */
export const PRERELEASE_BANNER = {
  en: (final) => `**Release candidate for testing.** Not for general use; the final release is ${final}.`,
  "zh-CN": (final) => `**候选测试版。** 不供一般使用；正式版是 ${final}。`,
};
/**
 * The notes file of a tag (relative to vrf-coach/): its own RELEASE_NOTES_<tag>.md when present; for a prerelease tag
 * without one, the final release's file, with `final` set to the final tag (the body then gets the banner).
 */
export function notesSource(tag, rootDir = root) {
  if (!isReleaseTag(tag)) throw Error(`tag ${JSON.stringify(tag)} is not v<version> (strict SemVer, no build metadata)`);
  const own = `docs/public/RELEASE_NOTES_${tag}.md`;
  if (existsSync(path.join(rootDir, own))) return { file: own, final: undefined };
  const dash = tag.indexOf("-");
  if (dash < 0) throw Error(`no release notes ${own}`);
  const final = tag.slice(0, dash);
  const base = `docs/public/RELEASE_NOTES_${final}.md`;
  if (!existsSync(path.join(rootDir, base))) throw Error(`no release notes ${own} or ${base} (prerelease ${tag} of ${final})`);
  return { file: base, final };
}
const HAN = /[\u4e00-\u9fff]/;
/** A release body with the prerelease banner under its English and its Chinese `# ` heading (exactly one of each). */
export function prereleaseBody(body, final) {
  const headings = [...body.matchAll(/^# .*$/gm)];
  const zh = headings.filter((h) => HAN.test(h[0])).length;
  if (zh !== 1 || headings.length !== 2)
    throw Error(`the prerelease banner needs one English and one Chinese part, each under one "# " heading; the notes have ${headings.length} headings, ${zh} Chinese`);
  let out = body;
  for (const h of headings.reverse()) {
    const at = h.index + h[0].length;
    out = `${out.slice(0, at)}\n\n${PRERELEASE_BANNER[HAN.test(h[0]) ? "zh-CN" : "en"](final)}${out.slice(at)}`;
  }
  return out;
}
/** The release body of a tag (the gate checks it with a dummy checksum; publish uploads it). */
export function notesBody(tag, fill, rootDir = root) {
  const { file, final } = notesSource(tag, rootDir);
  const body = releaseBody(readFileSync(path.join(rootDir, file), "utf8"), fill);
  return final ? prereleaseBody(body, final) : body;
}
/** The gate's notes check, before the long build: the body the release will get must be ready. Returns its source. */
export function gateNotes(tag, { productName, version }, rootDir = root) {
  notesBody(tag, { asset: installerName(productName, version), digest: "0".repeat(64) }, rootDir);
  return notesSource(tag, rootDir);
}

// ---------- the four release files ----------
const listDir = (dir) => readdirSync(dir).sort();
/**
 * The four-file check: `dir` holds exactly the installer, its .sig, latest.json and SHA256SUMS.txt; the signature is
 * valid for the release key and version; latest.json is the manifest for exactly this installer and signature; the
 * checksums match. Returns a list of problems (empty = valid).
 */
export function checkReleaseFiles({ dir, settings }) {
  const { productName, version, pubkey } = settings;
  const asset = installerName(productName, version);
  const want = releaseFiles(asset);
  const have = listDir(dir);
  if (JSON.stringify(have) !== JSON.stringify([...want].sort()))
    return [`the release folder must hold exactly ${want.join(", ")}; it holds ${have.join(", ") || "nothing"}`];
  const exe = readFileSync(path.join(dir, asset));
  const sigBytes = readFileSync(path.join(dir, `${asset}.sig`));
  const latest = readFileSync(path.join(dir, "latest.json"));
  const problems = checkUpdaterSignature({ data: exe, sigFile: sigBytes.toString("utf8"), pubkey, version }).map((p) => `${asset}.sig: ${p}`);
  let manifest;
  try {
    manifest = JSON.parse(latest.toString("utf8"));
  } catch {
    problems.push("latest.json is not JSON");
  }
  if (manifest) {
    let expected;
    try {
      expected = latestJson({ version, tag: `v${version}`, asset, signature: sigBytes.toString("utf8"), pubDate: String(manifest.pub_date), productName });
    } catch (error) {
      problems.push(`latest.json: ${error.message}`);
    }
    if (expected && JSON.stringify(manifest) !== JSON.stringify(expected))
      problems.push(`latest.json is not the manifest for ${asset} version ${version} with this .sig`);
  }
  const sums = readFileSync(path.join(dir, "SHA256SUMS.txt"), "utf8");
  if (sums !== sha256sums({ [asset]: exe, [`${asset}.sig`]: sigBytes, "latest.json": latest }))
    problems.push("SHA256SUMS.txt does not list the installer, its .sig and latest.json with their checksums");
  return problems;
}
/** Writes latest.json and SHA256SUMS.txt next to the signed installer, then runs the four-file check. */
export function writeManifest({ dir, settings, pubDate = new Date().toISOString().replace(/\.\d+Z$/, "Z") }) {
  const { productName, version } = settings;
  const asset = installerName(productName, version);
  const have = listDir(dir);
  if (JSON.stringify(have) !== JSON.stringify([asset, `${asset}.sig`].sort()))
    throw Error(`expected only ${asset} and its .sig in the release folder; it holds ${have.join(", ") || "nothing"}`);
  const exe = readFileSync(path.join(dir, asset));
  const sigBytes = readFileSync(path.join(dir, `${asset}.sig`));
  const latest = JSON.stringify(latestJson({ version, tag: `v${version}`, asset, signature: sigBytes.toString("utf8"), pubDate, productName }), null, 2) + "\n";
  writeFileSync(path.join(dir, "latest.json"), latest);
  writeFileSync(path.join(dir, "SHA256SUMS.txt"), sha256sums({ [asset]: exe, [`${asset}.sig`]: sigBytes, "latest.json": Buffer.from(latest) }));
  const problems = checkReleaseFiles({ dir, settings });
  if (problems.length) throw Error(`release files:\n- ${problems.join("\n- ")}`);
}

// ---------- signing (the only place the key is used) ----------
export const KEY_VARS = ["TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY_PATH"];
/** Names of signing key variables present in `env` (Windows variable names are case-insensitive). */
export const keyVarsIn = (env) => Object.keys(env).filter((k) => KEY_VARS.includes(k.toUpperCase()));
export function assertNoKey(env, command) {
  const found = keyVarsIn(env);
  if (found.length) throw Error(`${command} must not see the signing key, but ${found.join(", ")} is set: only the sign-updater step may hold it`);
}
const SIGNER_ENV = ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LANG", "LC_ALL"];
/** The signer's environment: the key, its password and the few variables a process needs; nothing else. */
export function signerEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (SIGNER_ENV.includes(k.toUpperCase()) && v !== undefined) out[k] = v;
  out.TAURI_SIGNING_PRIVATE_KEY = env.TAURI_SIGNING_PRIVATE_KEY;
  out.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? ""; // never an interactive prompt
  out.CI = "true";
  return out;
}
const CLI = "@tauri-apps/cli";
/** The pinned Tauri CLI from package-lock.json: a one-dependency project for `npm ci` (the CLI and its platform builds). */
export function signerProject(lock) {
  const pkgs = lock?.packages ?? {};
  const pinned = (name) => {
    const e = pkgs[`node_modules/${name}`];
    if (!e?.version || !/^https:\/\/registry\.npmjs\.org\//.test(e.resolved ?? "") || !/^sha512-/.test(e.integrity ?? ""))
      throw Error(`package-lock.json pins no ${name} from the npm registry with a sha512 integrity`);
    const { dev, devOptional, peer, ...rest } = e;
    return rest;
  };
  const cli = pinned(CLI);
  if (Object.keys(cli.dependencies ?? {}).length) throw Error(`${CLI} ${cli.version} has dependencies the signer project does not pin`);
  const name = "dc-updater-signer";
  const packages = { "": { name, version: "0.0.0", dependencies: { [CLI]: cli.version } }, [`node_modules/${CLI}`]: cli };
  for (const [dep, version] of Object.entries(cli.optionalDependencies ?? {})) {
    const e = pinned(dep);
    if (e.version !== version) throw Error(`package-lock.json pins ${dep} ${e.version}, ${CLI} wants ${version}`);
    packages[`node_modules/${dep}`] = { ...e, optional: true };
  }
  return {
    version: cli.version,
    pkg: { name, version: "0.0.0", private: true, dependencies: { [CLI]: cli.version } },
    lock: { name, version: "0.0.0", lockfileVersion: 3, requires: true, packages },
  };
}
const appLock = () => JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8"));
/** The installed signer's entry point, after checking it is the pinned version. */
function signerCli(signer, version) {
  const pkg = path.join(signer, "node_modules", CLI, "package.json");
  const cli = path.join(signer, "node_modules", CLI, "tauri.js");
  if (!existsSync(pkg) || !existsSync(cli)) throw Error(`no ${CLI} in the signer folder: run signer-install first`);
  const installed = JSON.parse(readFileSync(pkg, "utf8")).version;
  if (installed !== version) throw Error(`the signer folder holds ${CLI} ${installed}, package-lock.json pins ${version}`);
  return cli;
}
/**
 * Signs the final installer for the updater. With SignPath on, the Authenticode-signed installer from `signed` replaces
 * the unsigned one first, so the .sig covers the bytes users download. The signer runs with signerEnv only. The new .sig
 * is verified against the release public key and version before the command succeeds.
 */
export function signUpdater({ dir, signer, signed, signpath, settings, env, cliVersion }) {
  const { productName, version, pubkey } = settings;
  const asset = installerName(productName, version);
  const file = path.join(dir, asset);
  if (signpath && !signed) throw new UsageError("SignPath is on (DC_SIGNPATH): --signed <dir> with its signed installer is required");
  if (!signpath && signed) throw new UsageError("--signed is only for SignPath runs (DC_SIGNPATH=true)");
  if (!env.TAURI_SIGNING_PRIVATE_KEY) throw Error("TAURI_SIGNING_PRIVATE_KEY is empty: the sign step needs the release secret");
  const have = listDir(dir);
  if (JSON.stringify(have) !== JSON.stringify([asset])) throw Error(`expected only ${asset} in the release folder; it holds ${have.join(", ") || "nothing"}`);
  const cli = signerCli(signer, cliVersion);
  if (signed) {
    const from = path.join(signed, asset);
    if (!existsSync(from)) throw Error(`SignPath returned no ${asset}`);
    const before = readFileSync(file);
    const after = readFileSync(from);
    if (after.equals(before) || !peInfo(after).signed) throw Error(`${asset} from SignPath carries no Authenticode signature`);
    copyFileSync(from, file);
  }
  const r = spawnSync(process.execPath, [cli, "signer", "sign", "--app-version", version, file], {
    cwd: signer,
    env: signerEnv(env),
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (r.status !== 0) throw Error(`tauri signer sign failed (${r.status ?? r.signal})`);
  if (!existsSync(`${file}.sig`)) throw Error(`tauri signer sign wrote no ${asset}.sig`);
  const problems = checkUpdaterSignature({ data: readFileSync(file), sigFile: readFileSync(`${file}.sig`, "utf8"), pubkey, version });
  if (problems.length) throw Error(`updater signature of ${asset}:\n- ${problems.join("\n- ")}`);
  console.log(`updater signature made over the ${signed ? "Authenticode-signed " : ""}installer and verified against the release public key (version ${version})`);
}

// ---------- Windows executables ----------
/**
 * DLL names a PE file imports (normal and delay-loaded) and whether it carries an Authenticode certificate table.
 * Every structure is bounds-checked against its directory size, its section's file data and the file; a malformed
 * table is refused instead of read past.
 */
export function peInfo(buf) {
  const bad = (m) => fail(`not a valid PE file: ${m}`);
  const u16 = (o) => (o >= 0 && o + 2 <= buf.length ? buf.readUInt16LE(o) : bad(`read past the end at 0x${o.toString(16)}`));
  const u32 = (o) => (o >= 0 && o + 4 <= buf.length ? buf.readUInt32LE(o) : bad(`read past the end at 0x${o.toString(16)}`));
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) bad("no MZ header");
  const pe = u32(0x3c);
  if (pe + 24 > buf.length || u32(pe) !== 0x4550) bad("no PE signature");
  const coff = pe + 4;
  const count = u16(coff + 2);
  const optSize = u16(coff + 16);
  const opt = coff + 20;
  if (opt + optSize > buf.length) bad("the optional header runs past the end of the file");
  const magic = u16(opt);
  const plus = magic === 0x20b ? true : magic === 0x10b ? false : bad("unknown optional header");
  const dirsAt = opt + (plus ? 112 : 96);
  if (dirsAt > opt + optSize) bad("the optional header is too short");
  const dirCount = u32(opt + (plus ? 108 : 92));
  if (dirCount > 16 || dirsAt + dirCount * 8 > opt + optSize) bad(`${dirCount} data directories do not fit the optional header`);
  const imageBase = plus ? Number(buf.readBigUInt64LE(opt + 24)) : u32(opt + 28);
  const dir = (i) => (i < dirCount ? { rva: u32(dirsAt + i * 8), size: u32(dirsAt + i * 8 + 4) } : { rva: 0, size: 0 });
  if (count < 1 || count > 96) bad(`${count} sections`);
  const secAt = opt + optSize;
  if (secAt + count * 40 > buf.length) bad("the section table runs past the end of the file");
  const sections = [];
  for (let i = 0, s = secAt; i < count; i++, s += 40) {
    const sec = { va: u32(s + 12), vsize: u32(s + 8), rawSize: u32(s + 16), raw: u32(s + 20) };
    if (sec.rawSize && sec.raw + sec.rawSize > buf.length) bad(`section ${i} runs past the end of the file`);
    sections.push(sec);
  }
  // The file offset of `len` bytes at `rva`, all inside one section's file data.
  const at = (rva, len, what) => {
    const s = sections.find((x) => rva >= x.va && rva - x.va < x.rawSize);
    if (!s) bad(`${what} (RVA 0x${rva.toString(16)}) is outside every section's file data`);
    if (rva - s.va + len > s.rawSize) bad(`${what} runs past the end of its section`);
    return { off: s.raw + (rva - s.va), end: s.raw + s.rawSize };
  };
  const dllName = (rva, what) => {
    const { off, end } = at(rva, 1, what);
    const nul = buf.indexOf(0, off);
    if (nul < 0 || nul >= end) bad(`${what} is not terminated inside its section`);
    const name = buf.toString("latin1", off, nul);
    if (!/^[\x21-\x7e]{1,255}$/.test(name)) bad(`${what} is not a DLL name`);
    return name;
  };
  // Descriptor tables end with an all-zero entry. Linkers count it in the directory size, some do not: the table may
  // run one entry past the size, never further.
  const table = (index, entry, what, read) => {
    const d = dir(index);
    if (!d.rva && !d.size) return;
    if (!d.rva || d.size < entry) bad(`the ${what} directory (RVA 0x${d.rva.toString(16)}, ${d.size} bytes) is malformed`);
    for (let i = 0, n = Math.floor(d.size / entry); i <= n; i++) {
      const { off } = at(d.rva + i * entry, entry, `${what} entry ${i}`);
      if (buf.subarray(off, off + entry).every((b) => b === 0)) return;
      read(off, i);
    }
    bad(`the ${what} table has no terminating entry within its directory`);
  };
  const imports = [];
  table(1, 20, "import", (off, i) => {
    const name = buf.readUInt32LE(off + 12);
    if (!name) bad(`import entry ${i} has no DLL name`);
    imports.push(dllName(name, `import entry ${i}'s DLL name`));
  });
  table(13, 32, "delay-load import", (off, i) => {
    const attributes = buf.readUInt32LE(off);
    const name = buf.readUInt32LE(off + 4);
    if (!name) bad(`delay-load entry ${i} has no DLL name`);
    // attribute bit 0 set: RVAs (every current linker); clear: the old Visual C++ 6 form with virtual addresses
    const rva = attributes & 1 ? name : name >= imageBase ? name - imageBase : name;
    imports.push(dllName(rva, `delay-load entry ${i}'s DLL name`));
  });
  // The certificate table's "RVA" is a file offset; WIN_CERTIFICATE: length, revision 0x0200, type 2 (PKCS#7).
  const cert = dir(4);
  let signed = false;
  if (cert.rva || cert.size) {
    if (cert.size < 8 || cert.rva < secAt + count * 40 || cert.rva + cert.size > buf.length) bad("the certificate table lies outside the file");
    const length = u32(cert.rva);
    if (length < 8 || length > cert.size || u16(cert.rva + 4) !== 0x0200 || u16(cert.rva + 6) !== 0x0002) bad("the certificate table is malformed");
    signed = true;
  }
  return { imports, signed };
}
// The Visual C++ runtime DLLs are not part of Windows (the Universal CRT, api-ms-win-crt-*.dll / ucrtbase.dll, is).
export const VC_RUNTIME_DLL = /^(vcruntime\d+(_\d+)?d?|msvcp\d+(_[a-z0-9_]+)?d?|ucrtbased|msvcr\d+d?|concrt\d+|vccorlib\d+|vcomp\d+d?|vcamp\d+d?)\.dll$/i;
export const vcRuntimeImports = (buf) => peInfo(buf).imports.filter((n) => VC_RUNTIME_DLL.test(n));

// ---------- the run ----------
const home = () =>
  process.env.VRF_COACH_HOME ||
  (process.platform === "win32" ? path.join(process.env.LOCALAPPDATA ?? "", "vrf-coach") : path.join(homedir(), ".vrf-coach"));
const targetDir = () => process.env.CARGO_TARGET_DIR || path.join(home(), "cargo-target");
const settings = () => releaseSettings(root);
/** Strict options: each known option once, always with a value; no positional arguments. */
export function parseOptions(args, allowed, required = []) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!allowed.includes(a)) throw new UsageError(a.startsWith("-") ? `unknown option ${a}` : `unexpected argument ${JSON.stringify(a)}`);
    if (out[a] !== undefined) throw new UsageError(`${a} given twice`);
    const v = args[++i];
    if (v === undefined || v === "" || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
    out[a] = v;
  }
  for (const r of required) if (out[r] === undefined) throw new UsageError(`${r} <value> is required`);
  return out;
}
function run(command, args, opts = {}) {
  console.log(`> ${path.basename(command)} ${args.join(" ")}`);
  const r = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32" && /\.cmd$/.test(command), ...opts });
  if (r.status !== 0) throw Error(`${path.basename(command)} failed (${r.status ?? r.signal})`);
}
function capture(command, args) {
  const r = spawnSync(command, args, { encoding: "utf8", env: process.env });
  if (r.status !== 0) throw Error(`${command} ${args[0]} ${args[1] ?? ""} failed: ${r.stderr.trim()}`);
  return r.stdout;
}
/** What this workflow run is: a tag release (signed), or a manual dry run (signed only when asked). */
export function runKind(env = process.env) {
  if (env.GITHUB_EVENT_NAME === "push") {
    const tag = env.GITHUB_REF_NAME ?? "";
    if (!isReleaseTag(tag)) throw Error(`tag ${JSON.stringify(tag)} is not v<version> (strict SemVer, no build metadata)`);
    return { tag, sign: true, publish: true };
  }
  return { tag: undefined, sign: env.DC_SIGN === "true", publish: false };
}

const commands = {
  gate(args) {
    parseOptions(args, []);
    const kind = runKind();
    run(process.execPath, [path.join(app, "scripts/check-release-config.mjs"), ...(kind.tag ? ["--tag", kind.tag] : kind.sign ? [] : ["--structure"])]);
    if (kind.tag) {
      const { file, final } = gateNotes(kind.tag, settings());
      console.log(`release notes for ${kind.tag} are ready: ${file}${final ? ` with the release-candidate banner (final release ${final})` : ""}`);
    }
  },
  build(args) {
    parseOptions(args, []);
    const runner = path.join(app, "scripts/run.mjs");
    const env = { ...process.env, DC_RIOT_IMAGES_REQUIRE: "1", STATIC_VCRUNTIME: "true" };
    run(process.execPath, [runner, "setup"], { env });
    run(process.execPath, [runner, "tauri", "build", "--bundles", "nsis", "--", "--locked"], { env });
  },
  "check-binaries"(args) {
    parseOptions(args, []);
    const release = path.join(targetDir(), "release");
    // tauri-build copies the sidecar next to the app as vrfkit.exe; the staged original keeps the target triple.
    const sidecar = [path.join(release, "vrfkit.exe"), path.join(home(), "app-workspace/vrf-coach/app/src-tauri/binaries/vrfkit-x86_64-pc-windows-msvc.exe")];
    const files = [path.join(release, "demo-coach.exe"), sidecar.find((f) => existsSync(f)) ?? sidecar[0]];
    const problems = [];
    for (const f of files) {
      if (!existsSync(f)) {
        problems.push(`${path.basename(f)} not found in ${release}`);
        continue;
      }
      const info = peInfo(readFileSync(f));
      const vc = info.imports.filter((n) => VC_RUNTIME_DLL.test(n));
      console.log(`${path.basename(f)} imports: ${info.imports.join(", ")}`);
      if (vc.length) problems.push(`${path.basename(f)} needs ${vc.join(", ")}, which a clean Windows does not have`);
    }
    if (problems.length) throw Error(problems.join("\n"));
    console.log("The app and vrfkit link the Visual C++ runtime statically.");
  },
  collect(args) {
    const out = path.resolve(parseOptions(args, ["--out"], ["--out"])["--out"]);
    const { productName, version } = settings();
    const nsis = path.join(targetDir(), "release/bundle/nsis");
    const built = readdirSync(nsis).filter((f) => f.endsWith("-setup.exe"));
    const expected = tauriInstallerName(productName, version);
    if (built.length !== 1 || built[0] !== expected) throw Error(`expected one installer ${expected} in ${nsis}, found: ${built.join(", ") || "none"}`);
    if (existsSync(path.join(nsis, `${expected}.sig`)))
      throw Error(`the build wrote ${expected}.sig: the bundler must not sign (bundle.createUpdaterArtifacts stays unset)`);
    mkdirSync(out, { recursive: true });
    if (readdirSync(out).length) throw Error(`${out} is not empty`);
    const asset = installerName(productName, version);
    copyFileSync(path.join(nsis, expected), path.join(out, asset));
    console.log(`collected ${asset} (unsigned)`);
  },
  "key-check"(args) {
    parseOptions(args, []);
    if (process.env.DC_SIGNING_KEY_SET !== "true")
      throw Error("the release environment has no TAURI_SIGNING_PRIVATE_KEY secret: add the release secrets (P6-1d), or run the dry run without signing");
    console.log("the release signing key is configured");
  },
  "signer-install"(args) {
    const out = path.resolve(parseOptions(args, ["--out"], ["--out"])["--out"]);
    const project = signerProject(appLock());
    mkdirSync(out, { recursive: true });
    if (readdirSync(out).length) throw Error(`${out} is not empty`);
    writeFileSync(path.join(out, "package.json"), JSON.stringify(project.pkg, null, 2) + "\n");
    writeFileSync(path.join(out, "package-lock.json"), JSON.stringify(project.lock, null, 2) + "\n");
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    run(npm, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: out });
    signerCli(out, project.version);
    console.log(`${CLI} ${project.version} installed for signing (nothing else)`);
  },
  "sign-updater"(args) {
    const o = parseOptions(args, ["--dir", "--signer", "--signed"], ["--dir", "--signer"]);
    signUpdater({
      dir: path.resolve(o["--dir"]),
      signer: path.resolve(o["--signer"]),
      signed: o["--signed"] && path.resolve(o["--signed"]),
      signpath: process.env.DC_SIGNPATH === "true",
      settings: settings(),
      env: process.env,
      cliVersion: signerProject(appLock()).version,
    });
  },
  manifest(args) {
    const dir = path.resolve(parseOptions(args, ["--dir"], ["--dir"])["--dir"]);
    writeManifest({ dir, settings: settings() });
    console.log(`latest.json and SHA256SUMS.txt written; the four release files check out`);
  },
  verify(args) {
    const dir = path.resolve(parseOptions(args, ["--dir"], ["--dir"])["--dir"]);
    const problems = checkReleaseFiles({ dir, settings: settings() });
    if (problems.length) throw Error(`release files:\n- ${problems.join("\n- ")}`);
    console.log("the four release files check out: installer, .sig (release key, version), latest.json, SHA256SUMS.txt");
  },
  publish(args) {
    const o = parseOptions(args, ["--dir", "--tag"], ["--dir", "--tag"]);
    const dir = path.resolve(o["--dir"]);
    const tag = o["--tag"];
    if (process.env.GITHUB_REPOSITORY !== REPO) throw Error(`releases are published from ${REPO} only (this is ${process.env.GITHUB_REPOSITORY})`);
    const s = settings();
    if (tag !== `v${s.version}`) throw Error(`tag ${tag} does not match version ${s.version}`);
    const problems = checkReleaseFiles({ dir, settings: s });
    if (problems.length) throw Error(`release files:\n- ${problems.join("\n- ")}`);
    const asset = installerName(s.productName, s.version);
    const files = releaseFiles(asset);
    const body = notesBody(tag, { asset, digest: sha256(readFileSync(path.join(dir, asset))) });
    const notesDir = mkdtempSync(path.join(process.env.RUNNER_TEMP || tmpdir(), "dc-notes-"));
    const bodyFile = path.join(notesDir, "release-notes.md");
    writeFileSync(bodyFile, body);
    if (spawnSync("gh", ["release", "view", tag, "--repo", REPO], { encoding: "utf8" }).status === 0)
      throw Error(`a release for ${tag} already exists: delete the draft first if this run should replace it`);
    run("gh", [
      "release", "create", tag, "--repo", REPO, "--draft", "--verify-tag", ...(tag.includes("-") ? ["--prerelease"] : []),
      "--title", `${s.productName} ${s.version}`, "--notes-file", bodyFile,
      ...files.map((f) => path.join(dir, f)),
    ]);
    rmSync(notesDir, { recursive: true, force: true });
    // what GitHub stored: exactly the four names (latest.json predicted the installer's URL) and sizes
    const final = JSON.parse(capture("gh", ["release", "view", tag, "--repo", REPO, "--json", "assets,isDraft"]));
    const want = Object.fromEntries(files.map((f) => [f, readFileSync(path.join(dir, f)).length]));
    const have = Object.fromEntries(final.assets.map((a) => [a.name, a.size]));
    if (!final.isDraft || JSON.stringify(Object.keys(have).sort()) !== JSON.stringify(Object.keys(want).sort()) || Object.entries(want).some(([k, v]) => have[k] !== v))
      throw Error(`the draft release does not hold exactly the four files: ${JSON.stringify(have)}; delete the draft and rerun`);
    console.log(`draft release ${tag} ready: ${files.join(", ")}. Publish it on GitHub after the checks (P6-1d).`);
  },
};
export const COMMANDS = Object.keys(commands);

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (!Object.hasOwn(commands, command ?? "")) throw new UsageError(`usage: release-assets.mjs ${COMMANDS.join(" | ")}`);
    if (command !== "sign-updater") assertNoKey(process.env, command);
    commands[command](args);
  } catch (error) {
    console.error(`release-assets: ${error.message}`);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}
