# B89 管理端 A–G 覆盖对照（用例 → spec）

基线：B88 后 `admin/e2e` 21 条；本批新增 73 条，默认套件共 94 条。
`x` 标记的 5 条是 `test.fail()` 明确记录的已知缺陷（见文末），其余均为正常断言。

## A 登录 / 导航 / 权限

| 编号 | 覆盖用例（spec） |
| --- | --- |
| A01 | `A01 错误密码停留登录页，错误提示在密码框下方且不泄露账号是否存在`（permissions-global.spec.js） |
| A02 | 既有 `角色 <admin/manager/outbound/viewer/receiver>：真实登录、仓库选择器与侧栏门禁`（roles.spec.js） |
| A03 | 同上角色矩阵；`A05/A09/A10` 补充只读角色无越权入口/中英切换/无 alert |
| A04 | 既有隐藏路径重定向（roles.spec.js：`/sales-orders`、`/cycle-counts`、`/settings`、`/inventory`、`/data/preferred-bins` 等）；新增 `A04 /dashboard 旧路径应重定向到默认落地页`（`x`：dashboard 未列入 HIDDEN_PATHS） |
| A05 | `A05 OUTBOUND/VIEWER 库存页只读…`（permissions-global.spec.js）；`I11 只读角色 OUTBOUND/VIEWER 无写入口且可查看列表、详情与盘点单`（inventory-actions.spec.js） |
| A06 | 既有 `B88 只读角色 OUTBOUND/VIEWER 在正式出库页看不到上传区与确认按钮…`（roles.spec.js）；`O10 只读角色 OUTBOUND/VIEWER：可下载原文件、查看照片与交接记录且无写入口`（outbound-actions.spec.js） |
| A07 | `A07 OUTBOUND/VIEWER/RECEIVER 越权写接口与无权页面接口返回 403 且数据不变`（permissions-global.spec.js）；既有越权 API 用例（roles.spec.js） |
| A08 | `A08 ADMIN/MANAGER 仓库选择器只显示可用仓库并随切换刷新看板与列表`（permissions-global.spec.js） |
| A09 | `A09 ADMIN/MANAGER/OUTBOUND/VIEWER/RECEIVER 中英文切换正常、无 raw key 且可切回中文`（permissions-global.spec.js） |
| A10 | `A10 ADMIN/MANAGER/OUTBOUND/VIEWER/RECEIVER 页面正常加载无未捕获异常且不出现 role=alert`（permissions-global.spec.js） |

## B 库存看板

| 编号 | 覆盖用例（spec） |
| --- | --- |
| I01 | `I01 看板汇总与票货列表数字与接口一致`（inventory-actions.spec.js） |
| I02 | `I02 库存筛选关键词船号状态区域临时存放与清空切换仓库恢复` + `I02 切换仓库后只看临时存放筛选应恢复未勾选`（`x`） |
| I03 | 既有 `拆票：只拆 1 托，原票少 1 托、新票存在`（business-chains.spec.js）；`I03 拆票负向校验：原因必填、整票拆空被拒绝且不改票货`（inventory-actions.spec.js） |
| I04 | `I04 改派：目标库位与原因必填，成功后库位和改派记录更新` |
| I05 | `I05 批量改派：清空选择后同船多选成功`、`混船确认返回不提交，继续后成功`、`部分失败时保留弹窗并列出失败票货` |
| I06 | 既有 `B88 ADMIN 在库存页创建隔离票并合格回库`、`B88 无隔离区时给出友好提示且不改票货`（inventory-quarantine.spec.js） |
| I07 | 既有 `隔离合格回库：隔离 1 件后从库存页合格回库`（business-chains.spec.js）；B88 创建后合格回库用例 |
| I08 | `I08 隔离退厂：原因必填，REJECT 后票货 CANCELLED 并记录原因` |
| I09 | `I09 盘点：区域必选、实盘未录全报错、保存提交后锁定` |
| I10 | `I10 盘点确认调整：有差异写入并提示 applied/skipped`、`I10 盘点取消：DRAFT/SUBMITTED 二次确认，返回不提交` |
| I11 | `I11 只读角色 OUTBOUND/VIEWER 无写入口且可查看列表、详情与盘点单`；A05 交叉核对 |

## C 船厂入库导入

| 编号 | 覆盖用例（spec: inbound.spec.js） |
| --- | --- |
| N01 | `N01 上传合法入库清单 xlsx → 预览行/汇总正确且状态为已解析` |
| N02 | `N02 确认入库单生成票货，重复/非已解析确认被拒并提示本地化错误` |
| N03 | `N03 缺船号绑定/区域时阻断并可跳到配置页，配置后可确认` |
| N04 | `N04 已解析清单作废需要原因并变为已作废，非已解析不可作废` |
| N05 | `N05 缺件申报支持已报工厂/补货在途，备注必填且限长` |
| N06 | `N06 票货照片空态/有图，以及非法、重复清单文件的本地化错误` |
| N07 | `N07 入库页控制台无错误，只读角色没有入库页入口` |

## D 到货验收单

| 编号 | 覆盖用例（spec: acceptance.spec.js） |
| --- | --- |
| C01 | `C01 上传真实验收单图片 → 字段/明细/警告正确并自动匹配送货单清单`（真实 OCR） |
| C02 | `C02 非法/过大图片与重复图片给出本地化错误且不新建记录` |
| C03 | `C03 验收单详情/差异同时覆盖无差异与有差异（含类型、数量、差额）` |
| C04 | `C04 修正字段/明细并保存，无变化与超长修正说明有提示` |
| C05 | `C05 差异单 OPEN/CLOSED/全部筛选，打开明细与票货行区域` |
| C06 | `C06 行编辑合格/不合格/原因，校验数量上限、无变化与已关闭` |
| C07 | `C07 关闭差异单覆盖两种处置与备注校验，关闭后不可重复关闭` |
| C08 | `C08 差异单回填取消不发请求，确认后成功提示并刷新` |
| C09 | `C09 验收单上传后刷新数据保持且控制台无错误` |

## E 正式出库

| 编号 | 覆盖用例（spec: outbound-actions.spec.js，除注明外） |
| --- | --- |
| O01 | `O01 手工出库清单：增删行、必填校验、提交生成 PARSED 清单` |
| O02 | `O02 正式出库清单上传：预览缺口、阻断时禁用确认并可跳转配置`（阻断清单在列表重新打开，见缺陷记录） |
| O03 | `O03 确认出库单：生成订单与整票任务，重复确认幂等且状态冲突有提示` |
| O04 | `O04 变更单：原因必填、生成子清单并支持父子跳转与关系展示` |
| O05 | `O05 作废 PARSED 出库清单：原因必填后 VOID 且不再提供确认入口` |
| O06 | `O06 订单/任务详情：行、区域、照片、交接记录与空态` |
| O07 | `O07 撤销出库：OUTBOUND 任务生成 ACTIVE 撤销单并重新入库` |
| O08 | `O08 撤销装车：LOADED 单据回到 OUTBOUND 且任务保持已出库`；既有装车闸门链（business-chains.spec.js） |
| O09 | `O09 退回入库：按票退回后票回 IN_STOCK，重复退回被拒`；既有退回链（business-chains.spec.js） |
| O10 | `O10 只读角色 OUTBOUND/VIEWER：可下载原文件、查看照片与交接记录且无写入口`；`VIEWER 查看出库照片应能加载图片`（`x`） |

## F 配置 / 基础数据 / 用户 / 审计

| 编号 | 覆盖用例（spec: settings-users-audit.spec.js） |
| --- | --- |
| S01 | `S01 船号绑定：新建、编辑、启停与重复冲突提示` |
| S02 | `S02 库位映射：新建、编辑、主映射切换与启停` |
| S03 | `S03 基础数据：仓库/库位/区域三 tab 加载、增删改与校验` |
| S04 | `S04 用户：新建与页面权限、编辑、重置密码、删除与不能删自己` |
| S05 | `S05 审计日志：加载、筛选、分页与只读无写入口` |
| S06 | `S06 主管：无基础数据/用户页且直接 URL 被拦截`；既有角色矩阵（roles.spec.js） |

## G 报表

| 编号 | 覆盖用例（spec: reports.spec.js） |
| --- | --- |
| R01 | 既有 `船厂报表依次切换六个 tab，全部请求走 /api/shipyard/reports/ 且无报错` |
| R02 | `R02 报表单 tab 请求失败被隔离，点击重试后仅该 tab 恢复` |
| R03 | `R03 OUTBOUND/VIEWER 侧栏不显示船厂报表入口`（2 条正常通过）；`R03 OUTBOUND/VIEWER 直接访问报表 URL 应重定向且报表 API 应返回 403`（2 条 `x`） |
| R04 | `R04 报表刷新与重新进入后数字与接口一致，空态与加载更多与接口一致` |

## 已知缺陷（均未改产品代码，按任务书以 `test.fail` 或报告记录）

1. **A04**：`/dashboard` 不在 `HIDDEN_PATHS`，直接访问不会重定向（`test.fail`）。
2. **I02**：库存页切换仓库时复位了搜索/船号/状态/区域，但没有复位“只看临时存放”（`test.fail`）。
3. **R03**：OUTBOUND/VIEWER 直接访问 `/shipyard-reports` 不重定向，7 个报表 API 返回 200（仅侧栏入口按角色隐藏）；两个角色各一条 `test.fail`。
4. **O10**：VIEWER 访问 `/api/shipyard/outbound/photos/<id>` 返回 403，票货/回单照片显示“图片无法加载”（`test.fail`）；OUTBOUND 正常。
5. **O02（报告记录）**：上传新清单时 `refreshFormalWorkspace` 用旧 `selectedFormalManifestId` 回填，第二次上传后预览会回到上一张清单；用例改从列表“查看”新清单来继续验证阻断界面。
6. **O06（报告记录）**：订单详情内打开“票货照片”时提示文案为“票货 的照片。”，缺少票号；照片本身正常显示。
7. **N07/C09（报告记录，已过滤）**：共享顶栏对 manager 也会请求 `/api/admin/system-info` 与 `/api/admin/warehouses`，后端返回 403，浏览器记为资源加载错误；用例断言无 JS 异常且无其他控制台错误，并过滤这两类预期 403。该行为为基线既有，非本批引入。

另：任务书 C07 要求“备注必填”，但契约/实现为备注可选、上限 500；用例按实现断言“处置值必选 + 备注上限 + 关闭后只读/不可重复关闭”，偏差已写入报告。
