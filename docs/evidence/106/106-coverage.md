# 106 覆盖说明（小程序收货页三级拆分）

## 单测

命令（Node v24 环境下目录参数不受支持，使用等价 glob；Node 20.19.0 可直接 `node --test tests`）：

```text
node --test "tests/*.test.js"
```

结果：**139 passed / 0 failed**（基线 122，新增 17；无删除测试文件）。日志见 `106-unit.log`。

新增 `tests/receive-navigation.test.js` 覆盖：

- 到货清单 → 票货任务（`manifest_id` 参数、无 id 拦截）
- 到货清单首次 `onShow` 不重复请求、返回时刷新汇总与清单
- 票货任务缺 `manifest_id` 提示并返回；404/403 本地化提示并返回；其他错误保留内联重试
- 票货任务返回时刷新清单详情
- 票货任务 → 正在收货（`manifest_id` + `ticket_id`）；不可收货票拦截
- 卡片内“报工厂”使用 `catchtap`，不触发跳转
- 正在收货缺 `manifest_id`/`ticket_id` 提示并返回；票货不存在/无权限/清单内缺失提示并返回
- 正在收货进入时恢复匹配草稿、清理其他票草稿和陈旧提交编号
- 三个页面标题分别为“到货清单 / 票货任务 / 正在收货”；旧清单页不再堆叠票货任务/正在收货区块

原有用例迁移：

- 工作台用例（扫描/OCR、数量、差异、拆库位、缺件、草稿恢复、幂等重试、成功/冲突分支）迁移到 `pages/receive-work/index.js`
- 清单分类/汇总/下拉刷新用例保留在 `pages/receive/index.js`
- 票货卡片/缺件报送用例迁移到 `pages/receive-tasks/index.js`
- 原“收货成功刷新汇总”断言改为：工作台成功返回票货任务并清理草稿 + 到货清单 `onShow` 刷新汇总/清单
- 原“提交中拦截切换票货”改为在票货任务页拦截跳转并保留提交编号

## E2E

命令：`miniprogram/e2e/run.ps1`（M01–M15）。

结果：**M01–M15 全部 PASS（15/15）**；脚本退出码 0；开发库 `sentry` 备份/还原 14 张表行数一致。日志见 `106-e2e.log`、`106-run.json`、`106-run.jsonl`。
