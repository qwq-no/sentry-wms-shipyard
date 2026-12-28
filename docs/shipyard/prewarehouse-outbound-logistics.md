# 前置仓整单出库物流契约（B184 / B209）

## 物流阶段

整张新出库单在出库确认（`COMPLETED`）并完成装车（`LOADED`）后，按以下顺序逐级确认：

`SHIPPED`（发运）→ `HANDED_OVER`（交接）→ `SIGNED`（签收）。

- 确认接口：`POST /api/shipyard/prewarehouse/outbound-orders/<uuid:order_id>/shipment`、`/handover`、`/signoff`。
- 作废接口：`POST /api/shipyard/prewarehouse/outbound-orders/<uuid:order_id>/shipment/void`、`/handover/void`、`/signoff/void`。
- 权限沿用既有出库写权限：登录 + `SHIPYARD_MANAGER`/`OUTBOUND`（ADMIN 放行）+ `shipyard-outbound` 页面权；按当前仓隔离。匿名 401、无权限 403、未知/跨仓按既有语义不泄露。
- 确认成功返回 201 与最新出库详情；作废成功返回 200 与最新出库详情。每次确认/作废是独立物流事实，作废保留原行并记录 `voided_by`、`voided_at`、`void_reason`；确认/作废都写对应审计。
- 每单每阶段同时最多一条 `voided_at IS NULL` 的 live 记录；读模型只按 live 记录派生 `logistics_status`（优先级 `SIGNED > HANDED_OVER > SHIPPED > 有效装车`），历史按时间升序返回。

## 作废请求

```json
{"reason": "作废原因"}
```

- `reason` 必填，trim 后非空、最多 500 字符；请求体必须为 JSON 对象，拒绝未知字段。非封口状态下，非法请求返回 422 `prewarehouse_outbound_invalid`（带 `field`）。
- 未封口时按“最后一步”逐级作废：当前阶段没有 live 记录返回 409 `prewarehouse_outbound_conflict`，`reason` 为 `NOT_SHIPPED`、`NOT_HANDED_OVER` 或 `NOT_SIGNED`；存在后续 live 阶段返回 409 `LATER_LOGISTICS_STAGE_EXISTS`（`stage`、`blocking_stage`）。

## 签收封口（B209）

`SIGNED` 是业务终点。签收前仍按上述规则逐级作废；**签收后封口，不能撤销签收或回退物流**。

对 `POST .../signoff/void`：

- 在鉴权、当前仓校验、订单存在性检查与订单行锁之后，只要当前存在 live `SIGNED`，**一律返回 409**：

```json
{
  "error": "prewarehouse_outbound_conflict",
  "message": "已签收的出库单已封口，不能撤销签收",
  "reason": "SIGNED_IS_FINAL"
}
```

- 封口优先于请求体校验：`reason` 合法、缺失、空串、纯空白、类型错误、超长或带未知字段，都返回同一个 409 `SIGNED_IS_FINAL`；不会返回 422，也不会写审计、物流历史、`voided_by`、`voided_at`、`void_reason` 或改变任何库存/分配/出库摘要。
- 重复调用、并发调用同样只返回上述 409，数据无副作用。管理端/小程序旧按钮发出的请求由服务端拒绝，不破坏数据。
- `SIGNED` live 时，撤交接/撤发运仍按后续 live 阶段阻止（409 `LATER_LOGISTICS_STAGE_EXISTS`），不能绕过签收封口回退。
- 其他阶段的既有成功/409 行为、幂等重放与作废后重签规则保持不变。

## 历史数据

- B209 不迁移、不清理、不回填。此前已存在的 `voided_at IS NOT NULL` 的 `SIGNED` 行继续保留在 `signoff_history` 中；读模型继续只取 live `SIGNED`，没有 live `SIGNED` 时状态回退到当时最高 live 阶段（例如 `HANDED_OVER`），`outbound_signed_at` 等派生字段为 `null`。
- 历史已作废签收不会因本批被恢复为 live；当前没有、也不新增可撤销 live `SIGNED` 的接口路径。

## 决策

口径见 [decision-log D-90](decision-log.md#d-90-签收封口整单撤回与按库存对象移库负责人-2026-12-28-澄清)。
