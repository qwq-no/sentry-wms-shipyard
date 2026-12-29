# B233 `/auth/me` 返回用户仓库范围

## 缺陷与根因

- 缺陷：非 ADMIN（主管/收货员/出库员/查看员）刷新或直达入库异常页时，前端 `hasWarehouseAccess(user, warehouseId)` 读取 `user.warehouse_ids`；`GET /api/auth/me` 未返回该字段，`undefined` 被误判为无权，页面显示「当前账号无权查看该仓库的入库异常」。
- 根因：`api/routes/auth.py` 的 `me()` 只从 `users` 查询 `user_id, username, full_name, role, warehouse_id, allowed_functions, must_change_password`，未查询 `warehouse_ids`，响应也未包含该字段。
- 对照：`/api/auth/login` 返回 `authenticate_user()` 的 `User.to_dict()`（已含 `warehouse_ids`，NULL→[]）；`/api/auth/refresh` 已查询并在新 token 中携带 `warehouse_ids`；JWT 中间件也会从 DB 刷新 `payload["warehouse_ids"]`。仅 `/me` 缺失。

## 修改

- `api/routes/auth.py`：
  - `me()` 的 SELECT 增加 `warehouse_ids`；
  - 响应增加 `"warehouse_ids": list(row.warehouse_ids) if row.warehouse_ids else []`（NULL/空→`[]`，原样返回该用户自己的数组）；
  - 其余字段（user_id、username、full_name、role、warehouse_id、allowed_functions、allowed_pages、allowed_overrides、require_packing、must_change_password）、角色/权限判断、路由、其他 API 均未改动。
- `api/tests/test_auth.py`：新增 `TestMeWarehouseIds`（9 项）：
  - 参数化覆盖 5 种角色：`SHIPYARD_MANAGER`、`RECEIVER`、`OUTBOUND`、`VIEWER`、`ADMIN`；登录后 `/auth/me` 返回 `warehouse_ids` 数组且与 DB 中该用户的值一致；断言响应字段集合恰为原字段 + `warehouse_ids`，原有字段/权限（ADMIN 全量 functions/pages/overrides、非 ADMIN 显式 functions 与空 pages/overrides）不回归；
  - 非 ADMIN 显式 page 授权 `inbound` 与 override 授权 `so-full-edit` 仍正确分流到 `allowed_pages`/`allowed_overrides`；
  - `warehouse_ids = NULL` 用户：login 用户对象为 `[]`、`/auth/me` 返回 `[]`、refresh 新 token 的 `warehouse_ids` 为 `[]`；
  - 同一用户登录 token、refresh 新 token、`/auth/me` 三处 `warehouse_ids` 一致（`[1, 3]`）；
  - 未登录访问 `/api/auth/me` → 401。
- `docs/api-reference.md`：`GET /api/auth/me` 响应示例补充 `"warehouse_ids": [1]`（唯一契约同步，其余未改）。

未改：数据库 schema/迁移、用户数据/仓库分配、权限判断规则、`admin/**`、`miniprogram/**`、`inbound-exceptions` 等其他 API、STATUS/台账。

> 测试夹具说明：测试库 `sentry_test` 只预置仓库 1、2，`users.warehouse_id` 有外键指向 `warehouses`，因此测试用户的标量 `warehouse_id` 用 1 或 2；无外键的 `warehouse_ids` 数组仍覆盖含 3 的场景（如 `[1, 3]`、`[2, 3]`、`[1, 2, 3]`）。

## 验证（容器 `sentry-api`，`TEST_DATABASE_URL=.../sentry_test`）

| 命令 | 结果 | 记录 |
| --- | --- | --- |
| `python -m py_compile routes/auth.py tests/test_auth.py` | OK | `233-py-compile.txt` |
| `python -m pytest tests/test_auth.py -q` | 49 passed | 本次会话输出 |
| `python -m pytest tests/test_auth.py::TestMeWarehouseIds -q` | 9 passed | `233-focus-tests.txt` |
| `python -m pytest tests/test_auth.py tests/test_auth_cookie_csrf.py tests/test_forced_password_change.py tests/test_mobile_endpoints.py tests/test_wms_token_revoked_at_auth.py tests/test_admin.py -q` | 293 passed | `233-auth-permission-tests.txt` |
| `python -m pytest tests/shipyard -q` | 583 passed（与基线一致） | `233-shipyard-tests.txt` |

## 未在本批执行 / 计划验收项

- 未重启 API、未迁移、未推送；正式验收由计划重启 API 后，以 `demo_shipyard_manager` 重新登录/刷新进入 `/shipyard-prewarehouse/inbound-exceptions`，确认实际加载 3 条 OPEN 异常且页面无「无权」、无横向溢出。
- 未在 `sentry` 开发库上执行任何写操作（测试仅使用 `sentry_test`）。
