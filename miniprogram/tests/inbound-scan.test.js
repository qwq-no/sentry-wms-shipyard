const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  batchView,
  decorateManifest,
  decorateManifestPayload,
  findOpenBatch,
  manifestFeature,
  scanView,
  ticketFeature,
  validateScanForm,
} = require('../utils/inbound-scan');
const {
  installMemoryStorage,
  installMock,
  instantiate,
  loadPage,
} = require('./page-harness');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setupWx(extra = {}) {
  const toasts = [];
  const navigations = [];
  const backs = [];
  global.wx = {
    showToast: (options) => toasts.push(options),
    navigateTo: (options) => navigations.push(options),
    navigateBack: (options) => backs.push(options),
    stopPullDownRefresh: () => {},
    previewImage: () => {},
    ...extra,
  };
  installMemoryStorage(global.wx);
  return { toasts, navigations, backs };
}

function setupSession(overrides = {}) {
  const session = {
    token: 'token-value',
    user: {
      username: 'receiver',
      role: 'RECEIVER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
    warehouseId: 1,
    ...overrides,
  };
  installMock('utils/session.js', {
    requireSession: () => session,
    getApiBase: () => 'http://api.test/api',
  });
  return session;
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

function setupUpload(handler) {
  const calls = [];
  installMock('utils/request.js', {
    request: async () => ({}),
    upload: async (options) => {
      calls.push(options);
      return handler(options, calls);
    },
  });
  return calls;
}

test('manifest feature titles prefer manufacturer, ship and delivery note then fall back', () => {
  const titled = manifestFeature({
    manufacturer_names: ['江南厂'],
    ship_nos: ['H-01'],
    delivery_note_nos: ['D-9'],
    manifest_no: 'IN-1',
    source_file_name: 'IN-1.xlsx',
  });
  assert.equal(titled.feature_title, '厂家 江南厂 · 船号 H-01 · 送货单 D-9');
  assert.equal(titled.feature_fallback, false);

  assert.equal(
    manifestFeature({ manifest_no: 'IN-1', source_file_name: '长文件名.xlsx' }).feature_title,
    '长文件名.xlsx',
  );
  assert.equal(
    manifestFeature({ manifest_no: 'ABCDEFGHIJKLMNOP' }).feature_title,
    '…IJKLMNOP',
  );
});

test('ticket feature titles prefer line features and keep ticket_no secondary', () => {
  const featured = ticketFeature(
    { ticket_no: 'T-1', item_name: '单元件' },
    {
      ship_no: 'H-01',
      engineering_no: 'E-2',
      production_drawing_no: 'D-3',
      material_code: 'M-4',
      item_name: '支架',
      item_spec: '80x80',
    },
  );
  assert.equal(
    featured.feature_title,
    '船号 H-01 · 工程 E-2 · 图号 D-3 · 物料 M-4 · 品名 支架 · 规格 80x80',
  );
  assert.equal(featured.feature_subtitle, 'T-1');
  assert.equal(featured.feature_fallback, false);

  const fallback = ticketFeature(
    { ticket_no: 'T-1', item_name: '支架', item_spec: '80x80' },
    {},
  );
  assert.equal(fallback.feature_title, 'T-1');
  assert.equal(fallback.feature_subtitle, '支架 · 80x80');
  assert.equal(fallback.feature_fallback, true);
});

test('scan form requires a positive integer quantity and a quality choice', () => {
  assert.match(validateScanForm({ quality_status: 'QUALIFIED' }).message, /实际件数/);
  assert.match(
    validateScanForm({ actual_quantity: '0', quality_status: 'QUALIFIED' }).message,
    /实际件数/,
  );
  assert.match(
    validateScanForm({ actual_quantity: '1.5', quality_status: 'QUALIFIED' }).message,
    /实际件数/,
  );
  assert.match(
    validateScanForm({ actual_quantity: '2', quality_status: '' }).message,
    /是否合格/,
  );
  assert.match(
    validateScanForm({
      actual_quantity: '2',
      quality_status: 'UNQUALIFIED',
      quality_reason: ' ',
    }).message,
    /不合格时必须填写原因/,
  );
  assert.match(
    validateScanForm({
      actual_quantity: '2',
      quality_status: 'QUALIFIED',
      tag_suffix: '0-1',
    }).message,
    /托盘后缀/,
  );

  const valid = validateScanForm({
    actual_quantity: '12',
    quality_status: 'UNQUALIFIED',
    quality_reason: '托盘破损',
    tag_suffix: '01-02',
    physical_bin_id: '7',
    note: '现场确认',
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.data, {
    actual_quantity: 12,
    quality_status: 'UNQUALIFIED',
    quality_reason: '托盘破损',
    quality_source: 'MANUAL',
    tag_suffix: '01-02',
    physical_bin_id: 7,
    note: '现场确认',
  });
});

test('open batch lookup reuses manifest and delivery-note batches only while OPEN', () => {
  const batches = [
    { batch_id: 'b1', source: 'MANIFEST', manifest_id: 'm1', status: 'OPEN' },
    { batch_id: 'b2', source: 'MANIFEST', manifest_id: 'm2', status: 'VOID' },
    {
      batch_id: 'b3',
      source: 'NO_TICKET',
      delivery_note_no: 'D-1',
      status: 'OPEN',
    },
  ];
  assert.equal(
    findOpenBatch(batches, { source: 'MANIFEST', manifestId: 'm1' }).batch_id,
    'b1',
  );
  assert.equal(
    findOpenBatch(batches, { source: 'MANIFEST', manifestId: 'm2' }),
    null,
  );
  assert.equal(
    findOpenBatch(batches, { source: 'NO_TICKET', deliveryNoteNo: 'D-1' }).batch_id,
    'b3',
  );
  assert.equal(
    findOpenBatch(batches, { source: 'NO_TICKET', deliveryNoteNo: 'D-2' }),
    null,
  );
});

test('scan view formats quantity and marks an OCR-failed suffix as pending', () => {
  const view = scanView({
    scan_id: 's1',
    tag_suffix: null,
    recognized: false,
    actual_quantity: '12.000',
    quality_status: 'UNQUALIFIED',
    quality_reason: '变形',
    quality_source: 'MANUAL',
    recognition_fields: { ship_no: 'H-01', item_spec: '80x80', label_quantity: '12.000' },
    recognition_error: { message: 'OCR 超时' },
    physical_location_path: 'A 区 / A1',
    photo_url: '/api/shipyard/photos/p1',
    scanned_by: 'receiver',
    scanned_at: '2026-12-18T09:30:00+08:00',
  });
  assert.equal(view.suffix_text, '待补后缀');
  assert.equal(view.suffix_pending, true);
  assert.equal(view.actual_quantity_text, '12');
  assert.equal(view.quality_label, '不合格');
  assert.equal(view.quality_class, 'chip-danger');
  assert.equal(view.quality_source_text, '人工 MANUAL');
  assert.match(view.ocr_text, /船号 H-01/);
  assert.match(view.ocr_text, /吊牌件数 12/);
  assert.doesNotMatch(view.ocr_text, /12\.000/);
  assert.equal(view.location_text, 'A 区 / A1');
  assert.equal(view.operator_text, 'receiver');
  assert.ok(view.photo_url);
});

test('batch view labels source/status and keeps the no-finalization state', () => {
  const open = batchView({
    batch_id: 'b1',
    source: 'NO_TICKET',
    status: 'OPEN',
    delivery_note_no: 'D-1',
    scan_pallet_count: 3,
  });
  assert.equal(open.title, '送货单 D-1');
  assert.equal(open.source_label, '无票批次');
  assert.equal(open.status_label, '登记中');
  assert.equal(open.scan_count_text, '3');
  assert.equal(open.can_scan, true);

  const finalized = batchView({ source: 'MANIFEST', status: 'FINALIZED', finalized: true });
  assert.equal(finalized.can_scan, false);
});

test('manifest entry page reuses an open batch and creates a new manifest batch when needed', async () => {
  setupSession();
  const calls = setupRequest(async (options) => {
    if (options.path.startsWith('/shipyard/inbound/manifests')) {
      return {
        manifests: [
          {
            manifest_id: 'm1',
            manifest_no: 'IN-1',
            source_file_name: 'IN-1.xlsx',
            manufacturer_names: ['江南厂'],
            ship_nos: ['H-01'],
            delivery_note_nos: [],
          },
          {
            manifest_id: 'm2',
            manifest_no: 'IN-2',
            source_file_name: 'IN-2.xlsx',
          },
        ],
      };
    }
    if (options.path.includes('receipt-batches?')) {
      return {
        batches: [{
          batch_id: 'b1',
          manifest_id: 'm1',
          source: 'MANIFEST',
          status: 'OPEN',
          scan_pallet_count: 2,
        }],
      };
    }
    if (options.path === '/shipyard/inbound/receipt-batches' && options.method === 'POST') {
      return { batch: { batch_id: 'b2' } };
    }
    return {};
  });
  const { navigations } = setupWx();
  const page = instantiate(loadPage('pages/inbound-scan/index.js'));
  page.data.session = {
    user: { username: 'receiver', role: 'RECEIVER' },
    warehouseId: 1,
  };
  await page.loadData();

  assert.equal(page.data.batches.length, 1);
  assert.match(page.data.manifests[0].feature_title, /厂家 江南厂/);
  assert.equal(page.data.manifests[0].open_batch_id, 'b1');

  page.onManifestTap({ currentTarget: { dataset: { id: 'm1' } } });
  assert.equal(
    navigations[0].url,
    '/pages/inbound-scan-work/index?batch_id=b1',
  );
  assert.equal(
    calls.filter((item) => item.method === 'POST').length,
    0,
  );

  page.onManifestTap({ currentTarget: { dataset: { id: 'm2' } } });
  await flush();
  const createCall = calls.find((item) => item.method === 'POST');
  assert.equal(createCall.path, '/shipyard/inbound/receipt-batches');
  assert.deepEqual(createCall.data, {
    warehouse_id: 1,
    manifest_id: 'm2',
  });
  assert.equal(
    navigations.at(-1).url,
    '/pages/inbound-scan-work/index?batch_id=b2',
  );
});

test('no-ticket entry reuses a matching open batch and otherwise posts source and delivery note', async () => {
  setupSession();
  const calls = setupRequest(async (options) => {
    if (options.path.startsWith('/shipyard/inbound/manifests')) {
      return { manifests: [] };
    }
    if (options.path.includes('receipt-batches?')) {
      return {
        batches: [{
          batch_id: 'b3',
          source: 'NO_TICKET',
          delivery_note_no: 'D-1',
          status: 'OPEN',
          scan_pallet_count: 1,
        }],
      };
    }
    if (options.path === '/shipyard/inbound/receipt-batches' && options.method === 'POST') {
      return { batch: { batch_id: 'b4' } };
    }
    return {};
  });
  const { navigations } = setupWx();
  const page = instantiate(loadPage('pages/inbound-scan/index.js'));
  page.data.session = {
    user: { username: 'receiver', role: 'RECEIVER' },
    warehouseId: 1,
  };
  await page.loadData();

  page.data.noTicketDeliveryNote = 'D-1';
  await page.createNoTicketBatch();
  assert.equal(
    navigations.at(-1).url,
    '/pages/inbound-scan-work/index?batch_id=b3',
  );
  assert.equal(calls.filter((item) => item.method === 'POST').length, 0);

  page.data.noTicketDeliveryNote = 'D-2';
  page.data.noTicketArrivalDate = '2026-12-18';
  await page.createNoTicketBatch();
  const post = calls.find((item) => item.method === 'POST');
  assert.deepEqual(post.data, {
    warehouse_id: 1,
    source: 'NO_TICKET',
    delivery_note_no: 'D-2',
    arrival_date: '2026-12-18',
  });
  assert.equal(
    navigations.at(-1).url,
    '/pages/inbound-scan-work/index?batch_id=b4',
  );
});

test('scan page validates before opening the camera and uploads the stage 1 fields', async () => {
  setupSession();
  const uploadCalls = setupUpload(async () => ({
    scan_pallet: {
      scan_id: 's1',
      tag_suffix: '01-02',
      recognized: true,
      actual_quantity: 12,
      quality_status: 'UNQUALIFIED',
      quality_reason: '托盘破损',
      physical_location_path: 'A 区 / A1',
      photo_url: '/api/shipyard/photos/p1',
      scanned_at: '2026-12-18T09:30:00+08:00',
      scanned_by: 'receiver',
    },
  }));
  let chooseCalls = 0;
  setupWx({
    chooseMedia: async () => {
      chooseCalls += 1;
      return { tempFiles: [{ tempFilePath: '/tmp/label.jpg' }] };
    },
  });
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = { can_scan: true, status: 'OPEN' };
  page.data.scans = [];
  page.data.form = {
    actual_quantity: '',
    quality_status: 'QUALIFIED',
    quality_reason: '',
    tag_suffix: '',
    physical_bin_id: '',
    bin_path: '',
    note: '',
  };

  await page.chooseScanPhoto({ currentTarget: { dataset: { source: 'camera' } } });
  assert.equal(chooseCalls, 0);
  assert.equal(uploadCalls.length, 0);

  page.data.form = {
    actual_quantity: '12',
    quality_status: 'UNQUALIFIED',
    quality_reason: '托盘破损',
    tag_suffix: '01-02',
    physical_bin_id: '7',
    bin_path: 'A 区 / A1',
    note: '现场确认',
  };
  await page.chooseScanPhoto({ currentTarget: { dataset: { source: 'camera' } } });

  assert.equal(chooseCalls, 1);
  assert.equal(uploadCalls.length, 1);
  assert.equal(
    uploadCalls[0].path,
    '/shipyard/inbound/receipt-batches/b1/scan-pallets',
  );
  assert.deepEqual(uploadCalls[0].formData, {
    actual_quantity: '12',
    quality_status: 'UNQUALIFIED',
    quality_reason: '托盘破损',
    quality_source: 'MANUAL',
    tag_suffix: '01-02',
    physical_bin_id: '7',
    note: '现场确认',
  });
  assert.equal(page.data.scans[0].actual_quantity_text, '12');
  assert.equal(page.data.scans[0].suffix_text, '01-02');
  assert.equal(page.data.form.actual_quantity, '');
});

test('OCR failure keeps the saved scan and opens the manager suffix correction', async () => {
  setupSession({
    user: {
      username: 'manager',
      role: 'SHIPYARD_MANAGER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
  });
  setupUpload(async () => ({
    scan_pallet: {
      scan_id: 's1',
      tag_suffix: null,
      recognized: false,
      actual_quantity: 3,
      quality_status: 'QUALIFIED',
      quality_reason: null,
      recognition_error: { code: 'OCR_FAILED', message: '识别失败' },
      photo_url: '/api/shipyard/photos/p1',
      scanned_at: '2026-12-18T09:30:00+08:00',
      scanned_by: 'manager',
    },
  }));
  const { toasts } = setupWx({
    chooseMedia: async () => ({ tempFiles: [{ tempFilePath: '/tmp/label.jpg' }] }),
  });
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = { can_scan: true, status: 'OPEN' };
  page.data.canEditScans = true;
  page.data.scans = [];
  page.data.form = {
    actual_quantity: '3',
    quality_status: 'QUALIFIED',
    quality_reason: '',
    tag_suffix: '',
    physical_bin_id: '',
    bin_path: '',
    note: '',
  };

  await page.chooseScanPhoto({ currentTarget: { dataset: { source: 'camera' } } });

  assert.equal(page.data.scans.length, 1);
  assert.equal(page.data.scans[0].suffix_pending, true);
  assert.ok(page.data.scans[0].photo_url);
  assert.equal(page.data.editVisible, true);
  assert.equal(page.data.editScanId, 's1');
  assert.match(toasts.at(-1).title, /照片已留存/);
});

test('manager correction PATCHes the scan and updates the list', async () => {
  setupSession({
    user: {
      username: 'manager',
      role: 'SHIPYARD_MANAGER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
  });
  const calls = setupRequest(async () => ({
    scan_pallet: {
      scan_id: 's1',
      tag_suffix: '1-1',
      recognized: true,
      actual_quantity: 9,
      quality_status: 'QUALIFIED',
      quality_reason: null,
      physical_location_path: 'A 区 / A1',
      photo_url: '/api/shipyard/photos/p1',
      scanned_at: '2026-12-18T09:30:00+08:00',
      scanned_by: 'receiver',
    },
  }));
  const { toasts } = setupWx();
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = { can_scan: true, status: 'OPEN' };
  page.data.canEditScans = true;
  page.data.scans = [scanView({
    scan_id: 's1',
    actual_quantity: 3,
    quality_status: 'QUALIFIED',
    tag_suffix: null,
    recognized: false,
    photo_url: '/api/shipyard/photos/p1',
  })];
  page.startEdit(page.data.scans[0]);
  page.data.editForm = {
    ...page.data.editForm,
    actual_quantity: '9',
    tag_suffix: '1-1',
  };
  await page.submitEdit();

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].path,
    '/shipyard/inbound/receipt-batches/b1/scan-pallets/s1',
  );
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].data.actual_quantity, 9);
  assert.equal(calls[0].data.quality_source, 'MANUAL');
  assert.equal(calls[0].data.tag_suffix, '1-1');
  assert.equal(calls[0].data.physical_bin_id, null);
  assert.equal(page.data.scans[0].actual_quantity_text, '9');
  assert.equal(page.data.editVisible, false);
  assert.match(toasts.at(-1).title, /已修正/);
});

test('manifest and ticket cards bind feature titles on the existing receiving pages', async () => {
  const root = path.resolve(__dirname, '..', 'pages');
  const manifestWxml = fs.readFileSync(path.join(root, 'receive/index.wxml'), 'utf8');
  const ticketWxml = fs.readFileSync(path.join(root, 'receive-tasks/index.wxml'), 'utf8');
  assert.ok(manifestWxml.includes('{{item.feature_title}}'));
  assert.ok(manifestWxml.includes('{{item.manifest_no}}'));
  assert.ok(ticketWxml.includes('{{item.feature_title}}'));
  assert.ok(ticketWxml.includes('{{item.feature_subtitle'));
  assert.ok(ticketWxml.includes('{{item.declared_quantity_text}}'));

  setupSession();
  const payload = decorateManifestPayload({
    manifest: {
      manifest_id: 'm1',
      manifest_no: 'IN-1',
      source_file_name: 'IN-1.xlsx',
      manufacturer_names: ['江南厂'],
    },
    lines: [{
      line_id: 'line-1',
      ship_no: 'H-01',
      engineering_no: 'E-2',
      material_code: 'M-4',
    }],
    tickets: [{
      ticket_id: 't1',
      ticket_no: 'T-1',
      inbound_line_id: 'line-1',
      item_name: '支架',
      status: 'EXPECTED',
      declared_quantity: '4.000',
      received_quantity: '0.000',
    }],
  });
  assert.match(payload.manifest.feature_title, /厂家 江南厂/);
  assert.match(payload.tickets[0].feature_title, /船号 H-01 · 工程 E-2 · 物料 M-4/);
  assert.equal(payload.tickets[0].feature_subtitle, 'T-1');
  assert.equal(decorateManifest(payload.manifest).feature_title, payload.manifest.feature_title);
});

test('manager void uses the B108 endpoint and keeps the record marked void', async () => {
  setupSession({
    user: {
      username: 'manager',
      role: 'SHIPYARD_MANAGER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
  });
  const calls = setupRequest(async () => ({
    scan_pallet: {
      scan_id: 's1',
      tag_suffix: '1-1',
      recognized: true,
      actual_quantity: 3,
      quality_status: 'QUALIFIED',
      quality_reason: null,
      physical_location_path: 'A 区 / A1',
      photo_url: '/api/shipyard/photos/p1',
      scanned_at: '2026-12-18T09:30:00+08:00',
      scanned_by: 'receiver',
      status: 'VOID',
    },
  }));
  let modal = null;
  const { toasts } = setupWx({
    showModal: (options) => {
      modal = options;
      options.success({ confirm: true, cancel: false });
    },
  });
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = {
    can_scan: true,
    status: 'OPEN',
    scan_pallet_count: 2,
    scan_count_text: '2',
  };
  page.data.canEditScans = true;
  page.data.scans = [scanView({
    scan_id: 's1',
    status: 'SCANNED',
    tag_suffix: '1-1',
    actual_quantity: 3,
    quality_status: 'QUALIFIED',
  }), scanView({
    scan_id: 's2',
    status: 'SCANNED',
    tag_suffix: '1-2',
    actual_quantity: 2,
    quality_status: 'QUALIFIED',
  })];

  page.openVoid({ currentTarget: { dataset: { id: 's1' } } });
  await flush();

  assert.ok(modal);
  assert.equal(modal.title, '作废扫描记录');
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].path,
    '/shipyard/inbound/receipt-batches/b1/scan-pallets/s1/void',
  );
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].data, undefined);
  assert.equal(page.data.scans[0].is_void, true);
  assert.equal(page.data.scans[0].status_label, '已作废');
  assert.equal(page.data.scans[1].is_void, false);
  assert.equal(page.data.batch.scan_pallet_count, 1);
  assert.equal(page.data.batch.scan_count_text, '1');
  assert.match(toasts.at(-1).title, /扫描已作废/);
});

test('receiver and non-open batches cannot void a scan', async () => {
  setupSession();
  const calls = setupRequest(async () => ({ scan_pallet: { scan_id: 's1' } }));
  const { toasts } = setupWx();
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = { can_scan: true, status: 'OPEN' };
  page.data.canEditScans = false;
  page.data.scans = [scanView({
    scan_id: 's1',
    status: 'SCANNED',
    actual_quantity: 3,
    quality_status: 'QUALIFIED',
  })];

  await page.voidScan('s1');
  assert.equal(calls.length, 0);
  assert.match(toasts.at(-1).title, /仅主管\/管理员可作废/);

  page.data.canEditScans = true;
  page.data.batch = { can_scan: false, status: 'FINALIZED' };
  await page.voidScan('s1');
  assert.equal(calls.length, 0);
});

test('void errors preserve scan state and surface the backend message', async () => {
  setupSession({
    user: {
      username: 'manager',
      role: 'SHIPYARD_MANAGER',
      allowed_functions: ['shipyard_receive'],
      allowed_pages: ['inbound'],
    },
  });
  const calls = setupRequest(async () => {
    const error = new Error('收货批次已最终入账，不能作废扫描');
    error.statusCode = 409;
    throw error;
  });
  const { toasts } = setupWx();
  const page = instantiate(loadPage('pages/inbound-scan-work/index.js'));
  page.data.session = { token: 'token-value' };
  page.data.batchId = 'b1';
  page.data.batch = {
    can_scan: true,
    status: 'OPEN',
    scan_pallet_count: 2,
    scan_count_text: '2',
  };
  page.data.canEditScans = true;
  page.data.scans = [scanView({
    scan_id: 's1',
    status: 'SCANNED',
    tag_suffix: '1-1',
    actual_quantity: 3,
    quality_status: 'QUALIFIED',
  })];

  await page.voidScan('s1');

  assert.equal(calls.length, 1);
  assert.equal(page.data.scans[0].is_void, false);
  assert.equal(page.data.batch.scan_count_text, '2');
  assert.equal(page.data.busy, false);
  assert.match(toasts.at(-1).title, /已最终入账/);
});

test('the stage 1 work template states no finalization and formats scan quantities', () => {
  const wxml = fs.readFileSync(
    path.resolve(__dirname, '..', 'pages', 'inbound-scan-work', 'index.wxml'),
    'utf8',
  );
  assert.ok(wxml.includes('已扫描待确认，尚未入账'));
  assert.equal(wxml.includes('bindtap="finalize'), false);
  assert.ok(wxml.includes('{{item.actual_quantity_text}}'));
  assert.equal(/\{\{item\.actual_quantity\}\}/.test(wxml), false);
  assert.ok(wxml.includes('{{batch.scan_count_text}}'));
  assert.ok(wxml.includes('bindtap="openVoid"'));
  assert.ok(wxml.includes('canEditScans && batch.can_scan && !item.is_void'));
  assert.ok(wxml.includes('作废扫描'));
});
