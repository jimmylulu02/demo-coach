// The environment scripts/run.mjs gives npm, Vite, Tauri and Cargo (split out in P6-1c-fix so tests can check it).
import path from "node:path";

/** Commands whose tests read the checkout (the Python reference pipeline, the evaluation vectors). */
export const NEEDS_REPO = ["rust-test", "coach-eval"];

/**
 * RUSTFLAGS with the static C runtime added once (Windows). Rust's own objects follow tauri-build's STATIC_VCRUNTIME,
 * but DuckDB's C++ does not: the cc crate compiles it with /MD (and the app then imports MSVCP140.dll, which a clean
 * Windows does not have) unless the target has the crt-static feature (first release dry run, P6-1d). Both together are
 * Microsoft's hybrid CRT: the Visual C++ runtime inside the program, the Universal CRT from Windows.
 */
export const withStaticCrt = (flags) =>
  /\+crt-static\b/.test(flags ?? "") ? flags : [flags, "-C target-feature=+crt-static"].filter(Boolean).join(" ");

/**
 * The exit code for a child process that ended with `code`: a child that was killed or never started has none (null or
 * undefined), and that is a failure, never a success (a killed type check must not leave CI green, P6-1d).
 */
export const exitCode = (code) => code ?? 1;

/**
 * `env`: the caller's environment; `home`: VRF_COACH_HOME; `source`: the app folder run.mjs runs from; `isStage`: true
 * when that is the mirror in VRF_COACH_HOME/app-workspace (it knows no checkout).
 */
export function runEnv({ env, home, source, isStage, command, platform = process.platform }) {
  const out = {
    ...env,
    VRF_COACH_HOME: home,
    CARGO_TARGET_DIR: env.CARGO_TARGET_DIR || path.join(home, "cargo-target"),
    PYTHONPYCACHEPREFIX: env.PYTHONPYCACHEPREFIX || path.join(home, "pycache"),
    // P6-1c: tauri-build 2.6.3 links the Visual C++ runtime statically only when STATIC_VCRUNTIME=true. Tauri CLI 2.12
    // stopped setting it (it reads build.windows.staticVCRuntime instead, which tauri-build 2.6.3 does not know), so
    // without this the app would need vcruntime140.dll, which a clean Windows does not have. vrfkit: build-vrfkit.mjs.
    ...(platform === "win32" ? { STATIC_VCRUNTIME: env.STATIC_VCRUNTIME || "true", RUSTFLAGS: withStaticCrt(env.RUSTFLAGS) } : {}),
  };
  // P6-1c-fix (C1): rust-test needs VRF_COACH_REPO (env.sh / env.ps1 set it); a shell that did not source them gets
  // the checkout this script runs from. An explicit value wins.
  if (NEEDS_REPO.includes(command) && !out.VRF_COACH_REPO && !isStage) out.VRF_COACH_REPO = path.resolve(source, "../..");
  return out;
}
