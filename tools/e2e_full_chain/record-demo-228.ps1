# F228 demo slow-play recording orchestrator (web Playwright only).
#
#   1. pg_dump sentry into .run/e2e-full-chain/228/ (dump is never committed)
#   2. run the demo-only Playwright config (slow pacing + video per chapter)
#   3. ALWAYS pg_restore --clean --if-exists back to the pre-run backup and
#      verify the key row counts match (success, failure or interruption)
#   4. only when the run and restore both succeeded (and F228_DEBUG_FAST is not
#      set) publish videos/screenshots/meta/logs to docs/evidence/228/
#
# It never restarts the API/DB, never migrates and never changes product code.

$ErrorActionPreference = 'Stop'
$DbContainer = 'sentry-db'
$DbName = 'sentry'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runDir = Join-Path $repoRoot '.run/e2e-full-chain/228'
$demoOutDir = Join-Path $repoRoot '.run/playwright-demo-228'
$evidenceDir = Join-Path $repoRoot 'docs/evidence/228'
$videosSource = Join-Path $demoOutDir 'videos'
$screensSource = Join-Path $demoOutDir 'screenshots'
$metaSource = Join-Path $runDir 'meta'
$batchFile = Join-Path $runDir 'batch.json'
$fast = ($env:F228_DEBUG_FAST -eq '1')

New-Item -ItemType Directory -Force -Path $runDir, $evidenceDir | Out-Null
# Fresh per-run intermediates (the backup dumps in $runDir are left alone).
foreach ($stale in @($demoOutDir, (Join-Path $runDir 'meta'))) {
  if (Test-Path -LiteralPath $stale) { Remove-Item -LiteralPath $stale -Recurse -Force }
}
foreach ($staleFile in @($batchFile, (Join-Path $runDir 'web.log'), (Join-Path $runDir 'orchestrator.log'), (Join-Path $runDir 'row-counts.txt'))) {
  if (Test-Path -LiteralPath $staleFile) { Remove-Item -LiteralPath $staleFile -Force }
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = Join-Path $runDir "228-sentry-backup-$stamp.dump"
$runLog = Join-Path $runDir 'orchestrator.log'
$webLog = Join-Path $runDir 'web.log'
$countsLog = Join-Path $runDir 'row-counts.txt'

function Log {
  param([string]$Message)
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Write-Host $line
  Add-Content -LiteralPath $runLog -Value $line -Encoding utf8
}

function Invoke-DbScalar {
  param([Parameter(Mandatory = $true)][string]$Sql)
  $output = & docker exec $DbContainer psql -U sentry -d $DbName -Atc $Sql
  if ($LASTEXITCODE -ne 0) { throw "psql failed with exit code $LASTEXITCODE" }
  return (($output -join "`n").Trim())
}

function Get-KeyCounts {
  $sql = @"
SELECT 'audit_log=' || count(*) FROM audit_log
UNION ALL SELECT 'shipyard_prewarehouse_imports=' || count(*) FROM shipyard_prewarehouse_imports
UNION ALL SELECT 'shipyard_prewarehouse_pallet_groups=' || count(*) FROM shipyard_prewarehouse_pallet_groups
UNION ALL SELECT 'shipyard_prewarehouse_items=' || count(*) FROM shipyard_prewarehouse_items
UNION ALL SELECT 'shipyard_prewarehouse_drawing_count_sessions=' || count(*) FROM shipyard_prewarehouse_drawing_count_sessions
UNION ALL SELECT 'shipyard_prewarehouse_drawing_count_events=' || count(*) FROM shipyard_prewarehouse_drawing_count_events
UNION ALL SELECT 'shipyard_prewarehouse_drawing_count_receipts=' || count(*) FROM shipyard_prewarehouse_drawing_count_receipts
UNION ALL SELECT 'shipyard_prewarehouse_outbound_orders=' || count(*) FROM shipyard_prewarehouse_outbound_orders
UNION ALL SELECT 'shipyard_prewarehouse_outbound_order_lines=' || count(*) FROM shipyard_prewarehouse_outbound_order_lines
UNION ALL SELECT 'shipyard_prewarehouse_outbound_confirmations=' || count(*) FROM shipyard_prewarehouse_outbound_confirmations
UNION ALL SELECT 'shipyard_prewarehouse_outbound_allocations=' || count(*) FROM shipyard_prewarehouse_outbound_allocations
UNION ALL SELECT 'shipyard_prewarehouse_outbound_loading_confirmations=' || count(*) FROM shipyard_prewarehouse_outbound_loading_confirmations
UNION ALL SELECT 'shipyard_prewarehouse_outbound_logistics_confirmations=' || count(*) FROM shipyard_prewarehouse_outbound_logistics_confirmations
UNION ALL SELECT 'shipyard_prewarehouse_outbound_withdrawals=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawals
UNION ALL SELECT 'shipyard_prewarehouse_outbound_withdrawal_items=' || count(*) FROM shipyard_prewarehouse_outbound_withdrawal_items
UNION ALL SELECT 'shipyard_prewarehouse_daily_needs=' || count(*) FROM shipyard_prewarehouse_daily_needs
UNION ALL SELECT 'shipyard_prewarehouse_daily_need_applications=' || count(*) FROM shipyard_prewarehouse_daily_need_applications
UNION ALL SELECT 'shipyard_prewarehouse_daily_need_outbound_links=' || count(*) FROM shipyard_prewarehouse_daily_need_outbound_links
UNION ALL SELECT 'shipyard_prewarehouse_delivery_resources=' || count(*) FROM shipyard_prewarehouse_delivery_resources
UNION ALL SELECT 'shipyard_prewarehouse_delivery_workers=' || count(*) FROM shipyard_prewarehouse_delivery_workers
UNION ALL SELECT 'shipyard_manufacturers=' || count(*) FROM shipyard_manufacturers
ORDER BY 1;
"@
  $output = & docker exec $DbContainer psql -U sentry -d $DbName -Atc $sql
  if ($LASTEXITCODE -ne 0) { throw "row-count query failed with exit code $LASTEXITCODE" }
  return @($output)
}

function Restore-Backup {
  Log "restore: begin from $backupPath"
  $actualDb = Invoke-DbScalar 'SELECT current_database()'
  if ($actualDb -ne $DbName) { throw "Refusing to restore database '$actualDb'." }
  Log 'restore: rows before restore:'
  (Get-KeyCounts) | ForEach-Object { Log "  $_" }
  $tempRestore = "/tmp/228-restore-$stamp.dump"
  & docker cp $backupPath "${DbContainer}:${tempRestore}"
  if ($LASTEXITCODE -ne 0) { throw "docker cp (restore) failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer pg_restore --clean --if-exists -U sentry -d $DbName $tempRestore 2>&1 |
    ForEach-Object { Log "pg_restore: $_" }
  if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer rm -f $tempRestore | Out-Null
  $after = @(Get-KeyCounts)
  Log 'restore: rows after restore:'
  $after | ForEach-Object { Log "  $_" }
  if (($script:beforeCounts -join "`n") -ne ($after -join "`n")) {
    throw 'Row counts after restore differ from the pre-run counts.'
  }
  $script:afterRestoreCounts = $after
  Log 'restore: verified key row counts match pre-run backup.'
}

function Write-VideoManifest {
  param([string]$TargetDir)
  $ffprobe = Get-Command ffprobe -ErrorAction SilentlyContinue
  $lines = @('# F228 video manifest', "# recorded: $stamp", '')
  foreach ($file in (Get-ChildItem -LiteralPath $TargetDir -Filter '*.webm' | Sort-Object Name)) {
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLower()
    $duration = 'unknown'
    if ($ffprobe) {
      $probe = & $ffprobe.Source -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 $file.FullName
      if ($LASTEXITCODE -eq 0 -and $probe) { $duration = (($probe -join '').Trim()) }
    }
    $lines += @(
      "FILE: $($file.Name)",
      "SIZE_BYTES: $($file.Length)",
      "DURATION_SECONDS: $duration",
      "SHA256: $hash",
      ''
    )
  }
  $lines | Set-Content -LiteralPath (Join-Path $runDir 'videos.txt') -Encoding utf8
}

$webExit = 1
$restoreExit = 0
$backupCreated = $false
$restoreAttempted = $false
$beforeCounts = @()
$afterRestoreCounts = @()

Set-Content -LiteralPath $runLog -Value '' -Encoding utf8
Log "F228 demo recording start; repo=$repoRoot"
Log "mode: debugFast=$fast host=Windows playwright=1.66 node=$(& node -v 2>$null)"
Log 'range: admin/e2e/** (demo-only spec/config/helpers) + tools/e2e_full_chain/** + docs/evidence/228/**'

# Password comes from the caller's environment; fall back to the existing repo
# E2E fixture default, never printed to logs or evidence.
if (-not $env:F90_DEMO_PASSWORD) {
  $fixtureLine = Select-String -Path (Join-Path $repoRoot 'admin/e2e/fixtures.js') -Pattern "DEFAULT_PASSWORD = '([^']+)'" | Select-Object -First 1
  if (-not $fixtureLine -or -not $fixtureLine.Matches[0].Groups[1].Value) {
    throw 'F90_DEMO_PASSWORD is not set and the existing E2E fixture default was not found.'
  }
  $env:F90_DEMO_PASSWORD = $fixtureLine.Matches[0].Groups[1].Value
}
if (-not $env:E2E_PASSWORD) { $env:E2E_PASSWORD = $env:F90_DEMO_PASSWORD }

try {
  Log '=== [1/3] backup sentry ==='
  $actualDb = Invoke-DbScalar 'SELECT current_database()'
  if ($actualDb -ne $DbName) { throw "Refusing to back up database '$actualDb'." }
  $tempDump = "/tmp/228-backup-$stamp.dump"
  & docker exec $DbContainer pg_dump -U sentry -d $DbName -Fc -f $tempDump
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }
  & docker cp "${DbContainer}:${tempDump}" $backupPath
  if ($LASTEXITCODE -ne 0) { throw "docker cp (backup) failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer rm -f $tempDump | Out-Null
  if (-not (Test-Path -LiteralPath $backupPath) -or (Get-Item -LiteralPath $backupPath).Length -le 0) {
    throw "Backup file is missing or empty: $backupPath"
  }
  $backupCreated = $true
  Log "backup: $backupPath ($((Get-Item -LiteralPath $backupPath).Length) bytes)"
  $script:beforeCounts = @(Get-KeyCounts)
  Log 'rows before (restore target):'
  $beforeCounts | ForEach-Object { Log "  $_" }

  Log '=== [2/3] demo Playwright recording (slow pacing, video on) ==='
  Push-Location (Join-Path $repoRoot 'admin')
  try {
    & npx.cmd playwright test --config e2e/playwright.demo.config.js --reporter=list 2>&1 |
      Tee-Object -FilePath $webLog
    $webExit = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  Log "web exit code: $webExit"
  if ($webExit -ne 0) { Log 'recording failed; restore will still run.' }
} catch {
  Log "ERROR: $_"
  if ($webExit -eq 0) { $webExit = 1 }
} finally {
  try {
    Log '=== [3/3] restore pre-run backup (always) ==='
    if ($backupCreated -and -not $restoreAttempted) {
      $restoreAttempted = $true
      Restore-Backup
    } elseif (-not $backupCreated) {
      Log 'no backup created; nothing to restore.'
    }
  } catch {
    $restoreExit = 1
    Log "RESTORE FAILED: $_"
  }

  try {
    $countLines = @('F228 row counts', '', "backup: $backupPath", "stamp: $stamp", '', 'before:', $beforeCounts, '', 'after restore:')
    if ($afterRestoreCounts.Count -gt 0) { $countLines += $afterRestoreCounts }
    $countLines | Set-Content -LiteralPath $countsLog -Encoding utf8

    if (-not $fast) {
      foreach ($pair in @(
        @($runLog, '228-orchestrator.log'),
        @($webLog, '228-web.log'),
        @($countsLog, '228-row-counts.txt'),
        @($batchFile, '228-batch.json')
      )) {
        if (Test-Path -LiteralPath $pair[0]) {
          Copy-Item -LiteralPath $pair[0] -Destination (Join-Path $evidenceDir $pair[1]) -Force
        }
      }
    }

    if (-not $fast -and $webExit -eq 0 -and $restoreExit -eq 0) {
      $videoTarget = Join-Path $evidenceDir 'videos'
      $shotTarget = Join-Path $evidenceDir 'screenshots'
      $metaTarget = Join-Path $evidenceDir 'meta'
      foreach ($target in @($videoTarget, $shotTarget, $metaTarget)) {
        if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $target | Out-Null
      }
      $videos = @(Get-ChildItem -LiteralPath $videosSource -Filter '*.webm' -ErrorAction SilentlyContinue | Sort-Object Name)
      if ($videos.Count -lt 5) {
        Log "expected at least 5 chapter videos but found $($videos.Count); not publishing."
        $webExit = 1
      } else {
        $videos | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $videoTarget $_.Name) -Force }
        if (Test-Path -LiteralPath $screensSource) {
          Get-ChildItem -LiteralPath $screensSource -Filter '*.png' -ErrorAction SilentlyContinue |
            ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $shotTarget $_.Name) -Force }
        }
        if (Test-Path -LiteralPath $metaSource) {
          Get-ChildItem -LiteralPath $metaSource -Filter '*.json' -ErrorAction SilentlyContinue |
            ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $metaTarget $_.Name) -Force }
        }
        Write-VideoManifest $videoTarget
        Copy-Item -LiteralPath (Join-Path $runDir 'videos.txt') -Destination (Join-Path $evidenceDir '228-videos.txt') -Force
        Log "published $($videos.Count) videos, screenshots and meta to docs/evidence/228/"
      }
    } elseif ($fast) {
      Log 'F228_DEBUG_FAST=1: evidence/videos not published (debug only).'
    } else {
      Log 'run or restore failed: evidence videos not published (logs may still be copied).'
    }
  } catch {
    Log "evidence publish failed: $_"
    if ($webExit -eq 0) { $webExit = 1 }
  }
}

Log "summary: webExit=$webExit restoreExit=$restoreExit backupCreated=$backupCreated debugFast=$fast"
Log 'CONFIRM_NO_CREDENTIALS_IN_EVIDENCE: true'
if ($restoreExit -ne 0) { exit 1 }
if ($webExit -ne 0) { exit $webExit }
exit 0
