# 前置仓整单撤回入库契约（B212）

## 范围与口径

- 仅用于**签收前**：`SIGNED` 为业务终点，存在 live `SIGNED` 时不能撤回、不能红冲；需要返库只能在签收前撤回。
- 按**整张出库单全部已确认出库量**撤回：不做部分数量、不按托盘/规格挑选。`PARTIAL`、`COMPLETED` 只要存在 allocation 都允许；当前 live 物流为 `NOT_LOADED`/`LOADED`/`SHIPPED`/`HANDED_OVER` 均允许；已作废的历史阶段/签收不算 live。
- 原出库单、行、确认、分配、装车、物流及其所有作废历史全部保留，不删除、不改写；撤回另追加撤回头、明细与审计。原始 receipts 的实收数量与原始库位永久保留。
- 移库规则见[前置仓在库契约](prewarehouse-in-stock.md)；本批不做旧票货退回、改库存实收、改原出库行/状态或签收后撤回。

## 接口

`POST /api/shipyard/prewarehouse/outbound-orders/<uuid:order_id>/withdraw`

权限：登录 + `shipyard-outbound` 页面权 + `SHIPYARD_MANAGER`/`OUTBOUND`（ADMIN 按现有管理规则放行）；按订单所属仓隔离。匿名 401；无页面/无写角色 403；未知订单、跨仓或无仓权统一 404 `prewarehouse_outbound_not_found`（不泄露订单是否存在）。

请求体只允许 `client_request_id`、`reason`、`targets`（未知字段 422）：

```json
{
  "client_request_id": "客户端幂等键",
  "reason": "签收前整单撤回",
  "targets": [
    {"object_id": "pallet:1:<32位hash>", "to_location": "A-01-02"}
  ]
}
```

| 字段 | 规则 |
| --- | --- |
| `client_request_id` | 必填字符串；trim 后 1..255，不含 NUL |
| `reason` | 必填字符串；trim 后 1..500，不含 NUL |
| `targets` | 可选数组；缺省/空表示全部走默认原库位。元素只能是对象 `{object_id, to_location}`，未知字段拒绝 |
| `targets[].object_id` | 必填 B207 规范库存对象键；必须属于本订单；不能重复；订单外对象 422 |
| `targets[].to_location` | 必填字符串；trim 后 1..255，不含 NUL |

## 目标库位规则

服务在订单行锁内读取该订单**全部** allocation（含多次确认、全部规格/数量），按 B207 规则派生对象键并分组；请求不能选择数量/规格/子集。

- `targets` 有该对象：使用该对象的 `to_location`（覆盖默认值）。
- 未给 `targets`：该对象所有 allocation 的 `source_locations`（确认时快照）合并去重后**恰好一个值**，默认回该值。
- 快照为空（含历史 `NULL`）或去重后超过一个值：必须显式给 target，否则 409 且带 `object_ids`；不得用 receipts 猜测或自行选库位。
- 同一对象的所有明细行写同一个目标库位。
- 确认时快照：`confirm_prewarehouse_outbound_line` 在同一事务内按 B207 当前实际库位规则记 `shipyard_prewarehouse_outbound_allocations.source_locations`（有移库/撤回等最新库位事件取该 `to_location`，否则取 receipts 原始库位去重集合；无则 `[]`）；历史 allocation 保持 `NULL`，不回填。

## 状态、错误与幂等

- 422：`error=prewarehouse_outbound_invalid`，带 `field`；body 非对象、字段缺失/非法、未知字段、重复/订单外 target 等。
- 409：`error=prewarehouse_outbound_conflict`，`reason` 为以下之一：
  - `SIGNED_IS_FINAL`：存在 live `SIGNED`（封口，无任何写入；优先于请求体校验）；
  - `ALREADY_WITHDRAWN`：该订单已撤回（不同幂等键的重复撤回）；
  - `NOTHING_TO_WITHDRAW`：没有任何 allocation（例如 PENDING/未确认出库）；
  - `WITHDRAWAL_LOCATION_REQUIRED`：部分对象缺少唯一来源库位，响应带 `object_ids`；
  - `IDEMPOTENCY_KEY_REUSED`：同仓同 `client_request_id` 已用于不同订单或不同归一化 payload。
- 同仓同 key、同订单、同归一化 payload（targets 顺序无关）重放返回 **200** 且为当前订单详情；首次成功返回 **201**。同 key 不同订单/原因/targets 返回 409 `IDEMPOTENCY_KEY_REUSED`。
- 不同 key 并发或重复由订单行锁串行：只有一个成功，其余 409 `ALREADY_WITHDRAWN`。
- 撤回头/明细/释放日需关联/审计及全部校验在同一事务；任一失败整体回滚。

## 撤回事务效果

1. 写 `shipyard_prewarehouse_outbound_withdrawals` 撤回头（每单一条、append-only）与 `shipyard_prewarehouse_outbound_withdrawal_items` 明细（每条原 allocation 一行、append-only）；明细复制 `quantity`、`source_locations` 并记录 `to_location`。原 allocation/确认/订单行/loading/logistics（含已作废）不 UPDATE、不 DELETE。
2. 写审计动作 `SHIPYARD_PREWAREHOUSE_OUTBOUND_WITHDRAWN`（常量在 `api/constants.py`）；明细含订单、撤回 ID、全部对象/规格/数量、来源库位、目标库位、释放日需、操作人、原因和幂等键。
3. 释放日需关联：按 `need_id` 升序把原关联写进 `released_daily_need_ids`，再删除 `shipyard_prewarehouse_daily_need_outbound_links` 对应行；不修改日需内容/状态/申请/审批历史。释放后 `APPROVED` 日需可再次建单；旧订单详情由撤回头还原展示 `daily_needs`/`daily_need_count`。

## 读模型

出库单列表项、详情以及各写入接口返回的订单详情新增：

- `withdrawn`（bool）、`withdrawn_at`、`withdrawn_by`、`withdraw_reason`（未撤回为 `null`）、`withdrawal`（未撤回为 `null`）。
- `withdrawal`：`withdrawal_id`、`client_request_id`、`withdrawn_by`、`withdrawn_at`、`reason`、`released_daily_need_ids`、`items[]`；每个 item 为 `item_id`、`allocation_id`、`object_id`、对象身份（`object_type`/`ship_no`/`pallet_no`/`drawing_no`/`item_name`/`delivery_note_no`）、`material_spec`、`quantity`、`source_locations`、`to_location`。
- `allocations[]` 新增 `source_locations`（快照数组；历史行可为 `null`）。
- 原 `status` 仍是原确认/物流的 `PENDING/PARTIAL/COMPLETED`；不新增订单状态枚举，客户端用 `withdrawn` 识别已撤回。`lines`、`confirmations`、`loading`、物流 live/history 字段值不变。
- 已撤回订单禁止后续写：确认出库、装车确认/撤销、发运/交接/签收确认/撤销在订单锁、存在性与仓权检查后固定 409 `ORDER_WITHDRAWN`，无审计/历史变化；标签照片上传不属物流推进，仍按既有规则允许且不删除照片。
- 在库读模型、库位事件/汇总、日需释放后的字段与汇总规则见[前置仓在库契约](prewarehouse-in-stock.md)和[日需契约](prewarehouse-daily-needs.md)。

## 持久化（迁移 133）

- `shipyard_prewarehouse_outbound_allocations.source_locations JSONB`：可空，非空时必须是字符串数组，元素 trim 后非空、≤255、去重。
- `shipyard_prewarehouse_outbound_withdrawals`：撤回头，含 `withdrawal_id`、`order_id`（唯一）、`warehouse_id`、`client_request_id`、`request_fingerprint`、`reason`、`withdrawn_by`、`withdrawn_at`、`released_daily_need_ids`；同仓复合 FK、`UNIQUE (warehouse_id, client_request_id)`、`(warehouse_id, withdrawn_at)` 索引、append-only 触发器。
- `shipyard_prewarehouse_outbound_withdrawal_items`：撤回/入库明细，含 `item_id`、`withdrawal_id`、`allocation_id`（唯一、FK）、`line_id`、`warehouse_id`、对象身份、`material_spec`、`quantity > 0`、`source_locations`、`to_location`、`created_at`；同仓复合 FK、append-only 触发器。
- 迁移可重复执行，全部新对象名唯一；不修改迁移 132 及之前内容。
