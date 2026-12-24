'use strict';

const DEFAULT_API_BASE = 'http://127.0.0.1:5000/api';
const DEFAULT_WAREHOUSE_ID = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uniqueSuffix(prefix) {
  return `F90-${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .slice(2, 6)
    .toUpperCase()}`;
}

class ApiClient {
  constructor({ baseUrl = process.env.F90_API_BASE || DEFAULT_API_BASE } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = '';
    this.user = null;
  }

  async raw(method, path, { body, headers = {}, timeoutMs = 30000 } = {}) {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const auth = this.token ? { Authorization: `Bearer ${this.token}` } : {};
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const contentType = body === undefined || isFormData
      ? {}
      : { 'content-type': 'application/json' };
    try {
      const response = await fetch(url, {
        method,
        headers: { ...contentType, ...auth, ...headers },
        body: body === undefined ? undefined : (isFormData ? body : JSON.stringify(body)),
        signal: controller.signal,
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return {
        status: response.status,
        ok: response.ok,
        data,
        text,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async login(username, password = process.env.F90_DEMO_PASSWORD) {
    if (!password) throw new Error('缺少环境变量 F90_DEMO_PASSWORD');
    const response = await this.raw('POST', '/auth/login', {
      body: { username, password },
    });
    if (!response.ok || !response.data?.token) {
      throw new Error(`API 登录失败 ${username}: HTTP ${response.status} ${response.text.slice(0, 200)}`);
    }
    this.token = response.data.token;
    this.user = response.data.user;
    return response.data;
  }

  async get(path) {
    const response = await this.raw('GET', path);
    if (!response.ok) {
      throw new Error(`GET ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async post(path, body = {}) {
    const response = await this.raw('POST', path, { body });
    if (!response.ok) {
      throw new Error(`POST ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async put(path, body = {}) {
    const response = await this.raw('PUT', path, { body });
    if (!response.ok) {
      throw new Error(`PUT ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async upload(path, fields, file) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      form.append(key, String(value));
    }
    form.append('file', new Blob([file.buffer], { type: file.mimeType }), file.name);
    const response = await this.raw('POST', path, { body: form });
    if (!response.ok) {
      throw new Error(`UPLOAD ${path}: HTTP ${response.status} ${response.text.slice(0, 300)}`);
    }
    return response.data;
  }

  async getTicket(ticketId) {
    return this.get(`/shipyard/inventory/tickets/${ticketId}?warehouse_id=${DEFAULT_WAREHOUSE_ID}`);
  }

  async listTickets(status) {
    return this.get(
      `/shipyard/inventory/tickets?warehouse_id=${DEFAULT_WAREHOUSE_ID}`
        + `&status=${encodeURIComponent(status)}&limit=200`,
    );
  }

  async getManifest(manifestId) {
    return this.get(`/shipyard/inbound/manifests/${manifestId}`);
  }

  async listPrewarehousePalletGroups(warehouseId, { limit = 200, offset = 0 } = {}) {
    const query = new URLSearchParams({
      warehouse_id: String(warehouseId),
      limit: String(limit),
      offset: String(offset),
    });
    return this.get(`/shipyard/prewarehouse/pallet-groups?${query.toString()}`);
  }

  async getPrewarehousePalletGroup(groupId) {
    return this.get(`/shipyard/prewarehouse/pallet-groups/${encodeURIComponent(groupId)}`);
  }

  async getOrder(orderId) {
    return this.get(`/shipyard/outbound/mobile/orders/${orderId}`);
  }

  async listOrders() {
    return this.get(`/shipyard/outbound/mobile/orders?warehouse_id=${DEFAULT_WAREHOUSE_ID}`);
  }

  async auditEntries(actionType, perPage = 1000) {
    const query = new URLSearchParams({
      action_type: actionType,
      per_page: String(perPage),
      page: '1',
    });
    const data = await this.get(`/admin/audit-log?${query.toString()}`);
    return data.entries || [];
  }

  async activeBinding(shipNo) {
    const query = new URLSearchParams({ ship_no: shipNo, active_only: 'true' });
    const data = await this.get(`/shipyard/bindings?${query.toString()}`);
    const rows = (data.bindings || []).filter((row) => row.status === 'ACTIVE');
    return rows.length === 1 ? rows[0] : null;
  }

  async createManualOutboundManifest(lines) {
    const body = {
      warehouse_id: DEFAULT_WAREHOUSE_ID,
      factory_shipment_no: uniqueSuffix('OUT'),
      lines,
    };
    const response = await this.raw('POST', '/shipyard/outbound/manual-manifests', { body });
    if (!response.ok) {
      throw new Error(
        `创建手工出库单失败: HTTP ${response.status} ${response.text.slice(0, 400)}`,
      );
    }
    return response.data;
  }

  async confirmOutboundManifest(manifestId) {
    return this.post(`/shipyard/outbound/formal-manifests/${manifestId}/confirm`, {});
  }

  async createOutboundOrderForTicket(ticketId) {
    const ticket = await this.getTicket(ticketId);
    const binding = await this.activeBinding(ticket.ship_no);
    const manifest = await this.createManualOutboundManifest([{
      ship_no: ticket.ship_no,
      engineering_no: binding?.engineering_no || ticket.engineering_no || null,
      production_drawing_no: binding?.production_drawing_no
        || ticket.production_drawing_no
        || 'D-001',
      manufacturer_name: binding?.manufacturer_name
        || ticket.manufacturer_name
        || null,
      material_code: ticket.material_code,
      item_name: ticket.item_name,
      item_spec: ticket.item_spec || null,
      demand_quantity: String(ticket.on_hand_quantity),
      expected_pallet_count: ticket.pallet_count || ticket.expected_pallet_count || null,
    }]);
    const confirmed = await this.confirmOutboundManifest(manifest.manifest.manifest_id);
    const task = (confirmed.tasks || []).find((row) => row.ticket_id === ticketId);
    if (!confirmed.order?.outbound_order_id || !task) {
      throw new Error(`手工出库单没有为票 ${ticket.ticket_no} 生成任务`);
    }
    return {
      manifestId: manifest.manifest.manifest_id,
      orderId: confirmed.order.outbound_order_id,
      orderNo: confirmed.order.outbound_order_no,
      taskId: task.task_id,
      taskNo: task.task_no,
      ticket,
      task,
      order: confirmed.order,
    };
  }

  async createShortageOrder() {
    const binding = await this.activeBinding('H9909');
    if (!binding) throw new Error('没有 H9909 的生效项目绑定');
    const manifest = await this.createManualOutboundManifest([{
      ship_no: binding.ship_no,
      engineering_no: binding.engineering_no || null,
      production_drawing_no: binding.production_drawing_no || 'D-001',
      manufacturer_name: binding.manufacturer_name || null,
      material_code: uniqueSuffix('NO-SUCH-MATERIAL'),
      item_name: '不存在的物料',
      item_spec: uniqueSuffix('NO-SPEC'),
      demand_quantity: '1',
      unit: '件',
      expected_pallet_count: 1,
    }]);
    const confirmed = await this.confirmOutboundManifest(manifest.manifest.manifest_id);
    return {
      manifestId: manifest.manifest.manifest_id,
      orderId: confirmed.order?.outbound_order_id,
      orderNo: confirmed.order?.outbound_order_no,
      order: confirmed.order,
    };
  }
}

module.exports = {
  ApiClient,
  DEFAULT_WAREHOUSE_ID,
  sleep,
  uniqueSuffix,
};
