<#
  dsh-share 一键安装 / 升级脚本（Windows，PowerShell 5.1 及以上）

  别人怎么用：

    # 方式一：直接跑（GitHub 能连上时）
    irm https://raw.githubusercontent.com/1973795553-art/dsh-share/main/install.ps1 | iex

    # 方式二：国内网络走镜像
    irm https://gh-proxy.com/https://raw.githubusercontent.com/1973795553-art/dsh-share/main/install.ps1 | iex

  可选参数（下载脚本后再跑）：
    .\install.ps1 -Tag v0.22.4          # 装指定版本
    .\install.ps1 -Profile web          # 装到别的 profile
    .\install.ps1 -KeepBackup           # 覆盖前把旧目录改名备份

  脚本会做四件事：
    1. 找到 DSH 的 profile 目录（默认 %USERPROFILE%\.dsh\profiles\desktop）
    2. 下载 GitHub Release 里的 dsh-share.tar.gz，直连失败自动切国内镜像
    3. 解包并复制到 plugins\dsh-share 与 node_modules\@local\dsh-share 两处
    4. 修正 node_modules 那份的包名（必须是 @local/dsh-share）
#>
param(
  [string]$Repo    = '1973795553-art/dsh-share',
  [string]$Tag     = '',
  [string]$DshHome = '',
  [string]$Profile = 'desktop',
  [switch]$KeepBackup
)

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

function Say([string]$text) { Write-Host $text }

Say '=== dsh-share 安装 ==='

# 1. 定位 DSH 目录与 profile
if (-not $DshHome) {
  if ($env:DSH_HOME)        { $DshHome = $env:DSH_HOME }
  elseif ($env:USERPROFILE) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
  else                      { throw '找不到 .dsh 目录，请用 -DshHome 指定' }
}

$profilesRoot = Join-Path $DshHome 'profiles'
if (-not (Test-Path $profilesRoot)) { throw "不是有效的 DSH 目录：$DshHome（缺 profiles）" }

$profileDir = Join-Path $profilesRoot $Profile
if (-not (Test-Path $profileDir)) {
  $cand = Get-ChildItem $profilesRoot -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $cand) { throw "找不到 profile 目录：$profileDir" }
  $profileDir = $cand.FullName
  $Profile    = $cand.Name
}
Say "目标 profile：$profileDir"

# 2. 下载发布包（直连 + 国内镜像回退）
$asset = 'dsh-share.tar.gz'
$relPath = if ($Tag) { "$Repo/releases/download/$Tag/$asset" } else { "$Repo/releases/latest/download/$asset" }
$urls = @(
  "https://gh-proxy.com/https://github.com/$relPath",
  "https://ghfast.top/https://github.com/$relPath",
  "https://ghproxy.net/https://github.com/$relPath",
  "https://hub.gitmirror.com/https://github.com/$relPath",
  "https://github.com/$relPath"
)

$tmp = Join-Path $env:TEMP ('dsh-share-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$tarPath = Join-Path $tmp $asset

$got = $false
foreach ($u in $urls) {
  Say "下载：$u"
  try {
    Invoke-WebRequest -Uri $u -OutFile $tarPath -UseBasicParsing -TimeoutSec 90
    if ((Get-Item $tarPath).Length -gt 10000) { $got = $true; break }
    Say '  文件太小，换下一个源'
  } catch {
    Say ('  失败：' + $_.Exception.Message)
  }
}
if (-not $got) { throw '所有下载地址都失败，检查网络后重试' }

# 3. 解包与校验
$src = Join-Path $tmp 'pkg'
New-Item -ItemType Directory -Path $src -Force | Out-Null
& tar -xzf $tarPath -C $src
if ($LASTEXITCODE -ne 0) { throw '解包失败（需要 Windows 10 及以上自带的 tar.exe）' }

$pkgJson = Join-Path $src 'package.json'
if (-not (Test-Path $pkgJson)) { throw '包内缺少 package.json' }
$meta = [System.IO.File]::ReadAllText($pkgJson, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($meta.name -ne 'dsh-share') { throw "包不是 dsh-share（name=$($meta.name)）" }
Say "包版本：$($meta.version)"

# 4. 复制到两个位置
function Install-Copy {
  param([string]$Dest, [string]$NameOverride)
  $parent = Split-Path $Dest -Parent
  if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  if (Test-Path $Dest) {
    try {
      if ($KeepBackup) {
        $bak = $Dest + '.bak-' + (Get-Date -Format 'yyyyMMddHHmmss')
        Move-Item -LiteralPath $Dest -Destination $bak -Force
        Say "  旧目录已备份：$bak"
      } else {
        Remove-Item -LiteralPath $Dest -Recurse -Force
      }
    } catch {
      throw "删不掉旧目录（$Dest），先把 DSH 退出再试。原始错误：$($_.Exception.Message)"
    }
  }
  Copy-Item -LiteralPath $src -Destination $Dest -Recurse -Force
  if ($NameOverride) {
    $p = Join-Path $Dest 'package.json'
    $t = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
    $t = [regex]::Replace($t, '("name"\s*:\s*")[^"]*(")', ('${1}' + $NameOverride + '${2}'))
    [System.IO.File]::WriteAllText($p, $t, (New-Object System.Text.UTF8Encoding($false)))
  }
  Say "  已写入：$Dest"
}

Install-Copy -Dest (Join-Path $profileDir 'plugins\dsh-share') -NameOverride $null
Install-Copy -Dest (Join-Path $profileDir 'node_modules\@local\dsh-share') -NameOverride '@local/dsh-share'

# 5. 收尾
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

Say ''
Say '=== 安装完成 ==='
Say '下一步：'
Say '  1. 退出 DSH 并重新打开（插件在启动时加载）'
Say '  2. 侧栏出现「账号协作」= 装好了'
Say '  3. 面板里点「更新」可以检查新版本，走的是同一个 GitHub Release'