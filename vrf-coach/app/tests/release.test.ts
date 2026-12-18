// P6-1a release settings: one version everywhere, the new identifier, the release gate script, NSIS-only bundle,
// no MSI and no print dialog left in the public texts, and the Riot assets credit that matches DISCLAIMER.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const json = (file: string) => JSON.parse(read(file));
const IDENTIFIER = "io.github.jimmylulu02.democoach";

// The app version as the release reads it (P6-1d-prep: 1.0.0-rc.1 for the release candidate, then 1.0.0): tests read
// it instead of repeating it, so set-version.mjs needs no test edits.
const VERSION: string = json("app/src-tauri/tauri.conf.json").version;
const TAG = `v${VERSION}`;
const { VERSION_PLACES, readVersions } = await import(String(new URL("../scripts/version-files.mjs", import.meta.url)));

test("tauri.conf.json, package.json (+lock), both Cargo.toml and their lock entries carry one version", () => {
  // the nine places the gate reads and set-version.mjs rewrites (one list: scripts/version-files.mjs)
  assert.deepEqual(
    VERSION_PLACES.map((p: { file: string }) => p.file),
    ["app/src-tauri/tauri.conf.json", "app/package.json", "app/package-lock.json", "app/package-lock.json", "app/src-tauri/Cargo.toml",
      "engine/Cargo.toml", "app/src-tauri/Cargo.lock", "app/src-tauri/Cargo.lock", "engine/Cargo.lock"],
  );
  const versions = readVersions(root);
  assert.deepEqual(new Set(Object.values(versions)), new Set([VERSION]), JSON.stringify(versions));
  assert.match(VERSION, /^1\.0\.0(-rc\.\d+)?$/, "V1.0: the release candidate or the release");
  // About shows the running app's version (native) or the build's (preview), never a literal
  const settings = read("app/src/settings.tsx");
  assert.doesNotMatch(settings, /["'`]\d+\.\d+\.\d+["'`]/, "a literal version in settings.tsx");
  assert.match(settings, /appVersion\(true\)/);
  assert.match(read("app/src/app-version.ts"), /getVersion\(\)/);
  assert.match(read("app/vite.config.ts"), /__DC_APP_VERSION__/);
});

test("the identifier is io.github.jimmylulu02.democoach in the config and the keychain service; the old one is gone", () => {
  assert.equal(json("app/src-tauri/tauri.conf.json").identifier, IDENTIFIER);
  assert.match(read("app/src-tauri/src/llm/mod.rs"), new RegExp(`APP_ID: &str = "${IDENTIFIER.replace(/\./g, "\\.")}"`));
  assert.match(read("app/src-tauri/src/llm/mod.rs"), /keyring::Entry::new\(APP_ID,/);
  const old = new RegExp(["king", "james", "goat"].join(""), "i");
  const walk = (dir: string): string[] =>
    readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
      ["node_modules", "target", "dist", "gen", "icons", "fonts"].includes(e.name)
        ? []
        : e.isDirectory()
          ? walk(path.join(dir, e.name))
          : /\.(rs|ts|tsx|js|mjs|json|toml|md|py|sql|html|css)$/.test(e.name)
            ? [path.join(dir, e.name)]
            : [],
    );
  const hits = ["app", "i18n", "docs/public", "engine", "pipeline"].flatMap(walk).filter((f) => old.test(read(f)));
  assert.deepEqual(hits, []);
});

// A copy of the files the gate reads, with a valid-looking minisign public key.
const gate = (edit: (dir: string) => void = () => {}, ...args: string[]) => {
  const dir = mkdtempSync(path.join(tmpdir(), "release-gate-"));
  try {
    for (const f of [
      "app/src-tauri/tauri.conf.json",
      "app/package.json",
      "app/package-lock.json",
      "app/src-tauri/Cargo.toml",
      "app/src-tauri/Cargo.lock",
      "engine/Cargo.toml",
      "engine/Cargo.lock",
      "app/src/support.json",
    ]) {
      mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      copyFileSync(path.join(root, f), path.join(dir, f));
    }
    edit(dir);
    return spawnSync(process.execPath, [path.join(root, "app/scripts/check-release-config.mjs"), "--root", dir, ...args], {
      encoding: "utf8",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const conf = (dir: string, change: (c: any) => void, file = "app/src-tauri/tauri.conf.json") => {
  const c = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
  change(c);
  writeFileSync(path.join(dir, file), JSON.stringify(c, null, 2));
};
const key = Buffer.from(
  `untrusted comment: minisign public key: 0123456789ABCDEF\nRW${"QmFzZTY0IGtleSBmb3IgdGhlIHRlc3Q".padEnd(54, "A")}\n`,
).toString("base64");
// POL-1b: a tagged release also needs a real support address in app/src/support.json; a test one stands in for it.
// It is built at run time: this file ships to the public repository, whose privacy scan blocks every full address but
// the App's own support address (POL-1b fix 1, S1).
const TEST_MAIL = ["help", "democoach.dev"].join("@");
const withMail = (dir: string, mail = TEST_MAIL) => {
  const f = path.join(dir, "app/src/support.json");
  const data = JSON.parse(readFileSync(f, "utf8"));
  assert.ok("email" in data, "the test edit applies");
  writeFileSync(f, JSON.stringify({ ...data, email: mail }, null, 2) + "\n");
};
/** A release-ready copy: a valid-looking updater key and a real-looking support address. */
const withKey = (dir: string) => (conf(dir, (c) => (c.plugins.updater.pubkey = key)), withMail(dir));
const { supportProblem, FEEDBACK_FORM_URL } = await import(String(new URL("../scripts/support-address.mjs", import.meta.url)));
// POL-1c: null (no mailbox, only the GitHub feedback form) is the shipped state and passes the tag gate
const shippedMail: string | null = json("app/src/support.json").email;
const placeholderMail = shippedMail !== null && supportProblem(shippedMail) !== null;

// Installed copies accept only updates signed with the key they carry: another key here would cut every installed
// user off from updates. Changing it needs the user's decision and a release signed with the old key first.
test("the updater public key is the release key (P6-1d)", () => {
  const text = Buffer.from(json("app/src-tauri/tauri.conf.json").plugins.updater.pubkey, "base64").toString("utf8");
  const [comment, body] = text.trim().split("\n");
  assert.equal(comment, "untrusted comment: minisign public key: 456386169D87D661");
  const bytes = Buffer.from(body, "base64");
  assert.equal(bytes.length, 42);
  assert.equal(bytes.subarray(0, 2).toString("latin1"), "Ed");
  assert.equal(Buffer.from(bytes.subarray(2, 10)).reverse().toString("hex").toUpperCase(), "456386169D87D661");
  // the whole key, not only its 8-byte number (an updater checks the 32 bytes after it)
  assert.equal(
    createHash("sha256").update(json("app/src-tauri/tauri.conf.json").plugins.updater.pubkey).digest("hex"),
    "39945c4079605aefea2471e15fdb14834f4256d7a2ae9446222b7f43e566069f",
  );
  const asShipped = gate(() => {}, "--tag", TAG);
  if (!placeholderMail) assert.equal(asShipped.status, 0, asShipped.stdout + asShipped.stderr);
  else {
    // POL-1b: a placeholder address in support.json (not the case since POL-1c: null) fails the tag gate for that reason alone
    assert.equal(asShipped.status, 1, asShipped.stdout + asShipped.stderr);
    assert.match(asShipped.stderr, /Release config check failed \(1\):\n- the support e-mail address in app\/src\/support\.json is a placeholder/);
    const keyOnly = gate(withMail, "--tag", TAG);
    assert.equal(keyOnly.status, 0, keyOnly.stdout + keyOnly.stderr);
  }
});

test("POL-1b: a tag fails while the support address is a placeholder; --structure and the untagged run do not check it", () => {
  // built at run time like TEST_MAIL: the public privacy scan treats only example.*, .invalid, .test and .localhost as
  // reserved, so the special-use names would be findings in this shipped file
  const at = (local: string, domain: string) => [local, domain].join("@");
  const placeholders = [
    "feedback@example.invalid", "help@example.com", "help@mail.example", "help@democoach.test", "help@x.localhost",
    // POL-1b fix 1 (S2): special-use names (RFC 6762, 8375, 7686, 9476, ".internal") and case
    ...["printer.local", "router.home.arpa", "corp.internal", "x.onion", "x.alt", "EXAMPLE.ORG"].map((d) => at("help", d)),
  ];
  for (const mail of placeholders) {
    const r = gate((d) => (withKey(d), withMail(d, mail)), "--tag", TAG);
    assert.equal(r.status, 1, `${mail}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /support e-mail address in app\/src\/support\.json is a placeholder on a reserved domain/, mail);
  }
  // unusable shapes are refused before the domain is looked at (reserved .test domains keep this file scan-clean)
  for (const mail of ["not-an-address", "help@localhost", "help@democoach..test", ".help@democoach.test", "he..lp@democoach.test", "help@-democoach.test", "help@democoach.t3st", "a@b@democoach.test"]) {
    const r = gate((d) => (withKey(d), withMail(d, mail)), "--tag", TAG);
    assert.equal(r.status, 1, `${mail}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /support e-mail address in app\/src\/support\.json is not an e-mail address/, mail);
  }
  // the one source is strict JSON: a second "email" (JSON.parse would keep the last), another key, no JSON, no file
  const edit = (text: string) => (d: string) => (withKey(d), writeFileSync(path.join(d, "app/src/support.json"), text));
  for (const [why, text, message] of [
    ["a second email", `{ "email": "feedback@example.invalid", "email": "${TEST_MAIL}", "form": "https://x" }`, /names "email" more than once/],
    ["another key", `{ "email": "${TEST_MAIL}", "form": "https://x", "old": "x" }`, /exactly the keys "email" and "form"/],
    ["a comment", `// old\n{ "email": "${TEST_MAIL}", "form": "https://x" }`, /is not valid JSON/],
  ] as const) {
    const r = gate(edit(text), "--tag", TAG);
    assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message, why);
  }
  const missing = gate((d) => (withKey(d), rmSync(path.join(d, "app/src/support.json"))), "--tag", TAG);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /app\/src\/support\.json is missing/);
  const real = gate(withKey, "--tag", TAG);
  assert.equal(real.status, 0, real.stdout + real.stderr);
  const placeholder = (d: string) => (withKey(d), withMail(d, "feedback@example.invalid"));
  assert.equal(gate(placeholder).status, 0, "the untagged run (signing rehearsal) does not check the address");
  assert.equal(gate(placeholder, "--structure").status, 0, "CI's --structure run does not check it");
});

test("POL-1c: \"email\": null (no mailbox) passes the tag gate; an empty string, a number, no email key or no file fail", () => {
  const withKeyOnly = (d: string) => conf(d, (c) => (c.plugins.updater.pubkey = key));
  const support = (text: string) => (d: string) => (withKeyOnly(d), writeFileSync(path.join(d, "app/src/support.json"), text));
  const form = "https://github.com/jimmylulu02/demo-coach/issues/new/choose";
  const none = gate(support(JSON.stringify({ email: null, form }, null, 2) + "\n"), "--tag", TAG);
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /Release config OK/);
  for (const [why, text, message] of [
    ["an empty string", JSON.stringify({ email: "", form }), /support e-mail address in app\/src\/support\.json is not an e-mail address \(\): set "email" to the real feedback mailbox .* or to null/],
    ["a number", JSON.stringify({ email: 0, form }), /"email" must be a string or null/],
    ["no email key", JSON.stringify({ form }), /exactly the keys "email" and "form"/],
    ["null twice", `{ "email": null, "email": null, "form": "${form}" }`, /names "email" more than once/],
  ] as const) {
    const r = gate(support(text), "--tag", TAG);
    assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, message, why);
  }
  const missing = gate((d) => (withKeyOnly(d), rmSync(path.join(d, "app/src/support.json"))), "--tag", TAG);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stderr, /app\/src\/support\.json is missing/);
});

// POL-1c fix 1: the form is the only channel (Sol B1), a key spelled with escapes is refused (Sol S1), and a support.json
// that cannot be read is a gate problem, not a crash (Sol S3). Each runs with no mailbox and with one set.
test("POL-1c fix 1: the tag gate requires the public repository's feedback form exactly, refuses escapes and reports an unreadable support.json", () => {
  const withKeyOnly = (d: string) => conf(d, (c) => (c.plugins.updater.pubkey = key));
  const support = (text: string) => (d: string) => (withKeyOnly(d), writeFileSync(path.join(d, "app/src/support.json"), text));
  for (const mail of [null, TEST_MAIL]) {
    const ok = gate(support(JSON.stringify({ email: mail, form: FEEDBACK_FORM_URL }, null, 2) + "\n"), "--tag", TAG);
    assert.equal(ok.status, 0, `${mail}: ${ok.stdout}${ok.stderr}`);
    const forms = [
      ["empty", ""],
      ["a reserved domain", "https://example.invalid/"],
      ["an e-mail address", "feedback@example.invalid"],
      ["http", FEEDBACK_FORM_URL.replace("https:", "http:")],
      ["a trailing slash", `${FEEDBACK_FORM_URL}/`],
      ["another repository", FEEDBACK_FORM_URL.replace("/demo-coach/", "/demo-coach-fork/")],
      ["extra query text", `${FEEDBACK_FORM_URL}?template=bug.yml`],
      ["another case", FEEDBACK_FORM_URL.replace("demo-coach", "Demo-Coach")],
      ["spaces around it", ` ${FEEDBACK_FORM_URL} `],
    ];
    for (const [why, form] of forms) {
      const r = gate(support(JSON.stringify({ email: mail, form })), "--tag", TAG);
      assert.equal(r.status, 1, `${mail} / ${why}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /Release config check failed \(1\):\n- the feedback form in app\/src\/support\.json is not the public repository's feedback form/, `${mail} / ${why}`);
    }
    // the untagged run and CI's --structure run do not read support.json
    const wrong = support(JSON.stringify({ email: mail, form: "" }));
    assert.equal(gate(wrong).status, 0, "the untagged run does not check the form");
    assert.equal(gate(wrong, "--structure").status, 0, "--structure does not check the form");
  }
  // S1: a key written with escapes (JSON.parse would read a second "email"), or any other escape, is refused
  for (const [why, text] of [
    ["an escaped second email", `{ "email": null, "\\u0065mail": "${TEST_MAIL}", "form": "${FEEDBACK_FORM_URL}" }`],
    ["an escaped only email", `{ "\\u0065mail": null, "form": "${FEEDBACK_FORM_URL}" }`],
    ["an escaped form key", `{ "email": null, "\\u0066orm": "${FEEDBACK_FORM_URL}" }`],
    ["escaped slashes in the form", `{ "email": null, "form": "${FEEDBACK_FORM_URL.replace(/\//g, "\\/")}" }`],
  ] as const) {
    const r = gate(support(text), "--tag", TAG);
    assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /app\/src\/support\.json holds a backslash escape/, why);
  }
  // S3: a folder where the file should be is reported like any other problem, with no stack trace
  const folder = gate((d) => (withKeyOnly(d), rmSync(path.join(d, "app/src/support.json")), mkdirSync(path.join(d, "app/src/support.json"))), "--tag", TAG);
  assert.equal(folder.status, 1, folder.stdout + folder.stderr);
  assert.match(folder.stderr, /Release config check failed \(1\):\n- app\/src\/support\.json cannot be read \(EISDIR\)/);
  assert.doesNotMatch(folder.stderr, /\n\s+at /, "no stack trace");
});

test("the release gate fails while the updater key is the placeholder and passes once a key is set", () => {
  const placeholder = gate((d) => conf(d, (c) => (c.plugins.updater.pubkey = "REPLACE_WITH_RELEASE_PUBKEY")));
  assert.equal(placeholder.status, 1, placeholder.stdout + placeholder.stderr);
  assert.match(placeholder.stderr, /REPLACE_WITH_RELEASE_PUBKEY/);
  const ok = gate(withKey, "--tag", TAG);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  for (const [why, edit, extra] of [
    ["a wrong tag", withKey, ["--tag", "v1.0.1"]],
    ["not a minisign key", (d: string) => conf(d, (c) => (c.plugins.updater.pubkey = Buffer.from("hello").toString("base64")))],
    ["another endpoint", (d: string) => (withKey(d), conf(d, (c) => (c.plugins.updater.endpoints = ["https://example.com/latest.json"])))],
    ["unsigned versions allowed", (d: string) => (withKey(d), conf(d, (c) => (c.plugins.updater.requireSignedVersion = false)))],
    ["downgrades allowed", (d: string) => (withKey(d), conf(d, (c) => (c.plugins.updater.allowDowngrades = true)))],
    ["a basic UI install", (d: string) => (withKey(d), conf(d, (c) => (c.plugins.updater.windows.installMode = "basicUi")))],
    ["updater artifacts from the bundler", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.createUpdaterArtifacts = true)))],
    ["a release --config file again", (d: string) => (withKey(d), writeFileSync(path.join(d, "app/src-tauri/tauri.release.conf.json"), JSON.stringify({ bundle: { createUpdaterArtifacts: true } })))],
    ["an MSI too", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.targets = ["nsis", "msi"])))],
    ["a per-machine install", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.windows.nsis.installMode = "perMachine")))],
    ["the old identifier", (d: string) => (withKey(d), conf(d, (c) => (c.identifier = "io.github.example.democoach")))],
    ["package.json behind", (d: string) => (withKey(d), conf(d, (c) => (c.version = "0.9.0"), "app/package.json"))],
    ["engine behind", (d: string) => {
      withKey(d);
      const f = path.join(d, "engine/Cargo.toml");
      const text = readFileSync(f, "utf8");
      assert.match(text, new RegExp(`^version = "${VERSION.replace(/\./g, "\\.")}"`, "m"), "the test edit applies");
      writeFileSync(f, text.replace(/^version = "[^"]+"/m, 'version = "0.9.0"'));
    }],
  ] as [string, (d: string) => void, string[]?][]) {
    const r = gate(edit, ...(extra ?? []));
    assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
  }
});

test("no build signs: no release --config file, no updater artifacts from the bundler (release-assets.mjs signs after the build)", () => {
  const base = json("app/src-tauri/tauri.conf.json");
  assert.equal(base.bundle.createUpdaterArtifacts, undefined);
  assert.ok(!readdirSync(path.join(root, "app/src-tauri")).some((f) => /^tauri\.release\.conf/.test(f)), "no tauri.release.conf.json");
  assert.match(read("app/scripts/release-assets.mjs"), /"signer", "sign", "--app-version"/);
  assert.doesNotMatch(read("app/scripts/release-assets.mjs"), /--config/, "the release build passes no extra config");
  const updater = base.plugins.updater;
  assert.deepEqual(updater.endpoints, ["https://github.com/jimmylulu02/demo-coach/releases/latest/download/latest.json"]);
  assert.equal(updater.requireSignedVersion, true);
  assert.equal(updater.allowDowngrades, false);
  assert.equal(updater.windows.installMode, "passive");
  assert.match(read("app/src-tauri/Cargo.toml"), /^tauri-plugin-updater = "=2\.12\.0"/m);
});

test("Windows ships one NSIS installer (per user, WebView2 bootstrapper, English and Simplified Chinese); macOS stays .app", () => {
  const { bundle } = json("app/src-tauri/tauri.conf.json");
  assert.deepEqual(bundle.targets, ["nsis"]);
  assert.deepEqual(bundle.windows.webviewInstallMode, { type: "downloadBootstrapper", silent: true });
  assert.equal(bundle.windows.nsis.installMode, "currentUser");
  assert.deepEqual(bundle.windows.nsis.languages, ["English", "SimpChinese"]);
  assert.ok(bundle.publisher && bundle.copyright && bundle.license === "Apache-2.0");
  assert.deepEqual(json("app/src-tauri/tauri.macos.conf.json").bundle.targets, ["app"]);
  for (const f of [
    "docs/public/README.en.md",
    "docs/public/README.zh-CN.md",
    "docs/public/RELEASE_NOTES_v1.0.0.md",
    "docs/public/RELEASE_NOTES_TEMPLATE.md",
    "app/README.md",
  ]) {
    // "Windows Installer" (capital I) is the MSI format; "Windows installer" is the generic word for the .exe
    assert.doesNotMatch(read(f), /\bmsi\b/i, `${f} still names an MSI`);
    assert.doesNotMatch(read(f), /Windows Installer/, `${f} still names an MSI`);
  }
});

test("no print dialog is left: Windows saves the PDF directly", () => {
  for (const f of ["app/src/export.tsx", "app/src/backend.ts", "app/src-tauri/src/report_export.rs"])
    assert.doesNotMatch(read(f), /print_dialog|\bpdf_windows\b/, f);
  for (const f of ["i18n/ui.en.json", "i18n/ui.zh-CN.json", "docs/public/RELEASE_NOTES_v1.0.0.md",
    "docs/public/README.en.md", "docs/public/README.zh-CN.md", "docs/public/PRIVACY.en.md", "docs/public/PRIVACY.zh-CN.md"])
    assert.doesNotMatch(read(f), /print dialog|Print to PDF|打印对话框|print_dialog|pdf_windows/i, f);
});

const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

test("the assets credit matches DISCLAIMER and no UI string claims use under a Riot policy", () => {
  const en = json("i18n/ui.en.json").settings.assets_credit as string;
  const zh = json("i18n/ui.zh-CN.json").settings.assets_credit as string;
  for (const s of [en, zh]) {
    assert.match(s, /Riot Games/);
    assert.match(s, /Apache-2\.0/);
    assert.match(s, /valorant-api\.com/);
  }
  assert.match(en, /belong to Riot Games/);
  assert.match(en, /not covered/);
  assert.match(en, /when the app is built/);
  assert.match(zh, /归 Riot Games 所有/);
  assert.match(zh, /不在本 App 的 Apache-2\.0 许可证范围内/);
  assert.match(zh, /构建 App 时/);
  // DISCLAIMER says the same: owned by Riot, outside Apache-2.0, downloaded from valorant-api.com
  const disclaimer = read("docs/public/DISCLAIMER.en.md") + read("docs/public/DISCLAIMER.zh-CN.md");
  for (const fact of [/valorant-api\.com/, /Apache-2\.0/, /Riot Games/]) assert.match(disclaimer, fact);
  const claim = /legal policy|legal jibber|jibber jabber|used under|under riot|riot'?s? (games'? )?policy|in accordance with riot|法律政策|依 ?riot|依据 ?riot|根据 ?riot|按照 ?riot/i;
  for (const lang of ["en", "zh-CN"])
    for (const s of strings(json(`i18n/ui.${lang}.json`))) assert.doesNotMatch(s, claim, `${lang}: ${s}`);
});

// P6-1c (Sol's suggestion 5 on P6-1a): the gate reads the configuration the CLI merges for the Windows release
// (base + tauri.windows.conf.json; since P6-1c-fix no --config file), rejects a visible WebView2 bootstrapper and a
// missing Simplified Chinese installer language, refuses options without a value, and CI runs it without the key.
test("P6-1c: the release gate checks the merged Windows config, the WebView2 and language rules, and option values", () => {
  const windows = (dir: string, c: unknown) => writeFileSync(path.join(dir, "app/src-tauri/tauri.windows.conf.json"), JSON.stringify(c));
  assert.equal(gate(withKey, "--tag", TAG).status, 0);
  assert.equal(gate(withKey).status, 0, "no tag: same checks");
  for (const [why, edit] of [
    ["a visible WebView2 bootstrapper", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.windows.webviewInstallMode.silent = false)))],
    ["no Simplified Chinese installer page", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.windows.nsis.languages = ["English"])))],
    ["no English installer page", (d: string) => (withKey(d), conf(d, (c) => (c.bundle.windows.nsis.languages = ["SimpChinese"])))],
    ["the Windows file adds an MSI", (d: string) => (withKey(d), windows(d, { bundle: { targets: ["nsis", "msi"] } }))],
    ["the Windows file shows the bootstrapper", (d: string) => (withKey(d), windows(d, { bundle: { windows: { webviewInstallMode: { silent: false } } } }))],
    ["the Windows file drops a language", (d: string) => (withKey(d), windows(d, { bundle: { windows: { nsis: { languages: ["English"] } } } }))],
    ["the Windows file makes updater artifacts in every build", (d: string) => (withKey(d), windows(d, { bundle: { createUpdaterArtifacts: true } }))],
    ["the Windows file removes the updater (merge patch null)", (d: string) => (withKey(d), windows(d, { plugins: { updater: null } }))],
    ["the Windows file allows unsigned versions", (d: string) => (withKey(d), windows(d, { plugins: { updater: { requireSignedVersion: false } } }))],
    ["a JSON5 config the check cannot read", (d: string) => (withKey(d), writeFileSync(path.join(d, "app/src-tauri/tauri.windows.conf.json5"), "{}"))],
    // P6-1c-fix (B4): what names and verifies the release comes from the base file only
    ["the Windows file changes the version", (d: string) => (withKey(d), windows(d, { version: "1.0.1" }))],
    ["the Windows file repeats the version", (d: string) => (withKey(d), windows(d, { version: VERSION }))],
    ["the Windows file renames the product", (d: string) => (withKey(d), windows(d, { productName: "Demo Coach Beta" }))],
    ["the Windows file renames the binary", (d: string) => (withKey(d), windows(d, { mainBinaryName: "dc" }))],
    ["the Windows file swaps the public key", (d: string) => (withKey(d), windows(d, { plugins: { updater: { pubkey: key } } }))],
    ["a main binary name in the base file", (d: string) => (withKey(d), conf(d, (c) => (c.mainBinaryName = "dc")))],
  ] as [string, (d: string) => void][]) {
    const r = gate(edit, "--tag", TAG);
    assert.equal(r.status, 1, `${why}: ${r.stdout}${r.stderr}`);
  }
  // a Windows file that only repeats the decisions passes
  assert.equal(gate((d) => (withKey(d), windows(d, { bundle: { windows: { nsis: { installMode: "currentUser" } } } })), "--tag", TAG).status, 0);
  // options without a value or unknown options are usage errors (exit 2), never a silent pass
  for (const extra of [
    ["--tag"], ["--tag", "--structure"], ["--root"], ["--tags", "v1.0.0"], ["--structure", "--tag", "v1.0.0"],
    // P6-1c-fix (B4): no positional arguments, strict SemVer tags
    ["extra"], ["--structure", "extra"], ["--tag", "v1.0.0", "v1.0.0"], ["--tag", "1.0.0"], ["--tag", "v1.0.0+build.1"], ["--tag", "v01.0.0"],
  ]) {
    const r = gate(withKey, ...extra);
    assert.equal(r.status, 2, `${extra.join(" ")}: ${r.stdout}${r.stderr}`);
  }
  // --structure (CI): passes with the placeholder key, still fails on a structure problem
  const structure = gate(undefined, "--structure");
  assert.equal(structure.status, 0, structure.stdout + structure.stderr);
  assert.match(structure.stdout, /updater key not checked/);
  assert.equal(gate((d) => conf(d, (c) => (c.bundle.targets = ["nsis", "msi"])), "--structure").status, 1);
  assert.equal(gate((d) => conf(d, (c) => (c.bundle.windows.webviewInstallMode.silent = false)), "--structure").status, 1);
});
