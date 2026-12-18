const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { formatQuantity } = require('../utils/quantity');
const {
  installMemoryStorage,
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const session = { user: { username: 'operator', role: 'OUTBOUND' }, warehouseId: 1 };

function setupSession() {
  installMock('utils/session.js', { requireSession: () => session });
}

function setupWx(extra = {}) {
  const toasts = [];
  const modals = [];
  const wx = {
    showToast: (options) => toasts.push(options),
    showModal: (options) => {
      modals.push(options);
      if (options.success) options.success({ confirm: true, cancel: false });
    },
    navigateBack: () => {},
    stopPullDownRefresh: () => {},
    pageScrollTo: () => {},
    ...extra,
  };
  installMemoryStorage(wx);
  global.wx = wx;
  return { toasts, modals };
}

function setupRequest(handler) {
  const calls = [];
  installMock('utils/request.js', {
    request: async (options) => {
      calls.push(options);
      return handler(options, calls);
    },
    upload: async () => ({}),
  });
  return calls;
}

test('formatQuantity drops only meaningless trailing zeros', () => {
  assert.equal(formatQuantity('12.000'), '12');
  assert.equal(formatQuantity('5.500'), '5.5');
  assert.equal(formatQuantity('12.050'), '12.05');
  assert.equal(formatQuantity('0.000'), '0');
  assert.equal(formatQuantity('-0.000'), '0');
  assert.equal(formatQuantity('-2.000'), '-2');
  assert.equal(formatQuantity(7), '7');
  assert.equal(formatQuantity('00012.000'), '12');
  assert.equal(formatQuantity('ABC-01'), 'ABC-01');
  assert.equal(formatQuantity('未配置'), '未配置');
  assert.equal(formatQuantity(null), '—');
  assert.equal(formatQuantity(undefined), '—');
  assert.equal(formatQuantity(NaN), '—');
  assert.equal(formatQuantity(Infinity), '—');
  assert.equal(formatQuantity(''), '—');
  assert.equal(formatQuantity('', ''), '');
});

test('ticket task cards format planned, received, remaining and shortage quantities', async () => {
  setupSession();
  setupRequest(async () => ({
    manifest: { manifest_id: 'manifest-1', manifest_no: 'IN-1' },
    tickets: [{
      ticket_id: 'ticket-1',
      ticket_no: 'T-1',
      item_name: '船用支架',
      status: 'PARTIAL',
      declared_quantity: '12.000',
      received_quantity: '5.000',
      short_quantity: '2.000',
      shortage_status: 'PENDING_REPORT',
      expected_pallet_count: 2,
      pallet_count: 1,
    }],
  }));
  setupWx();
  const page = instantiate(loadPage('pages/receive-tasks/index.js'));
  page.data.session = session;
  page.data.manifestId = 'manifest-1';
  page.draftScope = 'receipt:operator:1';

  await page.openManifest('manifest-1');

  const ticket = page.data.selectedManifest.tickets[0];
  assert.equal(ticket.declared_quantity_text, '12');
  assert.equal(ticket.received_quantity_text, '5');
  assert.equal(ticket.remaining_quantity_text, '7');
  assert.equal(ticket.shortage_quantity_text, '2');
});

test('the receiving workbench formats planned and received quantities and its success text', async () => {
  setupSession();
  setupRequest(async () => ({
    manifest: { manifest_id: 'manifest-1', manifest_no: 'IN-1' },
    tickets: [{
      ticket_id: 'ticket-1',
      ticket_no: 'T-1',
      item_name: '船用支架',
      status: 'PARTIAL',
      declared_quantity: '12.000',
      received_quantity: '5.000',
      expected_pallet_count: 2,
      pallet_count: 1,
    }],
  }));
  setupWx();
  const page = instantiate(loadPage('pages/receive-work/index.js'));
  page.data.session = session;
  page.data.manifestId = 'manifest-1';
  page.data.ticketId = 'ticket-1';
  page.draftScope = 'receipt:operator:1';

  await page.loadTicket('manifest-1', 'ticket-1');

  assert.equal(page.data.selectedTicket.declared_quantity_text, '12');
  assert.equal(page.data.selectedTicket.received_quantity_text, '5');
  assert.equal(page.data.remainingQuantityText, '7');
  assert.equal(page.data.quantity, '7');
  assert.equal(
    page.successText({
      ticket: { item_name: '船用支架', received_quantity: '12.000' },
      receipt: { location_path_snapshot: 'A 区 / A1' },
    }),
    '船用支架\n实收 12 件\n区域 A 区 / A1',
  );
  assert.equal(
    page.successText({
      ticket: { item_name: '船用支架', received_quantity: '5.000' },
      receipt: { received_quantity: '5.000' },
      splits: [{ quantity: '3.000' }, { quantity: '4.000' }],
    }),
    '船用支架\n本次共收 12 件，其中拆到别处 7 件（2 个库位）\n区域 ',
  );
});

test('outbound list and order detail format piece quantities and progress', async () => {
  setupSession();
  setupRequest(async (options) => {
    if (options.path.includes('/orders/order-1')) {
      return {
        order: {
          outbound_order_id: 'order-1',
          outbound_order_no: 'OUT-1',
          status: 'PENDING',
        },
        summary: {},
        tasks: [{
          task_id: 'task-1',
          task_no: 'TASK-1',
          status: 'PENDING',
          planned_quantity: '12.000',
          expected_tag_suffixes: ['1-1'],
          pallets: [],
        }],
        handovers: [],
      };
    }
    return {
      orders: [{
        outbound_order_id: 'order-1',
        outbound_order_no: 'OUT-1',
        status: 'OUTBOUND',
        pending_task_count: 0,
        total_fulfilled_quantity: '5.000',
        total_required_quantity: '12.000',
      }],
    };
  });
  setupWx();
  const page = instantiate(loadPage('pages/outbound/index.js'));
  page.data.session = session;
  page.data.warehouseId = 1;

  await page.loadOrders();
  assert.equal(page.data.orders[0].progress_text, '5 / 12');
  assert.doesNotMatch(page.data.orders[0].progress_text, /\.000/);

  await page.openOrder('order-1');
  assert.equal(page.data.selectedOrder.tasks[0].planned_quantity_text, '12');
});

test('outbound task formats its planned quantity and deduction confirmation', async () => {
  setupSession();
  const calls = setupRequest(async (options) => {
    if (options.path.endsWith('/confirm')) {
      return {
        confirmation: { quantity: '12.000', location_path_snapshot: 'A 区 / A1' },
        order: { status: 'OUTBOUND' },
      };
    }
    return {
      order: {
        outbound_order_id: 'order-1',
        outbound_order_no: 'OUT-1',
        status: 'PENDING',
      },
      tasks: [{
        task_id: 'task-1',
        task_no: 'TASK-1',
        status: 'PENDING',
        planned_quantity: '12.000',
        expected_tag_suffixes: ['1-1'],
        expected_pallet_count: 1,
      }],
    };
  });
  const { modals } = setupWx();
  const page = instantiate(loadPage('pages/outbound/task.js'));
  page.data.session = session;
  page.data.taskId = 'task-1';
  page.data.orderId = 'order-1';
  page.draftScope = 'outbound:operator:task-1';

  await page.loadTask();
  assert.equal(page.data.task.planned_quantity_text, '12');

  page.data.scans = [{
    suffix: '1-1',
    recognition: { recognition_id: 'recognition-1' },
    photo: { photo_id: 'photo-1' },
  }];
  page.data.exceptions = [];
  await page.confirmOutbound();

  assert.equal(calls.filter((item) => item.path.endsWith('/confirm')).length, 1);
  const modal = modals.find((item) => item.title === '整票出库完成');
  assert.ok(modal);
  assert.match(modal.content, /扣减 12 件/);
  assert.doesNotMatch(modal.content, /\.000/);
});

test('page templates bind the formatted quantity fields instead of raw decimal strings', () => {
  const root = path.resolve(__dirname, '..', 'pages');
  const templates = {
    'receive-tasks/index.wxml': [
      'item.declared_quantity_text',
      'item.received_quantity_text',
    ],
    'receive-work/index.wxml': [
      'selectedTicket.declared_quantity_text',
      'selectedTicket.received_quantity_text',
    ],
    'outbound/index.wxml': ['item.planned_quantity_text'],
    'outbound/task.wxml': ['task.planned_quantity_text'],
  };
  Object.entries(templates).forEach(([file, bindings]) => {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    bindings.forEach((binding) => {
      assert.ok(source.includes(`{{${binding}}}`), `${file} should bind ${binding}`);
    });
    assert.doesNotMatch(
      source,
      /\{\{(?:item|task|selectedTicket)\.(?:declared_quantity|received_quantity|planned_quantity)\}\}/,
      `${file} should not bind raw quantity fields`,
    );
  });
});
