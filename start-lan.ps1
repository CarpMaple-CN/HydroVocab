#requires -Version 5.1
<#
  HydroVocab portable LAN server.
  No Node.js, Python, or database required. Uses only Windows PowerShell / .NET.
  Serves only public runtime files on IPv4 so a phone on the same Wi-Fi
  can open it. Note: a phone PWA needs HTTPS for full Service Worker offline
  support; plain LAN HTTP still serves the complete app online and the
  HydroVocab-offline.html file can be used truly offline.
#>
param(
  [int]$Port = 8787,
  [switch]$NoBrowser,
  [switch]$LoopbackOnly
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $OutputEncoding = [Console]::OutputEncoding
} catch {
  # Console encoding is best-effort.
}
$root = [System.IO.Path]::GetFullPath((Split-Path -Parent $MyInvocation.MyCommand.Path))
$prefix = $root.TrimEnd('\') + '\'

# Match tools/build_all.py WEB_FILES. Project sources, backups and credentials
# are never part of the public site, even when running from the source folder.
$publicFiles = @(
  'index.html', 'HydroVocab-offline.html', 'manifest.webmanifest', 'sw.js',
  'assets/css/app.css', 'assets/js/app.bundle.js',
  'data/vocabulary-data.js', 'data/vocabulary.json',
  'assets/icons/favicon.svg', 'assets/icons/apple-touch-icon.png',
  'assets/icons/icon-192.png', 'assets/icons/icon-512.png',
  'assets/icons/icon-maskable-512.png'
)

function Get-ContentType([string]$path) {
  switch ([System.IO.Path]::GetExtension($path).ToLowerInvariant()) {
    '.html' { return 'text/html; charset=utf-8' }
    '.css'  { return 'text/css; charset=utf-8' }
    '.js'   { return 'application/javascript; charset=utf-8' }
    '.json' { return 'application/json; charset=utf-8' }
    '.webmanifest' { return 'application/manifest+json; charset=utf-8' }
    '.svg'  { return 'image/svg+xml' }
    '.png'  { return 'image/png' }
    '.jpg'  { return 'image/jpeg' }
    '.jpeg' { return 'image/jpeg' }
    '.ico'  { return 'image/x-icon' }
    '.md'   { return 'text/markdown; charset=utf-8' }
    '.txt'  { return 'text/plain; charset=utf-8' }
    '.zip'  { return 'application/zip' }
    default { return 'application/octet-stream' }
  }
}

function Send-Response($stream, [int]$status, [string]$statusText, [string]$contentType, [byte[]]$body, [bool]$headOnly) {
  $header = "HTTP/1.1 $status $statusText`r`nContent-Type: $contentType`r`nContent-Length: $($body.Length)`r`nCache-Control: no-cache`r`nX-Content-Type-Options: nosniff`r`nConnection: close`r`n`r`n"
  $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($header)
  $stream.Write($headerBytes, 0, $headerBytes.Length)
  if (-not $headOnly -and $body.Length -gt 0) {
    $stream.Write($body, 0, $body.Length)
  }
  $stream.Flush()
}

function Get-Body([string]$text) {
  return [System.Text.Encoding]::UTF8.GetBytes($text)
}

$listener = $null
try {
  $bind = if ($LoopbackOnly) { [System.Net.IPAddress]::Loopback } else { [System.Net.IPAddress]::Any }
  $listener = [System.Net.Sockets.TcpListener]::new($bind, $Port)
  $listener.Start()
} catch {
  Write-Host ""
  Write-Host "无法在端口 $Port 启动本地服务。" -ForegroundColor Red
  Write-Host "可能是端口被占用，或系统限制了监听。可以换一个端口：" -ForegroundColor Yellow
  Write-Host "  start-lan.bat -Port 8899" -ForegroundColor White
  Write-Host ""
  Read-Host "按 Enter 退出"
  exit 1
}

$lanIps = @()
try {
  $lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
      $_.IPAddress -notmatch '^127\.' -and
      $_.IPAddress -notmatch '^169\.254\.' -and
      $_.AddressState -ne 'Invalid'
    } |
    Select-Object -ExpandProperty IPAddress -Unique
} catch {
  $lanIps = @()
}
if ($lanIps.Count -eq 0) {
  try {
    $lanIps = [System.Net.Dns]::GetHostAddresses([System.Net.Dns]::GetHostName()) |
      Where-Object { $_.AddressFamily -eq 'InterNetwork' } |
      ForEach-Object { $_.IPAddressToString } |
      Where-Object { $_ -notmatch '^127\.' -and $_ -notmatch '^169\.254\.' } |
      Select-Object -Unique
  } catch {
    $lanIps = @()
  }
}

Write-Host ""
Write-Host "  HydroVocab 本地静态服务已启动" -ForegroundColor Magenta
Write-Host "  目录: $root"
Write-Host ""
Write-Host "  电脑本机访问:" -ForegroundColor Gray
Write-Host "    http://localhost:$Port/" -ForegroundColor Cyan
if ($LoopbackOnly) {
  Write-Host "  此次仅允许本机访问。"
} elseif ($lanIps.Count -gt 0) {
  Write-Host ""
  Write-Host "  手机 / 同一 Wi-Fi 设备访问:" -ForegroundColor Gray
  foreach ($ip in $lanIps) {
    Write-Host "    http://${ip}:$Port/" -ForegroundColor Cyan
  }
  Write-Host ""
  Write-Host "  提示: 手机上的完整 PWA 安装与离线缓存需要 HTTPS；" -ForegroundColor Yellow
  Write-Host "       普通局域网 HTTP 可正常背词，但不能注册 Service Worker。" -ForegroundColor Yellow
  Write-Host "       需要完全离线时，请直接打开 HydroVocab-offline.html。" -ForegroundColor Yellow
} else {
  Write-Host "  未检测到局域网 IPv4 地址，请检查网络连接。" -ForegroundColor Yellow
}
Write-Host ""
Write-Host "  首次运行如弹出 Windows 防火墙提示，请允许“专用网络”。" -ForegroundColor Gray
Write-Host "  按 Ctrl+C 停止服务。" -ForegroundColor DarkGray
Write-Host ""

if (-not $NoBrowser) {
  try {
    Start-Process "http://localhost:$Port/" | Out-Null
  } catch {
    # Opening a browser is optional.
  }
}

try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    $stream = $null
    $reader = $null
    try {
      $client.NoDelay = $true
      $stream = $client.GetStream()
      $stream.ReadTimeout = 8000
      $stream.WriteTimeout = 8000
      $reader = [System.IO.StreamReader]::new($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
      $requestLine = $reader.ReadLine()
      if ([string]::IsNullOrWhiteSpace($requestLine)) { continue }

      # Drain request headers.
      $line = $reader.ReadLine()
      while ($null -ne $line -and $line -ne '') {
        $line = $reader.ReadLine()
      }

      $parts = $requestLine.Split(' ')
      if ($parts.Length -lt 2) {
        Send-Response $stream 400 'Bad Request' 'text/plain; charset=utf-8' (Get-Body 'Bad Request') $false
        continue
      }
      $method = $parts[0].ToUpperInvariant()
      if ($method -ne 'GET' -and $method -ne 'HEAD') {
        Send-Response $stream 405 'Method Not Allowed' 'text/plain; charset=utf-8' (Get-Body 'Method Not Allowed') $false
        continue
      }

      $target = $parts[1]
      $queryIndex = $target.IndexOf('?')
      if ($queryIndex -ge 0) { $target = $target.Substring(0, $queryIndex) }
      try {
        $relative = [System.Uri]::UnescapeDataString($target).TrimStart('/')
      } catch {
        Send-Response $stream 400 'Bad Request' 'text/plain; charset=utf-8' (Get-Body 'Bad Request') $false
        continue
      }
      if ([string]::IsNullOrWhiteSpace($relative)) { $relative = 'index.html' }
      if ($publicFiles -cnotcontains $relative) {
        Send-Response $stream 404 'Not Found' 'text/plain; charset=utf-8' (Get-Body 'Not Found') $false
        continue
      }
      $full = $root
      $linked = $false
      foreach ($part in $relative.Split('/')) {
        $full = [System.IO.Path]::Combine($full, $part)
        if ((Test-Path -LiteralPath $full) -and
            ([System.IO.File]::GetAttributes($full) -band [System.IO.FileAttributes]::ReparsePoint)) {
          $linked = $true
          break
        }
      }
      if ($linked -or -not $full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        Send-Response $stream 403 'Forbidden' 'text/plain; charset=utf-8' (Get-Body 'Forbidden') $false
        continue
      }
      if (-not [System.IO.File]::Exists($full)) {
        Send-Response $stream 404 'Not Found' 'text/plain; charset=utf-8' (Get-Body 'Not Found') $false
        continue
      }

      $body = [System.IO.File]::ReadAllBytes($full)
      $contentType = Get-ContentType $full
      Send-Response $stream 200 'OK' $contentType $body ($method -eq 'HEAD')
    } catch {
      # A broken connection should never stop the server.
    } finally {
      if ($reader) { $reader.Dispose() }
      if ($stream) { $stream.Dispose() }
      $client.Close()
    }
  }
} finally {
  if ($listener) { $listener.Stop() }
}
