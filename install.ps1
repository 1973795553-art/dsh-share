<#
  dsh-share installer / upgrader for DeepSeek Harness (Windows, PowerShell 5.1+)

  Install (paste into PowerShell):
    irm https://raw.githubusercontent.com/1973795553-art/dsh-share/main/install.ps1 | iex

  If raw.githubusercontent.com is slow or blocked:
    irm https://gh-proxy.com/https://raw.githubusercontent.com/1973795553-art/dsh-share/main/install.ps1 | iex

  Options (download the file first, then run it):
    .\install.ps1 -Tag v0.22.5        install a specific release
    .\install.ps1 -Profile web        target another profile
    .\install.ps1 -KeepBackup         rename the old folder instead of deleting it
    .\install.ps1 -DshHome D:\dsh     use a non-default DSH home

  What it does:
    1. Locates the DSH profile folder
    2. Downloads dsh-share.tar.gz from the latest Release, trying mirrors if GitHub is unreachable
    3. Extracts and copies it into plugins\dsh-share and node_modules\@local\dsh-share
    4. Rewrites the package name of the node_modules copy to @local/dsh-share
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
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

function Say([string]$text) { Write-Host $text }

Say ''
Say '  dsh-share installer'
Say '  -------------------'

# 1) profile folder
$dsh = if ($DshHome) { $DshHome } else { Join-Path $env:USERPROFILE '.dsh' }
$profRoot = Join-Path $dsh 'profiles'
$profDir = Join-Path $profRoot $Profile
if (-not (Test-Path -LiteralPath $profDir)) {
  $other = Get-ChildItem -LiteralPath $profRoot -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($other) {
    $profDir = $other.FullName
    Say "  profile '$Profile' not found, using '$($other.Name)'"
  } else {
    throw "No DSH profile found under $profRoot. Start DSH once, then run this again."
  }
}
Say "  profile: $profDir"

# 2) download
if ($Tag) {
  $base = "https://github.com/$Repo/releases/download/$Tag/dsh-share.tar.gz"
} else {
  $base = "https://github.com/$Repo/releases/latest/download/dsh-share.tar.gz"
}
$sources = @(
  $base,
  "https://gh-proxy.com/$base",
  "https://ghfast.top/$base",
  "https://ghproxy.net/$base",
  "https://hub.gitmirror.com/$base"
)

$tmp = Join-Path $env:TEMP ("dsh-share-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$pkg = Join-Path $tmp 'dsh-share.tar.gz'

$ok = $false
foreach ($u in $sources) {
  $host_ = ([uri]$u).Host
  Say "  downloading from $host_ ..."
  try {
    Invoke-WebRequest -Uri $u -OutFile $pkg -UseBasicParsing -TimeoutSec 60
    if ((Get-Item -LiteralPath $pkg).Length -gt 1000) { $ok = $true; break }
  } catch {
    Say "    failed: $($_.Exception.Message.Split([char]10)[0])"
  }
}
if (-not $ok) { throw "Could not download the package from GitHub or any mirror." }

# 3) extract and sanity check
$ext = Join-Path $tmp 'pkg'
New-Item -ItemType Directory -Path $ext -Force | Out-Null
& tar -xzf $pkg -C $ext
if ($LASTEXITCODE -ne 0) { throw "tar failed (exit $LASTEXITCODE)." }

$pjPath = Join-Path $ext 'package.json'
if (-not (Test-Path -LiteralPath $pjPath)) { throw "package.json missing in the archive." }
$meta = [System.IO.File]::ReadAllText($pjPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
if ($meta.name -ne 'dsh-share') { throw "Unexpected package name: $($meta.name)" }
Say "  package version: $($meta.version)"

# 4) copy into both locations
$pluginsDir = Join-Path (Join-Path $profDir 'plugins') 'dsh-share'
$scopedDir  = Join-Path (Join-Path (Join-Path $profDir 'node_modules') '@local') 'dsh-share'

foreach ($target in @($pluginsDir, $scopedDir)) {
  if (Test-Path -LiteralPath $target) {
    if ($KeepBackup) {
      $bak = $target + '.bak-' + (Get-Date -Format 'yyyyMMddHHmmss')
      Rename-Item -LiteralPath $target -NewName (Split-Path $bak -Leaf)
      Say "  backed up: $bak"
    } else {
      Remove-Item -LiteralPath $target -Recurse -Force
    }
  }
  $parent = Split-Path $target -Parent
  if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Copy-Item -LiteralPath $ext -Destination $target -Recurse -Force
  Say "  installed: $target"
}

# 5) the node_modules copy must carry the scoped name
$scopedPkg = Join-Path $scopedDir 'package.json'
$text = [System.IO.File]::ReadAllText($scopedPkg, [System.Text.Encoding]::UTF8)
$re   = [regex]::new('("name"\s*:\s*")[^"]*(")')
$text = $re.Replace($text, '${1}@local/dsh-share${2}', 1)
[System.IO.File]::WriteAllText($scopedPkg, $text, (New-Object System.Text.UTF8Encoding($false)))
Say '  package name rewritten to @local/dsh-share'

Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

Say ''
Say '  Done.'
Say '  1. Quit DSH and start it again (plugins load at startup)'
Say '  2. A "Collaboration" panel appears in the sidebar when it worked'
Say '  3. The Update button in that panel checks the same GitHub Release'
Say ''