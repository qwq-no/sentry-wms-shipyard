# 前置仓入库导入记录只读列表与原件下载契约（B217）

## 范围

- 数据来源：`shipyard_prewarehouse_imports`（由现有 `POST /api/shipyard/prewarehouse/imports` 写入）；本批只读，不改导入写入、清点、托盘组、在库等既有业务与数据。
- 不新增表/迁移，不回填，不删除/修改导入记录；不写审计日志。列表只返回元数据，原件字节仅在显式下载端点读取。
- 本节接口前缀均为 `/api/shipyard/prewarehouse`。

## 权限与隔离

- `GET /imports` 与 `GET /imports/<uuid:import_id>/file` 都要求登录 + `inbound` 页面权（ADMIN 按现有规则放行），不要求写角色；`VIEWER`/`RECEIVER` 等有 `inbound` 读权限的角色可用。
- 匿名 401；无 `inbound` 页面权 403。
- 列表按 `warehouse_id` 仓权隔离：无仓权/跨仓调用返回 403（沿用 `check_warehouse_access`）。
- 原件下载资源端点不泄露存在性：未知 `import_id` 与无权仓库的记录统一 404，错误体 `error=prewarehouse_inbound_import_not_found`；有仓权且记录存在时 200。

## `GET /imports`（只读列表）

Query：

| 参数 | 规则 |
| --- | --- |
| `warehouse_id` | 必填正整数；非法 400，`error=prewarehouse_inbound_import_request_invalid`，带 `message` |
| `limit` | 默认 50，范围 1..200；非法 400（同上） |
| `offset` | 默认 0，须 ≥0；非法 400（同上） |
| `q` | 可选；去首尾空白，空值忽略；长度 ≤200，超长 422，`error=prewarehouse_inbound_import_invalid`，带 `field=q` 与 `message`；大小写不敏感子串匹配 `source_file_name`、`source_sheet_name`、`imported_by`（三字段任一命中）；`%`/`_` 按字面字符匹配，不是 LIKE 通配符 |

过滤在数据库服务端、分页前执行。返回：

```json
{
  "warehouse_id": 3,
  "items": [{
    "import_id": "uuid",
    "warehouse_id": 3,
    "source_file_name": "…",
    "source_file_size": 12345,
    "source_sheet_name": "…",
    "header_row_no": 1,
    "accepted_row_count": 38,
    "pallet_group_count": 34,
    "item_count": 38,
    "skipped_no_pallet_count": 0,
    "pool_count": 0,
    "pool_line_count": 0,
    "imported_by": "…",
    "imported_at": "ISO8601"
  }],
  "total": 1,
  "limit": 50,
  "offset": 0
}
```

- 字段类型与 DB 一致（整数/字符串/ISO8601 时间）；仅 `warehouse_id` 对应仓库的记录。
- `items` 按 `imported_at DESC, import_id DESC` 稳定排序；`total` 为过滤后总数；分页不改变 `total`。
- 列表**不返回** `source_file_bytes`、`source_file_sha256`、base64 或任何原始文件内容。
- 不写库、不写审计；无记录/空仓返回 `items=[]`、`total=0`；导入表尚不存在（未迁移环境）时列表同样返回空列表与 `total=0`。

## `GET /imports/<uuid:import_id>/file`（原件下载，只读）

- 读取该记录存储的 `source_file_bytes` 与 `source_file_name`；返回字节与上传入库时完全一致，不重写/不修改记录，不返回其他仓库的文件。
- 响应 `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`；`Content-Disposition: attachment`（中文文件名按现有 outbound imports file 端点的 `filename*=UTF-8''…` 形式；文件名经 `safe_upload_name` 处理，去除路径与非可打印字符）；`Cache-Control: no-store`。
- 未知/跨仓统一 404（不泄露存在性）；匿名 401；无 `inbound` 页面权 403。

## 错误码

| 错误码 | 状态 | 场景 |
| --- | --- | --- |
| `prewarehouse_inbound_import_request_invalid` | 400 | `warehouse_id`/`limit`/`offset` 非法 |
| `prewarehouse_inbound_import_invalid` | 422 | `q` 超过 200 字符（带 `field=q`） |
| `prewarehouse_inbound_import_not_found` | 404 | 下载未知/跨仓记录 |

## 测试与实现位置

- 实现：`api/services/shipyard/prewarehouse_inbound_import_service.py`、`api/routes/shipyard/prewarehouse.py`、`api/services/shipyard/errors.py`。
- 测试：`api/tests/shipyard/test_prewarehouse_inbound_imports_api.py`。
