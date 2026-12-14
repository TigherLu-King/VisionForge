#requires -Version 7.0
param([string]$Xsdb, [switch]$CheckOnly)

$ErrorActionPreference = 'Stop'

function Find-RegisteredXsdb {
    # The AMD installer records its base directory even when PATH is unset.
    $keys = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    $installs = Get-ItemProperty -Path $keys -ErrorAction SilentlyContinue |
        Where-Object {
            $_.InstallLocation -and
            ($_.DisplayName -replace '\s+\(.*$', '') -match '\b(Vitis|Vivado)\b'
        } |
        Sort-Object -Property { $_.DisplayVersion -eq '2026.1.1' }, DisplayVersion -Descending
    foreach ($install in $installs) {
        $base = [Environment]::ExpandEnvironmentVariables($install.InstallLocation.Trim().Trim('"'))
        $version = [regex]::Match("$($install.DisplayVersion) $($install.DisplayName)", '\b20\d{2}\.\d+(?:\.\d+)?').Value
        # Unified installations use <version>\<product>. Earlier ones use <product>\<version>.
        $folders = foreach ($product in 'Vitis', 'Vivado') {
            if ($version) {
                "$version\$product"
                "$product\$version"
            }
            $product
        }
        foreach ($folder in $folders + @('.')) {
            $candidate = [IO.Path]::Combine($base, $folder, 'bin', 'xsdb.bat')
            if ([IO.File]::Exists($candidate)) { return [IO.Path]::GetFullPath($candidate) }
        }
    }
}

function Resolve-Xsdb {
    param([string]$Requested)

    if ($Requested) {
        $Requested = $Requested.Trim().Trim('"')
        if (Test-Path -LiteralPath $Requested -PathType Leaf) {
            return (Resolve-Path -LiteralPath $Requested).Path
        }
        $command = Get-Command -Name $Requested -CommandType Application -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($command) { return $command.Source }
        throw "XSDB was not found at '$Requested'. Pass the full path to xsdb.bat (Windows) or xsdb (Linux)."
    }

    foreach ($toolRoot in $env:XILINX_VITIS, $env:XILINX_VIVADO) {
        if (-not $toolRoot) { continue }
        foreach ($name in @('xsdb.bat', 'xsdb')) {
            $candidate = [IO.Path]::Combine($toolRoot.Trim().Trim('"'), 'bin', $name)
            if ([IO.File]::Exists($candidate)) { return [IO.Path]::GetFullPath($candidate) }
        }
    }

    $command = Get-Command -Name 'xsdb', 'xsdb.bat' -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($command) { return $command.Source }
    if ($IsWindows) {
        $registered = Find-RegisteredXsdb
        if ($registered) { return $registered }
    }
    throw 'XSDB was not found. 请确认已安装 AMD XSDB，或用 -Xsdb 指定本机 Vitis 或 Vivado 目录下 bin\xsdb.bat 的完整路径。详见使用说明第二节。'
}

$root = Split-Path -Parent $PSScriptRoot
$buildPath = Join-Path $root 'build'
$bitstream = Join-Path $buildPath 'visionforge.bit'
$firmware = Join-Path $buildPath 'visionforge.elf'
$platform = Join-Path $buildPath 'visionforge.xsa'
$programScript = Join-Path $PSScriptRoot 'program.tcl'
foreach ($file in @($bitstream, $firmware, $platform, $programScript)) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Required release file is missing: $file. Extract the complete VisionForge submission before running this script."
    }
}

$requestedXsdb = if ($Xsdb) { $Xsdb } else { $env:VISIONFORGE_XSDB }
$xsdbPath = Resolve-Xsdb -Requested $requestedXsdb
Write-Host "使用 XSDB  $xsdbPath"
if ($CheckOnly) {
    $commands = & $xsdbPath -eval 'puts [list [info commands connect] [info commands fpga] [info commands dow]]'
    if ($LASTEXITCODE -ne 0 -or $commands -notcontains 'connect fpga dow') {
        throw 'XSDB 启动检查失败，请核对 AMD 工具安装。'
    }
    Write-Host '已检查上板文件和 XSDB，未连接或复位板卡。'
    return
}
$initScript = [IO.Path]::GetTempFileName()
try {
    $archive = [IO.Compression.ZipFile]::OpenRead($platform)
    try {
        $entry = @($archive.Entries | Where-Object Name -eq 'ps7_init.tcl')
        if ($entry.Count -ne 1) {
            throw "Expected one ps7_init.tcl entry in '$platform', found $($entry.Count)."
        }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry[0], $initScript, $true)
    } finally {
        $archive.Dispose()
    }

    & $xsdbPath $programScript $bitstream $firmware $initScript |
        Tee-Object -Variable vfProgramOutput
    if ($LASTEXITCODE -ne 0 -or $vfProgramOutput -notcontains 'VISIONFORGE JTAG STARTED') {
        throw 'The JTAG session did not confirm a successful download and start.'
    }
} finally {
    Remove-Item -LiteralPath $initScript -Force
}
