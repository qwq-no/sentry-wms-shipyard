# F104 测试覆盖

## 单测（54 files / 576 passed）

新增 `admin/src/test/shipyard-inbound-stage2.test.jsx`（10 项）：

1. 加载批次与详情：批次来源/清单/到货/托数/状态，托盘特征、实际件数、质量/原因、照片、OCR 后缀、当前库位，候选票货特征与同特征稳定别名（不合并），只读加载不发写请求。
2. 分配保存：分类/候选票货/实际件数/修改原因，实际件数变化未填原因时本地拦截，保存成功后更新详情并启用最终入账。
3. 最终入账二次确认：提交前展示本批票货、托盘、合格/不合格/超收/无票/缺件数量，确认后调最终入账接口，结果区只读显示票货、合格托盘、异常单、缺件、无票与收货记录。
4. 已最终入账批次直接只读显示结果，不显示保存/入账写入口。
5. 只读角色不显示写入口。
6. 保存/最终入账冲突错误映射为中文提示（`inbound_scan_state_conflict`、`inbound_batch_finalized`）。
7. 批次列表加载失败重试、批次详情加载失败重试。
8. 未选择仓库时提示且不发请求。
9. 空批次显示引导下一步的空态。
10. 切换仓库清理旧批次/详情并请求新仓库数据。

更新 `admin/src/test/admin-navigation.test.jsx`：

- 白名单新增 `/shipyard-inbound-batches`（入库分组、`inbound` 页键、仅 ADMIN/SHIPYARD_MANAGER）。
- 新增 1 项：入库分配确认只对 ADMIN/SHIPYARD_MANAGER 开放，OUTBOUND/VIEWER/RECEIVER 直达被拦截。

更新 `admin/src/test/sidebar-permissions.test.jsx`：

- ADMIN/manager 侧栏出现“入库分配确认”；其他角色不可见。

## E2E（默认套件 109 passed，无 test.fail）

新增 `admin/e2e/inbound-stage2.spec.js`（3 项）：

1. T01 阶段 2 正常链路：公开 API 创建清单/批次/两托扫描 → 页面选择分类与候选票货、选择实际库位保存 → 预览并二次确认最终入账 → 结果只读；回读批次为 `FINALIZED`，票货/托盘结果一致。
2. T02 阶段 2 排版：三托、三候选票、长特征/长后缀；1440×900 与 1280×800 检查批次列表/详情/分配/确认浮窗，无横向滚动，输出截图与 `104-layout-metrics.json`。
3. T03 非主管角色（VIEWER）直达 `/shipyard-inbound-batches` 被重定向到库存页，侧栏无“入库分配确认”入口。

更新 `admin/e2e/roles.spec.js`：

- 侧栏链接矩阵新增“入库分配确认”：ADMIN/MANAGER 可见，RECEIVER/OUTBOUND/VIEWER 不可见。

新增测试夹具辅助 `admin/e2e/inbound-stage2-helpers.js`：

- 公开 API 创建阶段 1 清单/批次、上传扫描托盘、阶段 2 分配、回读批次；每次用唯一送货单/PO 使清单文件字节唯一，避免重复文件冲突。

## 门禁

- `npm test`：54 files / 576 passed（`104-tests.log`）。
- `npm run build`：exit 0，JS 869,504 B / CSS 33,309 B（`104-build.log`）。
- `npx eslint` 改动 JS 文件共 9 个：exit 0（`104-lint.log`）。
- `tools/e2e_ui/run.ps1 -Mode host`：109 passed（3.3m），备份/还原 8 项行数前后一致（`104-e2e.log`、`104-db-baseline.txt`）。
- i18n：zh-CN 3201 / en 3201 叶子 key，onlyZh=0、onlyEn=0（`104-i18n.txt`）。
- 8090 与本地 dist 的 JS/CSS 名称、SHA256 一致（`104-assets.txt`）。
