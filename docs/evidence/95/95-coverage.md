# F95 覆盖对照

| 任务书要求 | 覆盖 |
| --- | --- |
| 入库票货显示 expected_pallet_count / expected_tag_suffixes，空值明确 | 单测：票货区显示预计托盘数与后缀，空值明确显示未配置和无；N08 校验空态与成功值；截图 `95-inbound-plan-1440.png`、`95-inbound-plan-1280.png` |
| 仅 EXPECTED/PARTIAL 且有权限显示维护入口 | 单测：EXPECTED/PARTIAL 显示、IN_STOCK 隐藏、RECEIVER 隐藏；N08 使用 MANAGER |
| 维护弹窗数量/后缀、空值清空、本地校验 | 单测：弹窗预填与非法数量/后缀/重复/数量不一致拦截；成功提交正确 body；留空提交 null/[] |
| 成功刷新、错误本地化 | 单测：成功后详情 GET 刷新、成功提示、409 ticket_state_conflict 本地化并保持弹窗；N08 真实 API 200 后行内值更新 |
| 差异单按处置结果给后续入口/说明 | 单测 8 项：OPEN、QUARANTINED、REPLENISHED、RETURNED、ACCEPTED、ADJUSTED、TICKET 行、MATERIAL 行；E2E C10 覆盖 QUARANTINED/REPLENISHED/RETURNED；截图 `95-acceptance-quarantined-1440.png`、`95-acceptance-replenished-1440.png` |
| ticket_id 显示并可定位；无 ticket_id 不伪造 | 单测：TICKET 行链接 `/shipyard-inbound?manifest_id=m-1&ticket_id=t-1`；MATERIAL 行无链接；入库深链单测目标票货标记；截图/手工验证深链自动打开 |
| QUARANTINED 跳库存、REPLENISHED 跳入库、不自动改库存 | 单测链接 href；E2E C10 链接 href；代码无任何库存写请求 |
| B94 审计动作文案 | `audit.test.js` 覆盖动作分类与中英标签；audit.js 词表 40 项 |
| 保留既有行为（筛选/分页/关闭/编辑/权限） | 原有用例全量通过；E2E C05/C06/C07/C08/C09 保留并通过；无 test.fail |
| i18n 中英同步 | `95-i18n.txt`：2989/2989，parity 0；i18n 全量测试通过 |
| 单测/E2E/构建/ESLint/资产一致 | `95-unit.log`、`95-e2e.log`、`95-build.log`、`95-lint.log`、`95-assets.txt` |
| 排版自评（1440×900、1280×800） | `95-layout-metrics.json` 全表无 overflowX；截图 8 张；发现并修复维护弹窗字段横排挤压；差异详情层级/滚动检查通过 |
| 证据目录 | 测试/构建/E2E/i18n/范围/diff/summary + 截图 + 版式指标 |
