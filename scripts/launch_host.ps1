#requires -Version 7.0
param(
    [string]$Python,
    [string]$Board = '169.254.74.128',
    [switch]$SetupOnly,
    [switch]$Online
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$venv = Join-Path $root 'build/venv'
$venvPython = Join-Path $venv 'Scripts/python.exe'
$requirements = Join-Path $root 'host/requirements.pip'
$wheelhouse = Join-Path $root 'host/wheels'
$hostScript = Join-Path $root 'host/vf_host.py'

foreach ($required in @($requirements, $hostScript)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "提交包缺少必要文件 $required。请完整解压工程。"
    }
}

function Test-Python311 {
    param([string]$Executable, [string[]]$Prefix = @())

    try {
        & $Executable @Prefix -I -c 'import sys; sys.exit(sys.version_info[:2] != (3, 11))' 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } catch {
        return $false
    }
}

if (-not ((Test-Path -LiteralPath $venvPython -PathType Leaf) -and (Test-Python311 -Executable $venvPython))) {
    $candidates = if ($Python) {
        @{ Name = $Python; Prefix = @() }
    } else {
        @{ Name = 'py'; Prefix = @('-3.11') }
        @{ Name = 'python3.11'; Prefix = @() }
        @{ Name = 'python'; Prefix = @() }
    }

    $selected = foreach ($candidate in $candidates) {
        $command = Get-Command -Name $candidate.Name -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($command -and (Test-Python311 -Executable $command.Source -Prefix $candidate.Prefix)) {
            @{ Executable = $command.Source; Prefix = $candidate.Prefix }
            break
        }
    }
    if (-not $selected) {
        throw '找不到 Python 3.11。请安装 Python 3.11，或通过 -Python 指定 python.exe 的路径。'
    }

    $executable = $selected.Executable
    $prefix = $selected.Prefix
    Write-Host '正在创建本机 Python 环境。'
    & $executable @prefix -m venv $venv
    if ($LASTEXITCODE -ne 0) {
        throw "创建 Python 环境失败，退出代码 $LASTEXITCODE。"
    }
}

$dependencyHash = (Get-FileHash -LiteralPath $requirements -Algorithm SHA256).Hash
$stamp = Join-Path $venv '.visionforge-dependencies.sha256'
$savedHash = if (Test-Path -LiteralPath $stamp -PathType Leaf) {
    (Get-Content -LiteralPath $stamp -Raw).Trim()
}
& $venvPython -I -c 'import fastapi, uvicorn, websockets, serial' 2>$null
$importsReady = $LASTEXITCODE -eq 0
if ($savedHash -ne $dependencyHash -or -not $importsReady) {
    $installArgs = @('-m', 'pip', '--disable-pip-version-check', 'install', '-r', $requirements)
    if ($Online) {
        Write-Host '正在从 PyPI 安装主机依赖。'
    } else {
        if (-not (Test-Path -LiteralPath $wheelhouse -PathType Container)) {
            throw '提交包缺少 host/wheels 离线依赖。请完整解压工程，或联网后加 -Online。'
        }
        Write-Host '正在使用提交包中的离线依赖。'
        $installArgs += @('--no-index', '--find-links', $wheelhouse)
    }
    & $venvPython @installArgs
    if ($LASTEXITCODE -ne 0) {
        throw "主机依赖安装失败，退出代码 $LASTEXITCODE。离线包需要 64 位 Windows x64 Python 3.11。其他兼容环境可联网后加 -Online。"
    }
    & $venvPython -m pip --disable-pip-version-check check
    if ($LASTEXITCODE -ne 0) {
        throw '主机依赖校验失败。'
    }
    Set-Content -LiteralPath $stamp -Value $dependencyHash -Encoding ascii
}

if ($SetupOnly) {
    & $venvPython -B $hostScript --help
} else {
    Write-Host "工作台网址 http://127.0.0.1:8080，板卡地址 $Board。按 Ctrl+C 停止。"
    & $venvPython -B $hostScript --board $Board
}
if ($LASTEXITCODE -ne 0) {
    throw "主机程序退出，代码 $LASTEXITCODE。"
}
