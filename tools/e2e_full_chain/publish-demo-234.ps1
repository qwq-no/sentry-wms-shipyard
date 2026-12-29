# F234: publish already-recorded demo artifacts into docs/evidence/234.
#
# Recovery/publish helper only: it does NOT run Playwright and does NOT touch
# the database. The normal entry is record-demo-234.ps1; use this after a
# read-only chapters rerun (for example `--grep F234-04`) so the previously
# recorded chapters are kept. Requires 4 chapter videos and 4 meta files.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runDir = Join-Path $repoRoot '.run/e2e-full-chain/234'
$fixtureDir = Join-Path $repoRoot '.run/fixtures234'
$demoOutDir = Join-Path $repoRoot '.run/playwright-demo-234'
$evidenceDir = Join-Path $repoRoot 'docs/evidence/234'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$ffprobe = Get-Command ffprobe -ErrorAction SilentlyContinue

New-Item -ItemType Directory -Force -Path $evidenceDir | Out-Null

$videos = @(Get-ChildItem -LiteralPath (Join-Path $demoOutDir 'videos') -Filter '*.webm' -ErrorAction SilentlyContinue | Sort-Object Name)
if ($videos.Count -ne 4) { throw "expected 4 chapter videos but found $($videos.Count)" }
$metas = @(Get-ChildItem -LiteralPath (Join-Path $runDir 'meta') -Filter 'chapter-*.json' -ErrorAction SilentlyContinue)
if ($metas.Count -ne 4) { throw "expected 4 chapter meta files but found $($metas.Count)" }

$videoTarget = Join-Path $evidenceDir 'videos'
$shotTarget = Join-Path $evidenceDir 'screenshots'
$metaTarget = Join-Path $evidenceDir 'meta'
$fixtureTarget = Join-Path $evidenceDir 'fixtures'
foreach ($target in @($videoTarget, $shotTarget, $metaTarget, $fixtureTarget)) {
  if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $target | Out-Null
}

$manifest = @('# F234 short demo videos', "# published: $stamp", '')
$total = 0.0
foreach ($video in $videos) {
  $destination = Join-Path $videoTarget $video.Name
  Copy-Item -LiteralPath $video.FullName -Destination $destination -Force
  $duration = 'unknown'
  if ($ffprobe) {
    $probe = & $ffprobe.Source -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 $destination
    if ($LASTEXITCODE -eq 0 -and $probe) {
      $duration = (($probe -join '').Trim())
      $total += [double]$duration
    }
  }
  $sha = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLower()
  $manifest += @("FILE: $($video.Name)", "SIZE_BYTES: $($video.Length)", "DURATION_SECONDS: $duration", "SHA256: $sha", '')
}
$manifest += "TOTAL_DURATION_SECONDS: $([math]::Round($total, 2))"
$manifest | Set-Content -LiteralPath (Join-Path $runDir 'videos.txt') -Encoding utf8
Copy-Item -LiteralPath (Join-Path $runDir 'videos.txt') -Destination (Join-Path $evidenceDir '234-videos.txt') -Force

Get-ChildItem -LiteralPath (Join-Path $demoOutDir 'screenshots') -Filter '*.png' -ErrorAction SilentlyContinue |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $shotTarget $_.Name) -Force }
$metas | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $metaTarget $_.Name) -Force }
Get-ChildItem -LiteralPath $fixtureDir -Filter '*.xlsx' -ErrorAction SilentlyContinue |
  ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $fixtureTarget $_.Name) -Force }

$shots = @('# F234 web demo screenshots', "# published: $stamp", '')
foreach ($shot in (Get-ChildItem -LiteralPath $shotTarget -Filter '*.png' | Sort-Object Name)) {
  $dims = 'unknown'
  if ($ffprobe) {
    $p = & $ffprobe.Source -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 $shot.FullName
    if ($LASTEXITCODE -eq 0 -and $p) { $dims = (($p -join '').Trim()) }
  }
  $shots += "FILE: $($shot.Name) | SIZE_BYTES: $($shot.Length) | DIMENSIONS: $dims"
}
$shots | Set-Content -LiteralPath (Join-Path $evidenceDir '234-screenshots.txt') -Encoding utf8

foreach ($pair in @(
  @((Join-Path $runDir 'orchestrator.log'), '234-orchestrator.log'),
  @((Join-Path $runDir 'web.log'), '234-web.log'),
  @((Join-Path $runDir 'counts-before.txt'), '234-counts-before.txt'),
  @((Join-Path $runDir 'counts-after.txt'), '234-counts-after.txt'),
  @((Join-Path $runDir 'batch.json'), '234-batch.json')
)) {
  if (Test-Path -LiteralPath $pair[0]) {
    Copy-Item -LiteralPath $pair[0] -Destination (Join-Path $evidenceDir $pair[1]) -Force
  }
}

Write-Host "published $($videos.Count) videos, $((Get-ChildItem -LiteralPath $shotTarget -Filter '*.png').Count) screenshots; total duration $([math]::Round($total, 2)) s"
