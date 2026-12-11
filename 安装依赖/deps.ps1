# ============================================================
#  QQ Bot (standalone) - Dependency installer (PowerShell core)
#  Called by the .bat installer next to this file. Installs into THIS folder only:
#    Node.js 20+  ->  .\node\node.exe   (required)
#    ffmpeg       ->  .\bin\ffmpeg.exe  (optional, video only)
#  Usage: powershell -File deps.ps1 [-Force] [-NodeOnly] [-FfmpegOnly]
# ============================================================
param(
  [switch]$Force,
  [switch]$NodeOnly,
  [switch]$FfmpegOnly
)
$ErrorActionPreference = 'Stop'
# 本文件在 安装依赖\ 里，真正要装到的是上一层的程序目录
Set-Location (Split-Path -Parent $PSScriptRoot)

# Windows PowerShell 5.1 defaults to SSL3/TLS1.0 for .NET web requests on many
# machines; npmmirror and mirrors.tencent.com both require TLS 1.2+, so without
# this the install dies with "Could not establish trust relationship" or a
# cryptic timeout. Force TLS 1.2 (plus TLS 1.3 where the OS supports it).
try {
  $tls = [Net.SecurityProtocolType]::Tls12
  if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains 'Tls13') {
    $tls = $tls -bor [Net.SecurityProtocolType]::Tls13
  }
  [Net.ServicePointManager]::SecurityProtocol = $tls
} catch { }

$NODE_VER = '22.22.3'
$FF_VER   = '4.1.0'

function Say($s) { Write-Host $s }
function Hr { Say ('-' * 46) }

function Test-Node($p) {
  if (-not (Test-Path $p)) { return $false }
  try {
    # Do NOT do `& $p -p 'process.versions.node.split(".")[0]'`.
    # PowerShell 5.1 drops the embedded double quotes when it hands the argument
    # to a native exe, so node receives `split(.)[0]` and dies with
    #   SyntaxError: Unexpected token '.'
    # and with $ErrorActionPreference='Stop' that stderr becomes a
    # NativeCommandError -> catch -> "node is broken". Read `-v` instead and
    # parse on the PowerShell side; no quotes cross the boundary.
    $v = (& $p -v 2>&1 | Out-String).Trim()
    if ($v -notmatch '^v(\d+)\.') { return $false }
    return ([int]$Matches[1] -ge 20)
  } catch { return $false }
}

function Get-Download($urls, $out) {
  foreach ($u in $urls) {
    Say ('    mirror: ' + ([uri]$u).Host)
    try {
      $ProgressPreference = 'SilentlyContinue'
      # 90s per attempt, not 600s: a dead mirror should fall through to the next
      # one quickly. With 600s x 3 mirrors a blocked network meant a 30-minute
      # silent hang that looked like the installer had frozen.
      Invoke-WebRequest -Uri $u -OutFile $out -TimeoutSec 90 -UseBasicParsing -ErrorAction Stop
      # A zero-byte file means a truncated/interrupted response; treat as failure
      # so we don't hand a corrupt zip to Expand-Archive.
      if ((Test-Path $out) -and ((Get-Item $out).Length -gt 0)) { return $true }
      Say '      (empty response, trying next mirror)'
    } catch {
      Say ('      failed: ' + $_.Exception.Message)
    }
    # Never leave a partial file behind: the caller reuses $out name for the
    # next mirror, and a leftover 0-byte/torn file would poison the next try.
    Remove-Item -Force $out -ErrorAction SilentlyContinue
  }
  return $false
}

Say ''
Say '  ============================================'
Say '   QQ Bot - Dependency Installer'
Say '  ============================================'
Say ''

$DO_NODE   = -not $FfmpegOnly
$DO_FFMPEG = -not $NodeOnly
$rc = 0

# ---------- Node.js ----------
if ($DO_NODE) {
  $target = '.\node\node.exe'
  if ((Test-Node $target) -and (-not $Force)) {
    Say ('  [OK] Node already installed: ' + (& $target -v))
  } else {
    Say ('  Installing Node.js ' + $NODE_VER + ' (win-x64)...')
    New-Item -ItemType Directory -Force -Path '.\node' | Out-Null
    $tmp = '.\.node-install'
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $pkg = 'node-v' + $NODE_VER + '-win-x64.zip'
    # IMPORTANT: every URL needs its own parentheses.
    # In PowerShell the comma binds TIGHTER than `+`, so without them the whole
    # @(...) block is evaluated as ONE space-joined string: $urls.Count == 1,
    # the loop runs once, and Invoke-WebRequest gets a URL containing spaces
    # -> every mirror "fails". (Measured 2026-12: Node could never install on
    # Windows. The ffmpeg branch used @($u) with one element and escaped it.)
    $urls = @(
      ('https://npmmirror.com/mirrors/node/v' + $NODE_VER + '/' + $pkg),
      ('https://mirrors.tencent.com/nodejs-release/v' + $NODE_VER + '/' + $pkg),
      ('https://nodejs.org/dist/v' + $NODE_VER + '/' + $pkg)
    )
    if (-not (Get-Download $urls ($tmp + '\' + $pkg))) {
      Say '  [X] Node download failed (all mirrors). Check network.'
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
      $rc = 1
    } else {
      Say '  Extracting Node...'
      try {
        Expand-Archive -Path ($tmp + '\' + $pkg) -DestinationPath $tmp -Force -ErrorAction Stop
      } catch {
        & tar -xf ($tmp + '\' + $pkg) -C $tmp 2>$null
      }
      $src = $tmp + '\node-v' + $NODE_VER + '-win-x64'
      if (-not (Test-Path ($src + '\node.exe'))) {
        Say '  [X] node.exe not found after extract'
        $rc = 1
      } else {
        Remove-Item -Recurse -Force '.\node' -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force -Path '.\node' | Out-Null
        Copy-Item -Recurse -Force ($src + '\*') '.\node'
        if (Test-Node '.\node\node.exe') {
          Say ('  [OK] Node installed: ' + (& '.\node\node.exe' -v))
        } else {
          Say '  [X] Node version check failed'
          $rc = 1
        }
      }
      Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
  }
}

# ---------- ffmpeg (optional) ----------
if ($DO_FFMPEG) {
  $target = '.\bin\ffmpeg.exe'
  $have = $false
  if (Test-Path $target) {
    try { & $target -version 2>$null | Out-Null; $have = $true } catch {}
  }
  if (-not $have) {
    try { $g = Get-Command ffmpeg -ErrorAction Stop; & $g.Source -version 2>$null | Out-Null; $have = $true } catch {}
  }
  if ($have -and (-not $Force)) {
    Say '  [OK] ffmpeg already available'
  } else {
    Say '  Installing ffmpeg (optional, video only)...'
    New-Item -ItemType Directory -Force -Path '.\bin' | Out-Null
    $tmp = '.\.ffmpeg-install'
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $u = 'https://registry.npmmirror.com/@ffmpeg-installer/win32-x64/-/win32-x64-' + $FF_VER + '.tgz'
    $got = $false
    if (Get-Download @($u) ($tmp + '\ff.tgz')) {
      # Extract with tar; Expand-Archive cannot read .tgz. If tar is missing
      # (very old Windows builds) the copy simply stays $got=$false and we warn.
      try { & tar -xzf ($tmp + '\ff.tgz') -C $tmp 2>$null } catch {}
      if (Test-Path ($tmp + '\package\ffmpeg.exe')) {
        Copy-Item -Force ($tmp + '\package\ffmpeg.exe') $target
        $got = $true
      } else {
        Say '  [!] ffmpeg archive extracted but package\ffmpeg.exe was not found.'
      }
    }
    if (-not $got) {
      Say '  [!] ffmpeg not installed (optional; video frames disabled).'
    } else {
      Say ('  [OK] ffmpeg installed: ' + $target)
    }
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

Hr
if ($rc -eq 0) { Say '  Dependencies ready. Run: start.bat' }
else { Say '  A required dependency failed. See errors above.' }
Say ''
exit $rc
