$ErrorActionPreference = "Stop"

$taskName = "CodexFeishuEnhanced"
$projectRoot = $PSScriptRoot
$wrapperScript = Join-Path $projectRoot "run-feishu-bot-forever.ps1"
$hiddenLauncher = Join-Path $projectRoot "launch-feishu-bot-hidden.vbs"

if (-not (Test-Path -LiteralPath $wrapperScript)) {
  throw "Missing wrapper script: $wrapperScript"
}

$launcherCommand = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$wrapperScript`""
if (Test-Path -LiteralPath $hiddenLauncher) {
  $launcherCommand = "wscript.exe `"$hiddenLauncher`""
}

$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$wrapperScript`""
$startupTrigger = New-ScheduledTaskTrigger -AtStartup -RandomDelay (New-TimeSpan -Seconds 30)
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser -RandomDelay (New-TimeSpan -Seconds 10)
$triggers = @(
  $startupTrigger
  $logonTrigger
)
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew
$settings.ExecutionTimeLimit = "PT0S"
$principal = New-ScheduledTaskPrincipal `
  -UserId $currentUser `
  -LogonType Interactive `
  -RunLevel Limited

$runKeyPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
New-Item -Path $runKeyPath -Force | Out-Null
New-ItemProperty -Path $runKeyPath -Name $taskName -Value $launcherCommand -PropertyType String -Force | Out-Null

try {
  Register-ScheduledTask `
    -TaskName $taskName `
    -Description "Keep codex-im-feishu-enhanced running for Codex and Feishu integration." `
    -Action $action `
    -Trigger $triggers `
    -Settings $settings `
    -Principal $principal `
    -Force | Out-Null
} catch {
  Write-Warning "Register-ScheduledTask failed: $($_.Exception.Message)"
}

try {
  Start-ScheduledTask -TaskName $taskName
} catch {
  # Ignore if the task is already running.
}

Start-Process powershell.exe -ArgumentList @(
  "-NoProfile",
  "-WindowStyle", "Hidden",
  "-ExecutionPolicy", "Bypass",
  "-File", $wrapperScript
) -WindowStyle Hidden
