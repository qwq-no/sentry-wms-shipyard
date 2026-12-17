# F97 覆盖矩阵

| 验收点 | 证据 |
| --- | --- |
| 票货详情显示预计后缀，空值显示未配置 | 页面数据测试 `receive-pallet-plan.test.js`；截图 `97-plan-390.png`、`97-plan-375.png` |
| 保留预计托盘数，既有字段/布局不回退 | 页面测试断言 `expected_pallet_count`；截图可见“预计托盘”与“预计后缀”并列 |
| 有后缀时显示目标后缀与本次未扫 | `receipt.test.js` 的 `scanProgress`/`nextSuffixText` 用例；`97-plan-*` |
| 预计后缀为空时旧进度/提示不变 | `receipt.test.js` 空后缀用例；既有收货流程测试全部通过 |
| `NOT_IN_PALLET_PLAN` 友好文案 | `notInPalletPlanText` 单测；`showLabelError` 页面单测；`97-label-error-390.png`、`97-label-error-375.png` |
| 确认失败显示缺/多后缀 | `receiptPlanErrorText` 单测；`receive-pallet-plan.test.js` 页面弹窗断言 |
| 无法解析时保留原错误 | 页面单测“keeps the original message when suffix details are absent” |
| 409/网络/拆票/幂等/不确定提交不回退 | 既有 `page-flows.test.js` 全部通过 |
| 长后缀列表不撑爆布局 | `97-long-list-390.png`、`97-long-list-375.png`；相关 wxss 换行规则 |
| 375/390 排版自评 | 模拟器逻辑宽度 390、375；详情、长列表、扫描列表（390）与错误弹窗截图；未见横向滚动或按钮不可达 |
| 单测回归 | `97-unit.log`：122 passed，fail 0 |
| 临时数据恢复 | `97-plan-restored.txt`：`SY-20261211-EA9D2D30B722||{}` |

说明：实际相机/OCR 与真实整票提交未在模拟器执行；页面逻辑用小程序单测和页面调用验证，后端校验由 B94 验收覆盖。
