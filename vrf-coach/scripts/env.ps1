# Dot-source this file: `. .\vrf-coach\scripts\env.ps1`
# Points every platform-specific or regenerable artifact at a local cache outside OneDrive.

if (-not $env:VRF_COACH_HOME) { $env:VRF_COACH_HOME = Join-Path $env:LOCALAPPDATA 'vrf-coach' }
$env:VRF_COACH_REPO = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

$env:CARGO_TARGET_DIR    = Join-Path $env:VRF_COACH_HOME 'cargo-target'
$env:PYTHONPYCACHEPREFIX = Join-Path $env:VRF_COACH_HOME 'pycache'
$env:PIP_CACHE_DIR       = Join-Path $env:VRF_COACH_HOME 'pip-cache'
$env:VRF_COACH_VENV      = Join-Path $env:VRF_COACH_HOME 'venv'
$env:VRF_COACH_EXPORTS   = Join-Path $env:VRF_COACH_HOME 'exports'
$env:VRFKIT_BIN          = Join-Path $env:VRF_COACH_HOME 'bin\vrfkit.exe'
if (-not $env:VRF_COACH_REPLAYS) { $env:VRF_COACH_REPLAYS = Join-Path $env:VRF_COACH_REPO 'Valorant Demo' }

$venvScripts = Join-Path $env:VRF_COACH_VENV 'Scripts'
if (Test-Path $venvScripts) { $env:PATH = "$venvScripts;$env:PATH" }
$env:PATH = "$(Join-Path $env:VRF_COACH_HOME 'bin');$env:PATH"

New-Item -ItemType Directory -Force -Path (Join-Path $env:VRF_COACH_HOME 'bin'), $env:VRF_COACH_EXPORTS | Out-Null

# Machine-local, never committed: KEY=VALUE lines such as VRF_COACH_ME=<account uuid>.
$localEnv = Join-Path $env:VRF_COACH_HOME 'local.env'
if (Test-Path $localEnv) {
    Get-Content $localEnv | Where-Object { $_ -match '^\w+=' } | ForEach-Object {
        $k, $v = $_ -split '=', 2; Set-Item "env:$k" $v
    }
}
