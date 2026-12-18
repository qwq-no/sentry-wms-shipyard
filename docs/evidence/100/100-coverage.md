# F100 测试覆盖

## 单测（53 files / 565 passed）

新增 `admin/src/test/shipyard-workbench.test.jsx`（6 项）：

1. 成功加载：四个主数字、异常明细与逾期待收货按字段映射（含只读无写调用、5 个快捷入口与 sr-only 标题）。
2. 接口失败显示错误与重试，点击重试后恢复。
3. 空数据或字段缺失时显示 0，不显示逾期提示。
4. 仓库切换重新请求并丢弃旧仓库的迟到响应。
5. 未选择仓库时提示先选仓库且不发请求。
6. 快捷入口沿用 NAV 可见性，只显示当前用户有权限的入口。

更新 `admin/src/test/admin-navigation.test.jsx`（新增 2 项、更新默认落地断言）：

- ADMIN/manager 默认落地 `/shipyard-workbench`，白名单增加工作台。
- 非主管角色不受工作台落地影响（OUTBOUND/VIEWER/USER 仍按原顺序落地）。
- 工作台只对 ADMIN/SHIPYARD_MANAGER 开放，OUTBOUND/VIEWER/RECEIVER 直达被拦截。

更新 `admin/src/test/sidebar-permissions.test.jsx`：

- ADMIN/manager 侧栏出现“工作台”；OUTBOUND/VIEWER/USER 不可见。

## E2E（默认套件 106 passed，demo 4 passed）

新增 `admin/e2e/workbench.spec.js`（4 项）：

1. 主管默认落地工作台，四个主数字/异常明细/逾期与快捷入口正确（数字与真实接口响应逐项比对）。
2. 工作台接口失败显示错误与重试，点击重试后恢复。
3. 非主管角色无工作台入口，直接访问被现有守卫拦截（OUTBOUND/VIEWER 回库存页，RECEIVER 回无页面提示）。
4. 工作台排版：1440×900 与 1280×800 无横向滚动且层级对齐（输出截图与 100-layout-metrics.json）。

同步更新既有落地页断言：

- `smoke.spec.js`、`roles.spec.js`、`permissions-global.spec.js`（A04/A08/A09/A10）、`settings-users-audit.spec.js`（S06）：ADMIN/MANAGER 默认落地改为工作台。
- `roles.spec.js` 侧栏可见/隐藏断言限定 `nav.sidebar`，避免工作台快捷入口“库存”与旧 WMS 侧栏标签同名误报。
- `e2e/demo/01-admin-全链路.spec.js`、`e2e/demo/02-manager-作业链.spec.js`：登录后落地断言改为 `/shipyard-workbench`。

## 门禁

- `npm test -- --reporter=dot`：53 files / 565 passed（`100-tests.log`）。
- `npm run build`：exit 0（`100-build.log`）。
- `npx eslint` 改动源文件及 E2E：exit 0（`100-lint.log`）。
- `tools/e2e_ui/run.ps1 -Mode host`：106 passed，备份/还原 8 项一致（`100-e2e.log`、`100-db-baseline.txt`）。
- demo：4 passed，备份/还原 8 项一致（`100-demo.log`）。
