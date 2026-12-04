# Register (or remove) a Windows Scheduled Task that runs the daily scan.
#
#   powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1
#   powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1 -At "16:00"
#   powershell -ExecutionPolicy Bypass -File tools\schedule-daily-scan.ps1 -Unregister
#
# The task runs the seed + scan runner once a day. It never imports into the
# official songbook. Keep AUTOMATION_ENABLED=true and CATALOG_DAILY_LIMIT set
# in your local .env; the job respects both.

param(
    [string]$At = '09:00',
    [switch]$Unregister
)

$ErrorActionPreference = 'Stop'

$taskName = 'Randel Karaoke - Daily Catalog Scan'
$repo = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $repo 'tools\run-daily-scan.mjs'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source

if ($Unregister) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    Write-Host "Removed scheduled task: $taskName"
    exit 0
}

if (-not $node) {
    throw 'node.exe was not found on PATH. Install Node 18+ first.'
}
if (-not (Test-Path $runner)) {
    throw "Runner not found: $runner"
}
if (-not (Test-Path (Join-Path $repo '.env'))) {
    Write-Warning 'No .env file found in the repo root. The job needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.'
}

$action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}"' -f $runner) -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force `
    -Description 'Randel karaoke: seed and rate-limited YouTube scan of the admin catalog. Never imports matches.'

Write-Host "Registered '$taskName' to run daily at $At."
Write-Host ''
Write-Host 'Check status:'
Write-Host "  Get-ScheduledTask -TaskName '$taskName' | Select-Object TaskName,State"
Write-Host "  Get-ScheduledTaskInfo -TaskName '$taskName' | Select-Object LastRunTime,LastTaskResult,NextRunTime"
Write-Host ''
Write-Host 'Logs are written to tools\logs\scan-<timestamp>.log'
Write-Host 'The task runs only while you are logged in (interactive token).'
