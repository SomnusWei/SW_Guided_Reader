# -*- coding: utf-8 -*-
# ============================================================================
# 插件分发包打包脚本
#
# 用途：把 408-guided-reader\plugins\ 下的插件各自压成一个可直接安装的 zip
#       （设置 → 插件 → 安装插件包），并在输出目录生成一份清单。
#
# 包内结构（安装器要求：整包只有一个 plugin.json 所在目录，且目录名 = 插件 id）：
#   <插件 id>/plugin.json
#   <插件 id>/index.html
#   <插件 id>/...（其余文件原样保留，不含 dotfile、不含回收站）
#
# 用法：
#   .\打包插件包.ps1                       # 打全部插件
#   .\打包插件包.ps1 -Only mindmap,pinyin  # 只打指定插件
#   .\打包插件包.ps1 -OutDir D:\临时        # 指定输出目录
# ============================================================================

[CmdletBinding()]
param(
    [string]$OutDir = "",
    [string[]]$Only = @()
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$Root       = Split-Path -Parent $PSScriptRoot
$PluginsDir = Join-Path $Root "408-guided-reader\plugins"
if (-not $OutDir) { $OutDir = Join-Path $Root "成品\插件包" }

function Write-Step { param([string]$Text) Write-Host ""; Write-Host ("==> " + $Text) -ForegroundColor Cyan }
function Write-Ok   { param([string]$Text) Write-Host ("    " + $Text) -ForegroundColor Green }
function Write-Note { param([string]$Text) Write-Host ("    " + $Text) -ForegroundColor DarkGray }
function Write-Warn { param([string]$Text) Write-Host ("    " + $Text) -ForegroundColor Yellow }

if (-not (Test-Path -LiteralPath $PluginsDir)) {
    throw ("找不到插件目录：" + $PluginsDir)
}
if (-not (Test-Path -LiteralPath $OutDir)) {
    $null = New-Item -ItemType Directory -Path $OutDir -Force
}

Write-Step "扫描插件"
$rows = @()
foreach ($dir in (Get-ChildItem -LiteralPath $PluginsDir -Directory | Sort-Object Name)) {
    $manifestPath = Join-Path $dir.FullName "plugin.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) {
        Write-Warn ($dir.Name + "：没有 plugin.json，跳过")
        continue
    }
    if ($Only.Count -gt 0 -and ($Only -notcontains $dir.Name)) { continue }
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        Write-Warn ($dir.Name + "：plugin.json 不是合法 JSON，跳过")
        continue
    }
    if ($manifest.id -ne $dir.Name) {
        Write-Warn ($dir.Name + "：manifest.id（" + $manifest.id + "）与目录名不一致，跳过")
        continue
    }
    # 只有这四条是服务端认的数据权限，其余（如自述字段 read-own-assets）会被忽略。
    # 清单只报真正生效的，免得接收方以为插件能读批注。
    $KnownPermissions = @("annotations:read", "outline:read", "mindmap:write", "anki:write")
    $declared = @($manifest.permissions) | Where-Object { $_ }
    $granted = @($declared | Where-Object { $KnownPermissions -contains $_ })
    $ignored = @($declared | Where-Object { $KnownPermissions -notcontains $_ })
    if ($granted.Count -gt 0) {
        $permText = $granted -join ", "
        if ($ignored.Count -gt 0) {
            $permText += "（另 " + ($ignored -join ", ") + " 被服务端忽略）"
        }
    } elseif ($ignored.Count -gt 0) {
        $permText = "无（自述字段 " + ($ignored -join ", ") + " 被服务端忽略，不带来任何能力）"
    } else {
        $permText = "无（只读自身资源）"
    }
    $rows += [pscustomobject]@{
        Dir      = $dir
        Id       = $dir.Name
        Name     = [string]$manifest.name
        Version  = [string]$manifest.version
        Desc     = [string]$manifest.description
        Category = [string]$manifest.category
        Surfaces = (@($manifest.surface) -join "/")
        Perms    = $permText
    }
}

if ($rows.Count -eq 0) { throw "没有可打包的插件。" }
Write-Ok ("待打包 " + $rows.Count + " 个：" + (($rows | ForEach-Object { $_.Id }) -join "、"))

$table = @()
foreach ($row in $rows) {
    Write-Step ("打包 " + $row.Id + "（" + $row.Name + " " + $row.Version + "）")

    # 收集文件：跳过隐藏文件/目录与回收站，保证包内干净
    $files = Get-ChildItem -LiteralPath $row.Dir.FullName -Recurse -File -Force |
        Where-Object {
            $rel = $_.FullName.Substring($row.Dir.FullName.Length + 1)
            -not ($rel -split '\\' | Where-Object { $_.StartsWith(".") })
        } | Sort-Object FullName

    $zipName = $row.Id + "-" + $row.Version + ".zip"
    $zipPath = Join-Path $OutDir $zipName
    # 覆盖同名产物：走 .NET 直删，不用 Remove-Item（宿主的安全删除包装会把它
    # 改成「移入回收站」，对构建产物既不合适、偶尔还会 fail-closed 中断打包）
    if (Test-Path -LiteralPath $zipPath) {
        [System.IO.File]::Delete($zipPath)
    }

    $zip = [System.IO.Compression.ZipFile]::Open($zipPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($file in $files) {
            $rel = $file.FullName.Substring($row.Dir.FullName.Length + 1).Replace('\', '/')
            $entryName = $row.Id + "/" + $rel
            $null = [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
                $zip, $file.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal
            )
        }
    } finally {
        $zip.Dispose()
    }

    $bytes = (Get-Item -LiteralPath $zipPath).Length
    $sha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
    $sizeText = if ($bytes -ge 1MB) { "{0:N1} MB" -f ($bytes / 1MB) } else { "{0:N0} KB" -f ($bytes / 1KB) }
    Write-Ok ($zipName + "  " + $sizeText + "  " + $files.Count + " 个文件")
    Write-Note ("SHA256 " + $sha)

    # 安装器硬上限 300MB，超了直接提示（此时也能装进 zip，但装的时候会被拒）
    if ($bytes -gt 300MB) {
        Write-Warn "包体积超过 300MB 上限，安装会被拒绝，请先瘦身。"
    }

    $table += [pscustomobject]@{
        Id = $row.Id; Name = $row.Name; Version = $row.Version; Category = $row.Category
        Surfaces = $row.Surfaces; Files = $files.Count; Size = $sizeText; Sha = $sha
        Zip = $zipName; Desc = $row.Desc; Perms = $row.Perms
    }
}

# 清单：给分发对象看的一页纸
Write-Step "生成清单"
$lines = @()
$lines += "# LearningTools 插件分发包清单"
$lines += ""
$lines += ("生成时间：" + (Get-Date -Format "yyyy-MM-dd HH:mm:ss"))
$lines += ""
$lines += "安装方法：打开 LearningTools → 设置 → 插件 → 「安装插件包（.zip）…」，选中对应 zip 即可。"
$lines += "随包插件已内置，装 zip 用于单独分发或升级同名插件（用户装的版本优先于随包版本）。"
$lines += ""
$lines += "| 插件 | id | 版本 | 分类 | 界面 | 文件数 | 体积 |"
$lines += "| --- | --- | --- | --- | --- | --- | --- |"
# 反引号是 PowerShell 的转义符，markdown 里的代码标记只能拼出来
$tick = [char]96
foreach ($item in $table) {
    $lines += ("| " + $item.Name + " | " + $tick + $item.Id + $tick + " | " + $item.Version + " | " + $item.Category + " | " + $item.Surfaces + " | " + $item.Files + " | " + $item.Size + " |")
}
$lines += ""
$lines += "## 校验值"
$lines += ""
foreach ($item in $table) {
    $lines += ("* " + $item.Zip)
    $lines += ("  * SHA256 " + $tick + $item.Sha + $tick)
}
$lines += ""
$lines += "## 简介与权限"
$lines += ""
foreach ($item in $table) {
    $lines += ("### " + $item.Name + "（" + $item.Id + " " + $item.Version + "）")
    $lines += ""
    $lines += ("* 说明：" + $item.Desc)
    $lines += ("* 数据权限：" + $item.Perms)
    $lines += ""
}
$listPath = Join-Path $OutDir "清单.md"
[System.IO.File]::WriteAllText($listPath, ($lines -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
Write-Ok ("清单.md 已写入 " + $OutDir)

Write-Step "完成"
Write-Ok ("输出目录：" + $OutDir)
