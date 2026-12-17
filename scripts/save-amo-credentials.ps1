<#
.SYNOPSIS
    Asks for the owner's addons.mozilla.org API key in a small window (or reads it from standard input)
    and stores it encrypted for this Windows account, so sign-firefox.ps1 can sign ScriptMCP without the
    key ever being typed into a terminal, printed, or committed.
.DESCRIPTION
    Shows a Windows Forms dialog with a "JWT issuer" field and a masked "JWT secret" field: the two
    values addons.mozilla.org shows under Tools > Manage API Keys. Save trims both, checks AMO's shapes
    and writes -Path as JSON holding each value as a DPAPI string (ConvertFrom-SecureString without
    -Key). Only this Windows user on this machine can decrypt it: a copied file, another account or
    another machine cannot. stdout gets one JSON line without the values; nothing else is printed.
    With -FromStdin the same checks and the same file apply, but the values come from standard input.

    Footguns:
    - The dialog needs an interactive desktop. In a service, scheduled task or SSH session it never
      appears and the call waits until it is killed.
    - Saving replaces the stored pair. AMO's "Generate new credentials" revokes the previous pair, so
      always store the newest one; a revoked pair makes signing fail with 401 Unauthorized.
    - The issuer is not secret, but it is stored encrypted too, so the file has one shape and one reader
      (Read-AmoCredentials in sign-firefox.ps1).
    - Keep this file ASCII-only: Windows PowerShell 5.1 reads a BOM-less script as ANSI.
    - -FromStdin is for a caller that already holds the key (a password manager, an agent the owner
      gave it to). Pipe it in; never pass it as an argument, where other processes can read the command
      line. Whoever produced the input still holds a copy.
.PARAMETER Path
    Destination file. Defaults to %LOCALAPPDATA%\ScriptMCP\amo-credentials.json, outside every Git
    repository; its folder is created when missing. A link (junction or symlink) anywhere on the path is
    refused, so the secret cannot be redirected into a synchronized or shared folder.
.PARAMETER FromStdin
    Read the JWT issuer from the first line and the JWT secret from the second line of standard input
    instead of showing the window. Both are trimmed and checked for the same shapes as in the window.
.OUTPUTS
    One compact JSON line on stdout: {"saved":true,"path":"..."} or {"saved":false,"reason":"cancelled"}.
    Exit code 0 when saved, 1 when the owner cancelled, 2 on any failure (the message goes to stderr).
.NOTES
    Fails with exit code 2 when Windows Forms cannot start (no desktop), when standard input does not
    hold two values of the right shapes (-FromStdin; the message never repeats the input), when a path
    component is a link, or when the folder or file cannot be written. A failed write leaves the previous
    file untouched.
#>
[CmdletBinding()]
param(
    [string]$Path = (Join-Path $env:LOCALAPPDATA 'ScriptMCP\amo-credentials.json'),
    [switch]$FromStdin
)
$ErrorActionPreference = 'Stop'

<#
.SYNOPSIS
    Refuses a path that passes through a junction or symlink.
.PARAMETER Candidate
    Absolute or relative path; every existing component from the leaf up to the drive root is checked.
.OUTPUTS
    None.
.NOTES
    Throws 'Refusing a linked credentials path.' on the first reparse point found. Missing components are
    skipped, so a not-yet-created file or folder is allowed.
#>
function Assert-NoLinks([string]$Candidate) {
    $current = [IO.Path]::GetFullPath($Candidate)
    while ($current) {
        if ((Test-Path -LiteralPath $current) -and ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing a linked credentials path.'
        }
        $parent = [IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) { break }
        $current = $parent
    }
}

<#
.SYNOPSIS
    Checks the two values against AMO's shapes: issuer "user:<digits>:<digits>", secret 32+ non-space
    characters (AMO issues 64 hex characters; the looser rule survives a format change on their side).
.PARAMETER Issuer
    Trimmed JWT issuer.
.PARAMETER Secret
    Trimmed JWT secret.
.OUTPUTS
    [string] $null when both fit, else a message naming the field. The message never contains a value.
#>
function Get-ShapeProblem([string]$Issuer, [string]$Secret) {
    if ($Issuer -notmatch '^user:\d+:\d+$') { return 'The JWT issuer should look like user:12345678:123. Copy it again from the AMO page.' }
    if ($Secret -notmatch '^\S{32,}$') { return 'The JWT secret looks incomplete (it is a long string without spaces). Copy it again.' }
    return $null
}

<#
.SYNOPSIS
    Encrypts one value with DPAPI for the current Windows user.
.PARAMETER Value
    Plain text to protect; never logged.
.OUTPUTS
    [string] The DPAPI-protected hex string that ConvertTo-SecureString turns back into a SecureString.
.NOTES
    Throws when DPAPI is unavailable (for example a profile that is not loaded).
#>
function Protect-Value([string]$Value) {
    return (ConvertTo-SecureString -String $Value -AsPlainText -Force | ConvertFrom-SecureString)
}

<#
.SYNOPSIS
    Shows the paste window and returns what the owner saved.
.OUTPUTS
    [pscustomobject] with Issuer and Secret (trimmed, shape-checked), or $null when the owner cancelled.
.NOTES
    Throws when Windows Forms cannot start. The text boxes are cleared before the form is disposed.
#>
function Read-FromWindow {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()

    # Large type and a wide window: the owner pastes two long values and must see that the issuer landed.
    $font = New-Object System.Drawing.Font('Segoe UI', 12)
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'ScriptMCP - Mozilla add-ons API key'
    $form.Font = $font
    $form.ClientSize = New-Object System.Drawing.Size(760, 330)
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    # TopMost: the call starts from a terminal, so without it the window can open behind the browser.
    # Because it then stays above the AMO page the values are copied from, it sits in the bottom-right
    # corner of the screen under the mouse instead of the centre, where that page shows the key.
    $form.TopMost = $true
    $area = [System.Windows.Forms.Screen]::FromPoint([System.Windows.Forms.Cursor]::Position).WorkingArea
    $form.StartPosition = 'Manual'
    $form.Location = New-Object System.Drawing.Point(($area.Right - $form.Width - 24), ($area.Bottom - $form.Height - 24))

    $intro = New-Object System.Windows.Forms.Label
    $intro.Text = "Paste the two values from addons.mozilla.org > Tools > Manage API Keys.`r`nThey are saved encrypted for your Windows account and never shown again."
    $intro.SetBounds(20, 16, 720, 52)

    $issuerLabel = New-Object System.Windows.Forms.Label
    $issuerLabel.Text = 'JWT issuer (looks like user:12345678:123)'
    $issuerLabel.SetBounds(20, 78, 720, 26)
    $issuerBox = New-Object System.Windows.Forms.TextBox
    $issuerBox.SetBounds(20, 106, 720, 30)

    $secretLabel = New-Object System.Windows.Forms.Label
    $secretLabel.Text = 'JWT secret'
    $secretLabel.SetBounds(20, 148, 720, 26)
    $secretBox = New-Object System.Windows.Forms.TextBox
    $secretBox.UseSystemPasswordChar = $true
    $secretBox.SetBounds(20, 176, 720, 30)

    $problem = New-Object System.Windows.Forms.Label
    $problem.ForeColor = [System.Drawing.Color]::Firebrick
    $problem.SetBounds(20, 216, 720, 52)

    $save = New-Object System.Windows.Forms.Button
    $save.Text = 'Save'
    $save.SetBounds(520, 276, 104, 38)
    $cancel = New-Object System.Windows.Forms.Button
    $cancel.Text = 'Cancel'
    $cancel.SetBounds(636, 276, 104, 38)
    $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel

    # Save validates before closing, so a mis-paste (a label, a cut-off value) is caught while the AMO page
    # is still open; its DialogResult stays None so the form only closes on valid input.
    $save.Add_Click({
        $message = Get-ShapeProblem $issuerBox.Text.Trim() $secretBox.Text.Trim()
        if ($message) {
            $problem.Text = $message
            $box = if ($message -like 'The JWT issuer*') { $issuerBox } else { $secretBox }
            $box.Focus() | Out-Null
            return
        }
        $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $form.Close()
    })

    $form.Controls.AddRange(@($intro, $issuerLabel, $issuerBox, $secretLabel, $secretBox, $problem, $save, $cancel))
    $form.AcceptButton = $save
    $form.CancelButton = $cancel
    $form.Add_Shown({ $form.Activate(); $issuerBox.Focus() | Out-Null })

    try {
        if ($form.ShowDialog() -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
        return [pscustomobject]@{ Issuer = $issuerBox.Text.Trim(); Secret = $secretBox.Text.Trim() }
    } finally {
        # Drop the plain text from the controls before the form is disposed.
        $issuerBox.Text = ''
        $secretBox.Text = ''
        $form.Dispose()
    }
}

try {
    # Load the SecureString cmdlets from this PowerShell's own folder, before anything is read. A
    # PowerShell 7 parent (a terminal, an agent's shell) leaves its module folders first in PSModulePath, and
    # Windows PowerShell 5.1 then cannot autoload ConvertTo-SecureString ("found in the module ... but the
    # module could not be loaded"; seen 2026-11-26), which would lose the pasted key at Save.
    Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
    $Path = [IO.Path]::GetFullPath($Path)
    Assert-NoLinks $Path

    if ($FromStdin) {
        # Line 1 issuer, line 2 secret. ReadLine answers $null at the end of input, which [string] makes ''.
        $key = [pscustomobject]@{ Issuer = ([string][Console]::In.ReadLine()).Trim(); Secret = ([string][Console]::In.ReadLine()).Trim() }
        $message = Get-ShapeProblem $key.Issuer $key.Secret
        if ($message) { throw ('Standard input: ' + $message) }
    } else {
        $key = Read-FromWindow
        if (-not $key) {
            '{"saved":false,"reason":"cancelled"}'
            exit 1
        }
    }

    $record = [ordered]@{
        format  = 'scriptmcp-amo-credentials'
        version = 1
        savedAt = [DateTime]::UtcNow.ToString('o')
        issuer  = Protect-Value $key.Issuer
        secret  = Protect-Value $key.Secret
    }
    $key = $null

    $folder = [IO.Path]::GetDirectoryName($Path)
    New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Assert-NoLinks $Path
    # Write a sibling temporary file, then swap it in, so an interrupted save never leaves half a key.
    $temporary = $Path + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temporary, (($record | ConvertTo-Json) + "`r`n"), [Text.UTF8Encoding]::new($false))
        if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
        else { [IO.File]::Move($temporary, $Path) }
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
    [ordered]@{ saved = $true; path = $Path } | ConvertTo-Json -Compress
    exit 0
} catch {
    [Console]::Error.WriteLine('save-amo-credentials: ' + $_.Exception.Message)
    exit 2
}
