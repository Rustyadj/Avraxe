# Install the Avraxe desktop connector for the current Windows user and enrol this computer.
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Server https://avraxe.example -Code avxd_... [-Allow screen,input] [-Roots C:\Work]
#   powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall
# Runs at logon in your desktop session (a Windows service cannot see the desktop).
# Emergency stop: the "Avraxe - Disconnect" shortcut on your desktop, or: avraxe-connector disconnect
param([string]$Server, [string]$Code, [string]$Allow, [string]$Roots, [switch]$Uninstall, [switch]$NoTask)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'AvraxeConnector'
$task = 'AvraxeConnector'
$shortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Avraxe - Disconnect.lnk'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object CommandLine -like '*avraxe-connector.mjs*run*' | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Remove-Item -Recurse -Force $dir, $shortcut -ErrorAction SilentlyContinue
  Write-Host "Removed. The device key remains in $env:APPDATA\AvraxeConnector (delete it to forget this device; revoke it on the server too)."
  exit 0
}

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js 22+ is required: winget install OpenJS.NodeJS.LTS' }
$major = [int](& $node -p "process.versions.node.split('.')[0]")
if ($major -lt 22) { throw "Node.js 22+ is required (found $(& $node --version))" }

New-Item -ItemType Directory -Force -Path $dir | Out-Null
$src = Join-Path $PSScriptRoot 'avraxe-connector.mjs'
$dst = Join-Path $dir 'avraxe-connector.mjs'
if (Test-Path $src) { Copy-Item $src $dst -Force }
elseif ($Server) { Invoke-WebRequest -UseBasicParsing -Uri ($Server.TrimEnd('/') + '/connector/avraxe-connector.mjs') -OutFile $dst }
else { throw 'avraxe-connector.mjs not found next to this script; pass -Server to download it.' }
Set-Content -Path (Join-Path $dir 'avraxe-connector.cmd') -Value "@`"$node`" `"$dst`" %*" -Encoding ASCII

if ($Server -and $Code) {
  $enrollArgs = @($dst, 'enroll', '--server', $Server, '--code', $Code)
  if ($Allow) { $enrollArgs += @('--allow', $Allow) }
  if ($Roots) { $enrollArgs += @('--roots', $Roots) }
  & $node @enrollArgs
  if ($LASTEXITCODE -ne 0) { throw 'Enrolment failed' }
}

if (-not $NoTask) {
  $action = New-ScheduledTaskAction -Execute $node -Argument "`"$dst`" run" -WorkingDirectory $dir
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -Hidden
  Register-ScheduledTask -TaskName $task -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  $ws = New-Object -ComObject WScript.Shell
  $lnk = $ws.CreateShortcut($shortcut)
  $lnk.TargetPath = $node; $lnk.Arguments = "`"$dst`" disconnect"; $lnk.Description = 'Stop the Avraxe connector now and keep it stopped'
  $lnk.Save()
  Write-Host "Running at logon (Task Scheduler: $task). Emergency stop: the 'Avraxe - Disconnect' desktop shortcut."
}
Write-Host "Command line: $dir\avraxe-connector.cmd status | disconnect | enable"
