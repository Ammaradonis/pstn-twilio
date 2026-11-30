# Schedules the jsonOpeningHours pass over U.S. Conquest: "opening-hours.cjs run" at log-in and
# every 6 hours. Each run fills the column from openingTimes (the weekly Maps refresh) and reads up
# to 2,000 school websites that have no hours yet; it exits at once if another copy is running.
# conhost --headless keeps the console hidden.
#   Install:  powershell -ExecutionPolicy Bypass -File workers\maps-refresh\install-hours-task.ps1
#   Remove:   Unregister-ScheduledTask -TaskName "BestSoftphone Opening Hours" -Confirm:$false
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Resolve-Path (Join-Path $here "..\..")
$node = (Get-Command node.exe -ErrorAction Stop).Source
$script = Join-Path $here "opening-hours.cjs"
$action = New-ScheduledTaskAction -Execute "conhost.exe" `
    -Argument "--headless `"$node`" `"$script`" run" -WorkingDirectory $repo
$atLogOn = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$every6h = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 6)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 5) -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName "BestSoftphone Opening Hours" -Action $action -Trigger @($atLogOn, $every6h) `
    -Settings $settings -Description "Keeps the jsonOpeningHours column of U.S. Conquest current (Google listing hours, else the school's website)" `
    -Force | Out-Null
Write-Output "Installed: jsonOpeningHours is refreshed at log-in and every 6 hours."
