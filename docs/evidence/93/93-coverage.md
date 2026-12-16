# F93 覆盖与证据索引

## 计划条目 → 实现 / 证据

| 计划条目 | 实现 | 证据 |
| --- | --- | --- |
| 去掉旧「商品历史」默认入口 | `AuditLog.jsx` 移除 tab 与 `ItemHistoryView`，默认直接渲染全量审计流水 | `93-audit-default.png`、`93-e2e.log` S05 |
| 动作可读：`SHIPYARD_*` 中英标签、未知回退 | `admin/src/audit.js` 列出全部 39 个后端 `SHIPYARD_*` 动作（另含 39 个旧 WMS 动作），未知动作回退原始码；`AuditLog.jsx` 通过 i18n 渲染标签，`title` 保留原始码 | `93-coverage.md`、`93-tests.log`（audit helpers / page） |
| 动作筛选可选船厂动作 | 下拉按「船厂动作 / 旧 WMS 动作」分组，`option value` 为原始 `action_type` | `93-audit-filter.png`、`93-e2e.log` S05 |
| 实体可读 | 11 个 `shipyard_*` 实体类型中英标签；`extractAuditBusinessId` 从 `details` 按优先级递归提取业务号（含 `after`、`applied` 嵌套） | `93-audit-default.png`、`93-audit-filter.png`、`93-audit-detail.png` |
| 不把 `entity_id=0` 当业务号 | 仅在无业务标识且 `Number(entity_id) > 0` 时显示 `#id`；否则显示实体标签 + details 标识 | `93-tests.log`、`93-audit-detail.png` |
| 保留筛选/分页/排序/详情/只读 | `FullAuditLogView` 原有查询参数、清除、分页、排序、详情 JSON、只读约束不变 | `93-e2e.log` S05 |
| i18n 中英同步 | 新增 `audit.actionGroups.*`、`audit.actions.*`、`audit.entities.*`，中英各 2,951 个叶子 key，parity 0/0/0/0 | `93-i18n.txt`、`93-tests.log` i18n-keys |
| S05 更新 | 默认流水、无 SKU 阻塞、用户筛选/清除、分页、动作筛选、行中文动作/实体/业务号、详情弹窗、只读 | `93-e2e.log` |
| 单测 | 新增 `audit.test.js`（5）与 `audit-log.test.jsx`（3），更新 `i18n-pages.test.jsx`；全量 50 文件 / 525 通过 | `93-tests.log` |
| 演示视频重录 | 4 条 demo 通过（webm 重录；ffmpeg 转出 4 个 mp4），审计页演示显示新流水 | `93-demo.log`、`93-demo-videos.json`、`93-video-*.png` |
| 构建与部署 | `npm run build` exit 0；重建并替换 `sentry-admin`，8090 资产名与 SHA256 与本地 `dist` 一致 | `93-build.log`、`93-assets.txt` |
| 库还原 | E2E wrapper 自动还原 8 项；demo 后从同一备份还原并核对基线表 | `93-db-baseline.txt`、`93-e2e.log` |

## 说明

- 旧 `audit.*`（SKU 商品历史）文案 key 按任务书「不动没关系」保留，页面已无入口；新增并使用的 key 均中英同步。
- 未改后端、接口、权限模型、迁移、依赖、`miniprogram/**`、`STATUS.md`；未推送。
- 单元全量首轮出现 1 次 `shipyard-outbound.test.jsx › 子单详情显示来源并可回到父单` 加载竞态失败；单独复跑与全量复跑均通过（最终 50/525）。
- E2E 走 `run.ps1 -Mode host`（本机 Playwright 镜像不可用），97 passed，无 `test.fail`。
- 视频文件保留在 `admin/.run/demo-videos/`（不入库）；证据目录只放 JSON、关键帧与截图。
