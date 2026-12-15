// All dependencies, generated sources and outputs live outside the synced repository.
import {
  cpSync,
  mkdirSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  watch,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, spawn } from "node:child_process";
import { runEnv, exitCode } from "./run-env.mjs";
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const home =
  process.env.VRF_COACH_HOME ||
  (process.platform === "win32"
    ? path.join(process.env.LOCALAPPDATA, "vrf-coach")
    : path.join(homedir(), ".vrf-coach"));
const workspace = path.join(home, "app-workspace");
mkdirSync(workspace, { recursive: true });
if (
  realpathSync(workspace).startsWith(
    realpathSync(path.resolve(source, "../..")) + path.sep,
  )
)
  throw Error("VRF_COACH_HOME must be outside the repository");
if (/onedrive/i.test(realpathSync(workspace)))
  throw Error("VRF_COACH_HOME must be outside OneDrive");
const stage = path.join(workspace, "vrf-coach/app");
const isStage = path.resolve(source) === path.resolve(stage);
mkdirSync(stage, { recursive: true });
function copyTree(from, to) {
  cpSync(from, to, {
    recursive: true,
    filter: (p) => {
      if (["node_modules", "dist", "target", ".DS_Store"].includes(path.basename(p)))
        return false;
      const dest = path.join(to, path.relative(from, p));
      return (
        statSync(p).isDirectory() ||
        !existsSync(dest) ||
        !readFileSync(p).equals(readFileSync(dest))
      );
    },
  });
}
const sync = () => {
  // Retire stale copies from the generated mirror, which otherwise overlays source trees.
  for (const legacy of [
    "llm/eval",
    "llm/prompts",
    "app/src/ai-report",
    "app/src-tauri/src/llm/catalog.rs",
    "app/src-tauri/src/llm/contract.rs",
    "app/src-tauri/src/llm/contract11_tests.rs",
    "app/src-tauri/src/llm/dto.rs",
    "app/src-tauri/src/llm/store.rs",
    "app/src-tauri/src/llm/training.rs",
    "app/src/ai.tsx",
    "app/src/locales", // P5-3: UI strings live only in i18n/ui.*.json
    "docs/public/BETA_INVITE.en.md", // P6-1b: no beta
    "docs/public/BETA_INVITE.zh-CN.md",
    "app/tests/ai-fixture-hush.json",
    "app/tests/ai-fixture.ts",
    "app/tests/ai-fixtures.json",
    "app/tests/ai-fixtures.py",
    "app/tests/ai-report.browser.js",
    "app/tests/ai-report.test.ts",
    "app/tests/player-input-1.1.json",
    "i18n/roles.en.json",
    "i18n/roles.zh-CN.json",
    "llm/contract.py",
    "llm/input.schema.json",
    "llm/output.schema.json",
    "llm/roles.json",
  ]) {
    rmSync(path.resolve(stage, "..", legacy), { recursive: true, force: true });
  }
  copyTree(source, stage);
  for (const dir of [
    "design",
    "docs/public", // P6-1a: release.test.ts checks the public README, privacy note and release notes
    "llm/providers.json",
    "llm/tactics.json",
    "llm/team_assessment.json",
    "llm/coach/input.schema.json",
    "llm/coach/output.schema.json",
    "llm/coach/prompts",
    "llm/coach/examples",
    "llm/coach/vectors",
    "llm/coach/eval/inputs",
    "llm/coach/eval/reference",
    "llm/coach/v2.0",
    "llm/coach/examples-2.1",
    "llm/coach/eval-2.1",
    "i18n",
    "tests/golden",
    "pipeline/ref",
    "pipeline/sql",
    "pipeline/multi",
    "engine",
    "scripts/vrfkit.lock",
    "research/tactics",
    "research/ai2/eval21",
  ])
    copyTree(path.resolve(source, "..", dir), path.resolve(stage, "..", dir));
  const coachCases = "llm/coach/eval/cases.json";
  if (existsSync(path.resolve(source, "..", coachCases)))
    copyTree(
      path.resolve(source, "..", coachCases),
      path.resolve(stage, "..", coachCases),
    );
};
if (!isStage) sync();
const command = process.argv[2] || "setup";
const env = runEnv({ env: process.env, home, source, isStage, command });
if (
  command === "tauri" ||
  command === "rust-test" ||
  command === "coach-eval"
) {
  if (
    process.platform === "darwin" &&
    (!env.SDKROOT || !existsSync(env.SDKROOT))
  )
    throw Error(
      "DuckDB needs an installed macOS SDK. Source vrf-coach/scripts/env.sh and set SDKROOT (see vrf-coach/app/README.md, Tools).",
    );
  const r = spawnSync(
    process.execPath,
    [path.join(stage, "scripts/build-vrfkit.mjs"), ...process.argv.slice(3)],
    { cwd: stage, env, stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(exitCode(r.status));
}
const pm = process.platform === "win32" ? "npm.cmd" : "npm";
const installedLock = path.join(stage, "node_modules/.dc-lock");
if (
  command === "setup" ||
  !existsSync(installedLock) ||
  readFileSync(installedLock, "utf8") !==
    readFileSync(path.join(stage, "package-lock.json"), "utf8")
) {
  const r = spawnSync(
    pm,
    [
      existsSync(path.join(stage, "package-lock.json")) ? "ci" : "install",
      "--no-audit",
      "--no-fund",
    ],
    {
      cwd: stage,
      env,
      stdio: "inherit",
      shell: process.platform === "win32",
    },
  );
  if (r.status !== 0) process.exit(exitCode(r.status));
  writeFileSync(
    installedLock,
    readFileSync(path.join(stage, "package-lock.json")),
  );
  if (!isStage)
    cpSync(
      path.join(stage, "package-lock.json"),
      path.join(source, "package-lock.json"),
    );
}
if (command === "setup") process.exit(0);
if (command === "dev" || command === "build") {
  const r = spawnSync(
    process.execPath,
    [
      path.join(stage, "scripts/fetch-riot-assets.mjs"),
      ...(process.argv.includes("--require") ||
      env.DC_RIOT_IMAGES_REQUIRE === "1"
        ? ["--require"]
        : []),
      ...(process.argv.includes("--offline") ||
      env.DC_RIOT_IMAGES_OFFLINE === "1"
        ? ["--offline"]
        : []),
    ],
    { cwd: stage, env, stdio: "inherit" },
  );
  if (r.status !== 0) process.exit(exitCode(r.status));
}
const bin = (name) =>
  path.join(
    stage,
    "node_modules/.bin",
    name + (process.platform === "win32" ? ".cmd" : ""),
  );
const args =
  command === "tauri"
    ? process.argv.slice(3)
    : command === "dev"
      ? ["--host", "127.0.0.1"]
      : command === "test"
        ? ["--test", "tests/*.test.ts"]
        : ["build"];
if (command === "build") {
  const r = spawnSync(bin("tsc"), ["--noEmit"], {
    cwd: stage,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) process.exit(exitCode(r.status));
}
if (command === "rust-test" || command === "coach-eval") {
  const args =
    command === "rust-test"
      ? ["test", "--release", ...process.argv.slice(3)]
      : [
          "run",
          "--release",
          "--locked",
          "--offline",
          "--features",
          "coach-eval",
          "--bin",
          "coach-eval",
          "--",
          ...process.argv.slice(3),
        ];
  const r = spawnSync("cargo", ["+1.86.0", ...args], {
    cwd: path.join(stage, "src-tauri"),
    env,
    stdio: "inherit",
  });
  if (!isStage)
    cpSync(
      path.join(stage, "src-tauri/Cargo.lock"),
      path.join(source, "src-tauri/Cargo.lock"),
    );
  process.exit(exitCode(r.status));
}
const child = spawn(
  bin(command === "tauri" ? "tauri" : command === "test" ? "tsx" : "vite"),
  args,
  { cwd: stage, env, stdio: "inherit", shell: process.platform === "win32" },
);
const watchers = [];
if (
  !isStage &&
  (command === "dev" || (command === "tauri" && args[0] === "dev"))
) {
  // Mirror editable sources for Vite/Tauri hot reload, without a node_modules link in OneDrive.
  for (const dir of [
    source,
    path.resolve(source, "../i18n"),
    path.resolve(source, "../design"),
    path.resolve(source, "../engine"),
    path.resolve(source, "../pipeline/sql"),
    path.resolve(source, "../pipeline/ref"),
    path.resolve(source, "../pipeline/multi"),
  ])
    watchers.push(
      watch(dir, { recursive: true }, (_, name) => {
        if (
          name &&
          !String(name).includes("package-lock") &&
          !String(name).includes("Cargo.lock")
        )
          sync();
      }),
    );
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => child.kill(signal));
child.on("exit", (code) => {
  for (const watcher of watchers) watcher.close();
  const lock = path.join(stage, "src-tauri/Cargo.lock");
  if (!isStage && existsSync(lock))
    cpSync(lock, path.join(source, "src-tauri/Cargo.lock"));
  process.exit(exitCode(code));
});
