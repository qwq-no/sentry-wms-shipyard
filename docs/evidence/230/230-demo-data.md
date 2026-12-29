# B230 DEMO-QD 真实感演示数据集清单

- 状态：脚本已在 `sentry_test` 完成多次 `--confirm-demo` 验证（exit 0，全量自检通过）；**`sentry` 只执行了 `--dry-run`，未写入**。正式重建 `sentry` 的 `DEMO-QD` 由计划在备份后执行。
- 脚本：`api/scripts/seed_prewarehouse_demo.py`（唯一改动的业务路径；另加本证据目录）。
- 目标仓库：`warehouse_id=3`、`warehouse_code=DEMO-QD`、`warehouse_name=启东前置仓`、地址（合成）`江苏省南通市启东市吕四港镇海工大道18号`。
- 命令（容器内）：

```sh
# 只读预检/计划（不写）
docker exec sentry-api sh -c 'export DATABASE_URL="${DATABASE_URL%/*}/sentry"; python scripts/seed_prewarehouse_demo.py --dry-run'
# 计划备份 sentry 后执行正式重建（替换本仓演示数据）
docker exec sentry-api sh -c 'export DATABASE_URL="${DATABASE_URL%/*}/sentry"; python scripts/seed_prewarehouse_demo.py --confirm-demo --manifest-out .run/230-manifest-sentry.json'
```

数据集内容全部由脚本在内存中合成 xlsx（交货明细、日需表、出库需求），再走公开 API 落库；没有读取/复制客户原始文件，不含真实客户 PII。公司、联系人、配送员为虚构姓名，电话使用 1390000xxxx 演示号段或 0513/025/0512-xxxxxxx 合成座机号。

## 0. 重建/清理策略与幂等性

- `--confirm-demo` 在**一个数据库事务**内执行：先按 `warehouse_id=3` 清理 `shipyard_prewarehouse_*` 全部 47 张表的本仓演示数据，再经公开 API 重建同一套数据；任何步骤失败（含自检）整体回滚。
- 32 张带 `warehouse_id` 的表直接按 `warehouse_id=3` 删除；15 张无 `warehouse_id` 的子表（count_lines/count_records、日需 applications/application_assignments/assignments/history、drawing_count_lines/receipt_sources/receipts/records、items、outbound_import_rows、outbound_ocr_attempts/draft_rows、pool_lines）按外键父链限定到演示仓后删除。
- `stock_moves`、`outbound_withdrawals`、`outbound_withdrawal_items` 的 append-only 触发器仅在该清理事务内临时 `DISABLE TRIGGER`，删除后立即 `ENABLE TRIGGER`；失败回滚（含触发器状态）。
- 另外只删除全局 `shipyard_manufacturers` 中含旧合成批标记 `FC-1798524158492-1-G3NJA` 的旧演示厂家行（sentry 当前 1 条 `F223演示厂家-FC-...`，旧票货 project_bindings 未引用它）。其他厂家、其他仓、旧票货、用户/角色、`audit_log` 全部保留（历史审计可选择保留，旧审计文本不在业务可见字段内）。
- 幂等验证（sentry_test）：run1 首次构建 47 张表共 272 行；run2 再跑同样 exit 0，清理 272 行后重建，47 张表行数逐表与 run1 完全一致（无叠加）；最终 run4 仍为 272 行。详见 `230-idempotency.txt`。

## 1. 数量总览（最终 sentry_test 验证结果）

| 项目 | 数量/数值 |
| --- | --- |
| 厂家档案（全局） | 4：3 启用 + 1 停用 |
| 配送资源 / 配送员 | 3 / 3 |
| 交货明细导入批次 | 3（接收行 19） |
| 清点会话 | 3（全部 CLOSED） |
| 到货托盘 | 15 个托盘号；其中 14 个形成托盘对象，1 个（E19FE261504）未到货 |
| 无托盘货池对象 | 1（图号 E19-261506-1 法兰） |
| 在库对象 | 15（14 托盘 + 1 货池），17 个对象×规格 |
| 清单预期 / 实收合计 | 96 / 91 |
| 净已出 / 撤回 / 剩余合计 | 62 / 6 / 29（91 = 62 + 29；另撤回 6 已恢复） |
| 入库异常（OPEN） | 3：SHORT 1、OVER 1、NOT_ARRIVED 1 |
| 日需 | 13：DRAFT 3、PENDING 2、APPROVED 6、REJECTED 2 |
| 出库单 | 8：DAILY_DELIVERY 5、PICKUP 3 |
| 出库导入批次 | 4：CONFIRMED 3、PARSED 1（待确认预览） |
| 移库历史 | 1 |
| 首页报表 | 3 个船号汇总、库位有数据、异常 3 条 OPEN |
| 在库导出 CSV | 表头 + 17 个对象×规格行（带 BOM） |

## 2. 厂家档案、配送资源/人员

厂家（全局 `shipyard_manufacturers`，无 warehouse_id）：

| 名称 | 联系人（合成） | 电话（合成） | 启停 | manufacturer_id |
| --- | --- | --- | --- | --- |
| 南通海通管件有限公司 | 张卫东 | 0513-83880001 | 启用 | 294e64c9-5697-4cec-b2be-f3ff3770fe4e |
| 江苏远洋舾装设备有限公司 | 王建华 | 0513-83880002 | 启用 | 129744f6-6dbd-4ef3-8a2d-26f85668d619 |
| 南京恒泰船舶配套有限公司 | 刘志强 | 025-58001123 | 启用 | f0bc7db0-7436-4ae0-90f0-512461ca9c9e |
| 苏州江南起重配件厂 | 赵敏 | 0512-66182233 | **停用** | cf87313e-bf7f-46d2-bddb-40e9cd1b3903 |

- 默认厂家列表（不含停用）返回前 3 个启用厂家；`include_inactive=true` 返回 4 个。
- 配送资源（仓库 3）：`5T叉车`、`2T牵引车`、`3T叉车`。
- 配送员（仓库 3）：`陈海峰`、`李卫东`、`周建平`。
- 日需导入资源列使用上述启用名称精确匹配（12 行带资源、1 行空白供人工分配）。

## 3. 交货明细导入、实收、库存与移库

### 3.1 交货明细导入（`POST /prewarehouse/imports`）

| 送货单号 | 文件名 | 行数 | import_id |
| --- | --- | --- | --- |
| SH-20261222-01 | H1405船交货明细-20261222.xlsx | 6 | b2403337-7802-49d6-84ef-5c18798e412c |
| SH-20261223-02 | H1615船交货明细-20261223.xlsx | 6 | ed85a7bd-217c-49ff-b683-21197c448581 |
| SH-20261224-03 | H2615船交货明细-20261224.xlsx | 7 | 6ae2fe9d-c25e-4daa-9629-05e10e9f9e41 |

清点会话（按送货单开/登记/关闭）：SH-20261222-01 `6eebc9c6-8806-4f30-8e2c-7b0c848a8292`、SH-20261223-02 `9297c540-7656-4963-80b2-bff5006a9e93`、SH-20261224-03 `9264d687-9548-4d03-b054-07a791464204`。

### 3.2 托盘/规格与库存结果

| 船号 | 托盘号/图号 | 规格 | 实收 | 净已出 | 撤回 | 剩余 | 当前库位 |
| --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| H1405 | D20FP140142 | 管支架 | 6 | 6 | 0 | 0 | D20-A01 |
| H1405 | D20FP140142 | 管托座 | 4 | 4 | 0 | 0 | D20-A02 |
| H1405 | D20FP140143 | 铁舾件 | 6 | 0 | 0 | 6 | D20-A03 |
| H1405 | D20FP140144 | 管支架 | 5 | 5 | 0 | 0 | D20-A04 |
| H1405 | D20FP140145 | 梯子扶手 | 4 | 4 | 0 | 0 | D20-A05（移库后） |
| H1405 | D20FP140146 | 管支架 | 4 | 0 | 0 | 4 | D20-A06 |
| H1615 | 124FE110121 | 铁舾件 | 8 | 8 | 0 | 0 | 124-A01 |
| H1615 | 124FE110121 | 栏杆立柱 | 6 | 6 | 0 | 0 | 124-A02 |
| H1615 | 124FE110122 | 管支架 | 6 | 0 | 0 | 6 | 124-A03 |
| H1615 | 124FE110123 | 格栅板 | 6 | 0 | 6 | 6 | 124-B01 |
| H1615 | 125FE110131 | 铁舾件 | 4 | 2 | 0 | 2 | 125-A01 |
| H1615 | 126FE110141 | 铁舾件 | 5 | 5 | 0 | 0 | 126-A01 |
| H2615 | E18FP261501 | 管支架 | 7 | 7 | 0 | 0 | E18-A01 |
| H2615 | E18FP261502 | 铁舾件 | 6 | 6 | 0 | 0 | E18-A02 |
| H2615 | E18FE261503 | 梯子扶手 | 5 | 5 | 0 | 0 | E18-B01 |
| H2615 | E19FE261505 | 格栅板 | 4 | 4 | 0 | 0 | E19-B02 |
| H2615 | 图号 E19-261506-1（货池） | 法兰 | 5 | 0 | 0 | 5 | E19-C01 |

- 未到货：H2615 / E19FE261504 / 格栅板（清单 4，实收 0）——不形成在库对象。
- 在库状态：IN_STOCK 5 个对象（D20FP140143、D20FP140146、124FE110122、124FE110123、货池）、PARTIAL_OUT 1 个（125FE110131）、OUTBOUND 9 个。
- 到货列/供应商列覆盖：供应商分别为南通海通管件有限公司、江苏远洋舾装设备有限公司、南京恒泰船舶配套有限公司；单位含件/套/张；重量含小数；有 PO 号/PO 行号/改单号/备注样例。

### 3.3 入库异常（全部 OPEN，可继续演示处理）

| 类型 | 送货单号 | 托盘/规格 | 清单 | 实收 | 差异 |
| --- | --- | --- | ---: | ---: | ---: |
| SHORT | SH-20261222-01 | D20FP140143 / 铁舾件 | 8 | 6 | -2 |
| OVER | SH-20261223-02 | 124FE110123 / 格栅板 | 5 | 6 | +1 |
| NOT_ARRIVED | SH-20261224-03 | E19FE261504 / 格栅板 | 4 | 0 | -4 |

- 短收异常详情可回查来源引用（含对应导入 import_id）。
- 货池列表：1 个货池（H2615、物资名称 法兰、规格 法兰、来源行 2、清单合计 5）。

### 3.4 移库

- 对象：D20FP140145（object_id `pallet:3:ab18aa93e4e8d0c4f6d4579cba0fdb4e`）。
- 移库：`D20-B01` → `D20-A05`，操作人 `demo_shipyard_manager`，备注“管电托盘集中至A区，便于早班配送”，move_id `37ab1dbc-45e8-440a-b0ff-3678048c0fe0`。
- 结果：当前库位为 `D20-A05`；原 receipt 库位 `D20-B01` 保留在 `storage_moves.from_locations` 历史；移库后筛选/选项旧库位 `D20-B01` 不再出现在当前库位选项、新库位 `D20-A05` 出现。

## 4. 日需表导入与状态

- 文件：`船厂日需表-20261229.xlsx`；可见 sheet `管电`（6 行）/`铁舾`（7 行），隐藏 `Sheet1`（2 行）默认不导入。
- 导入响应：`sheets_processed=["管电","铁舾"]`、`rows_read=13`、`merged_rows=13`、`created=13`、`assignments_updated=12`、`warnings=[]`。
- 隐藏 Sheet1 的 D20FP140199 / 124FE110199 均未出现在日需列表（13 条）。
- 联系人/电话/需求时间为空的行：D20FP140142（DRAFT，联系人/电话/需求时间空）；配送资源为空的行：D20FP140144（DRAFT，待人工选择资源后提交）；E19FE261504 为“未到 南京恒泰”的 DRAFT。

| 船号 | 托盘号 | 状态 | need_id | 说明 |
| --- | --- | --- | --- | --- |
| H1405 | D20FP140142 | DRAFT | abb2def5-985e-4fa6-a30e-b5a7b3070df5 | 联系人/电话/需求时间空白，资源 2T牵引车/李卫东 |
| H1405 | D20FP140143 | REJECTED | 85df2418-715b-4a59-a367-af899c6b60db | 驳回原因“联系人及联系电话为空，请补齐后重新提交”；驳回后已补联系人，状态仍 REJECTED 可重申 |
| H1405 | D20FP140144 | DRAFT | 942d382f-bdd9-46d9-b86c-e5c12be15bfb | 资源空白，待人工分配 |
| H1405 | D20FP140145 | APPROVED | e847cc18-3ea9-4a1e-8e01-dfbf37404d22 | 关联 daily_signed（已签收） |
| H1405 | D20FP140146 | APPROVED | de6b511f-cd1f-40e2-8feb-cde26bbde3ba | 未关联，现场可新建日需出库单 |
| H1615 | 124FE110121 | APPROVED | e937f105-a2ce-485b-881a-31ea2d7285be | 关联 daily_loaded（已装车待发运） |
| H1615 | 124FE110122 | PENDING | 8a59e80d-36ec-4d98-9f2e-9e6995274eff | 待审批 |
| H1615 | 124FE110123 | APPROVED | c5323bf6-aee9-41de-b0d1-731960ed7116 | 原关联 daily_withdrawn；撤回后释放，当前未关联 |
| H1615 | 125FE110131 | PENDING | ae96db87-8491-461a-a7fe-fb123649cdd2 | 待审批 |
| H2615 | E18FP261501 | REJECTED | 7f1c6601-11d5-4eef-ac7d-6aff8eb97794 | 驳回原因“需求时间与当前配送班次冲突，请调整为12月30日上午后重新提交” |
| H2615 | E18FP261502 | APPROVED | e79bb6c4-29c3-4214-ac13-8821da04d360 | 关联 daily_shipped（待交接） |
| H2615 | E18FE261503 | APPROVED | 99f70115-5fd0-4613-85c3-42d6ba6bd5de | 关联 daily_handed（待签收） |
| H2615 | E19FE261504 | DRAFT | de02afc5-fa82-43e1-8f05-154fa5ec0b44 | 未到货“未到 南京恒泰” |

- 日需汇总（`GET /daily-needs/summary`）：`total=13`；四态 `DRAFT=3,PENDING=2,APPROVED=6,REJECTED=2`；`approved_outbound_progress={UNLINKED:2,PENDING:0,PARTIAL:0,COMPLETED_NOT_LOADED:0,COMPLETED_LOADED:1,COMPLETED_SHIPPED:1,COMPLETED_HANDED_OVER:1,COMPLETED_SIGNED:1}`。
- 历史：13 条均有 CREATED；已提交/驳回/批准的有 SUBMITTED/REJECTED/APPROVED；导入行历史 changes.source=`import`。

## 5. 出库单与出库导入

### 5.1 出库单 8 张

| 键 | 来源单号 | order_id | 来源 | 状态 | 物流 | 关联日需 | 说明 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| daily_signed | QD-CK-20261229-01 | 164eab3b-41d4-43ca-9448-7abb82c7e143 | DAILY_DELIVERY | COMPLETED | SIGNED | e847cc18-3ea9-4a1e-8e01-dfbf37404d22 | 已签收完成 |
| daily_loaded | QD-CK-20261229-02 | b0bec574-0cc7-4a1d-8347-50d3f18cbb8c | DAILY_DELIVERY | COMPLETED | LOADED | e937f105-a2ce-485b-881a-31ea2d7285be | 待发运；整托 14（铁舾件 8 + 栏杆立柱 6） |
| daily_shipped | QD-CK-20261229-03 | 1db0be81-1319-4cb8-ae63-e6636a1e3b2e | DAILY_DELIVERY | COMPLETED | SHIPPED | e79bb6c4-29c3-4214-ac13-8821da04d360 | 待交接 |
| daily_handed | QD-CK-20261229-04 | 6e8dfbf3-03f3-4c42-ab62-935cfb564781 | DAILY_DELIVERY | COMPLETED | HANDED_OVER | 99f70115-5fd0-4613-85c3-42d6ba6bd5de | 待签收 |
| daily_withdrawn | QD-CK-20261229-05 | 003c7da9-1149-4454-abbc-fd9d43563045 | DAILY_DELIVERY | COMPLETED | LOADED | c5323bf6-aee9-41de-b0d1-731960ed7116（已释放） | 签收前整单撤回；库存恢复，日需释放 |
| pickup_signed | QD-TH-20261226-01 | 42ba8304-da74-44ba-a7b0-6973b612a992 | PICKUP | COMPLETED | SIGNED | — | 文件导入确认生成；整托 3 行 |
| pickup_loaded | QD-TH-20261227-02 | bf6736db-70f2-46b5-b447-0fa67dbbe87b | PICKUP | COMPLETED | NOT_LOADED | — | 已出库确认、待装车 |
| pickup_shipped | QD-TH-20261227-04 | 041e1a02-fc83-4174-a9a7-9f9ba951b037 | PICKUP | COMPLETED | SHIPPED | — | 零星提货 2 件；待交接 |

- 状态/物流分布：已签收 SIGNED 2；NOT_LOADED（待装车）1；LOADED（待发运）1（另撤回单保留 LOADED 物流历史）；SHIPPED（待交接）2；HANDED_OVER（待签收）1；撤回 1。
- 撤回单：`withdrawn=true`，`withdrawal.released_daily_need_ids=[c5323bf6-aee9-41de-b0d1-731960ed7116]`；124FE110123 格栅板 6 从净已出 6 恢复为净已出 0、剩余 6；撤回后日需仍 APPROVED 且 `outbound_order_id` 为空。
- 出库确认/装车/发运/交接/签收/撤回历史均由公开 API 写入；确认照片使用 1×1 合成 PNG（无客户照片）。

### 5.2 出库导入批次（`/prewarehouse/outbound-imports`）

| 文件名 | 来源单号 | 状态 | import_id |
| --- | --- | --- | --- |
| 出库需求-20261226-01.xlsx | QD-TH-20261226-01 | CONFIRMED | 28ed91c8-8a77-46cd-aa30-46237e88ff5f |
| 出库需求-20261227-02.xlsx | QD-TH-20261227-02 | CONFIRMED | 9102af45-a0be-4a00-9072-db0fa7cc8aae |
| 出库需求-20261227-04.xlsx | QD-TH-20261227-04 | CONFIRMED | 2c4bc366-f87e-4517-a626-b8f788d42559 |
| 出库需求-20261228-03.xlsx | QD-TH-20261228-03 | PARSED（待确认，2 行，可确认） | f0ca1755-5256-4474-9c99-2e18767ea8ce |

- 待确认预览 2 行：D20FP140143 铁舾件 6、124FE110122 管支架 6（未确认，不影响库存）。
- **口径说明（D-85）**：现有 `outbound-imports` 确认生成的订单固定 `origin_type=PICKUP`，不能关联 `daily_need_ids`；`DAILY_DELIVERY` 只能在 `POST /prewarehouse/outbound-orders` 建单时携带已批准 `daily_need_ids` 产生。B230 禁止改业务代码，因此 3 张 PICKUP 单走 xlsx 出库导入并确认生成（文件路径），5 张 DAILY_DELIVERY 单用既有建单 API（带 daily_need_ids + 整单 lines，一次请求建单，不逐行手工造），以保留真实日需关联、审批与撤回释放语义。若要求“全部出库单都走文件导入且支持 DAILY_DELIVERY 关联”，需要另立业务任务扩展导入确认（不在 B230 范围）。

## 6. 首页报表、筛选与导出

- 首页报表（`GET /prewarehouse/reports/overview?warehouse_id=3`）：`stock_by_ship` 3 个船号（H1405/H1615/H2615），剩余合计 29；库位汇总 17 个当前库位；`inbound_exceptions.total=3`、`open_count=3`。
- 在库 `filter-options`：`ship_no=[H1405,H1615,H2615]`；`object_type=[DRAWING,MANUAL,PALLET]`；`stock_status=[IN_STOCK,OUTBOUND,PARTIAL_OUT]`；当前库位 17 个（不含移库前 `D20-B01`，含移库后 `D20-A05`）；规格 7 个（管支架、管托座、铁舾件、梯子扶手、栏杆立柱、格栅板、法兰）。
- 在库精确筛选命中：`ship_no=H1405/H1615/H2615` 各 5；`pallet_no=D20FP140142` 1；`material_spec=管支架` 5；`object_type=PALLET` 14、`DRAWING` 1；`stock_status=IN_STOCK` 5、`PARTIAL_OUT` 1、`OUTBOUND` 9；`actual_storage_location=D20-A05` 1。
- 在库 CSV 导出：18 行（表头 + 17 个对象×规格行），带 BOM，非空。
- 日需 `filter-options`：四态固定顺序；`ship_no` 3 个；`pallet_no` 13 个。日需筛选命中：APPROVED 6、REJECTED 2、`ship_no=H1405` 5。
- 在库对象/规格/位置、日需、出库单、导入批次、厂家、资源/人员之间名称/数量/船号/托盘号一致。

## 7. 验证与幂等结果

- `sentry_test` 最终 `--confirm-demo` exit 0；脚本内置自检全部通过：其他仓/其他账号/非前置仓表/其他厂家不变；无旧合成标记（`FC-...`、`DEMO-QD-`、`演示`、`合成`、`测试`）残留；精确筛选/选项/导出/报表非空；库存守恒 91=62+29；撤回恢复库存与日需释放；移库历史/当前库位正确；隐藏 Sheet1 未导入。
- 幂等：run1→run2 47 表行数差异 0；run2 清理 272 行后重建 272 行；最终 run4 仍 272 行（详见 `230-idempotency.txt`）。
- 证据文件：`230-dry-run-sentry.json`（sentry 只读预检，显示现有 DEMO-QD 为“启东前置仓（演示）”、当前 7 条日需/6 张出库单/3 个交货导入等旧合成批；未写入）、`230-dry-run-sentry_test.json`、`230-sentry_test-manifest.json`（含全部 ID 与逐表行数）、`230-sentry_test-run.log`。
- 正式 `sentry` 重建待计划：先备份 `sentry`，再运行上面的 `--confirm-demo`；脚本会拒绝非 `sentry`/`sentry_test` 数据库与非 `demo` 环境，且目标必须是 `DEMO-QD`/warehouse_id=3。

## 8. 未做/依赖

- 不改业务服务/接口/迁移/schema/前端/小程序/用户/角色；不写旧票货；未复制客户原件或 PII；不推送。
- 默认选中 `DEMO-QD` 的前端修复由 F231 负责；本批只把仓库名称改为“启东前置仓”，演示账号 `warehouse_ids` 保持 `{1,3}`（不删除对其他仓的访问权）。
- 未在真实 `sentry` 上执行 `--confirm-demo`（按要求等待计划备份后执行）；`audit_log` 历史保留。
