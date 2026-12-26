import { randomUUID } from 'node:crypto';

// Shared zone/bin fixture for the retained Bins base-data spec. Setup still
// goes through the public /admin API (api.js); no ticket or inventory helper.
export const WAREHOUSE_ID = 1;
export const VIEWPORT = { width: 1440, height: 900 };

export function uniqueSuffix(prefix = 'B89') {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

export function requireOk(result, label) {
  if (!result?.ok) {
    throw new Error(
      `${label}: HTTP ${result?.status} ${String(result?.text || '').slice(0, 400)}`,
    );
  }
  return result.body;
}

export async function createZoneWithBins(api, prefix, binCount = 1) {
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  // zones.zone_code is varchar(20) in the admin warehouse API.
  const zoneCode = `${prefix}-${suffix}`.slice(0, 20);
  const zoneName = `${prefix} 区域 ${suffix}`;
  const zone = requireOk(
    await api.rawPost('/admin/zones', {
      warehouse_id: WAREHOUSE_ID,
      zone_code: zoneCode,
      zone_name: zoneName,
      zone_type: 'STORAGE',
    }),
    '创建 E2E 区域',
  );
  const bins = [];
  for (let index = 1; index <= binCount; index += 1) {
    const binCode = `${zoneCode}-${index}`.slice(0, 64);
    const bin = requireOk(
      await api.rawPost('/admin/bins', {
        zone_id: zone.zone_id,
        warehouse_id: WAREHOUSE_ID,
        bin_code: binCode,
        bin_barcode: binCode,
        bin_type: 'Staging',
      }),
      '创建 E2E 库位',
    );
    bins.push(bin);
  }
  return { zone, bins, zoneLabel: `${zoneCode} / ${zoneName}` };
}
