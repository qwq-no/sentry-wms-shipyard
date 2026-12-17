# F96 覆盖矩阵

| 验收点 | 证据 |
| --- | --- |
| Bins 列表不点开可见票货数/托盘数/在库数量，保留原管理行为 | 单测 `bins-shipyard.test.jsx` 列表断言；E2E `B96`；截图 `bins-list-1440.png`、`bins-list-1280.png`；`96-layout-metrics.json` 显示表格无横向溢出 |
| Bins 无占用显示 0 / 清晰空态 | 单测“shows zeros when a bin has no occupancy”；B96 真实占用；无占用详情的空态单测 |
| Bins 占用加载失败/403 不卡死、不误显示旧 inventory | 单测“keeps the list usable when occupancy is forbidden and retries locally”；详情 403 单测；页面局部错误 + 重试 |
| Bins 详情改用船厂票货/托盘占用，移除旧 SKU 块 | 单测详情断言、E2E `B96` 断言列头无 SKU、无“库存信息”，并记录旧 `/api/admin/bins/<id>` 请求为空；截图 `bins-detail-1440.png`、`bins-detail-1280.png` |
| 仓库切换清空旧占用并按新仓库重取 | 单测“reloads occupancy for the newly selected warehouse and drops the old row” |
| 区域/库位命名统一 | `zones` i18n 与页面改为“区域”；E2E S03 使用“区域/新建区域/编辑区域/删除区域”；截图 `zones-1440.png`、`zones-1280.png`；既有术语单测通过 |
| 重复标题清理 | PageHeader `hideTitle` + `.sr-only`；单测断言 `库位`、`船厂库存看板` 标题为 `sr-only`；`96-layout-metrics.json` 中所有截图 `visiblePageTitle` 为空 |
| 件数整数展示 | `shipyardDisplay.test.js` 覆盖 6.000→6、12.500→12.5、0.000→0、负数与文本回退；页面单测与 E2E N01/C03/C05/C06/I01 断言更新；截图 `inventory-*`、`reports-*` 等 |
| 非件数字段不误格式化 | 盘点差异字段保持原始字符串；测试仍断言 `4.000` 盘点差异数量；时间/百分比等未改用数量格式化 |
| 库存状态可读标签且保留原码 | 单测 `shipyardDisplay.test.js` + Inventory 页面断言 `部分到货` 的 `title=PARTIAL`；E2E I01 断言状态标签与 title |
| 中英文 i18n 同步 | `96-i18n.txt`：zh=3006 / en=3006，onlyZh=0，onlyEn=0；`shipyardDisplay.test.js` 覆盖英文状态标签 |
| 单元/构建/资产一致 | `96-unit.log`（52/554）、`96-build.log`、`96-assets.txt`（8090 名称与 SHA256 一致） |
| E2E 回归与数据库还原 | `96-e2e.log`：100 passed，Playwright exit=0，restore exit=0，关键行数前后一致 |
| 排版自评（1440×900、1280×800） | `96-layout-metrics.json`、`96-screens.log` 与 18 张截图；详情弹窗由 480px 调整为 820px 后无表格溢出 |
| dev 库基线 | `96-db-baseline.txt`：关键行数与 F95 基线一致 |
