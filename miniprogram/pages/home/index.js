const { request } = require('../../utils/request');
const { clearSession, requireSession, saveSession } = require('../../utils/session');
const { TICKET_STATUS_ROLES } = require('../../utils/ticket-status');
const {
  hasPrewarehouseReceiptAccess,
} = require('../../utils/prewarehouse-receipt');
const {
  hasPrewarehouseStockAccess,
} = require('../../utils/prewarehouse-stock');

const BOTH_WORK_ROLES = ['SHIPYARD_MANAGER', 'ADMIN'];
const INBOUND_SCAN_ROLES = ['RECEIVER', 'SHIPYARD_MANAGER', 'ADMIN'];
const RECEIVER_WORK_FUNCTIONS = ['shipyard_receive'];
const OUTBOUND_WORK_FUNCTIONS = ['shipyard_outbound'];

function resolveWorkPermissions(session) {
  const user = (session && session.user) || {};
  let canReceive;
  let canOutbound;
  if (Array.isArray(user.allowed_functions)) {
    canReceive = user.allowed_functions.includes(RECEIVER_WORK_FUNCTIONS[0]);
    canOutbound = user.allowed_functions.includes(OUTBOUND_WORK_FUNCTIONS[0]);
  } else if (BOTH_WORK_ROLES.includes(user.role)) {
    canReceive = true;
    canOutbound = true;
  } else {
    canReceive = user.role === 'RECEIVER';
    canOutbound = user.role === 'OUTBOUND';
  }
  const pageAllowed = !Array.isArray(user.allowed_pages)
    || user.allowed_pages.includes('inbound');
  const canInboundScan = Boolean(session && session.warehouseId)
    && INBOUND_SCAN_ROLES.includes(user.role)
    && pageAllowed
    && (user.role === 'ADMIN' || canReceive);
  const canTicketStatus = TICKET_STATUS_ROLES.includes(user.role);
  const canPrewarehouseReceipt = hasPrewarehouseReceiptAccess(session);
  const canPrewarehouseStock = hasPrewarehouseStockAccess(session);
  return {
    canReceive,
    canOutbound,
    canInboundScan,
    canTicketStatus,
    canPrewarehouseReceipt,
    canPrewarehouseStock,
  };
}

Page({
  data: {
    session: null,
    warehouseId: '',
    warehouses: [],
    warehouseName: '',
    canReceive: false,
    canOutbound: false,
    canInboundScan: false,
    canTicketStatus: false,
    canPrewarehouseReceipt: false,
    canPrewarehouseStock: false,
  },

  onShow() {
    const session = requireSession();
    if (!session) return;
    this.setData({
      session,
      warehouseId: String(session.warehouseId || ''),
      ...resolveWorkPermissions(session),
    });
    this.loadWarehouses(session);
    this.loadPagePermissions(session);
  },

  async loadPagePermissions(session) {
    if (!session?.user || Array.isArray(session.user.allowed_pages)) return;
    try {
      const data = await request({ path: '/auth/me' });
      if (!Array.isArray(data?.allowed_pages)) return;
      const current = this.data.session || session;
      const next = {
        ...current,
        user: {
          ...current.user,
          allowed_pages: data.allowed_pages,
        },
      };
      saveSession(next);
      this.setData({
        session: next,
        ...resolveWorkPermissions(next),
      });
    } catch {
      // Permission details are a best-effort refinement; the server still
      // enforces access on every call.
    }
  },

  async loadWarehouses(session) {
    try {
      const data = await request({ path: '/warehouses/list' });
      const rawWarehouses = Array.isArray(data)
        ? data
        : (data.warehouses || []);
      const warehouses = rawWarehouses.map((item) => ({
        warehouse_id: item.warehouse_id || item.id,
        warehouse_name: item.warehouse_name || item.name,
        warehouse_code: item.warehouse_code || item.code,
      }));
      const allowed = new Set(
        session.user.warehouse_ids
          || (session.warehouseId ? [session.warehouseId] : []),
      );
      const visible = session.user.role === 'ADMIN'
        ? warehouses
        : warehouses.filter((item) => allowed.has(item.warehouse_id));
      const current = visible.find(
        (item) => String(item.warehouse_id) === String(session.warehouseId),
      );
      this.setData({
        warehouses: visible,
        warehouseId: current ? String(current.warehouse_id) : this.data.warehouseId,
        warehouseName: current
          ? current.warehouse_name || current.warehouse_code
          : '',
      });
    } catch {
      // The login response still carries a warehouse id, so a read failure here
      // must not block the operator from entering the work queue.
    }
  },

  onWarehouseChange(event) {
    const raw = Number(event.detail.value);
    const warehouse = this.data.warehouses[raw]
      || this.data.warehouses.find((item) => item.warehouse_id === raw);
    const warehouseId = warehouse ? warehouse.warehouse_id : raw;
    const session = saveSession({
      ...this.data.session,
      warehouseId,
    });
    this.setData({
      session,
      warehouseId: String(warehouseId),
      warehouseName: warehouse
        ? warehouse.warehouse_name || warehouse.warehouse_code
        : '',
      ...resolveWorkPermissions(session),
    });
  },

  openInboundScan() {
    if (!this.data.canInboundScan) {
      wx.showToast({ title: '当前账号没有该作业权限', icon: 'none' });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/inbound-scan/index' });
  },

  openPrewarehouseReceipt() {
    if (!this.data.canPrewarehouseReceipt) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-receipt/index' });
  },

  openPrewarehouseStock() {
    if (!this.data.canPrewarehouseStock) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-stock/index' });
  },

  openTicketStatus() {
    if (!this.data.canTicketStatus) {
      wx.showToast({ title: '当前账号没有该查询权限', icon: 'none' });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/ticket-status/index?warehouse_id=${encodeURIComponent(this.data.warehouseId)}`,
    });
  },

  openOutbound() {
    if (!this.data.canOutbound) {
      wx.showToast({ title: '当前账号没有该作业权限', icon: 'none' });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/outbound/index' });
  },

  logout() {
    wx.showModal({
      title: '退出登录',
      content: '确认退出当前账号？',
      success: (result) => {
        if (!result.confirm) return;
        clearSession();
        wx.reLaunch({ url: '/pages/login/index' });
      },
    });
  },
});
