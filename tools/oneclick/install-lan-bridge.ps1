# dsh-lan-bridge 一键安装 / 升级脚本
# 用法：把 dsh-lan-bridge-<版本>.zip 和本脚本放在同一个文件夹，双击 install-lan-bridge.cmd。
# 原理：直接把新版本文件覆盖进 DSH 实际加载插件的地方（profile 的 node_modules/dsh-lan-bridge，
#       或 profile 清单里 link/file 指向的目录）。不依赖 pnpm、不改清单结构，装完重启 DSH 即生效。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $root ('install-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
$skipDirs = @('node_modules', '.git', 'dist', '.cache')

function Say($m) {
  $line = '[' + (Get-Date -Format 'HH:mm:ss') + '] ' + $m
  Write-Host $line
  Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}
function Fail($m) {
  Say ('❌ ' + $m)
  Say ('   详细日志：' + $log)
  exit 1
}

try {
  Say '开始检查环境…'

  $zip = Get-ChildItem -LiteralPath $root -Filter 'dsh-lan-bridge-*.zip' -File -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $zip) { Fail '没找到安装包：请把 dsh-lan-bridge-<版本>.zip 和本脚本放在同一个文件夹里。' }
  $wantVer = $zip.BaseName -replace '^dsh-lan-bridge-', ''
  Say ('安装包：' + $zip.Name + '（目标版本 ' + $wantVer + '）')

  # 1) 找 profile 目录
  $profileDir = $env:DSH_PROFILE_DIR
  if (-not $profileDir) {
    $prof = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'desktop' }
    $profileDir = Join-Path (Join-Path $env:USERPROFILE '.dsh') ('profiles\' + $prof)
  }
  if (-not (Test-Path -LiteralPath $profileDir)) { Fail ('找不到 DSH 的 profile 目录：' + $profileDir + '（DSH 装过、跑过一次才会有）') }
  Say ('profile 目录：' + $profileDir)

  # 2) 解压
  $stage = Join-Path $env:TEMP ('lanb-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  Say ('解压到 ' + $stage)
  Expand-Archive -LiteralPath $zip.FullName -DestinationPath $stage -Force
  $pkgRoot = $null
  if (Test-Path -LiteralPath (Join-Path $stage 'package.json')) {
    $pkgRoot = $stage
  } else {
    foreach ($d in (Get-ChildItem -LiteralPath $stage -Directory)) {
      if (Test-Path -LiteralPath (Join-Path $d.FullName 'package.json')) { $pkgRoot = $d.FullName; break }
    }
  }
  if (-not $pkgRoot) { Fail '安装包里没有 package.json，可能包不完整。' }
  $incoming = Get-Content -LiteralPath (Join-Path $pkgRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($incoming.version -ne $wantVer) { Fail ('包内版本 ' + $incoming.version + ' 和文件名对不上（应为 ' + $wantVer + '）') }
  if ($incoming.name -ne 'dsh-lan-bridge') { Fail ('这个包不是 dsh-lan-bridge（name=' + $incoming.name + '）') }
  Say ('包内版本核对通过：' + $incoming.name + '@' + $incoming.version)

  # 3) 决定装到哪：优先 profile 的 node_modules，其次清单里 link/file 指向的目录
  $targets = New-Object System.Collections.ArrayList
  $nm = Join-Path $profileDir 'node_modules\dsh-lan-bridge'
  if (Test-Path -LiteralPath $nm) { [void]$targets.Add($nm) }

  $profilePkg = Join-Path $profileDir 'package.json'
  if (Test-Path -LiteralPath $profilePkg) {
    try {
      $p = Get-Content -LiteralPath $profilePkg -Raw -Encoding UTF8 | ConvertFrom-Json
      $spec = $p.dependencies.'dsh-lan-bridge'
      if ($spec) {
        Say ('profile 清单里登记的是：' + $spec)
        $local = $null
        if ($spec -match '^(link|file):(.+)$') { $local = $matches[2] }
        elseif ($spec -match '^[a-zA-Z]:[\\/]' -or $spec.StartsWith('/')) { $local = $spec }
        if ($local) {
          $local = $local -replace '/', '\'
          if (Test-Path -LiteralPath $local) {
            $already = $false
            foreach ($t in $targets) { if ([System.IO.Path]::GetFullPath($t) -eq [System.IO.Path]::GetFullPath($local)) { $already = $true } }
            if (-not $already) { [void]$targets.Add($local) }
          } else {
            Say ('⚠️ 清单指向的目录不存在：' + $local + '（跳过，只装 node_modules 里的那份）')
          }
        }
      }
    } catch { Say ('⚠️ 读 profile 清单失败：' + $_.Exception.Message) }
  }
  if ($targets.Count -eq 0) {
    Fail ('这台机器上找不到已安装的 dsh-lan-bridge（' + $nm + ' 不存在）。请先用 DSH 的插件管理器安装一次，再用本脚本升级。')
  }

  # 4) 逐个覆盖
  foreach ($target in $targets) {
    Say ('→ 安装到：' + $target)
    $item = Get-Item -LiteralPath $target
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      Say '  （这是一条软链/junction，内容会写进它指向的真实目录，正常现象）'
    }
    $oldVer = '未知'
    $tpkg = Join-Path $target 'package.json'
    if (Test-Path -LiteralPath $tpkg) {
      try { $oldVer = (Get-Content -LiteralPath $tpkg -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
      $bak = Join-Path $target ('package.json.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
      Copy-Item -LiteralPath $tpkg -Destination $bak -Force
      Say ('  已备份原 package.json（当前版本 ' + $oldVer + '）')
    }

    $copied = 0
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($pkgRoot, $target))
    while ($stack.Count -gt 0) {
      $pair = $stack.Pop()
      $src = $pair[0]; $dst = $pair[1]
      if (-not (Test-Path -LiteralPath $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
      foreach ($f in (Get-ChildItem -LiteralPath $src -File)) {
        Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $dst $f.Name) -Force
        $copied++
      }
      foreach ($d in (Get-ChildItem -LiteralPath $src -Directory)) {
        if ($skipDirs -contains $d.Name) { continue }
        $stack.Push(@($d.FullName, (Join-Path $dst $d.Name)))
      }
    }
    Say ('  覆盖了 ' + $copied + ' 个文件')

    $nowVer = (Get-Content -LiteralPath $tpkg -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($nowVer -ne $wantVer) { Fail ('覆盖后版本是 ' + $nowVer + '，不是 ' + $wantVer + '，可能文件被占用。请关掉 DSH 再跑一次。') }
    Say ('  ✅ 现在是 ' + $nowVer + '（原 ' + $oldVer + '）')
  }

  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue

  Say ''
  Say '=================================================='
  Say (' 装好了：dsh-lan-bridge ' + $wantVer)
  Say ' 接下来：完全退出 DSH（托盘/任务栏都关掉），再重新打开。'
  Say ' 打开后在浏览器里按 Ctrl+Shift+R 硬刷新，左侧栏就能看到「局域网派活」。'
  Say ' 想回滚：把各目录里 package.json.bak-* 备份恢复即可。'
  Say '=================================================='
  exit 0
} catch {
  Say ('❌ 出错：' + $_.Exception.Message)
  Say ('   详细日志：' + $log)
  exit 1
}
