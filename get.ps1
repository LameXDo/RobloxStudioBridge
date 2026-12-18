# One-line install of Roblox Studio Bridge (Windows). Paste this into PowerShell:
#   irm https://raw.githubusercontent.com/LameXDo/RobloxStudioBridge/main/get.ps1 | iex
# Downloads the latest version from GitHub into a temporary folder and runs its setup (setup.ps1), which installs the
# bridge in %USERPROFILE%\RobloxStudioBridge and asks before it downloads any app.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
$repo = if ($env:RSB_REPO) { $env:RSB_REPO } else { 'LameXDo/RobloxStudioBridge' }
$branch = if ($env:RSB_BRANCH) { $env:RSB_BRANCH } else { 'main' }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('rsb-get-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory $tmp | Out-Null
try {
    Write-Host "Downloading Roblox Studio Bridge from github.com/$repo ..."
    $zip = Join-Path $tmp 'rsb.zip'
    Invoke-WebRequest -Uri "https://github.com/$repo/archive/refs/heads/$branch.zip" -OutFile $zip -UseBasicParsing
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
    $src = Get-ChildItem -LiteralPath $tmp -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'setup.ps1') } | Select-Object -First 1
    if (-not $src) { throw 'the download does not contain setup.ps1' }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $src.FullName 'setup.ps1')
} catch {
    Write-Host "Could not install Roblox Studio Bridge: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Download it from https://github.com/$repo instead and double-click setup.cmd. Problems: https://github.com/$repo/issues/new"
} finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
