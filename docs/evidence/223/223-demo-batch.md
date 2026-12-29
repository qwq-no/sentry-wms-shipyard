# F223 演示批次清单（DEMO-QD）

生成时间：2026-12-29 14:06:17 +08:00 ｜ 仓库：DEMO-QD（warehouse_id=3）
演示批次标记：FC-1798524158492-1-G3NJA ｜ 唯一船号：H-FC-1798524158492-1-G3NJA ｜ 送货单号：DN-FC-1798524158492-1-G3NJA
导入：import_id=cc79bf87-330e-43d2-ba47-0c23478b4e87，文件=F223全链路演示-FC-1798524158492-1-G3NJA.xlsx，4 个托盘组 / 4 条物资，均来自仓库内 E2E fixture 生成器（纯测试数据，无客户原件/PII）。
清点会话：650ea1d1-a215-47fc-a6b8-8224ac2c3f0f（已关闭，4 次 PALLET 登记实收）。

## 同一批库存对象与数量

| 标记 | 托盘号 | 物资规格 | 实收 | 对象 ID | 原始库位 |
| --- | --- | --- | --- | --- | --- |
| A | P-A-FC-1798524158492-1-G3NJA | 规格-A-FC-1798524158492-1-G3NJA | 5 | pallet:3:61ecbeeea43e1a57753456914deb96d2 | LOC-A-FC-1798524158492-1-G3NJA |
| B | P-B-FC-1798524158492-1-G3NJA | 规格-B-FC-1798524158492-1-G3NJA | 3 | pallet:3:6f77eddb01467002dfd7a1906f43a7ce | LOC-B-FC-1798524158492-1-G3NJA |
| M | P-M-FC-1798524158492-1-G3NJA | 规格-M-FC-1798524158492-1-G3NJA | 4 | pallet:3:db8a99118349a25eb953c2753c174017 | LOC-M-FC-1798524158492-1-G3NJA |
| K | P-K-FC-1798524158492-1-G3NJA | 规格-K-FC-1798524158492-1-G3NJA | 2 | pallet:3:862ae8d8592f73518ed33bee244df825 | LOC-K-FC-1798524158492-1-G3NJA |

## 出库单与最终状态

- 主链 A（网页 Playwright，已签收）：order_id=7890f773-67c2-4ca3-a2b0-82fb348ea3f3，来源单号=FC-A-UI-FC-1798524158492-1-G3NJA，状态=COMPLETED，物流=SIGNED，整单已签收且无撤销入口。
- 主链 B（网页 Playwright，签收前整单撤回）：order_id=fabf8bc2-c966-4fd6-97aa-d35e066dbc45，来源单号=FC-B-FC-1798524158492-1-G3NJA，状态=COMPLETED，withdrawn=true；撤回原因=「F223 演示签收前整单撤回-FC-1798524158492-1-G3NJA」，撤回目标库位=LOC-B-RET-FC-1798524158492-1-G3NJA，原确认记录保留，整单库存已恢复。
- 小程序 C（网页留单、小程序 automator 完成）：order_id=598239fb-ea75-4b09-8f03-395036815193，来源单号=FC-M-FC-1798524158492-1-G3NJA，状态=COMPLETED，物流=SIGNED；中途曾撤销交接并重新交接/签收，历史保留。

## 库存结果（读模型/数据库对账）

- A：实收 5 → 净已出 5、撤回 0、剩余 0（OUTBOUND）。
- B（已撤回）：实收 3 → 净已出 0、撤回 3、剩余 3（IN_STOCK）；原 receipt 库位 LOC-B-FC-1798524158492-1-G3NJA，当前库位 LOC-B-RET-FC-1798524158492-1-G3NJA。
- M（小程序已签收）：实收 4 → 净已出 4、剩余 0。
- K（F208 移库）：实收 2，原 receipt 库位 LOC-K-FC-1798524158492-1-G3NJA，当前库位 LOC-K-NEW-FC-1798524158492-1-G3NJA。
- 按船汇总（报表）：实收 14、净已出 9、撤回 3、剩余 5。

## 日需与厂家

- B 日需：id=992d0be8-ed3f-47ac-94e9-76ea0fdd4619，DRAFT→PENDING→APPROVED；出库确认后关联 B 单，撤回后释放为 UNLINKED（列表/详情无旧出库单），申请/审批内容不变。
- 厂家档案（F222）：manufacturer_id=6905a4ae-95c4-4317-979a-4db382fb75ba，名称=F223演示厂家-FC-1798524158492-1-G3NJA，联系人=演示联系人乙，电话=13800000002，is_active=false（停用记录保留）。

## 运行、备份与恢复情况

- 单会话顺序：PG 备份 → 网页 Playwright → 同一数据库小程序 automator；中间未还原、未重启服务、未迁移。
- 自动备份：C:\Users\wang\IdeaProjects\sentry-wms-shipyard\.run\e2e-full-chain\223-sentry-backup-20261229-140234.dump（仅 .run/，未入库）。
- 结局：成功保留演示批次（未还原）；-RestoreOnSuccess 才会在成功后还原。
- 原有 DEMO-QD 数据未清空、未覆盖；本批所有对象/单号/厂家都带唯一标记 FC-1798524158492-1-G3NJA。

## 失败、缺陷与边界

- 运行日志与同一批数据库核对结果见 223-web.log / 223-mini.log / 223-db-check.txt / 223-row-counts.txt。
- 产品缺陷只记录、未修改产品代码，详见 223-summary.txt 与开发报告。

纯测试数据；不包含密码、Cookie、Token、数据库 dump 或客户 PII。
