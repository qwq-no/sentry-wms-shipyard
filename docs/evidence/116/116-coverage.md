# F116 覆盖与验证

| 任务书项 | 实现 | 验证 |
| --- | --- | --- |
| 删除旧验收页/路由/导航/快捷入口/fallback/i18n/测试/E2E | 删除 `ShipyardAcceptance`、路由与导航、`LANDING_ORDER`、i18n 段及专用测试/E2E；旧路径重定向 | `admin-navigation.test.jsx`、`sidebar-permissions.test.jsx`、`retire-legacy-admin.spec.js`、`roles.spec.js` |
| 库存只保留查询/改派/盘点 | 删除拆票、隔离创建/释放组件与入口、隔离列/筛选、`QUARANTINED` 选项与文案 | `shipyard-inventory.test.jsx`、`inventory-actions.spec.js`、`permissions-global.spec.js` |
| 入库保留清单流程与票货查看 | 删除 pallet-plan/shortage 按钮、弹窗、列与调用；保留上传/预览/确认/作废、票货与照片空态 | `shipyard-inbound.test.jsx`、`inbound.spec.js` |
| Zones 移除旧类型 | 类型下拉只保留 RECEIVING/STORAGE/PICKING/STAGING/SHIPPING | `zones-types.test.jsx`、`settings-users-audit.spec.js` |
| 工作台对齐 B114 | 使用 `open_inbound_exceptions`/`active_reversals`；明细「入库异常/撤销中」；新增入库分配确认/入库异常快捷入口 | `shipyard-workbench.test.jsx`、`workbench.spec.js`、`retire-legacy-admin.spec.js` |
| 报表对齐 B114 | 删除 aging 页签/请求/列/空态；汇总文案改为「未处理入库异常」；质量删除错件次数 | `shipyard-reports.test.jsx`、`reports.spec.js`、`retire-legacy-admin.spec.js` |
| 审计旧标签清理 | 删除旧验收/旧差异/旧拆票/旧隔离动作与旧实体标签；补齐当前新入库流程动作/实体标签 | `audit.test.js`、`audit-log.test.jsx`、`settings-users-audit.spec.js`、`retire-legacy-admin.spec.js` |
| 旧接口不再被 mock 成功 | 删除旧 API helper、旧 E2E 断言与旧弹窗；单测不再 mock 旧验收/差异/拆票/隔离/预计托盘接口 | 全套单测 + `rg` 范围检查 + full E2E |
| 构建/ESLint/i18n/8090 | 构建 exit 0；变更文件 ESLint 0 error；语言包 3,027/3,027；8090 SHA256 一致 | `116-build.log`、`116-lint.log`、`116-i18n.txt`、`116-deploy.log` |
| 证据从简 | 工作台、报表、库存、入库 1440×900 截图 + 工作台 1440/1280 排版指标 | `docs/evidence/116/` |

说明：`116-lint.log` 是本次变更 JS/JSX 文件的 ESLint 输出；全仓 `npm run lint` 仍有历史页面既有错误，未在本批扩大范围处理。
