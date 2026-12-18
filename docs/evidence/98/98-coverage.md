# F98 覆盖矩阵

| 验收点 | 证据 |
| --- | --- |
| 详情由页面底部改为浮窗，查看任务后加载并打开 | 单测 `F98 重复打开同一张出库单仍请求最新详情并聚焦浮窗` 断言 role=dialog、不在 section 内、内容在浮窗；E2E `F98 出库详情浮窗排版`、`F98 订单详情在宽浮窗中` 与截图 `outbound-detail-1440x900.png`、`outbound-detail-1280x800.png`；E2E `查看任务` 后断言 `modal-wide` 与 `.shipyard-order-detail` 可见 |
| 完整详情内容与权限/只读语义保留 | E2E O03/O06/O07/O08/O09/O10、VIEWER/OUTBOUND 及 roles 权限门禁回归；单测出库 96 项全部通过；详情内容：任务票货表、照片、退回记录、签收记录、回单照片、撤销入口 |
| 关闭按钮/遮罩/ESC 关闭后不残留 | 单测 `F98 订单详情在宽浮窗中，关闭按钮、遮罩与 ESC 关闭后不残留`；E2E `F98 订单详情在宽浮窗中`；截图 `outbound-after-close-1440x900.png`；关闭后 `role=dialog` 与 `.shipyard-order-detail` 数量均为 0 |
| 重复点击同一订单重新请求并显示最新/聚焦 | 单测 `F98 重复打开同一张出库单仍请求最新详情并聚焦浮窗` 断言 detail 调用 2 次与 activeElement=dialog；E2E `F98 关闭后重新打开同一张出库单仍请求最新详情并聚焦浮窗` 断言关闭后再次打开请求次数 +1 且 activeElement 含订单号 |
| 404 关闭浮窗、清空失效选中、刷新列表、表格附近提示 | 既有 F92 404 单测与 E2E `F92 查看任务 404` 回归；F98 排版用例通过 404 路由截图 `outbound-detail-404-1440x900.png`，断言 `dialogCount=0` 且 notice 可见 |
| 其他请求失败留在订单表附近、不打开空白浮窗 | 单测 `F98 查看任务加载失败不打开空白浮窗，提示留在订单表附近` |
| 浮窗内既有子弹窗行为不变，不互相覆盖 | 单测 `F98 浮窗内子弹窗按 ESC 只关闭顶层，再按一次关闭详情`；E2E O06/O07/O08/O09/O10 的照片、回单、撤销、退回等子弹窗回归 |
| 页面不再滚到底部查看 | 单测重复打开用例断言详情不在 section；E2E F98 关闭/打开用例断言 `.content` scrollTop 不因打开详情变化；排版指标 `contentScrollTop=0`、浮窗宽度约束；截图显示浮窗居中而非页尾 |
| 单测/ESLint | `98-tests.log`：52 files / 557 passed（基线 52/554，+3）；`98-lint.log`：改动 7 个前端/E2E 文件 `eslint_exit=0` |
| 构建与 8090 资产一致 | `98-build.log`：成功，JS `index-BhiVButx.js` 811,015 B / CSS `index-St6_QRQV.css` 26,654 B；`98-assets.txt`：本地/8090 名称、字节、SHA256 一致 |
| 默认 E2E 与数据库还原 | `98-e2e.log`：102 passed，无 test.fail，Playwright exit=0；8 项关键行数前后一致，restore exit=0；`98-db-baseline.txt` |
| Demo 套件与数据库还原 | `98-demo.log`：4 passed（1.1m），demo 后备份行数一致，restore exit=0；演示脚本已适配关闭浮窗后再切页 |
| 排版自评 1440×900 / 1280×800 | `98-layout-metrics.json` 与 5 张截图：1440 浮窗 1280×765、1280 浮窗 1216×680；表格无横向滚动、文档无横向滚动；长内容 17 行仅内容区纵向滚动、头部/底部固定；页面 `contentScrollTop=0` |
| i18n 计数（新增/更新） | 无新增 key；`98-i18n.txt`：zh=3006 / en=3006，onlyZh=0、onlyEn=0；关闭按钮复用 `common.close` |
| 范围/提交 | `98-scope.txt`：代码 8 文件清单与代码提交 `862a1ec`；`98-diff-stat.txt`、`98-diff.txt`；未改后端/迁移/小程序/依赖/STATUS.md；未推送 |
