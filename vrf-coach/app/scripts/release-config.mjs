// The configuration the Tauri CLI builds the Windows release from, shared by check-release-config.mjs (the gate) and
// release-assets.mjs (names, version and public key of the release files), so both read the same values (P6-1c-fix).
//
// The CLI merges tauri.conf.json with tauri.windows.conf.json when present (RFC 7396 JSON Merge Patch). The release adds
// no --config file: the bundler never signs (release-assets.mjs sign-updater does, after the build). The Windows file
// may not change what names and verifies the release (version, product name, binary name, identifier, the updater
// plugin), so the base file alone decides them.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Strict SemVer 2.0.0 without build metadata (`+…` has no place in a tag, an asset name or the updater's comparison). */
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
export const isSemver = (v) => typeof v === "string" && SEMVER.test(v);
/** A release tag: `v` + a strict SemVer version. */
export const isReleaseTag = (t) => typeof t === "string" && t.startsWith("v") && isSemver(t.slice(1));

/** RFC 7396 JSON Merge Patch: what the Tauri CLI applies for platform files. */
export function mergePatch(target, patch) {
  if (patch === null || typeof patch !== "object" || Array.isArray(patch)) return patch;
  const out = target !== null && typeof target === "object" && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

export const SRC_TAURI = "app/src-tauri";
export const BASE_FILE = `${SRC_TAURI}/tauri.conf.json`;
export const WINDOWS_FILE = `${SRC_TAURI}/tauri.windows.conf.json`;
/** Gone since P6-1c-fix: the bundler never signs, so there is no release --config file. */
export const OLD_RELEASE_FILE = `${SRC_TAURI}/tauri.release.conf.json`;
/** Config formats this module does not read; the CLI would merge them too, so they must not exist. */
export const UNREAD_FILES = ["tauri.conf.json5", "Tauri.toml", "tauri.windows.conf.json5", "Tauri.windows.toml"].map((f) => `${SRC_TAURI}/${f}`);
/** Keys the Windows file may not set: they name and verify the release. */
export const PINNED = [["version"], ["productName"], ["mainBinaryName"], ["identifier"], ["plugins", "updater"]];

const get = (obj, keys) => keys.reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
const has = (obj, keys) => {
  const parent = get(obj, keys.slice(0, -1));
  return !!parent && typeof parent === "object" && Object.prototype.hasOwnProperty.call(parent, keys.at(-1));
};

/**
 * Reads the Windows release configuration from a copy of vrf-coach/ (`root`).
 * Returns { base, windows, merged, problems }; `problems` lists what makes the configuration unusable for a release.
 */
export function windowsConfig(root) {
  const read = (rel) => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
  const problems = [];
  const base = read(BASE_FILE);
  const windows = existsSync(path.join(root, WINDOWS_FILE)) ? read(WINDOWS_FILE) : {};
  for (const f of UNREAD_FILES) if (existsSync(path.join(root, f))) problems.push(`${f} exists: the release checks read only the JSON configs`);
  if (existsSync(path.join(root, OLD_RELEASE_FILE)))
    problems.push(`${OLD_RELEASE_FILE} exists: the bundler never signs; release-assets.mjs sign-updater makes the updater signature after the build`);
  for (const keys of PINNED)
    if (has(windows, keys)) problems.push(`${WINDOWS_FILE} sets ${keys.join(".")}: only ${BASE_FILE} may (it names and verifies the release)`);
  const merged = mergePatch(base, windows);
  if (!isSemver(merged.version)) problems.push(`version ${JSON.stringify(merged.version ?? null)} in ${BASE_FILE} is not a strict SemVer version (x.y.z or x.y.z-pre, no build metadata)`);
  if (typeof merged.productName !== "string" || !merged.productName) problems.push(`productName is missing from ${BASE_FILE}`);
  if (merged.mainBinaryName !== undefined) problems.push(`mainBinaryName is set: check-binaries expects demo-coach.exe (the Cargo package name)`);
  return { base, windows, merged, problems };
}

/** What release-assets.mjs needs: product name, version and updater public key of the Windows release. Throws on a problem. */
export function releaseSettings(root) {
  const { merged, problems } = windowsConfig(root);
  if (problems.length) throw Error(`the release configuration is not usable:\n- ${problems.join("\n- ")}`);
  return { productName: merged.productName, version: merged.version, pubkey: String(merged.plugins?.updater?.pubkey ?? "") };
}
