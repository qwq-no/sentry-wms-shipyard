# 前置仓在库与整对象移库契约（B207）

## 范围

- 在库读模型只来源于已实收的图号清点 receipt；`PALLET` 对象跨送货单聚合，`DRAWING`/`MANUAL` 对象按单笔送货单隔离。
- 移库按**库存对象整体**（整托、图号对象或人工对象，全部规格和全部剩余量）修改当前实际库位，不按规格/数量拆分。
- 移库不改实收 receipt、规格、数量、已出/剩余、`stock_status`、出库单或分配；原 receipt 的 `actual_storage_location` 永久保留。
- 移库流水只追加，不能更新/删除。最新一条流水决定该对象的当前有效库位。

## 当前库位读模型

### 无移库流水

与既有规则一致：

- `actual_storage_locations` 为所有实收 receipt 库位按字典序去重后的数组。
- `actual_storage_location` 仅当上述数组恰好一个值时为该值，否则为 `null`（多库位）。
- `actual_storage_location=` 筛选与 `q` 位置检索使用该当前库位数组；`location_missing` 仍按原语义。

### 有移库流水

- `actual_storage_locations` 固定为最新一条移库的 `to_location` 单值数组。
- `actual_storage_location` 同步为该值。
- 列表、详情、`in-stock-locations` 库位汇总以及 `actual_storage_location`/`q` 筛选均使用上述当前库位；移库前的旧库位不再挂该对象。
- 列表项和 `GET /api/shipyard/prewarehouse/in-stock-objects/<object_id>` 的 `object.storage_moves` 均返回升序完整移库历史（无则 `[]`）；详情与同一对象的列表项保持一致。
- 详情中的 `specifications[].receipts[].actual_storage_location` 仍是原始 receipt 库位，可用于回查；移库不会改这些字段。
- `GET /api/shipyard/prewarehouse/in-stock-locations` 的 `object_count`、`item_count`、`actual_quantity_total` 总计守恒，仅把该对象的库位归属切到当前库位。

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
