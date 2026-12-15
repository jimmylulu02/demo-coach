// P6-1c: the CI step runner (scripts/ci.mjs) reads the test tools' own summaries, sets up the runner's environment,
// and the Windows builds link the Visual C++ runtime statically (run.mjs for the app, build-vrfkit.mjs for vrfkit).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CI = await import(String(new URL("../scripts/ci.mjs", import.meta.url)));
const RUN = await import(String(new URL("../scripts/run-env.mjs", import.meta.url)));
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f: string) => readFileSync(path.join(app, f), "utf8");

test("node --test summaries (tap and spec reporters) give tests, pass, fail and skipped", () => {
  const tap = "ok 1 - a\n# tests 279\n# suites 0\n# pass 233\n# fail 0\n# cancelled 0\n# skipped 46\n# todo 0\n# duration_ms 1\n";
  assert.deepEqual(CI.nodeTestCounts(tap), { tests: 279, pass: 233, fail: 0, cancelled: 0, skipped: 46, todo: 0 });
  const spec = "✔ a (1ms)\nℹ tests 3\nℹ suites 0\nℹ pass 2\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n";
  assert.deepEqual(CI.nodeTestCounts(spec), { tests: 3, pass: 2, fail: 1, cancelled: 0, skipped: 0, todo: 0 });
  assert.equal(CI.nodeTestCounts("no summary"), null);
});

test("cargo test summaries are summed over every test binary, with the data-bound tests' skipped: lines", () => {
  const out = [
    "running 128 tests",
    "skipped: needs local replays (.vrf files in VRF_COACH_REPLAYS): service::tests::kept_export",
    "test result: ok. 121 passed; 0 failed; 36 ignored; 0 measured; 0 filtered out; finished in 9.10s",
    "test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    "skipped: needs local exports: parity",
    "test result: FAILED. 3 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.00s",
  ].join("\n");
  assert.deepEqual(CI.cargoTestCounts(out), { binaries: 3, passed: 124, failed: 1, ignored: 36, skipped: 2 });
  assert.equal(CI.cargoTestCounts("error[E0432]: unresolved import"), null, "a build failure has no summary");
});

test("unittest summaries give run, failures, errors and skipped", () => {
  assert.deepEqual(CI.unittestCounts("....\n---\nRan 221 tests in 40.1s\n\nOK (skipped=26)\n"), {
    tests: 221, failures: 0, errors: 0, skipped: 26, expected_failures: 0, unexpected_successes: 0, ok: true,
  });
  assert.deepEqual(CI.unittestCounts("Ran 5 tests in 1s\n\nFAILED (failures=1, errors=2, skipped=1)\n"), {
    tests: 5, failures: 1, errors: 2, skipped: 1, expected_failures: 0, unexpected_successes: 0, ok: false,
  });
  assert.equal(CI.unittestCounts("ImportError"), null);
});

test("the CI environment keeps generated files in the runner's temp folder and Git's GNU tools off the Windows PATH", () => {
  const win = CI.ciEnvironment(
    { RUNNER_TEMP: "D:\\a\\_temp", PATH: "C:\\Program Files\\Git\\bin;C:\\Program Files\\Git\\usr\\bin;C:\\Windows\\system32" },
    "win32",
  );
  assert.equal(win.VRF_COACH_HOME, "D:\\a\\_temp\\dc");
  assert.equal(win.CARGO_TARGET_DIR, "D:\\a\\_temp\\dc\\cargo-target");
  assert.equal(win.PATH, "C:\\Program Files\\Git\\bin;C:\\Windows\\system32");
  const mac = CI.ciEnvironment({ RUNNER_TEMP: "/Users/runner/work/_temp", PATH: "/usr/bin" }, "darwin");
  assert.deepEqual(mac, {
    VRF_COACH_HOME: "/Users/runner/work/_temp/dc",
    CARGO_TARGET_DIR: "/Users/runner/work/_temp/dc/cargo-target",
    PYTHONPYCACHEPREFIX: "/Users/runner/work/_temp/dc/pycache",
    CARGO_TERM_COLOR: "never",
  });
  assert.throws(() => CI.ciEnvironment({}, "linux"), /RUNNER_TEMP/);
  assert.deepEqual(CI.ORDER, ["setup", "ts", "build", "app-rust", "engine", "third-party", "release-config", "python"]);
  // every run ends with its summary, one step too (sync-public.mjs --verify reads it)
  assert.match(read("scripts/ci.mjs"), /\n  console\.log\(`CI-SUMMARY \$\{JSON\.stringify\(results\)\}`\);\n/);
});

test("Windows builds link the Visual C++ runtime statically: STATIC_VCRUNTIME and +crt-static for the app, +crt-static for vrfkit", () => {
  // tauri-build 2.6.3 (pinned) reads only the STATIC_VCRUNTIME variable; Tauri CLI 2.12 no longer sets it
  assert.match(read("src-tauri/Cargo.toml"), /^tauri-build = \{ version = "=2\.6\.3"/m);
  assert.match(read("scripts/run.mjs"), /const env = runEnv\(\{ env: process\.env, home, source, isStage, command \}\);/);
  const args = { env: {}, home: "C:\\dc", source: "C:\\r\\vrf-coach\\app", isStage: false, command: "tauri" };
  assert.equal(RUN.runEnv({ ...args, platform: "win32" }).STATIC_VCRUNTIME, "true");
  assert.equal(RUN.runEnv({ ...args, platform: "win32", env: { STATIC_VCRUNTIME: "false" } }).STATIC_VCRUNTIME, "false", "an explicit value wins");
  assert.equal(RUN.runEnv({ ...args, platform: "darwin" }).STATIC_VCRUNTIME, undefined);
  // DuckDB's C++ follows only the target feature (the cc crate's /MT); without it the app imports MSVCP140.dll
  const flag = "-C target-feature=+crt-static";
  assert.equal(RUN.runEnv({ ...args, platform: "win32" }).RUSTFLAGS, flag);
  assert.equal(RUN.runEnv({ ...args, platform: "win32", env: { RUSTFLAGS: "-D warnings" } }).RUSTFLAGS, `-D warnings ${flag}`);
  assert.equal(RUN.runEnv({ ...args, platform: "win32", env: { RUSTFLAGS: flag } }).RUSTFLAGS, flag, "added once");
  assert.equal("RUSTFLAGS" in RUN.runEnv({ ...args, platform: "darwin" }), false);
  const vrfkit = read("scripts/build-vrfkit.mjs");
  assert.match(vrfkit, /const crtStatic = \(triple\) => triple\.endsWith\("-windows-msvc"\);/);
  assert.match(vrfkit, /RUSTFLAGS: withStaticCrt\(process\.env\.RUSTFLAGS\)/);
  assert.match(vrfkit, /source,\s*false,\s*buildEnv,\s*\);/, "the vrfkit cargo build gets the flags");
  // the release build sets it too and checks the result before packaging
  const release = read("scripts/release-assets.mjs");
  assert.match(release, /STATIC_VCRUNTIME: "true"/);
  assert.match(release, /VC_RUNTIME_DLL/);
});

test("Node is pinned in one place: .nvmrc, package.json engines and the lock agree", () => {
  const nvmrc = read(".nvmrc").trim();
  assert.match(nvmrc, /^\d+\.\d+\.\d+$/);
  const engines = JSON.parse(read("package.json")).engines;
  const lockEngines = JSON.parse(read("package-lock.json")).packages[""].engines;
  assert.deepEqual(engines, lockEngines);
  const [major] = nvmrc.split(".");
  assert.equal(engines.node, `>=${nvmrc} <${Number(major) + 1}`);
});

test("the app's Rust tests get this checkout and a Python, and a symbolically linked macOS build folder stops them early", () => {
  // the contract parity test runs the Python reference in VRF_COACH_REPO; Windows runners have python, not python3
  const ci = read("scripts/ci.mjs");
  assert.match(ci, /node\(\[runner, "rust-test", "--locked"\], \{ env: \{ \.\.\.process\.env, VRF_COACH_REPO: repo, VRF_COACH_PYTHON: python\(\) \} \}\)/);
  const parity = read("src-tauri/src/coach/tests21.rs");
  assert.match(parity, /std::env::var_os\("VRF_COACH_PYTHON"\)/);
  assert.match(parity, /if cfg!\(windows\) \{ "Scripts\/python\.exe" \} else \{ "bin\/python3" \}/);
  // Tauri refuses to start a binary whose path holds a symbolic link (macOS only)
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ci-link-")));
  try {
    mkdirSync(path.join(dir, "real"));
    symlinkSync(path.join(dir, "real"), path.join(dir, "link"), "junction"); // Windows: a junction needs no rights
    assert.equal(CI.macSymlinkedTarget(path.join(dir, "real", "target"), "darwin"), null);
    assert.match(CI.macSymlinkedTarget(path.join(dir, "link", "target"), "darwin"), /reached through a symbolic link/);
    assert.equal(CI.macSymlinkedTarget(path.join(dir, "link", "target"), "win32"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run.mjs gives rust-test the checkout as VRF_COACH_REPO when the shell did not set it (P6-1c-fix C1)", () => {
  const checkout = path.resolve(path.sep, "r", "checkout"); // with the drive letter on Windows
  const source = path.join(checkout, "vrf-coach", "app");
  const home = path.resolve(path.sep, "h", ".vrf-coach");
  const base = { home, source, isStage: false, platform: "darwin" };
  const env = (command: string, e: Record<string, string> = {}, extra = {}) => RUN.runEnv({ ...base, env: e, command, ...extra });
  assert.equal(env("rust-test").VRF_COACH_REPO, checkout);
  assert.equal(env("coach-eval").VRF_COACH_REPO, checkout);
  assert.equal(env("rust-test", { VRF_COACH_REPO: "/elsewhere" }).VRF_COACH_REPO, "/elsewhere", "the shell's value wins");
  assert.equal(env("rust-test", {}, { isStage: true }).VRF_COACH_REPO, undefined, "the mirror knows no checkout");
  assert.equal(env("test").VRF_COACH_REPO, undefined, "only the commands whose tests read the checkout");
  const e = env("rust-test", { PATH: "/usr/bin" });
  assert.equal(e.VRF_COACH_HOME, home);
  assert.equal(e.CARGO_TARGET_DIR, path.join(home, "cargo-target"));
  assert.equal(e.PYTHONPYCACHEPREFIX, path.join(home, "pycache"));
  assert.equal(e.PATH, "/usr/bin");
  // the Rust tests that read it
  assert.match(read("src-tauri/src/coach/tests21.rs"), /std::env::var_os\("VRF_COACH_REPO"\)/);
});

test("a child process that was killed or never started is a failure (P6-1d: a killed type check left CI green)", () => {
  assert.equal(RUN.exitCode(0), 0);
  assert.equal(RUN.exitCode(3), 3);
  for (const none of [null, undefined]) assert.equal(RUN.exitCode(none), 1);
  for (const f of ["scripts/run.mjs", "scripts/ci.mjs", "scripts/release-assets.mjs", "scripts/build-vrfkit.mjs", "scripts/check-windows-pdf.mjs"]) {
    const s = read(f);
    assert.doesNotMatch(s, /if \(\w+\.status\)/, `${f}: a missing status must not read as success`);
    assert.doesNotMatch(s, /\b(?:code|status) (?:\|\||\?\?) (?:0|\()/, `${f}: a missing status must not become 0`);
  }
  // the runner itself: a child killed by a signal ends it with a failure
  const run = read("scripts/run.mjs");
  assert.match(run, /child\.on\("exit", \(code\) => \{[\s\S]*?process\.exit\(exitCode\(code\)\);\n\}\);/);
  assert.equal((run.match(/process\.exit\(exitCode\(r\.status\)\)/g) ?? []).length, 5);
});

// On Windows the pathname of a file URL is "/D:/…", which opens as "D:\\D:\\…" (first Windows CI run, P6-1d).
test("files are opened with fileURLToPath, never through a file URL's pathname", () => {
  for (const dir of ["tests", "scripts"])
    for (const f of readdirSync(path.join(app, dir)).filter((n) => /\.(ts|tsx|js|mjs)$/.test(n)))
      assert.doesNotMatch(read(`${dir}/${f}`), /import\.meta\.url\)+\.pathname/, `${dir}/${f}`);
});
