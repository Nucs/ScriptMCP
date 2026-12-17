<#
.SYNOPSIS
    Signs ScriptMCP's Firefox build through addons.mozilla.org as a private (unlisted) add-on and stages the
    signed XPI at deployed\firefox, with a receipt proving that every file in it equals dist\firefox.
.DESCRIPTION
    Release Firefox keeps only Mozilla-signed add-ons across restarts. This is the route to a lasting
    install in the owner's Firefox without turning signature checks off, which the project forbids.

    1. Checks dist\firefox (run `npm run build` first; `npm run sign:firefox` does): add-on ID
       scriptmcp@scriptmcp.local, the data_collection_permissions declaration AMO requires of new add-ons,
       and the same version as extension\manifest.json.
    2. Refuses a version that deployed\firefox-state.json already records as signed: AMO accepts each
       version once, so signing again needs a raised version.
    3. Decrypts the API key stored by save-amo-credentials.ps1 into WEB_EXT_API_KEY / WEB_EXT_API_SECRET of
       this process only. web-ext reads them from there, so they never appear on a command line or in a
       process listing, and they are removed again before the script ends.
    4. Runs a pinned web-ext from a fresh temporary folder: `sign --channel=unlisted`. This UPLOADS the
       whole add-on to Mozilla. Mozilla's automated review usually answers within minutes; web-ext then
       downloads the signed file. web-ext leaves .amo-upload-uuid in dist\firefox; it is removed again.
       With -SignedXpi, steps 3 and 4 are skipped and that already-signed file is checked instead.
    5. Opens the signed XPI and requires: every entry outside META-INF is byte-identical (SHA-256) to the
       file at the same path in dist\firefox, no file is missing or extra, and META-INF holds Mozilla's
       signature (cose.sig or mozilla.rsa). The one tolerated difference: manifest.json may differ only in
       trailing line breaks, because AMO's signing drops the final newline.
    6. Copies it to deployed\firefox\scriptmcp-<version>.xpi and writes deployed\firefox-state.json, whose
       fileHashes describe the signed XPI's files, that is, what Firefox installs.
    With -Open it then hands the XPI to the installed Firefox, which shows its "Add ScriptMCP?" prompt.

    Footguns:
    - Step 4 is outward-facing: the first run registers scriptmcp@scriptmcp.local on the owner's AMO
      account, and every run stores that version's code with Mozilla, which may review it later.
    - After an upload, the version exists on AMO even when this script then fails (a timeout, a refused
      check): a rerun fails with "version already exists". Fetch the signed file with
      `node scripts/amo-download.mjs <version>` and pass it as -SignedXpi, or raise the version.
    - A signed XPI that fails step 5 is kept as deployed\firefox\unverified\scriptmcp-<version>-<time>.xpi
      so it can be inspected; it is never staged or opened.
    - Firefox installs the XPI file as it is. After installation,
      <profile>\extensions\scriptmcp@scriptmcp.local.xpi has the receipt's xpiSha256; that is the proof that
      the installed copy is this build.
    - Keep this file ASCII-only: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
.PARAMETER CredentialsPath
    The DPAPI-protected key written by save-amo-credentials.ps1. Default:
    %LOCALAPPDATA%\ScriptMCP\amo-credentials.json. Not read with -SignedXpi.
.PARAMETER WebExtVersion
    Exact web-ext version run through npx. It is pinned so that a new web-ext release cannot change what is
    uploaded or how the signed file is fetched.
.PARAMETER ApprovalTimeoutMinutes
    How long web-ext waits for Mozilla's review before giving up (1-240, default 30). The upload stays on
    AMO after a timeout; see the footgun above.
.PARAMETER SignedXpi
    Verify and stage this already-signed XPI instead of uploading (no key, no network). It must be the
    signature of the current dist\firefox build; the file itself is left where it is.
.PARAMETER Open
    After staging, open the signed XPI in %ProgramFiles%\Mozilla Firefox\firefox.exe (a running Firefox
    receives it in a new tab), so the owner only presses Add.
.OUTPUTS
    One compact JSON line on stdout: signed, version, xpi, xpiSha256, files, snapshotHash, channel, origin,
    manifest. web-ext's own progress lines also reach the console. Exit code 0 on success, 1 on any failure.
.NOTES
    Fails with exit code 1 and a message on stderr when: the build is missing, stale or lacks the
    declaration; the version is already signed or staged; the key file is missing or cannot be decrypted by
    this Windows user; npx or web-ext fails or times out; -SignedXpi does not exist; the signed XPI differs
    from the build in any file beyond the manifest's trailing newline; a staging path below the project is
    a link; Firefox is missing for -Open.
#>
[CmdletBinding()]
param(
    [string]$CredentialsPath = (Join-Path $env:LOCALAPPDATA 'ScriptMCP\amo-credentials.json'),
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$WebExtVersion = '10.8.0',
    [ValidateRange(1, 240)][int]$ApprovalTimeoutMinutes = 30,
    [string]$SignedXpi,
    [switch]$Open
)
$ErrorActionPreference = 'Stop'
$AddonId = 'scriptmcp@scriptmcp.local'

<#
.SYNOPSIS
    Refuses a junction or symlink between the project root and a path inside it.
.PARAMETER Root
    The project folder. Parent directories may be junctions.
.PARAMETER Candidate
    A path inside Root; missing components are allowed, so a folder about to be created passes.
.OUTPUTS
    None.
.NOTES
    Throws when Candidate is outside Root, or 'Refusing a link inside the project: <path>' on the first
    reparse point. Staging through a link could write the signed XPI or receipt somewhere unintended.
#>
function Assert-NoLinksBelow([string]$Root, [string]$Candidate) {
    $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    $current = [IO.Path]::GetFullPath($Candidate)
    if (-not $current.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Path is outside the project: $current" }
    while ($current.Length -gt $rootFull.Length) {
        if ((Test-Path -LiteralPath $current) -and ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Refusing a link inside the project: $current"
        }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

<#
.SYNOPSIS
    Reads a UTF-8 JSON file into objects.
.PARAMETER Path
    File to read.
.OUTPUTS
    [pscustomobject] The parsed JSON.
.NOTES
    Throws when the file is missing or is not valid JSON.
#>
function Read-Json([string]$Path) { return ([IO.File]::ReadAllText($Path) | ConvertFrom-Json) }

<#
.SYNOPSIS
    Hashes bytes with SHA-256.
.PARAMETER Bytes
    The data.
.OUTPUTS
    [string] Lower-case hex digest, the form the Chrome receipt and the in-browser proofs use.
#>
function Get-Sha256([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return (-join ($sha.ComputeHash($Bytes) | ForEach-Object { $_.ToString('x2') })) }
    finally { $sha.Dispose() }
}

<#
.SYNOPSIS
    Reads a zip entry completely into memory.
.PARAMETER Entry
    System.IO.Compression.ZipArchiveEntry (ScriptMCP's files are at most a few MiB each).
.OUTPUTS
    [byte[]] The entry's uncompressed bytes.
#>
function Read-EntryBytes($Entry) {
    $stream = $Entry.Open()
    $memory = New-Object IO.MemoryStream
    try { $stream.CopyTo($memory); return ,$memory.ToArray() }
    finally { $stream.Dispose(); $memory.Dispose() }
}

<#
.SYNOPSIS
    Compares two byte arrays after dropping trailing CR/LF bytes from each.
.PARAMETER Left
    First array.
.PARAMETER Right
    Second array.
.OUTPUTS
    [bool] True when they are equal apart from trailing line breaks.
.NOTES
    Used only for manifest.json, whose final newline AMO's signing drops.
#>
function Test-EqualIgnoringTrailingNewlines([byte[]]$Left, [byte[]]$Right) {
    $l = $Left.Length; while ($l -gt 0 -and ($Left[$l - 1] -eq 10 -or $Left[$l - 1] -eq 13)) { $l-- }
    $r = $Right.Length; while ($r -gt 0 -and ($Right[$r - 1] -eq 10 -or $Right[$r - 1] -eq 13)) { $r-- }
    if ($l -ne $r) { return $false }
    for ($i = 0; $i -lt $l; $i++) { if ($Left[$i] -ne $Right[$i]) { return $false } }
    return $true
}

<#
.SYNOPSIS
    Decrypts the AMO API key that save-amo-credentials.ps1 stored for this Windows user.
.PARAMETER Path
    The credentials file.
.OUTPUTS
    [pscustomobject] Issuer and Secret as plain strings. Keep them in memory only: never print or log them.
.NOTES
    Throws when the file is missing, has another format, cannot be decrypted (another user or machine:
    DPAPI binds it to the account that saved it), or holds values of the wrong shape.
#>
function Read-AmoCredentials([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "No AMO API key at $Path. Run scripts\save-amo-credentials.ps1 first." }
    $record = Read-Json $Path
    if ($record.format -ne 'scriptmcp-amo-credentials' -or $record.version -ne 1) { throw "Unrecognized AMO credentials file: $Path" }
    try {
        $issuer = [Net.NetworkCredential]::new('', (ConvertTo-SecureString -String $record.issuer)).Password
        $secret = [Net.NetworkCredential]::new('', (ConvertTo-SecureString -String $record.secret)).Password
    } catch {
        # The DPAPI message names no value, but it is replaced anyway so the remedy is what the owner reads.
        throw 'The stored AMO API key cannot be decrypted by this Windows user. Run scripts\save-amo-credentials.ps1 again.'
    }
    if ($issuer -notmatch '^user:\d+:\d+$' -or $secret -notmatch '^\S{32,}$') { throw 'The stored AMO API key has an unexpected shape. Run scripts\save-amo-credentials.ps1 again.' }
    return [pscustomobject]@{ Issuer = $issuer; Secret = $secret }
}

<#
.SYNOPSIS
    Writes UTF-8 text (no BOM) through a sibling temporary file, so readers never see half a receipt.
.PARAMETER Path
    Destination file.
.PARAMETER Text
    Content to write.
.OUTPUTS
    None.
.NOTES
    Throws on IO errors; the temporary file is removed and an existing destination is left unchanged.
#>
function Write-Atomic([string]$Path, [string]$Text) {
    $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporary, $Text, [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $Path) }
    } finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary } }
}

<#
.SYNOPSIS
    Checks a signed XPI against the hashed build: same file set, same bytes, Mozilla's signature present.
.PARAMETER Path
    The signed XPI.
.PARAMETER BuildFiles
    Case-sensitive dictionary path -> {Length, Sha256, Bytes (manifest.json only)} of dist\firefox.
.OUTPUTS
    [pscustomobject] Names (signed entry paths in ordinal order), Files (case-sensitive dictionary path ->
    {Length, Sha256} of the signed entries), Signature (META-INF entry names, ordinal order) and
    ManifestStripped (true when manifest.json differed only in trailing line breaks).
.NOTES
    Throws naming the first extra, duplicate, missing or different file, or a missing signature. Names
    compare case-sensitively, like Firefox's zip reader: "Manifest.json" is not "manifest.json".
#>
function Test-SignedXpi([string]$Path, $BuildFiles) {
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    $signature = New-Object 'System.Collections.Generic.List[string]'
    $files = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([StringComparer]::Ordinal)
    $manifestStripped = $false
    try {
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName
            if ($name.EndsWith('/')) { continue }
            if ($name.StartsWith('META-INF/', [StringComparison]::Ordinal)) { $signature.Add($name); continue }
            if (-not $BuildFiles.ContainsKey($name)) { throw "The signed XPI holds a file the build does not have: $name" }
            if ($files.ContainsKey($name)) { throw "The signed XPI holds a file twice: $name" }
            $expected = $BuildFiles[$name]
            $bytes = Read-EntryBytes $entry
            $hash = Get-Sha256 $bytes
            if ($hash -cne $expected.Sha256) {
                # AMO's signing drops manifest.json's final newline; anything else is a real difference.
                if ($name -cne 'manifest.json' -or -not (Test-EqualIgnoringTrailingNewlines $bytes $expected.Bytes)) {
                    throw "The signed XPI differs from the build in $name"
                }
                $manifestStripped = $true
            }
            $files[$name] = [pscustomobject]@{ Length = $bytes.Length; Sha256 = $hash }
        }
    } finally { $zip.Dispose() }
    foreach ($name in $BuildFiles.Keys) { if (-not $files.ContainsKey($name)) { throw "The signed XPI lacks a build file: $name" } }
    if (-not ($signature.Contains('META-INF/cose.sig') -or $signature.Contains('META-INF/mozilla.rsa'))) { throw 'The signed XPI carries no Mozilla signature in META-INF.' }
    [string[]]$names = @($files.Keys)
    [Array]::Sort($names, [StringComparer]::Ordinal)
    [string[]]$signatureNames = $signature.ToArray()
    [Array]::Sort($signatureNames, [StringComparer]::Ordinal)
    return [pscustomobject]@{ Names = $names; Files = $files; Signature = $signatureNames; ManifestStripped = $manifestStripped }
}

$work = $null
try {
    # Load the SecureString cmdlets from this PowerShell's own folder. A PowerShell 7 parent leaves its module
    # folders first in PSModulePath, and Windows PowerShell 5.1 then cannot autoload ConvertTo-SecureString
    # (seen 2026-11-26); every stored key would then look undecryptable.
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
    $project = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $dist = Join-Path $project 'dist\firefox'
    $deployed = Join-Path $project 'deployed'
    $receiptPath = Join-Path $deployed 'firefox-state.json'
    Assert-NoLinksBelow $project $dist
    Assert-NoLinksBelow $project (Join-Path $deployed 'firefox')
    Assert-NoLinksBelow $project $receiptPath

    # 1. The build must be this source's Firefox build, carrying everything AMO checks before it signs.
    $manifestPath = Join-Path $dist 'manifest.json'
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'dist\firefox is missing. Run npm run build first.' }
    $manifest = Read-Json $manifestPath
    $sourceVersion = (Read-Json (Join-Path $project 'extension\manifest.json')).version
    $gecko = $manifest.browser_specific_settings.gecko
    if ($gecko.id -cne $AddonId) { throw "dist\firefox has add-on ID '$($gecko.id)', expected $AddonId." }
    if (-not $gecko.data_collection_permissions -or @($gecko.data_collection_permissions.required).Count -eq 0) { throw 'dist\firefox lacks data_collection_permissions; AMO refuses new add-ons without it. Rebuild from current source.' }
    if ($manifest.version -cne $sourceVersion) { throw "dist\firefox is version $($manifest.version) but the source is $sourceVersion. Run npm run build first." }
    $version = [string]$manifest.version

    # 2. AMO takes each version once; catching it here beats a confusing server error after the upload.
    if (Test-Path -LiteralPath $receiptPath -PathType Leaf) {
        $previous = Read-Json $receiptPath
        if ($previous.version -ceq $version) { throw "Version $version is already signed: $($previous.xpi). Raise the version in extension\manifest.json to sign again." }
    }
    $target = Join-Path $deployed ('firefox\scriptmcp-' + $version + '.xpi')
    if (Test-Path -LiteralPath $target) { throw "A signed XPI for $version is already staged: $target" }

    # Hash the build now, before any upload, so a build changed during signing cannot pass verification.
    # web-ext's own bookkeeping file from an earlier run is not part of the build. Case-sensitive keys, like
    # Firefox's zip reader (PowerShell's own hashtables would ignore case).
    $buildFiles = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([StringComparer]::Ordinal)
    $distRoot = [IO.Path]::GetFullPath($dist).TrimEnd('\') + '\'
    foreach ($file in (Get-ChildItem -LiteralPath $dist -Recurse -File -Force | Where-Object { $_.Name -ne '.amo-upload-uuid' })) {
        $relative = $file.FullName.Substring($distRoot.Length).Replace('\', '/')
        # The snapshot JSON below is assembled by hand; these characters need no escaping in it.
        if ($relative -cnotmatch '^[A-Za-z0-9._/@+-]+$') { throw "Unexpected character in build file name: $relative" }
        $bytes = [IO.File]::ReadAllBytes($file.FullName)
        $manifestBytes = $null
        if ($relative -ceq 'manifest.json') { $manifestBytes = $bytes }
        $buildFiles[$relative] = [pscustomobject]@{ Length = $bytes.Length; Sha256 = (Get-Sha256 $bytes); Bytes = $manifestBytes }
    }

    if ($SignedXpi) {
        $signedPath = [IO.Path]::GetFullPath($SignedXpi)
        if (-not (Test-Path -LiteralPath $signedPath -PathType Leaf)) { throw "No signed XPI at $signedPath" }
        $origin = 'file'
    } else {
        # 3 + 4. Sign from a fresh folder: web-ext may leave upload bookkeeping in its working directory.
        $credentials = Read-AmoCredentials $CredentialsPath
        $npx = (Get-Command npx.cmd -ErrorAction Stop).Source
        $work = Join-Path ([IO.Path]::GetTempPath()) ('scriptmcp-sign-' + [Guid]::NewGuid().ToString('N'))
        $artifacts = Join-Path $work 'artifacts'
        New-Item -ItemType Directory -Path $artifacts -Force | Out-Null
        Push-Location -LiteralPath $work
        try {
            $env:WEB_EXT_API_KEY = $credentials.Issuer
            $env:WEB_EXT_API_SECRET = $credentials.Secret
            $credentials = $null
            & $npx --yes ('web-ext@' + $WebExtVersion) sign --channel=unlisted ('--source-dir=' + $dist) ('--artifacts-dir=' + $artifacts) `
                --no-input --no-config-discovery ('--timeout=' + 600000) ('--approval-timeout=' + ($ApprovalTimeoutMinutes * 60000))
            $exitCode = $LASTEXITCODE
        } finally {
            Remove-Item Env:WEB_EXT_API_KEY, Env:WEB_EXT_API_SECRET -ErrorAction SilentlyContinue
            Pop-Location
            # web-ext writes its upload id into the source folder; keep dist\firefox equal to the build output.
            Remove-Item -LiteralPath (Join-Path $dist '.amo-upload-uuid') -ErrorAction SilentlyContinue
        }
        if ($exitCode -ne 0) { throw "web-ext sign failed with exit code $exitCode (its output is above)." }
        $signed = @(Get-ChildItem -LiteralPath $artifacts -Filter '*.xpi' -File)
        if ($signed.Count -ne 1) { throw "Expected one signed XPI from web-ext, found $($signed.Count) in $artifacts." }
        $signedPath = $signed[0].FullName
        $origin = 'upload'
    }

    # 5. Proof that Mozilla signed exactly this build. A downloaded file that fails is kept for inspection:
    # the version is used up on AMO, so this copy may be the only one at hand.
    try { $checked = Test-SignedXpi $signedPath $buildFiles }
    catch {
        if ($origin -eq 'upload') {
            $keep = Join-Path $deployed ('firefox\unverified\scriptmcp-' + $version + '-' + (Get-Date -Format 'yyyyMMddHHmmss') + '.xpi')
            Assert-NoLinksBelow $project $keep
            New-Item -ItemType Directory -Path (Split-Path -Parent $keep) -Force | Out-Null
            Copy-Item -LiteralPath $signedPath -Destination $keep
            throw ($_.Exception.Message + " (signed file kept at $keep, not staged)")
        }
        throw
    }

    # 6. Stage and record. snapshotHash uses the Chrome receipt's formula (SHA-256 of
    # JSON.stringify([[path, byteLength, sha256], ...])) over the signed files, in ordinal path order.
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Assert-NoLinksBelow $project $target
    Copy-Item -LiteralPath $signedPath -Destination $target
    $xpiSha256 = Get-Sha256 ([IO.File]::ReadAllBytes($target))
    $fileHashes = [ordered]@{}
    $snapshotParts = foreach ($path in $checked.Names) {
        $fileHashes[$path] = $checked.Files[$path].Sha256
        '["' + $path + '",' + $checked.Files[$path].Length + ',"' + $checked.Files[$path].Sha256 + '"]'
    }
    $snapshotHash = Get-Sha256 ([Text.UTF8Encoding]::new($false).GetBytes('[' + ($snapshotParts -join ',') + ']'))
    $manifestNote = if ($checked.ManifestStripped) { 'final newline dropped by AMO' } else { 'identical' }
    $receipt = [ordered]@{
        version      = $version
        id           = $AddonId
        channel      = 'unlisted'
        origin       = $origin
        signedAt     = [DateTime]::UtcNow.ToString('o')
        webExt       = $(if ($origin -eq 'upload') { $WebExtVersion } else { $null })
        source       = $dist
        xpi          = $target
        xpiSha256    = $xpiSha256
        xpiBytes     = (Get-Item -LiteralPath $target).Length
        signature    = $checked.Signature
        manifest     = $manifestNote
        buildManifestSha256 = $buildFiles['manifest.json'].Sha256
        files        = $checked.Files.Count
        snapshotHash = $snapshotHash
        fileHashes   = $fileHashes
    }
    Write-Atomic $receiptPath (($receipt | ConvertTo-Json -Depth 5) + "`r`n")

    if ($Open) {
        $firefox = Join-Path $env:ProgramFiles 'Mozilla Firefox\firefox.exe'
        if (-not (Test-Path -LiteralPath $firefox -PathType Leaf)) { throw "Signed and staged, but Firefox is not at $firefox to open it." }
        Start-Process -FilePath $firefox -ArgumentList ('"' + $target + '"')
    }
    [ordered]@{ signed = $true; version = $version; xpi = $target; xpiSha256 = $xpiSha256; files = $checked.Files.Count; snapshotHash = $snapshotHash; channel = 'unlisted'; origin = $origin; manifest = $manifestNote } | ConvertTo-Json -Compress
    exit 0
} catch {
    [Console]::Error.WriteLine('sign-firefox: ' + $_.Exception.Message)
    exit 1
} finally {
    if ($work -and (Test-Path -LiteralPath $work)) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
