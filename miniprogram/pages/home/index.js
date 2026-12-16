const { request } = require('../../utils/request');
const { clearSession, requireSession, saveSession } = require('../../utils/session');

const BOTH_WORK_ROLES = ['SHIPYARD_MANAGER', 'ADMIN'];
const RECEIVER_WORK_FUNCTIONS = ['shipyard_receive'];
const OUTBOUND_WORK_FUNCTIONS = ['shipyard_outbound'];

function resolveWorkPermissions(session) {
  const user = (session && session.user) || {};
  if (Array.isArray(user.allowed_functions)) {
    return {
      canReceive: user.allowed_functions.includes(RECEIVER_WORK_FUNCTIONS[0]),
      canOutbound: user.allowed_functions.includes(OUTBOUND_WORK_FUNCTIONS[0]),
    };
  }
  if (BOTH_WORK_ROLES.includes(user.role)) {
    return { canReceive: true, canOutbound: true };
  }
  return {
    canReceive: user.role === 'RECEIVER',
    canOutbound: user.role === 'OUTBOUND',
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
    const warehouseId = Number(event.detail.value);
    const warehouse = this.data.warehouses.find(
      (item) => item.warehouse_id === warehouseId,
    );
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
    });
  },

  openReceive() {
    if (!this.data.canReceive) {
      wx.showToast({ title: '当前账号没有该作业权限', icon: 'none' });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/receive/index' });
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
