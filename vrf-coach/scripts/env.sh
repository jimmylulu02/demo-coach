# Source this file (do not execute): `source vrf-coach/scripts/env.sh`
# Points every platform-specific or regenerable artifact at a local cache outside OneDrive.

export VRF_COACH_HOME="${VRF_COACH_HOME:-$HOME/.vrf-coach}"
export VRF_COACH_REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-${(%):-%x}}")/../.." && pwd)"

export CARGO_TARGET_DIR="$VRF_COACH_HOME/cargo-target"
export PYTHONPYCACHEPREFIX="$VRF_COACH_HOME/pycache"
export PIP_CACHE_DIR="$VRF_COACH_HOME/pip-cache"
export VRF_COACH_VENV="$VRF_COACH_HOME/venv"
export VRF_COACH_EXPORTS="$VRF_COACH_HOME/exports"
export VRFKIT_BIN="$VRF_COACH_HOME/bin/vrfkit"
export VRF_COACH_REPLAYS="${VRF_COACH_REPLAYS:-$VRF_COACH_REPO/Valorant Demo}"

[ -d "$HOME/.cargo/bin" ] && export PATH="$HOME/.cargo/bin:$PATH"
[ -d "$VRF_COACH_VENV/bin" ] && export PATH="$VRF_COACH_VENV/bin:$PATH"
export PATH="$VRF_COACH_HOME/bin:$PATH"

mkdir -p "$VRF_COACH_HOME/bin" "$VRF_COACH_EXPORTS"

# DuckDB 1.4.5's bundled Thrift does not compile against the newest macOS SDK libc++
# (vrf-coach/app/README.md, Tools); build C++ with the 15.2 SDK while it is installed.
_vrf_sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX15.2.sdk
if [ "$(uname)" = Darwin ] && [ -z "$SDKROOT" ] && [ -d "$_vrf_sdk" ]; then
  export SDKROOT="$_vrf_sdk"
fi
unset _vrf_sdk

# Machine-local, never committed: KEY=VALUE lines such as VRF_COACH_ME=<account uuid>.
if [ -f "$VRF_COACH_HOME/local.env" ]; then
  set -a; . "$VRF_COACH_HOME/local.env"; set +a
fi
