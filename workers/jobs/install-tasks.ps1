# Puts the four movable PC jobs behind the Jobs dashboard's runner (run-job.cjs).
#
#   powershell -ExecutionPolicy Bypass -File workers\jobs\install-tasks.ps1          # switch over
#   powershell -ExecutionPolicy Bypass -File workers\jobs\install-tasks.ps1 -Undo    # put the old actions back
#
# Each task keeps its triggers (log-in plus its timer). Only its action changes:
# instead of starting the job directly, it starts the runner, which asks the API
# whether the job runs on the PC or on the server. The original actions and time
# limits are saved in .cache\jobs\original-tasks.json for -Undo. The runner
# supervises a job for as long as it runs, so the time limit is lifted.
#
# Running instances are not touched. Stop a job's old instance (or let it finish)
# for the runner to take over; until then the runner finds the job's own lock held
# and exits. The Instagram DMs task is not changed: it can only run on the PC.
param([switch]$Undo)
$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$saved = Join-Path $repo '.cache\jobs\original-tasks.json'
$node = (Get-Command node -ErrorAction Stop).Source
$runner = Join-Path $repo 'workers\jobs\run-job.cjs'
$tasks = [ordered]@{
  'BestSoftphone Email Finder'  = 'email-finder'
  'BestSoftphone Maps Refresh'  = 'maps-refresh'
  'BestSoftphone Opening Hours' = 'opening-hours'
  'BestSoftphone Meta Ads'      = 'meta-ads'
}

if ($Undo) {
  if (-not (Test-Path -LiteralPath $saved)) { throw "Nothing to undo: $saved is missing." }
  $original = Get-Content -LiteralPath $saved -Raw | ConvertFrom-Json
  foreach ($entry in $original) {
    $action = New-ScheduledTaskAction -Execute $entry.Execute -Argument $entry.Arguments -WorkingDirectory $entry.WorkingDirectory
    $task = Get-ScheduledTask -TaskName $entry.TaskName
    $task.Settings.ExecutionTimeLimit = $entry.ExecutionTimeLimit
    Set-ScheduledTask -TaskName $entry.TaskName -Action $action -Settings $task.Settings | Out-Null
    Write-Output "Restored: $($entry.TaskName)"
  }
  exit 0
}

New-Item -ItemType Directory -Force -Path (Split-Path $saved) | Out-Null
$original = @()
foreach ($name in $tasks.Keys) {
  $task = Get-ScheduledTask -TaskName $name
  $a = $task.Actions[0]
  if ($a.Arguments -like '*run-job.cjs*') {
    Write-Output "Already behind the runner: $name"
    if (Test-Path -LiteralPath $saved) { $original += @((Get-Content -LiteralPath $saved -Raw | ConvertFrom-Json) | Where-Object TaskName -eq $name) }
    continue
  }
  $original += [pscustomobject]@{
    TaskName           = $name
    Execute            = $a.Execute
    Arguments          = $a.Arguments
    WorkingDirectory   = $a.WorkingDirectory
    ExecutionTimeLimit = $task.Settings.ExecutionTimeLimit
  }
  $job = $tasks[$name]
  $action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$node`" `"$runner`" $job" -WorkingDirectory $repo
  $task.Settings.ExecutionTimeLimit = 'PT0S'
  Set-ScheduledTask -TaskName $name -Action $action -Settings $task.Settings | Out-Null
  Write-Output "Behind the runner now: $name ($job)"
}
$original | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $saved -Encoding UTF8
Write-Output "Saved the original actions to $saved (use -Undo to restore them)."
