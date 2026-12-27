param(
  [ValidateSet('start', 'restart', 'rebuild', 'stop', 'status')]
  [string]$Mode = 'start',
  [int]$Port = 4388,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
$pidFile = Join-Path $dataDir 'gcdwork.pid'
$legacyPidFile = Join-Path $dataDir 'aiwork.pid'
$logFile = Join-Path $dataDir 'gcdwork.log'
$errLogFile = Join-Path $dataDir 'gcdwork.err.log'
$serverEntry = Join-Path $root 'apps\server\dist\index.js'
$webEntry = Join-Path $root 'apps\web\dist\index.html'
$baseUrl = "http://127.0.0.1:$Port"

function Test-GcdworkHealth {
  try {
    $res = Invoke-RestMethod -Uri "$baseUrl/api/health" -TimeoutSec 2
    return [bool]$res.ok
  } catch {
    return $false
  }
}

function Stop-GcdworkInstance {
  $stopped = $false
  if (Test-GcdworkHealth) {
    Write-Host "[gcdwork] 正在优雅关闭运行中的服务 ($baseUrl)..." -ForegroundColor Yellow
    try {
      Invoke-RestMethod -Method Post -Uri "$baseUrl/api/system/shutdown" -ContentType 'application/json' -Body '{"force":true}' -TimeoutSec 3 | Out-Null
      $stopped = $true
    } catch {}
    for ($i = 0; $i -lt 25; $i++) {
      Start-Sleep -Milliseconds 200
      if (-not (Test-GcdworkHealth)) { break }
    }
  }

  foreach ($candidatePidFile in @($pidFile, $legacyPidFile)) {
    if ($candidatePidFile -and (Test-Path $candidatePidFile)) {
      $savedPid = (Get-Content $candidatePidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
      if ($savedPid -match '^\d+$') {
        $proc = Get-Process -Id ([int]$savedPid) -ErrorAction SilentlyContinue
        $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$savedPid" -ErrorAction SilentlyContinue
        # A stale PID may now belong to an unrelated Node process.
        if ($proc -and $proc.ProcessName -eq 'node' -and $processInfo.CommandLine -and
            $processInfo.CommandLine.IndexOf($serverEntry, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
          $stopped = $true
        }
      }
      Remove-Item $candidatePidFile -Force -ErrorAction SilentlyContinue
    }
  }

  # Fallback: if an older/manual gcdwork node instance still holds the port, stop it cleanly
  if (Test-GcdworkHealth) {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
      $proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq 'node') {
        Write-Host "[gcdwork] 检测到旧版进程 (PID=$($proc.Id)) 仍占用端口 $Port，正在关闭..." -ForegroundColor Yellow
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        $stopped = $true
      }
    }
    for ($i = 0; $i -lt 15; $i++) {
      Start-Sleep -Milliseconds 200
      if (-not (Test-GcdworkHealth)) { break }
    }
  }

  if ($stopped) {
    Write-Host "[gcdwork] 服务已停止。" -ForegroundColor Green
  } else {
    Write-Host "[gcdwork] 当前没有运行中的服务。" -ForegroundColor DarkGray
  }
}

function Build-Gcdwork {
  Write-Host "[gcdwork] 正在编译后端与前端..." -ForegroundColor Cyan
  Push-Location $root
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) {
      throw "构建失败 (exit=$LASTEXITCODE)"
    }
  } finally {
    Pop-Location
  }
}

function Start-GcdworkDaemon {
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

  if ((-not (Test-Path $serverEntry)) -or (-not (Test-Path $webEntry))) {
    Write-Host "[gcdwork] 未检测到构建产物，自动执行首次构建..." -ForegroundColor Yellow
    Build-Gcdwork
  }

  Write-Host "[gcdwork] 正在后台启动服务 ($baseUrl)..." -ForegroundColor Cyan
  $env:PORT = "$Port"
  $proc = Start-Process -FilePath 'node' `
    -ArgumentList "`"$serverEntry`"" `
    -WorkingDirectory $root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $logFile `
    -RedirectStandardError $errLogFile `
    -PassThru

  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-GcdworkHealth) {
      Write-Host "[gcdwork] 启动成功！PID=$($proc.Id)" -ForegroundColor Green
      Write-Host "  中控台地址: $baseUrl" -ForegroundColor White
      Write-Host "  MCP 总线:   $baseUrl/mcp" -ForegroundColor White
      Write-Host "  运行日志:   $logFile" -ForegroundColor DarkGray
      if (-not $NoBrowser) {
        Start-Process $baseUrl | Out-Null
      }
      return
    }
    if ($proc.HasExited) {
      $err = if (Test-Path $errLogFile) { Get-Content $errLogFile -Raw } else { '' }
      throw "gcdwork 启动后立即退出 (exit=$($proc.ExitCode)):`n$err"
    }
  }
  throw "等待 gcdwork 健康检查超时，请查看日志：$errLogFile"
}

switch ($Mode) {
  'status' {
    if (Test-GcdworkHealth) {
      $savedPid = if (Test-Path $pidFile) { (Get-Content $pidFile | Select-Object -First 1) } else { 'unknown' }
      Write-Host "[gcdwork] 运行中 (PID=$savedPid) -> $baseUrl" -ForegroundColor Green
    } else {
      Write-Host "[gcdwork] 未运行 ($baseUrl)" -ForegroundColor Yellow
    }
  }
  'stop' {
    Stop-GcdworkInstance
  }
  'start' {
    if (Test-GcdworkHealth) {
      Write-Host "[gcdwork] 服务已在运行 ($baseUrl)，直接打开中控台..." -ForegroundColor Green
      if (-not $NoBrowser) { Start-Process $baseUrl | Out-Null }
    } else {
      Start-GcdworkDaemon
    }
  }
  'restart' {
    Stop-GcdworkInstance
    Start-GcdworkDaemon
  }
  'rebuild' {
    Stop-GcdworkInstance
    Build-Gcdwork
    Start-GcdworkDaemon
  }
}
