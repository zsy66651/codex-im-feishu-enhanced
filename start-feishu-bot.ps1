$ErrorActionPreference = "Stop"

function Resolve-CommandPath {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Name,
    [string[]]$Candidates = @()
  )

  $command = Get-Command -Name $Name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($command -and $command.Source) {
    return $command.Source
  }

  foreach ($candidate in $Candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) {
      return $candidate
    }
  }

  throw "Missing required command: $Name"
}

$npmCmd = Resolve-CommandPath -Name "npm.cmd" -Candidates @(
  "C:\Program Files\nodejs\npm.cmd",
  "C:\Program Files (x86)\nodejs\npm.cmd"
)
$userHome = [Environment]::GetFolderPath("UserProfile")
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $userHome ".codex" }
$codexSessionsRoot = if ($env:CODEX_IM_CODEX_SESSIONS_ROOT) {
  $env:CODEX_IM_CODEX_SESSIONS_ROOT
} else {
  Join-Path $codexHome "sessions"
}

$env:Path = @(
  [IO.Path]::GetDirectoryName($npmCmd),
  "C:\Program Files\Git\cmd",
  (Join-Path $env:APPDATA "npm"),
  $env:Path
) | Where-Object { $_ } | Select-Object -Unique -join ";"

$env:CODEX_HOME = $codexHome
$env:CODEX_IM_CODEX_SESSIONS_ROOT = $codexSessionsRoot

Set-Location $PSScriptRoot

if (-not (Test-Path ".env")) {
  throw "Missing .env in $PSScriptRoot"
}

& $npmCmd run feishu-bot
exit $LASTEXITCODE
