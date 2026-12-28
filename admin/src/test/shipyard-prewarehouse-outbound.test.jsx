import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../api.js', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
    postForm: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

const warehouseState = vi.hoisted(() => ({ warehouseId: 1 }));
vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({ warehouseId: warehouseState.warehouseId }),
}));

const authState = vi.hoisted(() => ({ user: { role: 'SHIPYARD_MANAGER' } }));
vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: authState.user }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import PrewarehouseLabelPhotoViewer from '../components/PrewarehouseLabelPhotoViewer.jsx';
import ShipyardPrewarehouseOutbound from '../pages/ShipyardPrewarehouseOutbound.jsx';

const ROUTE = '/shipyard-prewarehouse/outbound';
const BASE = '/shipyard/prewarehouse';
const ORDERS_PATH = `${BASE}/outbound-orders`;
const PHOTO_PATH = `${BASE}/outbound-label-photos`;
const INBOUND_PHOTO_PATH = `${BASE}/drawing-counting/label-photos`;

const ORDER_PARTIAL_ID = '11111111-1111-4111-8111-111111111111';
const ORDER_COMPLETED_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_PENDING_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_NEW_ID = '44444444-4444-4444-8444-444444444444';
const LINE_PALLET = 'a1111111-1111-4111-8111-111111111111';
const LINE_SPEC = 'a2222222-2222-4222-8222-222222222222';
const LINE_EMPTY_PALLET = 'a3333333-3333-4333-8333-333333333333';
const LINE_NO_CANDIDATES = 'a4444444-4444-4444-8444-444444444444';
const LINE_DONE = 'a5555555-5555-4555-8555-555555555555';
const LINE_WAIT = 'a6666666-6666-4666-8666-666666666666';
const CONFIRMATION_PARTIAL_ID = 'c1111111-1111-4111-8111-111111111111';
const CONFIRMATION_DONE_ID = 'c2222222-2222-4222-8222-222222222222';
const ALLOCATION_IDS = [
  'd1111111-1111-4111-8111-111111111111',
  'd2222222-2222-4222-8222-222222222222',
  'd3333333-3333-4333-8333-333333333333',
  'd4444444-4444-4444-8444-444444444444',
];
const PHOTO_A_ID = 'b1111111-1111-4111-8111-111111111111';
const PHOTO_B_ID = 'b2222222-2222-4222-8222-222222222222';
const PHOTO_C_ID = 'b3333333-3333-4333-8333-333333333333';

function photo(photoId, recordId, fileName, overrides = {}) {
  return {
    photo_id: photoId,
    order_id: ORDER_PARTIAL_ID,
    record_id: recordId,
    file_name: fileName,
    content_type: 'image/png',
    file_size: 4096,
    created_at: '2026-12-27T11:01:00',
    uploaded_by: 'outbound1',
    ...overrides,
  };
}

const PHOTO_A = photo(PHOTO_A_ID, CONFIRMATION_PARTIAL_ID, '出库照一.png');
const PHOTO_B = photo(PHOTO_B_ID, CONFIRMATION_PARTIAL_ID, '出库照二.png');
const PHOTO_C = photo(PHOTO_C_ID, CONFIRMATION_DONE_ID, '整托出库照.png', {
  order_id: ORDER_COMPLETED_ID,
  uploaded_by: 'outbound2',
  created_at: '2026-12-27T12:01:00',
});

function allocation(allocationId, overrides = {}) {
  return {
    allocation_id: allocationId,
    record_id: CONFIRMATION_PARTIAL_ID,
    order_id: ORDER_PARTIAL_ID,
    line_id: LINE_SPEC,
    object_id: `object:${allocationId}`,
    object_type: 'PALLET',
    ship_no: 'H-OUT-A',
    pallet_no: null,
    drawing_no: null,
    item_name: null,
    delivery_note_no: null,
    material_spec: '规格甲',
    quantity: '1.0000',
    ...overrides,
  };
}

const ALLOCATION_PALLET = allocation(ALLOCATION_IDS[0], { pallet_no: 'P-CAND' });
const ALLOCATION_DRAWING = allocation(ALLOCATION_IDS[1], {
  object_type: 'DRAWING',
  drawing_no: 'D-CAND',
});
const ALLOCATION_MANUAL = allocation(ALLOCATION_IDS[2], {
  object_type: 'MANUAL',
  item_name: '手工候选',
});
const ALLOCATION_DONE = allocation(ALLOCATION_IDS[3], {
  record_id: CONFIRMATION_DONE_ID,
  order_id: ORDER_COMPLETED_ID,
  line_id: LINE_DONE,
  ship_no: 'H-DONE',
  pallet_no: 'P-DONE',
  material_spec: null,
  quantity: '5.0000',
});

const CONFIRMATION_PARTIAL = {
  record_id: CONFIRMATION_PARTIAL_ID,
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_SPEC,
  mode: 'SPEC',
  client_request_id: 'request-partial-1',
  created_by: 'outbound1',
  created_at: '2026-12-27T11:00:00',
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
  photos: [PHOTO_A, PHOTO_B],
};

const CONFIRMATION_DONE = {
  record_id: CONFIRMATION_DONE_ID,
  order_id: ORDER_COMPLETED_ID,
  line_id: LINE_DONE,
  mode: 'PALLET',
  client_request_id: 'request-done-1',
  created_by: 'outbound2',
  created_at: '2026-12-27T12:00:00',
  allocations: [ALLOCATION_DONE],
  photos: [PHOTO_C],
};

function outboundLine(lineId, lineNo, overrides = {}) {
  return {
    line_id: lineId,
    order_id: ORDER_PARTIAL_ID,
    line_no: lineNo,
    ship_no: 'H-OUT-A',
    pallet_no: null,
    material_spec: '规格甲',
    requested_quantity: '1.0000',
    fulfilled_quantity: '0.0000',
    remaining_quantity: '1.0000',
    status: 'PENDING',
    confirmations: [],
    allocations: [],
    ...overrides,
  };
}

const LINE_PARTIAL_PALLET = outboundLine(LINE_PALLET, 1, {
  pallet_no: 'P-1',
  requested_quantity: '10.0000',
  fulfilled_quantity: '5.0000',
  remaining_quantity: '5.0000',
  status: 'PARTIAL',
});
const LINE_PARTIAL_SPEC = outboundLine(LINE_SPEC, 2, {
  requested_quantity: '5.0000',
  fulfilled_quantity: '3.0000',
  remaining_quantity: '2.0000',
  status: 'PARTIAL',
  confirmations: [CONFIRMATION_PARTIAL],
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
});
const LINE_PARTIAL_EMPTY_PALLET = outboundLine(LINE_EMPTY_PALLET, 3, {
  ship_no: 'H-OUT-B',
  pallet_no: 'P-EMPTY',
  material_spec: '规格乙',
  requested_quantity: '2.0000',
  remaining_quantity: '2.0000',
});
const LINE_PARTIAL_NO_CANDIDATES = outboundLine(LINE_NO_CANDIDATES, 4, {
  ship_no: 'H-OUT-C',
  material_spec: '无库存规格',
});
const LINE_COMPLETED = outboundLine(LINE_DONE, 1, {
  order_id: ORDER_COMPLETED_ID,
  ship_no: 'H-DONE',
  pallet_no: 'P-DONE',
  material_spec: null,
  requested_quantity: '5.0000',
  fulfilled_quantity: '5.0000',
  remaining_quantity: '0.0000',
  status: 'COMPLETED',
  confirmations: [CONFIRMATION_DONE],
  allocations: [ALLOCATION_DONE],
});
const LINE_PENDING = outboundLine(LINE_WAIT, 1, {
  order_id: ORDER_PENDING_ID,
  ship_no: 'H-WAIT',
  material_spec: '规格丙',
  requested_quantity: '4.0000',
  remaining_quantity: '4.0000',
});

const EMPTY_LOGISTICS_READ_MODEL = {
  logistics_status: 'NOT_LOADED',
  shipment_status: 'NOT_SHIPPED',
  shipment: null,
  shipment_history: [],
  handover_status: 'NOT_HANDED_OVER',
  handover: null,
  handover_history: [],
  signoff_status: 'NOT_SIGNED',
  signoff: null,
  signoff_history: [],
};

const PARTIAL_DETAIL = {
  order_id: ORDER_PARTIAL_ID,
  warehouse_id: 1,
  origin_type: 'PICKUP',
  daily_needs: [],
  daily_need_count: 0,
  source_document_no: 'SRC-PARTIAL',
  status: 'PARTIAL',
  requested_quantity_total: '18.0000',
  fulfilled_quantity_total: '8.0000',
  remaining_quantity_total: '10.0000',
  created_by: 'manager1',
  created_at: '2026-12-27T10:00:00',
  lines: [LINE_PARTIAL_PALLET, LINE_PARTIAL_SPEC, LINE_PARTIAL_EMPTY_PALLET, LINE_PARTIAL_NO_CANDIDATES],
  confirmations: [CONFIRMATION_PARTIAL],
  allocations: [ALLOCATION_PALLET, ALLOCATION_DRAWING, ALLOCATION_MANUAL],
  photos: [PHOTO_A, PHOTO_B],
  loading_status: 'NOT_LOADED',
  loading: null,
  loading_history: [],
  ...EMPTY_LOGISTICS_READ_MODEL,
};

const COMPLETED_DETAIL = {
  order_id: ORDER_COMPLETED_ID,
  warehouse_id: 1,
  origin_type: 'PICKUP',
  daily_needs: [],
  daily_need_count: 0,
  source_document_no: 'SRC-DONE',
  status: 'COMPLETED',
  requested_quantity_total: '5.0000',
  fulfilled_quantity_total: '5.0000',
  remaining_quantity_total: '0.0000',
  created_by: 'manager2',
  created_at: '2026-12-27T09:00:00',
  lines: [LINE_COMPLETED],
  confirmations: [CONFIRMATION_DONE],
  allocations: [ALLOCATION_DONE],
  photos: [PHOTO_C],
  loading_status: 'NOT_LOADED',
  loading: null,
  loading_history: [],
  ...EMPTY_LOGISTICS_READ_MODEL,
};

const PENDING_DETAIL = {
  order_id: ORDER_PENDING_ID,
  warehouse_id: 1,
  origin_type: 'PICKUP',
  daily_needs: [],
  daily_need_count: 0,
  source_document_no: null,
  status: 'PENDING',
  requested_quantity_total: '4.0000',
  fulfilled_quantity_total: '0.0000',
  remaining_quantity_total: '4.0000',
  created_by: 'manager3',
  created_at: '2026-12-27T08:00:00',
  lines: [LINE_PENDING],
  confirmations: [],
  allocations: [],
  photos: [],
  loading_status: 'NOT_LOADED',
  loading: null,
  loading_history: [],
  ...EMPTY_LOGISTICS_READ_MODEL,
};

const LOADING_ID_LIVE = 'e1111111-1111-4111-8111-111111111111';
const LOADING_ID_OLD = 'e2222222-2222-4222-8222-222222222222';
const LOADING_ID_NEW = 'e3333333-3333-4333-8333-333333333333';

function liveLoading(overrides = {}) {
  return {
    loading_id: LOADING_ID_LIVE,
    client_request_id: 'loading-request-live',
    notes: '整单装车备注',
    loaded_by: 'loader1',
    loaded_at: '2026-12-27T13:00:00',
    ...overrides,
  };
}

function historyLoading(overrides = {}) {
  return {
    ...liveLoading(overrides),
    voided_by: null,
    voided_at: null,
    void_reason: null,
    ...overrides,
  };
}

const LIVE_LOADING = liveLoading();
const LIVE_HISTORY_ENTRY = historyLoading();
const OLD_VOIDED_HISTORY_ENTRY = historyLoading({
  loading_id: LOADING_ID_OLD,
  client_request_id: 'loading-request-old',
  notes: '第一次装车',
  loaded_by: 'loader0',
  loaded_at: '2026-12-27T12:30:00',
  voided_by: 'manager1',
  voided_at: '2026-12-27T12:45:00',
  void_reason: '第一次作废原因',
});
const NEW_LIVE_LOADING = liveLoading({
  loading_id: LOADING_ID_NEW,
  client_request_id: 'loading-request-new',
  notes: null,
  loaded_by: 'loader2',
  loaded_at: '2026-12-27T15:00:00',
});
const NEW_LIVE_HISTORY_ENTRY = historyLoading({
  loading_id: LOADING_ID_NEW,
  client_request_id: 'loading-request-new',
  notes: null,
  loaded_by: 'loader2',
  loaded_at: '2026-12-27T15:00:00',
});

function detailWithLoading(overrides = {}) {
  const loadingStatus = overrides.loading_status ?? 'LOADED';
  return {
    ...COMPLETED_DETAIL,
    loading_status: 'LOADED',
    loading: LIVE_LOADING,
    loading_history: [LIVE_HISTORY_ENTRY],
    ...EMPTY_LOGISTICS_READ_MODEL,
    logistics_status: loadingStatus === 'LOADED' ? 'LOADED' : 'NOT_LOADED',
    ...overrides,
  };
}

const LOADED_DETAIL = detailWithLoading();
const MULTI_HISTORY_DETAIL = detailWithLoading({
  loading: NEW_LIVE_LOADING,
  loading_history: [OLD_VOIDED_HISTORY_ENTRY, NEW_LIVE_HISTORY_ENTRY],
});

const SHIPMENT_LOGISTICS_ID = 'f1111111-1111-4111-8111-111111111111';
const HANDOVER_LOGISTICS_ID = 'f2222222-2222-4222-8222-222222222222';
const SIGNOFF_LOGISTICS_ID = 'f3333333-3333-4333-8333-333333333333';

function logisticsEntry(stage, overrides = {}) {
  const defaults = {
    SHIPPED: {
      logistics_id: SHIPMENT_LOGISTICS_ID,
      client_request_id: 'request-shipped-1',
      counterparty: null,
      notes: '整单发运备注',
      confirmed_by: 'shipper1',
      confirmed_at: '2026-12-28T09:00:00',
    },
    HANDED_OVER: {
      logistics_id: HANDOVER_LOGISTICS_ID,
      client_request_id: 'request-handed-over-1',
      counterparty: '上海船厂',
      notes: '交接备注',
      confirmed_by: 'handover1',
      confirmed_at: '2026-12-28T10:00:00',
    },
    SIGNED: {
      logistics_id: SIGNOFF_LOGISTICS_ID,
      client_request_id: 'request-signed-1',
      counterparty: '船东代表',
      notes: null,
      confirmed_by: 'signoff1',
      confirmed_at: '2026-12-28T11:00:00',
    },
  }[stage];
  return {
    ...defaults,
    stage,
    voided_by: null,
    voided_at: null,
    void_reason: null,
    ...overrides,
  };
}

const LIVE_SHIPMENT = logisticsEntry('SHIPPED');
const LIVE_HANDOVER = logisticsEntry('HANDED_OVER');
const LIVE_SIGNOFF = logisticsEntry('SIGNED');

const SHIPPED_DETAIL = detailWithLoading({
  logistics_status: 'SHIPPED',
  shipment_status: 'SHIPPED',
  shipment: LIVE_SHIPMENT,
  shipment_history: [LIVE_SHIPMENT],
});
const HANDED_OVER_DETAIL = detailWithLoading({
  logistics_status: 'HANDED_OVER',
  shipment_status: 'SHIPPED',
  shipment: LIVE_SHIPMENT,
  shipment_history: [LIVE_SHIPMENT],
  handover_status: 'HANDED_OVER',
  handover: LIVE_HANDOVER,
  handover_history: [LIVE_HANDOVER],
});
const SIGNED_DETAIL = detailWithLoading({
  logistics_status: 'SIGNED',
  shipment_status: 'SHIPPED',
  shipment: LIVE_SHIPMENT,
  shipment_history: [LIVE_SHIPMENT],
  handover_status: 'HANDED_OVER',
  handover: LIVE_HANDOVER,
  handover_history: [LIVE_HANDOVER],
  signoff_status: 'SIGNED',
  signoff: LIVE_SIGNOFF,
  signoff_history: [LIVE_SIGNOFF],
});

const WITHDRAW_OBJ_PALLET = 'pallet:1:11111111111111111111111111111111';
const WITHDRAW_OBJ_DRAWING = 'drawing:1:22222222222222222222222222222222';
const WITHDRAW_OBJ_MANUAL = 'manual:1:33333333333333333333333333333333';
const WITHDRAW_OBJ_EXTRA = 'pallet:1:44444444444444444444444444444444';
const WITHDRAW_NEED_ID = 'd7111111-1111-4111-8111-111111111111';
const WITHDRAW_WITHDRAWAL_ID = 'd7222222-2222-4222-8222-222222222222';
const WITHDRAW_ALLOC_A1 = allocation('a7111111-1111-4111-8111-111111111111', {
  object_id: WITHDRAW_OBJ_PALLET,
  ship_no: 'H-W1',
  pallet_no: 'P-W1',
  material_spec: '规格甲',
  quantity: '2.0000',
  source_locations: ['LOC-A-01'],
});
const WITHDRAW_ALLOC_A2 = allocation('a7222222-2222-4222-8222-222222222222', {
  object_id: WITHDRAW_OBJ_PALLET,
  ship_no: 'H-W1',
  pallet_no: 'P-W1',
  material_spec: '规格乙',
  quantity: '1.5000',
  source_locations: ['LOC-A-01'],
});
const WITHDRAW_ALLOC_B = allocation('b7111111-1111-4111-8111-111111111111', {
  object_id: WITHDRAW_OBJ_DRAWING,
  object_type: 'DRAWING',
  ship_no: 'H-W1',
  pallet_no: null,
  drawing_no: 'D-W1',
  material_spec: '规格丙',
  quantity: '3.0000',
  source_locations: ['LOC-B-01', 'LOC-B-02'],
});
const WITHDRAW_ALLOC_C = allocation('c7111111-1111-4111-8111-111111111111', {
  object_id: WITHDRAW_OBJ_MANUAL,
  object_type: 'MANUAL',
  ship_no: 'H-W1',
  pallet_no: null,
  item_name: '手工物资',
  material_spec: null,
  quantity: '0.2500',
  source_locations: null,
});
const WITHDRAW_ALLOC_EXTRA = allocation('d7112222-2222-4222-8222-222222222222', {
  object_id: WITHDRAW_OBJ_EXTRA,
  ship_no: 'H-W2',
  pallet_no: 'P-W2',
  material_spec: '规格丁',
  quantity: '4.0000',
  source_locations: ['LOC-D-01', 'LOC-D-02'],
});
const WITHDRAW_DETAIL = {
  ...PARTIAL_DETAIL,
  allocations: [
    WITHDRAW_ALLOC_A1,
    WITHDRAW_ALLOC_A2,
    WITHDRAW_ALLOC_B,
    WITHDRAW_ALLOC_C,
  ],
  daily_needs: [{
    id: WITHDRAW_NEED_ID,
    ship_no: 'H-W1',
    pallet_no: 'P-W1',
    application_status: 'APPROVED',
  }],
  daily_need_count: 1,
  withdrawn: false,
  withdrawn_at: null,
  withdrawn_by: null,
  withdraw_reason: null,
  withdrawal: null,
};
const WITHDRAW_DETAIL_WITH_EXTRA = {
  ...WITHDRAW_DETAIL,
  allocations: [...WITHDRAW_DETAIL.allocations, WITHDRAW_ALLOC_EXTRA],
};
const WITHDRAW_SIGNED_DETAIL = {
  ...WITHDRAW_DETAIL,
  loading_status: 'LOADED',
  loading: LIVE_LOADING,
  loading_history: [LIVE_HISTORY_ENTRY],
  logistics_status: 'SIGNED',
  shipment_status: 'SHIPPED',
  shipment: LIVE_SHIPMENT,
  shipment_history: [LIVE_SHIPMENT],
  handover_status: 'HANDED_OVER',
  handover: LIVE_HANDOVER,
  handover_history: [LIVE_HANDOVER],
  signoff_status: 'SIGNED',
  signoff: LIVE_SIGNOFF,
  signoff_history: [LIVE_SIGNOFF],
};
const WITHDRAW_EMPTY_DETAIL = {
  ...WITHDRAW_DETAIL,
  status: 'PENDING',
  allocations: [],
  confirmations: [],
  daily_needs: [],
  daily_need_count: 0,
};
const WITHDRAW_BASE_ITEMS = [
  {
    item_id: 'e7111111-1111-4111-8111-111111111111',
    allocation_id: WITHDRAW_ALLOC_A1.allocation_id,
    object_id: WITHDRAW_OBJ_PALLET,
    object_type: 'PALLET',
    ship_no: 'H-W1',
    pallet_no: 'P-W1',
    drawing_no: null,
    item_name: null,
    delivery_note_no: null,
    material_spec: '规格甲',
    quantity: '2.0000',
    source_locations: ['LOC-A-01'],
    to_location: 'LOC-BACK-A',
  },
  {
    item_id: 'e7222222-2222-4222-8222-222222222222',
    allocation_id: WITHDRAW_ALLOC_A2.allocation_id,
    object_id: WITHDRAW_OBJ_PALLET,
    object_type: 'PALLET',
    ship_no: 'H-W1',
    pallet_no: 'P-W1',
    drawing_no: null,
    item_name: null,
    delivery_note_no: null,
    material_spec: '规格乙',
    quantity: '1.5000',
    source_locations: ['LOC-A-01'],
    to_location: 'LOC-BACK-A',
  },
  {
    item_id: 'e7333333-3333-4333-8333-333333333333',
    allocation_id: WITHDRAW_ALLOC_B.allocation_id,
    object_id: WITHDRAW_OBJ_DRAWING,
    object_type: 'DRAWING',
    ship_no: 'H-W1',
    pallet_no: null,
    drawing_no: 'D-W1',
    item_name: null,
    delivery_note_no: null,
    material_spec: '规格丙',
    quantity: '3.0000',
    source_locations: ['LOC-B-01', 'LOC-B-02'],
    to_location: 'LOC-BACK-B',
  },
  {
    item_id: 'e7444444-4444-4444-8444-444444444444',
    allocation_id: WITHDRAW_ALLOC_C.allocation_id,
    object_id: WITHDRAW_OBJ_MANUAL,
    object_type: 'MANUAL',
    ship_no: 'H-W1',
    pallet_no: null,
    drawing_no: null,
    item_name: '手工物资',
    delivery_note_no: null,
    material_spec: null,
    quantity: '0.2500',
    source_locations: null,
    to_location: 'LOC-BACK-C',
  },
];

function withdrawalModel(overrides = {}) {
  return {
    withdrawal_id: WITHDRAW_WITHDRAWAL_ID,
    client_request_id: 'withdraw-request-1',
    withdrawn_by: 'manager1',
    withdrawn_at: '2026-12-29T09:00:00',
    reason: '签收前整单撤回',
    released_daily_need_ids: [WITHDRAW_NEED_ID],
    ...overrides,
    items: overrides.items ?? WITHDRAW_BASE_ITEMS,
  };
}

function withdrawalModelForPayload(payload) {
  const targets = new Map((payload.targets || []).map((target) => (
    [target.object_id, target.to_location]
  )));
  return withdrawalModel({
    client_request_id: payload.client_request_id,
    reason: payload.reason,
    items: WITHDRAW_BASE_ITEMS.map((item) => ({
      ...item,
      to_location: targets.get(item.object_id) ?? item.to_location,
    })),
  });
}

function markWithdrawn(detail, withdrawal) {
  return {
    ...detail,
    withdrawn: true,
    withdrawn_at: withdrawal.withdrawn_at,
    withdrawn_by: withdrawal.withdrawn_by,
    withdraw_reason: withdrawal.reason,
    withdrawal,
  };
}

function withdrawnDetail(overrides = {}) {
  const withdrawal = overrides.withdrawal ?? withdrawalModel();
  const base = { ...WITHDRAW_DETAIL, ...overrides };
  delete base.withdrawal;
  return markWithdrawn(base, withdrawal);
}

function withdrawTargetInput(dialog, objectId) {
  const row = dialog.querySelector(`[data-object-id="${objectId}"]`);
  if (!row) throw new Error(`Missing withdraw object row: ${objectId}`);
  return within(row).getByLabelText('目标库位（必填）');
}

async function openWithdrawDialog() {
  const detailDialog = await openPartialDetail();
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-withdraw-open'));
  const withdrawDialog = await screen.findByRole('dialog', { name: '撤回入库' });
  return { detailDialog, withdrawDialog };
}

function fillWithdrawTargets(dialog, values = {}) {
  const merged = {
    [WITHDRAW_OBJ_DRAWING]: 'LOC-B-BACK',
    [WITHDRAW_OBJ_MANUAL]: 'LOC-C-BACK',
    ...values,
  };
  for (const [objectId, value] of Object.entries(merged)) {
    fireEvent.change(withdrawTargetInput(dialog, objectId), {
      target: { value },
    });
  }
}

function fillWithdrawReason(dialog, value = '签收前整单撤回') {
  fireEvent.change(within(dialog).getByLabelText('撤回原因（必填）'), {
    target: { value },
  });
}

const PALLET_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_PALLET,
  mode: 'PALLET',
  object_id: 'object:candidate-pallet',
  object_type: 'PALLET',
  ship_no: 'H-OUT-A',
  pallet_no: 'P-1',
  specifications: [
    {
      material_spec: '规格甲',
      actual_quantity: '7.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '5.0000',
      stock_status: 'PARTIAL_OUT',
    },
    {
      material_spec: '规格乙',
      actual_quantity: '3.0000',
      outbound_quantity: '3.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
    {
      material_spec: null,
      actual_quantity: '1.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '1.0000',
      stock_status: 'IN_STOCK',
    },
  ],
  available_quantity: '6.0000',
  line: LINE_PARTIAL_PALLET,
};

const SPEC_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_SPEC,
  mode: 'SPEC',
  candidates: [
    {
      object_id: 'candidate:pallet',
      object_type: 'PALLET',
      ship_no: 'H-OUT-A',
      pallet_no: 'P-CAND',
      drawing_no: null,
      item_name: null,
      material_spec: '规格甲',
      actual_quantity: '7.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '5.0000',
    },
    {
      object_id: 'candidate:drawing',
      object_type: 'DRAWING',
      ship_no: 'H-OUT-A',
      pallet_no: null,
      drawing_no: 'D-CAND',
      item_name: null,
      material_spec: '规格甲',
      actual_quantity: '6.0000',
      outbound_quantity: '1.0000',
      remaining_quantity: '5.0000',
    },
    {
      object_id: 'candidate:manual',
      object_type: 'MANUAL',
      ship_no: 'H-OUT-A',
      pallet_no: null,
      drawing_no: null,
      item_name: '手工候选',
      material_spec: '规格甲',
      actual_quantity: '4.0000',
      outbound_quantity: '0.0000',
      remaining_quantity: '4.0000',
    },
  ],
  line: LINE_PARTIAL_SPEC,
};

const EMPTY_PALLET_CANDIDATE = {
  ...PALLET_CANDIDATE,
  line_id: LINE_EMPTY_PALLET,
  pallet_no: 'P-EMPTY',
  specifications: [
    {
      material_spec: '规格乙',
      actual_quantity: '2.0000',
      outbound_quantity: '2.0000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
    {
      material_spec: '规格空',
      actual_quantity: '0.5000',
      outbound_quantity: '0.5000',
      remaining_quantity: '0.0000',
      stock_status: 'OUTBOUND',
    },
  ],
  available_quantity: '0.0000',
  line: LINE_PARTIAL_EMPTY_PALLET,
};

const EMPTY_SPEC_CANDIDATE = {
  order_id: ORDER_PARTIAL_ID,
  line_id: LINE_NO_CANDIDATES,
  mode: 'SPEC',
  candidates: [],
  line: LINE_PARTIAL_NO_CANDIDATES,
};

let server;
let getCalls;
let postCalls;
let originalCreateObjectURL;
let originalRevokeObjectURL;

function okJson(data, status = 200) {
  return Promise.resolve({ ok: true, status, json: () => Promise.resolve(data) });
}

function errorJson(data, status = 500) {
  return Promise.resolve({ ok: false, status, json: () => Promise.resolve(data) });
}

function responseHeaders(values = {}) {
  const normalized = new Map(
    Object.entries(values).map(([name, value]) => [String(name).toLowerCase(), String(value)]),
  );
  return { get: (name) => normalized.get(String(name).toLowerCase()) ?? null };
}

function okBlob(blob, headers = {}) {
  return Promise.resolve({
    ok: true,
    status: 200,
    blob: () => Promise.resolve(blob),
    headers: responseHeaders(headers),
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

function queryParams(path) {
  return urlParts(path).searchParams;
}

function takeFailure(name) {
  const remaining = server.failures[name] || 0;
  if (remaining <= 0) return false;
  server.failures[name] = remaining - 1;
  return true;
}

function ordersForWarehouse(warehouseId) {
  if (
    server.ordersByWarehouse
    && Object.hasOwn(server.ordersByWarehouse, warehouseId)
  ) {
    return server.ordersByWarehouse[warehouseId];
  }
  return String(warehouseId) === '1' ? server.orders : [];
}

function handleGet(path, options) {
  const url = urlParts(path);
  if (server.override) {
    const result = server.override(path, url, options);
    if (result !== undefined && result !== null) return result;
  }
  if (url.pathname.startsWith(`${INBOUND_PHOTO_PATH}/`)) {
    return okBlob(new Blob(['inbound-photo-bytes'], { type: 'image/png' }));
  }
  if (url.pathname.startsWith(`${PHOTO_PATH}/`)) {
    const photoId = decodeURIComponent(url.pathname.slice(PHOTO_PATH.length + 1));
    if (server.photoHandler) return server.photoHandler(photoId, options);
    if (![PHOTO_A_ID, PHOTO_B_ID, PHOTO_C_ID].includes(photoId)) {
      return errorJson({ error: 'prewarehouse_outbound_label_photo_not_found' }, 404);
    }
    return okBlob(new Blob([`outbound-photo:${photoId}`], { type: 'image/png' }));
  }
  if (url.pathname === ORDERS_PATH) {
    if (takeFailure('list')) return errorJson({ error: 'temporary_failure' });
    const warehouseId = url.searchParams.get('warehouse_id') || '';
    const status = url.searchParams.get('status') || '';
    const limit = Number(url.searchParams.get('limit') || '0');
    const offset = Number(url.searchParams.get('offset') || '0');
    const all = ordersForWarehouse(warehouseId)
      .filter((order) => !status || order.status === status);
    return okJson({
      warehouse_id: Number(warehouseId),
      orders: all.slice(offset, offset + limit),
      total: all.length,
      limit,
      offset,
    });
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`) && url.pathname.endsWith('/candidates')) {
    const match = new RegExp(
      `^${ORDERS_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/lines/([^/]+)/candidates$`,
    ).exec(url.pathname);
    if (!match) return errorJson({ error: 'temporary_failure' }, 400);
    const orderId = decodeURIComponent(match[1]);
    const lineId = decodeURIComponent(match[2]);
    if ((server.candidateFailures[lineId] || 0) > 0) {
      server.candidateFailures[lineId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    if (server.candidateHandler) {
      const result = server.candidateHandler(orderId, lineId);
      if (result !== undefined && result !== null) return result;
    }
    const payload = server.candidates[lineId];
    if (!payload) return errorJson({ error: 'prewarehouse_outbound_line_not_found' }, 404);
    return okJson(payload);
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`) && url.pathname.endsWith('/dispatch-note')) {
    const orderId = decodeURIComponent(
      url.pathname.slice(ORDERS_PATH.length + 1, -'/dispatch-note'.length),
    );
    if (server.dispatchHandler) {
      const result = server.dispatchHandler(orderId, options, url);
      if (result !== undefined && result !== null) return result;
    }
    return errorJson({ error: 'unexpected_dispatch_note_request' }, 500);
  }
  if (url.pathname.startsWith(`${ORDERS_PATH}/`)) {
    const orderId = decodeURIComponent(url.pathname.slice(ORDERS_PATH.length + 1));
    if ((server.detailFailures[orderId] || 0) > 0) {
      server.detailFailures[orderId] -= 1;
      return errorJson({ error: 'temporary_failure' });
    }
    const detail = server.details[orderId];
    if (!detail) return errorJson({ error: 'prewarehouse_outbound_not_found' }, 404);
    return okJson(detail);
  }
  throw new Error(`Unexpected api.get call: ${path}`);
}

function resetServer() {
  server = {
    orders: [PARTIAL_DETAIL, COMPLETED_DETAIL, PENDING_DETAIL],
    ordersByWarehouse: null,
    details: {
      [ORDER_PARTIAL_ID]: PARTIAL_DETAIL,
      [ORDER_COMPLETED_ID]: COMPLETED_DETAIL,
      [ORDER_PENDING_ID]: PENDING_DETAIL,
    },
    candidates: {
      [LINE_PALLET]: PALLET_CANDIDATE,
      [LINE_SPEC]: SPEC_CANDIDATE,
      [LINE_EMPTY_PALLET]: EMPTY_PALLET_CANDIDATE,
      [LINE_NO_CANDIDATES]: EMPTY_SPEC_CANDIDATE,
    },
    candidateFailures: {},
    detailFailures: {},
    failures: {},
    override: null,
    candidateHandler: null,
    createHandler: null,
    loadingHandler: null,
    unloadingHandler: null,
    logisticsHandler: null,
    photoHandler: null,
    dispatchHandler: null,
    withdrawHandler: null,
  };
  getCalls = [];
  postCalls = [];
  api.get.mockImplementation((path, options) => {
    getCalls.push({ path, options });
    return handleGet(path, options);
  });
  api.post.mockImplementation((path, payload) => {
    postCalls.push({ path, payload });
    const pathname = urlParts(path).pathname;
    const actionMatch = /\/outbound-orders\/([^/]+)\/(loading|unload)$/.exec(pathname);
    if (actionMatch) {
      const orderId = decodeURIComponent(actionMatch[1]);
      if (actionMatch[2] === 'loading' && server.loadingHandler) {
        return server.loadingHandler(orderId, payload);
      }
      if (actionMatch[2] === 'unload' && server.unloadingHandler) {
        return server.unloadingHandler(orderId, payload);
      }
      throw new Error(`Unexpected api.post call: ${path}`);
    }
    const logisticsMatch = /\/outbound-orders\/([^/]+)\/(shipment\/void|handover\/void|signoff\/void|shipment|handover|signoff)$/.exec(pathname);
    if (logisticsMatch) {
      const orderId = decodeURIComponent(logisticsMatch[1]);
      const action = logisticsMatch[2];
      if (server.logisticsHandler) {
        return server.logisticsHandler(orderId, action, payload);
      }
      throw new Error(`Unexpected api.post call: ${path}`);
    }
    const withdrawMatch = /\/outbound-orders\/([^/]+)\/withdraw$/.exec(pathname);
    if (withdrawMatch) {
      const orderId = decodeURIComponent(withdrawMatch[1]);
      if (server.withdrawHandler) return server.withdrawHandler(orderId, payload);
      throw new Error(`Unexpected api.post call: ${path}`);
    }
    if (pathname === ORDERS_PATH && server.createHandler) {
      return server.createHandler(payload);
    }
    throw new Error(`Unexpected api.post call: ${path}`);
  });
}

function putOrderDetail(detail) {
  server.details[detail.order_id] = detail;
  server.orders = server.orders.map((order) => (
    order.order_id === detail.order_id ? detail : order
  ));
}

function routerTree() {
  return (
    <MemoryRouter initialEntries={[ROUTE]}>
      <Routes>
        <Route path={ROUTE} element={<ShipyardPrewarehouseOutbound />} />
      </Routes>
    </MemoryRouter>
  );
}

function callsFor(pathname) {
  return getCalls.filter(({ path }) => urlParts(path).pathname === pathname);
}

function listCalls() {
  return getCalls.filter(({ path }) => urlParts(path).pathname === ORDERS_PATH);
}

function candidateCalls(lineId) {
  return getCalls.filter(({ path }) => {
    const pathname = urlParts(path).pathname;
    return pathname.startsWith(`${ORDERS_PATH}/`)
      && pathname.endsWith('/candidates')
      && (!lineId || decodeURIComponent(pathname.split('/lines/')[1].split('/')[0]) === lineId);
  });
}

function dispatchNoteCalls() {
  return getCalls.filter(({ path }) => {
    const pathname = urlParts(path).pathname;
    return pathname.startsWith(`${ORDERS_PATH}/`) && pathname.endsWith('/dispatch-note');
  });
}

function rowFor(text) {
  return screen.getAllByText(text)
    .map((node) => node.closest('tr'))
    .find(Boolean);
}

function detailField(root, label) {
  const labelNode = within(root).getAllByText(label)
    .find((node) => node.classList.contains('detail-label'));
  return labelNode.closest('.prewarehouse-detail-field');
}

async function waitForInitialList() {
  await screen.findByText('SRC-PARTIAL');
  await waitFor(() => expect(screen.queryByText('正在加载出库单…')).toBeNull());
}

async function openPartialDetail() {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  return dialog;
}

async function openCompletedDetail() {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  return dialog;
}

beforeEach(async () => {
  vi.clearAllMocks();
  warehouseState.warehouseId = 1;
  authState.user = { role: 'SHIPYARD_MANAGER' };
  window.localStorage.clear();
  resetServer();
  originalCreateObjectURL = URL.createObjectURL;
  originalRevokeObjectURL = URL.revokeObjectURL;
  URL.createObjectURL = vi.fn(() => 'blob:outbound-photo-original');
  URL.revokeObjectURL = vi.fn();
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.restoreAllMocks();
});

test('F171 首屏只读列表：状态、单号/来源、需求/已出/剩余合计、创建人时与刷新', async () => {
  render(routerTree());
  await waitForInitialList();

  expect(screen.getByRole('heading', { name: '前置仓出库' })).toBeInTheDocument();
  expect(getCalls.map(({ path }) => path)).toEqual([
    `${ORDERS_PATH}?warehouse_id=1&limit=50&offset=0`,
  ]);
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '出库单号',
    '来源',
    '来源单据号',
    '出库状态',
    '装车状态',
    '总物流状态',
    '需求合计',
    '已出合计',
    '剩余合计',
    '创建人 / 时间',
    '操作',
  ]);

  const partialRow = rowFor(ORDER_PARTIAL_ID);
  expect(partialRow).toHaveTextContent(ORDER_PARTIAL_ID);
  expect(partialRow).toHaveTextContent('SRC-PARTIAL');
  expect(partialRow).toHaveTextContent('部分出库');
  expect(partialRow).toHaveTextContent('18');
  expect(partialRow).toHaveTextContent('8');
  expect(partialRow).toHaveTextContent('10');
  expect(partialRow).toHaveTextContent('manager1');
  expect(partialRow).toHaveTextContent('2026-12-27 10:00');
  expect(within(partialRow).getByRole('button', { name: '查看详情' })).toBeInTheDocument();

  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已出库');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('SRC-DONE');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('待出库');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('—');
  expect(screen.getByRole('button', { name: '新建出库单' })).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();
});

test('F171 只有 ADMIN/SHIPYARD_MANAGER/OUTBOUND 可见新建；VIEWER 等只读且无确认 POST', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    expect(screen.getByRole('button', { name: '新建出库单' })).toBeInTheDocument();
  }
  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    expect(screen.queryByRole('button', { name: '新建出库单' })).toBeNull();
    fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
    fireEvent.click(within(lines[0]).getByRole('button', { name: '查看候选' }));
    const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
    await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'PALLET'));
    expect(api.post).not.toHaveBeenCalled();
    expect(api.postForm).not.toHaveBeenCalled();
  }
});

test('F171 状态筛选回到第一页，分页每页 50，刷新保留状态与 offset', async () => {
  server.orders = Array.from({ length: 51 }, (_, index) => ({
    ...PENDING_DETAIL,
    order_id: `page-order-${String(index).padStart(2, '0')}`,
    source_document_no: `SRC-PAGE-${index}`,
    status: index === 0 ? 'COMPLETED' : 'PENDING',
    requested_quantity_total: '4.0000',
    remaining_quantity_total: '4.0000',
  }));
  render(routerTree());
  await screen.findByText('SRC-PAGE-0');
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(50);
  expect(screen.getByText('第 1 / 2 页（共 51 条）')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('offset')).toBe('50');
  });
  await screen.findByText('SRC-PAGE-50');
  expect(screen.queryByText('SRC-PAGE-0')).toBeNull();
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(listCalls()).toHaveLength(3));
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('50');

  fireEvent.change(screen.getByLabelText('按出库状态筛选'), {
    target: { value: 'COMPLETED' },
  });
  await waitFor(() => {
    const last = listCalls().at(-1);
    expect(queryParams(last.path).get('status')).toBe('COMPLETED');
    expect(queryParams(last.path).get('offset')).toBe('0');
  });
  await screen.findByText('SRC-PAGE-0');
  expect(screen.queryByText('SRC-PAGE-50')).toBeNull();
  expect(screen.getAllByRole('button', { name: '查看详情' })).toHaveLength(1);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 列表加载失败显示本地可读错误，重试恢复原筛选并显示行', async () => {
  server.failures.list = 1;
  render(routerTree());
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('出库单加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  expect(screen.queryByRole('columnheader')).toBeNull();
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await screen.findByText('SRC-PARTIAL');
  expect(listCalls()).toHaveLength(2);
  expect(screen.queryByRole('alert')).toBeNull();
});

test('F171 新建浮窗本地校验空行/坏数/增减行，可选托盘和规格不先验', async () => {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  expect(await screen.findByRole('heading', { name: '新建手工出库单' })).toBeInTheDocument();
  let lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(1);
  let first = lines[0];
  expect(within(first).getByRole('button', { name: '移除第 1 行' })).toBeDisabled();

  const submit = screen.getByRole('button', { name: '创建出库单' });
  fireEvent.click(submit);
  expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('第 1 行：请填写船号。');
  expect(postCalls).toHaveLength(0);

  fireEvent.change(within(first).getByLabelText('船号'), { target: { value: 'H-LOCAL' } });
  for (const bad of ['', '0', '-1', 'abc', '1.23456', 'Infinity']) {
    fireEvent.change(within(first).getByLabelText(/需求数量/), { target: { value: bad } });
    fireEvent.click(submit);
    expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
      .toHaveTextContent('第 1 行：需求数量必须是大于 0 且最多 4 位小数的数字。');
  }
  expect(postCalls).toHaveLength(0);

  fireEvent.change(within(first).getByLabelText(/需求数量/), { target: { value: '1.5' } });
  fireEvent.click(screen.getByRole('button', { name: '添加一行' }));
  lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(2);
  expect(within(lines[0]).getByRole('button', { name: '移除第 1 行' })).toBeEnabled();
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), {
    target: { value: '0.0001' },
  });
  fireEvent.click(submit);
  expect(await screen.findByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('第 2 行：请填写船号。');
  expect(screen.getByTestId('prewarehouse-outbound-create-error'))
    .toHaveTextContent('字段：lines[1].ship_no');
  expect(lines[1]).toHaveAttribute('aria-invalid', 'true');
  expect(postCalls).toHaveLength(0);

  fireEvent.click(within(lines[1]).getByRole('button', { name: '移除第 2 行' }));
  lines = screen.getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(1);
  expect(within(lines[0]).getByRole('button', { name: '移除第 1 行' })).toBeDisabled();
});

test('F171 新建成功只发约定 POST，关窗刷新并打开新单', async () => {
  let capturedPayload = null;
  server.createHandler = (payload) => {
    capturedPayload = payload;
    const lines = payload.lines.map((line, index) => outboundLine(`new-line-${index}`, index + 1, {
      order_id: ORDER_NEW_ID,
      ship_no: line.ship_no,
      pallet_no: line.pallet_no,
      material_spec: line.material_spec,
      requested_quantity: Number(line.requested_quantity).toFixed(4),
      remaining_quantity: Number(line.requested_quantity).toFixed(4),
    }));
    const created = {
      ...PENDING_DETAIL,
      order_id: ORDER_NEW_ID,
      source_document_no: payload.source_document_no,
      requested_quantity_total: '2.5001',
      remaining_quantity_total: '2.5001',
      lines,
      created_by: 'manager1',
    };
    server.orders = [created, ...server.orders];
    server.details[ORDER_NEW_ID] = created;
    return okJson(created, 201);
  };

  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  const createDialog = await screen.findByRole('dialog', { name: '新建手工出库单' });
  fireEvent.change(within(createDialog).getByLabelText('来源单据号（可选）'), {
    target: { value: '  SRC-NEW  ' },
  });
  let lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[0]).getByLabelText('船号'), { target: { value: ' H-NEW ' } });
  fireEvent.change(within(lines[0]).getByLabelText('托盘号（可选）'), { target: { value: '   ' } });
  fireEvent.change(within(lines[0]).getByLabelText('物资规格（可选）'), { target: { value: ' 规格甲 ' } });
  fireEvent.change(within(lines[0]).getByLabelText(/需求数量/), { target: { value: '2.5' } });
  fireEvent.click(within(createDialog).getByRole('button', { name: '添加一行' }));
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[1]).getByLabelText('船号'), { target: { value: 'H-NEW-2' } });
  fireEvent.change(within(lines[1]).getByLabelText('托盘号（可选）'), { target: { value: ' P-2 ' } });
  fireEvent.change(within(lines[1]).getByLabelText('物资规格（可选）'), { target: { value: '  ' } });
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), { target: { value: '0.0001' } });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));

  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(capturedPayload).toEqual({
    warehouse_id: 1,
    source_document_no: 'SRC-NEW',
    lines: [
      {
        ship_no: 'H-NEW',
        pallet_no: null,
        material_spec: '规格甲',
        requested_quantity: '2.5',
      },
      {
        ship_no: 'H-NEW-2',
        pallet_no: 'P-2',
        material_spec: null,
        requested_quantity: '0.0001',
      },
    ],
  });
  expect(Object.keys(capturedPayload).sort()).toEqual([
    'lines',
    'source_document_no',
    'warehouse_id',
  ]);
  expect(Object.keys(capturedPayload.lines[0]).sort()).toEqual([
    'material_spec',
    'pallet_no',
    'requested_quantity',
    'ship_no',
  ]);

  const detail = await screen.findByRole('dialog', { name: '出库单详情' });
  await within(detail).findByText('H-NEW');
  expect(within(detail).getByText('H-NEW-2')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: '新建手工出库单' })).toBeNull();
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(callsFor(`${ORDERS_PATH}/${ORDER_NEW_ID}`)).toHaveLength(1);
  expect(queryParams(listCalls().at(-1).path).get('offset')).toBe('0');
  expect(postCalls[0].path).toBe(ORDERS_PATH);
  expect(api.postForm).not.toHaveBeenCalled();
});

test('F171 创建 422 按后端 message/field 定位并保留全部输入，不刷新不打开错误单', async () => {
  const backendMessage = 'lines[1].requested_quantity 超出后端允许的数量上限';
  server.createHandler = () => errorJson({
    error: 'prewarehouse_outbound_invalid',
    messages: [{
      field: 'lines[1].requested_quantity',
      message: backendMessage,
    }],
  }, 422);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(screen.getByRole('button', { name: '新建出库单' }));
  const createDialog = await screen.findByRole('dialog', { name: '新建手工出库单' });
  fireEvent.change(within(createDialog).getByLabelText('来源单据号（可选）'), {
    target: { value: 'SRC-REJECT' },
  });
  let lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[0]).getByLabelText('船号'), { target: { value: 'H-OK' } });
  fireEvent.change(within(lines[0]).getByLabelText(/需求数量/), { target: { value: '1' } });
  fireEvent.click(within(createDialog).getByRole('button', { name: '添加一行' }));
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  fireEvent.change(within(lines[1]).getByLabelText('船号'), { target: { value: 'H-BACKEND-BAD' } });
  fireEvent.change(within(lines[1]).getByLabelText('托盘号（可选）'), { target: { value: 'P-BAD' } });
  fireEvent.change(within(lines[1]).getByLabelText('物资规格（可选）'), {
    target: { value: '后端校验规格' },
  });
  fireEvent.change(within(lines[1]).getByLabelText(/需求数量/), {
    target: { value: '999999999999999.9999' },
  });
  fireEvent.click(screen.getByRole('button', { name: '创建出库单' }));

  const alert = await within(createDialog).findByTestId('prewarehouse-outbound-create-error');
  expect(alert).toHaveTextContent(backendMessage);
  expect(alert).toHaveTextContent('字段：lines[1].requested_quantity');
  expect(screen.getByRole('dialog', { name: '新建手工出库单' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: '出库单详情' })).toBeNull();
  expect(within(createDialog).getByLabelText('来源单据号（可选）')).toHaveValue('SRC-REJECT');
  lines = within(createDialog).getAllByTestId('prewarehouse-outbound-create-line');
  expect(lines).toHaveLength(2);
  expect(within(lines[0]).getByLabelText('船号')).toHaveValue('H-OK');
  expect(within(lines[1]).getByLabelText('船号')).toHaveValue('H-BACKEND-BAD');
  expect(within(lines[1]).getByLabelText('托盘号（可选）')).toHaveValue('P-BAD');
  expect(within(lines[1]).getByLabelText('物资规格（可选）')).toHaveValue('后端校验规格');
  const badQuantity = within(lines[1]).getByLabelText(/需求数量/);
  expect(badQuantity).toHaveValue('999999999999999.9999');
  expect(badQuantity).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getByRole('button', { name: '创建出库单' })).toBeEnabled();
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2));
  expect(postCalls).toHaveLength(1);
  expect(getCalls.some(({ path }) => path === `${ORDERS_PATH}/${ORDER_NEW_ID}`)).toBe(false);
});

test('F171 详情显示单头、四行原值/三量/状态、确认记录逐 allocation 与照片名，无确认按钮', async () => {
  const dialog = await openPartialDetail();
  expect(within(dialog).getByRole('heading', { name: '出库单详情' })).toBeInTheDocument();
  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '出库单号')).toHaveTextContent(ORDER_PARTIAL_ID);
  expect(detailField(summary, '来源单据号')).toHaveTextContent('SRC-PARTIAL');
  expect(detailField(summary, '出库状态')).toHaveTextContent('部分出库');
  expect(detailField(summary, '需求合计')).toHaveTextContent('18');
  expect(detailField(summary, '已出合计')).toHaveTextContent('8');
  expect(detailField(summary, '剩余合计')).toHaveTextContent('10');
  expect(detailField(summary, '创建人')).toHaveTextContent('manager1');
  expect(detailField(summary, '创建时间')).toHaveTextContent('2026-12-27 10:00');

  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  expect(lines).toHaveLength(4);
  expect(within(lines[0]).getByText('第 1 行')).toBeInTheDocument();
  expect(detailField(lines[0], '船号')).toHaveTextContent('H-OUT-A');
  expect(detailField(lines[0], '原托盘号')).toHaveTextContent('P-1');
  expect(detailField(lines[0], '原物资规格')).toHaveTextContent('规格甲');
  expect(detailField(lines[0], '需求数量')).toHaveTextContent('10');
  expect(detailField(lines[0], '已出数量')).toHaveTextContent('5');
  expect(detailField(lines[0], '剩余数量')).toHaveTextContent('5');
  expect(detailField(lines[0], '行状态')).toHaveTextContent('部分出库');
  expect(detailField(lines[1], '原托盘号')).toHaveTextContent('—');
  expect(detailField(lines[2], '船号')).toHaveTextContent('H-OUT-B');
  expect(detailField(lines[2], '原托盘号')).toHaveTextContent('P-EMPTY');
  expect(detailField(lines[2], '行状态')).toHaveTextContent('待出库');
  expect(detailField(lines[3], '原物资规格')).toHaveTextContent('无库存规格');
  expect(detailField(lines[3], '剩余数量')).toHaveTextContent('1');

  const confirmations = within(dialog).getAllByTestId('prewarehouse-outbound-confirmation');
  expect(confirmations).toHaveLength(1);
  expect(detailField(confirmations[0], '确认模式')).toHaveTextContent('按规格出库');
  expect(detailField(confirmations[0], '操作人')).toHaveTextContent('outbound1');
  expect(detailField(confirmations[0], '操作时间')).toHaveTextContent('2026-12-27 11:00');
  expect(within(confirmations[0]).getByText(CONFIRMATION_PARTIAL_ID)).toBeInTheDocument();
  expect(within(confirmations[0]).getByTestId('prewarehouse-outbound-confirmation-photos'))
    .toHaveTextContent('照片名：出库照一.png、出库照二.png');

  const allocationTable = within(confirmations[0]).getByTestId('prewarehouse-outbound-allocations');
  expect(within(allocationTable).getAllByRole('columnheader').map((node) => node.textContent))
    .toEqual(['对象类型', '对象标识', '物资规格', '出库数量']);
  const allocationRows = within(allocationTable).getAllByRole('row').slice(1);
  expect(allocationRows).toHaveLength(3);
  expect(allocationRows[0]).toHaveTextContent('托盘');
  expect(allocationRows[0]).toHaveTextContent('P-CAND');
  expect(allocationRows[0]).toHaveTextContent('规格甲');
  expect(allocationRows[0]).toHaveTextContent('1');
  expect(allocationRows[0]).not.toHaveTextContent('D-CAND');
  expect(allocationRows[1]).toHaveTextContent('图号');
  expect(allocationRows[1]).toHaveTextContent('D-CAND');
  expect(allocationRows[1]).not.toHaveTextContent('手工候选');
  expect(allocationRows[2]).toHaveTextContent('物资');
  expect(allocationRows[2]).toHaveTextContent('手工候选');
  expect(allocationRows[2]).toHaveTextContent('规格甲');

  expect(within(dialog).getByRole('heading', { name: '出库原图（2）' })).toBeInTheDocument();
  const buttonTexts = within(dialog).getAllByRole('button').map((button) => button.textContent.trim());
  expect(buttonTexts.some((text) => /编辑|删除|确认出库/.test(text))).toBe(false);
  expect(buttonTexts.filter((text) => text === '撤回入库')).toHaveLength(1);
  expect(buttonTexts.filter((text) => text === '查看候选')).toHaveLength(4);
  expect(api.post).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  const pendingDialog = await screen.findByRole('dialog');
  await within(pendingDialog).findByText('出库单概况');
  expect(within(pendingDialog).getByTestId('prewarehouse-outbound-confirmations-empty'))
    .toHaveTextContent('暂无确认记录。');
  expect(within(pendingDialog).getByTestId('prewarehouse-outbound-detail-photos'))
    .toHaveTextContent('暂无出库原图');
  expect(within(pendingDialog).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(1);
});

test('F171 候选只在点击后加载 PALLET：可出合计、多规格三量、剩余/实收和状态', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  expect(candidateCalls()).toHaveLength(0);

  const pending = deferred();
  server.candidateHandler = (orderId, lineId) => (lineId === LINE_PALLET
    ? pending.promise
    : null);
  fireEvent.click(within(lines[0]).getByRole('button', { name: '查看候选' }));
  await waitFor(() => expect(candidateCalls(LINE_PALLET)).toHaveLength(1));
  expect(candidateCalls(LINE_PALLET)[0].path)
    .toBe(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}/lines/${LINE_PALLET}/candidates`);
  expect(candidateCalls(LINE_PALLET)[0].options.signal).toBeTruthy();
  expect(within(lines[0]).getByRole('button', { name: '正在加载候选…' })).toBeDisabled();
  expect(within(lines[0]).getAllByText('正在加载候选…')).toHaveLength(2);

  pending.resolve(okJson(PALLET_CANDIDATE));
  const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'PALLET'));
  expect(panel).toHaveTextContent('整托出库候选');
  expect(panel).toHaveTextContent('仅作只读预览');
  expect(detailField(panel, '对象类型')).toHaveTextContent('托盘');
  expect(detailField(panel, '船号')).toHaveTextContent('H-OUT-A');
  expect(detailField(panel, '原托盘号')).toHaveTextContent('P-1');
  expect(detailField(panel, '可出合计')).toHaveTextContent('6');

  const table = within(panel).getByTestId('prewarehouse-outbound-pallet-specs');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '物资规格',
    '实收',
    '已出',
    '剩余',
    '剩余/实收',
    '库存状态',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent('规格甲');
  expect(rows[0]).toHaveTextContent('7');
  expect(rows[0]).toHaveTextContent('2');
  expect(rows[0]).toHaveTextContent('5');
  expect(rows[0]).toHaveTextContent('5/7');
  expect(rows[0]).toHaveTextContent('部分物资已出');
  expect(rows[1]).toHaveTextContent('规格乙');
  expect(rows[1]).toHaveTextContent('0/3');
  expect(rows[1]).toHaveTextContent('已出库');
  expect(rows[2]).toHaveTextContent('未填规格');
  expect(rows[2]).toHaveTextContent('1/1');
  expect(rows[2]).toHaveTextContent('在库');
  expect(within(panel).queryAllByRole('checkbox')).toHaveLength(0);
  expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 SPEC 候选只读列真实对象/规格/三量与分数，明确须现场小程序确认且不提供勾选', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[1]).getByRole('button', { name: '查看候选' }));
  const panel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(panel).toHaveAttribute('data-mode', 'SPEC'));
  expect(candidateCalls(LINE_SPEC)).toHaveLength(1);
  expect(panel).toHaveTextContent('按规格候选');
  expect(panel).toHaveTextContent('须由现场在小程序选择并确认');
  expect(panel).toHaveTextContent('本页不勾选、不提交确认');
  expect(within(panel).queryByText('可出合计')).toBeNull();

  const table = within(panel).getByTestId('prewarehouse-outbound-spec-candidates');
  expect(within(table).getAllByRole('columnheader').map((node) => node.textContent)).toEqual([
    '对象类型',
    '对象标识',
    '物资规格',
    '实收',
    '已出',
    '剩余',
    '剩余/实收',
  ]);
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toHaveTextContent('托盘');
  expect(rows[0]).toHaveTextContent('P-CAND');
  expect(rows[0]).not.toHaveTextContent('D-CAND');
  expect(rows[0]).toHaveTextContent('规格甲');
  expect(rows[0]).toHaveTextContent('7');
  expect(rows[0]).toHaveTextContent('2');
  expect(rows[0]).toHaveTextContent('5/7');
  expect(rows[1]).toHaveTextContent('图号');
  expect(rows[1]).toHaveTextContent('D-CAND');
  expect(rows[1]).toHaveTextContent('规格甲');
  expect(rows[1]).toHaveTextContent('6');
  expect(rows[1]).toHaveTextContent('1');
  expect(rows[1]).toHaveTextContent('5/6');
  expect(rows[2]).toHaveTextContent('物资');
  expect(rows[2]).toHaveTextContent('手工候选');
  expect(rows[2]).toHaveTextContent('规格甲');
  expect(rows[2]).toHaveTextContent('4');
  expect(rows[2]).toHaveTextContent('0');
  expect(rows[2]).toHaveTextContent('4/4');
  expect(within(panel).queryAllByRole('checkbox')).toHaveLength(0);
  expect(within(panel).queryAllByRole('radio')).toHaveLength(0);
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 空候选/已空整托如实显示：SPEC 空数组为无可用库存，PALLET available 0 不造库存', async () => {
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');

  fireEvent.click(within(lines[2]).getByRole('button', { name: '查看候选' }));
  const exhaustedPanel = await within(lines[2]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(exhaustedPanel).toHaveAttribute('data-mode', 'PALLET'));
  expect(detailField(exhaustedPanel, '原托盘号')).toHaveTextContent('P-EMPTY');
  expect(detailField(exhaustedPanel, '可出合计')).toHaveTextContent('0');
  const exhaustedRows = within(
    within(exhaustedPanel).getByTestId('prewarehouse-outbound-pallet-specs'),
  ).getAllByRole('row').slice(1);
  expect(exhaustedRows).toHaveLength(2);
  expect(exhaustedRows[0]).toHaveTextContent('0/2');
  expect(exhaustedRows[0]).toHaveTextContent('已出库');
  expect(exhaustedRows[1]).toHaveTextContent('0/0.5');
  expect(exhaustedRows[1]).toHaveTextContent('已出库');

  fireEvent.click(within(lines[3]).getByRole('button', { name: '查看候选' }));
  const emptyPanel = await within(lines[3]).findByTestId('prewarehouse-outbound-candidates');
  await waitFor(() => expect(emptyPanel).toHaveAttribute('data-mode', 'SPEC'));
  expect(emptyPanel).toHaveTextContent('须由现场在小程序选择并确认');
  expect(within(emptyPanel).getByTestId('prewarehouse-outbound-candidates-empty'))
    .toHaveTextContent('无可用库存/候选');
  expect(within(emptyPanel).queryByTestId('prewarehouse-outbound-spec-candidates')).toBeNull();
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 单个候选失败只在行内提示并可重试，不关闭或重置详情', async () => {
  server.candidateFailures[LINE_SPEC] = 1;
  const dialog = await openPartialDetail();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[1]).getByRole('button', { name: '查看候选' }));
  const panel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  const alert = await within(panel).findByRole('alert');
  expect(alert).toHaveTextContent('候选加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(within(dialog).getAllByTestId('prewarehouse-outbound-line')).toHaveLength(4);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(1);

  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  const table = await within(panel).findByTestId('prewarehouse-outbound-spec-candidates');
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  expect(within(panel).queryByRole('alert')).toBeNull();
  expect(candidateCalls(LINE_SPEC)).toHaveLength(2);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(1);
  expect(within(dialog).getByTestId('prewarehouse-outbound-detail-summary')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 详情加载失败弹窗内重试恢复，403/404 不泄露响应原文', async () => {
  server.detailFailures[ORDER_PARTIAL_ID] = 1;
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  const alert = await within(dialog).findByRole('alert');
  expect(alert).toHaveTextContent('出库单详情加载失败 → 请点击「重试」再试。');
  expect(alert).not.toHaveTextContent('temporary_failure');
  fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
  await within(dialog).findByText('出库单概况');
  expect(callsFor(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}`)).toHaveLength(2);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  server.override = (path, url) => {
    if (url.pathname === `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`) {
      return errorJson({ error: 'raw-secret-token' }, 404);
    }
    return null;
  };
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog');
  await waitFor(() => expect(within(dialog).getByRole('alert'))
    .toHaveTextContent('出库单详情加载失败 → 请点击「重试」再试。'));
  expect(within(dialog).getByRole('alert')).not.toHaveTextContent('raw-secret-token');
});

test('F171 出库原图只在点击时用 outbound-label-photos 取 Blob，关闭 revoke，不落公开 URL', async () => {
  const dialog = await openPartialDetail();
  expect(within(dialog).getByRole('heading', { name: '出库原图（2）' })).toBeInTheDocument();
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`))).toBe(false);
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${INBOUND_PHOTO_PATH}/`))).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: '查看出库原图 出库照一.png' }));
  const photoHeading = await screen.findByRole('heading', { name: '出库原图 · 出库照一.png' });
  const photoDialog = photoHeading.closest('.modal');
  await waitFor(() => expect(within(photoDialog).getByRole('img', { name: '出库原图 出库照一.png' }))
    .toHaveAttribute('src', 'blob:outbound-photo-original'));
  const photoCalls = getCalls.filter(({ path }) => urlParts(path).pathname.startsWith(`${PHOTO_PATH}/`));
  expect(photoCalls).toHaveLength(1);
  expect(urlParts(photoCalls[0].path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_A_ID}`);
  expect(photoCalls[0].options).toMatchObject({ cache: 'no-store', silentPermissionDenied: true });
  expect(photoCalls[0].options.signal).toBeTruthy();
  expect(getCalls.some(({ path }) => urlParts(path).pathname.startsWith(`${INBOUND_PHOTO_PATH}/`))).toBe(false);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain(PHOTO_A_ID);
  for (let index = 0; index < window.localStorage.length; index += 1) {
    expect(window.localStorage.getItem(window.localStorage.key(index)) || '').not.toContain(PHOTO_A_ID);
  }

  fireEvent.click(within(photoDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '出库原图 · 出库照一.png' })).toBeNull());
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:outbound-photo-original');
  expect(within(dialog).getByText('出库单概况')).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 原图组件默认入库路径与显式出库路径互不串用', async () => {
  render(
    <>
      <PrewarehouseLabelPhotoViewer photos={[PHOTO_A]} contextKey="inbound-viewer" />
      <PrewarehouseLabelPhotoViewer
        photos={[PHOTO_A]}
        contextKey="outbound-viewer"
        photoPath={PHOTO_PATH}
        i18nPrefix="shipyardPrewarehouse.outbound.photos"
      />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: '查看出库原图 出库照一.png' }));
  await screen.findByRole('heading', { name: '出库原图 · 出库照一.png' });
  const outboundImage = await screen.findByRole('img', { name: '出库原图 出库照一.png' });
  expect(outboundImage).toHaveAttribute('src', 'blob:outbound-photo-original');
  expect(urlParts(getCalls.at(-1).path).pathname).toBe(`${PHOTO_PATH}/${PHOTO_A_ID}`);
  const outboundDialog = screen.getByRole('heading', { name: '出库原图 · 出库照一.png' })
    .closest('.modal');
  fireEvent.click(within(outboundDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '出库原图 · 出库照一.png' })).toBeNull());
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1));

  fireEvent.click(screen.getByRole('button', { name: '查看吊牌原图 出库照一.png' }));
  await screen.findByRole('heading', { name: '吊牌原图 · 出库照一.png' });
  const inboundImage = await screen.findByRole('img', { name: '吊牌原图 出库照一.png' });
  expect(inboundImage).toHaveAttribute('src', 'blob:outbound-photo-original');
  expect(urlParts(getCalls.at(-1).path).pathname).toBe(`${INBOUND_PHOTO_PATH}/${PHOTO_A_ID}`);
  const inboundDialog = screen.getByRole('heading', { name: '吊牌原图 · 出库照一.png' })
    .closest('.modal');
  fireEvent.click(within(inboundDialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: '吊牌原图 · 出库照一.png' })).toBeNull());
  expect(getCalls.filter(({ path }) => urlParts(path).pathname.includes('label-photos'))).toHaveLength(2);
  await waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2));
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 切仓隔离旧仓慢响应，未选仓不发请求并显示仓库提示', async () => {
  const pending = deferred();
  server.override = (path, url) => (
    url.pathname === ORDERS_PATH
      && queryParams(path).get('warehouse_id') === '1'
      ? pending.promise
      : null
  );
  const view = render(routerTree());
  await act(async () => { await Promise.resolve(); });
  warehouseState.warehouseId = 2;
  server.ordersByWarehouse = { 2: [] };
  server.override = null;
  view.rerender(routerTree());
  await waitFor(() => expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument());
  pending.resolve(okJson({
    warehouse_id: 1,
    orders: [PARTIAL_DETAIL],
    total: 1,
    limit: 50,
    offset: 0,
  }));
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  expect(screen.queryByText('SRC-PARTIAL')).toBeNull();
  expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument();

  cleanup();
  warehouseState.warehouseId = null;
  resetServer();
  render(routerTree());
  expect(screen.getByRole('heading', { name: '前置仓出库' })).toBeInTheDocument();
  expect(screen.getByText('未选择仓库 → 请先在顶部选择仓库。')).toBeInTheDocument();
  expect(getCalls).toHaveLength(0);
  expect(api.post).not.toHaveBeenCalled();
});

test('F171 英文界面出库状态、详情与候选只读说明使用同步文案', async () => {
  await i18n.changeLanguage('en');
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  expect(screen.getByRole('heading', { name: 'Pre-warehouse outbound' })).toBeInTheDocument();
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent)).toContain('Outbound status');
  expect(rowFor(ORDER_PARTIAL_ID)).toHaveTextContent('Partially outbound');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('Outbound complete');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('Pending outbound');
  expect(screen.getByRole('button', { name: 'New outbound order' })).toBeInTheDocument();

  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Outbound order summary');
  expect(within(dialog).getByRole('heading', { name: 'Outbound order details' })).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: 'Outbound lines (4)' })).toBeInTheDocument();
  expect(detailField(dialog, 'Outbound status')).toHaveTextContent('Partially outbound');
  expect(within(dialog).getByRole('heading', { name: 'Outbound originals (2)' })).toBeInTheDocument();
  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  fireEvent.click(within(lines[0]).getByRole('button', { name: 'View candidates' }));
  const panel = await within(lines[0]).findByTestId('prewarehouse-outbound-candidates');
  expect(panel).toHaveTextContent('Whole-pallet candidate');
  expect(panel).toHaveTextContent('Available total');
  expect(within(panel).getByText('Partially shipped')).toBeInTheDocument();
  expect(within(panel).getByText('Shipped')).toBeInTheDocument();
  fireEvent.click(within(lines[1]).getByRole('button', { name: 'View candidates' }));
  const specPanel = await within(lines[1]).findByTestId('prewarehouse-outbound-candidates');
  expect(specPanel).toHaveTextContent('Specification candidates');
  expect(specPanel).toHaveTextContent('Nothing is selected or confirmed here');
  expect(api.post).not.toHaveBeenCalled();
});

test('F183 列表与详情显示独立装车状态、当前装车和历史空态，原订单数量不变', async () => {
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();

  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已出库');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已装车');
  expect(rowFor(ORDER_PARTIAL_ID)).toHaveTextContent('部分出库');
  expect(rowFor(ORDER_PARTIAL_ID)).toHaveTextContent('未装车');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('待出库');
  expect(rowFor(ORDER_PENDING_ID)).toHaveTextContent('未装车');

  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '出库状态')).toHaveTextContent('已出库');
  expect(detailField(summary, '装车状态')).toHaveTextContent('已装车');
  expect(detailField(summary, '需求合计')).toHaveTextContent('5');
  expect(detailField(summary, '已出合计')).toHaveTextContent('5');
  expect(detailField(summary, '剩余合计')).toHaveTextContent('0');

  const current = within(dialog).getByTestId('prewarehouse-outbound-current-loading');
  expect(detailField(current, '装车人')).toHaveTextContent('loader1');
  expect(detailField(current, '装车时间')).toHaveTextContent('2026-12-27 13:00');
  expect(detailField(current, '备注')).toHaveTextContent('整单装车备注');
  expect(within(dialog).getByRole('heading', { name: '装载历史（1）' })).toBeInTheDocument();
  const historyItem = within(dialog).getByTestId('prewarehouse-outbound-loading-history-item');
  expect(historyItem).toHaveAttribute('data-voided', 'false');
  expect(historyItem).toHaveTextContent('装车记录 1');
  expect(historyItem).toHaveTextContent('当前有效');
  expect(historyItem).toHaveTextContent('loader1');
  expect(historyItem).toHaveTextContent('整单装车备注');
  expect(historyItem).not.toHaveTextContent('已作废');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-loading-history-empty')).toBeNull();

  const lines = within(dialog).getAllByTestId('prewarehouse-outbound-line');
  expect(lines).toHaveLength(1);
  expect(detailField(lines[0], '已出数量')).toHaveTextContent('5');
  expect(detailField(lines[0], '剩余数量')).toHaveTextContent('0');
  expect(detailField(lines[0], '行状态')).toHaveTextContent('已出库');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '装车状态',
  )).toHaveTextContent('未装车');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-loading-empty'))
    .toHaveTextContent('尚未装车。');
  expect(within(dialog).getByRole('heading', { name: '装载历史（0）' })).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-loading-history-empty'))
    .toHaveTextContent('暂无装载历史。');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-loading-history-item')).toBeNull();
});

test('F183 仅完成且未装车且有写权限可装车，已装有撤销；只读和未完成不显示写按钮', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    const loadButton = within(dialog).getByTestId('prewarehouse-outbound-load-open');
    expect(loadButton).toHaveTextContent('确认装车');
    expect(loadButton).toHaveClass('btn-primary');
    expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  }

  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    for (const loaded of [false, true]) {
      cleanup();
      resetServer();
      authState.user = { role };
      if (loaded) putOrderDetail(LOADED_DETAIL);
      render(routerTree());
      await waitForInitialList();
      fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
      const dialog = await screen.findByRole('dialog');
      await within(dialog).findByText('出库单概况');
      expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
      expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
      expect(within(dialog).queryByRole('button', { name: /装车/ })).toBeNull();
    }
  }

  cleanup();
  resetServer();
  authState.user = { role: 'OUTBOUND' };
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  let dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  expect(within(dialog).getByTestId('prewarehouse-outbound-unload-open')).toHaveTextContent('撤销装车');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  for (const orderId of [ORDER_PARTIAL_ID, ORDER_PENDING_ID]) {
    fireEvent.click(within(rowFor(orderId)).getByRole('button', { name: '查看详情' }));
    dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
    expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }
  expect(api.post).not.toHaveBeenCalled();

  cleanup();
  resetServer();
  authState.user = { role: 'SHIPYARD_MANAGER' };
  putOrderDetail({
    ...COMPLETED_DETAIL,
    lines: [{ ...LINE_COMPLETED, status: 'PARTIAL' }],
  });
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
});

test('F183 装车浮窗取消不提交、备注校验/裁剪、201 严格 body 并更新详情和列表', async () => {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));

  let actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  expect(within(actionDialog).getByText(
    '整单全部已确认出库量一次装车，不改库存/不拆行。',
  )).toBeInTheDocument();
  expect(within(actionDialog).getByText(`出库单号：${ORDER_COMPLETED_ID}`)).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  expect(api.post).not.toHaveBeenCalled();
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('未装车');

  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  const notesInput = within(actionDialog).getByLabelText('装车备注（可选）');
  expect(notesInput).toHaveAttribute('maxLength', '500');
  fireEvent.change(notesInput, { target: { value: 'N'.repeat(501) } });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('装车备注最多 500 个字符。');
  expect(api.post).not.toHaveBeenCalled();

  let received = null;
  server.loadingHandler = (orderId, payload) => {
    received = { orderId, payload };
    const updated = detailWithLoading({
      loading: liveLoading({
        client_request_id: payload.client_request_id,
        notes: payload.notes,
      }),
      loading_history: [historyLoading({
        client_request_id: payload.client_request_id,
        notes: payload.notes,
      })],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  fireEvent.change(notesInput, { target: { value: '  整单装车备注  ' } });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());

  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/loading`);
  expect(received.orderId).toBe(ORDER_COMPLETED_ID);
  expect(Object.keys(received.payload).sort()).toEqual(['client_request_id', 'notes']);
  expect(received.payload.notes).toBe('整单装车备注');
  expect(received.payload.client_request_id.length).toBeGreaterThan(0);
  expect(received.payload.client_request_id.length).toBeLessThanOrEqual(255);
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'))
    .toHaveTextContent('撤销装车');
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');
  const current = within(detailDialog).getByTestId('prewarehouse-outbound-current-loading');
  expect(detailField(current, '装车人')).toHaveTextContent('loader1');
  expect(detailField(current, '备注')).toHaveTextContent('整单装车备注');
  const history = within(detailDialog).getByTestId('prewarehouse-outbound-loading-history-item');
  expect(history).toHaveTextContent('当前有效');
  expect(history).toHaveTextContent('整单装车备注');
  const line = within(detailDialog).getByTestId('prewarehouse-outbound-line');
  expect(detailField(line, '已出数量')).toHaveTextContent('5');
  expect(detailField(line, '剩余数量')).toHaveTextContent('0');
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已装车'));
});

test('F183 装车 200 重放按成功处理，空/纯空白备注不发送 notes', async () => {
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  fireEvent.change(within(actionDialog).getByLabelText('装车备注（可选）'), {
    target: { value: '   ' },
  });
  server.loadingHandler = (orderId, payload) => {
    const updated = detailWithLoading({
      loading: liveLoading({ client_request_id: payload.client_request_id, notes: null }),
      loading_history: [historyLoading({ client_request_id: payload.client_request_id, notes: null })],
    });
    putOrderDetail(updated);
    return okJson(updated, 200);
  };
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());

  expect(postCalls).toHaveLength(1);
  expect(Object.keys(postCalls[0].payload)).toEqual(['client_request_id']);
  expect(postCalls[0].payload).not.toHaveProperty('notes');
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-current-loading')).toHaveTextContent('—');
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已装车'));
});

test('F183 装车 409 ALREADY_LOADED 显示后端原因并重取详情，以服务端已装为真且不循环', async () => {
  server.loadingHandler = (orderId, payload) => {
    const updated = detailWithLoading({
      loading: liveLoading({ client_request_id: payload.client_request_id, notes: payload.notes }),
      loading_history: [historyLoading({
        client_request_id: payload.client_request_id,
        notes: payload.notes,
      })],
    });
    putOrderDetail(updated);
    return errorJson({
      error: 'shipyard_conflict',
      message: '该出库单已有有效的装车确认',
      reason: 'ALREADY_LOADED',
    }, 409);
  };
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  fireEvent.change(within(actionDialog).getByLabelText('装车备注（可选）'), {
    target: { value: '并发装车备注' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));

  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('该出库单已有有效的装车确认');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-loading-action-submit'),
  ).toBeNull());
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-loading-state-changed'))
    .toHaveTextContent('服务端状态已更新');
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'))
    .toHaveTextContent('撤销装车');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-current-loading'))
    .toHaveTextContent('并发装车备注');
  expect(callsFor(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}`)).toHaveLength(2);
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已装车'));

  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  expect(screen.getByRole('dialog', { name: '出库单详情' })).toBeInTheDocument();
  expect(postCalls).toHaveLength(1);
});

test('F183 装车 422 显示原因且可修正后重试，不误当成功', async () => {
  const seenKeys = [];
  let attempts = 0;
  server.loadingHandler = (orderId, payload) => {
    attempts += 1;
    seenKeys.push(payload.client_request_id);
    if (attempts === 1) {
      return errorJson({
        error: 'shipyard_invalid',
        reason: 'INVALID_NOTES',
        field: 'notes',
      }, 422);
    }
    const updated = detailWithLoading({
      loading: liveLoading({ client_request_id: payload.client_request_id, notes: payload.notes }),
      loading_history: [historyLoading({
        client_request_id: payload.client_request_id,
        notes: payload.notes,
      })],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  const notesInput = within(actionDialog).getByLabelText('装车备注（可选）');
  fireEvent.change(notesInput, { target: { value: '第一次备注' } });
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit');
  fireEvent.click(submit);

  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('INVALID_NOTES');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(notesInput).toBeEnabled();
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('未装车');
  expect(callsFor(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}`)).toHaveLength(2);
  expect(postCalls).toHaveLength(1);

  fireEvent.change(notesInput, { target: { value: '改正后备注' } });
  fireEvent.click(submit);
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(postCalls[1].payload.notes).toBe('改正后备注');
  expect(seenKeys).toHaveLength(2);
  expect(seenKeys[1]).not.toBe(seenKeys[0]);
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-current-loading'))
    .toHaveTextContent('改正后备注');
});

test('F183 装车网络失败锁重并保留同 key 同备注，GET 后仍可原样重试成功', async () => {
  const gate = deferred();
  const seen = [];
  let attempts = 0;
  server.loadingHandler = (orderId, payload) => {
    seen.push({ ...payload });
    attempts += 1;
    if (attempts === 1) return gate.promise;
    const updated = detailWithLoading({
      loading: liveLoading({ client_request_id: payload.client_request_id, notes: payload.notes }),
      loading_history: [historyLoading({
        client_request_id: payload.client_request_id,
        notes: payload.notes,
      })],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  const notesInput = within(actionDialog).getByLabelText('装车备注（可选）');
  fireEvent.change(notesInput, { target: { value: '网络重试备注' } });
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit');
  const form = actionDialog.querySelector('form');
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));
  fireEvent.submit(form);
  fireEvent.click(submit);
  expect(postCalls).toHaveLength(1);
  expect(submit).toBeDisabled();
  expect(within(actionDialog).getByRole('button', { name: '取消', exact: true })).toBeDisabled();

  await act(async () => {
    gate.reject(new Error('network down'));
    await Promise.resolve();
  });
  const error = await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error');
  expect(error).toHaveTextContent('网络异常，装车结果未知');
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-loading-retry-lock'))
    .toHaveTextContent('已保留本次请求编号和备注');
  expect(notesInput).toBeDisabled();
  expect(notesInput).toHaveValue('网络重试备注');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(postCalls).toHaveLength(1);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}`)).toHaveLength(2);
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('未装车');

  fireEvent.click(submit);
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0]).toEqual({
    client_request_id: expect.any(String),
    notes: '网络重试备注',
  });
  expect(seen[0].client_request_id.length).toBeLessThanOrEqual(255);
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已装车'));
});

test('F183 撤销装车原因必填/≤500/取消不提交，成功后作废历史、可重新装车并刷新列表', async () => {
  let received = null;
  server.unloadingHandler = (orderId, payload) => {
    received = { orderId, payload };
    const voided = historyLoading({
      ...LIVE_LOADING,
      voided_by: 'manager1',
      voided_at: '2026-12-27T14:00:00',
      void_reason: payload.reason,
    });
    const updated = detailWithLoading({
      loading_status: 'NOT_LOADED',
      loading: null,
      loading_history: [voided],
    });
    putOrderDetail(updated);
    return okJson(updated);
  };
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'));
  let actionDialog = screen.getByRole('dialog', { name: '撤销装车' });
  expect(within(actionDialog).getByText(
    '撤销只作废当前装车确认并保留历史，不退库存。',
  )).toBeInTheDocument();
  expect(within(actionDialog).getByText(`出库单号：${ORDER_COMPLETED_ID}`)).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销装车' })).toBeNull());
  expect(api.post).not.toHaveBeenCalled();
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('已装车');

  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'));
  actionDialog = screen.getByRole('dialog', { name: '撤销装车' });
  const reasonInput = within(actionDialog).getByLabelText('作废原因（必填）');
  expect(reasonInput).toHaveAttribute('maxLength', '500');
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit');
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('请填写作废原因');
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.change(reasonInput, { target: { value: '   ' } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('请填写作废原因');
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.change(reasonInput, { target: { value: 'N'.repeat(501) } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('作废原因最多 500 个字符。');
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.change(reasonInput, { target: { value: '  错装，撤销  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销装车' })).toBeNull());

  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/unload`);
  expect(Object.keys(postCalls[0].payload)).toEqual(['reason']);
  expect(postCalls[0].payload.reason).toBe('错装，撤销');
  expect(received.orderId).toBe(ORDER_COMPLETED_ID);
  const summary = within(detailDialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '出库状态')).toHaveTextContent('已出库');
  expect(detailField(summary, '装车状态')).toHaveTextContent('未装车');
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-current-loading')).toBeNull();
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-current-loading-empty'))
    .toHaveTextContent('尚未装车。');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'))
    .toHaveTextContent('确认装车');
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  const historyItem = within(detailDialog).getByTestId('prewarehouse-outbound-loading-history-item');
  expect(historyItem).toHaveAttribute('data-voided', 'true');
  expect(historyItem).toHaveTextContent('已作废');
  expect(detailField(historyItem, '装车人')).toHaveTextContent('loader1');
  expect(detailField(historyItem, '备注')).toHaveTextContent('整单装车备注');
  expect(detailField(historyItem, '作废人')).toHaveTextContent('manager1');
  expect(detailField(historyItem, '作废时间')).toHaveTextContent('2026-12-27 14:00');
  expect(detailField(historyItem, '作废原因')).toHaveTextContent('错装，撤销');
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-line',
  ), '已出数量')).toHaveTextContent('5');
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('未装车'));
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('已出库');
});

test('F183 撤销装车 409 NOT_LOADED 显示原因并重取详情，按服务端已卸为真且不重复提交', async () => {
  server.unloadingHandler = () => {
    const voided = historyLoading({
      ...LIVE_LOADING,
      voided_by: 'other-outbound',
      voided_at: '2026-12-27T14:10:00',
      void_reason: '其他操作员已撤销',
    });
    const updated = detailWithLoading({
      loading_status: 'NOT_LOADED',
      loading: null,
      loading_history: [voided],
    });
    putOrderDetail(updated);
    return errorJson({
      error: 'shipyard_conflict',
      message: '该出库单当前没有可撤销的装车确认',
      reason: 'NOT_LOADED',
    }, 409);
  };
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'));
  const actionDialog = screen.getByRole('dialog', { name: '撤销装车' });
  fireEvent.change(within(actionDialog).getByLabelText('作废原因（必填）'), {
    target: { value: '并发撤销原因' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));

  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error'))
    .toHaveTextContent('该出库单当前没有可撤销的装车确认');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-loading-action-submit'),
  ).toBeNull());
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-loading-state-changed'))
    .toHaveTextContent('服务端状态已更新');
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('未装车');
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-current-loading')).toBeNull();
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'))
    .toHaveTextContent('确认装车');
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-loading-history-item',
  ), '作废原因')).toHaveTextContent('其他操作员已撤销');
  expect(callsFor(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}`)).toHaveLength(2);
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('未装车'));
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销装车' })).toBeNull());
  expect(postCalls).toHaveLength(1);
});

test('F183 撤销装车网络失败后重取详情，服务端已卸则显示未装车且不能重复作废', async () => {
  const gate = deferred();
  server.unloadingHandler = () => gate.promise;
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'));
  const actionDialog = screen.getByRole('dialog', { name: '撤销装车' });
  fireEvent.change(within(actionDialog).getByLabelText('作废原因（必填）'), {
    target: { value: '网络中断前已撤销' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  const voided = historyLoading({
    ...LIVE_LOADING,
    voided_by: 'manager1',
    voided_at: '2026-12-27T14:20:00',
    void_reason: '网络中断前已撤销',
  });
  putOrderDetail(detailWithLoading({
    loading_status: 'NOT_LOADED',
    loading: null,
    loading_history: [voided],
  }));
  await act(async () => {
    gate.reject(new Error('network down'));
    await Promise.resolve();
  });
  const error = await within(actionDialog).findByTestId('prewarehouse-outbound-loading-action-error');
  expect(error).toHaveTextContent('网络异常，撤销装车结果未知');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-loading-action-submit'),
  ).toBeNull());
  expect(detailField(within(detailDialog).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '装车状态')).toHaveTextContent('未装车');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-load-open')).toBeInTheDocument();
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-loading-history-item'))
    .toHaveAttribute('data-voided', 'true');
  expect(postCalls).toHaveLength(1);
  expect(callsFor(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}`)).toHaveLength(2);
  await waitFor(() => expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('未装车'));
});

test('F183 历史倒序区分当前与已作废；撤销后重装保留旧记录并追加新 live', async () => {
  let secondVoided = null;
  server.unloadingHandler = (orderId, payload) => {
    secondVoided = historyLoading({
      ...NEW_LIVE_LOADING,
      voided_by: 'manager2',
      voided_at: '2026-12-27T15:10:00',
      void_reason: payload.reason,
    });
    const updated = detailWithLoading({
      loading_status: 'NOT_LOADED',
      loading: null,
      loading_history: [OLD_VOIDED_HISTORY_ENTRY, secondVoided],
    });
    putOrderDetail(updated);
    return okJson(updated);
  };
  server.loadingHandler = (orderId, payload) => {
    const thirdLive = liveLoading({
      loading_id: 'e4444444-4444-4444-8444-444444444444',
      client_request_id: payload.client_request_id,
      notes: payload.notes || null,
      loaded_by: 'manager1',
      loaded_at: '2026-12-27T15:20:00',
    });
    const updated = detailWithLoading({
      loading: thirdLive,
      loading_history: [
        OLD_VOIDED_HISTORY_ENTRY,
        secondVoided,
        historyLoading({ ...thirdLive }),
      ],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  putOrderDetail(MULTI_HISTORY_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('出库单概况');
  expect(within(detailDialog).getByRole('heading', { name: '装载历史（2）' })).toBeInTheDocument();
  let items = within(detailDialog).getAllByTestId('prewarehouse-outbound-loading-history-item');
  expect(items).toHaveLength(2);
  expect(items[0]).toHaveAttribute('data-voided', 'false');
  expect(items[0]).toHaveTextContent('装车记录 1');
  expect(items[0]).toHaveTextContent('当前有效');
  expect(detailField(items[0], '装车人')).toHaveTextContent('loader2');
  expect(detailField(items[0], '装车时间')).toHaveTextContent('2026-12-27 15:00');
  expect(detailField(items[0], '备注')).toHaveTextContent('—');
  expect(items[1]).toHaveAttribute('data-voided', 'true');
  expect(items[1]).toHaveTextContent('装车记录 2');
  expect(items[1]).toHaveTextContent('已作废');
  expect(detailField(items[1], '装车人')).toHaveTextContent('loader0');
  expect(detailField(items[1], '备注')).toHaveTextContent('第一次装车');
  expect(detailField(items[1], '作废人')).toHaveTextContent('manager1');
  expect(detailField(items[1], '作废时间')).toHaveTextContent('2026-12-27 12:45');
  expect(detailField(items[1], '作废原因')).toHaveTextContent('第一次作废原因');

  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-unload-open'));
  let actionDialog = screen.getByRole('dialog', { name: '撤销装车' });
  fireEvent.change(within(actionDialog).getByLabelText('作废原因（必填）'), {
    target: { value: '第二次撤销原因' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销装车' })).toBeNull());
  expect(within(detailDialog).getByRole('heading', { name: '装载历史（2）' })).toBeInTheDocument();
  items = within(detailDialog).getAllByTestId('prewarehouse-outbound-loading-history-item');
  expect(items.map((item) => item.getAttribute('data-voided'))).toEqual(['true', 'true']);
  expect(detailField(items[0], '作废人')).toHaveTextContent('manager2');
  expect(detailField(items[0], '作废原因')).toHaveTextContent('第二次撤销原因');
  expect(detailField(items[1], '作废原因')).toHaveTextContent('第一次作废原因');
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'))
    .toHaveTextContent('确认装车');

  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-load-open'));
  actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  expect(within(detailDialog).getByRole('heading', { name: '装载历史（3）' })).toBeInTheDocument();
  items = within(detailDialog).getAllByTestId('prewarehouse-outbound-loading-history-item');
  expect(items.map((item) => item.getAttribute('data-voided'))).toEqual(['false', 'true', 'true']);
  expect(items[0]).toHaveTextContent('装车记录 1');
  expect(items[0]).toHaveTextContent('当前有效');
  expect(detailField(items[0], '装车人')).toHaveTextContent('manager1');
  expect(detailField(items[0], '装车时间')).toHaveTextContent('2026-12-27 15:20');
  expect(items[1]).toHaveTextContent('第二次撤销原因');
  expect(items[2]).toHaveTextContent('第一次作废原因');
  expect(postCalls).toHaveLength(2);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/unload`);
  expect(postCalls[1].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/loading`);
});

test('F183 换单后迟到的装车成功响应不回写当前详情', async () => {
  const gate = deferred();
  server.loadingHandler = () => gate.promise;
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const firstDialog = await screen.findByRole('dialog');
  await within(firstDialog).findByText('出库单概况');
  fireEvent.click(within(firstDialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  fireEvent.change(within(actionDialog).getByLabelText('装车备注（可选）'), {
    target: { value: '迟到响应备注' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '确认整单装车' }),
  ).toBeNull());
  await waitFor(() => expect(detailField(within(screen.getByRole('dialog')).getByTestId(
    'prewarehouse-outbound-detail-summary',
  ), '出库单号')).toHaveTextContent(ORDER_PENDING_ID));
  const currentDialog = screen.getByRole('dialog');
  expect(within(currentDialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();

  const lateDetail = detailWithLoading();
  putOrderDetail(lateDetail);
  await act(async () => {
    gate.resolve(okJson(lateDetail, 201));
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  const summary = within(screen.getByRole('dialog')).getByTestId(
    'prewarehouse-outbound-detail-summary',
  );
  expect(detailField(summary, '出库单号')).toHaveTextContent(ORDER_PENDING_ID);
  expect(detailField(summary, '装车状态')).toHaveTextContent('未装车');
  expect(within(screen.getByRole('dialog')).queryByTestId(
    'prewarehouse-outbound-current-loading',
  )).toBeNull();
  expect(screen.queryByText('整单装车备注')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F183 切仓后旧仓迟到装车成功响应不清空新仓列表或打开旧详情', async () => {
  const gate = deferred();
  server.loadingHandler = () => gate.promise;
  const view = render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-load-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认整单装车' });
  fireEvent.change(within(actionDialog).getByLabelText('装车备注（可选）'), {
    target: { value: '旧仓迟到备注' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-loading-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  warehouseState.warehouseId = 2;
  server.ordersByWarehouse = { 2: [] };
  view.rerender(routerTree());
  await waitFor(() => expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('SRC-DONE')).toBeNull();

  const lateDetail = detailWithLoading();
  putOrderDetail(lateDetail);
  await act(async () => {
    gate.resolve(okJson(lateDetail, 201));
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument();
  expect(screen.queryByText('SRC-DONE')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F183 英文界面装车状态、当前确认、历史和撤销弹窗文案同步', async () => {
  await i18n.changeLanguage('en');
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent))
    .toContain('Loading status');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('Outbound complete');
  expect(rowFor(ORDER_COMPLETED_ID)).toHaveTextContent('Loaded');
  expect(rowFor(ORDER_PARTIAL_ID)).toHaveTextContent('Not loaded');

  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Outbound order summary');
  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, 'Outbound status')).toHaveTextContent('Outbound complete');
  expect(detailField(summary, 'Loading status')).toHaveTextContent('Loaded');
  expect(within(dialog).getByRole('heading', { name: 'Current loading confirmation' }))
    .toBeInTheDocument();
  const current = within(dialog).getByTestId('prewarehouse-outbound-current-loading');
  expect(detailField(current, 'Loaded by')).toHaveTextContent('loader1');
  expect(detailField(current, 'Loaded at')).toHaveTextContent('2026-12-27 13:00');
  expect(detailField(current, 'Notes')).toHaveTextContent('整单装车备注');
  expect(within(dialog).getByRole('heading', { name: 'Loading history (1)' })).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-loading-history-item'))
    .toHaveTextContent('Currently active');
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-unload-open'));
  const actionDialog = screen.getByRole('dialog', { name: 'Unload order' });
  expect(within(actionDialog).getByLabelText('Void reason (required)')).toBeInTheDocument();
  expect(within(actionDialog).getByText(
    'Unloading only voids the current loading confirmation and keeps history. Stock is not returned.',
  )).toBeInTheDocument();
  expect(within(actionDialog).getByRole('button', { name: 'Confirm unload' })).toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});

test('F185 列表与详情显示五种总物流状态，当前/历史空态独立且不混淆装车状态', async () => {
  const cases = [
    { status: 'NOT_LOADED', detail: COMPLETED_DETAIL, label: '未装车', loadingLabel: '未装车', live: [] },
    { status: 'LOADED', detail: LOADED_DETAIL, label: '已装车', loadingLabel: '已装车', live: [] },
    { status: 'SHIPPED', detail: SHIPPED_DETAIL, label: '已发运', loadingLabel: '已装车', live: ['shipment'] },
    { status: 'HANDED_OVER', detail: HANDED_OVER_DETAIL, label: '已交接', loadingLabel: '已装车', live: ['shipment', 'handover'] },
    { status: 'SIGNED', detail: SIGNED_DETAIL, label: '已签收', loadingLabel: '已装车', live: ['shipment', 'handover', 'signoff'] },
  ];
  const stageKeys = ['shipment', 'handover', 'signoff'];
  for (const item of cases) {
    cleanup();
    resetServer();
    putOrderDetail(item.detail);
    render(routerTree());
    await waitForInitialList();

    const row = rowFor(ORDER_COMPLETED_ID);
    expect(within(row).getByTestId('prewarehouse-outbound-loading-status'))
      .toHaveTextContent(item.loadingLabel);
    expect(within(row).getByTestId('prewarehouse-outbound-logistics-status'))
      .toHaveTextContent(item.label);
    fireEvent.click(within(row).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
    expect(detailField(summary, '装车状态')).toHaveTextContent(item.loadingLabel);
    expect(detailField(summary, '总物流状态')).toHaveTextContent(item.label);
    if (item.loadingLabel === '已装车') {
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-loading'))
        .toBeInTheDocument();
    } else {
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-loading-empty'))
        .toHaveTextContent('尚未装车。');
    }

    for (const stageKey of stageKeys) {
      if (item.live.includes(stageKey)) {
        expect(within(dialog).getByTestId(`prewarehouse-outbound-current-${stageKey}`))
          .toBeInTheDocument();
        expect(within(dialog).queryByTestId(`prewarehouse-outbound-current-${stageKey}-empty`))
          .toBeNull();
      } else {
        expect(within(dialog).queryByTestId(`prewarehouse-outbound-current-${stageKey}`))
          .toBeNull();
        expect(within(dialog).getByTestId(`prewarehouse-outbound-current-${stageKey}-empty`))
          .toBeInTheDocument();
      }
    }
    if (item.status === 'NOT_LOADED') {
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment-empty'))
        .toHaveTextContent('尚未发运。');
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-handover-empty'))
        .toHaveTextContent('尚未交接。');
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff-empty'))
        .toHaveTextContent('尚未签收。');
      expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-history-empty'))
        .toHaveTextContent('暂无发运历史。');
      expect(within(dialog).getByTestId('prewarehouse-outbound-handover-history-empty'))
        .toHaveTextContent('暂无交接历史。');
      expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-history-empty'))
        .toHaveTextContent('暂无签收历史。');
    }
  }
  expect(api.post).not.toHaveBeenCalled();
});

test('F185 总状态与写角色严格门控；loading_status 仍为 LOADED 但总状态已发运时不得卸车', async () => {
  const cases = [
    {
      name: 'NOT_LOADED',
      detail: COMPLETED_DETAIL,
      visible: ['load-open'],
    },
    {
      name: 'LOADED',
      detail: LOADED_DETAIL,
      visible: ['unload-open', 'shipment-create-open'],
    },
    {
      name: 'SHIPPED',
      detail: SHIPPED_DETAIL,
      visible: ['shipment-void-open', 'handover-create-open'],
    },
    {
      name: 'HANDED_OVER',
      detail: HANDED_OVER_DETAIL,
      visible: ['handover-void-open', 'signoff-create-open'],
    },
    {
      name: 'SIGNED',
      detail: SIGNED_DETAIL,
      visible: [],
    },
  ];
  const actionIds = [
    'load-open',
    'unload-open',
    'shipment-create-open',
    'shipment-void-open',
    'handover-create-open',
    'handover-void-open',
    'signoff-create-open',
    'signoff-void-open',
  ];
  for (const item of cases) {
    cleanup();
    resetServer();
    putOrderDetail(item.detail);
    const dialog = await openCompletedDetail();
    for (const actionId of actionIds) {
      const node = within(dialog).queryByTestId(`prewarehouse-outbound-${actionId}`);
      if (item.visible.includes(actionId)) {
        expect(node).not.toBeNull();
      } else {
        expect(node).toBeNull();
      }
    }
    if (item.name === 'SHIPPED') {
      expect(detailField(
        within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
        '装车状态',
      )).toHaveTextContent('已装车');
      expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
      expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-void-open'))
        .toHaveTextContent('撤销发运');
      expect(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open'))
        .toHaveTextContent('登记交接');
    }
    if (item.name === 'SIGNED') {
      expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-void-open')).toBeNull();
      expect(within(dialog).queryByRole('button', { name: '撤销签收' })).toBeNull();
      expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff'))
        .toHaveTextContent('船东代表');
    }
  }

  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    for (const detail of [LOADED_DETAIL, SIGNED_DETAIL]) {
      cleanup();
      resetServer();
      authState.user = { role };
      putOrderDetail(detail);
      const dialog = await openCompletedDetail();
      for (const actionId of actionIds) {
        expect(within(dialog).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
      }
    }
  }
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND', 'VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    putOrderDetail(SIGNED_DETAIL);
    const dialog = await openCompletedDetail();
    expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff'))
      .toHaveTextContent('船东代表');
    expect(within(dialog).queryByRole('button', { name: '撤销签收' })).toBeNull();
    for (const actionId of actionIds) {
      expect(within(dialog).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
    }
  }
  expect(api.post).not.toHaveBeenCalled();
});

test('F185 确认发运：取消/备注校验裁剪、201严格body、成功后live与列表及原数量保持', async () => {
  let received = null;
  server.logisticsHandler = (orderId, action, payload) => {
    received = { orderId, action, payload };
    const live = logisticsEntry('SHIPPED', {
      client_request_id: payload.client_request_id,
      notes: payload.notes ?? null,
      confirmed_by: 'manager1',
      confirmed_at: '2026-12-28T09:30:00',
    });
    const updated = detailWithLoading({
      logistics_status: 'SHIPPED',
      shipment_status: 'SHIPPED',
      shipment: live,
      shipment_history: [live],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  putOrderDetail(LOADED_DETAIL);
  const dialog = await openCompletedDetail();
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已装车');

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  let actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  expect(within(actionDialog).getByText('确认整单已装车货物已发运，不改库存/不拆行。'))
    .toBeInTheDocument();
  expect(within(actionDialog).getByText(`出库单号：${ORDER_COMPLETED_ID}`)).toBeInTheDocument();
  expect(within(actionDialog).queryByLabelText('交接对方（必填）')).toBeNull();
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认发运' })).toBeNull());
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  const notesInput = within(actionDialog).getByLabelText('备注（可选）');
  expect(notesInput).toHaveAttribute('maxLength', '500');
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.change(notesInput, { target: { value: 'N'.repeat(501) } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-logistics-action-error'))
    .toHaveTextContent('备注最多 500 个字符。');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(notesInput, { target: { value: '  装车后发运备注  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认发运' })).toBeNull());
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/shipment`);
  expect(received.orderId).toBe(ORDER_COMPLETED_ID);
  expect(received.action).toBe('shipment');
  expect(Object.keys(received.payload).sort()).toEqual(['client_request_id', 'notes']);
  expect(received.payload.notes).toBe('装车后发运备注');
  expect(received.payload.client_request_id.length).toBeGreaterThan(0);
  expect(received.payload.client_request_id.length).toBeLessThanOrEqual(255);

  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '总物流状态')).toHaveTextContent('已发运');
  expect(detailField(summary, '装车状态')).toHaveTextContent('已装车');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-loading')).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-create-open')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-void-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open')).toBeInTheDocument();
  const current = within(dialog).getByTestId('prewarehouse-outbound-current-shipment');
  expect(detailField(current, '操作人')).toHaveTextContent('manager1');
  expect(detailField(current, '确认时间')).toHaveTextContent('2026-12-28 09:30');
  expect(detailField(current, '备注')).toHaveTextContent('装车后发运备注');
  expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-history-item'))
    .toHaveAttribute('data-voided', 'false');
  expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-history-item'))
    .toHaveTextContent('当前有效');
  const line = within(dialog).getByTestId('prewarehouse-outbound-line');
  expect(detailField(line, '已出数量')).toHaveTextContent('5');
  expect(detailField(line, '剩余数量')).toHaveTextContent('0');
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已发运'));
});

test('F185 依次登记交接/签收：必填trim长度取消、严格body、200按成功并保留前段live', async () => {
  const seen = [];
  let current = SHIPPED_DETAIL;
  server.logisticsHandler = (orderId, action, payload) => {
    seen.push({ orderId, action, payload });
    if (action === 'handover') {
      const live = logisticsEntry('HANDED_OVER', {
        client_request_id: payload.client_request_id,
        counterparty: payload.counterparty,
        notes: payload.notes ?? null,
        confirmed_by: 'manager1',
        confirmed_at: '2026-12-28T10:30:00',
      });
      current = detailWithLoading({
        ...SHIPPED_DETAIL,
        logistics_status: 'HANDED_OVER',
        handover_status: 'HANDED_OVER',
        handover: live,
        handover_history: [live],
      });
      putOrderDetail(current);
      return okJson(current, 201);
    }
    if (action === 'signoff') {
      const live = logisticsEntry('SIGNED', {
        client_request_id: payload.client_request_id,
        counterparty: payload.counterparty,
        notes: payload.notes ?? null,
        confirmed_by: 'manager1',
        confirmed_at: '2026-12-28T11:30:00',
      });
      current = detailWithLoading({
        ...HANDED_OVER_DETAIL,
        logistics_status: 'SIGNED',
        signoff_status: 'SIGNED',
        signoff: live,
        signoff_history: [live],
      });
      putOrderDetail(current);
      return okJson(current, 200);
    }
    throw new Error(`Unexpected logistics action: ${action}`);
  };
  putOrderDetail(SHIPPED_DETAIL);
  const dialog = await openCompletedDetail();
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open'));
  let actionDialog = screen.getByRole('dialog', { name: '登记交接' });
  expect(within(actionDialog).getByText(`出库单号：${ORDER_COMPLETED_ID}`)).toBeInTheDocument();
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记交接' })).toBeNull());
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open'));
  actionDialog = screen.getByRole('dialog', { name: '登记交接' });
  const counterpartyInput = within(actionDialog).getByLabelText('交接对方（必填）');
  const notesInput = within(actionDialog).getByLabelText('备注（可选）');
  expect(counterpartyInput).toHaveAttribute('maxLength', '100');
  expect(notesInput).toHaveAttribute('maxLength', '500');
  let submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-logistics-action-error'))
    .toHaveTextContent('请填写交接/签收对方');
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.change(counterpartyInput, { target: { value: '   ' } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-logistics-action-error'))
    .toHaveTextContent('请填写交接/签收对方');
  fireEvent.change(counterpartyInput, { target: { value: 'C'.repeat(101) } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-logistics-action-error'))
    .toHaveTextContent('交接/签收对方最多 100 个字符。');
  fireEvent.change(counterpartyInput, { target: { value: '  上海船厂  ' } });
  fireEvent.change(notesInput, { target: { value: 'N'.repeat(501) } });
  fireEvent.click(submit);
  expect(await within(actionDialog).findByTestId('prewarehouse-outbound-logistics-action-error'))
    .toHaveTextContent('备注最多 500 个字符。');
  expect(api.post).not.toHaveBeenCalled();

  fireEvent.change(notesInput, { target: { value: '  交接备注  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记交接' })).toBeNull());
  expect(seen).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/handover`);
  expect(Object.keys(seen[0].payload).sort())
    .toEqual(['client_request_id', 'counterparty', 'notes']);
  expect(seen[0].payload.counterparty).toBe('上海船厂');
  expect(seen[0].payload.notes).toBe('交接备注');
  expect(seen[0].payload.client_request_id.length).toBeLessThanOrEqual(255);

  let summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '总物流状态')).toHaveTextContent('已交接');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment')).toBeInTheDocument();
  const handoverCurrent = within(dialog).getByTestId('prewarehouse-outbound-current-handover');
  expect(detailField(handoverCurrent, '操作人')).toHaveTextContent('manager1');
  expect(detailField(handoverCurrent, '确认时间')).toHaveTextContent('2026-12-28 10:30');
  expect(detailField(handoverCurrent, '交接对方')).toHaveTextContent('上海船厂');
  expect(detailField(handoverCurrent, '备注')).toHaveTextContent('交接备注');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-void-open')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open')).toBeInTheDocument();
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已交接'));

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open'));
  actionDialog = screen.getByRole('dialog', { name: '登记签收' });
  const signoffCounterparty = within(actionDialog).getByLabelText('签收对方（必填）');
  const signoffNotes = within(actionDialog).getByLabelText('备注（可选）');
  fireEvent.change(signoffCounterparty, { target: { value: '  船东代表  ' } });
  fireEvent.change(signoffNotes, { target: { value: '   ' } });
  submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记签收' })).toBeNull());
  expect(seen).toHaveLength(2);
  expect(postCalls[1].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/signoff`);
  expect(Object.keys(seen[1].payload).sort()).toEqual(['client_request_id', 'counterparty']);
  expect(seen[1].payload.counterparty).toBe('船东代表');
  expect(seen[1].payload).not.toHaveProperty('notes');
  expect(seen[1].payload.client_request_id).not.toBe(seen[0].payload.client_request_id);

  summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, '总物流状态')).toHaveTextContent('已签收');
  expect(detailField(summary, '装车状态')).toHaveTextContent('已装车');
  const signoffCurrent = within(dialog).getByTestId('prewarehouse-outbound-current-signoff');
  expect(detailField(signoffCurrent, '操作人')).toHaveTextContent('manager1');
  expect(detailField(signoffCurrent, '签收对方')).toHaveTextContent('船东代表');
  expect(detailField(signoffCurrent, '备注')).toHaveTextContent('—');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-handover')).toBeInTheDocument();
  expect(within(dialog).getAllByTestId('prewarehouse-outbound-shipment-history-item'))
    .toHaveLength(1);
  expect(within(dialog).getAllByTestId('prewarehouse-outbound-handover-history-item'))
    .toHaveLength(1);
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-history-item'))
    .toHaveAttribute('data-voided', 'false');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-void-open')).toBeNull();
  for (const actionId of [
    'load-open',
    'unload-open',
    'shipment-create-open',
    'shipment-void-open',
    'handover-create-open',
    'handover-void-open',
    'signoff-create-open',
    'signoff-void-open',
  ]) {
    expect(within(dialog).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
  }
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已签收'));
});

test('F185 发运 422 显示 message/reason/field，保留可编辑表单并以新 key 修正重试', async () => {
  const seenKeys = [];
  let attempts = 0;
  server.logisticsHandler = (orderId, action, payload) => {
    expect(action).toBe('shipment');
    attempts += 1;
    seenKeys.push(payload.client_request_id);
    if (attempts === 1) {
      return errorJson({
        error: 'shipyard_invalid',
        message: '发运备注不合法',
        reason: 'INVALID_NOTES',
        field: 'notes',
      }, 422);
    }
    const live = logisticsEntry('SHIPPED', {
      client_request_id: payload.client_request_id,
      notes: payload.notes ?? null,
      confirmed_by: 'manager1',
      confirmed_at: '2026-12-28T09:40:00',
    });
    const updated = detailWithLoading({
      logistics_status: 'SHIPPED',
      shipment_status: 'SHIPPED',
      shipment: live,
      shipment_history: [live],
    });
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  putOrderDetail(LOADED_DETAIL);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  const notesInput = within(actionDialog).getByLabelText('备注（可选）');
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.change(notesInput, { target: { value: '第一次发运备注' } });
  fireEvent.click(submit);

  const error = await within(actionDialog).findByTestId(
    'prewarehouse-outbound-logistics-action-error',
  );
  expect(error).toHaveTextContent('发运备注不合法');
  expect(error).toHaveTextContent('INVALID_NOTES');
  expect(error).toHaveTextContent('notes');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(notesInput).toBeEnabled();
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已装车');
  expect(callsFor(detailPath)).toHaveLength(2);
  expect(postCalls).toHaveLength(1);

  fireEvent.change(notesInput, { target: { value: '改正后的发运备注' } });
  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认发运' })).toBeNull());
  expect(seenKeys).toHaveLength(2);
  expect(seenKeys[1]).not.toBe(seenKeys[0]);
  expect(postCalls).toHaveLength(2);
  expect(postCalls[1].payload.notes).toBe('改正后的发运备注');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已发运');
});

test('F185 登记签收网络异常锁重并保留同 key 同 payload；GET 后手动原样重试 200 成功', async () => {
  const gate = deferred();
  const seen = [];
  let attempts = 0;
  server.logisticsHandler = (orderId, action, payload) => {
    seen.push({ action, payload: { ...payload } });
    attempts += 1;
    if (attempts === 1) return gate.promise;
    const live = logisticsEntry('SIGNED', {
      client_request_id: payload.client_request_id,
      counterparty: payload.counterparty,
      notes: payload.notes ?? null,
      confirmed_by: 'manager1',
      confirmed_at: '2026-12-28T11:45:00',
    });
    const updated = detailWithLoading({
      ...HANDED_OVER_DETAIL,
      logistics_status: 'SIGNED',
      signoff_status: 'SIGNED',
      signoff: live,
      signoff_history: [live],
    });
    putOrderDetail(updated);
    return okJson(updated, 200);
  };
  putOrderDetail(HANDED_OVER_DETAIL);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '登记签收' });
  const counterpartyInput = within(actionDialog).getByLabelText('签收对方（必填）');
  const notesInput = within(actionDialog).getByLabelText('备注（可选）');
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.change(counterpartyInput, { target: { value: '  客户甲  ' } });
  fireEvent.change(notesInput, { target: { value: '  网络重试签收备注  ' } });
  fireEvent.click(submit);
  await waitFor(() => expect(postCalls).toHaveLength(1));

  const form = actionDialog.querySelector('form');
  fireEvent.submit(form);
  fireEvent.click(submit);
  expect(postCalls).toHaveLength(1);
  expect(submit).toBeDisabled();
  expect(within(actionDialog).getByRole('button', { name: '取消', exact: true })).toBeDisabled();

  await act(async () => {
    gate.reject(new Error('network down'));
    await Promise.resolve();
  });
  const error = await within(actionDialog).findByTestId(
    'prewarehouse-outbound-logistics-action-error',
  );
  expect(error).toHaveTextContent('网络异常，操作结果未知');
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-retry-lock'))
    .toHaveTextContent('已保留本次请求编号和表单内容');
  expect(counterpartyInput).toBeDisabled();
  expect(notesInput).toBeDisabled();
  expect(counterpartyInput).toHaveValue('  客户甲  ');
  expect(notesInput).toHaveValue('  网络重试签收备注  ');
  await waitFor(() => expect(submit).toBeEnabled());
  expect(postCalls).toHaveLength(1);
  expect(callsFor(detailPath)).toHaveLength(2);
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已交接');

  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记签收' })).toBeNull());
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual(seen[0]);
  expect(seen[0].action).toBe('signoff');
  expect(seen[0].payload).toEqual({
    client_request_id: expect.any(String),
    counterparty: '客户甲',
    notes: '网络重试签收备注',
  });
  expect(Object.keys(seen[0].payload).sort())
    .toEqual(['client_request_id', 'counterparty', 'notes']);
  expect(seen[0].payload.client_request_id.length).toBeLessThanOrEqual(255);
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已签收');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff'))
    .toHaveTextContent('网络重试签收备注');
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已签收'));
});

test('F185 发运网络异常但服务端已成功，先重取详情并以新 live 为准，不继续旧表单提交', async () => {
  const gate = deferred();
  server.logisticsHandler = () => gate.promise;
  putOrderDetail(LOADED_DETAIL);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  let actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  fireEvent.change(within(actionDialog).getByLabelText('备注（可选）'), {
    target: { value: '结果丢失但已发运' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  const saved = logisticsEntry('SHIPPED', {
    client_request_id: postCalls[0].payload.client_request_id,
    notes: '结果丢失但已发运',
    confirmed_by: 'manager1',
    confirmed_at: '2026-12-28T09:50:00',
  });
  putOrderDetail(detailWithLoading({
    logistics_status: 'SHIPPED',
    shipment_status: 'SHIPPED',
    shipment: saved,
    shipment_history: [saved],
  }));
  await act(async () => {
    gate.reject(new Error('connection reset'));
    await Promise.resolve();
  });
  actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  expect(await within(actionDialog).findByTestId(
    'prewarehouse-outbound-logistics-action-error',
  )).toHaveTextContent('网络异常，操作结果未知');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-logistics-action-submit'),
  ).toBeNull());
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-state-changed'))
    .toHaveTextContent('服务端物流阶段已更新');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已发运');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment'))
    .toHaveTextContent('结果丢失但已发运');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-create-open')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open')).toBeInTheDocument();
  expect(postCalls).toHaveLength(1);
  expect(callsFor(detailPath)).toHaveLength(2);
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已发运'));
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认发运' })).toBeNull());
  expect(postCalls).toHaveLength(1);
});

test('F185 登记交接 409 显示后端 message/reason/field 并重取，过期表单不可提交且不循环', async () => {
  const other = logisticsEntry('HANDED_OVER', {
    logistics_id: 'f7777777-7777-4777-8777-777777777777',
    client_request_id: 'other-request',
    counterparty: '其他交接方',
    notes: '其他操作员已交接',
    confirmed_by: 'other1',
    confirmed_at: '2026-12-28T10:40:00',
  });
  server.logisticsHandler = () => {
    const updated = detailWithLoading({
      ...SHIPPED_DETAIL,
      logistics_status: 'HANDED_OVER',
      handover_status: 'HANDED_OVER',
      handover: other,
      handover_history: [other],
    });
    putOrderDetail(updated);
    return errorJson({
      error: 'shipyard_conflict',
      message: '该出库单已由其他操作员登记交接',
      reason: 'ALREADY_HANDED_OVER',
      field: 'stage',
    }, 409);
  };
  putOrderDetail(SHIPPED_DETAIL);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '登记交接' });
  const counterpartyInput = within(actionDialog).getByLabelText('交接对方（必填）');
  const submit = within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit');
  fireEvent.change(counterpartyInput, { target: { value: '本端交接方' } });
  fireEvent.click(submit);
  const error = await within(actionDialog).findByTestId(
    'prewarehouse-outbound-logistics-action-error',
  );
  expect(error).toHaveTextContent('该出库单已由其他操作员登记交接');
  expect(error).toHaveTextContent('ALREADY_HANDED_OVER');
  expect(error).toHaveTextContent('stage');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-logistics-action-submit'),
  ).toBeNull());
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-state-changed'))
    .toHaveTextContent('服务端物流阶段已更新');
  expect(counterpartyInput).toBeDisabled();
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已交接');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-handover'))
    .toHaveTextContent('other1');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-handover'))
    .toHaveTextContent('其他交接方');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-handover-create-open')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open')).toBeInTheDocument();
  expect(callsFor(detailPath)).toHaveLength(2);
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已交接'));
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记交接' })).toBeNull());
  expect(postCalls).toHaveLength(1);
});

test('F210 历史签收作废记录仍展示；SIGNED 无撤销签收入口且无任何写动作', async () => {
  const oldVoided = logisticsEntry('SIGNED', {
    logistics_id: 'f4444444-4444-4444-8444-444444444444',
    counterparty: '旧签收方',
    confirmed_by: 'signoff1',
    confirmed_at: '2026-12-28T11:00:00',
    voided_by: 'manager1',
    voided_at: '2026-12-28T12:00:00',
    void_reason: '历史签收作废',
  });
  const currentLive = logisticsEntry('SIGNED', {
    counterparty: '船东代表三',
    notes: '封口签收备注',
    confirmed_by: 'signoff2',
    confirmed_at: '2026-12-28T12:10:00',
  });
  putOrderDetail(detailWithLoading({
    ...SIGNED_DETAIL,
    logistics_status: 'SIGNED',
    signoff_status: 'SIGNED',
    signoff: currentLive,
    signoff_history: [oldVoided, currentLive],
  }));
  const dialog = await openCompletedDetail();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-void-open')).toBeNull();
  expect(within(dialog).queryByRole('button', { name: '撤销签收' })).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff'))
    .toHaveTextContent('船东代表三');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff'))
    .toHaveTextContent('封口签收备注');
  expect(within(dialog).getByRole('heading', { name: '签收历史（2）' })).toBeInTheDocument();
  const historyItems = within(dialog).getAllByTestId('prewarehouse-outbound-signoff-history-item');
  expect(historyItems).toHaveLength(2);
  expect(historyItems[0]).toHaveAttribute('data-voided', 'false');
  expect(historyItems[0]).toHaveTextContent('当前有效');
  expect(detailField(historyItems[0], '操作人')).toHaveTextContent('signoff2');
  expect(detailField(historyItems[0], '签收对方')).toHaveTextContent('船东代表三');
  expect(detailField(historyItems[0], '备注')).toHaveTextContent('封口签收备注');
  expect(historyItems[1]).toHaveAttribute('data-voided', 'true');
  expect(historyItems[1]).toHaveTextContent('已作废');
  expect(detailField(historyItems[1], '操作人')).toHaveTextContent('signoff1');
  expect(detailField(historyItems[1], '签收对方')).toHaveTextContent('旧签收方');
  expect(detailField(historyItems[1], '作废人')).toHaveTextContent('manager1');
  expect(detailField(historyItems[1], '作废时间')).toHaveTextContent('2026-12-28 12:00');
  expect(detailField(historyItems[1], '作废原因')).toHaveTextContent('历史签收作废');
  for (const actionId of [
    'load-open',
    'unload-open',
    'shipment-create-open',
    'shipment-void-open',
    'handover-create-open',
    'handover-void-open',
    'signoff-create-open',
    'signoff-void-open',
  ]) {
    expect(within(dialog).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
  }
  expect(api.post).not.toHaveBeenCalled();
});

test('F185 撤销交接/发运逐级回退保留历史；只有回到 LOADED 才重新显示撤销装车', async () => {
  let voidedHandover = null;
  let voidedShipment = null;
  server.logisticsHandler = (orderId, action, payload) => {
    if (action === 'handover/void') {
      voidedHandover = {
        ...LIVE_HANDOVER,
        voided_by: 'manager1',
        voided_at: '2026-12-28T12:20:00',
        void_reason: payload.reason,
      };
      const updated = detailWithLoading({
        ...SHIPPED_DETAIL,
        handover_status: 'NOT_HANDED_OVER',
        handover: null,
        handover_history: [voidedHandover],
      });
      putOrderDetail(updated);
      return okJson(updated);
    }
    if (action === 'shipment/void') {
      voidedShipment = {
        ...LIVE_SHIPMENT,
        voided_by: 'manager1',
        voided_at: '2026-12-28T12:30:00',
        void_reason: payload.reason,
      };
      const updated = detailWithLoading({
        ...LOADED_DETAIL,
        logistics_status: 'LOADED',
        shipment_status: 'NOT_SHIPPED',
        shipment: null,
        shipment_history: [voidedShipment],
        handover_status: 'NOT_HANDED_OVER',
        handover: null,
        handover_history: [voidedHandover],
      });
      putOrderDetail(updated);
      return okJson(updated);
    }
    throw new Error(`Unexpected logistics action: ${action}`);
  };
  putOrderDetail(HANDED_OVER_DETAIL);
  const dialog = await openCompletedDetail();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-void-open')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open')).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open'));
  let actionDialog = screen.getByRole('dialog', { name: '撤销交接' });
  expect(within(actionDialog).getByText('撤销只作废当前交接确认并保留历史，退回已发运状态。'))
    .toBeInTheDocument();
  fireEvent.change(within(actionDialog).getByLabelText('作废原因（必填）'), {
    target: { value: '  交接作废  ' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销交接' })).toBeNull());
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/handover/void`);
  expect(Object.keys(postCalls[0].payload)).toEqual(['reason']);
  expect(postCalls[0].payload.reason).toBe('交接作废');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已发运');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-current-handover')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-handover-empty'))
    .toHaveTextContent('尚未交接。');
  let handoverHistory = within(dialog).getByTestId('prewarehouse-outbound-handover-history-item');
  expect(handoverHistory).toHaveAttribute('data-voided', 'true');
  expect(handoverHistory).toHaveTextContent('已作废');
  expect(detailField(handoverHistory, '作废原因')).toHaveTextContent('交接作废');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff-empty'))
    .toHaveTextContent('尚未签收。');
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-create-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-void-open')).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-handover-void-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-create-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已发运'));

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-void-open'));
  actionDialog = screen.getByRole('dialog', { name: '撤销发运' });
  expect(within(actionDialog).getByText('撤销只作废当前发运确认并保留历史，退回已装车状态。'))
    .toBeInTheDocument();
  fireEvent.change(within(actionDialog).getByLabelText('作废原因（必填）'), {
    target: { value: '  发运作废  ' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '撤销发运' })).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(postCalls[1].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/shipment/void`);
  expect(Object.keys(postCalls[1].payload)).toEqual(['reason']);
  expect(postCalls[1].payload.reason).toBe('发运作废');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已装车');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '装车状态',
  )).toHaveTextContent('已装车');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-loading')).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-current-shipment')).toBeNull();
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment-empty'))
    .toHaveTextContent('尚未发运。');
  const shipmentHistory = within(dialog).getByTestId('prewarehouse-outbound-shipment-history-item');
  expect(shipmentHistory).toHaveAttribute('data-voided', 'true');
  expect(detailField(shipmentHistory, '作废原因')).toHaveTextContent('发运作废');
  handoverHistory = within(dialog).getByTestId('prewarehouse-outbound-handover-history-item');
  expect(handoverHistory).toHaveAttribute('data-voided', 'true');
  expect(detailField(handoverHistory, '作废原因')).toHaveTextContent('交接作废');
  expect(within(dialog).getByTestId('prewarehouse-outbound-unload-open')).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open')).toBeInTheDocument();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-void-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-handover-create-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-handover-void-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-create-open')).toBeNull();
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已装车'));
});

test('F210 旧页面 409 SIGNED_IS_FINAL：本地文案、刷新详情与列表、不自动重发且不显示服务端原文', async () => {
  server.logisticsHandler = () => {
    putOrderDetail(SIGNED_DETAIL);
    return errorJson({
      error: 'prewarehouse_outbound_conflict',
      message: '服务端原文不应展示',
      reason: 'SIGNED_IS_FINAL',
      field: 'stage',
    }, 409);
  };
  putOrderDetail(HANDED_OVER_DETAIL);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  const detailCallsBefore = callsFor(detailPath).length;
  const listCallsBefore = listCalls().length;
  // The logistics handler is shared by every action; an in-flight stale
  // dialog is the old-page path that can still hit SIGNED_IS_FINAL.
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '登记签收' });
  fireEvent.change(within(actionDialog).getByLabelText('签收对方（必填）'), {
    target: { value: '船东代表' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));

  const error = await within(actionDialog).findByTestId(
    'prewarehouse-outbound-logistics-action-error',
  );
  expect(error).toHaveTextContent('该出库单已签收封口，不能撤销签收；已刷新最新状态。');
  expect(error).not.toHaveTextContent('服务端原文不应展示');
  expect(error).not.toHaveTextContent('SIGNED_IS_FINAL');
  await waitFor(() => expect(
    within(actionDialog).queryByTestId('prewarehouse-outbound-logistics-action-submit'),
  ).toBeNull());
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-state-changed'))
    .toHaveTextContent('服务端物流阶段已更新');
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '总物流状态',
  )).toHaveTextContent('已签收');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-signoff-void-open')).toBeNull();
  await waitFor(() => expect(
    within(rowFor(ORDER_COMPLETED_ID)).getByTestId('prewarehouse-outbound-logistics-status'),
  ).toHaveTextContent('已签收'));
  expect(callsFor(detailPath).length).toBeGreaterThan(detailCallsBefore);
  expect(listCalls().length).toBeGreaterThan(listCallsBefore);
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_COMPLETED_ID}/signoff`);
  fireEvent.click(within(actionDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '登记签收' })).toBeNull());
  expect(postCalls).toHaveLength(1);
});

test('F185 换单后迟到的发运成功响应不回写当前详情或打开旧提交', async () => {
  const gate = deferred();
  server.logisticsHandler = () => gate.promise;
  putOrderDetail(LOADED_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const firstDialog = await screen.findByRole('dialog');
  await within(firstDialog).findByText('出库单概况');
  fireEvent.click(within(firstDialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  fireEvent.change(within(actionDialog).getByLabelText('备注（可选）'), {
    target: { value: '迟到发运备注' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '确认发运' })).toBeNull());
  await waitFor(() => expect(detailField(
    within(screen.getByRole('dialog')).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库单号',
  )).toHaveTextContent(ORDER_PENDING_ID));
  const currentDialog = screen.getByRole('dialog');
  expect(within(currentDialog).queryByTestId('prewarehouse-outbound-shipment-create-open')).toBeNull();

  const lateLive = logisticsEntry('SHIPPED', {
    client_request_id: 'late-request',
    notes: '迟到发运备注',
    confirmed_by: 'manager1',
    confirmed_at: '2026-12-28T09:30:00',
  });
  const lateDetail = detailWithLoading({
    logistics_status: 'SHIPPED',
    shipment_status: 'SHIPPED',
    shipment: lateLive,
    shipment_history: [lateLive],
  });
  putOrderDetail(lateDetail);
  await act(async () => {
    gate.resolve(okJson(lateDetail, 201));
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  const summary = within(screen.getByRole('dialog')).getByTestId(
    'prewarehouse-outbound-detail-summary',
  );
  expect(detailField(summary, '出库单号')).toHaveTextContent(ORDER_PENDING_ID);
  expect(detailField(summary, '总物流状态')).toHaveTextContent('未装车');
  expect(within(screen.getByRole('dialog')).queryByTestId(
    'prewarehouse-outbound-current-shipment',
  )).toBeNull();
  expect(screen.queryByText('迟到发运备注')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F185 切仓后旧仓迟到发运成功响应不清空新仓列表或打开旧详情', async () => {
  const gate = deferred();
  server.logisticsHandler = () => gate.promise;
  putOrderDetail(LOADED_DETAIL);
  const view = render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-shipment-create-open'));
  const actionDialog = screen.getByRole('dialog', { name: '确认发运' });
  fireEvent.change(within(actionDialog).getByLabelText('备注（可选）'), {
    target: { value: '旧仓迟到发运备注' },
  });
  fireEvent.click(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));

  warehouseState.warehouseId = 2;
  server.ordersByWarehouse = { 2: [] };
  view.rerender(routerTree());
  await waitFor(() => expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument());
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByText('SRC-DONE')).toBeNull();

  const lateDetail = SHIPPED_DETAIL;
  putOrderDetail(lateDetail);
  await act(async () => {
    gate.resolve(okJson(lateDetail, 201));
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.getByText('当前仓库暂无出库单。')).toBeInTheDocument();
  expect(screen.queryByText('SRC-DONE')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(postCalls).toHaveLength(1);
});

test('F185 物流历史按确认时间倒序，同时间按 logistics_id 倒序，void 行不当当前', async () => {
  const olderButBiggerId = logisticsEntry('SHIPPED', {
    logistics_id: 'f9999999-9999-4999-8999-999999999999',
    confirmed_at: '2026-12-28T08:00:00',
    notes: '更早发运记录',
    voided_by: 'manager1',
    voided_at: '2026-12-28T08:30:00',
    void_reason: '更早作废',
  });
  const sameTimeSmallerId = logisticsEntry('SHIPPED', {
    logistics_id: 'f0000000-0000-4000-8000-000000000000',
    confirmed_at: '2026-12-28T09:00:00',
    notes: '同时间小ID记录',
    voided_by: 'manager1',
    voided_at: '2026-12-28T09:10:00',
    void_reason: '同时间作废',
  });
  putOrderDetail({
    ...SHIPPED_DETAIL,
    shipment: LIVE_SHIPMENT,
    shipment_history: [olderButBiggerId, sameTimeSmallerId, LIVE_SHIPMENT],
  });
  const dialog = await openCompletedDetail();
  expect(within(dialog).getByRole('heading', { name: '发运历史（3）' })).toBeInTheDocument();
  const items = within(dialog).getAllByTestId('prewarehouse-outbound-shipment-history-item');
  expect(items).toHaveLength(3);
  expect(items[0]).toHaveAttribute('data-voided', 'false');
  expect(detailField(items[0], '备注')).toHaveTextContent('整单发运备注');
  expect(items[1]).toHaveAttribute('data-voided', 'true');
  expect(detailField(items[1], '备注')).toHaveTextContent('同时间小ID记录');
  expect(detailField(items[1], '作废原因')).toHaveTextContent('同时间作废');
  expect(items[2]).toHaveAttribute('data-voided', 'true');
  expect(detailField(items[2], '备注')).toHaveTextContent('更早发运记录');
  expect(detailField(items[2], '作废原因')).toHaveTextContent('更早作废');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-shipment'))
    .toHaveTextContent('整单发运备注');
  expect(within(within(dialog).getByTestId('prewarehouse-outbound-shipment-history'))
    .getAllByText('当前有效')).toHaveLength(1);
});

test('F185 英文界面同步总物流状态、三阶段空态/历史及发运/作废弹窗文案', async () => {
  await i18n.changeLanguage('en');
  expect(i18n.t('shipyardPrewarehouse.outbound.logisticsDialog.errors.signedFinal'))
    .toBe('This outbound order has been signed off and sealed. Its sign-off cannot be voided; the latest state has been refreshed.');
  const localized = [
    ['NOT_LOADED', 'Not loaded'],
    ['LOADED', 'Loaded'],
    ['SHIPPED', 'Shipped'],
    ['HANDED_OVER', 'Handed over'],
    ['SIGNED', 'Signed'],
  ];
  for (const [status, label] of localized) {
    expect(i18n.t(`shipyardPrewarehouse.outbound.logisticsStatuses.${status}`)).toBe(label);
  }
  putOrderDetail(HANDED_OVER_DETAIL);
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  expect(screen.getAllByRole('columnheader').map((node) => node.textContent))
    .toContain('Overall logistics status');
  const row = rowFor(ORDER_COMPLETED_ID);
  expect(within(row).getByTestId('prewarehouse-outbound-logistics-status'))
    .toHaveTextContent('Handed over');
  expect(within(row).getByTestId('prewarehouse-outbound-loading-status'))
    .toHaveTextContent('Loaded');
  fireEvent.click(within(row).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Outbound order summary');
  const summary = within(dialog).getByTestId('prewarehouse-outbound-detail-summary');
  expect(detailField(summary, 'Overall logistics status')).toHaveTextContent('Handed over');
  expect(detailField(summary, 'Loading status')).toHaveTextContent('Loaded');
  expect(within(dialog).getByRole('heading', { name: 'Shipment' })).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: 'Handover' })).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: 'Sign-off' })).toBeInTheDocument();
  const shipmentCurrent = within(dialog).getByTestId('prewarehouse-outbound-current-shipment');
  expect(detailField(shipmentCurrent, 'Operator')).toHaveTextContent('shipper1');
  expect(detailField(shipmentCurrent, 'Confirmed at')).toHaveTextContent('2026-12-28 09:00');
  expect(detailField(shipmentCurrent, 'Notes')).toHaveTextContent('整单发运备注');
  const handoverCurrent = within(dialog).getByTestId('prewarehouse-outbound-current-handover');
  expect(detailField(handoverCurrent, 'Handover counterparty')).toHaveTextContent('上海船厂');
  expect(within(dialog).getByTestId('prewarehouse-outbound-current-signoff-empty'))
    .toHaveTextContent('Not signed yet.');
  expect(within(dialog).getByRole('heading', { name: 'Shipment history (1)' })).toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: 'Handover history (1)' })).toBeInTheDocument();
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-history-empty'))
    .toHaveTextContent('No Sign-off history.');
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-history-item'))
    .toHaveTextContent('Currently active');
  expect(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open'))
    .toHaveTextContent('Void handover');
  expect(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open'))
    .toHaveTextContent('Register sign-off');
  expect(within(dialog).queryByTestId('prewarehouse-outbound-shipment-void-open')).toBeNull();
  expect(within(dialog).queryByTestId('prewarehouse-outbound-unload-open')).toBeNull();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-signoff-create-open'));
  let actionDialog = screen.getByRole('dialog', { name: 'Register sign-off' });
  expect(within(actionDialog).getByLabelText('Sign-off counterparty (required)')).toBeInTheDocument();
  expect(within(actionDialog).getByLabelText('Notes (optional)')).toBeInTheDocument();
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'))
    .toHaveTextContent('Register sign-off');
  fireEvent.click(within(actionDialog).getByRole('button', { name: 'Cancel', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Register sign-off' })).toBeNull());

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-handover-void-open'));
  actionDialog = screen.getByRole('dialog', { name: 'Void handover' });
  expect(within(actionDialog).getByLabelText('Void reason (required)')).toBeInTheDocument();
  expect(within(actionDialog).getByText(
    'Voiding only voids the current handover confirmation and keeps history, returning the order to Shipped.',
  )).toBeInTheDocument();
  expect(within(actionDialog).getByTestId('prewarehouse-outbound-logistics-action-submit'))
    .toHaveTextContent('Void handover');
  expect(api.post).not.toHaveBeenCalled();
});

test('F190 仅 COMPLETED 显示下载入口，所有页面角色可用，PENDING/PARTIAL 仅提示且不请求', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND', 'VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    render(routerTree());
    await waitForInitialList();
    fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    const download = within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download');
    expect(download).toHaveTextContent('下载发货单 Excel');
    expect(download).toBeEnabled();
    expect(within(dialog).getByText(
      '按现有发货单模板下载当前整单 Excel；只读导出，不改变出库状态或库存。',
    )).toBeInTheDocument();
    expect(dispatchNoteCalls()).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  }

  for (const orderId of [ORDER_PARTIAL_ID, ORDER_PENDING_ID]) {
    cleanup();
    resetServer();
    authState.user = { role: 'SHIPYARD_MANAGER' };
    render(routerTree());
    await waitForInitialList();
    fireEvent.click(within(rowFor(orderId)).getByRole('button', { name: '查看详情' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('出库单概况');
    expect(within(dialog).queryByTestId('prewarehouse-outbound-dispatch-note-download')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /下载发货单/ })).toBeNull();
    expect(within(dialog).getByText('出库单确认完成后才可下载发货单 Excel。'))
      .toBeInTheDocument();
    expect(dispatchNoteCalls()).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  }
});

test('F190 COMPLETED 下载走鉴权 GET Blob/中文 filename*，revoke 且保留筛选详情不写状态', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const downloadBlob = new Blob(['fake-dispatch-note-xlsx'], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const encodedChinese = encodeURIComponent('启东前置仓发货单-海工号.xlsx');
  server.dispatchHandler = (orderId) => {
    expect(orderId).toBe(ORDER_COMPLETED_ID);
    return okBlob(downloadBlob, {
      'Content-Disposition': `attachment; filename="fallback.xlsx"; filename*=UTF-8''${encodedChinese}`,
    });
  };

  render(routerTree());
  await waitForInitialList();
  const statusFilter = screen.getByLabelText('按出库状态筛选');
  fireEvent.change(statusFilter, { target: { value: 'COMPLETED' } });
  await waitFor(() => expect(listCalls()).toHaveLength(2));
  await waitFor(() => expect(screen.queryByText('SRC-PARTIAL')).toBeNull());
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  const listBefore = listCalls().length;
  const detailBefore = callsFor(detailPath).length;
  URL.createObjectURL.mockReturnValueOnce('blob:dispatch-note-original');

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  const feedback = await within(dialog).findByTestId(
    'prewarehouse-outbound-dispatch-feedback',
  );
  await waitFor(() => expect(feedback).toHaveTextContent(
    '发货单已下载：启东前置仓发货单-海工号.xlsx',
  ));

  expect(dispatchNoteCalls()).toHaveLength(1);
  const downloadCall = dispatchNoteCalls()[0];
  expect(urlParts(downloadCall.path).pathname).toBe(`${detailPath}/dispatch-note`);
  expect(urlParts(downloadCall.path).search).toBe('');
  expect(downloadCall.path).not.toMatch(/token|authorization/i);
  expect(downloadCall.options.signal).toBeInstanceOf(AbortSignal);
  expect(downloadCall.options.signal.aborted).toBe(false);
  expect(downloadCall.options.cache).toBe('no-store');
  expect(clickedLinks).toHaveLength(1);
  expect(clickedLinks[0].getAttribute('href')).toBe('blob:dispatch-note-original');
  expect(clickedLinks[0].download).toBe('启东前置仓发货单-海工号.xlsx');
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.createObjectURL.mock.calls[0][0]).toBe(downloadBlob);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:dispatch-note-original');
  expect(statusFilter).toHaveValue('COMPLETED');
  expect(listCalls()).toHaveLength(listBefore);
  expect(callsFor(detailPath)).toHaveLength(detailBefore);
  expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库状态',
  )).toHaveTextContent('已出库');
  expect(within(dialog).getByTestId('prewarehouse-outbound-line')).toBeInTheDocument();
  expect(window.localStorage.length).toBe(0);
  expect(api.post).not.toHaveBeenCalled();
  expect(api.postForm).not.toHaveBeenCalled();
  expect(api.put).not.toHaveBeenCalled();
  expect(api.patch).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
});

test('F190 下载文件名支持普通 filename、路径净化与无文件名/非 xlsx 安全兜底', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const responses = [
    okBlob(new Blob(['plain']), {
      'Content-Disposition': 'attachment; filename="outbound-20261228.xlsx"',
    }),
    okBlob(new Blob(['nested']), {
      'Content-Disposition': 'attachment; filename="../../发货单副本.xlsx"',
    }),
    okBlob(new Blob(['missing']), {}),
    okBlob(new Blob(['wrong-extension']), {
      'Content-Disposition': 'attachment; filename="unsafe.exe"',
    }),
  ];
  const expectedNames = [
    'outbound-20261228.xlsx',
    '发货单副本.xlsx',
    'dispatch-note.xlsx',
    'dispatch-note.xlsx',
  ];
  server.dispatchHandler = () => responses.shift();
  const dialog = await openCompletedDetail();

  for (let index = 0; index < expectedNames.length; index += 1) {
    const button = within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(clickedLinks).toHaveLength(index + 1));
    expect(clickedLinks[index].download).toBe(expectedNames[index]);
  }
  expect(dispatchNoteCalls()).toHaveLength(expectedNames.length);
  expect(URL.createObjectURL).toHaveBeenCalledTimes(expectedNames.length);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(expectedNames.length);
  expect(window.localStorage.length).toBe(0);
});

test('F190 下载处理中锁重复点击，完成后显示成功并可再次手动下载', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const gate = deferred();
  server.dispatchHandler = () => gate.promise;
  const dialog = await openCompletedDetail();
  const button = within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download');

  fireEvent.click(button);
  fireEvent.click(button);
  expect(dispatchNoteCalls()).toHaveLength(1);
  await waitFor(() => expect(button).toBeDisabled());
  expect(button).toHaveTextContent('正在生成下载…');
  expect(button).toHaveAttribute('aria-busy', 'true');
  fireEvent.click(button);
  expect(dispatchNoteCalls()).toHaveLength(1);
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();

  await act(async () => {
    gate.resolve(okBlob(new Blob(['dispatch']), {
      'Content-Disposition': 'attachment; filename="dispatch-locked.xlsx"',
    }));
    await Promise.resolve();
  });
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  await waitFor(() => expect(button).toBeEnabled());
  expect(button).toHaveTextContent('下载发货单 Excel');
  expect(within(dialog).getByTestId('prewarehouse-outbound-dispatch-feedback'))
    .toHaveTextContent('发货单已下载：dispatch-locked.xlsx');
  expect(dispatchNoteCalls()).toHaveLength(1);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  expect(api.post).not.toHaveBeenCalled();
});

test('F190 换单后迟到发货单 Blob 不下载旧单，也不覆盖当前详情', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const gate = deferred();
  server.dispatchHandler = () => gate.promise;
  const dialog = await openCompletedDetail();
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  await waitFor(() => expect(dispatchNoteCalls()).toHaveLength(1));
  const oldCall = dispatchNoteCalls()[0];
  expect(oldCall.options.signal.aborted).toBe(false);

  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(detailField(
    within(screen.getByRole('dialog')).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库单号',
  )).toHaveTextContent(ORDER_PENDING_ID));
  expect(oldCall.options.signal.aborted).toBe(true);

  await act(async () => {
    gate.resolve(okBlob(new Blob(['late-old-order']), {
      'Content-Disposition': 'attachment; filename="late-old-order.xlsx"',
    }));
    await Promise.resolve();
  });
  const currentDialog = screen.getByRole('dialog');
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(within(currentDialog).queryByTestId('prewarehouse-outbound-dispatch-feedback')).toBeNull();
  expect(within(currentDialog).queryByTestId('prewarehouse-outbound-dispatch-note-download')).toBeNull();
  expect(detailField(
    within(currentDialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库单号',
  )).toHaveTextContent(ORDER_PENDING_ID);
  expect(detailField(
    within(currentDialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库状态',
  )).toHaveTextContent('待出库');
  expect(dispatchNoteCalls()).toHaveLength(1);
});

test('F190 关闭后迟到 Blob 不触发旧单下载，重开不显示旧成功提示', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const gate = deferred();
  server.dispatchHandler = () => gate.promise;
  const dialog = await openCompletedDetail();
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  await waitFor(() => expect(dispatchNoteCalls()).toHaveLength(1));
  const oldCall = dispatchNoteCalls()[0];

  fireEvent.click(within(dialog).getByRole('button', { name: '关闭', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(oldCall.options.signal.aborted).toBe(true);
  await act(async () => {
    gate.resolve(okBlob(new Blob(['late-after-close']), {
      'Content-Disposition': 'attachment; filename="late-after-close.xlsx"',
    }));
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();

  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const reopened = await screen.findByRole('dialog');
  await within(reopened).findByText('出库单概况');
  expect(within(reopened).queryByTestId('prewarehouse-outbound-dispatch-feedback')).toBeNull();
  expect(within(reopened).getByRole('button', { name: '下载发货单 Excel' })).toBeEnabled();
  expect(dispatchNoteCalls()).toHaveLength(1);
});

test('F190 切仓与卸载后迟到 Blob 不触发旧下载或污染新仓', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const oldWarehouseGate = deferred();
  server.dispatchHandler = () => oldWarehouseGate.promise;
  const view = render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('出库单概况');
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  await waitFor(() => expect(dispatchNoteCalls()).toHaveLength(1));
  const oldWarehouseCall = dispatchNoteCalls()[0];

  warehouseState.warehouseId = 2;
  view.rerender(routerTree());
  await screen.findByText('当前仓库暂无出库单。');
  expect(oldWarehouseCall.options.signal.aborted).toBe(true);
  await act(async () => {
    oldWarehouseGate.resolve(okBlob(new Blob(['late-old-warehouse']), {
      'Content-Disposition': 'attachment; filename="late-old-warehouse.xlsx"',
    }));
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(screen.queryByTestId('prewarehouse-outbound-dispatch-feedback')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();

  cleanup();
  resetServer();
  warehouseState.warehouseId = 1;
  const unmountGate = deferred();
  server.dispatchHandler = () => unmountGate.promise;
  const unmountView = render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  const unmountDialog = await screen.findByRole('dialog');
  await within(unmountDialog).findByText('出库单概况');
  fireEvent.click(within(unmountDialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  await waitFor(() => expect(dispatchNoteCalls()).toHaveLength(1));
  const unmountCall = dispatchNoteCalls()[0];
  unmountView.unmount();
  expect(unmountCall.options.signal.aborted).toBe(true);
  await act(async () => {
    unmountGate.resolve(okBlob(new Blob(['late-after-unmount']), {
      'Content-Disposition': 'attachment; filename="late-after-unmount.xlsx"',
    }));
    await Promise.resolve();
  });
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
});

test('F190 403/404/500/网络失败仅显示本地可读原因并可手动重试，无原文且不自动重发', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  const failures = [
    {
      status: 403,
      raw: 'server-raw-403-secret',
      expected: '当前账号无权下载该出库单的发货单',
    },
    {
      status: 404,
      raw: 'server-raw-404-secret',
      expected: '出库单不存在或已不可查看',
    },
    {
      status: 500,
      raw: 'server-raw-500-secret',
      expected: '发货单下载失败',
    },
    {
      status: 'network',
      raw: 'socket-raw-network-secret',
      expected: '网络异常，发货单未下载',
    },
  ];

  for (const failure of failures) {
    cleanup();
    resetServer();
    URL.createObjectURL.mockClear();
    URL.revokeObjectURL.mockClear();
    clickedLinks.length = 0;
    let attempts = 0;
    server.dispatchHandler = () => {
      attempts += 1;
      if (attempts === 1) {
        if (failure.status === 'network') return Promise.reject(new Error(failure.raw));
        return errorJson({
          error: 'internal_error',
          message: failure.raw,
          reason: `${failure.raw}-reason`,
        }, failure.status);
      }
      return okBlob(new Blob(['retry-success']), {
        'Content-Disposition': 'attachment; filename="dispatch-retry.xlsx"',
      });
    };

    const dialog = await openCompletedDetail();
    fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
    const feedback = await within(dialog).findByTestId(
      'prewarehouse-outbound-dispatch-feedback',
    );
    await waitFor(() => expect(feedback).toHaveTextContent(failure.expected));
    expect(document.body).not.toHaveTextContent(failure.raw);
    expect(dispatchNoteCalls()).toHaveLength(1);
    expect(attempts).toBe(1);
    expect(clickedLinks).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();

    const retry = within(feedback).getByTestId('prewarehouse-outbound-dispatch-retry');
    expect(retry).toHaveTextContent('重试');
    fireEvent.click(retry);
    await waitFor(() => expect(clickedLinks).toHaveLength(1));
    expect(clickedLinks[0].download).toBe('dispatch-retry.xlsx');
    expect(attempts).toBe(2);
    expect(dispatchNoteCalls()).toHaveLength(2);
    await waitFor(() => expect(feedback).toHaveTextContent(
      '发货单已下载：dispatch-retry.xlsx',
    ));
  }
});

test('F190 409 后显示可读原因并重取该单详情与列表，按新状态隐藏按钮且不循环', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  server.dispatchHandler = () => errorJson({
    error: 'ORDER_NOT_COMPLETED',
    message: 'server-raw-409-message',
    reason: 'server-raw-409-reason',
  }, 409);
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  const listBefore = listCalls().length;
  const detailBefore = callsFor(detailPath).length;
  putOrderDetail({ ...COMPLETED_DETAIL, status: 'PARTIAL' });

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  const feedback = await within(dialog).findByTestId(
    'prewarehouse-outbound-dispatch-feedback',
  );
  await waitFor(() => expect(feedback).toHaveTextContent(
    '该出库单当前不是已完成状态，无法下载发货单',
  ));
  expect(document.body).not.toHaveTextContent('server-raw-409');
  await waitFor(() => expect(callsFor(detailPath)).toHaveLength(detailBefore + 1));
  await waitFor(() => expect(listCalls()).toHaveLength(listBefore + 1));
  await waitFor(() => expect(
    within(dialog).queryByTestId('prewarehouse-outbound-dispatch-note-download'),
  ).toBeNull());
  expect(within(dialog).getByText('出库单确认完成后才可下载发货单 Excel。'))
    .toBeInTheDocument();
  await waitFor(() => expect(detailField(
    within(dialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库状态',
  )).toHaveTextContent('部分出库'));
  await waitFor(() => expect(within(rowFor(ORDER_COMPLETED_ID)).getByText('部分出库'))
    .toBeInTheDocument());
  expect(dispatchNoteCalls()).toHaveLength(1);
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(dispatchNoteCalls()).toHaveLength(1);
});

test('F190 409 后服务端仍 COMPLETED 时仅刷新不自动重发，用户可再次手动下载', async () => {
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  let attempts = 0;
  server.dispatchHandler = () => {
    attempts += 1;
    if (attempts === 1) {
      return errorJson({ error: 'ORDER_NOT_COMPLETED', message: 'retry-409' }, 409);
    }
    return okBlob(new Blob(['after-manual-retry']), {
      'Content-Disposition': 'attachment; filename="manual-after-409.xlsx"',
    });
  };
  const dialog = await openCompletedDetail();
  const detailPath = `${ORDERS_PATH}/${ORDER_COMPLETED_ID}`;
  const detailBefore = callsFor(detailPath).length;
  const listBefore = listCalls().length;
  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  const feedback = await within(dialog).findByTestId(
    'prewarehouse-outbound-dispatch-feedback',
  );
  await waitFor(() => expect(callsFor(detailPath)).toHaveLength(detailBefore + 1));
  await waitFor(() => expect(listCalls()).toHaveLength(listBefore + 1));
  await waitFor(() => expect(
    within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'),
  ).toBeEnabled());
  expect(feedback).toHaveTextContent('该出库单当前不是已完成状态');
  expect(attempts).toBe(1);
  expect(dispatchNoteCalls()).toHaveLength(1);
  expect(clickedLinks).toHaveLength(0);
  expect(URL.createObjectURL).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByTestId('prewarehouse-outbound-dispatch-note-download'));
  await waitFor(() => expect(clickedLinks).toHaveLength(1));
  expect(clickedLinks[0].download).toBe('manual-after-409.xlsx');
  expect(attempts).toBe(2);
  expect(dispatchNoteCalls()).toHaveLength(2);
  expect(within(dialog).getByTestId('prewarehouse-outbound-dispatch-feedback'))
    .toHaveTextContent('发货单已下载：manual-after-409.xlsx');
});

test('F190 英文界面同步下载入口、只读提示、成功状态与错误文案', async () => {
  await i18n.changeLanguage('en');
  const clickedLinks = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function recordClick() {
    clickedLinks.push(this);
  });
  server.dispatchHandler = () => okBlob(new Blob(['english']), {
    'Content-Disposition': 'attachment; filename="dispatch-en.xlsx"',
  });
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: 'View details' }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByText('Outbound order summary');
  expect(within(dialog).getByRole('heading', { name: 'Dispatch note Excel' }))
    .toBeInTheDocument();
  const download = within(dialog).getByRole('button', { name: 'Download dispatch note Excel' });
  expect(within(dialog).getByText(
    'Download this whole order as an Excel dispatch note using the existing template. This read-only export does not change the outbound status or stock.',
  )).toBeInTheDocument();
  fireEvent.click(download);
  await waitFor(() => expect(within(dialog).getByTestId(
    'prewarehouse-outbound-dispatch-feedback',
  )).toHaveTextContent('Dispatch note downloaded: dispatch-en.xlsx'));
  expect(clickedLinks[0].download).toBe('dispatch-en.xlsx');

  fireEvent.click(within(dialog).getByRole('button', { name: 'Close', exact: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: 'View details' }));
  const pendingDialog = await screen.findByRole('dialog');
  await within(pendingDialog).findByText('Outbound order summary');
  expect(within(pendingDialog).queryByRole('button', { name: /Download dispatch note/ })).toBeNull();
  expect(within(pendingDialog).getByText(
    'The dispatch note Excel can be downloaded only after the outbound order is confirmed complete.',
  )).toBeInTheDocument();
  expect(i18n.t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.notCompleted'))
    .toContain('no longer completed');
  expect(i18n.t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.forbidden'))
    .toContain('cannot download');
  expect(i18n.t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.notFound'))
    .toContain('does not exist');
  expect(i18n.t('shipyardPrewarehouse.outbound.detail.dispatchNote.errors.network'))
    .toContain('Network error');
});

test('F213 撤回入口按写角色与可撤回状态门控；已撤回单只读且列表有标识', async () => {
  for (const role of ['ADMIN', 'SHIPYARD_MANAGER', 'OUTBOUND']) {
    cleanup();
    resetServer();
    authState.user = { role };
    putOrderDetail(WITHDRAW_DETAIL);
    const dialog = await openPartialDetail();
    expect(within(dialog).getByTestId('prewarehouse-outbound-withdraw-open'))
      .toHaveTextContent('撤回入库');
  }
  for (const role of ['VIEWER', 'RECEIVER', 'USER']) {
    cleanup();
    resetServer();
    authState.user = { role };
    putOrderDetail(WITHDRAW_DETAIL);
    const dialog = await openPartialDetail();
    expect(within(dialog).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();
  }
  authState.user = { role: 'SHIPYARD_MANAGER' };

  cleanup();
  resetServer();
  putOrderDetail(COMPLETED_DETAIL);
  const completed = await openCompletedDetail();
  expect(within(completed).getByTestId('prewarehouse-outbound-withdraw-open'))
    .toBeInTheDocument();

  cleanup();
  resetServer();
  putOrderDetail(WITHDRAW_SIGNED_DETAIL);
  const signed = await openPartialDetail();
  expect(within(signed).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();

  cleanup();
  resetServer();
  putOrderDetail(PENDING_DETAIL);
  render(routerTree());
  await waitForInitialList();
  fireEvent.click(within(rowFor(ORDER_PENDING_ID)).getByRole('button', { name: '查看详情' }));
  const pending = await screen.findByRole('dialog');
  await within(pending).findByText('出库单概况');
  expect(within(pending).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();

  cleanup();
  resetServer();
  putOrderDetail(withdrawnDetail());
  render(routerTree());
  await waitForInitialList();
  expect(within(rowFor(ORDER_PARTIAL_ID)).getByTestId(
    'prewarehouse-outbound-withdrawn-list-badge',
  )).toHaveTextContent('已撤回入库');
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: '查看详情' }));
  const withdrawn = await screen.findByRole('dialog');
  await within(withdrawn).findByText('出库单概况');
  expect(within(withdrawn).getByTestId('prewarehouse-outbound-withdrawal-history'))
    .toBeInTheDocument();
  expect(within(withdrawn).getByTestId('prewarehouse-outbound-detail-photos'))
    .toBeInTheDocument();
  for (const actionId of [
    'withdraw-open',
    'load-open',
    'unload-open',
    'shipment-create-open',
    'shipment-void-open',
    'handover-create-open',
    'handover-void-open',
    'signoff-create-open',
    'signoff-void-open',
  ]) {
    expect(within(withdrawn).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
  }
  expect(postCalls).toHaveLength(0);
});

test('F213 撤回浮窗展示全对象多规格摘要、唯一快照预填、空或多快照留空并提示', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const { withdrawDialog } = await openWithdrawDialog();
  expect(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-target'))
    .toHaveTextContent(ORDER_PARTIAL_ID);
  expect(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-target'))
    .toHaveTextContent('SRC-PARTIAL');
  const note = within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-note');
  expect(note).toHaveTextContent('整单全部已出数量撤回');
  expect(note).toHaveTextContent('不能选择部分、规格或托盘');

  const rows = within(withdrawDialog).getAllByTestId('prewarehouse-outbound-withdraw-object');
  expect(rows).toHaveLength(3);
  expect(within(rows[0]).getByText('库存对象 1')).toBeInTheDocument();
  expect(rows[0]).toHaveTextContent('托盘');
  expect(rows[0]).toHaveTextContent('P-W1');
  expect(rows[0]).toHaveTextContent('LOC-A-01');
  const palletSpecs = within(rows[0]).getByTestId('prewarehouse-outbound-withdraw-specs');
  const palletSpecRows = within(palletSpecs).getAllByRole('row').slice(1);
  expect(palletSpecRows).toHaveLength(2);
  expect(palletSpecRows[0]).toHaveTextContent('规格甲');
  expect(palletSpecRows[0]).toHaveTextContent('2');
  expect(palletSpecRows[1]).toHaveTextContent('规格乙');
  expect(palletSpecRows[1]).toHaveTextContent('1.5');

  expect(rows[1]).toHaveTextContent('图号');
  expect(rows[1]).toHaveTextContent('D-W1');
  expect(rows[1]).toHaveTextContent('LOC-B-01 / LOC-B-02');
  expect(within(rows[1]).getByTestId('prewarehouse-outbound-withdraw-specs'))
    .toHaveTextContent('规格丙');
  expect(within(rows[1]).getByTestId('prewarehouse-outbound-withdraw-specs'))
    .toHaveTextContent('3');
  expect(rows[2]).toHaveTextContent('物资');
  expect(rows[2]).toHaveTextContent('手工物资');
  expect(rows[2]).toHaveTextContent('未记录');

  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET)).toHaveValue('LOC-A-01');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('');
  expect(within(rows[0]).getByTestId('prewarehouse-outbound-withdraw-target-hint-0'))
    .toHaveTextContent('已按唯一来源库位快照预填，可修改。');
  expect(within(rows[1]).getByTestId('prewarehouse-outbound-withdraw-target-hint-1'))
    .toHaveTextContent('来源库位为空或不唯一，需指定目标库位。');
  expect(within(rows[2]).getByTestId('prewarehouse-outbound-withdraw-target-hint-2'))
    .toHaveTextContent('来源库位为空或不唯一，需指定目标库位。');
  expect(postCalls).toHaveLength(0);
});

test('F213 本地校验 reason/targets 的必填、裁剪、长度与 NUL，错误留在浮窗且不发 POST', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const { withdrawDialog } = await openWithdrawDialog();
  const submit = within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit');
  fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');

  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    'prewarehouse-outbound-withdraw-error',
  )).toHaveTextContent('请为每个对象指定目标库位'));
  expect(within(withdrawDialog).getByTestId(
    `prewarehouse-outbound-withdraw-target-error-${WITHDRAW_OBJ_DRAWING}`,
  )).toHaveTextContent('请为每个对象指定目标库位');
  expect(within(withdrawDialog).getByTestId(
    `prewarehouse-outbound-withdraw-target-error-${WITHDRAW_OBJ_MANUAL}`,
  )).toHaveTextContent('请为每个对象指定目标库位');
  expect(postCalls).toHaveLength(0);

  fillWithdrawTargets(withdrawDialog, { [WITHDRAW_OBJ_MANUAL]: 'L'.repeat(256) });
  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    'prewarehouse-outbound-withdraw-error',
  )).toHaveTextContent('目标库位最多 255 个字符'));
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET)).toHaveValue('LOC-A-01');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('L'.repeat(256));
  expect(postCalls).toHaveLength(0);

  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog, '   ');
  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    'prewarehouse-outbound-withdraw-error',
  )).toHaveTextContent('请填写撤回原因，不能为空或纯空白'));
  expect(postCalls).toHaveLength(0);

  fillWithdrawReason(withdrawDialog, '原'.repeat(501));
  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    'prewarehouse-outbound-withdraw-error',
  )).toHaveTextContent('撤回原因最多 500 个字符'));
  expect(postCalls).toHaveLength(0);

  fillWithdrawReason(withdrawDialog, '签收前\u0000撤回');
  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    'prewarehouse-outbound-withdraw-error',
  )).toHaveTextContent('撤回原因不能包含非法空字符'));
  expect(postCalls).toHaveLength(0);

  fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');
  fillWithdrawTargets(withdrawDialog, { [WITHDRAW_OBJ_DRAWING]: 'LOC-B\u0000-BACK' });
  fireEvent.click(submit);
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    `prewarehouse-outbound-withdraw-target-error-${WITHDRAW_OBJ_DRAWING}`,
  )).toHaveTextContent('目标库位不能包含非法空字符'));
  expect(postCalls).toHaveLength(0);
});

test('F213 201 整单撤回：多对象 targets 严格 body、双击一次 POST、重取详情列表并只读展示历史', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const gate = deferred();
  const calls = [];
  server.withdrawHandler = (orderId, payload) => {
    calls.push({ orderId, payload });
    return gate.promise.then(() => {
      const withdrawal = withdrawalModelForPayload(payload);
      const updated = markWithdrawn(WITHDRAW_DETAIL, withdrawal);
      putOrderDetail(updated);
      return okJson(updated, 201);
    });
  };
  const { detailDialog, withdrawDialog } = await openWithdrawDialog();
  fireEvent.change(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET), {
    target: { value: ' LOC-A-BACK ' },
  });
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');
  const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
  const detailBefore = callsFor(detailPath).length;
  const listBefore = listCalls().length;
  const submit = within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit');
  fireEvent.click(submit);
  fireEvent.click(submit);
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(postCalls).toHaveLength(1);
  expect(within(withdrawDialog).getByRole('button', { name: '取消', exact: true }))
    .toBeDisabled();
  expect(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'))
    .toBeDisabled();

  await act(async () => {
    gate.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(1);
  expect(calls).toHaveLength(1);
  const { orderId, payload } = calls[0];
  expect(orderId).toBe(ORDER_PARTIAL_ID);
  expect(postCalls[0].path).toBe(`${ORDERS_PATH}/${ORDER_PARTIAL_ID}/withdraw`);
  expect(Object.keys(payload).sort()).toEqual(['client_request_id', 'reason', 'targets']);
  expect(payload.client_request_id.trim().length).toBeGreaterThan(0);
  expect(payload.client_request_id.length).toBeLessThanOrEqual(255);
  expect(payload.reason).toBe('签收前整单撤回');
  expect(Object.keys(payload).sort()).not.toContain('quantity');
  expect(payload.targets).toEqual([
    { object_id: WITHDRAW_OBJ_PALLET, to_location: 'LOC-A-BACK' },
    { object_id: WITHDRAW_OBJ_DRAWING, to_location: 'LOC-B-BACK' },
    { object_id: WITHDRAW_OBJ_MANUAL, to_location: 'LOC-C-BACK' },
  ]);
  for (const target of payload.targets) {
    expect(Object.keys(target).sort()).toEqual(['object_id', 'to_location']);
  }

  await waitFor(() => expect(listCalls().length).toBe(listBefore + 1));
  await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
  const history = within(detailDialog).getByTestId(
    'prewarehouse-outbound-withdrawal-history',
  );
  const summary = within(history).getByTestId('prewarehouse-outbound-withdrawal-summary');
  expect(detailField(summary, '撤回时间')).toHaveTextContent('2026-12-29 09:00');
  expect(detailField(summary, '操作人')).toHaveTextContent('manager1');
  expect(detailField(summary, '撤回原因')).toHaveTextContent('签收前整单撤回');
  const items = within(history).getAllByTestId('prewarehouse-outbound-withdrawal-item');
  expect(items).toHaveLength(4);
  expect(within(items[0]).getByText('撤回明细 1')).toBeInTheDocument();
  expect(detailField(items[0], '对象类型')).toHaveTextContent('托盘');
  expect(detailField(items[0], '对象标识')).toHaveTextContent('P-W1');
  expect(detailField(items[0], '物资规格')).toHaveTextContent('规格甲');
  expect(detailField(items[0], '撤回数量')).toHaveTextContent('2');
  expect(detailField(items[0], '来源库位')).toHaveTextContent('LOC-A-01');
  expect(detailField(items[0], '目标库位')).toHaveTextContent('LOC-A-BACK');
  expect(detailField(items[0], '对象 ID')).toHaveTextContent(WITHDRAW_OBJ_PALLET);
  expect(detailField(items[1], '物资规格')).toHaveTextContent('规格乙');
  expect(detailField(items[1], '撤回数量')).toHaveTextContent('1.5');
  expect(detailField(items[2], '来源库位')).toHaveTextContent('LOC-B-01 / LOC-B-02');
  expect(detailField(items[2], '目标库位')).toHaveTextContent('LOC-B-BACK');
  expect(detailField(items[3], '来源库位')).toHaveTextContent('未记录');
  expect(detailField(items[3], '目标库位')).toHaveTextContent('LOC-C-BACK');
  expect(within(history).getByText('释放的日需（1）')).toBeInTheDocument();
  expect(within(history).getAllByTestId('prewarehouse-outbound-withdrawal-released-need'))
    .toHaveLength(1);
  expect(within(history).getByTestId('prewarehouse-outbound-withdrawal-released-need'))
    .toHaveTextContent(WITHDRAW_NEED_ID);
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();
  for (const actionId of [
    'load-open',
    'unload-open',
    'shipment-create-open',
    'shipment-void-open',
    'handover-create-open',
    'handover-void-open',
    'signoff-create-open',
    'signoff-void-open',
  ]) {
    expect(within(detailDialog).queryByTestId(`prewarehouse-outbound-${actionId}`)).toBeNull();
  }
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-detail-photos'))
    .toBeInTheDocument();
  expect(within(rowFor(ORDER_PARTIAL_ID)).getByTestId(
    'prewarehouse-outbound-withdrawn-list-badge',
  )).toHaveTextContent('已撤回入库');
});

test('F213 200 幂等重放按成功处理：关闭浮窗、重取 GET 详情与列表并显示历史', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  let attempts = 0;
  server.withdrawHandler = (orderId, payload) => {
    attempts += 1;
    const withdrawal = withdrawalModelForPayload(payload);
    const updated = markWithdrawn(WITHDRAW_DETAIL, withdrawal);
    putOrderDetail(updated);
    return okJson(updated, 200);
  };
  const { detailDialog, withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog);
  const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
  const detailBefore = callsFor(detailPath).length;
  const listBefore = listCalls().length;
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(attempts).toBe(1);
  expect(postCalls).toHaveLength(1);
  await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
  await waitFor(() => expect(listCalls().length).toBe(listBefore + 1));
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-withdrawal-history'))
    .toBeInTheDocument();
  expect(within(detailDialog).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();
});

test('F213 409 WITHDRAWAL_LOCATION_REQUIRED：刷新详情并标记缺目标对象、保留输入、补填后用新 key 重试', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const payloads = [];
  let attempts = 0;
  server.withdrawHandler = (orderId, payload) => {
    payloads.push(payload);
    attempts += 1;
    if (attempts === 1) {
      return errorJson({
        error: 'prewarehouse_outbound_conflict',
        message: '服务端原文：缺少目标库位',
        reason: 'WITHDRAWAL_LOCATION_REQUIRED',
        object_ids: [WITHDRAW_OBJ_EXTRA],
      }, 409);
    }
    const withdrawal = withdrawalModelForPayload(payload);
    const updated = markWithdrawn(WITHDRAW_DETAIL_WITH_EXTRA, withdrawal);
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  const { withdrawDialog } = await openWithdrawDialog();
  fireEvent.change(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET), {
    target: { value: 'LOC-A-BACK' },
  });
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog);
  putOrderDetail(WITHDRAW_DETAIL_WITH_EXTRA);
  const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
  const detailBefore = callsFor(detailPath).length;
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  const error = await within(withdrawDialog).findByTestId('prewarehouse-outbound-withdraw-error');
  expect(error).toHaveTextContent('部分对象缺少唯一来源库位');
  expect(error).not.toHaveTextContent('服务端原文');
  expect(error).not.toHaveTextContent('WITHDRAWAL_LOCATION_REQUIRED');
  await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
  await waitFor(() => expect(
    within(withdrawDialog).getAllByTestId('prewarehouse-outbound-withdraw-object'),
  ).toHaveLength(4));
  await waitFor(() => expect(within(withdrawDialog).getByTestId(
    `prewarehouse-outbound-withdraw-target-error-${WITHDRAW_OBJ_EXTRA}`,
  )).toHaveTextContent('请为每个对象指定目标库位'));
  expect(within(withdrawDialog).getByTestId(
    `prewarehouse-outbound-withdraw-target-error-${WITHDRAW_OBJ_EXTRA}`,
  )).toBeInTheDocument();
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_EXTRA)).toHaveValue('');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_EXTRA))
    .toHaveAttribute('aria-invalid', 'true');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET)).toHaveValue('LOC-A-BACK');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('LOC-C-BACK');
  expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
    .toHaveValue('签收前整单撤回');
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(1);

  fireEvent.change(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_EXTRA), {
    target: { value: 'LOC-D-BACK' },
  });
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(payloads).toHaveLength(2);
  expect(payloads[0].targets).toHaveLength(3);
  expect(payloads[1].targets).toHaveLength(4);
  expect(payloads[1].targets).toContainEqual({
    object_id: WITHDRAW_OBJ_EXTRA,
    to_location: 'LOC-D-BACK',
  });
  expect(payloads[1].client_request_id).not.toBe(payloads[0].client_request_id);
});

test('F213 409 终态冲突本地文案并刷新详情/列表，不自动重发且隐藏撤回与写入口', async () => {
  const cases = [
    {
      reason: 'SIGNED_IS_FINAL',
      expected: '该出库单已签收封口，不能撤回入库；已刷新最新状态。',
      refreshed: () => WITHDRAW_SIGNED_DETAIL,
    },
    {
      reason: 'ALREADY_WITHDRAWN',
      expected: '该出库单已撤回入库；已刷新最新状态。',
      refreshed: () => withdrawnDetail(),
    },
    {
      reason: 'NOTHING_TO_WITHDRAW',
      expected: '该出库单没有可撤回的出库量；已刷新最新状态。',
      refreshed: () => WITHDRAW_EMPTY_DETAIL,
    },
    {
      reason: 'ORDER_WITHDRAWN',
      expected: '该出库单已撤回入库，不能继续操作；已刷新最新状态。',
      refreshed: () => withdrawnDetail(),
    },
  ];
  for (const item of cases) {
    cleanup();
    resetServer();
    putOrderDetail(WITHDRAW_DETAIL);
    server.withdrawHandler = () => {
      putOrderDetail(item.refreshed());
      return errorJson({
        error: 'prewarehouse_outbound_conflict',
        message: '服务端原文不应显示',
        reason: item.reason,
      }, 409);
    };
    const { detailDialog, withdrawDialog } = await openWithdrawDialog();
    fillWithdrawTargets(withdrawDialog);
    fillWithdrawReason(withdrawDialog);
    const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
    const detailBefore = callsFor(detailPath).length;
    const listBefore = listCalls().length;
    fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
    const error = await within(withdrawDialog).findByTestId(
      'prewarehouse-outbound-withdraw-error',
    );
    await waitFor(() => expect(error).toHaveTextContent(item.expected));
    expect(error).not.toHaveTextContent('服务端原文');
    expect(error).not.toHaveTextContent(item.reason);
    await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
    await waitFor(() => expect(listCalls().length).toBe(listBefore + 1));
    await waitFor(() => expect(
      within(withdrawDialog).queryByTestId('prewarehouse-outbound-withdraw-submit'),
    ).toBeNull());
    await waitFor(() => expect(
      within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-stale'),
    ).toHaveTextContent('订单状态已更新'));
    expect(within(detailDialog).queryByTestId('prewarehouse-outbound-withdraw-open')).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(postCalls).toHaveLength(1);
  }
});

test('F213 409 IDEMPOTENCY_KEY_REUSED 保留输入与浮窗，重新发起使用新 key', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const payloads = [];
  server.withdrawHandler = (orderId, payload) => {
    payloads.push(payload);
    if (payloads.length === 1) {
      return errorJson({
        error: 'prewarehouse_outbound_conflict',
        message: '服务端原文：请求冲突',
        reason: 'IDEMPOTENCY_KEY_REUSED',
      }, 409);
    }
    const withdrawal = withdrawalModelForPayload(payload);
    const updated = markWithdrawn(WITHDRAW_DETAIL, withdrawal);
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  const { withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  const error = await within(withdrawDialog).findByTestId(
    'prewarehouse-outbound-withdraw-error',
  );
  expect(error).toHaveTextContent('请求编号与已有撤回记录冲突');
  expect(error).not.toHaveTextContent('服务端原文');
  expect(error).not.toHaveTextContent('IDEMPOTENCY_KEY_REUSED');
  expect(payloads).toHaveLength(1);
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('LOC-C-BACK');
  expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
    .toHaveValue('  签收前整单撤回  ');
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(1);
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(payloads[1].client_request_id).not.toBe(payloads[0].client_request_id);
  expect(payloads[1].reason).toBe('签收前整单撤回');
  expect(payloads[1].targets).toEqual(payloads[0].targets);
});

test('F213 422 按 field 显示本地文案、未知字段通用文案，不回显服务端原文且保留输入', async () => {
  const cases = [
    {
      field: 'reason',
      expected: '撤回原因不合法，请重新填写。',
    },
    {
      field: 'targets',
      expected: '目标库位请求不合法，请核对后重试。',
    },
    {
      field: 'targets[0].to_location',
      expected: '目标库位不合法，请填写 1–255 个字符且不含空字符的库位。',
      errorObject: WITHDRAW_OBJ_PALLET,
    },
    {
      field: 'targets[1].to_location',
      expected: '目标库位不合法，请填写 1–255 个字符且不含空字符的库位。',
      errorObject: WITHDRAW_OBJ_DRAWING,
    },
    {
      field: 'targets[1].object_id',
      expected: '待撤回对象已变化，请关闭后重新发起撤回。',
    },
    {
      field: 'client_request_id',
      expected: '撤回请求标识不合法，请重新发起撤回。',
    },
    {
      field: 'unknown_field',
      expected: '撤回请求有误，请核对输入后重试。',
    },
  ];
  for (const item of cases) {
    cleanup();
    resetServer();
    putOrderDetail(WITHDRAW_DETAIL);
    server.withdrawHandler = () => errorJson({
      error: 'prewarehouse_outbound_invalid',
      message: '服务端原文：字段不合法',
      field: item.field,
    }, 422);
    const { withdrawDialog } = await openWithdrawDialog();
    fillWithdrawTargets(withdrawDialog);
    fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');
    fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
    const error = await within(withdrawDialog).findByTestId(
      'prewarehouse-outbound-withdraw-error',
    );
    await waitFor(() => expect(error).toHaveTextContent(item.expected));
    expect(error).not.toHaveTextContent('服务端原文');
    expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET)).toHaveValue('LOC-A-01');
    expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
    expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('LOC-C-BACK');
    expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
      .toHaveValue('  签收前整单撤回  ');
    if (item.errorObject) {
      expect(within(withdrawDialog).getByTestId(
        `prewarehouse-outbound-withdraw-target-error-${item.errorObject}`,
      )).toHaveTextContent(item.expected);
    }
    await waitFor(() => expect(
      within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'),
    ).toBeEnabled());
    await act(async () => {
      await Promise.resolve();
    });
    expect(postCalls).toHaveLength(1);
  }
});

test('F213 401/403 本地权限提示并禁用详情写入口，不自动重发', async () => {
  const cases = [
    [401, '登录状态已失效，当前账号无权撤回该出库单；撤回入口已禁用。'],
    [403, '当前账号无权撤回该出库单；撤回入口已禁用。'],
  ];
  for (const [status, expected] of cases) {
    cleanup();
    resetServer();
    putOrderDetail(WITHDRAW_DETAIL);
    server.withdrawHandler = () => errorJson({
      error: 'forbidden',
      message: '服务端原文不应显示',
    }, status);
    const { detailDialog, withdrawDialog } = await openWithdrawDialog();
    fillWithdrawTargets(withdrawDialog);
    fillWithdrawReason(withdrawDialog);
    fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
    const error = await within(withdrawDialog).findByTestId(
      'prewarehouse-outbound-withdraw-error',
    );
    await waitFor(() => expect(error).toHaveTextContent(expected));
    expect(error).not.toHaveTextContent('服务端原文');
    await waitFor(() => expect(
      within(withdrawDialog).queryByTestId('prewarehouse-outbound-withdraw-submit'),
    ).toBeNull());
    await waitFor(() => expect(
      within(detailDialog).queryByTestId('prewarehouse-outbound-withdraw-open'),
    ).toBeNull());
    expect(within(detailDialog).queryByTestId('prewarehouse-outbound-load-open')).toBeNull();
    await act(async () => {
      await Promise.resolve();
    });
    expect(postCalls).toHaveLength(1);
    expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toBeDisabled();
  }
});

test('F213 404 提示并刷新列表，保留浮窗且不再可提交', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  server.withdrawHandler = () => {
    delete server.details[ORDER_PARTIAL_ID];
    server.orders = server.orders.filter((order) => order.order_id !== ORDER_PARTIAL_ID);
    return errorJson({
      error: 'prewarehouse_outbound_not_found',
      message: '服务端原文：订单不存在',
    }, 404);
  };
  const { withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog);
  const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
  const detailBefore = callsFor(detailPath).length;
  const listBefore = listCalls().length;
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  const error = await within(withdrawDialog).findByTestId(
    'prewarehouse-outbound-withdraw-error',
  );
  await waitFor(() => expect(error).toHaveTextContent(
    '出库单不存在或已不可查看 → 已刷新列表，请检查后重试。',
  ));
  expect(error).not.toHaveTextContent('服务端原文');
  await waitFor(() => expect(listCalls().length).toBe(listBefore + 1));
  await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
  await waitFor(() => expect(
    within(withdrawDialog).queryByTestId('prewarehouse-outbound-withdraw-submit'),
  ).toBeNull());
  await waitFor(() => expect(
    within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-stale'),
  ).toBeInTheDocument());
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
    .toHaveValue('签收前整单撤回');
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(1);
});

test('F213 网络异常保留输入与同 key；重试同 payload 复用 key 后成功', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const payloads = [];
  server.withdrawHandler = (orderId, payload) => {
    payloads.push(payload);
    if (payloads.length === 1) return Promise.reject(new Error('network down'));
    const withdrawal = withdrawalModelForPayload(payload);
    const updated = markWithdrawn(WITHDRAW_DETAIL, withdrawal);
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  const { withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog, '  签收前整单撤回  ');
  const detailPath = `${ORDERS_PATH}/${ORDER_PARTIAL_ID}`;
  const detailBefore = callsFor(detailPath).length;
  const listBefore = listCalls().length;
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  const error = await within(withdrawDialog).findByTestId(
    'prewarehouse-outbound-withdraw-error',
  );
  await waitFor(() => expect(error).toHaveTextContent(
    '网络异常，撤回结果未知 → 已重新获取详情与列表，请确认后重试。',
  ));
  expect(error).not.toHaveTextContent('network down');
  await waitFor(() => expect(callsFor(detailPath).length).toBe(detailBefore + 1));
  await waitFor(() => expect(listCalls().length).toBe(listBefore + 1));
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_PALLET)).toHaveValue('LOC-A-01');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_MANUAL)).toHaveValue('LOC-C-BACK');
  expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
    .toHaveValue('  签收前整单撤回  ');
  await waitFor(() => expect(
    within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'),
  ).toBeEnabled());
  expect(payloads).toHaveLength(1);
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(2);
  expect(payloads).toHaveLength(2);
  expect(payloads[1].client_request_id).toBe(payloads[0].client_request_id);
  expect(payloads[1].reason).toBe(payloads[0].reason);
  expect(payloads[1].targets).toEqual(payloads[0].targets);
});

test('F213 500 保留输入；同 payload 重试沿用 key，修改原因后重新生成 key', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const payloads = [];
  server.withdrawHandler = (orderId, payload) => {
    payloads.push(payload);
    if (payloads.length <= 2) {
      return errorJson({
        error: 'temporary_failure',
        message: '服务端原文：内部错误',
      }, 500);
    }
    const withdrawal = withdrawalModelForPayload(payload);
    const updated = markWithdrawn(WITHDRAW_DETAIL, withdrawal);
    putOrderDetail(updated);
    return okJson(updated, 201);
  };
  const { withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog);
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  const error = await within(withdrawDialog).findByTestId(
    'prewarehouse-outbound-withdraw-error',
  );
  await waitFor(() => expect(error).toHaveTextContent('撤回入库失败，请稍后重试。'));
  expect(error).not.toHaveTextContent('服务端原文');
  expect(withdrawTargetInput(withdrawDialog, WITHDRAW_OBJ_DRAWING)).toHaveValue('LOC-B-BACK');
  expect(within(withdrawDialog).getByLabelText('撤回原因（必填）'))
    .toHaveValue('签收前整单撤回');
  await waitFor(() => expect(
    within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'),
  ).toBeEnabled());
  expect(payloads).toHaveLength(1);

  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(payloads).toHaveLength(2));
  await waitFor(() => expect(
    within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-error'),
  ).toHaveTextContent('撤回入库失败，请稍后重试。'));
  await waitFor(() => expect(
    within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'),
  ).toBeEnabled());
  expect(payloads[1].client_request_id).toBe(payloads[0].client_request_id);
  expect(payloads[1].reason).toBe(payloads[0].reason);
  expect(payloads[1].targets).toEqual(payloads[0].targets);

  fillWithdrawReason(withdrawDialog, '签收前整单撤回（修改）');
  fireEvent.click(within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(payloads).toHaveLength(3);
  expect(payloads[2].client_request_id).not.toBe(payloads[0].client_request_id);
  expect(payloads[2].reason).toBe('签收前整单撤回（修改）');
  expect(payloads[2].targets).toEqual(payloads[0].targets);
  await act(async () => {
    await Promise.resolve();
  });
  expect(postCalls).toHaveLength(3);
});

test('F213 取消不发请求；切单后迟到撤回响应不污染新详情、不弹浮窗、不额外刷新', async () => {
  putOrderDetail(WITHDRAW_DETAIL);
  const gate = deferred();
  let attempts = 0;
  server.withdrawHandler = () => {
    attempts += 1;
    return gate.promise.then(() => {
      const updated = withdrawnDetail();
      putOrderDetail(updated);
      return okJson(updated, 201);
    });
  };
  const { detailDialog, withdrawDialog } = await openWithdrawDialog();
  fillWithdrawTargets(withdrawDialog);
  fillWithdrawReason(withdrawDialog);
  fireEvent.click(within(withdrawDialog).getByRole('button', { name: '取消', exact: true }));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  expect(postCalls).toHaveLength(0);
  expect(attempts).toBe(0);
  expect(within(detailDialog).getByTestId('prewarehouse-outbound-withdraw-open'))
    .toBeInTheDocument();

  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-withdraw-open'));
  const reopened = await screen.findByRole('dialog', { name: '撤回入库' });
  expect(withdrawTargetInput(reopened, WITHDRAW_OBJ_DRAWING)).toHaveValue('');
  expect(within(reopened).getByLabelText('撤回原因（必填）')).toHaveValue('');
  fillWithdrawTargets(reopened);
  fillWithdrawReason(reopened);
  fireEvent.click(within(reopened).getByTestId('prewarehouse-outbound-withdraw-submit'));
  await waitFor(() => expect(postCalls).toHaveLength(1));
  expect(attempts).toBe(1);

  fireEvent.click(within(rowFor(ORDER_COMPLETED_ID)).getByRole('button', { name: '查看详情' }));
  await waitFor(() => expect(
    screen.queryByRole('dialog', { name: '撤回入库' }),
  ).toBeNull());
  const currentDialog = await screen.findByRole('dialog');
  await waitFor(() => expect(detailField(
    within(currentDialog).getByTestId('prewarehouse-outbound-detail-summary'),
    '出库单号',
  )).toHaveTextContent(ORDER_COMPLETED_ID));
  const listBefore = listCalls().length;
  await act(async () => {
    gate.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(listCalls().length).toBe(listBefore);
  expect(screen.queryByRole('dialog', { name: '撤回入库' })).toBeNull();
  expect(within(currentDialog).queryByTestId('prewarehouse-outbound-withdrawal-history'))
    .toBeNull();
  expect(within(currentDialog).getByText('出库单概况')).toBeInTheDocument();
  expect(postCalls).toHaveLength(1);
});

test('F213 英文界面同步撤回入口、浮窗摘要、错误与只读历史文案', async () => {
  await i18n.changeLanguage('en');
  putOrderDetail(WITHDRAW_DETAIL);
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: 'View details' }));
  const detailDialog = await screen.findByRole('dialog');
  await within(detailDialog).findByText('Outbound order summary');
  fireEvent.click(within(detailDialog).getByTestId('prewarehouse-outbound-withdraw-open'));
  const withdrawDialog = await screen.findByRole('dialog', { name: 'Withdraw to stock' });
  const note = within(withdrawDialog).getByTestId('prewarehouse-outbound-withdraw-note');
  expect(note).toHaveTextContent('The entire confirmed outbound quantity is withdrawn');
  expect(note).toHaveTextContent('you cannot choose partial quantities, specifications, or pallets');
  expect(within(withdrawDialog).getAllByTestId('prewarehouse-outbound-withdraw-object'))
    .toHaveLength(3);
  const targetInputs = within(withdrawDialog).getAllByLabelText('Target location (required)');
  expect(targetInputs).toHaveLength(3);
  expect(targetInputs[0]).toHaveValue('LOC-A-01');
  expect(targetInputs[1]).toHaveValue('');
  expect(targetInputs[2]).toHaveValue('');
  expect(within(withdrawDialog).getByText(
    'Prefilled from the single source-location snapshot; you may change it.',
  )).toBeInTheDocument();
  expect(within(withdrawDialog).getAllByText(
    'The source location is missing or not unique; enter a target location.',
  )).toHaveLength(2);
  fireEvent.change(targetInputs[1], { target: { value: 'LOC-B-BACK' } });
  fireEvent.change(targetInputs[2], { target: { value: 'LOC-C-BACK' } });
  fireEvent.change(within(withdrawDialog).getByLabelText('Withdrawal reason (required)'), {
    target: { value: 'Before sign-off' },
  });
  server.withdrawHandler = () => {
    putOrderDetail(WITHDRAW_SIGNED_DETAIL);
    return errorJson({
      error: 'prewarehouse_outbound_conflict',
      message: 'server original should not appear',
      reason: 'SIGNED_IS_FINAL',
    }, 409);
  };
  fireEvent.click(within(withdrawDialog).getByRole('button', {
    name: 'Confirm whole-order withdrawal',
  }));
  const error = await within(withdrawDialog).findByTestId(
    'prewarehouse-outbound-withdraw-error',
  );
  await waitFor(() => expect(error).toHaveTextContent(
    'This outbound order has been signed off and sealed. It cannot be withdrawn to stock; the latest state has been refreshed.',
  ));
  expect(error).not.toHaveTextContent('server original');
  expect(error).not.toHaveTextContent('SIGNED_IS_FINAL');
  await waitFor(() => expect(within(withdrawDialog).queryByRole('button', {
    name: 'Confirm whole-order withdrawal',
  })).toBeNull());

  cleanup();
  resetServer();
  putOrderDetail(withdrawnDetail());
  render(routerTree());
  await screen.findByText('SRC-PARTIAL');
  expect(within(rowFor(ORDER_PARTIAL_ID)).getByTestId(
    'prewarehouse-outbound-withdrawn-list-badge',
  )).toHaveTextContent('Withdrawn to stock');
  fireEvent.click(within(rowFor(ORDER_PARTIAL_ID)).getByRole('button', { name: 'View details' }));
  const withdrawnDialog = await screen.findByRole('dialog');
  await within(withdrawnDialog).findByText('Outbound order summary');
  const history = within(withdrawnDialog).getByTestId(
    'prewarehouse-outbound-withdrawal-history',
  );
  expect(within(history).getByRole('heading', { name: 'Withdraw to stock' }))
    .toBeInTheDocument();
  const summary = within(history).getByTestId('prewarehouse-outbound-withdrawal-summary');
  expect(detailField(summary, 'Withdrawn at')).toHaveTextContent('2026-12-29 09:00');
  expect(detailField(summary, 'Operator')).toHaveTextContent('manager1');
  expect(detailField(summary, 'Withdrawal reason')).toHaveTextContent('签收前整单撤回');
  expect(within(history).getByText('Withdrawal details (4)')).toBeInTheDocument();
  expect(within(history).getByText('Released daily needs (1)')).toBeInTheDocument();
  expect(within(history).getAllByTestId('prewarehouse-outbound-withdrawal-item'))
    .toHaveLength(4);
});
