param(
    [string]$Time = "08:00",
    [string]$TaskName = "TikTokStreakKeeper"
)

$ProjectDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$NodePath = (Get-Command node -ErrorAction Stop).Source

$Action = New-ScheduledTaskAction `
    -Execute $NodePath `
    -Argument "src/index.js" `
    -WorkingDirectory $ProjectDir

$Trigger = New-ScheduledTaskTrigger -Daily -At $Time
$Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "Run TikTok Streak Keeper daily without missing streaks" `
    -Force | Out-Null

Write-Host "[OK] Registered Windows Scheduled Task '$TaskName' daily at $Time in $ProjectDir"
