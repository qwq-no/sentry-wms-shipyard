# F234 short demo recording orchestrator (web Playwright only).
#
# Unlike F228 this runner NEVER restores the database: task 234 authorises
# writing the realistic DEMO-QD (warehouse_id=3) data and requires the same
# data set to be kept for the mini-program screenshots and the manual.
#
#   1. export the synthetic F234 xlsx fixtures to .run/fixtures234
#   2. snapshot DEMO-QD row counts / key rows (read-only psql)
#   3. run the demo-only Playwright config (F228 style pacing, 4 chapters)
#   4. snapshot counts again and publish videos/screenshots/meta/logs to
#      docs/evidence/234 (unless F228_DEBUG_FAST=1 debug mode is used)
#
# It never restarts the API/DB, never migrates, never runs seed and never
# changes product code.

$ErrorActionPreference = 'Stop'
$DbContainer = 'sentry-db'
$DbName = 'sentry'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runDir = Join-Path $repoRoot '.run/e2e-full-chain/234'
$fixtureDir = Join-Path $repoRoot '.run/fixtures234'
$demoOutDir = Join-Path $repoRoot '.run/playwright-demo-234'
$evidenceDir = Join-Path $repoRoot 'docs/evidence/234'
$fast = ($env:F228_DEBUG_FAST -eq '1')

New-Item -ItemType Directory -Force -Path $runDir, $fixtureDir, $evidenceDir | Out-Null
foreach ($stale in @($demoOutDir, (Join-Path $runDir 'meta'))) {
  if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Recurse -Force }
}
foreach ($staleFile in @(
  (Join-Path $runDir 'batch.json'),
  (Join-Path $runDir 'web.log'),
  (Join-Path $runDir 'orchestrator.log'),
  (Join-Path $runDir 'counts-before.txt'),
  (Join-Path $runDir 'counts-after.txt'),
  (Join-Path $runDir 'videos.txt'),
  (Join-Path $runDir 'screenshots.txt'),
  (Join-Path $runDir 'instock-export.csv')
)) {
  if (Test-Path -LiteralPath $staleFile) { Remove-Item -LiteralPath $staleFile -Force }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$runLog = Join-Path $runDir 'orchestrator.log'
$webLog = Join-Path $runDir 'web.log'

function Log {
  param([string]$Message)
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Write-Host $line
  Add-Content -LiteralPath $runLog -Value $line -Encoding utf8
}

function Invoke-DbText {
  param([Parameter(Mandatory = $true)][string]$Sql)
  $output = & docker exec $DbContainer psql -U sentry -d $DbName -Atc $Sql
  if ($LASTEXITCODE -ne 0) { throw "psql failed with exit code $LASTEXITCODE" }
  return @($output)
}

function Get-Snapshot {
  $sql = @"
SELECT 'daily_needs_w3=' || count(*) FROM shipyard_prewarehouse_daily_needs WHERE warehouse_id=3
UNION ALL SELECT 'daily_need_applications_w3=' || count(*) FROM shipyard_prewarehouse_daily_need_applications a JOIN shipyard_prewarehouse_daily_needs n ON n.need_id=a.need_id WHERE n.warehouse_id=3
UNION ALL SELECT 'outbound_orders_w3=' || count(*) FROM shipyard_prewarehouse_outbound_orders WHERE warehouse_id=3
UNION ALL SELECT 'outbound_order_lines_w3=' || count(*) FROM shipyard_prewarehouse_outbound_order_lines l JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=l.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_confirmations_w3=' || count(*) FROM shipyard_prewarehouse_outbound_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_allocations_w3=' || count(*) FROM shipyard_prewarehouse_outbound_allocations a JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=a.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_loading_w3=' || count(*) FROM shipyard_prewarehouse_outbound_loading_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_logistics_w3=' || count(*) FROM shipyard_prewarehouse_outbound_logistics_confirmations c JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=c.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_withdrawals_w3=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawals w JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=w.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_withdrawal_items_w3=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawal_items i JOIN shipyard_prewarehouse_outbound_withdrawals w ON w.withdrawal_id=i.withdrawal_id JOIN shipyard_prewarehouse_outbound_orders o ON o.order_id=w.order_id WHERE o.warehouse_id=3
UNION ALL SELECT 'outbound_imports_w3=' || count(*) FROM shipyard_prewarehouse_outbound_imports WHERE warehouse_id=3
UNION ALL SELECT 'outbound_import_rows_w3=' || count(*) FROM shipyard_prewarehouse_outbound_import_rows r JOIN shipyard_prewarehouse_outbound_imports i ON i.import_id=r.import_id WHERE i.warehouse_id=3
UNION ALL SELECT 'inbound_imports_w3=' || count(*) FROM shipyard_prewarehouse_imports WHERE warehouse_id=3
UNION ALL SELECT 'pallet_groups_w3=' || count(*) FROM shipyard_prewarehouse_pallet_groups WHERE warehouse_id=3
UNION ALL SELECT 'items_w3=' || count(*) FROM shipyard_prewarehouse_items i JOIN shipyard_prewarehouse_pallet_groups g ON g.group_id=i.group_id WHERE g.warehouse_id=3
UNION ALL SELECT 'inbound_exceptions_open_w3=' || count(*) FROM shipyard_prewarehouse_inbound_exceptions WHERE warehouse_id=3 AND status='OPEN'
UNION ALL SELECT 'drawing_count_sessions_w3=' || count(*) FROM shipyard_prewarehouse_drawing_count_sessions WHERE warehouse_id=3
UNION ALL SELECT 'drawing_count_receipts_w3=' || count(*) FROM shipyard_prewarehouse_drawing_count_receipts r JOIN shipyard_prewarehouse_drawing_count_sessions s ON s.session_id=r.session_id WHERE s.warehouse_id=3
UNION ALL SELECT 'stock_moves_w3=' || count(*) FROM shipyard_prewarehouse_stock_moves WHERE warehouse_id=3
UNION ALL SELECT 'manufacturers=' || count(*) FROM shipyard_manufacturers
UNION ALL SELECT 'audit_log=' || count(*) FROM audit_log
ORDER BY 1;
"@
  $lines = @(Invoke-DbText $sql)
  $lines += @()
  $lines += @(Invoke-DbText "SELECT 'order|' || source_document_no || '|' || status || '|' || origin_type || '|' || created_by FROM shipyard_prewarehouse_outbound_orders WHERE warehouse_id=3 AND source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY source_document_no")
  $lines += @(Invoke-DbText "SELECT 'need|' || ship_no || '|' || pallet_no || '|' || application_status || '|' || COALESCE(applicant_name,'') FROM shipyard_prewarehouse_daily_needs WHERE warehouse_id=3 AND pallet_no IN ('D20FP140148','126FE110141') ORDER BY pallet_no")
  $lines += @(Invoke-DbText "SELECT 'outbound_import|' || source_document_no || '|' || status || '|' || file_name || '|' || COALESCE(created_order_id::text,'-') FROM shipyard_prewarehouse_outbound_imports WHERE warehouse_id=3 AND source_document_no IN ('QD-TH-20261229-05','QD-TH-20261229-06') ORDER BY source_document_no")
  return $lines
}

$webExit = 1
try {
  Log "F234 demo recording start; repo=$repoRoot mode debugFast=$fast"
  Log 'range: admin/e2e/** (F234 demo-only spec/config/fixtures) + tools/e2e_full_chain/** + docs/evidence/234/** + docs/manual/**'
  Log 'data policy: writes DEMO-QD (warehouse_id=3) only; NO backup/restore/seed/restart in this runner.'

  Log '=== [1/4] export synthetic xlsx fixtures ==='
  $fixtureScript = @'
import fs from 'node:fs';
import { DEMO234, buildOutbound234Xlsx, buildDaily234Xlsx } from './e2e/prewarehouse-demo-234.fixtures.js';
const out = '../.run/fixtures234';
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(`${out}/${DEMO234.outboundFile}`, buildOutbound234Xlsx({ sourceDocumentNo: DEMO234.outboundSourceNo, lines: DEMO234.outboundLines }));
fs.writeFileSync(`${out}/${DEMO234.withdrawFile}`, buildOutbound234Xlsx({ sourceDocumentNo: DEMO234.withdrawSourceNo, lines: DEMO234.withdrawLines }));
fs.writeFileSync(`${out}/${DEMO234.dailyFile}`, buildDaily234Xlsx());
console.log('fixtures exported:', fs.readdirSync(out).join(', '));
'@
  Push-Location (Join-Path $repoRoot 'admin')
  try {
    & node --input-type=module -e $fixtureScript
    if ($LASTEXITCODE -ne 0) { throw "fixture export failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }

  Log '=== [2/4] snapshot DEMO-QD before recording ==='
  $before = @(Get-Snapshot)
  $before | Set-Content -LiteralPath (Join-Path $runDir 'counts-before.txt') -Encoding utf8
  $before | ForEach-Object { Log "  $_" }

  if (-not $env:F90_DEMO_PASSWORD) {
    $fixtureLine = Select-String -Path (Join-Path $repoRoot 'admin/e2e/fixtures.js') -Pattern "DEFAULT_PASSWORD = '([^']+)'" | Select-Object -First 1
    if (-not $fixtureLine -or -not $fixtureLine.Matches[0].Groups[1].Value) {
      throw 'F90_DEMO_PASSWORD is not set and the existing E2E fixture default was not found.'
    }
    $env:F90_DEMO_PASSWORD = $fixtureLine.Matches[0].Groups[1].Value
  }
  if (-not $env:E2E_PASSWORD) { $env:E2E_PASSWORD = $env:F90_DEMO_PASSWORD }

  Log '=== [3/4] demo Playwright recording (F228 style pacing, video on) ==='
  Push-Location (Join-Path $repoRoot 'admin')
  try {
    & npx.cmd playwright test --config e2e/playwright.demo234.config.js --reporter=list 2>&1 |
      Tee-Object -FilePath $webLog
    $webExit = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  Log "web exit code: $webExit"

  Log '=== [4/4] snapshot DEMO-QD after recording ==='
  $after = @(Get-Snapshot)
  $after | Set-Content -LiteralPath (Join-Path $runDir 'counts-after.txt') -Encoding utf8
  $after | ForEach-Object { Log "  $_" }

  if (-not $fast) {
    foreach ($pair in @(
      @($runLog, '234-orchestrator.log'),
      @($webLog, '234-web.log'),
      @((Join-Path $runDir 'counts-before.txt'), '234-counts-before.txt'),
      @((Join-Path $runDir 'counts-after.txt'), '234-counts-after.txt'),
      @((Join-Path $runDir 'batch.json'), '234-batch.json')
    )) {
      if (Test-Path -LiteralPath $pair[0]) {
        Copy-Item -LiteralPath $pair[0] -Destination (Join-Path $evidenceDir $pair[1]) -Force
      }
    }
  }

  if (-not $fast -and $webExit -eq 0) {
    $videoTarget = Join-Path $evidenceDir 'videos'
    $shotTarget = Join-Path $evidenceDir 'screenshots'
    $metaTarget = Join-Path $evidenceDir 'meta'
    $fixtureTarget = Join-Path $evidenceDir 'fixtures'
    foreach ($target in @($videoTarget, $shotTarget, $metaTarget, $fixtureTarget)) {
      if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
      New-Item -ItemType Directory -Force -Path $target | Out-Null
    }
    $videos = @(Get-ChildItem -LiteralPath (Join-Path $demoOutDir 'videos') -Filter '*.webm' -ErrorAction SilentlyContinue | Sort-Object Name)
    if ($videos.Count -lt 4) {
      Log "expected 4 chapter videos but found $($videos.Count); not publishing."
      $webExit = 1
    } else {
      $ffprobe = Get-Command ffprobe -ErrorAction SilentlyContinue
      $manifest = @('# F234 short demo videos', "# recorded: $stamp", '')
      $total = 0.0
      foreach ($video in $videos) {
        Copy-Item -LiteralPath $video.FullName -Destination (Join-Path $videoTarget $video.Name) -Force
        $destination = Join-Path $videoTarget $video.Name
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
      Get-ChildItem -LiteralPath (Join-Path $demoOutDir 'meta') -Filter '*.json' -ErrorAction SilentlyContinue |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $metaTarget $_.Name) -Force }
      Get-ChildItem -LiteralPath $fixtureDir -Filter '*.xlsx' -ErrorAction SilentlyContinue |
        ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $fixtureTarget $_.Name) -Force }

      $shots = @('# F234 web demo screenshots', "# captured: $stamp", '')
      foreach ($shot in (Get-ChildItem -LiteralPath $shotTarget -Filter '*.png' | Sort-Object Name)) {
        $dims = 'unknown'
        if ($ffprobe) {
          $p = & $ffprobe.Source -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0 $shot.FullName
          if ($LASTEXITCODE -eq 0 -and $p) { $dims = (($p -join '').Trim()) }
        }
        $shots += "FILE: $($shot.Name) | SIZE_BYTES: $($shot.Length) | DIMENSIONS: $dims"
      }
      $shots | Set-Content -LiteralPath (Join-Path $evidenceDir '234-screenshots.txt') -Encoding utf8
      Log "published $($videos.Count) videos, screenshots, meta and fixtures to docs/evidence/234/"
    }
  } elseif ($fast) {
    Log 'F228_DEBUG_FAST=1: evidence/videos not published (debug only).'
  } else {
    Log 'recording failed: evidence videos not published (logs may still be copied).'
  }
} catch {
  Log "ERROR: $_"
  if ($webExit -eq 0) { $webExit = 1 }
}

Log "summary: webExit=$webExit debugFast=$fast (no restore performed by design)"
if ($webExit -ne 0) { exit $webExit }
exit 0
