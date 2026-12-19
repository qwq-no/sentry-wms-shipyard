# F113 排版复核

截图（只保留新增确认/目标选择浮窗）：

- `accept-over-confirm-1440x900.png` / `accept-over-confirm-1280x800.png`
- `claim-targets-1440x900.png` / `claim-targets-1280x800.png`

度量见 `113-layout-metrics.json`。结论：

- 超收入库确认浮窗：820 × 532，1440 下 left/right = 310/1130，1280 下 = 230/1050；
  均完整落在视口内，modal body `scrollWidth == clientWidth`，无横向滚动。
- 无票认领目标浮窗：820 宽；1440 高 765（top/bottom 68/833）、1280 高 680（60/740），
  均完整落在视口内，body `scrollWidth == clientWidth`。
- 候选列表：两种视口下列表 `clientWidth == scrollWidth == 780`；候选卡片宽 776，
  left/right 均在视口内；`documentOverflow = false`。当前开发库同仓同库位有 3 个候选，
  列表纵向滚动区高度上限 340px，不撑开页面。
- 长特征（超长品名/规格）在候选卡片内换行，未撑破卡片或浮窗；特征、库位、数量、
  计划/已有后缀均在卡片内可见。
- 目标候选必须手动单选；无自动选中样式或自动合并入口。
