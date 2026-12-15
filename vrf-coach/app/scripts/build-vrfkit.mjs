// Run only in the external mirrored app. Never generate a binary inside OneDrive.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
const app = realpathSync(process.cwd());
if (/onedrive/i.test(app))
  throw Error(
    "Build the sidecar through scripts/run.mjs in the external workspace.",
  );
const home = process.env.VRF_COACH_HOME;
if (!home)
  throw Error(
    "Source vrf-coach/scripts/env.sh first (VRF_COACH_HOME missing).",
  );
const lock = Object.fromEntries(
  readFileSync(path.resolve(app, "../scripts/vrfkit.lock"), "utf8")
    .split(/\r?\n/)
    .filter((x) => /^VRFKIT_\w+=/.test(x))
    .map((x) => x.split("=")),
);
function run(command, args, cwd = app, capture = false, env = process.env) {
  const r = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
  });
  if (r.status !== 0)
    throw Error(`Sidecar build failed: ${command} (${r.status})`);
  return r.stdout?.trim();
}
const source = path.join(home, "src/vrfkit");
if (!existsSync(source)) {
  run("git", ["clone", "--no-checkout", lock.VRFKIT_REPO, source]);
  run("git", ["checkout", "--detach", lock.VRFKIT_COMMIT], source);
}
if (run("git", ["rev-parse", "HEAD"], source, true) !== lock.VRFKIT_COMMIT)
  throw Error(
    "Cached vrfkit checkout does not match scripts/vrfkit.lock. Restore the pinned checkout before building.",
  );
if (run("git", ["status", "--porcelain", "--untracked-files=no"], source, true))
  throw Error(
    "Cached vrfkit has tracked modifications; refusing to package it.",
  );
const args = process.argv.slice(2);
const ti = args.indexOf("--target");
const target =
  ti >= 0
    ? args[ti + 1]
    : (args.find((arg) => arg.startsWith("--target="))?.split("=")[1] ??
      run(
        "rustc",
        [`+${lock.VRFKIT_RUST_TOOLCHAIN}`, "--print", "host-tuple"],
        app,
        true,
      ));
if (!target || !/^[a-zA-Z0-9_-]+$/.test(target))
  throw Error("Invalid Rust target triple");
// A separate target directory prevents target-specific executables being confused with the engine.
const targetDir = path.join(home, "vrfkit-target");
// P6-1c: on Windows (MSVC) link the C runtime statically, or vrfkit.exe needs vcruntime140.dll, which a clean Windows
// does not have (the app gets the same through STATIC_VCRUNTIME in run.mjs; release-assets.mjs check-binaries checks both).
const crtStatic = (triple) => triple.endsWith("-windows-msvc");
const buildEnv = crtStatic(target)
  ? {
      ...process.env,
      RUSTFLAGS: [process.env.RUSTFLAGS, "-C target-feature=+crt-static"]
        .filter(Boolean)
        .join(" "),
    }
  : process.env;
run(
  "cargo",
  [
    `+${lock.VRFKIT_RUST_TOOLCHAIN}`,
    "build",
    "--release",
    "--locked",
    "--target",
    target,
    "--target-dir",
    targetDir,
    "-p",
    "vrfkit",
  ],
  source,
  false,
  buildEnv,
);
const ext = target.includes("windows") ? ".exe" : "";
mkdirSync(path.join(app, "src-tauri/binaries"), { recursive: true });
copyFileSync(
  path.join(targetDir, target, "release/vrfkit" + ext),
  path.join(app, `src-tauri/binaries/vrfkit-${target}${ext}`),
);
const resources = path.join(app, "src-tauri/resources/vrfkit");
mkdirSync(resources, { recursive: true });
for (const name of ["LICENSE", "NOTICE.md"])
  copyFileSync(path.join(source, name), path.join(resources, name));
