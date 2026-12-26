# 小程序 E2E 支撑

M159 已下线旧票货、旧出库和旧现场实收页面，对应的旧 E2E 入口、演示脚本、专用夹具与
专用 fixture 库一并删除。当前目录没有可执行的 E2E 入口；自动化端口 9420 仍不可用，
本批未运行 E2E 或真机验证。

保留的通用支撑：

- `run.ps1 -Entry <脚本>`：执行前备份开发库、执行后还原并核对行数；必须显式传入入口，
  不存在默认脚本。会写开发库，只在计划分配的测试窗口使用。
- `lib/harness.js`：连接模拟器、公共 mock、页面等待与截图；`openHomeCard` 仅识别
  `prewarehouse-count`（`.count-card`）与 `prewarehouse-stock`（`.stock-card`）。
- `lib/api.js`：通用登录、HTTP 与上传客户端。

后续为图号组清点补 E2E 时新增独立入口并通过 `-Entry` 运行，不复用已删除的旧票货脚本。
