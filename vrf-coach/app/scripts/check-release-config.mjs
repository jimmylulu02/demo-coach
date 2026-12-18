// Release gate (P6-1a; P6-1c: merged config, --structure; P6-1c-fix: no release --config file, strict SemVer, strict
// arguments). The release workflow runs it (through release-assets.mjs gate) before building a release:
//   node vrf-coach/app/scripts/check-release-config.mjs --tag v1.0.0
// It fails while the updater public key is still the placeholder (and, with --tag, while the support e-mail address in
// app/src/support.json is a placeholder or unusable: POL-1b; null, no mailbox, passes: POL-1c; and while its "form" is
// not exactly the public repository's feedback form: POL-1c fix 1), when the version files disagree (or differ from
// the tag), and when the updater or bundle settings drift from the release decisions (manual check of a signed
// version from GitHub Releases, passive Windows install, NSIS only, no updater artifacts from the bundler).
// The rules are checked on the configuration the Tauri CLI builds the Windows release from (release-config.mjs): the
// base config merged with tauri.windows.conf.json when present. The bundler never signs: release-assets.mjs
// sign-updater makes the updater signature after the build, so the build never sees the signing key, and
// tauri.release.conf.json must not exist.
// Local development and test builds never run it and need no signing key.
// `--structure` checks everything except the updater key (CI runs it on every push: the key exists only from P6-1d).
// `--root <dir>` checks another copy of vrf-coach/ (tests use a temporary one).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isReleaseTag, isSemver, windowsConfig } from "./release-config.mjs";
import { formProblem, parseSupport, SUPPORT_FILE, supportProblem } from "./support-address.mjs";
import { readVersions } from "./version-files.mjs";

const usage = (message) => {
  console.error(`check-release-config: ${message}`);
  process.exit(2);
};
// Strict arguments: known options once each, every value present, nothing else.
const opts = {};
for (let i = 0, args = process.argv.slice(2); i < args.length; i++) {
  const a = args[i];
  if (a === "--structure") {
    if (opts.structure) usage("--structure given twice");
    opts.structure = true;
  } else if (a === "--root" || a === "--tag") {
    const key = a.slice(2);
    if (opts[key] !== undefined) usage(`${a} given twice`);
    const value = args[++i];
    if (value === undefined || value === "" || value.startsWith("--")) usage(`${a} needs a value`);
    opts[key] = value;
  } else if (a.startsWith("-")) usage(`unknown option ${a}`);
  else usage(`unexpected argument ${JSON.stringify(a)}`);
}
const root = path.resolve(opts.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const tag = opts.tag;
const structureOnly = !!opts.structure;
if (structureOnly && tag) usage("--structure checks no tag; use --tag for the release gate");
if (tag !== undefined && !isReleaseTag(tag)) usage(`tag ${JSON.stringify(tag)} is not v<strict SemVer version>`);
const problems = [];
const expect = (ok, message) => {
  if (!ok) problems.push(message);
};

const PLACEHOLDER = "REPLACE_WITH_RELEASE_PUBKEY";
const IDENTIFIER = "io.github.jimmylulu02.democoach";
const ENDPOINT = "https://github.com/jimmylulu02/demo-coach/releases/latest/download/latest.json";

const { base: config, merged, problems: configProblems } = windowsConfig(root);
problems.push(...configProblems);
const updater = merged.plugins?.updater ?? {};

// The public key: the base64 of a minisign public key file (what `tauri signer generate` writes to `<name>.pub`).
const key = String(updater.pubkey ?? "");
if (!structureOnly) expect(!key.includes(PLACEHOLDER), `updater pubkey is still the placeholder ${PLACEHOLDER}: generate the release key pair (P6-1d) and put the public key into tauri.conf.json`);
if (!structureOnly && !key.includes(PLACEHOLDER)) {
  const text = Buffer.from(key, "base64").toString("utf8");
  const lines = text.trim().split(/\r?\n/);
  expect(
    Buffer.from(text, "utf8").toString("base64") === key &&
      lines.length === 2 &&
      lines[0].startsWith("untrusted comment: minisign public key") &&
      /^RW[A-Za-z0-9+/]{54}$/.test(lines[1]),
    "updater pubkey is not the base64 of a minisign public key (the content of the .pub file from `tauri signer generate`)",
  );
}
expect(
  JSON.stringify(updater.endpoints) === JSON.stringify([ENDPOINT]),
  `updater endpoints must be exactly ["${ENDPOINT}"]`,
);
expect(updater.requireSignedVersion === true, "updater requireSignedVersion must be true");
expect(updater.allowDowngrades !== true, "updater allowDowngrades must stay off");
expect(updater.windows?.installMode === "passive", 'updater windows.installMode must be "passive"');
for (const k of ["dangerousInsecureTransportProtocol", "dangerousAcceptInvalidCerts", "dangerousAcceptInvalidHostnames"])
  expect(updater[k] !== true, `updater ${k} must be off`);

// The bundler makes no updater artifacts (it would need the signing key during the build): one signing path, after
// the build, in release-assets.mjs sign-updater.
expect(merged.bundle?.createUpdaterArtifacts === undefined,
  "bundle.createUpdaterArtifacts must not be set: the build never signs; release-assets.mjs sign-updater signs the finished installer");

// Bundle (merged for the Windows release): NSIS only, per user, silent WebView2 bootstrapper, English and Simplified
// Chinese installer pages, identifier.
expect(merged.identifier === IDENTIFIER, `identifier must be ${IDENTIFIER}`);
expect(JSON.stringify(merged.bundle?.targets) === JSON.stringify(["nsis"]), 'bundle.targets must be ["nsis"] (Windows ships the NSIS installer only)');
expect(merged.bundle?.windows?.nsis?.installMode === "currentUser", 'NSIS installMode must be "currentUser" (no admin)');
const webview = merged.bundle?.windows?.webviewInstallMode ?? {};
expect(webview.type === "downloadBootstrapper", "WebView2 install mode must be downloadBootstrapper");
expect(webview.silent !== false, "WebView2 bootstrapper must run silently (webviewInstallMode.silent must not be false)");
const languages = merged.bundle?.windows?.nsis?.languages ?? [];
expect(Array.isArray(languages) && languages.includes("English") && languages.includes("SimpChinese"),
  'NSIS languages must include "English" and "SimpChinese" (the app ships in English and Chinese)');

// One version everywhere (and the tag, when given): the places set-version.mjs rewrites (version-files.mjs).
const versions = readVersions(root);
const distinct = [...new Set(Object.values(versions))];
expect(distinct.length === 1 && isSemver(distinct[0]),
  `version files disagree, are missing or are not strict SemVer: ${JSON.stringify(versions)}`);
if (tag) expect(tag === `v${merged.version}`, `tag ${tag} does not match version ${merged.version}`);

// POL-1b: a tagged release (or rc) must not ship a placeholder support address in app/src/support.json (Settings →
// Support & feedback, the README and PRIVACY show it). A placeholder on a reserved or special-use domain, or an address
// that is not usable, must never ship (support-address.mjs, the same rules the public sync uses). POL-1c: "email": null
// means no mailbox (only the GitHub feedback form is offered) and passes; a missing file, bad JSON or other keys still
// fail. POL-1c fix 1 (Sol B1): the form is now the only channel, so "form" must be exactly the public repository's issue
// chooser (FEEDBACK_FORM_URL); a file that cannot be read (a folder, no permission) is a problem, not a crash (Sol S3).
// CI's --structure run and the untagged signing rehearsal skip it.
if (tag) {
  const file = path.join(root, SUPPORT_FILE);
  let support;
  if (!existsSync(file)) support = { error: `${SUPPORT_FILE} is missing` };
  else {
    try {
      support = parseSupport(readFileSync(file, "utf8"));
    } catch (e) {
      support = { error: `${SUPPORT_FILE} cannot be read (${e?.code ?? e?.message ?? e})` };
    }
  }
  if (support.error) problems.push(support.error);
  else {
    if (support.email !== null) {
      const why = supportProblem(support.email);
      expect(!why, `the support e-mail address in ${SUPPORT_FILE} is ${why} (${support.email}): set "email" to the real feedback mailbox (and name it in the README / PRIVACY texts), or to null to offer only the GitHub feedback form`);
    }
    const formWhy = formProblem(support.form);
    expect(!formWhy, `the feedback form in ${SUPPORT_FILE} is ${formWhy}: got ${JSON.stringify(support.form)}`);
  }
}

if (problems.length) {
  console.error(`Release config check failed (${problems.length}):`);
  for (const p of problems) console.error(`- ${p}`);
  process.exit(1);
}
console.log(
  structureOnly
    ? `Release config structure OK: version ${merged.version}, NSIS only, no bundler signing (updater key not checked).`
    : `Release config OK: version ${merged.version}, updater key set, NSIS only, no bundler signing.`,
);
