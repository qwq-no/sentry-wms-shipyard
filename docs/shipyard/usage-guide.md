# 使用说明

> 面向验收、仓库管理员、现场操作和部署负责人。  
> 部署前的完整门槛见 [prelaunch-checklist.md](prelaunch-checklist.md)；生产监控/备份见
> [production-operations.md](production-operations.md)；恢复演练见 [recovery-drill.md](recovery-drill.md)。

## 1. 入口

系统分三端：

| 端 | 地址 / 打开方式 | 说明 |
| --- | --- | --- |
| 管理端（PC） | 本地 `http://127.0.0.1:8090` | React 页面，主管/管理员维护清单、查看库存、报表与审计 |
| API | 本地 `http://127.0.0.1:5000/api`，健康检查 `/api/health` | 管理端和小程序共用 |
| 微信小程序 | 微信开发者工具打开 `miniprogram/` | 现场收货、出库、装车、签收 |

本地当前由 `docker-compose.override.yml` 把管理端映射到 **8090**；仓库默认
`docker compose up -d` 的管理端是 **8080**（生产经反向代理/HTTPS 对外）。
本地服务状态可用 `docker compose ps` 和 `/api/health` 确认。

## 2. 演示账号（仅本地/测试）

种子账号见 [demo-users.md](demo-users.md)，本地演示口令为 `ShipyardDemo2026!`（以本地
`.env` 的 `SHIPYARD_DEMO_PASSWORD` 为准）。**生产禁止使用演示账号。**

| 账号 | 角色 | 管理端可访问页面 | 小程序首页卡片 |
| --- | --- | --- | --- |
| `demo_shipyard_admin` | `ADMIN` | 全部模块 | 收货 + 出库 |
| `demo_shipyard_manager` | `SHIPYARD_MANAGER` | Dashboard、入库/到货验收、船厂库存看板、船厂正式出库、船厂后台设置、审计日志 | 收货 + 出库 |
| `demo_shipyard_receiver` | `RECEIVER` | Dashboard、入库动态 | 仅收货任务 |
| `demo_shipyard_outbound` | `OUTBOUND` | Dashboard、库存、船厂库存看板、船厂正式出库 | 仅出库与装车 |
| `demo_shipyard_viewer` | `VIEWER` | Dashboard、库存、入库、船厂库存看板、船厂正式出库、审计日志（只读） | 无现场作业入口 |

角色、页面权限和仓库绑定是三道独立门禁：没有对应权限时，侧栏不显示入口（B77），
后端接口也返回 `403`；写按钮还受角色限制（如只读账号不显示“拆票/退回入库/撤销装车”）。

## 3. 管理端常用操作

- **船厂入库导入**：上传到货清单 Excel → 预览 → 确认生成清单/票货；
- **到货验收单**：查看/维护验收差异、少件处理；
- **船厂库存看板**：查在库票、改派区域、拆票、隔离处置、临时存放、盘点；
- **船厂正式出库**：导入正式出库清单或建手工单 → 确认分配任务；查看任务/照片/签收记录；
  对已装车单可“退回入库”“撤销装车”，装车确认后需先撤销装车才能撤销出库；
- **船厂后台设置**：船号/工程号/制作图绑定、区域管理；
- **船厂报表**：收货、未到货、出库、按船、差异账龄、盘点准确率、质量报表；
- **审计日志**：按仓库/实体/操作人查询写操作记录。

顶部仓库选择器对无 `warehouses` 页面权限的角色会回退到登录接口返回的默认仓库（B73）；
仓库隔离由后端作用域校验。

## 4. 小程序（现场）

### 登录与首页

- 打开小程序 → 输入**账号/密码**登录。API 地址不再由用户填写，只来自
  `miniprogram/config.js` 的 `defaultApiBase`（开发值为 `http://127.0.0.1:5000/api`）；
- 首页按账号的 `allowed_functions` 显示作业卡片：`shipyard_receive` → 收货任务，
  `shipyard_outbound` → 出库与装车；都没有时显示无权限提示。

### 收货流程（RECEIVER / 主管 / 管理员）

1. 首页进入“收货任务”；
2. 看到货汇总和清单列表，选择待收货清单，再选票货；
3. 逐托拍摄吊牌，OCR 识别打印字段并人工核对；同一张原图同时用于识别与留证；
4. 按票货确认实收数量；少件/差异按页面提示处理；
5. 弱网或提交中断时草稿/幂等键保留在原机，恢复后按“结果未确认”提示重试；不要重复新建。

### 出库流程（OUTBOUND / 主管 / 管理员）

1. 首页进入“出库与装车”，选择正式出库单和整票任务；
2. 按任务逐托拍摄吊牌、识别并确认整票核销；库存由服务端扣减；
3. 全部任务完成且无缺口后，由有权限账号做**装车确认**；
4. 签收在已装车单上登记（需要主管/出库员角色），可传回单照片；
5. 管理端可对已装车单执行退回入库/撤销装车；出库员在管理端只读，不能直接改单。

### 状态怎么读

- **清单状态**（清单卡片）：`PARSED` 待确认、`CONFIRMED` 待收货、`PARTIAL` 部分到货、
  `CLOSED` 已到齐、`VOID` 已作废；
- **票货状态**（展开清单后的票卡片）：`EXPECTED` 待收货、`PARTIAL` 部分到货、
  `IN_STOCK` 已入库、`QUARANTINED` 隔离待检、已分配/已出库/已取消/异常等；
- “未到货汇总”统计的是票层 `EXPECTED`/`PARTIAL`，与清单列表不是同一维度；
- 已到齐清单仍出现在“待收货清单”中是展示问题，分类筛选正在 B82 处理。

## 5. 部署前必须改的配置

1. **小程序 API 地址**：把 `miniprogram/config.js` 的 `defaultApiBase` 改为**正式 HTTPS
   API 地址**。当前值是本地开发地址，不能带上线；登录页已没有 API 地址输入（B81）。
2. **正式 AppID**：把 `miniprogram/project.config.json` 的 `appid` 从测试 AppID
   （当前 `wxc0ef75fa9d1e6bdb`）换成正式小程序 AppID，并补 `project.private.config.json`
   之外的发布配置。
3. **微信合法域名**：在小程序后台把正式 API 域名加入 `request` 与 `uploadFile` 合法域名，
   配好隐私声明、相机权限文案；正式环境不要依赖开发者工具的“不校验合法域名”。
4. **环境变量**：按 `README.md` / `.env.example` 生成生产 `.env`；密钥、数据库/Redis 口令、
   `BAIDU_OCR_API_KEY`/`BAIDU_OCR_SECRET_KEY` 均不入库、不进聊天。
5. **正式账号**：停用/不使用 `demo_shipyard_*`；给真实人员配角色、页面权限和
   `warehouse_ids`，逐个角色验证侧栏和仓库范围。
6. **生产编排**：用 `docker compose -f docker-compose.prod.yml -f docker-compose.ops.yml up -d`
   启动（管理端默认 8080，经 HTTPS 反向代理对外）；确认证书、CORS 白名单、管理端/API
   端口不对公网直接开放。
7. **上线门槛**：数据库迁移窗口、首次备份 + 恢复演练、照片容量估算、告警链路、真实 OCR
   与真机验收，按 [prelaunch-checklist.md](prelaunch-checklist.md) 逐项勾选；当前发布结论仍为
   **NO-GO**，任何一项外部依赖未完成都不能对外宣称可上线。

## 6. 常见问题

| 现象 | 排查 |
| --- | --- |
| 管理端打不开/白屏 | 先看 `http://127.0.0.1:5000/api/health` 和 `docker compose ps`；前端改动需重建 `sentry-admin` 并核对 8090 的 `index-*.js` |
| 登录后侧栏为空/页面不存在 | 当前账号没有该页面键，或 `/auth/me` 未取到 `allowed_pages`；先确认角色和页面权限 |
| 页面 403 / 写按钮消失 | 角色或仓库不匹配；VIEWER 只读、OUTBOUND 在管理端不能改单；这是预期门禁 |
| 小程序请求失败 | 检查 `config.js` 的 `defaultApiBase`、开发工具域名校验仅本地可关、后端是否启动；真机必须用正式 HTTPS 域名 |
| 拍照上传 415 | 照片格式/大小/解析失败；按页面提示重拍，确认用相机而非任意文件 |
| 提示“状态冲突/请刷新” | 单据/票状态已被别人改变，返回并刷新后重试，不要重复提交 |
| 页面登录 API 地址 | 当前版本已无此输入；改 `miniprogram/config.js` 即可 |

## 7. 相关文档

- [README](../../README.md)：快速启动、技术结构、验证命令；
- [HANDOFF](../../HANDOFF.md)：交接说明；
- [prelaunch-checklist.md](prelaunch-checklist.md)：部署前清单（含 8 条外部/必补项）；
- [production-operations.md](production-operations.md)：生产编排、监控、备份；
- [recovery-drill.md](recovery-drill.md)：恢复演练；
- [demo-users.md](demo-users.md)：演示账号与权限边界；
- 接口文档：`inbound-api.md`、`receipt-api.md`、`inventory-api.md`、`formal-outbound-api.md`、`photo-api.md`。
