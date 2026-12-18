param(
  [string]$NodeExe = 'node'
)

$ErrorActionPreference = 'Stop'

if (-not ('F90Window' -as [type])) {
  Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class F90Window {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
}

# The ffmpeg region in videos.js is (1100,160)-(1440,900), measured inside a
# DevTools window placed at (40,40) with size 1700x1000.
[F90Window]::SetProcessDPIAware() | Out-Null
$devtools = Get-Process | Where-Object {
  $_.ProcessName -match '微信开发者' -and $_.MainWindowTitle -match 'sentry-shipyard-wms'
} | Select-Object -First 1
if (-not $devtools) {
  throw '微信开发者工具项目窗口未找到（窗口标题需包含 sentry-shipyard-wms）'
}
$hwnd = $devtools.MainWindowHandle
[F90Window]::ShowWindow($hwnd, 9) | Out-Null
[F90Window]::SetWindowPos($hwnd, [IntPtr](-1), 40, 40, 1700, 1000, 0x0040 -bor 0x0001 -bor 0x0002) | Out-Null
[F90Window]::SetForegroundWindow($hwnd) | Out-Null
Start-Sleep -Seconds 2

$exitCode = 1
try {
  & (Join-Path $PSScriptRoot 'run.ps1') -Entry 'videos.js' -NodeExe $NodeExe
  $exitCode = $LASTEXITCODE
} finally {
  [F90Window]::SetWindowPos($hwnd, [IntPtr](-2), 40, 40, 1700, 1000, 0x0040) | Out-Null
}
exit $exitCode
