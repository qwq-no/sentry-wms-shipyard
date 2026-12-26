param(
  [Parameter(Mandatory = $true)]
  [string]$Entry,
  [string]$NodeExe = 'node'
)

$ErrorActionPreference = 'Stop'

$DbContainer = 'sentry-db'
$DbName = 'sentry'
$here = $PSScriptRoot
$appDir = Split-Path -Parent $here
$repoRoot = Split-Path -Parent $appDir
$runDir = Join-Path $repoRoot '.run'
New-Item -ItemType Directory -Force -Path $runDir | Out-Null

function Invoke-DbScalar {
  param([Parameter(Mandatory = $true)][string]$Sql)
  $output = & docker exec $DbContainer psql -U sentry -d $DbName -Atc $Sql
  if ($LASTEXITCODE -ne 0) {
    throw "psql failed with exit code $LASTEXITCODE"
  }
  return (($output -join "`n").Trim())
}

function Get-KeyCounts {
  $sql = @"
SELECT 'audit_log=' || count(*) FROM audit_log
UNION ALL SELECT 'shipyard_inbound_manifests=' || count(*) FROM shipyard_inbound_manifests
UNION ALL SELECT 'shipyard_cargo_tickets=' || count(*) FROM shipyard_cargo_tickets
UNION ALL SELECT 'shipyard_pallet_units=' || count(*) FROM shipyard_pallet_units
UNION ALL SELECT 'shipyard_receipts=' || count(*) FROM shipyard_receipts
UNION ALL SELECT 'shipyard_photos=' || count(*) FROM shipyard_photos
UNION ALL SELECT 'shipyard_label_recognitions=' || count(*) FROM shipyard_label_recognitions
UNION ALL SELECT 'shipyard_outbound_orders=' || count(*) FROM shipyard_outbound_orders
UNION ALL SELECT 'shipyard_outbound_tasks=' || count(*) FROM shipyard_outbound_tasks
UNION ALL SELECT 'shipyard_outbound_confirmations=' || count(*) FROM shipyard_outbound_confirmations
UNION ALL SELECT 'shipyard_outbound_exception_pallets=' || count(*) FROM shipyard_outbound_exception_pallets
UNION ALL SELECT 'shipyard_outbound_loading_confirmations=' || count(*) FROM shipyard_outbound_loading_confirmations
UNION ALL SELECT 'shipyard_outbound_handovers=' || count(*) FROM shipyard_outbound_handovers
UNION ALL SELECT 'shipyard_prewarehouse_imports=' || count(*) FROM shipyard_prewarehouse_imports
UNION ALL SELECT 'shipyard_prewarehouse_pallet_groups=' || count(*) FROM shipyard_prewarehouse_pallet_groups
UNION ALL SELECT 'shipyard_prewarehouse_items=' || count(*) FROM shipyard_prewarehouse_items
UNION ALL SELECT 'shipyard_prewarehouse_receipts=' || count(*) FROM shipyard_prewarehouse_receipts
ORDER BY 1;
"@
  $output = & docker exec $DbContainer psql -U sentry -d $DbName -Atc $sql
  if ($LASTEXITCODE -ne 0) {
    throw "row-count query failed with exit code $LASTEXITCODE"
  }
  return @($output)
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = Join-Path $runDir "f90-backup-$stamp.dump"
$backupCreated = $false
$beforeCounts = $null
$testExit = 1
$restoreExit = 0

try {
  Write-Host "=== [1/3] backup dev database '$DbName' ==="
  $actualDb = Invoke-DbScalar 'SELECT current_database()'
  if ($actualDb -ne $DbName) {
    throw "Refusing to back up: target database is '$actualDb', expected '$DbName'."
  }
  $tempDump = '/tmp/f90-backup.dump'
  & docker exec $DbContainer pg_dump -U sentry -d $DbName -Fc -f $tempDump
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed with exit code $LASTEXITCODE" }
  & docker cp "${DbContainer}:${tempDump}" $backupPath
  if ($LASTEXITCODE -ne 0) { throw "docker cp (backup) failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer rm -f $tempDump | Out-Null
  if (-not (Test-Path -LiteralPath $backupPath) -or (Get-Item -LiteralPath $backupPath).Length -le 0) {
    throw "Backup file is missing or empty: $backupPath"
  }
  $backupCreated = $true
  Write-Host "backup: $backupPath ($((Get-Item -LiteralPath $backupPath).Length) bytes)"

  $beforeCounts = Get-KeyCounts
  Write-Host 'rows before (also the restore target):'
  $beforeCounts | ForEach-Object { Write-Host "  $_" }

  Write-Host "=== [2/3] run $Entry ==="
  Push-Location $appDir
  try {
    & $NodeExe (Join-Path 'e2e' $Entry)
    $testExit = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  Write-Host "node exit code: $testExit"
} catch {
  Write-Host "ERROR before/while running tests: $_"
  if ($testExit -eq 0) { $testExit = 1 }
} finally {
  if ($backupCreated) {
    try {
      Write-Host '=== [3/3] restore dev database ==='
      $actualDb = Invoke-DbScalar 'SELECT current_database()'
      if ($actualDb -ne 'sentry') {
        throw "Refusing to restore: target database is '$actualDb', expected 'sentry'."
      }
      $afterTestsCounts = Get-KeyCounts
      Write-Host 'rows after run (before restore):'
      $afterTestsCounts | ForEach-Object { Write-Host "  $_" }

      $tempRestore = '/tmp/f90-restore.dump'
      & docker cp $backupPath "${DbContainer}:${tempRestore}"
      if ($LASTEXITCODE -ne 0) { throw "docker cp (restore) failed with exit code $LASTEXITCODE" }
      & docker exec $DbContainer pg_restore --clean --if-exists -U sentry -d $DbName $tempRestore
      if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }
      & docker exec $DbContainer rm -f $tempRestore | Out-Null

      $afterCounts = Get-KeyCounts
      Write-Host 'rows after restore:'
      $afterCounts | ForEach-Object { Write-Host "  $_" }
      if (($beforeCounts -join "`n") -ne ($afterCounts -join "`n")) {
        throw 'Row counts after restore differ from the pre-run counts.'
      }
      Write-Host "restore verified: key row counts match the pre-run backup ($backupPath)."
    } catch {
      Write-Host "RESTORE FAILED: $_"
      $restoreExit = 1
    }
  } else {
    Write-Host 'No backup was created; nothing to restore.'
  }
}

Write-Host "=== summary: node exit=$testExit, restore exit=$restoreExit ==="
if ($restoreExit -ne 0) { exit 1 }
exit $testExit
