# Roblox Studio Bridge setup for Windows. Easiest: double-click setup.cmd. Or run:
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup.ps1 [options]
# Makes sure Node.js is there (downloads a private copy for the bridge if it is not: no admin needed), then runs
# bridge\setup.js, which finds or installs Roblox Studio, Blender and Figma, installs the plugins, adds the MCP server
# to every AI tool it finds and runs the bridge in the background. Safe to run again to update or repair.
# Options (passed on): --yes  install missing apps without asking     --check  only look, change nothing
#                      --skip studio,blender,figma,ai,autostart,path    --restart-figma    --uninstall    --report
# If something fails, a problem report is saved (and copied to the clipboard) to send to the developer.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow while it draws a progress bar
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$homeDir = if ($env:ROBLOXSTUDIO_BRIDGE_HOME) { $env:ROBLOXSTUDIO_BRIDGE_HOME } else { Join-Path $env:USERPROFILE 'RobloxStudioBridge' }
$minNode = 18
$issues = 'https://github.com/LameXDo/RobloxStudioBridge/issues/new'

function Hide-Personal([string]$text) {
    # same idea as bridge\report.js: no user name, home folder, e-mail addresses or tokens in a report
    $t = $text -replace [regex]::Escape($env:USERPROFILE), '~'
    $t = $t -replace '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}', '[email hidden]'
    if ($env:USERNAME -and $env:USERNAME.Length -ge 3) { $t = $t -replace ('(?i)\b' + [regex]::Escape($env:USERNAME) + '\b'), '<user>' }
    return $t
}

function Save-Report([string]$what, $err) {
    $lines = @(
        "# Setup problem: $what", '',
        "- When: $((Get-Date).ToUniversalTime().ToString('s'))Z",
        "- Windows: $([Environment]::OSVersion.VersionString), $env:PROCESSOR_ARCHITECTURE",
        "- PowerShell: $($PSVersionTable.PSVersion)", '',
        '## What went wrong', '', "$($err.Exception.Message)", '',
        '```', "$($err.ScriptStackTrace)", "$($err.InvocationInfo.PositionMessage)", '```'
    )
    $text = Hide-Personal ($lines -join "`r`n")
    $dir = Join-Path $homeDir 'reports'
    try { New-Item -ItemType Directory -Force $dir | Out-Null } catch { $dir = [IO.Path]::GetTempPath() }
    $file = Join-Path $dir ('problem-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.md')
    [IO.File]::WriteAllText($file, $text)
    $copied = $false
    try { Set-Clipboard -Value $text; $copied = $true } catch {}
    Write-Host ''
    Write-Host "The setup stopped: $($err.Exception.Message)" -ForegroundColor Red
    Write-Host "A problem report was saved to $file (your user name and e-mail addresses are taken out)."
    if ($copied) { Write-Host 'It is also copied to your clipboard.' }
    Write-Host 'To get it fixed, send it to the developer:'
    Write-Host "  - open $issues and paste it, or"
    Write-Host '  - paste it into your AI (Claude Code, Codex, ...) and ask it to fix the Roblox Studio Bridge.'
}

function Get-NodeVersion([string]$exe) {
    try {
        $v = & $exe -p 'process.versions.node' 2>$null
        if ($LASTEXITCODE -eq 0 -and $v) { return [version]($v.Trim()) }
    } catch {}
    return $null
}

function Find-Node {
    $candidates = @()
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $candidates += (Join-Path $env:ProgramFiles 'nodejs\node.exe')
    $candidates += (Join-Path $homeDir 'runtime\node\node.exe')
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) {
            $v = Get-NodeVersion $c
            if ($v -and $v.Major -ge $minNode) { return $c }
        }
    }
    return $null
}

function Install-Node {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
    Write-Host 'Node.js (which the bridge runs on) is not installed. Downloading a private copy for the bridge from nodejs.org'
    Write-Host '(about 35 MB, for the bridge only: nothing else on your PC changes, no admin needed)...'
    $index = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -UseBasicParsing
    $lts = $index | Where-Object { $_.lts -and ($_.files -contains "win-$arch-zip") } | Select-Object -First 1
    if (-not $lts) { throw "nodejs.org has no Node.js download for Windows $arch" }
    $name = "node-$($lts.version)-win-$arch"
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('rsb-node-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory $tmp | Out-Null
    try {
        $zip = Join-Path $tmp "$name.zip"
        Invoke-WebRequest -Uri "https://nodejs.org/dist/$($lts.version)/$name.zip" -OutFile $zip -UseBasicParsing
        $sums = [string](Invoke-WebRequest -Uri "https://nodejs.org/dist/$($lts.version)/SHASUMS256.txt" -UseBasicParsing).Content
        $want = $null
        foreach ($line in ($sums -split "`n")) { if ($line.Trim().EndsWith("  $name.zip")) { $want = $line.Trim().Split(' ')[0] } }
        $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
        if (-not $want -or $got -ne $want) { throw 'the Node.js download does not match the checksum nodejs.org publishes, so it was not used' }
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        if (Test-Path $tar) { & $tar -xf $zip -C $tmp } else { Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force }
        $runtime = Join-Path $homeDir 'runtime'
        $target = Join-Path $runtime 'node'
        New-Item -ItemType Directory -Force $runtime | Out-Null
        if (Test-Path $target) { Remove-Item $target -Recurse -Force }
        Move-Item -LiteralPath (Join-Path $tmp $name) -Destination $target
        Write-Host "Node.js $($lts.version) is ready (in $target)."
        return (Join-Path $target 'node.exe')
    } finally {
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$step = 'finding Node.js'
try {
    $node = Find-Node
    if (-not $node) { $step = 'installing Node.js'; $node = Install-Node }
    $setup = Join-Path $here 'bridge\setup.js'
    if (-not (Test-Path -LiteralPath $setup)) { throw "bridge\setup.js is missing next to setup.ps1 ($here). Download the whole Roblox Studio Bridge folder again." }
    $step = 'running the setup'
    & $node $setup @args
    exit $LASTEXITCODE
} catch {
    Save-Report $step $_
    exit 1
}
