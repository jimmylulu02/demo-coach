# Demo Coach for Valorant — app

Tauri 2 desktop app: React, TypeScript and Vite for the interface, Rust for the back end. Imports run locally: the
Rust analysis engine (`../engine`, with DuckDB built in) and the replay reader vrfkit, which ships next to the app as a
separate program. The packaged app needs no Python and no API key; the AI coach is optional and uses the player's own
key.

Users: see the [README](../../README.md) at the repository root. This page is for building and changing the code.

## Layout

| Folder | What |
|---|---|
| `src/` | Interface (React). Texts come from `../i18n/ui.en.json` and `../i18n/ui.zh-CN.json`; never write them into components. |
| `src-tauri/` | Tauri back end: commands, report export, AI providers, updater. `tauri.conf.json` is the config (no build signs; releases add the updater signature after the build). |
| `tests/` | TypeScript tests (`node --test` through `tsx`) and small Python helpers they run. |
| `scripts/` | Build and check scripts (below). `scripts/third-party/` holds the inputs of the third-party list. |
| `../engine/` | Analysis engine crate; `../pipeline/` its SQL and reference data. |
| `../llm/`, `../i18n/` | AI coach contract, prompts and schemas; translations. |
| `../tests/` | Python tests of the reference pipeline. |

Comments that name a `docs/<NAME>.md` file (for example `docs/ROUND_REPLAY.md`) point to the maintainers' design
notes, which are not part of this repository; the code and its tests are the reference.

## Tools

- Node.js: the version in `.nvmrc`
- Rust 1.86.0 (`rustup toolchain install 1.86.0`); the scripts call `cargo +1.86.0`
- Python 3 (some TypeScript tests run small standard-library scripts; set `VRF_COACH_PYTHON` if `python3` / `python` is not the right one)
- Windows: Visual Studio 2022 Build Tools with "Desktop development with C++" (MSVC and the Windows SDK), and `git config --global core.longpaths true`
- macOS: Xcode 16.2 (macOS 15.2 SDK) with `SDKROOT` set to it (`export SDKROOT=$(xcrun --sdk macosx --show-sdk-path)` after selecting Xcode 16.2; `../scripts/env.sh` sets it automatically if the Command Line Tools 15.2 SDK is installed): DuckDB 1.4.5's bundled Thrift does not compile against newer SDKs

## Where things are built

`scripts/run.mjs` copies the app and the folders it reads into `VRF_COACH_HOME/app-workspace` (default
`~/.vrf-coach`, on Windows `%LOCALAPPDATA%\vrf-coach`) and runs npm, Vite, Tauri and Cargo there, so
`node_modules`, build output and the Cargo target folder never land in the checkout. `../scripts/env.sh` (macOS:
`source vrf-coach/scripts/env.sh`) and `../scripts/env.ps1` (Windows: `. .\vrf-coach\scripts\env.ps1`) set these folders and
`VRF_COACH_REPO` for a shell. Source the script for your platform before running `rust-test` (one test needs
`VRF_COACH_REPO`) or `ci.mjs all` (so `engine` builds also stay out of the checkout). Do not run `npm install` in
`vrf-coach/app` itself.

## Commands

Run from the repository root (`setup`, `dev`, `test`, `build` and `tauri` are also available as `npm run <name>` in
`vrf-coach/app`; pass `--` before flags such as `npm run tauri -- build --bundles nsis -- --locked`):

```sh
node vrf-coach/app/scripts/run.mjs setup                 # copies the sources, npm ci
node vrf-coach/app/scripts/run.mjs dev                   # interface only, in a browser (http://127.0.0.1:1420)
node vrf-coach/app/scripts/run.mjs tauri dev             # the desktop app with hot reload
node vrf-coach/app/scripts/run.mjs test                  # TypeScript tests
node vrf-coach/app/scripts/run.mjs build                 # type check and production build of the interface
node vrf-coach/app/scripts/run.mjs rust-test --locked    # Rust tests of the app
node vrf-coach/app/scripts/run.mjs tauri build --bundles nsis -- --locked   # Windows installer
```

On macOS `tauri build` makes an unsigned `.app` (`src-tauri/tauri.macos.conf.json`) for development; releases are
Windows only.

- **Replay reader.** Before `tauri` and `rust-test` commands, `scripts/build-vrfkit.mjs` compiles vrfkit from the
  repository and commit pinned in `../scripts/vrfkit.lock` (once; it is cached) and the app ships it as a sidecar.
- **Riot images.** Agent portraits and minimaps are Riot Games assets: they are downloaded from valorant-api.com at
  build time (`scripts/fetch-riot-assets.mjs`), cached in `VRF_COACH_HOME/assets`, and never stored in the repository.
  `DC_RIOT_IMAGES=0` builds without them (map outlines and letters instead); release builds set
  `DC_RIOT_IMAGES_REQUIRE=1` and stop if they are missing.
- **Everything CI runs**: `node vrf-coach/app/scripts/ci.mjs all` (TypeScript tests, type check and offline build, the
  Rust tests of the app and the engine, the third-party list check, the release config structure and the Python
  tests). Tests that need your own replays skip.
- **Third-party list.** After a dependency change, make sure `setup` and a build or `rust-test` have run (and on macOS
  run `cargo +1.86.0 fetch --locked` in `vrf-coach/app/src-tauri` and `VRF_COACH_HOME/src/vrfkit` so Windows crates are
  cached), then run `node vrf-coach/app/scripts/third-party.mjs`. It rewrites `THIRD_PARTY_LIST.md` and
  `THIRD_PARTY_LICENSES.txt` under `../docs/public/` (not the copies at the repository root), and CI fails while they
  are stale.

## Releases

Local builds are unsigned and make no update files. Releases are built by the repository's Release workflow
(`.github/workflows/release.yml`): `scripts/check-release-config.mjs` checks the configuration, the NSIS installer is
built without any secret, and a separate job (the only one with the signing key) signs the finished installer for the
updater with the pinned Tauri CLI, after Authenticode signing when that is on. `scripts/release-assets.mjs` then writes
`latest.json` and `SHA256SUMS.txt` and puts the four files into a draft GitHub release.

## Privacy rules for contributors

Replays (`.vrf`) and anything exported from them contain the account IDs of all ten players. Never commit replays,
exports, Parquet or DuckDB files, screenshots with Riot IDs, API keys or `.env` files; `.gitignore` covers the usual
names. Tests that need real matches read them from `VRF_COACH_HOME` and skip without them.
