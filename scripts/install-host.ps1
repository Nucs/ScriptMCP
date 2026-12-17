<#
.SYNOPSIS
    Installs ScriptMCP's per-user global host and automatic MCP entry points without asking for URLs.
.DESCRIPTION
    Creates a hidden logon task, a command available through the user's PATH, and global Claude/Codex
    MCP registrations. Existing scripts and host credentials are preserved. The host keeps listening
    independently of any one MCP client or browser window. Run again after updating host code.
.PARAMETER NoRegister
    Leave MCP client registrations unchanged; still install/start the host and command.
.OUTPUTS
    Non-secret installation paths and task status. Never prints the host token.
.NOTES
    Requires Windows PowerShell 5.1+, Node 22+, and npm ci in the ScriptMCP package.
    Throws on invalid paths, failed host initialization, task setup, or client registration.
#>
[CmdletBinding()]
param([switch]$NoRegister)
$ErrorActionPreference = 'Stop'
$packageRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$profileRoot = Join-Path $env:USERPROFILE '.scriptmcp'
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$daemonPath = Join-Path $packageRoot 'server\daemon.mjs'
$clientPath = Join-Path $packageRoot 'server\index.mjs'
$taskName = 'ScriptMCP-Host'
$launcherPath = Join-Path $profileRoot 'run-host.ps1'
$logPath = Join-Path $profileRoot 'host.log'
$binPath = Join-Path $env:LOCALAPPDATA 'ScriptMCP\bin'
$powershellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

<#
.SYNOPSIS
    Quotes a literal path for the generated PowerShell launcher without allowing command interpolation.
.PARAMETER Value
    Path or text to quote.
.OUTPUTS
    A single-quoted PowerShell literal.
#>
function ConvertTo-Literal([string]$Value) { return "'" + $Value.Replace("'", "''") + "'" }

<#
.SYNOPSIS
    Probes the authenticated local host without starting another instance or printing its credentials.
.OUTPUTS
    Parsed host status, or null if no ready authenticated host answered.
#>
function Get-HostStatus {
    $savedHome = $env:SCRIPTMCP_HOME
    try {
        $env:SCRIPTMCP_HOME = $profileRoot
        $statusJson = & $nodePath $daemonPath --status 2>$null | Out-String
        if ($LASTEXITCODE -ne 0) { return $null }
        return ($statusJson | ConvertFrom-Json)
    } catch { return $null }
    finally { $env:SCRIPTMCP_HOME = $savedHome }
}

<#
.SYNOPSIS
    Updates only ScriptMCP's Codex registration, including when the installed CLI predates app settings.
.PARAMETER Command
    Executable for the stdio transport.
.PARAMETER Arguments
    Exact executable arguments; no shell interpolation is used.
.OUTPUTS
    None. Keeps unrelated configuration and an adjacent backup; skips an absent Codex config.
.NOTES
    Throws if the config changes concurrently, contains a quote in a literal path, or replacement fails.
#>
function Register-CodexHost([string]$Command, [string[]]$Arguments) {
    $configPath = Join-Path $env:USERPROFILE '.codex\config.toml'
    if (-not (Test-Path -LiteralPath $configPath)) { return }
    foreach ($value in @($Command) + $Arguments) { if ($value.Contains("'")) { throw 'A Codex registration path contains an unsupported literal quote.' } }
    $original = [IO.File]::ReadAllText($configPath)
    $commandLine = "command = '" + $Command + "'"
    $argsLine = 'args = [' + (($Arguments | ForEach-Object { "'" + $_ + "'" }) -join ', ') + ']'
    $table = [regex]::Match($original, '(?ms)^\[mcp_servers\.scriptmcp\][ \t]*\r?\n(.*?)(?=^\[|\z)')
    if ($table.Success) {
        $body = $table.Groups[1].Value
        $body = if ($body -match '(?m)^command\s*=') { [regex]::Replace($body, '(?m)^command\s*=.*$', $commandLine) } else { "$commandLine`r`n$body" }
        $body = if ($body -match '(?m)^args\s*=') { [regex]::Replace($body, '(?ms)^args\s*=\s*\[.*?\][ \t]*\r?$', $argsLine) } else { "$argsLine`r`n$body" }
        $updated = $original.Substring(0, $table.Groups[1].Index) + $body + $original.Substring($table.Groups[1].Index + $table.Groups[1].Length)
    } else { $updated = $original.TrimEnd() + "`r`n`r`n[mcp_servers.scriptmcp]`r`n$commandLine`r`n$argsLine`r`n" }
    $temporary = $configPath + '.scriptmcp-' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporary, $updated, [Text.UTF8Encoding]::new($false))
        if ([IO.File]::ReadAllText($configPath) -cne $original) { throw 'Codex configuration changed concurrently; retry registration.' }
        [IO.File]::Replace($temporary, $configPath, ($configPath + '.scriptmcp.bak'))
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
}

foreach ($required in @($daemonPath, $clientPath, (Join-Path $packageRoot 'node_modules\@modelcontextprotocol\sdk\package.json'))) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing prerequisite: $required" }
}
if (Test-Path -LiteralPath $profileRoot) {
    if ((Get-Item -LiteralPath $profileRoot).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a linked ScriptMCP profile directory.' }
}
New-Item -ItemType Directory -Path $profileRoot -Force | Out-Null
$previousHome = $env:SCRIPTMCP_HOME
try {
    $env:SCRIPTMCP_HOME = $profileRoot
    & $nodePath $daemonPath --init
    if ($LASTEXITCODE) { throw 'ScriptMCP host initialization failed.' }
} finally { $env:SCRIPTMCP_HOME = $previousHome }

$previousHost = Get-HostStatus
if ($previousHost) {
    if ($previousHost.service -ne 'scriptmcp' -or [IO.Path]::GetFullPath($previousHost.home) -ne $profileRoot) { throw 'A different host owns the configured listener.' }
    $savedHome = $env:SCRIPTMCP_HOME
    try {
        $env:SCRIPTMCP_HOME = $profileRoot
        & $nodePath $daemonPath --stop
        if ($LASTEXITCODE) { throw 'Could not stop the previous host safely; installation was not continued.' }
    } finally { $env:SCRIPTMCP_HOME = $savedHome }
}

# The task is the long-lived process owner. Its window remains hidden and its exit status drives
# Task Scheduler restart-on-failure, rather than making every agent own another host instance.
$launcher = @(
    '$ErrorActionPreference = ''Stop''',
    ('$env:SCRIPTMCP_HOME = ' + (ConvertTo-Literal $profileRoot)),
    ('$hostLog = ' + (ConvertTo-Literal $logPath)),
    'if ((Test-Path -LiteralPath $hostLog) -and (Get-Item -LiteralPath $hostLog).Length -gt 1048576) { Move-Item -LiteralPath $hostLog -Destination ($hostLog + ''.old'') -Force }',
    ('& ' + (ConvertTo-Literal $nodePath) + ' ' + (ConvertTo-Literal $daemonPath) + ' *>> $hostLog'),
    'exit $LASTEXITCODE'
) -join "`r`n"
Set-Content -LiteralPath $launcherPath -Value $launcher -Encoding UTF8
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $powershellPath -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $launcherPath + '"') -WorkingDirectory $packageRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
$principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    # Do not repurpose an unrelated task that happens to have the same name.
    if ($existing.Actions.Execute -ne $powershellPath -or $existing.Actions.Arguments -notlike ('*' + $launcherPath + '*')) { throw 'An unrelated task already uses ScriptMCP-Host.' }
    if ($existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName }
}
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'ScriptMCP shared local host and userscript folder watcher.' -Force | Out-Null
Set-Content -LiteralPath (Join-Path $profileRoot 'host-task.json') -Value '{"taskName":"ScriptMCP-Host"}' -Encoding UTF8
Start-ScheduledTask -TaskName $taskName
$readyStatus = $null
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    $candidate = Get-HostStatus
    if ($candidate -and $candidate.service -eq 'scriptmcp' -and $candidate.protocol -eq 2 -and [IO.Path]::GetFullPath($candidate.home) -eq $profileRoot) { $readyStatus = $candidate; break }
    Start-Sleep -Milliseconds 300
}
if (-not $readyStatus) { throw ('ScriptMCP did not become ready. Inspect ' + $logPath) }
if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { throw 'The host is running outside its scheduled task; task ownership was not established.' }
@{ version = (Get-Content -LiteralPath (Join-Path $packageRoot 'package.json') -Raw | ConvertFrom-Json).version; taskName = $taskName;
   daemonId = $readyStatus.daemonId; pid = $readyStatus.pid; installedAt = [DateTimeOffset]::UtcNow.ToString('o'); entry = $daemonPath } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $profileRoot 'install-state.json') -Encoding UTF8

New-Item -ItemType Directory -Path $binPath -Force | Out-Null
$commandPath = Join-Path $binPath 'scriptmcp.cmd'
Set-Content -LiteralPath $commandPath -Value ('@echo off' + "`r`n" + '"' + $nodePath + '" "' + $clientPath + '" %*' + "`r`n") -Encoding ASCII
$userPath = [string][Environment]::GetEnvironmentVariable('Path', 'User')
if (@($userPath -split ';' | ForEach-Object { $_.TrimEnd('\') }) -notcontains $binPath.TrimEnd('\')) {
    [Environment]::SetEnvironmentVariable('Path', (($userPath.TrimEnd(';') + ';' + $binPath).TrimStart(';')), 'User')
}
if (-not $NoRegister) {
    $proxyPath = Join-Path $env:LOCALAPPDATA 'LazyMcp\bin\lazymcp.exe'
    $registrationCommand = $nodePath
    $registrationArgs = @($clientPath)
    if (Test-Path -LiteralPath $proxyPath) {
        $registrationCommand = $proxyPath
        $registrationArgs = @('--name', 'scriptmcp', '--idle-minutes', '15', '--', $nodePath, $clientPath)
    }
    if (Get-Command claude -ErrorAction SilentlyContinue) {
        # Windows PowerShell 5.1 treats native stderr as an ErrorRecord even when redirected.
        # A missing first-install entry is expected; restore strict errors before adding it.
        $savedPreference = $ErrorActionPreference
        try { $ErrorActionPreference = 'Continue'; & claude mcp remove scriptmcp --scope user *> $null }
        finally { $ErrorActionPreference = $savedPreference }
        & claude mcp add scriptmcp --scope user -- $registrationCommand @registrationArgs
        if ($LASTEXITCODE) { throw 'Claude MCP registration failed.' }
    }
    Register-CodexHost $registrationCommand $registrationArgs
}
Write-Output ('ScriptMCP host task: ' + (Get-ScheduledTask -TaskName $taskName).State)
Write-Output ('Scripts: ' + (Join-Path $profileRoot 'scripts'))
Write-Output ('Global command: ' + $commandPath)
& (Join-Path $PSScriptRoot 'install-firefox-native.ps1') -Home $profileRoot
