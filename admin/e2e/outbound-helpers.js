import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// B89 E-group outbound helpers. All writes go through the same public HTTP API
// the admin SPA uses; run.ps1 restores the dev database after the run.
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const OUTBOUND_FIXTURE = path.join(HERE, 'fixtures', 'outbound-manifest.xlsx');
export const OUTBOUND_BLOCKED_FIXTURE = path.join(
  HERE,
  'fixtures',
  'outbound-manifest-blocked.xlsx',
);
const HANDOVER_PHOTO = path.join(HERE, 'fixtures', 'label-H9909-1-3.png');
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const claimedTicketIds = new Set();

export function uniqueKey(prefix) {
  return `B89-${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

function candidateTickets(rows) {
  return (rows || [])
    .filter(
      (row) => !claimedTicketIds.has(row.ticket_id)
        && row.pallet_count > 0
        && Number(row.on_hand_quantity) > 0,
    )
    // Oldest first: the other specs pick the newest IN_STOCK rows first.
    .reverse();
}

async function activeBindingFor(api, shipNo) {
  const response = await api.rawGet(
    `/shipyard/bindings?ship_no=${encodeURIComponent(shipNo)}&active_only=true`,
  );
  if (!response.ok) {
    throw new Error(`读取船号绑定失败：HTTP ${response.status}`);
  }
  const rows = (response.body?.bindings || []).filter(
    (row) => row.status === 'ACTIVE',
  );
  return rows.length === 1 ? rows[0] : null;
}

export async function firstActiveBinding(api) {
  const response = await api.rawGet('/shipyard/bindings?active_only=true');
  if (!response.ok) {
    throw new Error(`读取船号绑定失败：HTTP ${response.status}`);
  }
  const binding = (response.body?.bindings || [])[0];
  if (!binding) throw new Error('没有可用的生效项目绑定');
  return binding;
}

export async function createManualManifest(
  api,
  {
    factoryShipmentNo,
    lines,
    parentManifestId = null,
    changeReason = null,
  },
) {
  const body = {
    warehouse_id: 1,
    factory_shipment_no: factoryShipmentNo,
    lines,
  };
  if (parentManifestId) {
    body.parent_manifest_id = parentManifestId;
    body.change_reason = changeReason;
  }
  const response = await api.rawPost('/shipyard/outbound/manual-manifests', body);
  if (!response.ok) {
    throw new Error(
      `创建手工出库单失败：HTTP ${response.status} ${response.text.slice(0, 200)}`,
    );
  }
  return response.body;
}

// A manual PARSED manifest whose line can actually allocate the whole ticket.
export async function createConfirmableManifest(api, label) {
  const list = await api.listTickets({ status: 'IN_STOCK' });
  let lastError = null;
  for (const ticket of candidateTickets(list.items)) {
    claimedTicketIds.add(ticket.ticket_id);
    try {
      const beforeTicket = await api.getTicket(ticket.ticket_id);
      const binding = await activeBindingFor(api, ticket.ship_no);
      const payload = await createManualManifest(api, {
        factoryShipmentNo: uniqueKey('O03'),
        lines: [{
          ship_no: ticket.ship_no,
          engineering_no: binding?.engineering_no || ticket.engineering_no || null,
          production_drawing_no: binding?.production_drawing_no
            || ticket.production_drawing_no
            || 'D-B89',
          manufacturer_name: binding?.manufacturer_name
            || ticket.manufacturer_name
            || null,
          material_code: ticket.material_code,
          item_name: ticket.item_name,
          item_spec: ticket.item_spec || null,
          demand_quantity: String(ticket.on_hand_quantity),
          expected_pallet_count: ticket.pallet_count || null,
        }],
      });
      const manifestId = payload.manifest.manifest_id;
      const detailResponse = await api.rawGet(
        `/shipyard/outbound/formal-manifests/${manifestId}`,
      );
      if (!detailResponse.ok) {
        throw new Error(`读取清单失败：HTTP ${detailResponse.status}`);
      }
      const detail = detailResponse.body;
      const line = detail.lines?.[0];
      if (
        !detail.validation?.blocking_errors?.length
        && line?.tasks?.length
      ) {
        return {
          manifestId,
          manifestNo: payload.manifest.manifest_no,
          ticket,
          beforeTicket,
          detail,
        };
      }
      lastError = new Error('清单未能匹配到整票任务');
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `没有可确认的 IN_STOCK 票货：${label}${lastError ? `（${lastError.message}）` : ''}`,
  );
}

export async function createLoadedOrderFixture(api, label) {
  const list = await api.listTickets({ status: 'IN_STOCK' });
  let lastError = null;
  for (const ticket of candidateTickets(list.items)) {
    claimedTicketIds.add(ticket.ticket_id);
    try {
      const beforeTicket = await api.getTicket(ticket.ticket_id);
      const fixture = await api.createLoadedOrder(ticket.ticket_id);
      return { ...fixture, beforeTicket };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `没有可用的 IN_STOCK 票货：${label}${lastError ? `（${lastError.message}）` : ''}`,
  );
}

export async function createShortageOrder(api) {
  const binding = await firstActiveBinding(api);
  const payload = await createManualManifest(api, {
    factoryShipmentNo: uniqueKey('O06-SHORT'),
    lines: [{
      ship_no: binding.ship_no,
      engineering_no: binding.engineering_no || null,
      production_drawing_no: binding.production_drawing_no || 'D-B89',
      manufacturer_name: binding.manufacturer_name || null,
      material_code: uniqueKey('MAT-NONE'),
      item_name: '不存在的物料',
      item_spec: uniqueKey('SPEC-NONE'),
      demand_quantity: '1',
      unit: '件',
      expected_pallet_count: 1,
    }],
  });
  const manifestId = payload.manifest.manifest_id;
  const confirmed = await api.rawPost(
    `/shipyard/outbound/formal-manifests/${manifestId}/confirm`,
    {},
  );
  if (!confirmed.ok) {
    throw new Error(
      `创建缺货出库单失败：HTTP ${confirmed.status} ${confirmed.text.slice(0, 200)}`,
    );
  }
  return confirmed.body;
}

export async function addHandover(api, orderId, { receivedBy, note }) {
  const response = await api.rawUpload(
    `/shipyard/outbound/orders/${orderId}/handovers`,
    {
      received_by: receivedBy,
      note,
      file: {
        name: 'b89-handover.png',
        mimeType: 'image/png',
        buffer: fs.readFileSync(HANDOVER_PHOTO),
      },
    },
  );
  if (!response.ok) {
    throw new Error(
      `登记交接记录失败：HTTP ${response.status} ${response.text.slice(0, 200)}`,
    );
  }
  return response.body;
}

// O02 creates the uploaded manifest through the UI; O10 reuses it when it is
// already there, and otherwise uploads the same fixture itself.
export async function ensureUploadedFixtureManifest(api, fixturePath = OUTBOUND_FIXTURE) {
  const fileName = path.basename(fixturePath);
  const response = await api.rawUpload(
    '/shipyard/outbound/formal-manifests/preview',
    {
      warehouse_id: '1',
      file: {
        name: fileName,
        mimeType: XLSX_MIME,
        buffer: fs.readFileSync(fixturePath),
      },
    },
  );
  if (response.ok) return response.body;
  if (response.status === 409 && response.body?.manifest_id) {
    const detail = await api.rawGet(
      `/shipyard/outbound/formal-manifests/${response.body.manifest_id}`,
    );
    if (!detail.ok) {
      throw new Error(`读取已上传清单失败：HTTP ${detail.status}`);
    }
    return detail.body;
  }
  throw new Error(
    `上传正式出库清单失败：HTTP ${response.status} ${response.text.slice(0, 200)}`,
  );
}
