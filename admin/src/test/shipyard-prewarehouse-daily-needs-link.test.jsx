import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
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

vi.mock('../auth.jsx', () => ({
  useAuth: () => ({ user: { role: 'ADMIN' } }),
}));

vi.mock('../warehouse.jsx', () => ({
  useWarehouse: () => ({
    warehouseId: 1,
    warehouse: { warehouse_id: 1, warehouse_name: '甲仓' },
    warehouses: [{ warehouse_id: 1, warehouse_name: '甲仓' }],
  }),
}));

import i18n from '../i18n/index.js';
import { api } from '../api.js';
import ShipyardPrewarehouseDailyNeeds from '../pages/ShipyardPrewarehouseDailyNeeds.jsx';

const PAGE = '/shipyard-prewarehouse/daily-needs';
const DAILY = '/shipyard/prewarehouse/daily-needs';
const SIGNED_AT = '2026-12-28T12:30:00+08:00';
const MANUAL_COMPLETED_AT = '2026-12-28 10:00';

let server;
let listCalls;

function jsonResponse(payload, status = 200) {
  const body = payload === undefined ? null : JSON.parse(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  };
}

function makeNeed(id, overrides = {}) {
  return {
    id,
    warehouse_id: 1,
    version: 2,
    attempt_no: 2,
    application_status: 'APPROVED',
    ship_no: `SHIP-${id}`,
    pallet_no: `PALLET-${id}`,
    section_no: 'SEC-01',
    pallet_name: '托盘甲',
    work_order_status: '未开工',
    applicant_name: '申请人',
    department: '生产部',
    delivery_address: '一号门',
    contact_name: '联系人',
    contact_phone: '13800000000',
    demand_window_text: '明日 08:00-10:00',
    arrival_status: '未到',
    confirmation_status: '未确认',
    confirmed_by: null,
    completed_at: MANUAL_COMPLETED_AT,
    submitted_by: 'outbound1',
    submitted_at: '2026-12-27T10:00:00+08:00',
    decided_by: 'manager1',
    decided_at: '2026-12-27T10:05:00+08:00',
    decision_note: null,
    rejection_reason: null,
    created_by: 'tester',
    updated_by: 'tester',
    created_at: '2026-12-27T09:00:00+08:00',
    updated_at: '2026-12-27T10:05:00+08:00',
    outbound_order_id: null,
    outbound_order_status: null,
    outbound_logistics_status: null,
    outbound_signed_at: null,
    ...overrides,
  };
}

function resetServer(needs = []) {
  server = { needs, detail: null };
  listCalls = [];
  api.get.mockImplementation((path) => {
    const url = new URL(path, 'http://localhost');
    if (url.pathname === DAILY) {
      listCalls.push({ path, params: url.searchParams });
      return Promise.resolve(jsonResponse({
        items: server.needs,
        total: server.needs.length,
      }));
    }
    if (server.detail && url.pathname === `${DAILY}/${server.detail.id}/history`) {
      return Promise.resolve(jsonResponse({ items: [], total: 0 }));
    }
    if (server.detail && url.pathname === `${DAILY}/${server.detail.id}`) {
      return Promise.resolve(jsonResponse(server.detail));
    }
    throw new Error(`Unexpected api.get call: ${path}`);
  });
}

function formatLocalDateTime(value) {
  const parsed = new Date(value);
  const pad = (number) => String(number).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} `
    + `${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

async function openDetail(need) {
  server.detail = need;
  fireEvent.click(screen.getByTestId(`daily-need-view-${need.id}`));
  await waitFor(() => expect(screen.queryByTestId('daily-need-outbound-link')).not.toBeNull());
  return screen.getByTestId('daily-need-outbound-link');
}

beforeEach(async () => {
  vi.clearAllMocks();
  window.localStorage.clear();
  resetServer([]);
  await i18n.changeLanguage('zh-CN');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('F200 日需列表行只读显示联动：未关联不提示，已关联未签收显示物流状态，已签收显示已签收且旧响应不崩', async () => {
  const unlinked = makeNeed('need-unlinked');
  const linkedUnsigned = makeNeed('need-unsigned', {
    outbound_order_id: 'order-unsigned',
    outbound_order_status: 'PARTIAL',
    outbound_logistics_status: 'LOADED',
    outbound_signed_at: null,
  });
  const linkedSigned = makeNeed('need-signed', {
    outbound_order_id: 'order-signed',
    outbound_order_status: 'COMPLETED',
    outbound_logistics_status: 'SIGNED',
    outbound_signed_at: SIGNED_AT,
  });
  const old = makeNeed('need-old');
  delete old.outbound_order_id;
  delete old.outbound_order_status;
  delete old.outbound_logistics_status;
  delete old.outbound_signed_at;
  resetServer([unlinked, linkedUnsigned, linkedSigned, old]);

  render(
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
  const unsignedRow = await screen.findByTestId('daily-need-row-need-unsigned');
  expect(screen.queryByTestId('daily-need-outbound-link-need-unlinked')).toBeNull();
  expect(screen.queryByTestId('daily-need-outbound-link-need-old')).toBeNull();
  expect(screen.getByTestId('daily-need-outbound-link-need-unsigned'))
    .toHaveTextContent('已关联出库 · 已装车');
  expect(screen.getByTestId('daily-need-outbound-link-need-signed'))
    .toHaveTextContent('已关联出库 · 已签收');
  expect(unsignedRow).toHaveTextContent('SHIP-need-unsigned');
  expect(screen.getByTestId('daily-need-row-need-unlinked')).not.toHaveTextContent('已关联出库');
  expect(screen.getByTestId('daily-need-row-need-old')).not.toHaveTextContent('undefined');
  expect(listCalls).toHaveLength(1);
  expect(urlParts(listCalls[0].path).searchParams.get('warehouse_id')).toBe('1');
  expect(urlParts(listCalls[0].path).searchParams.get('limit')).toBe('20');
  expect(api.post).not.toHaveBeenCalled();
});

function urlParts(path) {
  return new URL(path, 'http://localhost');
}

test('F200 日需详情出库联动：未关联显示未关联出库单，未签收不造时间，签收显示出库签收时间且不覆盖手工完成时间', async () => {
  const unlinked = makeNeed('need-unlinked');
  resetServer([unlinked]);
  render(
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
  await screen.findByTestId('daily-need-row-need-unlinked');
  let link = await openDetail(unlinked);
  expect(screen.getByText('出库联动')).toBeInTheDocument();
  expect(within(link).getByTestId('daily-need-outbound-order-id')).toHaveTextContent('未关联出库单');
  expect(within(link).getByTestId('daily-need-outbound-order-status')).toHaveTextContent('—');
  expect(within(link).getByTestId('daily-need-outbound-logistics-status')).toHaveTextContent('—');
  expect(within(link).queryByTestId('daily-need-outbound-signed-at')).toBeNull();
  expect(link).not.toHaveTextContent('出库签收时间');
  const unlinkedContent = screen.getByTestId('detail-content');
  expect(unlinkedContent).toHaveTextContent(MANUAL_COMPLETED_AT);
  expect(unlinkedContent).toHaveTextContent('手工填写');
  cleanup();

  const unsigned = makeNeed('need-unsigned', {
    outbound_order_id: '11111111-1111-4111-8111-111111111111',
    outbound_order_status: 'PARTIAL',
    outbound_logistics_status: 'LOADED',
    outbound_signed_at: null,
  });
  resetServer([unsigned]);
  render(
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
  await screen.findByTestId('daily-need-row-need-unsigned');
  link = await openDetail(unsigned);
  expect(link).toHaveTextContent('11111111-1111-4111-8111-111111111111');
  expect(within(link).getByTestId('daily-need-outbound-order-status')).toHaveTextContent('部分出库');
  expect(within(link).getByTestId('daily-need-outbound-logistics-status')).toHaveTextContent('已装车');
  expect(within(link).queryByTestId('daily-need-outbound-signed-at')).toBeNull();
  expect(link).not.toHaveTextContent('出库签收时间');
  const unsignedContent = screen.getByTestId('detail-content');
  expect(unsignedContent).toHaveTextContent(MANUAL_COMPLETED_AT);
  expect(unsignedContent).toHaveTextContent('手工填写');
  cleanup();

  const signed = makeNeed('need-signed', {
    ship_no: '<img src=x onerror=alert(1)>',
    pallet_no: 'PALLET-SIGNED',
    outbound_order_id: '22222222-2222-4222-8222-222222222222',
    outbound_order_status: 'COMPLETED',
    outbound_logistics_status: 'SIGNED',
    outbound_signed_at: SIGNED_AT,
  });
  resetServer([signed]);
  render(
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
  await screen.findByTestId('daily-need-row-need-signed');
  link = await openDetail(signed);
  expect(link).toHaveTextContent('22222222-2222-4222-8222-222222222222');
  expect(within(link).getByTestId('daily-need-outbound-order-status')).toHaveTextContent('已出库');
  expect(within(link).getByTestId('daily-need-outbound-logistics-status')).toHaveTextContent('已签收');
  const signedAt = within(link).getByTestId('daily-need-outbound-signed-at');
  expect(link).toHaveTextContent('出库签收时间');
  expect(signedAt).toHaveTextContent(formatLocalDateTime(SIGNED_AT));
  const signedContent = screen.getByTestId('detail-content');
  expect(signedContent).toHaveTextContent(MANUAL_COMPLETED_AT);
  expect(signedContent).toHaveTextContent('手工填写');
  expect(signedContent).toHaveTextContent('<img src=x onerror=alert(1)>');
  expect(signedContent.querySelector('img')).toBeNull();
  expect(signedAt).not.toHaveTextContent(MANUAL_COMPLETED_AT);
});

test('F200 英文界面：日需联动列表与详情使用英文文案', async () => {
  await i18n.changeLanguage('en');
  const signed = makeNeed('need-en', {
    outbound_order_id: '33333333-3333-4333-8333-333333333333',
    outbound_order_status: 'COMPLETED',
    outbound_logistics_status: 'SIGNED',
    outbound_signed_at: SIGNED_AT,
  });
  resetServer([signed]);
  render(
    <MemoryRouter initialEntries={[PAGE]}>
      <ShipyardPrewarehouseDailyNeeds />
    </MemoryRouter>,
  );
  await screen.findByTestId('daily-need-row-need-en');
  expect(screen.getByTestId('daily-need-outbound-link-need-en'))
    .toHaveTextContent('Linked to outbound · Signed off');
  const link = await openDetail(signed);
  expect(screen.getByText('Outbound link')).toBeInTheDocument();
  expect(within(link).getByTestId('daily-need-outbound-order-status')).toHaveTextContent('Outbound complete');
  expect(within(link).getByTestId('daily-need-outbound-logistics-status')).toHaveTextContent('Signed');
  expect(within(link).getByTestId('daily-need-outbound-signed-at')).toBeInTheDocument();
  expect(link).toHaveTextContent('Outbound sign-off time');
  expect(screen.getByTestId('detail-content')).toHaveTextContent('manually entered');
});
