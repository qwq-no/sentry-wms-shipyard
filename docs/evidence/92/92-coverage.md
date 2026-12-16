# F92 验收覆盖对照

| 任务书要求 | 实现 / 测试证据 |
| --- | --- |
| 正式出库页三个 tab、默认出库清单、只渲染当前 tab | `ShipyardOutbound.jsx`；单测 `F92 默认只渲染…`；E2E `F92 出库页默认显示清单 tab…`；截图 `92-tabs-manifests.png`、`92-tabs-orders.png` |
| 操作提示就近，切 tab 不串提示 | notice 带 scope（manifests/orders/detail/reversals）；单测 `F92 清单 tab 的提示不会显示在其他 tab`；E2E 同上；截图 `92-local-notice.png` |
| 查看任务可靠、重复点击有响应 | `openFormalOrder` 每次递增 `orderViewNonce`，详情 section 加 `tabIndex=-1` 并 scroll/focus；单测 `F92 重复点击同一张出库单仍滚动并聚焦详情`；E2E `F92 重复点击…` |
| 查看任务 404 自动刷新并就近提示 | `openFormalOrder` 对 404 清详情、重载列表、显示本地化提示；单测 `F92 查看任务 404…`；E2E `F92 查看任务 404…`；截图 `92-order-404.png` |
| 0 任务旧单准确说明 | `shipyardOutbound.detail.empty` 中英文案；单测 `F92 0 任务旧单显示准确说明…`；E2E O06 空态断言 |
| O02 连续上传预览指回新清单 | 上传后只刷新列表不重取旧详情；单测 `F92 O02 连续上传两张清单后预览必须指向第二张`；E2E O02 移除旧 workaround |
| O06 照片弹窗标题带票号/单号 | 任务照片标题 `票货照片 · {{ticketNo}}`；回单照片标题 `回单照片 · {{orderNo}}`；单测 O06 标题断言；E2E O06/O10 标题与说明断言 |
| A04 /dashboard 隐藏路径 | `navigation.js` HIDDEN_PATHS 加入 `/dashboard`；单测 A04；E2E A04 正常断言 |
| I02 切换仓库复位临时筛选 | `ShipyardInventory.jsx` 增加 `setTemporaryOnly(false)`；单测 I02；E2E I02 移除 test.fail |
| R03 直达路由按导航可见性拦截 | `navigation.js` `canAccessPath` + `App.jsx` `PageAccess`；单测 R03 路由矩阵；E2E R03 OUTBOUND/VIEWER、S06、N07 |
| O10 VIEWER 照片读取 | B91 后端已放开；前端无额外权限改动；E2E O10 对 OUTBOUND/VIEWER 都校验图片 naturalWidth |
| 单测/E2E/demo/构建/i18n | 见 `92-tests.log`、`92-e2e.log`、`92-demo.log`、`92-build.log`、`92-i18n.txt`、`92-lint.log` |
| 审计页本批不改 | 未改 `AuditLog` 相关源码；截图 `92-audit.png` 仅作对照 |
