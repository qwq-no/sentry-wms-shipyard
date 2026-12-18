# F111 测试覆盖

## 单测（55 files / 590 passed）

新增 `admin/src/test/shipyard-inbound-exceptions.test.jsx`（13 项）：

1. 默认按待处理加载，显示特征、数量、库位与处理信息，无票不伪造票货。
2. 状态和类型筛选按 B110 参数加载，空结果给出空态。
3. 列表失败可在范围内重试，错误不透传后端原文。
4. 点击行打开详情，展示特征、批次单据、扫描托盘照片与无票空特征。
5. 已处理记录只读展示处置信息，不显示处置入口。
6. VIEWER 可查看列表与详情但没有处置入口。
7. 未选择仓库时提示并且不请求列表。
8. 处置前二次确认：只提供允许的方法，备注必填且不超过 500 码点。
9. 提交处置成功后刷新列表与详情，并关闭确认浮窗。
10. 409 刷新列表与详情并提示状态已变化，保留确认浮窗与备注输入。
11. 普通失败保留弹窗与输入，不显示后端原文，也不触发刷新。
12. 列表 403、详情 404 与网络错误均本地化展示。
13. 切换仓库清理旧选择与旧数据，旧仓库迟到响应不覆盖新结果。

更新：

- `admin/src/test/admin-navigation.test.jsx`：白名单新增 `/shipyard-inbound-exceptions`；新增 1 项，验证 `inbound` 页键下 ADMIN/SHIPYARD_MANAGER/VIEWER 可见/可达，OUTBOUND/RECEIVER/USER 被拦截。
- `admin/src/test/sidebar-permissions.test.jsx`：ADMIN/manager/viewer 侧栏出现“入库异常处理”，OUTBOUND/RECEIVER/USER 不出现。

## E2E（默认套件 113 passed，无 test.fail）

新增 `admin/e2e/inbound-exceptions.spec.js`（4 项）：

1. T01 异常列表、详情与退回处置完整链路：公开 B101/B103 API 创建超收与无票异常；页面加载待处理列表、特征与空票货提示，打开详情和照片，二次确认选择“退回”并填备注，成功后列表/详情刷新、已处理只读；回读 B110 详情和 OPEN/PROCESSED 列表一致。
2. T02 排版：长品名/长规格/长单据号，1440×900 与 1280×800 检查列表、详情与确认浮窗，无横向滚动，输出截图与 `111-layout-metrics.json`。
3. T03 VIEWER 从侧栏进入页面，可看列表/详情，但没有处置入口，详情只读提示可见。
4. T04 RECEIVER 与 OUTBOUND 直达 `/shipyard-inbound-exceptions` 被拦截，侧栏无入口。

更新：

- `admin/e2e/roles.spec.js`：侧栏链接矩阵新增“入库异常处理”：ADMIN/MANAGER/VIEWER 可见，RECEIVER/OUTBOUND 不可见。
- 新增夹具 `admin/e2e/inbound-exception-helpers.js`：通过 B101/B103 公开 API 生成超收与无票异常并最终入账；E2E 运行后由 `tools/e2e_ui/run.ps1` 备份/还原开发库。

## 门禁

- `npm test`：55 files / 590 passed（`111-tests.log`）。
- `npm run build`：exit 0，JS `index-CMJhtEtF.js` 901,895 B / CSS `index-UCbd7VGC.css` 38,876 B（`111-build.log`）。
- ESLint：改动 JS 文件 9 个，exit 0（`111-lint.log`）。
- `tools/e2e_ui/run.ps1 -Mode host`：113 passed（2.6m），备份/还原 8 项行数前后一致（`111-e2e.log`、`111-db-baseline.txt`）。
- i18n：zh-CN 3,318 / en 3,318 叶子 key，onlyZh=0、onlyEn=0；新增 117 key（shipyardInboundExceptions 115 + nav 1 + fallback 1）（`111-i18n.txt`）。
- 8090 与本地 dist 的 JS/CSS 名称、SHA256 一致（`111-assets.txt`）。
