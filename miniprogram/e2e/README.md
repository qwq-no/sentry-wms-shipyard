# M115 小程序自动化回归与演示视频

## 前置

- Node 20.19.0；依赖用 `cd miniprogram && npm ci --ignore-scripts --no-audit --no-fund` 安装。
- API `http://127.0.0.1:5000` 可用，微信开发者工具已登录并打开
  `C:\Users\wang\IdeaProjects\sentry-wms-shipyard\miniprogram`（测试 AppID
  `wxc0ef75fa9d1e6bdb`），模拟器可见。
- 服务端口已开启，并启用自动化：

  ```powershell
  & 'C:\Program Files (x86)\Tencent\微信web开发者工具\cli.bat' auto `
    --project 'C:\Users\wang\IdeaProjects\sentry-wms-shipyard\miniprogram' `
    --auto-port 9420
  ```

- 本机 `ffmpeg`/`ffprobe` 在 PATH，用于演示视频。
- OCR 使用本机已配置的百度高精度识别凭据，不在仓库或证据里记录密钥。
- E2E 登录口令只从环境变量读取：完整回归/演示设 `F90_DEMO_PASSWORD`，前置仓定向设
  `F90_PASSWORD`；缺失时进程直接失败，脚本不提供默认口令也不回显口令值。

## M115 回归

```powershell
cd miniprogram
powershell -NoProfile -ExecutionPolicy Bypass -File e2e/run.ps1
# Node 不在 PATH 时显式指定：
# powershell -NoProfile -ExecutionPolicy Bypass -File e2e/run.ps1 -NodeExe C:\path\to\node.exe
```

`run.ps1` 会在执行前 `pg_dump` 开发库 `sentry`，退出后强制 `pg_restore` 并核对 17 张业务/审计表的行数
（含前置仓导入、托盘组、物资与实收四张表）；
任何还原失败都会返回非零。脚本只通过公开 HTTP API 造夹具，不修改产品代码、认证或数据库触发器。

`run.js` 的每轮夹具：

- 入库扫描：只读打开新入口与批次列表，核对清单数与 API 一致、入口仅展示 OPEN 批次。
- 票货状态：只读打开查询页并核对当前仓库与列表。
- 出库 A：初始化时通过公开 HTTP API 自建一张 `H415E5CF` 两托测试票
  （`MAT-B41-EVID`，数量 4，托盘后缀 `1-1`/`1-2`，使用现有 PNG 吊牌走真实 OCR 入账），
  再用管理端 API 建手工出库单并确认；依赖现有的 `H415E5CF` 绑定与主区域映射。
- 出库 B：从 `IN_STOCK` 列表中动态选取一张有托盘且 `on_hand_quantity > 0`、且不同于 A 的票，
  用管理端 API 建手工出库单并确认；可用 `E2E_STOCK_TICKET_2` 显式覆盖票号。
- 两托夹具创建失败会直接报错，不会跳过；测试结束由 `run.ps1` 还原开发库，清理夹具写入。
- M06 额外建一张不存在的物料单，验证缺口单没有装车确认入口。
- 自动化只覆盖当前注册页面与新流程入口。

结果写入 `docs/evidence/115/115-run.json`、`115-run.jsonl` 和 `screenshots/`。

## M142 前置仓现场实收定向 E2E（不依赖百度 OCR）

```powershell
cd miniprogram
powershell -NoProfile -ExecutionPolicy Bypass -File e2e/run.ps1 -Entry prewarehouse-receipt.js
```

- 运行前在当前终端显式设置 `F90_PASSWORD`；脚本不提供默认口令，缺失时直接失败退出。
- 用小程序管理端账号经公开 API 导入一张合成 XLSX，创建一个未实收托盘组（两条物资，应收数量 4/6）。
- 以收货员登录小程序，从首页“前置仓现场实收”进入，按托盘号本地筛选该组，核对列表/明细文案为应收数量、
  实收数量输入默认空白、实际库位未预填来源库位；逐行填写 `3.5`、`0`，手工填写实际库位后提交整组实收。
- 断言成功页只展示应收合计与实收合计、不含清单/差异/库存/累计出库，并展示船号/托盘号/实际库位；
  待实收列表移除该组；再用公开 API 回读 `listed_quantity`、`actual_quantity`、`actual_storage_location`
  及后端原有派生值（仅接口核对，页面不展示）。
- 全程不调用扫码、OCR、相机、照片或上传吊牌；只保存一张 390×844 内的成功页截图。
- 结果写入 `docs/evidence/142/142-run.json`、`142-run.jsonl` 与 `screenshots/`；`run.ps1` 结束后还原开发库。

## 照片/OCR 方式

- `wx.chooseMedia` mock 返回真实 PNG 路径；测试脚本先把 `e2e/fixtures/*.png` 的原始字节写入
  小程序沙箱 `wx.env.USER_DATA_PATH`，再走页面里的真实 `wx.uploadFile` → 后端
  `label-recognition` → 真实百度 OCR。
- OCR 字段、批次号和托盘后缀在出库确认时由后端再次校验。
- M05 错配夹具使用真实 OCR。
- `wx.showToast`/`wx.showModal`/`wx.previewImage` 被 mock 成记录调用并返回结果，避免原生
  弹窗阻塞后续步骤；模态框里的标题/正文仍来自产品页面。

## 演示视频

```powershell
cd miniprogram
powershell -NoProfile -ExecutionPolicy Bypass -File e2e/record.ps1
```

`record.ps1` 把 DevTools 窗口置顶到 `(40,40)` / `1700x1000`，再调用 `run.ps1 -Entry videos.js`。
`videos.js` 用 ffmpeg `gdigrab` 抓取屏幕区域 `(1100,160)` 起 `340x740` 的模拟器手机区域，输出到
`.run/demo-videos/`（不入库）。视频清单、时长和字节数写入
`docs/evidence/90/90-videos.json`。自动化期间的模态框是 mock，所以视频里不会出现系统弹窗本体；
页面状态、OCR 扫描行、出库/装车/签收和异常留证均为真实操作结果。

## 注意

- 两个脚本都以开发库备份/还原为前提，不要直接对生产库运行。
- 截图使用 `mini.screenshot`；视频使用桌面抓取，因此录制时不要遮挡或切换 DevTools 窗口。
- 真实相机拍照无法在模拟器稳定驱动，本套件用夹具图片模拟拍照入口；不上传任何凭据或密钥。
