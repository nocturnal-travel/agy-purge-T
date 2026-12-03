﻿<#
.SYNOPSIS
  agy-purge 一键安装 / 修复 / 卸载 / CLI 入口（Windows PowerShell 5.1 & 7+）

.DESCRIPTION
  只接受真正的 Node.js（>= 18）运行时。绝不把 Antigravity.exe 当 Node 用——
  直接拉起宿主 exe 会触发 Windows「无法验证发布者」安全警告，hooks 每次调用
  都会拉起 200MB 的 Electron，严重时会让 Antigravity 自己打不开。

  本文件以 UTF-8 with BOM + CRLF 保存，兼容中文/英文系统自带 PowerShell 5.1。

.EXAMPLE
  .\install.ps1
  .\install.ps1 -Scope project -Grants
  .\install.ps1 -Layers inject,gate
  .\install.ps1 -Repair
  .\install.ps1 -Uninstall -PurgePrompt
  .\install.ps1 -AllowShimRuntime
  .\install.ps1 status
  .\install.ps1 doctor --json
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)][string]$Command = '',
  [ValidateSet('user', 'project')][string]$Scope = 'user',
  [string]$Root = '',
  [string]$Layers = '',
  [switch]$Grants,
  [switch]$NoGrants,
  [switch]$Uninstall,
  [switch]$Repair,
  [switch]$PurgePrompt,
  [switch]$AllowShimRuntime,
  [switch]$Help,
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)

$ErrorActionPreference = 'Stop'

# 统一控制台与管道 UTF-8 编码，避免 Windows PowerShell 5.1 (GBK/CP936) 中文乱码
try {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = $utf8NoBom
  [Console]::OutputEncoding = $utf8NoBom
  $OutputEncoding = $utf8NoBom
} catch {
  # 无控制台句柄（如 CI 重定向管道）时忽略
}

$scriptRoot = $PSScriptRoot
$cli = Join-Path $scriptRoot 'bin\agy-purge.mjs'

function Show-Usage {
  @'
agy-purge 一键安装 / 修复 / 卸载（Windows）

用法：
  .\install.ps1                                 安装到用户级（默认）
  .\install.ps1 -Scope project                  安装到当前仓库（.agents\plugins）
  .\install.ps1 -Grants                         同时写入 globalPermissionGrants.allow
  .\install.ps1 -Layers inject,gate             只启用指定层（inject/gate/continue/log）
  .\install.ps1 -Root C:\path\to\config         指定 customization 根目录
  .\install.ps1 -Repair                         升级后修复：重渲染 hooks、补回漂移文件
  .\install.ps1 -Uninstall [-PurgePrompt]       卸载插件并清理数据
  .\install.ps1 -AllowShimRuntime               无 Node 时显式允许 agy-node 垫片
  .\install.ps1 <subcommand> [选项]             直接运行 CLI 子命令（status/doctor/revert/prompt/serve/...）

提示：若系统禁用 PowerShell 脚本执行策略，可直接运行 .\install.cmd
'@
}

function Expand-HomePath {
  param([string]$InputPath)
  if (-not $InputPath) { return $InputPath }
  $trimmed = $InputPath.Trim()
  if ($trimmed -eq '~') { return $HOME }
  if ($trimmed.StartsWith('~/') -or $trimmed.StartsWith('~\')) {
    return Join-Path $HOME $trimmed.Substring(2)
  }
  return $trimmed
}

function Test-IsAppExe {
  param([string]$Path)
  if (-not $Path) { return $false }
  $leaf = [System.IO.Path]::GetFileName($Path)
  return ($leaf -match '^antigravity(\.exe)?$')
}

function Get-NodeMajor {
  param([string]$Path)
  if (-not $Path) { return 0 }
  if (Test-IsAppExe $Path) { return 0 }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return 0 }
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = 'Continue'
    $out = & $Path -v 2>$null
  } catch {
    return 0
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if ($LASTEXITCODE -ne 0 -or -not $out) { return 0 }
  $joined = ($out -join "`n").Trim()
  if ($joined -match 'v?(\d+)\.\d+\.\d+') {
    $major = [int]$Matches[1]
    if ($major -ge 18) { return $major }
  }
  return 0
}

function Get-ExtRank {
  param([string]$Path)
  $ext = [System.IO.Path]::GetExtension($Path).ToLowerInvariant()
  if ($ext -eq '.exe') { return 0 }
  if ($ext -eq '.cmd') { return 1 }
  if ($ext -eq '.bat') { return 2 }
  return 3
}

function Resolve-NodeRuntime {
  param([bool]$AllowShim)

  if ($env:AGY_PURGE_NODE) {
    $forced = Expand-HomePath $env:AGY_PURGE_NODE
    if (Test-IsAppExe $forced) {
      throw "AGY_PURGE_NODE 不能指向宿主 Antigravity.exe：$forced"
    }
    $major = Get-NodeMajor $forced
    if ($major -ge 18) {
      return @{ Path = $forced; Note = "AGY_PURGE_NODE · v$major"; Shim = $false }
    }
    throw "AGY_PURGE_NODE 指向的不是可用的 Node(>=18)：$forced"
  }

  # 1. 当前会话 PATH 上的全部 node（优先 .exe，跳过低于 v18 的版本）
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $pathHits = @()
  foreach ($cmdName in @('node.exe', 'node')) {
    $cmds = Get-Command $cmdName -CommandType Application -All -ErrorAction SilentlyContinue
    if ($cmds) {
      foreach ($c in $cmds) {
        if ($c.Source -and $seen.Add($c.Source)) {
          $pathHits += $c.Source
        }
      }
    }
  }
  $pathHits = @($pathHits | Sort-Object { Get-ExtRank $_ })
  foreach ($hit in $pathHits) {
    $major = Get-NodeMajor $hit
    if ($major -ge 18) {
      return @{ Path = $hit; Note = "PATH · v$major"; Shim = $false }
    }
  }

  # 2. 读取注册表 Machine + User PATH（刚装完 Node 未重开终端也能立刻发现）
  $extraDirs = @()
  foreach ($target in @('Machine', 'User')) {
    try {
      $regPath = [Environment]::GetEnvironmentVariable('Path', $target)
      if ($regPath) {
        foreach ($seg in ($regPath -split ';')) {
          $clean = $seg.Trim().Trim('"')
          if ($clean) { $extraDirs += $clean }
        }
      }
    } catch {
      # 忽略无权限读取注册表场景
    }
  }

  $candidates = @()
  foreach ($dir in $extraDirs) {
    try {
      $expanded = [Environment]::ExpandEnvironmentVariables($dir)
      if ($expanded) {
        $candidates += (Join-Path $expanded 'node.exe')
      }
    } catch {
      # 忽略异常 PATH 项
    }
  }

  # 3. Windows 常见 Node 安装目录与版本管理器（官方安装包 / nvm-windows / Volta / fnm / Scoop / mise / Chocolatey）
  $pf = if ($env:ProgramFiles) { $env:ProgramFiles } else { 'C:\Program Files' }
  $pf86 = if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { 'C:\Program Files (x86)' }
  $localApp = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
  $roamingApp = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $HOME 'AppData\Roaming' }

  if ($env:NVM_SYMLINK) { $candidates += (Join-Path $env:NVM_SYMLINK 'node.exe') }
  if ($env:VOLTA_HOME) { $candidates += (Join-Path $env:VOLTA_HOME 'bin\node.exe') }
  if ($env:FNM_DIR) { $candidates += (Join-Path $env:FNM_DIR 'aliases\default\node.exe') }
  if ($env:ChocolateyInstall) { $candidates += (Join-Path $env:ChocolateyInstall 'bin\node.exe') }

  $candidates += @(
    (Join-Path $pf 'nodejs\node.exe'),
    (Join-Path $pf86 'nodejs\node.exe'),
    (Join-Path $localApp 'Programs\nodejs\node.exe'),
    'C:\nvm4w\nodejs\node.exe',
    (Join-Path $localApp 'Volta\bin\node.exe'),
    (Join-Path $roamingApp 'fnm\aliases\default\node.exe'),
    (Join-Path $localApp 'fnm\aliases\default\node.exe'),
    (Join-Path $HOME 'scoop\apps\nodejs\current\node.exe'),
    (Join-Path $HOME 'scoop\apps\nodejs-lts\current\node.exe'),
    (Join-Path $HOME 'scoop\shims\node.exe'),
    (Join-Path $localApp 'mise\shims\node.exe')
  )

  foreach ($cand in $candidates) {
    if ($cand -and $seen.Add($cand)) {
      $major = Get-NodeMajor $cand
      if ($major -ge 18) {
        return @{ Path = $cand; Note = "系统路径 · v$major"; Shim = $false }
      }
    }
  }

  # 4. 仅在显式允许时才尝试 Antigravity 自带 agy-node.cmd 垫片
  if ($AllowShim) {
    $geminiBase = if ($env:AGY_PURGE_GEMINI_DIR) {
      Expand-HomePath $env:AGY_PURGE_GEMINI_DIR
    } elseif ($env:GEMINI_DIR) {
      Expand-HomePath $env:GEMINI_DIR
    } else {
      Join-Path $HOME '.gemini'
    }
    $shimCandidates = @(
      (Join-Path $roamingApp 'Antigravity\bin\agy-node.cmd'),
      (Join-Path $localApp 'Antigravity\bin\agy-node.cmd'),
      (Join-Path $localApp 'Programs\Antigravity\bin\agy-node.cmd'),
      (Join-Path $geminiBase 'antigravity-cli\bin\agy-node.cmd')
    )
    foreach ($shim in $shimCandidates) {
      if (Test-Path -LiteralPath $shim -PathType Leaf) {
        Write-Warning "使用 Antigravity 自带的 agy-node 垫片（$shim）：它内部会拉起 Antigravity.exe，可能触发系统安全提示。"
        return @{ Path = $shim; Note = 'agy-node 垫片（显式允许）'; Shim = $true }
      }
    }
  }

  throw @"
未找到可用的 Node.js（>= 18）。

请任选其一：
  1. 安装 Node.js 18+：https://nodejs.org  （或 winget install OpenJS.NodeJS.LTS）
  2. 已有 Node 但不在 PATH：`$env:AGY_PURGE_NODE = 'C:\path\to\node.exe'`
  3. 不想装 Node：加 -AllowShimRuntime 使用 Antigravity 自带垫片
     （注意：它内部会拉起 Antigravity.exe，可能弹「无法验证发布者」）

未做任何改动。
"@
}

$knownCommands = @(
  'status', 'install', 'apply', 'revert', 'restore', 'uninstall',
  'repair', 'prompt', 'doctor', 'check', 'serve', 'ui',
  'test-hook', 'hooks-preview', 'version', 'help'
)

$extraArgs = @()
$explicitCmd = ''

if ($Command) {
  if ($Command -eq '-h' -or $Command -eq '--help') {
    Show-Usage
    exit 0
  } elseif ($knownCommands -contains $Command) {
    $explicitCmd = $Command
  } else {
    $extraArgs += $Command
  }
}

if ($Rest) {
  $extraArgs += $Rest
}

if ($Help -and -not $explicitCmd) {
  Show-Usage
  exit 0
}

$allowShimEffective = $AllowShimRuntime.IsPresent -or ($env:AGY_PURGE_ALLOW_APP_NODE -eq '1')
$jsonMode = $false
$effectiveScope = $Scope
$effectiveRoot = $Root
$mode = if ($explicitCmd) { $explicitCmd } elseif ($Repair) { 'repair' } elseif ($Uninstall) { 'uninstall' } else { 'install' }

# 扫描透传参数里的 Unix 风格开关，保持与 install.sh 一致
$forwardArgs = @()
$expectVal = ''
foreach ($tok in $extraArgs) {
  if ($expectVal) {
    if ($expectVal -eq 'scope') { $effectiveScope = $tok }
    elseif ($expectVal -eq 'root') { $effectiveRoot = $tok }
    $expectVal = ''
    $forwardArgs += $tok
    continue
  }

  if (($tok -eq '-h' -or $tok -eq '--help') -and -not $explicitCmd) {
    Show-Usage
    exit 0
  } elseif ($tok -eq '--repair' -and -not $explicitCmd) {
    $mode = 'repair'
    continue
  } elseif ($tok -eq '--uninstall' -and -not $explicitCmd) {
    $mode = 'uninstall'
    continue
  } elseif ($tok -eq '--allow-shim-runtime') {
    $allowShimEffective = $true
    $forwardArgs += $tok
    continue
  } elseif ($tok -eq '--json') {
    $jsonMode = $true
    $forwardArgs += $tok
    continue
  } elseif ($tok -eq '--scope') {
    $expectVal = 'scope'
    $forwardArgs += $tok
    continue
  } elseif ($tok -like '--scope=*') {
    $effectiveScope = $tok.Substring(8)
    $forwardArgs += $tok
    continue
  } elseif ($tok -eq '--root') {
    $expectVal = 'root'
    $forwardArgs += $tok
    continue
  } elseif ($tok -like '--root=*') {
    $effectiveRoot = $tok.Substring(7)
    $forwardArgs += $tok
    continue
  }

  $forwardArgs += $tok
}

$runtime = Resolve-NodeRuntime -AllowShim $allowShimEffective
$runtimePath = $runtime.Path
if (-not $jsonMode) {
  Write-Host "运行时: $runtimePath ($($runtime.Note))" -ForegroundColor DarkGray
}

$argsList = @($mode)
if ($mode -eq 'install' -or $mode -eq 'apply') {
  if (-not ($forwardArgs -contains '--scope') -and -not ($forwardArgs | Where-Object { $_ -like '--scope=*' })) {
    $argsList += '--scope'
    $argsList += $effectiveScope
  }
  if ($Grants) { $argsList += '--grants' }
  if ($NoGrants) { $argsList += '--no-grants' }
  if ($Layers) { $argsList += "--layers=$Layers" }
} elseif ($mode -eq 'uninstall') {
  if ($PurgePrompt) { $argsList += '--purge-prompt' }
}

if ($Root -and -not ($forwardArgs -contains '--root') -and -not ($forwardArgs | Where-Object { $_ -like '--root=*' })) {
  $argsList += '--root'
  $argsList += $Root
}

if ($allowShimEffective -and -not ($forwardArgs -contains '--allow-shim-runtime')) {
  $argsList += '--allow-shim-runtime'
}
if ($forwardArgs.Count -gt 0) {
  $argsList += $forwardArgs
}

$prevAllowShimEnv = $env:AGY_PURGE_ALLOW_APP_NODE
$prevEap = $ErrorActionPreference
try {
  $ErrorActionPreference = 'Continue'
  if ($allowShimEffective) {
    $env:AGY_PURGE_ALLOW_APP_NODE = '1'
  }
  & $runtimePath $cli @argsList
  $code = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevEap
  if ($null -eq $prevAllowShimEnv) {
    Remove-Item Env:AGY_PURGE_ALLOW_APP_NODE -ErrorAction SilentlyContinue
  } else {
    $env:AGY_PURGE_ALLOW_APP_NODE = $prevAllowShimEnv
  }
}

if ($code -eq 0 -and ($mode -eq 'install' -or $mode -eq 'apply' -or $mode -eq 'repair')) {
  if ($effectiveScope -eq 'project') {
    $hooksFile = Join-Path (Get-Location).Path '.agents\plugins\agy-purge\hooks.json'
  } else {
    if ($effectiveRoot) {
      $cfgRoot = Expand-HomePath $effectiveRoot
    } elseif ($env:ANTIGRAVITY_CONFIG_DIR) {
      $cfgRoot = Expand-HomePath $env:ANTIGRAVITY_CONFIG_DIR
    } elseif ($env:GEMINI_CONFIG_DIR) {
      $cfgRoot = Expand-HomePath $env:GEMINI_CONFIG_DIR
    } else {
      $gDir = if ($env:AGY_PURGE_GEMINI_DIR) {
        Expand-HomePath $env:AGY_PURGE_GEMINI_DIR
      } elseif ($env:GEMINI_DIR) {
        Expand-HomePath $env:GEMINI_DIR
      } else {
        Join-Path $HOME '.gemini'
      }
      $cfgRoot = Join-Path $gDir 'config'
    }
    $hooksFile = Join-Path $cfgRoot 'plugins\agy-purge\hooks.json'
  }

  if (Test-Path -LiteralPath $hooksFile -PathType Leaf) {
    $raw = Get-Content -LiteralPath $hooksFile -Raw -Encoding UTF8
    if ($raw -match 'Antigravity\.exe|ELECTRON_RUN_AS_NODE') {
      Write-Warning "hooks.json 里仍指向宿主 exe / ELECTRON_RUN_AS_NODE：$hooksFile"
      Write-Warning '这会触发 Windows 安全警告。请安装 Node 18+ 后运行 .\install.ps1 -Repair 重新渲染。'
      $code = 1
    }
  }

  if (-not $jsonMode -and $code -eq 0) {
    Write-Host ''
    Write-Host '下一步：完全退出 Antigravity（托盘退出）再打开，然后新开会话。' -ForegroundColor Yellow
    Write-Host '体检：.\install.ps1 doctor  （或 node bin\agy-purge.mjs doctor）' -ForegroundColor DarkGray
  }
}

exit $code
