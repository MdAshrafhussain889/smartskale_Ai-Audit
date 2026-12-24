# Removes the Claude Code audit client installed by install.ps1:
# - removes the audit hooks from ~/.claude/settings.json (other hooks are kept)
# - drops a legacy .audit-cli\bin shim from User PATH if an old install left one
# - delivers anything still queued locally, then deletes the .audit-cli directory
# Claude Code itself is never touched.
#
# Run:  powershell -ExecutionPolicy Bypass -File uninstall.ps1 [-Force]
#   -Force  delete the directory even if events could not be delivered

[CmdletBinding()]
param([switch]$Force)

$ErrorActionPreference = "Stop"

$ShadowDir = if ($env:AUDIT_CLI_HOME) { $env:AUDIT_CLI_HOME } else { Join-Path $env:USERPROFILE ".audit-cli" }
$AuditJs = Join-Path $ShadowDir "audit.js"
$SpoolDir = Join-Path $ShadowDir "spool"
$LegacyBinDir = Join-Path $ShadowDir "bin"

function Write-Step($text) { Write-Host $text -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host $text -ForegroundColor Green }
function Write-Note($text) { Write-Host $text -ForegroundColor Yellow }

function Remove-FromUserPath([string]$Dir) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    try {
        $raw = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if (-not $raw) { return $false }
        $target = $Dir.TrimEnd("\")
        $kept = @($raw.Split(";") | Where-Object {
            $_ -and ([Environment]::ExpandEnvironmentVariables($_).TrimEnd("\") -ne $target)
        })
        $new = $kept -join ";"
        if ($new -eq $raw) { return $false }
        $key.SetValue("Path", $new, $key.GetValueKind("Path"))
    } finally {
        $key.Close()
    }
    [Environment]::SetEnvironmentVariable("AUDIT_CLI_PATH_REFRESH", "1", "User")
    [Environment]::SetEnvironmentVariable("AUDIT_CLI_PATH_REFRESH", $null, "User")
    return $true
}

function Get-SpoolCount {
    if (-not (Test-Path $SpoolDir)) { return 0 }
    return @(Get-ChildItem -Path $SpoolDir -Filter "*.json" -File -ErrorAction SilentlyContinue).Count
}

Write-Step "== Claude Code audit client uninstaller =="

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue

# 1. Hooks. If they cannot be removed, keep audit.js: deleting it while the hooks
#    are still registered would make every Claude Code turn report a hook error.
$hooksGone = $false
if ($nodeCmd -and (Test-Path $AuditJs)) {
    & $nodeCmd.Source $AuditJs uninstall-hooks
    $hooksGone = ($LASTEXITCODE -eq 0)
} elseif (-not (Test-Path $AuditJs)) {
    $hooksGone = $true   # never installed (or already removed): nothing registered by us
    Write-Note "audit.js not found in $ShadowDir; skipping hook removal."
}
if (-not $hooksGone) {
    Write-Host "ERROR: could not remove the hooks from ~/.claude/settings.json, so nothing was deleted." -ForegroundColor Red
    Write-Host "Fix the message above (or remove the audit.js entries from ~/.claude/settings.json by hand) and re-run." -ForegroundColor Red
    exit 1
}

# 2. Legacy PATH shim from older installs.
if (Remove-FromUserPath $LegacyBinDir) { Write-Ok "Removed from User PATH: $LegacyBinDir" }

# 3. Do not silently discard audit events that were never delivered.
if ((Get-SpoolCount) -gt 0 -and $nodeCmd -and (Test-Path $AuditJs)) {
    Write-Step "Delivering $(Get-SpoolCount) queued event(s)..."
    & $nodeCmd.Source $AuditJs flush | Out-Null
}
$left = Get-SpoolCount
if ($left -gt 0 -and -not $Force) {
    Write-Host "ERROR: $left audit event(s) are still queued in $SpoolDir and could not be delivered." -ForegroundColor Red
    Write-Host "Fix the backend / API key and run this again, or use -Force to discard them." -ForegroundColor Red
    exit 1
}
if ($left -gt 0) { Write-Note "-Force: discarding $left undelivered event(s)." }

# 4. Delete the directory; a hook process may briefly hold a file open.
if (Test-Path $ShadowDir) {
    $removed = $false
    for ($i = 0; $i -lt 3 -and -not $removed; $i++) {
        try { Remove-Item -Path $ShadowDir -Recurse -Force; $removed = $true }
        catch { Start-Sleep -Milliseconds 500 }
    }
    if ($removed) { Write-Ok "Removed: $ShadowDir" }
    else { Write-Note "Could not fully delete $ShadowDir (a file is in use). Delete it manually after closing Claude Code." }
} else {
    Write-Note "Not present: $ShadowDir"
}

Write-Host ""
Write-Ok "Done. Claude Code is no longer audited. Open a NEW terminal to refresh PATH."
