# 照片治理接口（水印 / 防篡改 / 保留期 / 作废）

> 依据 **D-35**（水印范围、不做 GPS、防篡改）、**D-39**（保留 90 天、只清字节）、**D-40**（永不删行、误传作废）。
> 照片统一存 `shipyard_photos`（`file_bytes` 为图片二进制），本页四个端点都在 `photo_governance` 路由下。

## 水印

- 写入前把 `时间 · 仓库名 · 操作人` 烧进右下角（半透明底衬，字号随图缩放），再计算 `file_sha256`；
- 范围：收货四类（`PALLET`/`GROUP`/`AREA`/`DIFFERENCE`）+ 出库**异常放行**三张；
  **普通出库核销照片不加**；
- 图片解不开时按原样存并记 WARNING（不拦上传）——这是已知的弱口子，见「已知限制」。

## 只增表规则（数据库触发器 `shipyard_photos_append_only`）

- **`DELETE` 任何情况都被拒绝**；
- `UPDATE` 只放行三类：把照片绑定到单据的列（收货/出库流程用）、保留期清字节、误传作废；
- 证据列（`file_sha256`/`file_bytes`/`file_size`/`photo_kind`/`uploaded_by`/`created_at` 等）不可改。

## 端点

| 端点 | 权限 | 说明 |
| --- | --- | --- |
| `GET /api/shipyard/photos/<photo_id>/verify` | 登录 + 页面键（`inbound` 或 `shipyard-outbound`）+ 仓库隔离 | 重算哈希：`{file_sha256, computed, match, purged, voided}`；已清理时 `match=null` |
| `GET /api/shipyard/photos/retention` | 同上 | 干跑：`{retention_days, cutoff, expired_count, expired_bytes, oldest_created_at}` |
| `POST /api/shipyard/photos/purge` | 主管 / `ADMIN` + 页面键 | body `{confirm:"PURGE", limit?:1..1000}`；**只清 `file_bytes` 并写 `purged_at`**，行/哈希/元数据保留 |
| `POST /api/shipyard/photos/<photo_id>/void` | 主管 / `ADMIN` + 页面键 | body `{reason}`；**只标 `voided_at/voided_by/void_reason`**，字节不动；重复作废 409 |

- 保留期配置：环境变量 `SHIPYARD_PHOTO_RETENTION_DAYS`，默认 **90**；非法或非正数回落 90 并记 WARNING；
- 清理**不自动执行**：定时交给部署侧 sidecar；手动 `purge` 需显式 `confirm`；
- 已清理照片下载返回 **410 `photo_purged`**（不是 500）；
- `purge`/`void` 各写一条审计（`SHIPYARD_PHOTO_PURGED` / `SHIPYARD_PHOTO_VOIDED`）。

## 已知限制（本批未解决，已排期）

1. **图片解不开时不会加水印**：上传校验只看魔数，能过魔数但非真实图片的文件会原样入库。
   要堵死需把「必须可解码」加进上传校验，并把测试/E2E 里的 16 字节假 PNG 换成真图。
2. **JPEG 重新编码会丢 EXIF 方向**：依赖 EXIF 的竖拍照片可能横着显示。
   修法是先按 EXIF 转正再加水印（会让宽高可能对调，"尺寸不变"这条要让位）。
