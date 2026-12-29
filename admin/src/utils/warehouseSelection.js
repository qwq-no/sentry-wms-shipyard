// F231: the shipyard pre-warehouse is a single real warehouse even though the
// legacy WMS shell still supports several.
export function isPreferredShipyardWarehouse(warehouse) {
  if (!warehouse) return false;
  const code = String(warehouse.warehouse_code || warehouse.code || '').trim();
  const name = String(warehouse.warehouse_name || warehouse.name || '');
  return code === 'DEMO-QD' || name.includes('启东前置仓');
}

export function pickDefaultWarehouse(list, savedId = null) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const idOf = (warehouse) => warehouse?.warehouse_id ?? warehouse?.id;
  if (savedId !== null && savedId !== undefined
    && list.some((warehouse) => idOf(warehouse) === savedId)) {
    return savedId;
  }
  const preferred = list.find((warehouse) => isPreferredShipyardWarehouse(warehouse));
  return idOf(preferred || list[0]);
}
