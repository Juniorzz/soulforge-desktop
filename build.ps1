# Builds SoulForge Desktop with the C# compiler that ships with Windows (.NET Framework 4.8). No SDK needed.
# Output: dist\ (SoulForgeDesktop.exe + 3 Microsoft WebView2 DLLs + optimizer.user.js)
param([string]$Out = '')  # release.ps1 builds into its own folder, so the running app is left alone
$ErrorActionPreference = 'Stop'
$root   = $PSScriptRoot
$dist   = if ($Out) { $Out } else { Join-Path $root 'dist' }
$ver    = '1.0.4370.26'                       # pinned WebView2 SDK version
$pkg    = Join-Path $root ".packages\webview2.$ver"

# 0. A running copy locks dist\: ask it to quit cleanly. Never kill it: a kill can lose the sign-in.
$running = Get-Process SoulForgeDesktop -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($dist, [StringComparison]::OrdinalIgnoreCase) } # only copies running from this folder
if ($running) {
    Start-Process "$dist\SoulForgeDesktop.exe" -ArgumentList '--quit' -Wait
    if (-not $running.WaitForExit(20000)) { throw 'SoulForge Desktop is still running: quit it from the tray, then build again.' }
    Start-Sleep 2   # let the engine's helper processes finish writing
}

# 1. WebView2 SDK from NuGet (once), only Microsoft-signed DLLs are accepted
if (-not (Test-Path "$pkg\lib\net462\Microsoft.Web.WebView2.Core.dll")) {
    New-Item -ItemType Directory -Force $pkg | Out-Null
    $zip = Join-Path $pkg 'pkg.zip'
    Invoke-WebRequest "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/$ver" -OutFile $zip -UseBasicParsing
    Expand-Archive $zip $pkg -Force
    Remove-Item $zip
}
$dlls = "$pkg\lib\net462\Microsoft.Web.WebView2.Core.dll",
        "$pkg\lib\net462\Microsoft.Web.WebView2.WinForms.dll",
        "$pkg\runtimes\win-x64\native\WebView2Loader.dll"
foreach ($d in $dlls) {
    $s = Get-AuthenticodeSignature $d
    if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw "Refusing unsigned/unknown DLL: $d" }
}
New-Item -ItemType Directory -Force $dist | Out-Null
Copy-Item $dlls $dist -Force

# 2. App icon: the SoulForge star (traced from assets\icon.png) drawn as vectors at each real size, on a transparent
#    background (the artwork's dark square looked boxed-in at title-bar and taskbar sizes). PNG-entry .ico.
Add-Type -AssemblyName System.Drawing
function New-IconPng([int]$sz) {
    $bmp = New-Object System.Drawing.Bitmap $sz, $sz
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'; $g.PixelOffsetMode = 'HighQuality'; $g.Clear([System.Drawing.Color]::Transparent)
    # 24-unit grid, same numbers as the optimizer button's SVG; the star fills ~96% of the icon
    $k = $sz / 24.0 * 1.08; $o = ($sz - 24 * $k) / 2
    $pts = @(12,3.42, 13.78,10.22, 21.33,12, 13.78,13.78, 12,20.58, 10.22,13.78, 2.67,12, 10.22,10.22)
    $pp = for ($i = 0; $i -lt $pts.Count; $i += 2) { New-Object System.Drawing.PointF ($o + $pts[$i]*$k), ($o + ($pts[$i+1]-0.0)*$k) }
    $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(243,182,76))), [System.Drawing.PointF[]]$pp)
    $r = 2.2 * $k; $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255,132,67))), ($o + 12*$k - $r), ($o + 12*$k - $r), 2*$r, 2*$r)
    $g.Dispose()
    $ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
    return ,$ms.ToArray()
}
$sizes = 16, 20, 24, 32, 40, 48, 64, 256
$pngs = foreach ($s in $sizes) { ,(New-IconPng $s) }
$ico = Join-Path $root '.packages\app.ico'
$fs = [System.IO.File]::Create($ico); $bw = New-Object System.IO.BinaryWriter $fs
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$off = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $s = $sizes[$i]; $b = if ($s -ge 256) { 0 } else { $s }
    $bw.Write([byte]$b); $bw.Write([byte]$b); $bw.Write([byte]0); $bw.Write([byte]0)
    $bw.Write([uint16]1); $bw.Write([uint16]32); $bw.Write([uint32]$pngs[$i].Length); $bw.Write([uint32]$off)
    $off += $pngs[$i].Length
}
foreach ($png in $pngs) { $bw.Write($png) }
$bw.Close()

# 3. Compile
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /platform:x64 /optimize+ /out:"$dist\SoulForgeDesktop.exe" /win32icon:"$ico" `
    /resource:"$root\src\bridge.js",bridge.js /resource:"$ico",app.ico `
    /r:"$dist\Microsoft.Web.WebView2.Core.dll" /r:"$dist\Microsoft.Web.WebView2.WinForms.dll" `
    /r:System.Web.Extensions.dll /r:System.Security.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll `
    "$root\src\App.cs" "$root\src\TitleBar.cs" "$root\src\Updater.cs"
if ($LASTEXITCODE -ne 0) { throw "Compile failed" }

# 4. The optimizer goes next to the exe (edit or replace it there; tray menu → Reload picks it up)
Copy-Item (Join-Path $root 'optimizer.user.js') $dist -Force
if (Test-Path (Join-Path $root 'update-source.txt')) { Copy-Item (Join-Path $root 'update-source.txt') $dist -Force } # where updates come from
Get-ChildItem $dist | Select-Object Name, @{n='KB';e={[math]::Round($_.Length/1KB,1)}} | Format-Table -AutoSize | Out-String
