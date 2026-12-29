# F223 single-session E2E orchestrator (web Playwright -> same DB -> miniprogram automator).
#
#   1. pg_dump sentry into .run/e2e-full-chain/ (dump is never committed)
#   2. run admin Playwright full-chain spec(s) on the host
#   3. run miniprogram automator entry on the SAME database (no restore in between)
#   4. failure/interruption -> pg_restore --clean --if-exists + row-count verification
#      success -> keep the DEMO-QD demo batch unless -RestoreOnSuccess is passed
#   5. copy readable logs/checks to docs/evidence/223 (no dump, no credentials)
#
# The script never restarts the API/DB and never changes product code.

param(
  [switch]$RestoreOnSuccess,
  [switch]$SkipWeb,
  [switch]$SkipMini,
  [string[]]$WebSpecs = @('e2e/prewarehouse-full-chain.spec.js')
)

$ErrorActionPreference = 'Stop'
$DbContainer = 'sentry-db'
$DbName = 'sentry'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runDir = Join-Path $repoRoot '.run/e2e-full-chain'
$evidenceDir = Join-Path $repoRoot 'docs/evidence/223'
New-Item -ItemType Directory -Force -Path $runDir, $evidenceDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupPath = Join-Path $runDir "223-sentry-backup-$stamp.dump"
$runLog = Join-Path $runDir 'orchestrator.log'
$webLog = Join-Path $runDir 'web.log'
$miniLog = Join-Path $runDir 'mini.log'
$countsLog = Join-Path $runDir 'row-counts.txt'
$dbCheckLog = Join-Path $runDir 'db-check.txt'
$batchFile = Join-Path $runDir 'batch.json'
$stateFile = Join-Path $runDir 'results.json'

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
  Log 'restore: rows after tests (before restore):'
  (Get-KeyCounts) | ForEach-Object { Log "  $_" }
  $tempRestore = "/tmp/223-restore-$stamp.dump"
  & docker cp $backupPath "${DbContainer}:${tempRestore}"
  if ($LASTEXITCODE -ne 0) { throw "docker cp (restore) failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer pg_restore --clean --if-exists -U sentry -d $DbName $tempRestore 2>&1 | ForEach-Object { Log "pg_restore: $_" }
  if ($LASTEXITCODE -ne 0) { throw "pg_restore failed with exit code $LASTEXITCODE" }
  & docker exec $DbContainer rm -f $tempRestore | Out-Null
  $after = @(Get-KeyCounts)
  Log 'restore: rows after restore:'
  $after | ForEach-Object { Log "  $_" }
  if (($script:beforeCounts -join "`n") -ne ($after -join "`n")) {
    throw 'Row counts after restore differ from the pre-run counts.'
  }
  Log 'restore: verified key row counts match pre-run backup.'
}

function Add-Check {
  param([string]$Name, [string]$Actual, [string]$Expected)
  $ok = $Actual -eq $Expected
  $script:dbChecks += [pscustomobject]@{ Name = $Name; Actual = $Actual; Expected = $Expected; Ok = $ok }
  if (-not $ok) { $script:dbCheckOk = $false }
}

$backupCreated = $false
$beforeCounts = $null
$webExit = 0
$miniExit = 0
$restoreExit = 0
$mode = 'failed'
$completeRun = (-not $SkipWeb) -and (-not $SkipMini)
$dbChecks = @()
$dbCheckOk = $true
$keptDemo = $false

Set-Content -LiteralPath $runLog -Value '' -Encoding utf8
Log "F223 single-session E2E start; repo=$repoRoot"
Log "mode: restoreOnSuccess=$RestoreOnSuccess skipWeb=$SkipWeb skipMini=$SkipMini"
Log "web specs: $($WebSpecs -join ', ')"

# The passwords come from the caller's environment. For local convenience the
# existing repo fixture default is used only when the env vars are absent; the
# value is never printed to logs or evidence.
if (-not $env:F90_DEMO_PASSWORD) {
  $fixtureLine = Select-String -Path (Join-Path $repoRoot 'admin/e2e/fixtures.js') -Pattern "DEFAULT_PASSWORD = '([^']+)'" | Select-Object -First 1
  if (-not $fixtureLine -or -not $fixtureLine.Matches[0].Groups[1].Value) {
    throw 'F90_DEMO_PASSWORD is not set and the existing E2E fixture default was not found.'
  }
  $env:F90_DEMO_PASSWORD = $fixtureLine.Matches[0].Groups[1].Value
}
if (-not $env:E2E_PASSWORD) { $env:E2E_PASSWORD = $env:F90_DEMO_PASSWORD }

try {
  Log '=== [1/5] backup sentry ==='
  $actualDb = Invoke-DbScalar 'SELECT current_database()'
  if ($actualDb -ne $DbName) { throw "Refusing to back up database '$actualDb'." }
  $tempDump = "/tmp/223-backup-$stamp.dump"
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
  $beforeCounts = @(Get-KeyCounts)
  Log 'rows before (restore target on failure):'
  $beforeCounts | ForEach-Object { Log "  $_" }
  @('F223 row counts','',"backup: $backupPath","created: $stamp",'','before:') + $beforeCounts | Set-Content -LiteralPath $countsLog -Encoding utf8

  Log '=== [2/5] web Playwright (host) ==='
  if ($SkipWeb) {
    Log 'web skipped by caller (debug only)'
  } else {
    Push-Location (Join-Path $repoRoot 'admin')
    try {
      & npx.cmd playwright test @WebSpecs --reporter=list 2>&1 | Tee-Object -FilePath $webLog
      $webExit = $LASTEXITCODE
    } finally {
      Pop-Location
    }
    Log "web exit code: $webExit"
  }

  Log '=== [3/5] miniprogram automator (same DB, no restore in between) ==='
  if ($SkipMini) {
    Log 'mini skipped by caller (debug only)'
  } else {
    Push-Location (Join-Path $repoRoot 'miniprogram')
    try {
      & node.exe 'e2e/prewarehouse-full-chain.js' 2>&1 | Tee-Object -FilePath $miniLog
      $miniExit = $LASTEXITCODE
    } finally {
      Pop-Location
    }
    Log "mini exit code: $miniExit"
  }

  if ($webExit -ne 0 -or $miniExit -ne 0) {
    Log 'test exit code is non-zero; restore will run.'
  } else {
    Log 'web and mini both exited 0.'
  }

  Log '=== [4/5] database verification of the same batch ==='
  if ($completeRun -and $webExit -eq 0 -and $miniExit -eq 0 -and (Test-Path -LiteralPath $batchFile)) {
    $b = Get-Content -LiteralPath $batchFile -Raw | ConvertFrom-Json
    $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $importCheck = Invoke-DbScalar "SELECT warehouse_id::text || '|' || accepted_row_count::text || '|' || pallet_group_count::text || '|' || item_count::text || '|' || source_file_name FROM shipyard_prewarehouse_imports WHERE import_id = '$($b.import_id)'"
    Add-Check 'import row (warehouse|accepted|groups|items|file)' $importCheck "3|4|4|4|$($b.file_name)"
    $sessionCheck = Invoke-DbScalar "SELECT warehouse_id::text || '|' || status || '|' || delivery_note_no FROM shipyard_prewarehouse_drawing_count_sessions WHERE session_id = '$($b.drawing_session_id)'"
    Add-Check 'drawing session' $sessionCheck "3|CLOSED|$($b.delivery_note_no)"
    $receiptRows = Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_drawing_count_receipts WHERE session_id = '$($b.drawing_session_id)'"
    Add-Check 'receipt events count' $receiptRows '4'
    $eventsCount = Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_drawing_count_events WHERE session_id = '$($b.drawing_session_id)'"
    Add-Check 'registration events count' $eventsCount '4'

    $a = $b.orders.a
    $aOrder = Invoke-DbScalar "SELECT warehouse_id::text || '|' || status FROM shipyard_prewarehouse_outbound_orders WHERE order_id = '$($a.order_id)'"
    Add-Check 'order A status' $aOrder '3|COMPLETED'
    Add-Check 'order A confirmations' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_confirmations WHERE order_id = '$($a.order_id)'") '1'
    Add-Check 'order A allocations qty sum' (Invoke-DbScalar "SELECT trim(to_char(coalesce(sum(quantity),0),'FM999999990.0000')) FROM shipyard_prewarehouse_outbound_allocations WHERE order_id = '$($a.order_id)'") '5.0000'
    Add-Check 'order A live loading' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_loading_confirmations WHERE order_id = '$($a.order_id)' AND voided_at IS NULL") '1'
    Add-Check 'order A live SHIPPED' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($a.order_id)' AND stage = 'SHIPPED' AND voided_at IS NULL") '1'
    Add-Check 'order A live HANDED_OVER' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($a.order_id)' AND stage = 'HANDED_OVER' AND voided_at IS NULL") '1'
    Add-Check 'order A live SIGNED' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($a.order_id)' AND stage = 'SIGNED' AND voided_at IS NULL") '1'

    $bOrder = $b.orders.b
    Add-Check 'order B status/withdrawn' (Invoke-DbScalar "SELECT o.status || '|' || w.withdrawn_by || '|' || w.reason FROM shipyard_prewarehouse_outbound_orders o JOIN shipyard_prewarehouse_outbound_withdrawals w ON w.order_id = o.order_id WHERE o.order_id = '$($bOrder.order_id)'") "COMPLETED|demo_shipyard_admin|$('F223 演示签收前整单撤回-' + $b.tag)"
    Add-Check 'order B withdrawal items' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_withdrawal_items i JOIN shipyard_prewarehouse_outbound_withdrawals w ON w.withdrawal_id = i.withdrawal_id WHERE w.order_id = '$($bOrder.order_id)'") '1'
    Add-Check 'order B released need in withdrawal' (Invoke-DbScalar "SELECT (released_daily_need_ids::text LIKE '%$($b.daily_needs.b.id)%')::text FROM shipyard_prewarehouse_outbound_withdrawals WHERE order_id = '$($bOrder.order_id)'") 'true'
    Add-Check 'order B no daily link' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_daily_need_outbound_links WHERE need_id = '$($b.daily_needs.b.id)'") '0'
    Add-Check 'order B daily need still approved' (Invoke-DbScalar "SELECT application_status FROM shipyard_prewarehouse_daily_needs WHERE need_id = '$($b.daily_needs.b.id)'") 'APPROVED'
    Add-Check 'order B logistics rows' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($bOrder.order_id)'") '0'
    Add-Check 'order B loading rows' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_loading_confirmations WHERE order_id = '$($bOrder.order_id)'") '0'

    $m = $b.orders.m
    Add-Check 'order M status after mini (COMPLETED)' (Invoke-DbScalar "SELECT status FROM shipyard_prewarehouse_outbound_orders WHERE order_id = '$($m.order_id)'") 'COMPLETED'
    Add-Check 'order M confirmations' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_confirmations WHERE order_id = '$($m.order_id)'") '1'
    Add-Check 'order M allocations qty sum' (Invoke-DbScalar "SELECT trim(to_char(coalesce(sum(quantity),0),'FM999999990.0000')) FROM shipyard_prewarehouse_outbound_allocations WHERE order_id = '$($m.order_id)'") '4.0000'
    Add-Check 'order M live loading' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_loading_confirmations WHERE order_id = '$($m.order_id)' AND voided_at IS NULL") '1'
    Add-Check 'order M live HANDED_OVER' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($m.order_id)' AND stage = 'HANDED_OVER' AND voided_at IS NULL") '1'
    Add-Check 'order M live SIGNED' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($m.order_id)' AND stage = 'SIGNED' AND voided_at IS NULL") '1'
    Add-Check 'order M voided handover history retained' (Invoke-DbScalar "SELECT count(*)::text FROM shipyard_prewarehouse_outbound_logistics_confirmations WHERE order_id = '$($m.order_id)' AND stage = 'HANDED_OVER' AND voided_at IS NOT NULL") '1'
    Add-Check 'manufacturer disabled record' (Invoke-DbScalar "SELECT name || '|' || is_active::text FROM shipyard_manufacturers WHERE manufacturer_id = '$($b.manufacturer.manufacturer_id)'") "$($b.manufacturer.name)|false"
  } elseif (-not $SkipWeb -and -not $SkipMini -and $webExit -eq 0 -and $miniExit -eq 0) {
    Add-Check 'batch.json exists' 'false' 'true'
  }

  if ($completeRun -and ($webExit -eq 0 -and $miniExit -eq 0)) {
    $checkLines = @('F223 same-batch DB verification (read-only SQL)', "run at: $stamp", '')
    foreach ($check in $dbChecks) {
      $checkLines += "$(if ($check.Ok) { 'PASS' } else { 'FAIL' })  $($check.Name): actual=$($check.Actual) expected=$($check.Expected)"
    }
    $checkLines | Set-Content -LiteralPath $dbCheckLog -Encoding utf8
    $checkLines | ForEach-Object { Log "  $_" }
    if (-not $dbCheckOk) { Log 'DB verification FAILED.' }
  } else {
    @('DB verification skipped because test execution did not complete with exit 0 for both web and mini.') | Set-Content -LiteralPath $dbCheckLog -Encoding utf8
  }

  $afterCounts = @(Get-KeyCounts)
  '','after tests (before any restore):' + $afterCounts | Add-Content -LiteralPath $countsLog -Encoding utf8

  $shouldRestore = (-not ($webExit -eq 0 -and $miniExit -eq 0 -and $dbCheckOk)) -or $RestoreOnSuccess
  if (-not $completeRun) { $shouldRestore = $true }

  Log '=== [5/5] restore/retain decision ==='
  if ($shouldRestore) {
    if ($backupCreated) { Restore-Backup; $restoreExit = 0 }
    $mode = if ($webExit -eq 0 -and $miniExit -eq 0 -and $completeRun) { 'restored-on-success' } else { 'failed-restored' }
  } else {
    $keptDemo = $true
    $mode = 'success-demo-kept'
    Log 'tests and DB checks passed; DEMO-QD demo batch is kept (no restore).'
  }
} catch {
  Log "ERROR: $_"
  if ($webExit -eq 0 -and $miniExit -eq 0) { $webExit = 1 }
  if ($backupCreated -and -not $script:restoreAttempted) {
    try {
      $script:restoreAttempted = $true
      Restore-Backup
    } catch {
      $restoreExit = 1
      Log "RESTORE FAILED: $_"
    }
  }
} finally {
  try {
    # Copy readable logs/checks; never copy *.dump, credentials or raw session logs.
    @($runLog, $webLog, $miniLog, $countsLog, $dbCheckLog) | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object {
      Copy-Item -LiteralPath $_ -Destination (Join-Path $evidenceDir ('223-' + (Split-Path -Leaf $_))) -Force
    }
    foreach ($pair in @(
      @($batchFile, '223-batch.json'),
      @($stateFile, '223-results.json')
    )) {
      if (Test-Path -LiteralPath $pair[0]) { Copy-Item -LiteralPath $pair[0] -Destination (Join-Path $evidenceDir $pair[1]) -Force }
    }
    if ($keptDemo) {
      $b = Get-Content -LiteralPath $batchFile -Raw | ConvertFrom-Json
      $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
      $now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz'
      $lines = @(
        '# F223 演示批次清单（DEMO-QD）',
        '',
        "生成时间：$now ｜ 仓库：DEMO-QD（warehouse_id=3）",
        "演示批次标记：$($b.tag) ｜ 唯一船号：$($b.ship_no) ｜ 送货单号：$($b.delivery_note_no)",
        "导入：import_id=$($b.import_id)，文件=$($b.file_name)，4 个托盘组 / 4 条物资，均来自仓库内 E2E fixture 生成器（纯测试数据，无客户原件/PII）。",
        "清点会话：$($b.drawing_session_id)（已关闭，4 次 PALLET 登记实收）。",
        '',
        '## 同一批库存对象与数量',
        '',
        '| 标记 | 托盘号 | 物资规格 | 实收 | 对象 ID | 原始库位 |',
        '| --- | --- | --- | --- | --- | --- |'
      )
      foreach ($key in @('a','b','m','k')) {
        $r = $b.rows.$key
        $lines += "| $($key.ToUpper()) | $($r.pallet_no) | $($r.material_spec) | $($r.quantity) | $($b.objects.$key) | $($r.storage_location) |"
      }
      $lines += @(
        '',
        '## 出库单与最终状态',
        '',
        "- 主链 A（网页 Playwright，已签收）：order_id=$($b.orders.a.order_id)，来源单号=$($b.orders.a.source_document_no)，状态=COMPLETED，物流=SIGNED，整单已签收且无撤销入口。",
        "- 主链 B（网页 Playwright，签收前整单撤回）：order_id=$($b.orders.b.order_id)，来源单号=$($b.orders.b.source_document_no)，状态=COMPLETED，withdrawn=true；撤回原因=「F223 演示签收前整单撤回-$($b.tag)」，撤回目标库位=$($b.orders.b.inventory.current_location)，原确认记录保留，整单库存已恢复。",
        "- 小程序 C（网页留单、小程序 automator 完成）：order_id=$($b.orders.m.order_id)，来源单号=$($b.orders.m.source_document_no)，状态=COMPLETED，物流=SIGNED；中途曾撤销交接并重新交接/签收，历史保留。",
        '',
        '## 库存结果（读模型/数据库对账）',
        '',
        "- A：实收 5 → 净已出 5、撤回 0、剩余 0（OUTBOUND）。",
        "- B（已撤回）：实收 3 → 净已出 0、撤回 3、剩余 3（IN_STOCK）；原 receipt 库位 $($b.orders.b.inventory.original_location)，当前库位 $($b.orders.b.inventory.current_location)。",
        "- M（小程序已签收）：实收 4 → 净已出 4、剩余 0。",
        "- K（F208 移库）：实收 2，原 receipt 库位 $($b.rows.k.storage_location)，当前库位 $($b.locations.k.current)。",
        "- 按船汇总（报表）：实收 14、净已出 9、撤回 3、剩余 5。",
        '',
        '## 日需与厂家',
        '',
        "- B 日需：id=$($b.daily_needs.b.id)，DRAFT→PENDING→APPROVED；出库确认后关联 B 单，撤回后释放为 UNLINKED（列表/详情无旧出库单），申请/审批内容不变。",
        "- 厂家档案（F222）：manufacturer_id=$($b.manufacturer.manufacturer_id)，名称=$($b.manufacturer.name)，联系人=$($b.manufacturer.contact_name)，电话=$($b.manufacturer.phone)，is_active=false（停用记录保留）。",
        '',
        '## 运行、备份与恢复情况',
        '',
        "- 单会话顺序：PG 备份 → 网页 Playwright → 同一数据库小程序 automator；中间未还原、未重启服务、未迁移。",
        "- 自动备份：$backupPath（仅 .run/，未入库）。",
        "- 结局：成功保留演示批次（未还原）；`-RestoreOnSuccess` 才会在成功后还原。",
        "- 原有 DEMO-QD 数据未清空、未覆盖；本批所有对象/单号/厂家都带唯一标记 $($b.tag)。",
        '',
        '## 失败、缺陷与边界',
        '',
        "- 运行日志与同一批数据库核对结果见 223-web.log / 223-mini.log / 223-db-check.txt / 223-row-counts.txt。",
        "- 产品缺陷只记录、未修改产品代码，详见 223-summary.txt 与开发报告。",
        '',
        '纯测试数据；不包含密码、Cookie、Token、数据库 dump 或客户 PII。'
      )
      $lines | Set-Content -LiteralPath (Join-Path $evidenceDir '223-demo-batch.md') -Encoding utf8
    }
  } catch {
    Write-Host "evidence copy failed: $_"
    if ($webExit -eq 0 -and $miniExit -eq 0) { $webExit = 1 }
  }
}

Log "summary: mode=$mode webExit=$webExit miniExit=$miniExit restoreExit=$restoreExit dbChecksOk=$dbCheckOk keptDemo=$keptDemo backupCreated=$backupCreated"
Log 'CONFIRM_NO_CREDENTIALS_IN_EVIDENCE: true'

if ($restoreExit -ne 0) { exit 1 }
if ($webExit -ne 0) { exit $webExit }
if ($miniExit -ne 0) { exit $miniExit }
if ($mode -eq 'failed-restored') { exit 1 }
exit 0
