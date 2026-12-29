# 前置仓日需表接口契约（B194 首期 + B197 日需出库联动 + B202 首页汇总 + B212 撤回释放 + B226 导入/列表 assignments + B229 可见 sheet/筛选）

> 状态：B194/B197 已验收；B202 后端实现已提交，待计划验收；B226 后端实现已提交，待计划验收；B229 后端实现已提交，待计划验收。
>
> 范围：配送资源/配送员基础资料、日需记录与现场状态留痕、资源安排申请与审批；
> B197 增补出库来源区分、创建时关联日需、日需只读派生关联状态/签收时间（见第 9 节）。
> B202 增补供首页待办/进度使用的只读汇总端点（见第 10 节）。
> B226 增补日需表 xlsx 导入（多 sheet 合并、空值不清人工、按行键 upsert、资源名匹配）与列表 `assignments`（见第 12 节）。
> B229 修正日需导入默认只读可见 sheet，并增补日需列筛选选项/重复值精确筛选（见第 13 节）。
> 首期不做：xlsx 导入下载、撤回、多行合并、前端页面；B197 不做解绑/改绑/存量补链、自动生成出库行/数量。

## 1. 通用约定

- 前缀：`/api/shipyard/prewarehouse`，请求/响应均为 JSON。
- 鉴权：全部端点先 `@require_auth`；全部端点还要求现有页面权限 `shipyard-outbound`（不新增 page key）。
- 仓库范围：资源、配送员、日需均必须属于当前 `warehouse_id`；跨仓按无权限或不存在处理，跨仓引用返回 422，不会写入成功。
- 读权限：有 `shipyard-outbound` 页面权限的已登录角色均可读（含 `VIEWER`）。
- 普通写权限：`SHIPYARD_MANAGER`、`OUTBOUND`，以及现有 `ADMIN` 管理写能力。其余角色（含 `VIEWER`、`RECEIVER`）返回 `403 role_forbidden`。
- 审批权限：仅 `SHIPYARD_MANAGER`。`ADMIN`、`OUTBOUND`、`VIEWER`、`RECEIVER` 均返回 `403 role_forbidden`，`required_roles:["SHIPYARD_MANAGER"]`。
- 时间：`completed_at` 接受带显式时区偏移的 ISO-8601 日期时间（如 `2026-12-28T10:15:30+08:00` 或 `...Z`）或 `null`；不带时区、只有日期、非法日期均 422。响应中的数据库时间按服务器返回的 ISO 字符串。
- 字符串：输入 trim；普通可空字符串空串 trim 后存 `null`；`ship_no`、`pallet_no`、资料 `name` 必填、trim 后不得为空。
- 请求体必须是 JSON 对象；不接受未知字段，未知字段 422；类型错误、超长、必填缺失均为 422。
- 事务：日需所有成功写入均在事务内锁日需行（`SELECT ... FOR UPDATE`）并递增 `version`，同时写历史与审计；任一步失败（含审计失败）整体回滚。基础资料写也走事务并写审计。
- `submitted_by`/`created_by`/`decided_by` 保存登录用户名；`applicant_name` 只是申请填写的内容，不拿来充当操作人。

### 错误形态

| HTTP | `error` | 说明 |
| --- | --- | --- |
| 401 | 现有鉴权错误 | 匿名或无效令牌 |
| 403 | `role_forbidden` | 角色不允许；审批时带 `required_roles` |
| 403 | `Permission denied` | 缺少 `shipyard-outbound` 页面权限，带 `page_key` |
| 403 | `Access denied for this warehouse` | 无该仓权限 |
| 404 | `prewarehouse_daily_need_not_found` | 仓库/资料/日需不存在，或日需无权限仓不可读 |
| 409 | `prewarehouse_daily_need_conflict` | 状态冲突，带 `reason`（见下表） |
| 422 | `prewarehouse_daily_need_invalid` | 输入非法，带 `field`、`message` |
| 422 | `prewarehouse_daily_need_import_invalid` | 导入结构/字段/冲突错误，带 `message`、`details`（见第 12 节） |
| 405 | Flask 默认 | 不提供删除/撤回/历史改删方法 |

状态冲突 `reason`：

| `reason` | 触发 |
| --- | --- |
| `APPLICATION_LOCKED` | 对 `PENDING`/`APPROVED` 日需改内容或改资源安排 |
| `NOT_EDITABLE` | 对非 `DRAFT`/`REJECTED` 日需提交 |
| `ASSIGNMENTS_REQUIRED` | 没有安排就提交 |
| `NOT_PENDING` | 对非 `PENDING` 申请同意/驳回，含重复或并发失败方 |

## 2. 配送资源与配送员基础资料

两套接口完全对称：

- 配送资源：`/delivery-resources`，主键字段 `id`，数据库键 `resource_id`。
- 配送员：`/delivery-workers`，主键字段 `id`，数据库键 `worker_id`。

### 2.1 `GET /delivery-resources?warehouse_id=&include_inactive=`

- `warehouse_id` 必填正整数。
- 默认只返回启用项；`include_inactive=1`（也接受 `true`）返回全部，含停用。
- 返回 `{"items":[...],"total":N}`，稳定排序 `created_at ASC, 主键 ASC`。
- 每项：

```json
{
  "id": "uuid",
  "name": "叉车甲",
  "remark": "备注",
  "is_active": true,
  "warehouse_id": 1,
  "created_at": "2026-12-28T10:00:00+00:00",
  "updated_at": "2026-12-28T10:00:00+00:00"
}
```

配送员列表返回同样结构，项中 `id` 是配送员 UUID。

### 2.2 `POST /delivery-resources` / `POST /delivery-workers`

请求：

```json
{"warehouse_id": 1, "name": "叉车甲", "remark": "备注", "is_active": true}
```

- `warehouse_id`、`name` 必填；`name` trim 后 1..100；`remark` 可空，trim 后 ≤500；`is_active` 可选布尔，默认 `true`。
- 同名不冲突，以 `id` 为准。
- 成功 `201`，返回上述资料对象。

### 2.3 `PATCH /delivery-resources/<uuid>` / `PATCH /delivery-workers/<uuid>`

- 请求可含且仅含 `name`、`remark`、`is_active` 至少一项；不能改 `warehouse_id`。
- 可 `is_active:false` 软停用，也可 `is_active:true` 重新启用；无物理删除接口。
- 已停用/曾被引用的资料仍可用 `include_inactive=1` 读取；申请提交时保存的名称快照不受后续改名/停用影响。
- 成功 `200`，返回更新后的对象。

## 3. 日需记录

### 3.1 日需字段

内容字段（`POST`/`PATCH` 可按下列名称提交）：

| 字段 | 类型/约束 | 说明 |
| --- | --- | --- |
| `ship_no` | 必填字符串，≤255 | 工程号/船号，原义保存（trim） |
| `pallet_no` | 必填字符串，≤255 | 托盘号，原义保存（trim） |
| `section_no` | 可空 ≤255 | 分段号 |
| `pallet_name` | 可空 ≤255 | 托盘名称 |
| `work_order_status` | 可空 ≤100 | 工作令/工序状态，未知值原样保留，不枚举 |
| `applicant_name` | 可空 ≤100 | 申请人，仅内容，不是操作人 |
| `department` | 可空 ≤255 | 部门 |
| `delivery_address` | 可空 ≤500 | 送货地址 |
| `contact_name` | 可空 ≤100 | 联系人 |
| `contact_phone` | 可空 ≤100 | 联系电话 |
| `demand_window_text` | 可空 ≤255 | 原时间窗文字，不解析、不重算 |
| `arrival_status` | 可空 ≤100 | 到货/现场状态，不枚举，不自动推导 |
| `confirmation_status` | 可空 ≤100 | 确认状态，不枚举，不自动推导 |
| `confirmed_by` | 可空 ≤100 | 确认人手填，不等于登录操作人 |
| `completed_at` | 可空、带时区 ISO-8601 或 `null` | 完成时间，不自动推导 |

没有数量列；不接收 `quantity` 或业务未支持的字段。

申请/操作字段只读：`id`、`version`、`application_status`、`attempt_no`、`submitted_by`、`submitted_at`、`decided_by`、`decided_at`、`decision_note`、`rejection_reason`、`created_by`、`updated_by`、`created_at`、`updated_at`。

状态：`DRAFT`（创建默认）→`PENDING`→`APPROVED` 或 `REJECTED`；`REJECTED` 可修改后再提交为新尝试 `PENDING`。批准后不可改内容/选择/再提交；无撤回、删除。

### 3.2 `POST /daily-needs`（201）

请求 = `warehouse_id` + 上述 15 个内容字段；只有 `ship_no`、`pallet_no` 必填，其余缺省为 `null`。拒绝 `application_status`、审批字段、分配字段等。

成功 `201`，返回详情（见 3.4）。新日需：

- `application_status:"DRAFT"`、`version:1`、`attempt_no:0`
- `assignments:[]`、`applications:[]`
- `created_by = updated_by = 当前登录用户名`
- `submitted_by/submitted_at/decided_by/decided_at/decision_note/rejection_reason` 均为 `null`
- 追加 `CREATED` 历史（`from_status:null`，`to_status:"DRAFT"`）。

### 3.3 `GET /daily-needs`

查询参数：

- `warehouse_id` 必填正整数，且必须有权访问该仓。
- `application_status` 可重复：每个值必须是 `DRAFT`/`PENDING`/`APPROVED`/`REJECTED`；同参数多个值 OR，不同参数 AND，空值忽略；任一非法值 422。
- `ship_no`、`pallet_no` 可重复：trim 后与对象字段完全相等（区分大小写，保留原值语义）；同参数多个值 OR，不同参数 AND，空值忽略；单个值分别 ≤255 字符。
- `q` 可选，≤200 字符；保留 API 兼容，对以下文本字段做大小写不敏感的字面子串匹配（不用 SQL LIKE，不解释 `%`/`_`）：`ship_no,section_no,pallet_no,pallet_name,work_order_status,applicant_name,department,delivery_address,contact_name,contact_phone,demand_window_text,arrival_status,confirmation_status,confirmed_by,submitted_by,decided_by,decision_note,rejection_reason,created_by,updated_by`。不匹配 UUID、版本号、时间戳。B229 起 `q` 不作为经典列筛选主入口。
- `limit` 默认 50，范围 1..200；`offset` 默认 0，≥0；非法 422。

返回：

```json
{"items": [{"id": "uuid", "version": 2, "...": "所有只读标量字段"}], "total": 12}
```

排序：`created_at DESC, id DESC`（新→旧，再 id）。B226 起列表项含 `assignments`（与详情同字段/顺序；DRAFT/REJECTED 为当前选择、PENDING/APPROVED 为当前提交快照、无则 `[]`），仍不含 `applications`。列表按页批量读取 assignments，避免 N+1。

### 3.4 `GET /daily-needs/<uuid>`

成功 `200`，详情为 3.1 的标量字段 +：

```json
{
  "assignments": [
    {
      "resource_id": "uuid",
      "worker_id": "uuid",
      "resource_name": "资源当时/当前名",
      "worker_name": "配送员当时/当前名"
    }
  ],
  "applications": [
    {
      "id": "application-uuid",
      "attempt_no": 1,
      "status": "REJECTED",
      "submitted_by": "outbound-user",
      "submitted_at": "2026-12-28T10:00:00+00:00",
      "decided_by": "manager-user",
      "decided_at": "2026-12-28T10:05:00+00:00",
      "decision_note": null,
      "rejection_reason": "资料不足",
      "assignments": [
        {"resource_id": "uuid", "worker_id": "uuid", "resource_name": "当时名", "worker_name": "当时名"}
      ]
    }
  ]
}
```

- `assignments` 未选为 `[]`；`DRAFT`/`REJECTED` 时是当前可编辑选择，名称取资料当前值；`PENDING`/`APPROVED` 时是当前尝试的提交快照。
- `applications` 按 `attempt_no` 升序，保留全部旧尝试：旧提交快照、`submitted_by/at`、旧决定人、时间、`rejection_reason`/`decision_note` 都留在各自尝试中。
- 顶层 `decision_note` 是当前（或最近）申请审批意见；驳回时 `rejection_reason` 为原因。重新提交后顶层清空旧决定字段，旧内容仍可从 `applications` 与历史查到。

### 3.5 `PATCH /daily-needs/<uuid>`（200）

- 请求：至少一个 3.1 内容字段；字段限制同 3.1。
- 仅 `DRAFT`/`REJECTED`：`PENDING`/`APPROVED` 返回 `409 APPLICATION_LOCKED`，即使请求体非法也先按状态冲突拒绝。
- 不改 `application_status`、尝试号、审批字段、历史、资源选择；被驳回后 PATCH 仍是 `REJECTED`，旧驳回信息保留到重新提交。
- 成功：`version+1`、更新 `updated_by/updated_at`，追加 `UPDATED` 历史（`changes` 为字段 `{from,to}`，旧值来自日需行）。未知字段、非法时间等 422 且不改数据。

### 3.6 `PATCH /daily-needs/<uuid>/site-status`（200）

- 请求可含且仅含至少一个：`work_order_status`、`arrival_status`、`confirmation_status`、`confirmed_by`、`completed_at`；各字段可设任意文本/合法时间或 `null`（空串 trim 成 `null`），不枚举/不自动推导。
- 在 `DRAFT`、`REJECTED`、`PENDING`、`APPROVED` 下均可手改；只改本次给的现场字段 + `version+1` + `updated_by/updated_at`。
- 不改 `application_status`、提交/审批/决定字段、`applications`、资源选择，不因改了某现场字段自动重算其他字段。
- 追加 `SITE_STATUS_UPDATED` 历史，`changes` 至少包含每个改动字段的 `{from,to}`（含清空为 `null`）；`from_status`/`to_status` 都为当时申请状态。
- 未知字段/非法时间/空对象 422 且不改数据。

## 4. 资源安排、提交与审批

### 4.1 `PUT /daily-needs/<uuid>/assignments`（200）

请求：

```json
{"assignments": [
  {"resource_id": "uuid", "worker_id": "uuid"},
  {"resource_id": "uuid", "worker_id": "uuid"}
]}
```

- 仅 `DRAFT`/`REJECTED`，否则 `409 APPLICATION_LOCKED`（先判状态）。
- `assignments` 至少 1 组；组数没有 3 组上限或其他业务上限；保持请求顺序为 `line_no=1..N`。
- 每项只能含 `resource_id`,`worker_id`；都必须是 UUID 字符串。重复 `(resource_id,worker_id)` 明确 422，不去重、不截断。
- 同仓且 `is_active` 的两个对应类型资料必须存在；未知/错类型/停用/跨仓全部 422，原选择不变。
- 整体替换当前选择，不改申请状态/尝试；成功 `version+1`，追加 `ASSIGNMENTS_UPDATED`：`changes` 为 `{"from":[旧选择...],"to":[新选择...]}`，项含四个字段。

### 4.2 `POST /daily-needs/<uuid>/application/submit`（200）

- 请求体可省略、`{}` 或 `null`；其他字段 422。
- 仅 `DRAFT`/`REJECTED`；非此状态先返回 `409 NOT_EDITABLE`。
- 当前选择为空：`409 ASSIGNMENTS_REQUIRED`。
- 提交时重新校验当前选择仍为同仓启用资料；失效/停用等 422，日需保持原状态且不产生尝试/历史。
- 成功：
  - `version+1`；`application_status:"PENDING"`；`attempt_no` 加 1（首次为 1）。
  - `submitted_by = 当前人`、`submitted_at = 本次时间`；清空顶层 `decided_by/decided_at/decision_note/rejection_reason`。
  - 在该 `attempt_no` 新建 `PENDING` 申请，把当时每组 `resource_id/worker_id/resource_name/worker_name` 复制进快照表；后续改名/停用不再改变这个快照。
  - 追加 `SUBMITTED` 历史：`from_status` 为旧状态（`DRAFT` 或 `REJECTED`），`to_status:"PENDING"`；`changes` 含 `attempt_no,submitted_by,submitted_at,assignments`。
- 旧尝试、旧提交/驳回/决定人均保留；驳回后再提交产生更高 `attempt_no`，旧数据不覆盖。

### 4.3 `POST /daily-needs/<uuid>/application/approve`（200）

- 仅 `SHIPYARD_MANAGER`；`ADMIN` 也不自动代批（403）。
- 请求体可空/`{}`/`null`，或 `{"note":"意见"}`；`note` 可空字符串 ≤500，trim 后空成 `null`；未知字段、非法类型、超长 422。
- 仅当前 `PENDING` 尝试可办理，否则 `409 NOT_PENDING`。
- 成功：当前尝试 `APPROVED`，日需 `APPROVED`；记录当前经理用户名为 `decided_by`，数据库当前时间为 `decided_at`，`note` 存 `decision_note`、返回顶层及当前 `applications` 明细；`rejection_reason:null`；`version+1`，追加 `APPROVED` 历史（含 attempt、决定人/时间、note）。所选分配生效为提交快照，不再接受改选择/内容/重新提交。

### 4.4 `POST /daily-needs/<uuid>/application/reject`（200）

- 同样仅 `SHIPYARD_MANAGER`。
- 仅请求 `{"reason":"驳回原因"}`；`reason` 必填字符串，trim 后非空且 ≤500，未知字段 422。
- 仅 `PENDING` 可办理，否则 `409 NOT_PENDING`。
- 成功：当前尝试和日需都 `REJECTED`；记录 `decided_by`（当前经理用户名）、`decided_at`（当前时间）、`rejection_reason`（trim 后原因），顶层及尝试 `decision_note:null`；`version+1`，追加 `REJECTED` 历史（含 attempt、决定人/时间、reason）。不删除日需/内容/选择/旧尝试；之后允许改内容/选择再提交。

### 4.5 并发与一次成功

- 同意/驳回先锁日需行，再锁当前申请；同一尝试的重复或并发决定只有一个事务成功；其余等锁后看到非 `PENDING` 返回 `409 NOT_PENDING`。
- 已批准再同意/驳回、重复提交、已批准后改内容/安排均 409。

## 5. 历史

### `GET /daily-needs/<uuid>/history`（200）

```json
{
  "items": [
    {
      "id": 1,
      "type": "CREATED",
      "actor_id": 2,
      "actor_name": "outbound-user",
      "at": "2026-12-28T10:00:00+00:00",
      "from_status": null,
      "to_status": "DRAFT",
      "changes": {"ship_no": {"from": null, "to": "H-1"}}
    }
  ],
  "total": 1
}
```

- 全部有页面权限且能读该日需（同仓/ADMIN）的用户可读；VIEWER 可读。无仓库权限 403，不存在 404，无页面 403，匿名 401。
- 排序 `at ASC, id ASC`（时间升序，id 次序）；`id` 为单调自增历史号。
- `actor_id` 是当前用户数字 id，`actor_name` 登录用户名（历史保存当时名字）。
- `type`：`CREATED`、`UPDATED`、`SITE_STATUS_UPDATED`、`ASSIGNMENTS_UPDATED`、`SUBMITTED`、`APPROVED`、`REJECTED`。
- B226 导入复用 `CREATED`/`UPDATED`/`ASSIGNMENTS_UPDATED`，并在 `changes.source:"import"` 标识来源；不新增历史类型，不改申请状态/尝试号（详见 12.7）。
- `changes`：
  - `CREATED`/`UPDATED`：每个字段 `{from,to}`；创建所有内容字段旧值 `null`。
  - `SITE_STATUS_UPDATED`：仅现场改动字段 `{from,to}`。
  - `ASSIGNMENTS_UPDATED`：`{"from":[选择项...],"to":[选择项...]}`。
  - `SUBMITTED`：`attempt_no,submitted_by,submitted_at,assignments`（本次快照）。
  - `APPROVED`：`attempt_no,decided_by,decided_at,note`。
  - `REJECTED`：`attempt_no,decided_by,decided_at,reason`。
- 历史只追加，无改删 API；日志不记录密码/令牌。
- 写入先完成业务变更，再追加历史和写 `audit_log`，最后 `commit`；任一步（含审计）失败全部回滚。

## 6. 审计动作

写操作的 `audit_log.details.id` 为资料/日需 UUID，`details.warehouse_id` 为仓库：

- 资料：`SHIPYARD_PREWAREHOUSE_DELIVERY_RESOURCE_CREATED/UPDATED`、`SHIPYARD_PREWAREHOUSE_DELIVERY_WORKER_CREATED/UPDATED`
- 日需：`SHIPYARD_PREWAREHOUSE_DAILY_NEED_CREATED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_UPDATED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_SITE_UPDATED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_ASSIGNED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_SUBMITTED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_APPROVED`、`SHIPYARD_PREWAREHOUSE_DAILY_NEED_REJECTED`
- B226 导入：`SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED`（每次成功导入单条，详见 12.8）。

## 7. 数据表（迁移 130）

迁移文件 `db/migrations/130_shipyard_prewarehouse_daily_needs.sql`，可重复执行（所有对象 `IF NOT EXISTS`）：

- `shipyard_prewarehouse_delivery_resources` | `_workers`：基础资料，`UUID` 主键、`warehouse_id` FK、名称/备注/软停用/时间。
- `shipyard_prewarehouse_daily_needs`：日需当前行、全部内容字段、`application_status`、`attempt_no`、当前申请/审批字段、`version`、操作人/时间；无数量列。
- `shipyard_prewarehouse_daily_need_assignments`：当前草稿/驳回可编辑选择，顺序 `line_no`，唯一 `(need_id,resource_id,worker_id)`。
- `shipyard_prewarehouse_daily_need_applications`：每次提交尝试；唯一 `(need_id,attempt_no)`，状态 `PENDING/APPROVED/REJECTED`。
- `shipyard_prewarehouse_daily_need_application_assignments`：每次提交的不可变快照（四字段），独立于当前草稿选择。
- `shipyard_prewarehouse_daily_need_history`：只追加历史，`history_id BIGSERIAL`、`actor_id INT`、`actor_name`、`at`、`from_status/to_status`、`changes JSONB`。

本迁移不修改现有出库订单/行/分配/确认、旧票货、库存、库存流水等表，也不写这些域的状态。

## 8. B194 首期明确未做（历史）

- 不出库单来源/关联字段、不把完成时间自动带入日需、不改现有出库表/状态/接口。
- 不区分日需送货/提货单来源，不做出库执行/库存扣减。
- 不做前端/小程序、首页日需待办、xlsx 导入下载、撤回、多行合并申请、审批后改派、按状态自动推导完成、旧票货/质量/无票异常。

## 9. B197 出库来源、日需关联与只读联动（迁移 131）

### 9.1 出库来源 `origin_type`

- `shipyard_prewarehouse_outbound_orders` 新增 `origin_type`：`NOT NULL`、默认 `PICKUP`、取值仅
  `PICKUP`/`DAILY_DELIVERY`。迁移时全部既有行回填 `PICKUP`（不冒充日需）；未传
  `daily_need_ids` 的新建（手工、导入、OCR、旧接口）也一律 `PICKUP`。
- 出库读模型（`GET /outbound-orders` 列表项与 `GET /outbound-orders/<uuid>` 详情）始终返回
  `origin_type`（新老单都不缺）。列表的 `GET /outbound-orders` 新增可选等值筛选
  `origin_type=PICKUP|DAILY_DELIVERY`：不带或空字符串 = 全部；只接受这两个值，非法（包括大小写不符）
  返回 `422 prewarehouse_outbound_invalid`、`field:"origin_type"`。与 `status`、`limit`/`offset`、
  仓库权限及 `total` 口径兼容（`total` 按同一筛选条件计数）。原有 `status` 非法仍为既有 400。

### 9.2 `POST /outbound-orders` 新增可选 `daily_need_ids`

- 请求体仍为 `warehouse_id`、`source_document_no?`、`lines`，新增可选 `daily_need_ids`（UUID 数组）。
  - 省略、`null` 或 `[]`：`origin_type=PICKUP`，不关联日需，校验/行为与现接口完全一致（不要求
    `lines` 匹配任何日需）。
  - 非空：`origin_type=DAILY_DELIVERY`，在**新建时**关联列出的日需。仅创建时关联；不新增解绑/改绑/
    补链/反链接口，已有 PICKUP 单及导入/OCR/旧单不可改来源或补链，`origin_type` 不接受请求体直接指定。
- 请求校验（422 `prewarehouse_outbound_invalid`，带 `field`）：
  - `daily_need_ids` 不是数组、元素不是 UUID 字符串、含非法 UUID/重复 UUID；
    非法项字段名为 `daily_need_ids[i]`（重复项报后出现的那一项）。
  - `lines` 仍按既有规则校验且不得为空。每条 line 的 `(ship_no, pallet_no)`（trim 后）必须精确对应
    至少一条所连日需（同船同托盘）；每条日需也至少要有一条匹配 line；`lines` 不得夹带不属于这些
    日需的船/托（集合必须完全相等），否则 `422`、`field:"lines"`。日需没有 `material_spec` 对应
    关系，不按日需猜/改规格或数量，`material_spec`、`requested_quantity` 保持原样校验。
- 业务冲突（409 `prewarehouse_outbound_conflict`，带 `reason`，不部分成功）：

| `reason` | 触发 |
| --- | --- |
| `DAILY_NEED_UNAVAILABLE` | 所列 id 不存在、不属于请求 `warehouse_id` 的仓库或其日需不可用；未知与跨仓同一响应，不泄露其他仓是否存在 |
| `DAILY_NEED_NOT_APPROVED` | 所列日需 `application_status` 不是 `APPROVED`（DRAFT/PENDING/REJECTED），带 `need_id` |
| `DAILY_NEED_ALREADY_LINKED` | 所列日需已关联任何出库单（一需至多一单），带 `need_id` |

- 一个出库单可关联多条日需；一条日需至多关联一张出库单（链接表 `need_id` 唯一）。
- 订单、全部 lines、全部链接与创建审计在同一事务：先锁定并校验全部所连日需再写，任一失败整体
  回滚，不留空单/半行/半链接。并发请求同一日需只有一个成功；重复提交同一已关联日需返回 409，
  不重复建单。
- 创建审计仍为 `SHIPYARD_PREWAREHOUSE_OUTBOUND_ORDER_CREATED`，`details` 增补 `origin_type` 与
  `daily_need_ids`（规范化后的 UUID 列表）；其余既有明细/数量/状态字段不变。
- 这**不**自动生成出库行/数量/规格，不自动确认出库或装车，不改库存；装车/发运/交接/签收仍只记物流。

### 9.3 出库读模型链接摘要

- 出库列表项和详情都返回 `daily_needs`：已关联日需最小摘要数组，元素为
  `{id, ship_no, pallet_no, application_status}`，无关联为 `[]`；排序按日需 `created_at,id` 升序。
- 两者也返回 `daily_need_count`（整数，无关联为 0）。
- 其他原字段、顺序、数量、状态与首页所用 `total` 口径不因本批改变。

### 9.4 日需读模型新增只读联动字段

`GET /daily-needs` 列表项和 `GET /daily-needs/<uuid>` 详情都新增以下字段；未关联时均为 `null`：

| 字段 | 语义 |
| --- | --- |
| `outbound_order_id` | 所关联出库单 UUID；可直接用于既有出库详情/物流接口 |
| `outbound_order_status` | 关联出库单当前 `status`（`PENDING/PARTIAL/COMPLETED`），与出库详情同源 |
| `outbound_logistics_status` | 关联出库单当前整单物流状态，与出库详情 `logistics_status` **同源**（调用同一派生函数）：有效装车→`LOADED`，否则 `NOT_LOADED`；再有有效 `SHIPPED/HANDED_OVER/SIGNED` 依次覆盖为同名状态；仅取未作废记录 |
| `outbound_signed_at` | 仅当关联单存在当前有效（`voided_at IS NULL`）`SIGNED` 确认时，等于该确认的 `confirmed_at`（不是创建时间），输出为 `Asia/Shanghai` 带 `+08:00` 偏移的 ISO-8601；未签收或签收已作废为 `null` |

- 签收后自动出现。B209 起签收后封口，`signoff/void` 固定 409 `SIGNED_IS_FINAL`，正常新单不再发生签收作废、回退或重签；仅历史上已作废的 `SIGNED` 行仍被读模型忽略（`outbound_signed_at` 为 `null`，状态回退到当时最高 live 阶段如 `HANDED_OVER`，历史记录保留且不计入已签收）。
  不取已作废的历史签收，不把 `PENDING/PARTIAL` 或未确认 `COMPLETED` 的订单算已签收。
- **绝不覆盖/清空操作员手改的 `completed_at`**：`completed_at` 原值原样保留、不改成自动值；两种
  时间并存（`completed_at` 与只读派生 `outbound_signed_at`）。
- 不写任何新时间/状态列到 DB（纯派生读）；不改日需 `application_status`、assignments、applications、
  审批、history；不改库存、旧票货或既有出库状态。
- 列表派生使用单次查询 JOIN/LATERAL（不按项 N+1），严格按日需所属仓库隔离；原列表筛选
  （`application_status/ship_no/pallet_no/q`）、分页、排序及既有响应字段不回归。

### 9.5 数据表与迁移 131

迁移文件 `db/migrations/131_shipyard_prewarehouse_daily_need_outbound_links.sql`，可重复执行（对象
缺才建、双跑 exit=0）：

- `shipyard_prewarehouse_outbound_orders.origin_type` + CHECK `ck_spwout_order_origin_type`；新增索引
  `ix_spwout_order_warehouse_origin_page`；既有行默认回填 `PICKUP`，不改旧内容。
- 新表 `shipyard_prewarehouse_daily_need_outbound_links`（`need_id/order_id/warehouse_id/created_by/created_at`）：
  `PRIMARY KEY (need_id)`（一需至多一单，一单多需）；
  `warehouse_id` FK 到 `warehouses`；`(need_id, warehouse_id)` 复合 FK 到日需、
  `(order_id, warehouse_id)` 复合 FK 到出库单（两端同仓，`ON DELETE RESTRICT`）；`created_by` 非空
  CHECK。所有表/索引/约束名互相独立。
- 日需表新增 `uq_spwdn_need_scope UNIQUE (need_id, warehouse_id)` 以承载复合 FK；不改日需数据。
- 链接索引 `ix_spwdn_outbound_link_order (order_id,warehouse_id)`、
  `ix_spwdn_outbound_link_warehouse_created (warehouse_id,created_at DESC,need_id DESC)`。
- 不修改其他现有出库行/分配/确认、旧票货、库存/流水。

### 9.6 校验与回滚实测口径

- 新专项：迁移 131 双跑与 CHECK/复合 FK/唯一键；旧行与省略/空/`null` → `PICKUP` 且原流程不变；
  单日需/多日需一单、摘要/`count`/origin 筛选/分页/status/total；DRAFT/PENDING/REJECTED/已关联/跨仓/
  未知/重复 ids 拒绝；额外/缺失/错船错托/空/pallet null 的 lines 拒绝且订单/行/链接/审计零残留；
  审计失败整体回滚后可重试成功；匿名 401、无页面 403、VIEWER/RECEIVER 写 403、OUTBOUND/ADMIN 可写、
  仓库隔离；日需四字段未关联 null/关联正确、列表详情与筛选分页不回归；装车/发运/交接各阶段为 null、
  有效签收 `confirmed_at` 带入（+08:00）；B209 后 `signoff/void` 409 不变，历史已作废 `SIGNED` 的读取回退保留；手改 `completed_at` 不变；
  库存/既有出库状态/旧票货/新出库受保护数据不变。

## 10. B202 日需首页待办/进度汇总（只读，无迁移）

### 10.1 `GET /daily-needs/summary?warehouse_id=<正整数>`

- 完整路径：`GET /api/shipyard/prewarehouse/daily-needs/summary?warehouse_id=<正整数>`。
  `summary` 为静态路径，不占用、不影响既有 `GET /daily-needs/<uuid>` 详情路由。
- 鉴权、页面权限和仓库范围完全沿用日需列表：`@require_auth` + 页面权限 `shipyard-outbound`
  + 当前仓校验。匿名 401；无页面权限或只有其他页面 403 `Permission denied`；角色无该仓权限
  （含无任何仓）403 `Access denied for this warehouse`。有页面的 `VIEWER`、`RECEIVER`、
  `OUTBOUND`、`SHIPYARD_MANAGER` 均可读，不新增角色限制。
- `warehouse_id` 必填，校验口径与现有日需列表相同（缺失、空、非整数、非正数、溢出等返回与列表
  一致的错误；不因汇总端点放宽或改变错误形态）。
- 成功 200，固定响应形状；四态、八桶字段必须齐全，均为非负整数（无数据为 `0`，不能省略或 `null`）：

```json
{
  "warehouse_id": 1,
  "total": 0,
  "application_status": {
    "DRAFT": 0,
    "PENDING": 0,
    "APPROVED": 0,
    "REJECTED": 0
  },
  "approved_outbound_progress": {
    "UNLINKED": 0,
    "PENDING": 0,
    "PARTIAL": 0,
    "COMPLETED_NOT_LOADED": 0,
    "COMPLETED_LOADED": 0,
    "COMPLETED_SHIPPED": 0,
    "COMPLETED_HANDED_OVER": 0,
    "COMPLETED_SIGNED": 0
  }
}
```

### 10.2 计数与桶定义

- `total`：当前 `warehouse_id` 全部日需数；`application_status` 四态分别计数，四项之和恒等于
  `total`。不返回金额、日期、文本等 PII 字段，也不返回日需明细。
- `approved_outbound_progress` **只统计 `application_status=APPROVED` 的日需**，八桶互斥且和恒等于
  `application_status.APPROVED`；`DRAFT/PENDING/REJECTED` 不进入任何配送进度桶：

| 桶 | 条件（与日需列表/详情读模型同源） |
| --- | --- |
| `UNLINKED` | 未关联出库单 |
| `PENDING` | 已关联出库单且出库单 `status=PENDING` |
| `PARTIAL` | 已关联出库单且出库单 `status=PARTIAL` |
| `COMPLETED_NOT_LOADED` | 出库单 `COMPLETED`，整单物流状态 `NOT_LOADED` |
| `COMPLETED_LOADED` | 出库单 `COMPLETED`，整单物流状态 `LOADED` |
| `COMPLETED_SHIPPED` | 出库单 `COMPLETED`，整单物流状态 `SHIPPED` |
| `COMPLETED_HANDED_OVER` | 出库单 `COMPLETED`，整单物流状态 `HANDED_OVER` |
| `COMPLETED_SIGNED` | 出库单 `COMPLETED`，整单物流状态 `SIGNED` |

- `COMPLETED` 后的物流状态与 B197 日需读模型 `outbound_logistics_status` 同一判定：只取当前有效
  （`voided_at IS NULL`）装车/发运/交接/签收事实，优先级 `SIGNED > HANDED_OVER > SHIPPED >
  有效装车 LOADED > NOT_LOADED`；不按 `loading_status` 自行推导。
- 已签收只认 live `SIGNED`（与 B197 `outbound_signed_at` 同源）；B209 后新单不可再作废签收，只有历史已作废的 `SIGNED` 行按当时有效事实回退（如 `COMPLETED_HANDED_OVER`），历史作废记录不参与计数。手工修改的 `completed_at` 不影响任何桶。
- 汇总在数据库用**单条聚合查询**（`WITH ... CASE ... COUNT(*) FILTER`）完成，按
  `warehouse_id` 参数化并在 SQL 内分组/计数；不读取全部日需到 Python 计数、不按行 N+1、不依赖
  列表分页、不使用缓存。复用 B197 的关联/物流有效事实联接，不写任何表或审计，无新增表/迁移。
- 本端点只交付 API；首页消费与前端展示不在本批范围。

### 10.3 验证口径

- 空仓固定全零；四应用状态与八桶互斥、唯一归属、`total`/`APPROVED` 两个恒等式；跨仓不串。
- 多组数据逐项对照日需列表与详情派生字段，汇总桶由读模型回算一致；不靠写死常量。
- 真实 API 完成装车/发运/交接/签收后进入 `COMPLETED_SIGNED`；B209 后 `signoff/void` 固定 409 不变、不再回退或重签，历史已作废 `SIGNED` 的读取回退保留，手工 `completed_at` 不变。
- 匿名 401、无页面/错页面 403、跨仓与无仓权限 403、各读角色可读；非法 `warehouse_id` 与列表
  响应一致；调用前后日需、出库、链接、物流与审计表摘要不变。

## 11. B212 签收前整单撤回后的日需释放

- 撤回成功时，服务在同一事务里按 `need_id` 升序把该出库单原关联的日需 ID 写入撤回头 `released_daily_need_ids`，再删除 `shipyard_prewarehouse_daily_need_outbound_links` 中这些链接；不修改日需申请内容、状态、assignments、applications 或审批/日需历史。
- 被释放的日需在 `GET /daily-needs` 列表与详情中不再挂旧出库单：`outbound_order_id`、`outbound_order_status`、`outbound_logistics_status`、`outbound_signed_at` 均为 `null`（无关联语义）。若原为 `APPROVED`，首页汇总 `approved_outbound_progress` 计入 `UNLINKED`；八桶固定形状与和恒等式不变，不新增桶。
- 释放后该 `APPROVED` 日需可再次被新出库单用 `daily_need_ids` 关联；新关联后按新单正常派生/计数。
- 旧出库单仍可查：`GET /outbound-orders/<id>`（及列表）返回 `withdrawn=true`、`withdrawal`，并由 `withdrawal.released_daily_need_ids` 还原 `daily_needs` 与 `daily_need_count`，不因释放丢失历史展示。
- 撤回详情/幂等/错误与目标库位规则见[前置仓整单撤回入库契约](prewarehouse-outbound-withdraw.md)。

## 12. B226 日需表每日导入与列表 `assignments`

### 12.1 `POST /daily-needs/import`（200）

- 完整路径：`POST /api/shipyard/prewarehouse/daily-needs/import`，`multipart/form-data`。静态 `import` 段不与既有 UUID 详情路由冲突。
- 权限沿用日需写接口：`@require_auth` + `shipyard-outbound` 页面权限 + 日需写角色（`SHIPYARD_MANAGER`/`OUTBOUND`，`ADMIN` 保留管理写能力）+ 当前仓访问校验。匿名 401，无权限/错误角色/跨仓按既有 403，匿名或无效令牌 401；`RECEIVER`/`VIEWER` 只读不可导入。
- form：
  - `file` 必填，仅接受 `.xlsx`（原文件名经安全清洗，不把原始内容回显/入日志/入证据）；缺失或空文件名 400 `file_required`；非 `multipart/form-data` 415 `unsupported_media_type`；扩展名非 `.xlsx` 415 `unsupported_file_type`；空文件 422 `prewarehouse_daily_need_import_invalid`（`details.code="empty_file"`）；超过现有 10 MiB 上传上限 413 `file_too_large`。
  - `warehouse_id` 必填正整数；缺失/非整数/非正/溢出 422 `prewarehouse_daily_need_import_invalid`，`details.field="warehouse_id"`、`details.code="invalid_warehouse_id"`；仓库不存在 404 `prewarehouse_daily_need_not_found`。
  - `sheet_names` 可选：缺省或空只扫描**当前可见** sheet（`sheet_state=visible`，按工作簿顺序）；隐藏/veryHidden sheet（如真实工作簿的隐藏 `Sheet1`）默认完全忽略，不解析、不报错、不写入；只有显式在 `sheet_names` 中点名隐藏 sheet 才允许读取（响应 `sheets_processed` 会列出实际处理的隐藏 sheet 名）。可传 JSON 数组字符串（推荐）、重复 form 字段或逗号/分号分隔；不存在的 sheet 422（`details.code="sheet_not_found"`、`details.sheet`），格式非法 422（`details.code="invalid_sheet_names"`）。指定后只处理所选 sheet（无论可见性）；完全空 sheet 忽略。
  - 未识别的 form 字段忽略（与现有上传风格一致）。
- 成功固定 200，契约响应：

```json
{
  "warehouse_id": 1,
  "file_name": "daily-needs.xlsx",
  "sheets_processed": ["Sheet1", "管电", "铁舾"],
  "rows_read": 98,
  "merged_rows": 58,
  "created": 58,
  "updated": 0,
  "unchanged": 0,
  "locked_preserved": 0,
  "assignments_updated": 12,
  "warnings": [
    {"sheet": "管电", "row": 3, "field": "配送资源1", "code": "assignment_unknown", "message": "第1组配送资源名称未匹配当前仓库启用资料"}
  ]
}
```

### 12.2 解析规则

- 用 openpyxl 读取 `.xlsx`（`data_only=True`）；损坏/非 xlsx 归档 422（`details.code="xlsx_invalid"`），不 500。
- 每个 sheet 忽略前导/中间完全空行，第一条非空行即表头行，必须同时含精确中文表头 `工程号`、`托盘号`；否则 422（`details.code="header_invalid"`，带 `sheet/row/field`）。表头前后空白可容忍；空 trailing 列忽略。
- 表头精确中文映射：
  `工程号→ship_no`、`分段号→section_no`、`托盘号→pallet_no`、`托盘名称→pallet_name`、`工单状态→work_order_status`、`申请人→applicant_name`、`部门→department`、`配送地址→delivery_address`、`联系人→contact_name`、`手机号→contact_phone`、`需求时间→demand_window_text`、`确认人→confirmed_by`、`完成时间→completed_at`、`确认状态→confirmation_status`。
- `工单状态` 与 `申请人` 之间的无表头列映射 `arrival_status`（不管该 sheet 是否有值；有值 trim，空为空）；显式 `现场状态`/`到货状态` 也映射 `arrival_status`。多个候选映射到同一字段 422。
- `配送资源N`/`配送员N`（N 正整数，不限 3，按列出现顺序成对收集）按编号配对；至少一方有值才算一组。未知非空表头、无表头但非现场状态列且含数据、重复映射字段、表头 NUL 均 422（`details` 带 sheet/行/字段/列/code），不静默丢列。
- 文本单元格按 trim 导入；数字/日期单元格转文本保持原意（整数不带 `.0`，日期 ISO 文本）；NUL 拒绝；长度按 3.1（`ship_no`/`pallet_no`/`section_no`/`pallet_name`/`department`/`delivery_address`/`demand_window_text` ≤255，`work_order_status`/`applicant_name`/`contact_name`/`contact_phone`/`arrival_status`/`confirmation_status`/`confirmed_by` ≤100），超长/类型/必填缺失/非法日期 422 带 sheet/行/字段。
- `completed_at`：Excel `datetime`/`date`/`time` 单元格按 `Asia/Shanghai` 解释并转 UTC 带时区 ISO 存储；文本 ISO 或可解析日期时间（含 `YYYY/M/D H:M` 等）同样转换，无时区按上海解释；不可解析 422（`details.code="invalid_timestamp"`）。
- 每行至少需 `ship_no`、`pallet_no`；缺任一律 422（`details.code="required"`）。`rows_read` = 所有已处理 sheet 的非空数据行数；`merged_rows` = 合并后的唯一行键数。

### 12.3 同一次导入的多 sheet 合并

- 行键 `(ship_no, pallet_no, demand_window_text)`（各 trim 后原值；空为 `null`）。相同键跨 sheet/重复行合并为一行，共同非空值一致则只算一行。
- 相同键的任一非空字段（含 `arrival_status`、`配送资源N`/`配送员N`）冲突时整体 422 `prewarehouse_daily_need_import_invalid`：`details.code="conflict"`，带 `sheet/row/field/conflict_with:{sheet,row}`；不写入任何行/历史/审计。
- 一个 sheet 有、另一个没有或为空的值取非空值；空值永不覆盖别 sheet 的非空值。

### 12.4 与已有行的匹配与 upsert（同一事务）

- 已有行键 = 同 `warehouse_id` + `(ship_no, pallet_no, demand_window_text)`（trim 值，`demand_window_text` 空用 `IS NOT DISTINCT FROM`）。无匹配新增：`application_status="DRAFT"`、`attempt_no=0`、`version=1`，不自动提交/审批；新行 `assignments` 按 12.5 写入（无合法分配为 `[]`）。
- 匹配 `DRAFT`/`REJECTED`：仅用导入的非空值更新 15 个内容字段；导入空串/空白/空单元格/缺列保留原值，人工补录的联系人/电话等不被清空；`assignments` 按 12.5；状态、`attempt_no`、`applications`、历史、审批/驳回原因保持，`REJECTED` 仍为 `REJECTED` 可后续重提。
- 匹配 `PENDING`/`APPROVED`：内容和资源/配送员完全锁定不更新；但 `work_order_status`、`arrival_status`、`confirmation_status`、`confirmed_by`、`completed_at` 5 个现场字段可接收导入非空值（空不清）。状态、尝试号、申请/审批/历史不变。锁定的内容/资源差异计入 `locked_preserved` 并产生 `locked_preserved` warning（不回显导入值）。
- 重复导入同一文件/同一行不重复新增；无实际存储变化计 `unchanged`，不追加历史、不递增版本；不因重导重置状态或清空历史。
- 不删除/不自动作废任何旧行、旧申请、旧历史；文件中没有的旧行原样保留。

### 12.5 资源/配送员导入匹配

- 每个导入 `(配送资源N, 配送员N)` 按当前仓库基础资料 `is_active=true` 的 `name` 做 trim 后精确匹配；名字不存在、停用、只填一方或歧义均未解析。只读基础资料，不修改资料。
- 同一仓库存在多个同名 active 记录时确定性不猜：该侧未解析并产生 `assignment_ambiguous` warning（测试已覆盖）。
- 只在 `DRAFT`/`REJECTED`（以及新行）且导入行至少有一个资源/配送员非空值时处理：能解析出 ≥1 组合法对时，用这些合法对按导入列顺序替换当前 `assignments`（重复的合法对按前序保留并产生 `assignment_duplicate`，坏对逐组 warning）；所有给定对都无法解析时保留现有选择（新行 `[]`）并产生 `assignments_preserved` warning，绝不用空数组清人工选择。
- 导入行完全没有资源/配送员非空值时保留现有 `assignments`（新行 `[]`）。`PENDING`/`APPROVED` 永不修改 `assignments`；其导入资源名与当前提交快照/当前展示不一致只计 `locked_preserved`。
- warning code 集合：`assignment_incomplete`、`assignment_unknown`、`assignment_inactive`、`assignment_ambiguous`、`assignment_duplicate`、`assignments_preserved`、`locked_preserved`。warning 固定 `{sheet,row,field,code,message}`，message 只给通用原因，不带原始资源/配送员名、联系人、电话或单元格原值。

### 12.6 计数口径

- `created`：按行键无匹配而新增的行数。
- `updated`：已有行实际发生存储更新的行数（`DRAFT`/`REJECTED` 内容或 `assignments` 变化；`PENDING`/`APPROVED` 5 个现场字段变化）。
- `unchanged`：已有行无任何存储变化且无 `locked_preserved` 差异的行数；新行不计 unchanged。
- `locked_preserved`：锁定的 `PENDING`/`APPROVED` 行中，非现场内容或资源/配送员与当前值有差异而被保留的行数；若该行同时更新了现场字段，可同时计入 `updated`（两项不是互斥口径）。
- `assignments_updated`：新增行写入至少 1 组合法分配的行数 + `DRAFT`/`REJECTED` 已有行按顺序比较 `(resource_id,worker_id)` 实际发生 `assignments` 替换的行数；空值保留或未解析不计数，锁定行不计数。
- `warnings`：响应数组；审计仅记录其数量。所有成功导入（即使全部 unchanged）写一条导入审计。

### 12.7 历史

- 新增行：`CREATED` 历史，`from_status:null`、`to_status:"DRAFT"`；`changes` 含全部内容字段 `{from:null,to}`、`source:"import"`，如写入了初始分配还含 `assignments:{from:[],to:[四个字段]}`。
- `DRAFT`/`REJECTED` 内容/现场变化：`UPDATED` 历史，`from_status`/`to_status` 均为当前状态（含 `REJECTED→REJECTED`），`changes` 为变更字段 `{from,to}` + `source:"import"`；`assignments` 实际替换另写一条 `ASSIGNMENTS_UPDATED`（`from`/`to` 为四字段数组 + `source:"import"`），同一行只递增一次 `version`。
- `PENDING`/`APPROVED` 现场字段变化：`UPDATED` 历史，`from_status`/`to_status` 均为当前锁定状态，`changes` 为现场变更字段 + `source:"import"`；不写 `ASSIGNMENTS_UPDATED`，不改 `application_status`/`attempt_no`。
- 所有历史 `actor_id`/`actor_name` 为导入登录用户；历史只追加，无改删 API。

### 12.8 审计与事务

- 动作：`SHIPYARD_PREWAREHOUSE_DAILY_NEED_IMPORTED`，每次成功导入一条（不按行刷多条）。`details` 含 `warehouse_id`（并附 `warehouse` 同值）、`file_name`、`sheets`（已处理 sheet 列表）、`rows_read`、`created`、`updated`、`unchanged`、`locked_preserved`、`assignments_updated`、`warnings`（数量）。不写电话、联系人、资源名/配送员名等 PII 或原始文件内容。
- 解析/校验/合并/冲突检查全部在写库前完成；随后锁仓库行并串行化同仓导入，锁定匹配日需行，全部新增/更新/assignments/历史写完后写一条导入审计，最后一次 `commit`。任一结构/冲突/审计/数据库失败整体 `rollback`，不留半批；不改变库存、出库、旧票货域。
- 不新增表/迁移；不保存原始文件；不提供导入批次列表/撤销/删除旧行；不自动提交/审批。

### 12.9 列表 `GET /daily-needs` 的 `assignments`

- 3.3 列表项新增 `assignments`，字段为 `resource_id/worker_id/resource_name/worker_name`，顺序同详情（`line_no` 升序）：`DRAFT`/`REJECTED` 当前选择取资料当前名称，`PENDING`/`APPROVED` 当前尝试提交快照名称，无则 `[]`。
- 批量按本页 `need_id` 取当前选择/快照（仅两次批量查询，无按项 N+1）；其余字段、筛选（`application_status/ship_no/pallet_no/q`）、分页、排序、权限、`total` 口径不变；列表仍不含 `applications`。

## 13. B229 日需列表筛选选项（只读）

### 13.1 `GET /daily-needs/filter-options?warehouse_id=<正整数>`

- 只读端点，权限/仓库隔离与 `GET /daily-needs` 相同：登录 + `shipyard-outbound` 页权 + 当前仓访问；匿名 401，无页/错角色 403，跨仓 403；`warehouse_id` 缺失/非正整数 422（与列表同口径）。不写库、不写审计。
- 成功 200，固定形状：

```json
{
  "warehouse_id": 1,
  "application_status": ["DRAFT", "PENDING", "APPROVED", "REJECTED"],
  "ship_no": ["H14", "H1405"],
  "pallet_no": ["P14", "P1405"]
}
```

- `application_status` 固定返回现有四态（顺序 `DRAFT/PENDING/APPROVED/REJECTED`，空仓也返回）；`ship_no`/`pallet_no` 来自该仓当前日需行，trim、去重、空值不返回、字典序稳定排序（空仓 `[]`）。不因筛选条件变化，不包含分页。

### 13.2 经典列筛选约定

- 日需列表沿用经典列筛选：同一参数重复值 OR（`application_status`、`ship_no`、`pallet_no`），不同参数 AND；空值忽略，非法状态/超长/NUL 422。
- `GET /daily-needs` 原单值调用保持兼容；`assignments`/`applications`/字段/分页/排序/权限/`total` 口径不变；`q` 保留兼容但前端不再作为主筛选。
- 日需导入默认只读可见 sheet 的修正见 12.1；其余 B226 导入规则不变。
