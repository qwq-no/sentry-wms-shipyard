# 前置仓在库、整对象移库、撤回入库与明细导出契约（B207 / B212 / B214 / B229）

## 范围

- 在库读模型只来源于已实收的图号清点 receipt；`PALLET` 对象跨送货单聚合，`DRAWING`/`MANUAL` 对象按单笔送货单隔离。
- 移库按**库存对象整体**（整托、图号对象或人工对象，全部规格和全部剩余量）修改当前实际库位，不按规格/数量拆分。
- 移库不改实收 receipt、规格、数量、已出/剩余、`stock_status`、出库单或分配；原 receipt 的 `actual_storage_location` 永久保留。
- 移库流水只追加，不能更新/删除。最新一条流水决定该对象的当前有效库位。
- B212 起，签收前整单撤回会按对象×规格记录 `withdrawn_quantity`，并从有效已出中扣减；撤回明细同样形成库位变更事件，但**不伪造移库流水**。撤回不改原 receipt 的实收数量或原始库位。

## 当前库位读模型

### 无库位变更事件（无移库且无撤回）

与既有规则一致：

- `actual_storage_locations` 为所有实收 receipt 库位按字典序去重后的数组。
- `actual_storage_location` 仅当上述数组恰好一个值时为该值，否则为 `null`（多库位）。
- `actual_storage_location=` 筛选与 `q` 位置检索使用该当前库位数组；`location_missing` 仍按原语义。

### 有库位变更事件（移库或撤回）

- 取该对象最新的库位变更事件：`shipyard_prewarehouse_stock_moves` 的 `to_location` 与撤回明细 `shipyard_prewarehouse_outbound_withdrawal_items.to_location` 按时间比较（移库 `moved_at`、撤回 `withdrawn_at`），同一时刻按确定性 ID 次序（`move_id` / `item_id`）。`actual_storage_locations` 固定为最新事件的 `to_location` 单值数组。
- `actual_storage_location` 同步为该值。
- 列表、详情、`in-stock-locations` 库位汇总以及 `actual_storage_location`/`q` 筛选均使用上述当前库位；移库/撤回前的旧库位不再挂该对象。
- 列表项和 `GET /api/shipyard/prewarehouse/in-stock-objects/<object_id>` 的 `object.storage_moves` 均返回升序完整移库历史（无则 `[]`）；详情与同一对象的列表项保持一致。
- 撤回历史通过列表项/详情的 `object.withdrawals` 升序返回（无则 `[]`），含 `item_id`、`withdrawal_id`、`order_id`、`material_spec`、`quantity`、`source_locations`、`to_location`、`withdrawn_by`、`withdrawn_at`、`reason`；`storage_moves` 仍只含真实移库。
- 详情中的 `specifications[].receipts[].actual_storage_location` 仍是原始 receipt 库位，可用于回查；移库不会改这些字段。
- `GET /api/shipyard/prewarehouse/in-stock-locations` 的 `object_count`、`item_count`、`actual_quantity_total` 总计守恒，仅把该对象的库位归属切到当前库位。

### B212 撤回后的数量读模型

- 每个对象×规格新增 `withdrawn_quantity`；对象新增 `withdrawn_quantity_total`。
- `outbound_quantity` / `outbound_quantity_total` 改为**当前有效已出净额** = 累计 allocations − 该对象×规格的撤回数量；`remaining_quantity = actual_quantity − inbound_returns − 有效已出`，`stock_status` 按净额/剩余重算。
- 校验：`0 ≤ withdrawn_quantity ≤ 累计 allocations`，且 `有效已出 + 入库退回 ≤ actual_quantity`；撤回后原 receipt 的 `actual_quantity` 与 `actual_storage_location` 不变，`actual_quantity_total` 实收合计不变。
- 已被全部撤回的对象恢复为可再次出库/移库；撤回后再次移库会按上述事件时间覆盖当前库位。

## 列表筛选扩展与 CSV 导出（B214，只读）

`GET /api/shipyard/prewarehouse/in-stock-objects` 与 `GET /api/shipyard/prewarehouse/in-stock-locations` 新增以下可选 query 参数，两者使用同一套对象级过滤：

| 参数 | 类型 | 规则 |
| --- | --- | --- |
| `ship_no` | 文本，可重复 | trim 后与船号列大小写不敏感**完全相等**（精确匹配，不再子串包含）；单值最多 255 字符 |
| `pallet_no` | 文本，可重复 | 仅 `PALLET` 对象的托盘号列；精确匹配；最多 128 字符 |
| `drawing_no` | 文本，可重复 | 仅 `DRAWING` 对象的图号列；精确匹配；最多 255 字符 |
| `item_name` | 文本，可重复 | 仅 `MANUAL` 对象的物资名称列；精确匹配；最多 500 字符 |
| `material_spec` | 文本，可重复 | 对象任一规格的 `material_spec` 列；精确匹配；最多 500 字符 |
| `object_type` | 枚举，可重复 | `PALLET` / `DRAWING` / `MANUAL` |
| `stock_status` | 枚举，可重复 | `IN_STOCK` / `PARTIAL_OUT` / `OUTBOUND`（对象当前状态） |

- 文本去首尾空白，空值忽略；同一参数多个值为 OR，不同参数之间为 AND；大小写不敏感按原值比较（例如 `H14` 不误命中 `H1405`，但 `h14` 命中 `H14`）。枚举非法值或文本超长返回 `422`，错误壳 `error=prewarehouse_in_stock_invalid` 并带 `field`（参数名）。
- 这是对应字段的定向精确筛选，不会匹配 `q` 的全字段范围（例如 `drawing_no` 不匹配托盘来源行里的图号字段）。`material_spec` 只决定对象是否命中；对象响应和导出仍返回该对象的全部规格。
- 既有 `q`（保留 API 兼容，仍为原全字段子串检索，不再作为主筛选）、`actual_storage_location`（可重复）、`location_missing`、`delivery_note_no`（可重复）、`import_id`（可重复）、`has_pallet`、`limit`、`offset` 与仓库权限语义保持不变；未知 query 继续忽略。
- 过滤在服务端、分页/汇总之前执行；`in-stock-objects` 的 `total` 为过滤后对象数，`in-stock-locations` 用相同过滤后的对象集合计算库位汇总。

### `GET /api/shipyard/prewarehouse/in-stock-objects/filter-options?warehouse_id=<id>`（B229，只读）

- 权限/仓库隔离同在库列表：登录 + `inbound` 页权（ADMIN 放行）+ 当前仓访问；匿名 401、无页/无仓权 403、跨仓 403；`warehouse_id` 缺失/非整数 400。只读，不写库、不写审计；未知 query 忽略。
- 成功 200，固定形状（字段齐全）：

```json
{
  "warehouse_id": 1,
  "ship_no": ["H-STK"],
  "pallet_no": ["P-STK-1", "P-STK-2"],
  "drawing_no": ["D-NOP"],
  "item_name": ["人工物"],
  "material_spec": ["规格乙", "规格甲"],
  "object_type": ["DRAWING", "MANUAL", "PALLET"],
  "stock_status": ["IN_STOCK", "OUTBOUND", "PARTIAL_OUT"],
  "delivery_note_no": ["DN-STK-1"],
  "import_id": ["<uuid>"],
  "actual_storage_location": ["LOC-A", "LOC-B"]
}
```

- 值取自当前仓库在库读模型（同一 `_load_objects` 读模型，一次取数）：文本/规格/送货单/导入 ID/库位（含移库/撤回后的当前有效库位）去重、trim、丢弃空值、按字典序稳定排序；`material_spec` 为所有对象全部规格的值；`delivery_note_no`/`import_id` 按对象聚合去重；`actual_storage_location` 只返回当前有效库位（移库/撤回后旧库位不再返回）。
- `object_type` 固定返回 `DRAWING/MANUAL/PALLET` 三枚举（字典序）；`stock_status` 固定返回 `IN_STOCK/OUTBOUND/PARTIAL_OUT` 三枚举（字典序）。空仓时动态值数组均为 `[]`，固定枚举仍返回三值。
- 列表 `GET /in-stock-objects`、库位汇总 `GET /in-stock-locations`、导出 `GET /in-stock-objects/export` 使用同一套精确多值筛选（同参数 OR、不同参数 AND）；汇总/导出口径与列表一致，导出忽略 `limit/offset`。

### `GET /api/shipyard/prewarehouse/in-stock-objects/export`

- 只读导出，不写库、不写审计。权限与仓库隔离与在库列表相同：登录 + `inbound` 页面权（ADMIN 放行），匿名 401、无页面 403、跨仓/无仓权沿用现有 403/404；静态路径先于 `<object_id>` 注册。
- 接受与列表相同的过滤参数（含 `q`、库位、`location_missing`、`delivery_note_no`、`import_id`、`has_pallet` 及上述新参数），**忽略 `limit`/`offset`**，不分页，返回全部匹配行；过滤参数非法同样 422；无匹配返回仅表头 CSV、HTTP 200。
- 响应 `Content-Type: text/csv; charset=utf-8`，UTF-8 带 BOM；按 RFC 4180 引号转义逗号/引号/换行，记录以 CRLF 结束。`Content-Disposition: attachment; filename="prewarehouse-in-stock-YYYYMMDD-HHmmss.csv"`（时间戳为 UTC），`Cache-Control: no-store`。
- **一行 = 一个库存对象 × 一个物资规格**：对象有几个规格就有几行；对象顺序沿用列表排序，规格顺序沿用列表 `specifications` 顺序。固定中文表头及顺序：
  `仓库ID,对象ID,对象类型,船号,托盘号,图号,物资名称,物资规格,实收数量,已出数量,撤回数量,剩余数量,库存状态,当前库位,原始实收库位,送货单号,导入ID`
- 数值直接使用读模型精确十进制文本（不四舍五入；零已出为 `0`，非零为四位小数文本）；空规格/空字段输出空字符串。
- `已出数量` 为净已出（已扣撤回）；`撤回数量`、`实收数量`、`剩余数量`、`库存状态` 取该对象×规格的当前读模型值。
- `当前库位` = 对象 `actual_storage_locations`（移库/撤回后的最新库位），多个用 `、` 连接；`原始实收库位` = 该对象 receipts 的 `actual_storage_location` 去重后按字典序用 `、` 连接（保留原始事实）。
- `托盘号`/`图号`/`物资名称` 仅按对象类型输出，不适用为空；`送货单号` = 对象 `delivery_note_nos` 去重后用 `、` 连接；`导入ID` = 对象 `import_ids` 用 `、` 连接。导出不改变列表/详情/日需读模型字段。

## 新增接口

### `POST /api/shipyard/prewarehouse/in-stock-objects/<string:object_id>/moves`

权限：登录 + `inbound` 页面权 + `SHIPYARD_MANAGER`/`RECEIVER`（ADMIN 按现有管理角色规则放行）。按对象所属仓隔离；匿名、无页面、无写角色或跨仓不能写入。

请求体（JSON 对象，未知字段拒绝）：

```json
{
  "to_location": "A-01-02",
  "note": "可选说明"
}
```

| 字段 | 规则 |
| --- | --- |
| `to_location` | 必填字符串；去首尾空白后非空，最多 255 字符，不含 NUL；不强制已存在的库位主数据 |
| `note` | 可选字符串或 `null`；去空白后最多 500 字符，空白归一为 `""`，不含 NUL |

成功 `201`：

```json
{
  "move": {
    "move_id": "UUID",
    "object_id": "pallet:1:<32位hash>",
    "warehouse_id": 1,
    "from_locations": ["LOC-A", "LOC-B"],
    "to_location": "LOC-NEW",
    "note": "可选说明",
    "moved_by": "登录用户名",
    "moved_at": "数据库时钟 ISO-8601 时间"
  },
  "object": {
    "object": {
      "...": "同 GET 详情，含 actual_storage_locations 与 storage_moves"
    },
    "specifications": [],
    "items": [],
    "sources": []
  }
}
```

- `from_locations` 是移库前当前有效库位的字典序去重数组；无库位时为 `[]`。
- 目标与原当前库位完全相同且当前唯一时 `409 SAME_LOCATION`，不追加流水。
- 对象已无剩余库存（`remaining_quantity_total <= 0`）时 `409 NO_REMAINING_STOCK`，不产生空流水。
- 不存在、格式非法、跨仓或不属于调用者仓库范围时，统一 `404`（`error=prewarehouse_stock_move_not_found`），不泄露对象是否存在。
- 请求体非法时 `422`（`error=prewarehouse_stock_move_invalid`）。
- 同一对象的并发移库由事务级对象锁串行；同目标并发仅一次成功、仅一条流水。流水与审计在同一事务，任一失败整体回滚。
- 审计动作：`SHIPYARD_PREWAREHOUSE_STOCK_MOVED`；明细含对象、前后库位、备注和操作人。

## 持久化

迁移 `132_shipyard_prewarehouse_stock_moves.sql` 新增 `shipyard_prewarehouse_stock_moves`：

- `move_id` UUID 主键、`warehouse_id`、规范 `object_id`、`from_locations` JSONB 数组、`to_location`、`note`、`moved_by`、`moved_at`。
- 约束校验同仓对象 ID、非空/长度/去空白规则；`warehouse_id` 外键指向 `warehouses`。
- 索引支持按仓/对象/时间升序读取历史及按仓/时间倒序运维查询；触发器拒绝 UPDATE/DELETE。
- 迁移可重复执行，不修改既有 receipt、出库或库存表。

迁移 `133_shipyard_prewarehouse_outbound_withdrawals.sql` 新增：

- `shipyard_prewarehouse_outbound_allocations.source_locations JSONB`：出库确认时该对象当前有效库位快照；历史行可为 `NULL`，读取/撤回不得用 receipts 反猜。
- `shipyard_prewarehouse_outbound_withdrawals` 撤回头（每单一条、append-only）与 `shipyard_prewarehouse_outbound_withdrawal_items` 撤回/入库明细（每条原 allocation 一行、append-only）。撤回只追加新记录并释放日需关联，不改原出库、确认、分配、装车或物流历史；详见[前置仓整单撤回入库契约](prewarehouse-outbound-withdraw.md)。
