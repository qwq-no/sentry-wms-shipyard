const { request } = require('../../utils/request');
const { clearSession, requireSession, saveSession } = require('../../utils/session');
const { TICKET_STATUS_ROLES } = require('../../utils/ticket-status');
const {
  hasPrewarehouseCountAccess,
  needsPrewarehouseCountPermission,
} = require('../../utils/prewarehouse-count');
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
  const canPrewarehouseCount = hasPrewarehouseCountAccess(session);
  const canPrewarehouseStock = hasPrewarehouseStockAccess(session);
  return {
    canReceive,
    canOutbound,
    canInboundScan,
    canTicketStatus,
    canPrewarehouseCount,
    canPrewarehouseStock,
  };
}

function prewarehouseCountPermissionState(session) {
  return {
    canPrewarehouseCount: hasPrewarehouseCountAccess(session),
    countPermissionLoading: needsPrewarehouseCountPermission(session),
    countPermissionRetryable: false,
    countPermissionError: '',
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
    canPrewarehouseCount: false,
    canPrewarehouseStock: false,
    countPermissionLoading: false,
    countPermissionRetryable: false,
    countPermissionError: '',
  },

  onLoad() {
    this.permissionSeq = 0;
    this.warehouseSeq = 0;
  },

  onShow() {
    const session = requireSession();
    if (!session) return;
    const permissionSeq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = permissionSeq;
    const warehouseSeq = (this.warehouseSeq || 0) + 1;
    this.warehouseSeq = warehouseSeq;
    const countState = prewarehouseCountPermissionState(session);
    this.setData({
      session,
      warehouseId: String(session.warehouseId || ''),
      ...resolveWorkPermissions(session),
      ...countState,
    });
    this.loadWarehouses(session, warehouseSeq);
    if (session.user && !Array.isArray(session.user.allowed_pages)) {
      this.loadPagePermissions(
        session,
        permissionSeq,
        countState.countPermissionLoading,
      );
    }
  },

  onUnload() {
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.warehouseSeq = (this.warehouseSeq || 0) + 1;
  },

  async loadPagePermissions(session, permissionSeq, countConfirming = false) {
    if (!session?.user || Array.isArray(session.user.allowed_pages)) return;
    try {
      const data = await request({ path: '/auth/me' });
      if (permissionSeq !== this.permissionSeq) return;
      if (!Array.isArray(data?.allowed_pages)) {
        if (countConfirming) {
          this.setData({
            countPermissionLoading: false,
            countPermissionRetryable: true,
            canPrewarehouseCount: false,
            countPermissionError: '未能确认当前账号的作业权限，请重试',
          });
        }
        return;
      }
      const current = this.data.session || session;
      if (String(current.warehouseId ?? '') !== String(session.warehouseId ?? '')) return;
      const next = {
        ...current,
        user: {
          ...current.user,
          allowed_pages: data.allowed_pages,
        },
      };
      saveSession(next);
      const patch = {
        session: next,
        ...resolveWorkPermissions(next),
      };
      if (countConfirming) {
        patch.countPermissionLoading = false;
        patch.countPermissionRetryable = false;
        patch.countPermissionError = '';
      }
      this.setData(patch);
    } catch (error) {
      if (permissionSeq !== this.permissionSeq) return;
      if (countConfirming) {
        this.setData({
          countPermissionLoading: false,
          countPermissionRetryable: true,
          canPrewarehouseCount: false,
          countPermissionError: error?.statusCode === 403
            ? '当前账号没有该作业权限'
            : '无法确认当前账号的作业权限，请重试',
        });
      }
    }
  },

  async loadWarehouses(session, warehouseSeq = this.warehouseSeq) {
    try {
      const data = await request({ path: '/warehouses/list' });
      if (warehouseSeq !== this.warehouseSeq) return;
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
    const permissionSeq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = permissionSeq;
    this.warehouseSeq = (this.warehouseSeq || 0) + 1;
    const countState = prewarehouseCountPermissionState(session);
    this.setData({
      session,
      warehouseId: String(warehouseId),
      warehouseName: warehouse
        ? warehouse.warehouse_name || warehouse.warehouse_code
        : '',
      ...resolveWorkPermissions(session),
      ...countState,
    });
    if (session.user && !Array.isArray(session.user.allowed_pages)) {
      this.loadPagePermissions(
        session,
        permissionSeq,
        countState.countPermissionLoading,
      );
    }
  },

  retryPrewarehouseCountPermission() {
    if (this.data.countPermissionLoading || !this.data.countPermissionRetryable) {
      return undefined;
    }
    const session = this.data.session || requireSession();
    if (!session?.user || Array.isArray(session.user.allowed_pages)) return undefined;
    const permissionSeq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = permissionSeq;
    this.setData({
      countPermissionLoading: true,
      countPermissionRetryable: false,
      countPermissionError: '',
      canPrewarehouseCount: false,
    });
    return this.loadPagePermissions(session, permissionSeq, true);
  },

  openInboundScan() {
    if (!this.data.canInboundScan) {
      wx.showToast({
        title: '当前账号没有该作业权限',
        icon: 'none',
      });
      return;
    }
    if (!this.data.warehouseId) {
      wx.showToast({ title: '请先选择仓库', icon: 'none' });
      return;
    }
    wx.navigateTo({ url: '/pages/inbound-scan/index' });
  },

  openPrewarehouseCount() {
    if (this.data.countPermissionLoading) {
      wx.showToast({ title: '正在确认清点权限，请稍后', icon: 'none' });
      return;
    }
    if (!this.data.canPrewarehouseCount) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-count/index' });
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
