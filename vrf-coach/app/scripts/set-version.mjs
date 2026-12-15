// Sets the app version everywhere the release gate reads it (P6-1d-prep): the nine places of version-files.mjs.
//   node vrf-coach/app/scripts/set-version.mjs 1.0.0-rc.1     rewrites every place (nothing else in the files changes)
//   node vrf-coach/app/scripts/set-version.mjs --check         lists every place; fails unless they agree (strict SemVer)
//   node vrf-coach/app/scripts/set-version.mjs --check 1.0.0   the same, and fails unless they are 1.0.0
// `--root <dir>` works on another copy of vrf-coach/ (tests use a temporary one).
// Exit codes: 0 done / all agree, 1 a place is missing or disagrees, 2 usage.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSemver } from "./release-config.mjs";
import { VERSION_PLACES, readVersions, writeVersion } from "./version-files.mjs";

const usage = (message) => {
  console.error(`set-version: ${message}\nusage: set-version.mjs <semver> | --check [<semver>] [--root <dir>]`);
  process.exit(2);
};
const opts = {};
for (let i = 0, args = process.argv.slice(2); i < args.length; i++) {
  const a = args[i];
  if (a === "--check") {
    if (opts.check) usage("--check given twice");
    opts.check = true;
  } else if (a === "--root") {
    if (opts.root !== undefined) usage("--root given twice");
    const value = args[++i];
    if (value === undefined || value === "" || value.startsWith("--")) usage("--root needs a value");
    opts.root = value;
  } else if (a.startsWith("-")) usage(`unknown option ${a}`);
  else if (opts.version !== undefined) usage(`unexpected argument ${JSON.stringify(a)}`);
  else opts.version = a;
}
if (!opts.check && opts.version === undefined) usage("give a version or --check");
if (opts.version !== undefined && !isSemver(opts.version))
  usage(`${JSON.stringify(opts.version)} is not a strict SemVer version (x.y.z or x.y.z-pre, no build metadata)`);
const root = path.resolve(opts.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "../.."));

try {
  if (opts.check) {
    const versions = readVersions(root);
    for (const p of VERSION_PLACES) console.log(`${String(versions[p.name] ?? "(missing)").padEnd(14)} ${p.name}`);
    const distinct = [...new Set(Object.values(versions))];
    if (distinct.length !== 1 || !isSemver(distinct[0])) {
      console.error(`set-version: the ${VERSION_PLACES.length} places disagree, are missing or are not strict SemVer`);
      process.exit(1);
    }
    if (opts.version !== undefined && distinct[0] !== opts.version) {
      console.error(`set-version: the version is ${distinct[0]}, not ${opts.version}`);
      process.exit(1);
    }
    console.log(`all ${VERSION_PLACES.length} places are ${distinct[0]}`);
  } else {
    const changed = writeVersion(root, opts.version);
    console.log(`version ${opts.version} in all ${VERSION_PLACES.length} places; files changed: ${changed.length ? changed.join(", ") : "none"}`);
  }
} catch (error) {
  console.error(`set-version: ${error.message}`);
  process.exit(1);
}
