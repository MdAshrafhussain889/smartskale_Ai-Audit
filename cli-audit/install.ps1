# Installs the Claude Code audit client.
#
# Registers Claude Code hooks (UserPromptSubmit, Stop, SessionStart, SessionEnd)
# in ~/.claude/settings.json so every turn is captured and delivered to the
# backend. Nothing is placed on PATH and the `claude` command is not touched.
#
# Run:
#   powershell -ExecutionPolicy Bypass -File install.ps1 -BackendUrl https://your-backend -ApiKey <SERVICE_API_KEY>
#
# Re-run after upgrading audit.js, changing Node, or rotating the key.

[CmdletBinding()]
param(
    [string]$BackendUrl,
    [string]$ApiKey,
    [string]$UserId,
    [string]$UserName,
    [switch]$SkipSelfCheck
)

$ErrorActionPreference = "Stop"

$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AuditJs = Join-Path $RepoDir "audit.js"
$ShadowDir = if ($env:AUDIT_CLI_HOME) { $env:AUDIT_CLI_HOME } else { Join-Path $env:USERPROFILE ".audit-cli" }
$InstalledAuditJs = Join-Path $ShadowDir "audit.js"
$ConfigFile = Join-Path $ShadowDir "config.json"
$LegacyBinDir = Join-Path $ShadowDir "bin"
$LegacyRealFile = Join-Path $ShadowDir ".real-claude-path"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step($text) { Write-Host $text -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host $text -ForegroundColor Green }
function Write-Note($text) { Write-Host $text -ForegroundColor Yellow }

function Remove-FromUserPath([string]$Dir) {
    # Edit the raw registry value so REG_EXPAND_SZ entries such as %USERPROFILE%\...
    # are not flattened into literal paths (which [Environment]::SetEnvironmentVariable does).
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
    # Setting then clearing a dummy variable makes .NET broadcast WM_SETTINGCHANGE,
    # so newly opened terminals see the new PATH.
    [Environment]::SetEnvironmentVariable("AUDIT_CLI_PATH_REFRESH", "1", "User")
    [Environment]::SetEnvironmentVariable("AUDIT_CLI_PATH_REFRESH", $null, "User")
    return $true
}

Write-Step "== Claude Code audit client installer =="

if (-not (Test-Path $AuditJs)) {
    Write-Host "ERROR: audit.js not found next to install.ps1." -ForegroundColor Red
    exit 1
}

# --- Node >= 18 (audit.js uses the built-in fetch) ---------------------------
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "ERROR: Node.js was not found on PATH. Install Node 18+ from https://nodejs.org and re-run." -ForegroundColor Red
    exit 1
}
$NodeExe = $nodeCmd.Source
$nodeVersion = (& $NodeExe --version).Trim()
if ([int]($nodeVersion.TrimStart("v").Split(".")[0]) -lt 18) {
    Write-Host "ERROR: Node $nodeVersion is too old; audit.js needs Node 18 or newer." -ForegroundColor Red
    exit 1
}
Write-Ok "Node: $NodeExe ($nodeVersion)"

# --- configuration -----------------------------------------------------------
$existing = $null
if (Test-Path $ConfigFile) {
    try { $existing = Get-Content $ConfigFile -Raw | ConvertFrom-Json } catch { $existing = $null }
}

if (-not $BackendUrl) {
    if ($env:LEGALBOT_BACKEND) { $BackendUrl = $env:LEGALBOT_BACKEND }
    elseif ($existing -and $existing.backend) { $BackendUrl = $existing.backend }
    else {
        try { $BackendUrl = Read-Host "Backend URL [http://127.0.0.1:8000]" } catch { $BackendUrl = "" }
        if (-not $BackendUrl) { $BackendUrl = "http://127.0.0.1:8000" }
    }
}
$BackendUrl = $BackendUrl.Trim().TrimEnd("/")
if ($BackendUrl -notmatch "^https?://") {
    Write-Host "ERROR: -BackendUrl must start with http:// or https:// (got '$BackendUrl')." -ForegroundColor Red
    exit 1
}
if (($BackendUrl -match "^http://") -and ($BackendUrl -notmatch "^http://(localhost|127\.0\.0\.1|\[::1\])([:/]|$)")) {
    Write-Note "WARNING: $BackendUrl is not HTTPS; the API key and every prompt will travel unencrypted."
}

if (-not $ApiKey) {
    if ($env:LEGALBOT_API_KEY) { $ApiKey = $env:LEGALBOT_API_KEY }
    elseif ($existing -and $existing.apiKey) { $ApiKey = $existing.apiKey }
    else {
        try {
            $secure = Read-Host "Backend API key (SERVICE_API_KEY; Enter to skip)" -AsSecureString
            $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
            try { $ApiKey = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
            finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        } catch { $ApiKey = "" }
    }
}
if (-not $ApiKey) {
    Write-Note "No API key set: the backend will answer 401 and events will queue locally until one is configured."
}

$config = [ordered]@{ backend = $BackendUrl; apiKey = $ApiKey }
if ($UserId) { $config.userId = $UserId } elseif ($existing -and $existing.userId) { $config.userId = $existing.userId }
if ($UserName) { $config.userName = $UserName } elseif ($existing -and $existing.userName) { $config.userName = $existing.userName }

New-Item -ItemType Directory -Path $ShadowDir -Force | Out-Null
[System.IO.File]::WriteAllText($ConfigFile, ($config | ConvertTo-Json), $Utf8NoBom)
try {
    # The file holds the API key: restrict it to the current user.
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $ConfigFile /inheritance:r /grant:r "${me}:(R,W)" | Out-Null
} catch {
    Write-Note "Could not restrict permissions on $ConfigFile; make sure only you can read it."
}
Write-Ok "Config: $ConfigFile"

# --- migrate the legacy PATH-shim wrapper -----------------------------------
# Older versions shadowed `claude` with a shim on PATH. Terminals opened before
# this install still resolve it, so turn the shim into a plain passthrough to the
# real claude (they keep working, the hooks do the auditing) and stop putting
# the directory on PATH for new terminals.
if (Test-Path $LegacyBinDir) {
    Write-Step "Migrating legacy wrapper shim..."
    $real = $null
    if (Test-Path $LegacyRealFile) {
        $real = [System.IO.File]::ReadAllText($LegacyRealFile).Trim().TrimStart([char]0xFEFF)
    }
    $shimCmd = Join-Path $LegacyBinDir "claude.cmd"
    $shimPs1 = Join-Path $LegacyBinDir "claude.ps1"
    if ($real -and (Test-Path $real) -and ($real -notlike "$ShadowDir*")) {
        Set-Content -Path $shimCmd -Encoding OEM -Value ("@echo off`r`ncall `"$real`" %*`r`nexit /b %ERRORLEVEL%")
        Set-Content -Path $shimPs1 -Encoding UTF8 -Value ("& `"$real`" @args`r`nexit `$LASTEXITCODE")
        Write-Ok "Legacy shim now passes straight through to: $real"
    } else {
        Remove-Item $shimCmd, $shimPs1 -Force -ErrorAction SilentlyContinue
        Write-Note "Legacy shim removed (could not resolve the real claude to pass through to)."
    }
    Remove-Item $LegacyRealFile -Force -ErrorAction SilentlyContinue
    if (Remove-FromUserPath $LegacyBinDir) {
        Write-Ok "Removed from User PATH: $LegacyBinDir (open a new terminal to pick this up)"
    }
}

# --- install audit.js and register the hooks --------------------------------
Copy-Item -Path $AuditJs -Destination $InstalledAuditJs -Force
$auditVersion = (& $NodeExe $InstalledAuditJs version).Trim()
Write-Ok "Installed audit.js v$auditVersion -> $InstalledAuditJs"

& $NodeExe $InstalledAuditJs install-hooks
if ($LASTEXITCODE -ne 0) {
    Write-Host "ERROR: could not register the hooks in ~/.claude/settings.json (see message above)." -ForegroundColor Red
    exit 1
}

# --- verify end to end ------------------------------------------------------
$selfCheckFailed = $false
if (-not $SkipSelfCheck) {
    Write-Host ""
    Write-Step "Self-check:"
    & $NodeExe $InstalledAuditJs selfcheck
    $selfCheckFailed = ($LASTEXITCODE -ne 0)
}

Write-Host ""
if ($selfCheckFailed) {
    Write-Host "Installed, but the self-check reported a problem (see [FAIL] above)." -ForegroundColor Yellow
    Write-Host "Events are queued safely on disk and will be delivered once it is fixed:" -ForegroundColor Yellow
    Write-Host "  node `"$InstalledAuditJs`" selfcheck    # re-check" -ForegroundColor Yellow
    Write-Host "  node `"$InstalledAuditJs`" flush        # deliver the queue" -ForegroundColor Yellow
    exit 1
}
Write-Ok "Done. Start a NEW Claude Code session (hooks are read at startup)."
Write-Ok "Conversations appear under 'Claude Code Audit' in the frontend."
