# F227 日需表每日导入 + 按真实列格式表内补录/申请

## 结论
- 仅改 `admin/**`（未改 api/miniprogram/迁移/契约/STATUS/台账）。
- 管理端全量测试：**65 files / 728 passed**（本批起点 64/702；新增 1 个测试文件 26 个用例）。
- 定向 ESLint：改动 JS/JSX 共 7 个文件，exit 0，无输出。
- `npm run build` 成功；产物：JS `index-BEd5uzDm.js` 1,105,413 B（1,105.41 kB，gzip 283.73 kB），CSS `index-B2U-tgLD.css` 86,807 B（86.80 kB，gzip 13.66 kB），dist 合计 1,420,462 B。
- 对比上一版 F222 证据（JS 1,076.38 kB / CSS 84.88 kB）：JS +29.03 kB、CSS +1.92 kB，来自新增导入面板、行内编辑/资源选择与中英文案，未见异常增大。
- 未跑真实浏览器/E2E（任务书明确本批不做，另行安排）；未重启服务、未迁移、未写开发库。

## 改动
- 新增 `admin/src/components/ShipyardDailyNeedsPanel.jsx`：日需表列表主面板
  - 导入主入口：`.xlsx` 文件选择、multipart `file` + 当前 `warehouse_id` 提交到 `POST /shipyard/prewarehouse/daily-needs/import`；上传中禁用/防双击、取消/切仓/卸载中止请求与序号隔离迟到响应；结果面板展示 created/updated/unchanged/locked_preserved/assignments_updated、处理 sheet、限高滚动 warnings 与草稿提示；成功后按当前已应用筛选/分页 GET 刷新，不本地造行。
  - 导入失败 400/401/403/409/413/415/422/5xx/网络/坏响应均为本地可读文案；不回显服务端原文/客户原值；422 只读取 `details` 中 sheet/行/字段做本地定位（兼容对象与数组），不自动重发。
  - 列格式：固定 21 个客户列真实顺序（工程号/分段号/托盘号/托盘名称/工单状态/现场状态/申请人/部门/配送地址/联系人/手机号/需求时间/配送资源1、配送员1…/确认人/完成时间/确认状态）；固定展示 3 组资源列，第 4 组起在配送员3后、确认人前追加；系统列靠右（申请状态、出库联动/关联出库单、驳回原因、更新时间、操作）。
  - DRAFT/REJECTED 行内编辑：内容 10 列可改并本地校验（必填/长度/NUL/trim），错误定位到单元格；资源/配送员为当前仓 active 基础资料下拉，可增删组、无 3 组上限；保存仅 PATCH 有改动内容 + PUT 有改动资源；提交申请/重新申请先保存再 `POST application/submit`，成功后 GET 刷新为 PENDING 只读、attempt+1、旧驳回/历史保留在详情；失败保留输入并本地提示；409 APPLICATION_LOCKED/NOT_EDITABLE 提示并刷新只读，409 ASSIGNMENTS_REQUIRED 行内提示不重试；401/403/404/422/5xx/网络本地提示；防双击、取消恢复服务端值。
  - 现场 5 列（工单状态/现场状态/确认人/完成时间/确认状态）任何申请状态下均可行内编辑并单独 `PATCH site-status`（只发改动字段、留痕由后端处理、不改变申请状态/内容/资源）；时间本地校验；提交前有未保存现场修改会被本地拦截。
  - 刷新/换筛选/分页/切仓丢弃未保存草稿，不把旧行输入写到新行；切仓/卸载中止在途请求并按序号隔离迟到响应。
  - 保留“手工补录”次级入口（原新增弹窗）；保留只读详情/历史/审批入口（详情组件未改，仅共享文案字段名更新）。
- 更新 `admin/src/pages/ShipyardPrewarehouseDailyNeeds.jsx`：移除旧列表面板与旧合并列，改用新组件；保留基础资料面板与标签页。
- 更新 `admin/src/utils/shipyardDailyNeeds.js`：新增行内内容/现场局部 PATCH 载荷构造（只含改动字段）、CSV 新列构造与导出联动文案辅助。
- 更新 `admin/src/utils/prewarehouseCsvExport.js`：`runPagedCsvExport` 支持按收集后的行计算列（`columnsForRows`），兼容既有调用。
- 更新 `admin/src/i18n/zh-CN.json`、`admin/src/i18n/en.json`：字段名按真实样例（工程号/现场状态/手机号/需求时间/配送地址等，中文与英文对应）、导入结果/warnings/错误、行内按钮、提示与校验文案；补齐中英文键。
- 更新 `admin/src/App.css`：导入结果面板、宽表横向滚动、行内输入/下拉/错误/操作区样式。
- 测试：新增 `admin/src/test/shipyard-prewarehouse-daily-needs-import-inline.test.jsx`（26 个用例）；适配 `shipyard-prewarehouse-daily-needs.test.jsx` 与 `shipyard-prewarehouse-csv-exports.test.jsx` 的新列/新文案断言。

## 测试覆盖（新文件 26 例）
- 导入权限/文件选择/非 xlsx 本地拦截/multipart 载荷/成功结果与 warnings/全 0 真实结果/防双击/取消/切仓迟到隔离/卸载与仓库隔离/失败状态本地文案与 422 本地定位/非法响应。
- 21 客户列顺序、现场状态映射、系统列靠右、第 4 组资源列插入位置、PENDING/APPROVED 内容只读与现场可改、CSV 新列与多组展开、中英文文案。
- DRAFT 行内校验/只发改动 PATCH/仅资源 PUT/提交顺序 PATCH→PUT→POST/成功后 GET 刷新只读；REJECTED 同 need 重新申请 attempt+1 旧驳回清空；取消修改、刷新/筛选/切仓丢弃草稿；409/422/5xx/网络失败保留输入与本地提示；提交防双击；本地空/不完整/重复/停用不可用校验；基础资料失败禁提交可重试；无可用资料禁提交；现场 5 列 DRAFT/PENDING/APPROVED 行内保存与校验。
- 补充上共享 utils 的 CSV 列测试与英文表头测试。

## 偏差 / 说明
- “添加一组”在行内当前已占满可见组列（至少 3 组）后可用；前 3 组始终提供可操作的空下拉，避免空槽位造成不完整组；第 4 组起通过“添加一组”追加列。无 3 组上限。
- 任务书未规定的接口字段以 B226 已同步契约为准：导入成功固定 `POST /daily-needs/import` 200，响应计数/ warnings 结构按契约 12.1；422 `details` 为对象（兼容数组），前端只取 sheet/row/field 做本地定位，不展示 message/value 原文。
- 现场列编辑后若未点“保存现场”就点提交，行内提示先保存现场，避免刷新时静默丢失现场修改。
- 字段中文名/历史 key 文案同步更新（如 船号→工程号、到货状态→现场状态、联系电话→手机号、需求时间窗→需求时间），详情与历史中的标签随之使用真实样例口径；无后端配合需求。

## 证据文件
- `227-tests.txt`：全量测试摘要与新增文件计数。
- `227-build.log`：构建原始输出。
- `227-eslint.log`：定向 ESLint 结果（无输出即通过）。
