param(
    [ValidateSet("ui", "run", "diagnose", "install", "check")]
    [string]$Action = "ui"
)

$ErrorActionPreference = "Stop"

try {
    Set-Location -LiteralPath $PSScriptRoot
    $requiredFiles = @("src/cli.mjs", "src/browser.mjs", "package.json", "package-lock.json", "config.example.json")
    foreach ($required in $requiredFiles) {
        $requiredPath = Join-Path -Path $PSScriptRoot -ChildPath $required
        if (-not (Test-Path -LiteralPath $requiredPath)) {
            throw "Project files are incomplete. Extract the entire ZIP into a normal folder first."
        }
    }

    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $env:Path = (($userPath, $machinePath, $env:Path) -join ";")

    if (-not (Get-Command -Name "node.exe" -ErrorAction SilentlyContinue) -or
        -not (Get-Command -Name "npm.cmd" -ErrorAction SilentlyContinue)) {
        $nodeParent = Join-Path -Path $env:LOCALAPPDATA -ChildPath "Programs"
        if (Test-Path -LiteralPath $nodeParent) {
            $portable = Get-ChildItem -LiteralPath $nodeParent -Directory -Filter "node-v*-win-x64" -ErrorAction SilentlyContinue |
                Where-Object {
                    (Test-Path -LiteralPath (Join-Path -Path $_.FullName -ChildPath "node.exe")) -and
                    (Test-Path -LiteralPath (Join-Path -Path $_.FullName -ChildPath "npm.cmd"))
                } |
                Sort-Object { [version]($_.Name -replace "^node-v", "" -replace "-win-x64$", "") } -Descending |
                Select-Object -First 1
            if ($portable) { $env:Path = $portable.FullName + ";" + $env:Path }
        }
    }

    if (-not (Get-Command -Name "node.exe" -ErrorAction SilentlyContinue) -or
        -not (Get-Command -Name "npm.cmd" -ErrorAction SilentlyContinue)) {
        throw "Node.js and npm were not found. Install Node.js LTS from https://nodejs.org/ and enable Add to PATH."
    }

    $nodeVersion = (& node.exe --version).Trim()
    if ($LASTEXITCODE -ne 0 -or $nodeVersion -notmatch "^v(\d+)\.") {
        throw "Could not read the Node.js version. Reinstall Node.js LTS."
    }
    if ([int]$Matches[1] -lt 24) { throw "Node.js $nodeVersion is too old. This project requires Node.js 24 or newer." }

    Write-Host "Node.js $nodeVersion. Checking the runtime..."
    & node.exe --input-type=module -e "try{await import('playwright');await import('sharp')}catch{process.exit(1)}" 2>$null
    $dependenciesReady = ($LASTEXITCODE -eq 0)
    if ($Action -eq "install" -or -not $dependenciesReady) {
        Write-Host "Installing project dependencies..."
        & npm.cmd ci --omit=dev
        if ($LASTEXITCODE -ne 0) { & npm.cmd ci --omit=dev --registry=https://registry.npmmirror.com }
        if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed. Check the npm error and try again." }
    }

    $browserScript = Join-Path -Path $PSScriptRoot -ChildPath "src/browser.mjs"
    $browserResult = & node.exe $browserScript
    if ($LASTEXITCODE -ne 0) {
        if ($env:AI_MARKER_BROWSER_CHANNEL -and $env:AI_MARKER_BROWSER_CHANNEL -ne "chromium") {
            throw "The configured browser $env:AI_MARKER_BROWSER_CHANNEL is unavailable."
        }
        Write-Host "Installing Chromium..."
        & npx.cmd playwright install chromium
        if ($LASTEXITCODE -ne 0) { throw "Browser download failed. Check the network and try again." }
        $browserResult = & node.exe $browserScript
        if ($LASTEXITCODE -ne 0) { throw "The browser still cannot start." }
    }
    $env:AI_MARKER_BROWSER_CHANNEL = (($browserResult | Select-Object -Last 1).ToString()).Trim()
    Write-Host "Browser check passed: $env:AI_MARKER_BROWSER_CHANNEL"

    if ($Action -eq "check") {
        & node.exe (Join-Path -Path $PSScriptRoot -ChildPath "src/cli.mjs") help
        if ($LASTEXITCODE -ne 0) { throw "Project startup check failed." }
        exit 0
    }
    if ($Action -eq "install") { Write-Host "Runtime is ready."; exit 0 }

    $configPath = Join-Path -Path $PSScriptRoot -ChildPath "config.json"
    if (-not (Test-Path -LiteralPath $configPath)) {
        Copy-Item -LiteralPath (Join-Path -Path $PSScriptRoot -ChildPath "config.example.json") -Destination $configPath
        Write-Host "Created config.json."
    }
    if ($Action -eq "ui") {
        & node.exe (Join-Path -Path $PSScriptRoot -ChildPath "src/server.mjs")
    } else {
        & node.exe (Join-Path -Path $PSScriptRoot -ChildPath "src/cli.mjs") $Action $configPath
    }
    if ($LASTEXITCODE -ne 0) { throw "The program exited with an error." }
}
catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}