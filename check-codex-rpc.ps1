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

$nodeCmd = Resolve-CommandPath -Name "node.exe" -Candidates @(
  "C:\Program Files\nodejs\node.exe",
  "C:\Program Files (x86)\nodejs\node.exe"
)
$userHome = [Environment]::GetFolderPath("UserProfile")
$codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $userHome ".codex" }
$codexSessionsRoot = if ($env:CODEX_IM_CODEX_SESSIONS_ROOT) {
  $env:CODEX_IM_CODEX_SESSIONS_ROOT
} else {
  Join-Path $codexHome "sessions"
}
$defaultCodexCommand = Join-Path (Join-Path $env:APPDATA "npm") "codex.cmd"

$env:Path = @(
  [IO.Path]::GetDirectoryName($nodeCmd),
  "C:\Program Files\Git\cmd",
  (Join-Path $env:APPDATA "npm"),
  $env:Path
) | Where-Object { $_ } | Select-Object -Unique -join ";"

$env:CODEX_HOME = $codexHome
$env:CODEX_IM_CODEX_SESSIONS_ROOT = $codexSessionsRoot

Set-Location $PSScriptRoot

@'
const { CodexRpcClient } = require("./src/infra/codex/rpc-client");

(async () => {
  const client = new CodexRpcClient({
    env: { ...process.env },
    codexCommand: process.env.CODEX_IM_CODEX_COMMAND || process.env.CODEX_IM_CHECK_CODEX_COMMAND || "",
  });
  await client.connect();
  await client.initialize();
  const response = await client.listModels();
  const models = response?.result?.data || response?.data || response?.models || [];
  console.log(JSON.stringify({
    ok: true,
    count: Array.isArray(models) ? models.length : -1,
    first: Array.isArray(models) && models[0] ? (models[0].id || models[0].model || "") : ""
  }, null, 2));
  process.exit(0);
})().catch((error) => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
'@ | & $nodeCmd -
