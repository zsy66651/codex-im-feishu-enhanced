$ErrorActionPreference = "Stop"

$mutexName = "Global\CodexImFeishuEnhanced"
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$hasHandle = $false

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

try {
  try {
    $hasHandle = $mutex.WaitOne(0, $false)
  } catch [System.Threading.AbandonedMutexException] {
    $hasHandle = $true
  }

  if (-not $hasHandle) {
    exit 0
  }

  $projectRoot = $PSScriptRoot
  $stdoutLog = Join-Path $projectRoot "feishu-bot.stdout.log"
  $stderrLog = Join-Path $projectRoot "feishu-bot.stderr.log"
  $wrapperLog = Join-Path $projectRoot "feishu-bot.wrapper.log"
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

  function Write-WrapperLog {
    param([string]$Message)
    $timestamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    Add-Content -LiteralPath $wrapperLog -Value "[$timestamp] $Message"
  }

  Set-Location $projectRoot
  $env:Path = @(
    [IO.Path]::GetDirectoryName($npmCmd),
    "C:\Program Files\Git\cmd",
    (Join-Path $env:APPDATA "npm"),
    $env:Path
  ) | Where-Object { $_ } | Select-Object -Unique -join ";"
  $env:CODEX_HOME = $codexHome
  $env:CODEX_IM_CODEX_SESSIONS_ROOT = $codexSessionsRoot

  if (-not (Test-Path -LiteralPath (Join-Path $projectRoot ".env"))) {
    throw "Missing .env in $projectRoot"
  }

  Write-WrapperLog "wrapper started"

  while ($true) {
    Write-WrapperLog "launching feishu bot"
    & $npmCmd run feishu-bot 1>> $stdoutLog 2>> $stderrLog
    $exitCode = $LASTEXITCODE
    Write-WrapperLog "feishu bot exited with code $exitCode"
    Start-Sleep -Seconds 5
  }
} finally {
  if ($hasHandle) {
    $mutex.ReleaseMutex() | Out-Null
  }
  $mutex.Dispose()
}
