# F90 覆盖对照（M01–M15）

回归入口：`miniprogram/e2e/run.js`；证据：`90-run.json` / `90-run.log` / `90-run.jsonl`。

| 编号 | 用例函数/名称 | 关键断言 | 证据 |
| --- | --- | --- | --- |
| M01 | `M01 登录、角色与首页工作卡` | 密码错误留在登录页；5 个演示角色逐一真实登录；`allowed_functions` 与首页收货/出库卡一致；VIEWER 空态 | `m01-home-receiver.png`、`m01-home-viewer.png` |
| M02 | `M02 收货汇总与 5 个分类 tab` | 默认待收货；5 个 tab 切换；清单数量/状态与 API 一致；空态；退出重进后仍默认待收货 | `m02-receive-list.png` |
| M03 | `M03 打开清单与票货任务列表` | 目标票号/状态/PARTIAL 数量/继续收货入口；已到齐清单无可收货入口；已作废空态 | `m03-ticket-list.png` |
| M04 | `M04 缺件申报必填、超长校验与状态更新` | 空备注拦截；501 字被截断或提交校验拦截；提交后 API `shortage_status=REPORTED`，审计含备注 | `m04-shortage-sheet.png` |
| M05 | `M05 真实 OCR 拍吊牌、原图预览与错配拒绝` | 真实 OCR 识别 `1-3`，返回真实 photo/recognition ID；点击扫描照片触发预览；错配图被拒绝且不增加扫描行/已收数量 | `m05-scan-row.png`、`m05-after-mismatch.png` |
| M06 | `M06 扫描行拆库位、换库位、取消与移除` | 选择/更换拆分库位；取消后清除 `bin_path`；移除后进度回到票面已有 2 托；可重新识别同一托 | `m06-bin-picker.png` |
| M07 | `M07 数量差异必填与整票收货（含幂等重放）` | 6 件少收无原因被拦截；7 件收满成功；同一 `idempotency_key` 重放返回同结果，累计仍 12 件 | 运行日志 `M07`、`90-run.json` 的 `receipt` 夹具 |
| M08 | `M08 收货后分类与审计核对` | 票 IN_STOCK、清单 CLOSED、审计 `SHIPYARD_TICKET_RECEIVED` 含 `1-3`；页面切到已到齐 | `m08-closed-list.png` |
| M09 | `M09 出库单列表、筛选与任务信息` | 打开 PENDING 出库单；待出库/已完成/全部筛选；任务状态、托盘后缀、存放区域 | `m09-outbound-list.png` |
| M10 | `M10 真实 OCR 两托核验与整票出库` | 出库员无异常入口；错配图拦截；1-1/1-2 真实 OCR；拍齐后才可确认；任务 OUTBOUND、库存归零、审计 | `m10-task-scans.png` |
| M11 | `M11 主管逐托异常放行并确认出库` | 主管对两托逐一填原因并拍 PALLET/AREA/EXCEPTION 三张；确认整票出库；逐托异常审计 | `m11-exception-ready.png` |
| M12 | `M12 整单装车与缺口提示` | 缺口单无装车按钮；正常单确认装车后 LOADED、装车备注进审计 | `m12-shortage-order.png`、`m12-loaded.png` |
| M13 | `M13 登记签收、回单照片与重进可见` | 签收人必填；回单照片可选上传；API/审计签收记录；退出重进仍可见 | `m13-handover-form.png`、`m13-handover-record.png` |
| M14 | `M14 无权限角色无入口且直接路由被拒` | OUTBOUND 首页无收货卡、直接进收货被拒；RECEIVER 首页无出库卡、直接进出库被拒 | `m14-direct-receive-denied.png` |
| M15 | `M15 OCR 失败与网络失败本地化提示` | OCR 502 显示可读中文且无 `ocr_provider_error`/`502`；接口 503 显示中文提示且汇总降级 | `m15-ocr-failure.png`、`m15-network-fallback.png` |

## 演示视频

| 视频 | 脚本调用 | 时长 | 字节数 |
| --- | --- | --- | --- |
| `05-receiver-收货.mp4` | `videos.js` 收货链路 | 36.9 s | 268,179 |
| `06-outbound-整票出库-装车-签收.mp4` | `videos.js` 出库/装车/签收 | 45.2 s | 341,118 |
| `07-manager-异常放行.mp4` | `videos.js` 主管异常放行/装车 | 32.8 s | 225,652 |

视频本体位于 `.run/demo-videos/`（未入库）；机器可读清单见 `90-videos.json`。
