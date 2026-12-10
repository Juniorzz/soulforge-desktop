# Publishes a new version to GitHub Releases; every copy of the app updates itself from there.
#   .\release.ps1 -Notes "What changed"
# - Builds into release-build\ (your running copy in dist\ is left alone; it updates itself like everyone's).
# - The app's version is AppVersion in src\Updater.cs; the optimizer's is VERSION in optimizer.user.js.
# - When the app's source didn't change since the last release, the previous release's exe and DLLs are reused
#   byte for byte, so friends' apps only reload the optimizer instead of restarting (each build of the exe differs).
param([string]$Notes = '')
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot; $dist = Join-Path $root 'release-build'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
$repo = (Get-Content (Join-Path $root 'update-source.txt') -Raw).Trim()
$app = [regex]::Match((Get-Content "$root\src\Updater.cs" -Raw), 'AppVersion = "([^"]+)"').Groups[1].Value
$opt = [regex]::Match((Get-Content "$root\optimizer.user.js" -Raw), "const VERSION = '([^']+)'").Groups[1].Value
if (-not $app -or -not $opt) { throw "couldn't read the versions" }
$tag = "v$app-opt$opt"
$sha = { param($p) (Get-FileHash $p -Algorithm SHA256).Hash.ToLowerInvariant() }
# the app's source fingerprint: C# files, bridge.js, build.ps1
$srcHash = (($(Get-ChildItem "$root\src" -File | Sort-Object Name) + (Get-Item "$root\build.ps1")) | ForEach-Object { & $sha $_.FullName }) -join ''
$srcHash = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($srcHash))).Replace('-', '').ToLowerInvariant()

& "$root\build.ps1" -Out $dist | Out-Null
$bins = 'SoulForgeDesktop.exe', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll'
$prev = $null
try { $prev = gh release view --repo $repo --json tagName,assets | ConvertFrom-Json } catch { }
if ($prev) {
    $tmp = Join-Path $env:TEMP ('sfd-prev-' + [guid]::NewGuid()); New-Item -ItemType Directory $tmp | Out-Null
    gh release download $prev.tagName --repo $repo --pattern manifest.json --dir $tmp
    $pm = Get-Content "$tmp\manifest.json" -Raw | ConvertFrom-Json
    if ($pm.srcHash -eq $srcHash) {
        Write-Host "App source unchanged since $($prev.tagName): reusing its exe and DLLs"
        foreach ($b in $bins) { gh release download $prev.tagName --repo $repo --pattern $b --dir $tmp --clobber; Copy-Item "$tmp\$b" "$dist\$b" -Force }
    }
    Remove-Item $tmp -Recurse -Force
}
if ($prev -and $prev.tagName -eq $tag) { throw "$tag is already released: raise AppVersion or the optimizer's VERSION" }

$files = [ordered]@{}
foreach ($f in $bins + 'optimizer.user.js') { $files[$f] = [ordered]@{ sha256 = (& $sha "$dist\$f"); size = (Get-Item "$dist\$f").Length } }
$manifest = [ordered]@{ version = "$app (optimizer $opt)"; tag = $tag; srcHash = $srcHash; files = $files }
$out = Join-Path $root 'release-out'; if (Test-Path $out) { Remove-Item $out -Recurse -Force }; New-Item -ItemType Directory $out | Out-Null
$manifest | ConvertTo-Json -Depth 5 | Set-Content "$out\manifest.json" -Encoding UTF8
foreach ($f in $files.Keys) { Copy-Item "$dist\$f" $out }
# the zip for new installs: everything to run, plus where updates come from
$zipDir = Join-Path $out 'SoulForgeDesktop'; New-Item -ItemType Directory $zipDir | Out-Null
foreach ($f in @($files.Keys) + 'update-source.txt') { Copy-Item "$dist\$f" $zipDir }
Copy-Item "$root\README.md" $zipDir
Compress-Archive "$zipDir\*" "$out\SoulForgeDesktop.zip"
Remove-Item $zipDir -Recurse -Force

$assets = Get-ChildItem $out -File | ForEach-Object { $_.FullName }
if (-not $Notes) { $Notes = "SoulForge Desktop $app, optimizer $opt" }
gh release create $tag @assets --repo $repo --title "SoulForge Desktop $app, optimizer $opt" --notes $Notes --latest
Write-Host "Released $tag"

