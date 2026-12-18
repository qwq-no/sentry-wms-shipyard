# F90 交付摘要

## 结论

- `miniprogram/e2e/run.js` 真实模拟器自动化跑通 **M01–M15，15/15 PASS**。
- 3 条演示视频已实际录制（非静态图拼视频），位于未入库目录 `.run/demo-videos/`。
- 小程序单测 **122 passed**（F97 基线 122，不退化）。
- 最终验证：`90-run.json` / `90-run.log`；视频验证：`90-videos.json` / `90-videos.log`；覆盖对照：`90-coverage.md`。

## 验证数字

- 真实 OCR：M01–M15 最终运行 **6 次**（收货有效 2 次、收货错配 1 次、出库错配 1 次、出库有效 2 次）；视频最终运行 **3 次**（收货 1 次、出库 2 次）。两次运行共 9 次。M15 的 OCR 502 / 接口 503 为 mock 响应，不计真实调用。
- 数据库备份/还原：每次运行前对 `sentry` 做 `pg_dump -Fc`，结束后强制 `pg_restore`，并核对 14 张关键表行数一致；客户端失败也会还原。
- M01–M15 运行后（还原前）新增：照片 13、识别 6、标签异常 1、收货 1、托盘 1、出库单 3、出库任务 2、出库确认 2、异常托 2、装车 1、签收 1、审计 16；还原后全部回到运行前基线。
- 视频运行后（还原前）新增：照片 9、识别 3、收货 1、托盘 1、出库单 2、出库任务 2、出库确认 2、异常托 2、装车 2、签收 1、审计 13；还原后全部回到运行前基线。

## 改动范围

- `miniprogram/package.json`：新增 E2E/视频脚本和 `miniprogram-automator` 开发依赖。
- `miniprogram/package-lock.json`：锁定上述依赖。
- `miniprogram/e2e/**`：自动化入口、API/页面辅助、备份还原运行脚本、录屏脚本、5 张夹具图片与生成脚本、运行说明。
- `docs/evidence/90/**`：运行日志/JSON、截图、覆盖对照、视频清单、本摘要。
- 未改 `miniprogram/pages/**`、`miniprogram/utils/**`、`admin/**`、`api/**`、迁移、`STATUS.md`；未推送。

## 夹具与 OCR 方式

- 夹具：`label-H9909-1-3.png`、`label-H9909-mismatch.png`、`label-H415E5CF-1-1.png`、`label-H415E5CF-1-2.png`、`acceptance-DN-559368D6.png`，由 `fixtures/make_images.py` 生成并入库。
- 真实拍照入口由 mock `wx.chooseMedia` 提供；脚本先将 PNG 原始字节写入小程序沙箱 `wx.env.USER_DATA_PATH`，再由页面真实 `wx.uploadFile` 调用后端标签识别和百度 OCR。出库确认时批次号与库存再次由后端校验。
- `wx.showToast`、`wx.showModal`、`wx.previewImage` 以记录型 mock 替代，避免原生弹窗阻塞自动化；模态文案仍来自产品页面。
- 因此模拟器未驱动真实摄像头/原生相机，但 OCR、照片 ID、识别 ID、后续出库/收货状态和审计均来自真实调用。

## 偏差与观察

1. 登录密码错误时，小程序全局 401 分支的 toast 为“登录已过期，请重新登录”，不是“用户名或密码错误”；未进入首页、无 raw code。本批不改产品代码，留作后续体验优化。
2. M15 的 OCR 失败（502）与接口失败（503）使用 mock 响应，验证了中文本地化提示、无 raw code/白屏；未消耗真实 OCR 服务故障。
3. DevTools 模拟器偶发 RPC 丢 tap 或截图超时，自动化对幂等视图/动作按页面状态重试，不重试未确认是否生效的关键业务提交；按钮重试只用于有明确状态断言的场合。运行日志中的 `tap retry` 是自动化基础设施现象，不是产品缺陷。
4. 视频录制采用 ffmpeg `gdigrab` 抓取窗口内模拟器手机区域 `(1100,160)` `340x740`；模态框为 mock 不显示原生弹窗，页面业务状态真实变化。
5. 开发排障阶段曾对目标票做过一次真实 OCR 上传，留下 1 条照片/识别记录（`photo_id=6c1861d7-c0f0-4f26-8ff1-3534966153b2`、`recognition_id=813c0ef6-a7f3-421d-9025-1b58ba3db09d`）。`shipyard_photos` 为只追加表，未删除该历史行；最终回归/视频运行均以包含该行的开发库基线备份并还原，票货、托盘、库存、出库任务等业务数据未改变。
