# 前置仓厂家档案主数据契约（B221）

## 范围与口径

- 厂家档案是**公司级**主数据，**不分仓**、不要求 `warehouse_id`、不按仓隔离；接口不新增角色或页面权限规则。
- 本期只做厂家档案管理：`name`、`contact_name`、`phone`、`address`、`is_active`。不联动导入、项目绑定、吊牌 OCR；不改旧 `vendors` 表、导入 `supplier` 文本或 `shipyard_project_bindings.manufacturer_name`，也不自动回填包含「供应商」含义的现有自由文本。
- 无 DELETE 接口，不硬删除；停用 = `PATCH {"is_active": false}`，重新启用 = `PATCH {"is_active": true}`。
- 不改动任何既有业务表或读模型。迁移只新建 `shipyard_manufacturers` 表、索引与注释。

## 数据模型（迁移 134）

表 `shipyard_manufacturers`（迁移 `db/migrations/134_shipyard_manufacturers.sql`，可重复执行）：

| 列 | 类型 | 约束 |
| --- | --- | --- |
| `manufacturer_id` | UUID | 主键，默认 `gen_random_uuid()` |
| `name` | VARCHAR(255) | NOT NULL；trim 后 1..255；无首尾空白；全局唯一（`lower(name)`，含已停用记录） |
| `contact_name` | VARCHAR(100) | 可空；trim 后空存 NULL |
| `phone` | VARCHAR(50) | 可空；trim 后空存 NULL |
| `address` | VARCHAR(500) | 可空；trim 后空存 NULL |
| `is_active` | BOOLEAN | NOT NULL，默认 TRUE |
| `created_at` | TIMESTAMPTZ | NOT NULL，默认 `clock_timestamp()`，只读 |
| `updated_at` | TIMESTAMPTZ | NOT NULL，默认 `clock_timestamp()`，更新时刷新为 `clock_timestamp()` |

- 唯一索引 `uq_shipyard_manufacturers_name_lower`：`CREATE UNIQUE INDEX ... ON shipyard_manufacturers (lower(name))`；服务层先 trim 再写库，所以等价于 trim 后的大小写不敏感唯一。
- 列表排序索引 `ix_shipyard_manufacturers_active_name (is_active DESC, lower(name), manufacturer_id)`。
- CHECK 约束覆盖名称/可选字段的空白、长度与空字符串（可选字段不允许空字符串，服务层负责把空串规范成 NULL）。PostgreSQL 文本本身不接受 NUL 字节，NUL 校验由服务层显式拒绝并返回 422。
- 无外键，不删除厂家，也不因停用改其他表。

## 权限

| 操作 | 权限 |
| --- | --- |
| `GET` 列表 | 任意已登录用户（`VIEWER`/`RECEIVER`/`OUTBOUND`/`USER` 等均可），不要求页面权限，不要求 `warehouse_id` |
| `POST` 创建、`PATCH` 更新 | 登录 + `ADMIN` 或 `SHIPYARD_MANAGER`（沿用 `require_shipyard_roles`，ADMIN 放行） |

- 匿名请求 → 401。
- 已登录但角色不是 `ADMIN`/`SHIPYARD_MANAGER` 的写请求 → 403，错误壳 `{"error":"role_forbidden","required_roles":["SHIPYARD_MANAGER"]}`。
- 写权限不依赖页面权限；读权限也不需要页面权限。

## 接口

Base：`/api/shipyard/prewarehouse/manufacturers`

### `GET /api/shipyard/prewarehouse/manufacturers`

Query：

- `include_inactive`：可选，接受 `0/1/true/false`（大小写不敏感；空值等同 false）；默认 `false`，只返回启用厂家。
- `q`：可选；trim 后空忽略，最长 200 字符；对 `name`、`contact_name`、`phone`、`address` 做**大小写不敏感子串**匹配；`%`、`_` 按字面匹配（使用 `STRPOS(LOWER(...), LOWER(:q))`，不是 SQL LIKE 通配）。
- 未知 query 参数忽略。

响应 `200`：

```json
{
  "items": [
    {
      "manufacturer_id": "3f5c6e2a-...",
      "name": "厂家甲",
      "contact_name": "张三",
      "phone": "13800000000",
      "address": "地址甲",
      "is_active": true,
      "created_at": "2026-12-29T10:00:00.000000+08:00",
      "updated_at": "2026-12-29T10:00:00.000000+08:00"
    }
  ],
  "total": 1
}
```

- 固定排序：`is_active DESC, lower(name) ASC, manufacturer_id ASC`。
- 空结果 `{"items":[],"total":0}`。
- 仅上述 8 个字段；不返回密码、内部审计字段或 id 以外的敏感信息。
- 只读，不写库、不写审计。
- 非法 `include_inactive` 或 `q`（含 NUL、超长）→ 422，`error=prewarehouse_manufacturer_invalid`，带 `field`（`include_inactive` 或 `q`）与 `message`。

### `POST /api/shipyard/prewarehouse/manufacturers`

请求体必须是 JSON 对象；字段白名单：`name`（必填）、`contact_name`、`phone`、`address`、`is_active`。

- `name`：字符串，trim 后 1..255 字符；NUL、类型错误、空白、超长 → 422。
- `contact_name`：可选，字符串或 `null`，trim 后 ≤100；空/纯空白 → 存 NULL。
- `phone`：可选，字符串或 `null`，trim 后 ≤50；空/纯空白 → 存 NULL。
- `address`：可选，字符串或 `null`，trim 后 ≤500；空/纯空白 → 存 NULL。
- `is_active`：可选布尔，默认 `true`；非布尔（含数字/字符串/`null`）→ 422。
- 未知字段 → 422，`field` 为该未知字段名；非对象/非法 JSON/缺失请求体 → 422，`field=body`。
- 错误壳：`{"error":"prewarehouse_manufacturer_invalid","message":"…","field":"…"}`；消息不回显大段输入值。

名称大小写不敏感已存在（含停用记录）→ `409`，`error=prewarehouse_manufacturer_conflict`，`reason=NAME_EXISTS`；先查询再依赖唯一索引兜底并发。

成功 `201` 返回厂家对象（与 GET 单项相同的 8 个字段），并写审计：

- 动作：`SHIPYARD_PREWAREHOUSE_MANUFACTURER_CREATED`（常量 `api/constants.py`）。
- `entity_type=shipyard_prewarehouse_manufacturer`，`entity_id=0`，`warehouse_id=NULL`（公司级档案），`user_id` 为当前登录用户名。
- `details` 包含 `manufacturer_id`、`id`、`name`、`is_active`；不写联系人、电话、地址。
- 插入与审计同一事务，均成功才提交；审计失败整体回滚。

### `PATCH /api/shipyard/prewarehouse/manufacturers/<uuid:manufacturer_id>`

- 权限同 POST。请求体必须是 JSON 对象，至少提供一个可修改字段：`name`、`contact_name`、`phone`、`address`、`is_active`；未知字段 422（`field` 为未知字段名）；空对象或非对象 422（`field=body`）。
- 字段规则同 POST：`name` 不可为空/纯空白；可选字段传 `null` 或空串/纯空白清空为 NULL；`is_active` 必须是布尔。
- 省略字段保持原值。
- 不存在的 `manufacturer_id` → `404`，`error=prewarehouse_manufacturer_not_found`。
- 改名与其它记录冲突（大小写不敏感，含停用记录）→ `409`，`error=prewarehouse_manufacturer_conflict`，`reason=NAME_EXISTS`；不改数据、不写审计。自身仅改大小写不算冲突。
- 并发更新到同一名称由唯一索引兜底，冲突方 409 并回滚。
- 成功 `200` 返回更新后的厂家对象；`updated_at` 刷新为 `clock_timestamp()`；`created_at` 不变。
- 写审计 `SHIPYARD_PREWAREHOUSE_MANUFACTURER_UPDATED`，其余口径同创建（`warehouse_id=NULL`，details 含 `manufacturer_id`、`id`、`name`、`is_active`，无电话/地址）。

### 不支持的接口

- 不提供 `DELETE`（请求返回 405），不提供批量导入/合并/恢复接口。

## 错误壳汇总

| 场景 | HTTP | error | 额外字段 |
| --- | --- | --- | --- |
| 校验失败（字段/正文/query） | 422 | `prewarehouse_manufacturer_invalid` | `field`、`message` |
| 名称冲突 | 409 | `prewarehouse_manufacturer_conflict` | `reason=NAME_EXISTS`、`message` |
| 更新目标不存在 | 404 | `prewarehouse_manufacturer_not_found` | `message` |
| 未登录 | 401 | 既有认证错误壳 | 既有 |
| 写角色不符 | 403 | `role_forbidden` | `required_roles` |
| 无 DELETE | 405 | 框架默认 | — |

## 测试与实现位置

- 迁移：`db/migrations/134_shipyard_manufacturers.sql`
- 服务：`api/services/shipyard/prewarehouse_manufacturer_service.py`
- 路由：`api/routes/shipyard/prewarehouse_manufacturers.py`
- 错误：`api/services/shipyard/errors.py`
- 常量：`api/constants.py`
- 测试：`api/tests/shipyard/test_prewarehouse_manufacturers.py`
