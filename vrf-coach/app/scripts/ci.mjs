// CI steps (P6-1c): one place for what the public repository's .github/workflows/ci.yml runs, so the workflow stays thin
// and a local from-scratch check of the public tree runs exactly the same commands.
//
//   node vrf-coach/app/scripts/ci.mjs <step>     one step: env | setup | ts | build | app-rust | engine | third-party |
//                                                release-config | python
//   node vrf-coach/app/scripts/ci.mjs all        every step but env, in order; keeps going after a failure
//   Both end with a summary line `CI-SUMMARY {json}` of the steps run (sync-public.mjs --verify reads it).
//
// Run from the repository root. Generated files go to VRF_COACH_HOME (the runner's temp folder on CI). Tests that need
// local replays, exports or QA dumps skip with a "skipped:" line or the test runner's skip count; a failure is a failure.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exitCode } from "./run-env.mjs";

const script = fileURLToPath(import.meta.url);
const app = path.resolve(path.dirname(script), "..");
const repo = path.resolve(app, "../.."); // repository root
const win = process.platform === "win32";
const RUST = "+1.86.0";

// ---------- counts from the tools' own summaries (exported for tests/ci-steps.test.ts) ----------
/** node --test (tap or spec reporter): tests, pass, fail, cancelled, skipped, todo. */
export function nodeTestCounts(out) {
  const counts = {};
  for (const m of out.matchAll(/^(?:#|ℹ)\s*(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/gm)) counts[m[1]] = Number(m[2]);
  return counts.tests === undefined ? null : counts;
}
/** cargo test: the sum of every "test result:" line, and the "skipped:" lines the data-bound tests print. */
export function cargoTestCounts(out) {
  const counts = { binaries: 0, passed: 0, failed: 0, ignored: 0, skipped: 0 };
  for (const m of out.matchAll(/^test result: (?:ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;/gm)) {
    counts.binaries++;
    counts.passed += Number(m[1]);
    counts.failed += Number(m[2]);
    counts.ignored += Number(m[3]);
  }
  counts.skipped = (out.match(/^skipped: /gm) ?? []).length;
  return counts.binaries ? counts : null;
}
/** python -m unittest: tests run, failures, errors, skipped. */
export function unittestCounts(out) {
  const ran = out.match(/^Ran (\d+) tests? in /m);
  if (!ran) return null;
  const tail = out.match(/^(OK|FAILED)(?: \(([^)]*)\))?\s*$/m);
  const counts = { tests: Number(ran[1]), failures: 0, errors: 0, skipped: 0, expected_failures: 0, unexpected_successes: 0, ok: tail?.[1] === "OK" };
  for (const part of (tail?.[2] ?? "").split(",")) {
    const [k, v] = part.trim().split("=");
    if (k && v !== undefined) counts[k.replace(/ /g, "_")] = Number(v);
  }
  return counts;
}

// ---------- environment ----------
const home = () =>
  process.env.VRF_COACH_HOME || (win ? path.join(process.env.LOCALAPPDATA ?? "", "vrf-coach") : path.join(homedir(), ".vrf-coach"));
/** CI only: point every generated file at the runner's temp folder and keep Git's GNU tools off PATH on Windows. */
export function ciEnvironment(env = process.env, platform = process.platform) {
  const temp = env.RUNNER_TEMP;
  if (!temp) throw Error("RUNNER_TEMP is not set: the env step is for GitHub Actions");
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const dc = join(temp, "dc");
  const out = {
    VRF_COACH_HOME: dc,
    CARGO_TARGET_DIR: join(dc, "cargo-target"),
    PYTHONPYCACHEPREFIX: join(dc, "pycache"),
    CARGO_TERM_COLOR: "never",
  };
  if (platform === "win32") {
    // Git for Windows ships GNU coreutils, including a link.exe, in usr\bin. Rust finds MSVC's link.exe through the
    // Visual Studio installation, not PATH, but a stray PATH lookup must never pick the GNU one.
    const sep = ";";
    const parts = (env.PATH ?? env.Path ?? "").split(sep);
    const kept = parts.filter((p) => !/[\\/]Git[\\/]usr[\\/]bin[\\/]?$/i.test(p));
    if (kept.length !== parts.length) out.PATH = kept.join(sep);
  }
  return out;
}

function tee(command, args, { cwd = repo, env = process.env, shell = false } = {}) {
  console.log(`\n> ${command} ${args.join(" ")}`);
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(command, args, { cwd, env, shell, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => {
      out += d;
      process.stdout.write(d);
    });
    child.stderr.on("data", (d) => {
      out += d;
      process.stderr.write(d);
    });
    child.on("error", (error) => {
      out += `\n${error.message}\n`;
      resolve({ status: 1, out });
    });
    child.on("close", (status) => resolve({ status: exitCode(status), out }));
  });
}
const node = (args, opts) => tee(process.execPath, args, opts);
const runner = path.join(app, "scripts/run.mjs");
const python = () => process.env.VRF_COACH_PYTHON || (win ? "python" : "python3");

/** macOS: Tauri refuses to start a binary whose path holds a symbolic link (tauri-utils StartingBinary), so the app's
 * tests built under a linked folder (e.g. /var/folders → /private/var/folders) fail. Returns the problem, or null. */
export function macSymlinkedTarget(dir = process.env.CARGO_TARGET_DIR || path.join(home(), "cargo-target"), platform = process.platform) {
  if (platform !== "darwin") return null;
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  return real === path.resolve(dir) ? null : `the Cargo target folder ${dir} is reached through a symbolic link (${real}): Tauri refuses to start binaries from such a path; set CARGO_TARGET_DIR / VRF_COACH_HOME to the real path`;
}

// ---------- steps ----------
const STEPS = {
  async setup() {
    const r = await node([runner, "setup"]);
    return { ok: r.status === 0 };
  },
  async ts() {
    const r = await node([runner, "test"]);
    const counts = nodeTestCounts(r.out);
    return { ok: r.status === 0 && !!counts && counts.fail === 0 && !counts.cancelled, counts };
  },
  async build() {
    // tsc --noEmit + vite, without network and without Riot images (the release build fetches and requires them)
    const r = await node([runner, "build", "--offline"], { env: { ...process.env, DC_RIOT_IMAGES: "0" } });
    return { ok: r.status === 0 };
  },
  async "app-rust"() {
    const symlinked = macSymlinkedTarget();
    if (symlinked) {
      console.error(symlinked);
      return { ok: false };
    }
    // builds the vrfkit sidecar from source first; the contract parity test runs the Python reference in this checkout
    const r = await node([runner, "rust-test", "--locked"], { env: { ...process.env, VRF_COACH_REPO: repo, VRF_COACH_PYTHON: python() } });
    const counts = cargoTestCounts(r.out);
    return { ok: r.status === 0 && !!counts && counts.failed === 0, counts };
  },
  async engine() {
    const r = await tee("cargo", [RUST, "test", "--release", "--locked"], { cwd: path.join(repo, "vrf-coach/engine") });
    const counts = cargoTestCounts(r.out);
    return { ok: r.status === 0 && !!counts && counts.failed === 0, counts };
  },
  async "third-party"() {
    // The generator reads `cargo metadata --offline`: fetch every locked crate (all platforms) of the app and of the
    // pinned vrfkit checkout the app-rust step cloned.
    const vrfkit = path.join(home(), "src/vrfkit");
    if (!existsSync(path.join(vrfkit, "Cargo.toml"))) {
      console.error(`no vrfkit checkout in ${vrfkit}: run the app-rust step first`);
      return { ok: false };
    }
    for (const cwd of [path.join(repo, "vrf-coach/app/src-tauri"), vrfkit]) {
      const f = await tee("cargo", [RUST, "fetch", "--locked"], { cwd });
      if (f.status !== 0) return { ok: false };
    }
    const r = await node([path.join(app, "scripts/third-party.mjs"), "--check"]);
    return { ok: r.status === 0, detail: r.out.match(/up to date \(([^)]*)\)/)?.[1] };
  },
  async "release-config"() {
    // Everything the release gate checks except the updater key, which only exists once P6-1d has made it.
    const r = await node([path.join(app, "scripts/check-release-config.mjs"), "--structure"]);
    return { ok: r.status === 0 };
  },
  async python() {
    const venv = path.join(home(), "venv-ci");
    const py = win ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python");
    if (!existsSync(py)) {
      mkdirSync(home(), { recursive: true });
      const v = await tee(python(), ["-m", "venv", venv], { shell: false });
      if (v.status !== 0) return { ok: false };
    }
    const pip = await tee(py, ["-m", "pip", "install", "--disable-pip-version-check", "-q", "-r", "vrf-coach/requirements.txt"]);
    if (pip.status !== 0) return { ok: false };
    const r = await tee(py, ["-m", "unittest", "discover", "-s", "vrf-coach/tests"], {
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONPYCACHEPREFIX: process.env.PYTHONPYCACHEPREFIX || path.join(home(), "pycache") },
    });
    const counts = unittestCounts(r.out);
    return { ok: r.status === 0 && !!counts?.ok, counts };
  },
};
export const ORDER = ["setup", "ts", "build", "app-rust", "engine", "third-party", "release-config", "python"];

async function main() {
  const step = process.argv[2];
  if (step === "env") {
    const vars = ciEnvironment();
    const file = process.env.GITHUB_ENV;
    for (const [k, v] of Object.entries(vars)) {
      console.log(`${k}=${k === "PATH" ? "(without Git\\usr\\bin)" : v}`);
      if (file) appendFileSync(file, `${k}=${v}\n`);
    }
    if (win) {
      const where = spawnSync("where.exe", ["link.exe"], { encoding: "utf8", env: { ...process.env, ...vars } });
      console.log(`link.exe on PATH: ${where.stdout.trim().split(/\r?\n/).join(" | ") || "none (Rust finds MSVC's through Visual Studio)"}`);
    }
    return;
  }
  const steps = step === "all" ? ORDER : STEPS[step] ? [step] : null;
  if (!steps) {
    console.error(`usage: ci.mjs env | all | ${ORDER.join(" | ")}`);
    process.exit(2);
  }
  const results = {};
  for (const s of steps) {
    const started = Date.now();
    const result = await STEPS[s]();
    results[s] = { ...result, seconds: Math.round((Date.now() - started) / 1000) };
    console.log(`\n[ci] ${s}: ${result.ok ? "ok" : "FAILED"}${result.counts ? " " + JSON.stringify(result.counts) : ""}${result.detail ? ` (${result.detail})` : ""}`);
  }
  console.log(`CI-SUMMARY ${JSON.stringify(results)}`);
  if (Object.values(results).some((r) => !r.ok)) process.exit(1);
}
if (process.argv[1] && path.resolve(process.argv[1]) === script) await main();
