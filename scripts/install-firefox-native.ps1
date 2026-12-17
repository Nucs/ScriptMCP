<#
.SYNOPSIS
    Registers ScriptMCP's fixed Firefox native bootstrap for the current Windows user.
.DESCRIPTION
    Writes an owned manifest and launcher, then registers only its exact HKCU Mozilla key.
    Does not start a browser/daemon, change MCP clients or expose a host credential.
.PARAMETER ScriptMcpHome
    Shared host home; -Home is an alias. Defaults to USERPROFILE\.scriptmcp.
.PARAMETER NativeName
    Native host registration name; isolated tests must use a unique name.
.PARAMETER OutputDirectory
    Owned manifest/launcher directory; isolated tests must supply a private directory.
.PARAMETER Uninstall
    Removes only a registration still pointing to this exact owned manifest; retains generated files.
#>
[CmdletBinding()]
param(
    [Alias('Home')][string]$ScriptMcpHome = (Join-Path $env:USERPROFILE '.scriptmcp'),
    [ValidatePattern('^[a-z0-9_]+(\.[a-z0-9_]+)*$')][string]$NativeName = 'com.scriptmcp.host',
    [string]$OutputDirectory,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
if ($NativeName.Length -gt 128) { throw 'Native host name exceeds 128 characters.' }
$ScriptMcpHome = [IO.Path]::GetFullPath($ScriptMcpHome)
if (-not $OutputDirectory) { $OutputDirectory = Join-Path $ScriptMcpHome 'native\firefox' }
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)
if ($OutputDirectory -eq [IO.Path]::GetPathRoot($OutputDirectory)) { throw 'Native output must be a dedicated directory, not a drive root.' }
$manifestPath = Join-Path $OutputDirectory ($NativeName + '.json')
$launcherPath = Join-Path $OutputDirectory ($NativeName + '.cmd')
$markerPath = Join-Path $OutputDirectory '.scriptmcp-native-owner.json'
$registryName = 'Software\Mozilla\NativeMessagingHosts\' + $NativeName
$addonId = 'scriptmcp@scriptmcp.local'

function Assert-NoLinks([string]$Path) {
    $candidate = [IO.Path]::GetFullPath($Path)
    while ($candidate) {
        if (Test-Path -LiteralPath $candidate) {
            if ((Get-Item -LiteralPath $candidate -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing linked native host paths.' }
        }
        $parent = [IO.Path]::GetDirectoryName($candidate)
        if ($parent -eq $candidate) { break }
        $candidate = $parent
    }
}
function Read-Json([string]$Path) { return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json) }
function Write-Owned([string]$Path, [string]$Text) {
    Assert-NoLinks $Path
    $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporary, $Text, [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $Path) }
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
}
Assert-NoLinks $ScriptMcpHome
Assert-NoLinks $OutputDirectory
$registered = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($registryName)
try { $existingManifest = if ($registered) { [string]$registered.GetValue('') } else { $null } }
finally { if ($registered) { $registered.Dispose() } }
if ($existingManifest -and [IO.Path]::GetFullPath($existingManifest) -ine $manifestPath) { throw 'An unrelated native host registration already uses this name.' }

$owned = $false
if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
    Assert-NoLinks $markerPath
    $marker = Read-Json $markerPath
    if ($marker.owner -ne 'scriptmcp-firefox-native' -or $marker.schema -ne 1 -or $marker.name -cne $NativeName -or $marker.home -ine $ScriptMcpHome -or $marker.manifestPath -ine $manifestPath -or $marker.launcherPath -ine $launcherPath) { throw 'Native host output belongs to another installation.' }
    $owned = $true
}
if ($Uninstall) {
    if ($existingManifest) {
        if (-not $owned) { throw 'Refusing to remove a native registration without its ownership marker.' }
        [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($registryName, $false)
    }
    [ordered]@{ unregistered = [bool]$existingManifest; manifestPath = $manifestPath; launcherPath = $launcherPath; registryKey = ('HKCU\' + $registryName) } | ConvertTo-Json -Compress
    return
}
foreach ($path in @($manifestPath, $launcherPath, $markerPath)) {
    Assert-NoLinks $path
    if ((Test-Path -LiteralPath $path) -and -not $owned) { throw 'Refusing to replace unowned native host files.' }
}
if (Test-Path -LiteralPath $manifestPath) {
    $old = Read-Json $manifestPath
    if ($old.name -cne $NativeName -or $old.type -ne 'stdio' -or $old.path -ine $launcherPath -or @($old.allowed_extensions).Count -ne 1 -or $old.allowed_extensions[0] -cne $addonId) { throw 'Existing native manifest does not match this installation.' }
}
$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$entryPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\server\native-host.mjs'))
if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) { throw 'ScriptMCP native bootstrap entry is missing.' }
Assert-NoLinks $entryPath
foreach ($path in @($nodePath, $entryPath, $ScriptMcpHome)) { if ($path -match '["\r\n\x00]') { throw 'A native launcher path contains unsupported characters.' } }
New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
Assert-NoLinks $OutputDirectory
$launcher = @(
    '@echo off',
    'setlocal DisableDelayedExpansion',
    ('set "SCRIPTMCP_HOME=' + $ScriptMcpHome.Replace('%', '%%') + '"'),
    ('"' + $nodePath.Replace('%', '%%') + '" "' + $entryPath.Replace('%', '%%') + '" %*'),
    'exit /b %errorlevel%'
) -join "`r`n"
$manifest = [ordered]@{ name = $NativeName; description = 'ScriptMCP Firefox shared-host bootstrap'; path = $launcherPath; type = 'stdio'; allowed_extensions = @($addonId) }
$marker = [ordered]@{ owner = 'scriptmcp-firefox-native'; schema = 1; name = $NativeName; home = $ScriptMcpHome; manifestPath = $manifestPath; launcherPath = $launcherPath }
Write-Owned $launcherPath ($launcher + "`r`n")
Write-Owned $manifestPath (($manifest | ConvertTo-Json) + "`r`n")
Write-Owned $markerPath (($marker | ConvertTo-Json) + "`r`n")
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($registryName)
try { $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String) }
finally { $key.Dispose() }
[ordered]@{ registered = $true; manifestPath = $manifestPath; launcherPath = $launcherPath; registryKey = ('HKCU\' + $registryName); home = $ScriptMcpHome } | ConvertTo-Json -Compress
