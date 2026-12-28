# 前置仓只读报表概览契约（B219）

## 范围与原则

- 只读汇总接口，供管理端报表页消费；不新增表/迁移，不写审计，不改任何既有读模型、写流程或权限角色规则。
- 所有分区都限定由请求的 `warehouse_id` 决定同一仓库；接口不缓存，响应头 `Cache-Control: no-store`。
- 库存类数字直接复用现有在库读模型（B207/B212 移库/撤回后的当前库位、净已出、撤回数量），不另造口径；在库不一致时由读模型抛出错误，不静默造数。

## 时区与自然日

- 时区固定 `Asia/Shanghai`；`date` 为可选 `YYYY-MM-DD`，省略=服务器当前上海日期。
- 一个自然日的时间范围是 `[date 00:00:00, 次日 00:00:00)`（带时区比较，起点包含、次日零点不包含）。
- `date` 必须是严格八位零填充格式的合法公历日期（含闰年判断，如 `2024-02-29` 合法、`2025-02-29` 非法）；非法返回 422，`error=prewarehouse_report_invalid`，带 `field=date` 与 `message`。

## `GET /api/shipyard/prewarehouse/reports/overview`

### 权限与参数

- 权限：登录 + `warehouse_id` 仓访问（`check_warehouse_access`）。不新增角色限制，`VIEWER` 等所有能访问该仓的登录用户可读。
- 匿名 401；无仓权/跨仓 403（`Access denied for this warehouse`）。
- Query：
  - `warehouse_id` 必填正整数；缺失/非整数/≤0 返回 400，`error=prewarehouse_report_request_invalid`，带 `field=warehouse_id` 与 `message`。
  - `date` 可选，见上。
  - 未知 query 按现有风格忽略。

### 响应

```json
{
  "warehouse_id": 3,
  "date": "2026-12-28",
  "generated_at": "2026-12-28T23:59:59.123456+08:00",
  "today": {
    "inbound": {"receipt_count": 0, "object_count": 0, "actual_quantity_total": "0"},
    "counting": {"closed_session_count": 0, "event_count": 0},
    "outbound": {
      "confirmed_order_count": 0,
      "confirmed_quantity_total": "0",
      "withdrawn_quantity_total": "0",
      "net_quantity_total": "0"
    },
    "signed": {"signed_order_count": 0}
  },
  "stock_by_ship": [{
    "ship_no": "H-…",
    "object_count": 0,
    "actual_quantity_total": "0",
    "outbound_quantity_total": "0",
    "withdrawn_quantity_total": "0",
    "remaining_quantity_total": "0"
  }],
  "locations": [{
    "actual_storage_location": "…",
    "object_count": 0,
    "item_count": 0,
    "actual_quantity_total": "0"
  }],
  "inbound_exceptions": {
    "total": 0,
    "open_count": 0,
    "processed_count": 0,
    "by_type": {
      "NOT_ARRIVED": {"total": 0, "open_count": 0, "processed_count": 0},
      "SHORT": {"total": 0, "open_count": 0, "processed_count": 0},
      "OVER": {"total": 0, "open_count": 0, "processed_count": 0},
      "UNEXPECTED": {"total": 0, "open_count": 0, "processed_count": 0}
    }
  }
}
```

- 所有数量均为字符串形式的精确十进制（不四舍五入；零为 `"0"`）；计数为非负整数（`net_quantity_total` 可为负）。
- `generated_at` 是实际计算时刻的带时区 ISO8601 字符串。
- 空结果：`stock_by_ship=[]`、`locations=[]`、`inbound_exceptions` 四类均为 0、`today` 各计数/数量为 0。

### `today.inbound`（今日到货/实收）

- 数据源：`shipyard_prewarehouse_drawing_count_receipts` 关联 `drawing_count_events`（按 `event_id + session_id`）与 `drawing_count_sessions`（按 `session_id`），事件与会话同仓，且 `events.recorded_at` 落在当日范围。
- `receipt_count`：上述 receipt 行数（包含 `actual_quantity = 0` 的实收行）。
- `object_count`：仅取 `actual_quantity > 0` 的 receipt 行，按 B207 对象身份规则派生的库存对象去重数（`PALLET` 按仓+船号+托盘号跨送货单聚合；`DRAWING`/`MANUAL` 按仓+送货单号+船号+图号/物资名称隔离）。与在库读模型一致，零数量行不形成库存对象。
- `actual_quantity_total`：仅 `actual_quantity > 0` 行的 `actual_quantity` 合计；无则 `"0"`。

### `today.counting`（今日清点）

- `closed_session_count`：`drawing_count_sessions` 同仓、`status='CLOSED'` 且 `closed_at` 在当日范围的会话数（现存约束状态仅 `OPEN`/`CLOSED`，关闭态即 `CLOSED`）。
- `event_count`：`drawing_count_events` 同仓且 `recorded_at` 在当日范围的事件数。

### `today.outbound`（今日出库）

- `confirmed_order_count`：`outbound_confirmations` 同仓且 `created_at` 在当日范围的 distinct `order_id` 数。
- `confirmed_quantity_total`：上述确认单关联的全部 `outbound_allocations.quantity` 合计（按 `record_id + order_id + line_id + warehouse_id` 关联）。
- `withdrawn_quantity_total`：`outbound_withdrawals` 同仓且 `withdrawn_at` 在当日范围，其 `outbound_withdrawal_items.quantity` 合计。
- `net_quantity_total = confirmed_quantity_total − withdrawn_quantity_total`，可为 0 或负数；确认与撤回各自按当日时间独立统计，不强行跨日配对。历史跨日撤回会在撤回当日单独扣减。

### `today.signed`（今日签收）

- `outbound_logistics_confirmations` 同仓、`stage='SIGNED'`、`voided_at IS NULL` 且 `confirmed_at` 在当日范围的 distinct `order_id` 数；已作废（voided）的签收不计。

### `stock_by_ship`（按船库存，当前全量）

- 直接使用在库读模型 `_load_objects` 的对象结果，按 `ship_no` 分组（`None`/空按空串排序，输出原值）；按 `ship_no` 升序。
- 每个船号：`object_count` 为对象数；`actual_quantity_total`、`outbound_quantity_total`（净已出，已扣撤回）、`withdrawn_quantity_total`、`remaining_quantity_total` 分别为对象对应字段的合计，口径与在库列表完全一致。
- 不含无实收或零实收的“对象”；移库不改数量、撤回按读模型净额计入；空仓为 `[]`。

### `locations`（库位汇总，当前全量）

- 直接复用 `list_prewarehouse_in_stock_locations`（无筛选）结果中的 `locations` 数组；字段与既有在库库位汇总一致：`actual_storage_location`、`object_count`、`item_count`、`actual_quantity_total`。不新造库位级剩余（D-63）。

### `inbound_exceptions`（入库异常汇总，累计当前状态）

- 数据源：`shipyard_prewarehouse_inbound_exceptions` 同仓全量当前行，不按日期过滤。
- 顶层 `total`/`open_count`/`processed_count` 为全部异常行按状态（`OPEN`/`PROCESSED`）计数。
- `by_type` 固定四类 `NOT_ARRIVED`、`SHORT`、`OVER`、`UNEXPECTED`，各含 `total`、`open_count`、`processed_count`；不存在类型计 0。

### 快照与只读

- 单日内各分区使用单条 SQL 或单次现有快照读模型查询；全部读取发生在请求的同一只读数据库事务中，不提交、不加锁写、不写审计。
- 在库读模型内部的数量一致性校验异常向上抛出，不静默修正或造数。

## 错误码

| 错误码 | 状态 | 场景 |
| --- | --- | --- |
| `prewarehouse_report_request_invalid` | 400 | `warehouse_id` 缺失/非整数/≤0（带 `field=warehouse_id`） |
| `prewarehouse_report_invalid` | 422 | `date` 格式或日期非法（带 `field=date`） |

## 测试与实现位置

- 实现：`api/services/shipyard/prewarehouse_report_service.py`、`api/routes/shipyard/prewarehouse.py`、`api/services/shipyard/errors.py`。
- 测试：`api/tests/shipyard/test_prewarehouse_reports_overview.py`。
