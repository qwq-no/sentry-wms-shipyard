const { request } = require('../../utils/request');
const { clearSession, requireSession, saveSession } = require('../../utils/session');
const {
  hasPrewarehouseCountAccess,
  needsPrewarehouseCountPermission,
} = require('../../utils/prewarehouse-count');
const {
  hasPrewarehouseStockAccess,
} = require('../../utils/prewarehouse-stock');
const {
  hasPrewarehouseOutboundAccess,
} = require('../../utils/prewarehouse-outbound');
const {
  describeOutboundCountError,
  emptyOutboundCountState,
  loadCompletedLogisticsOrders,
  summarizeOutboundCounts,
} = require('../../utils/home-outbound-counts');
const {
  describeDailyNeedsSummaryError,
  emptyDailyNeedsSummaryState,
  loadDailyNeedsSummary,
  normalizeDailyNeedsWarehouseId,
} = require('../../utils/home-daily-needs-summary');

function resolveWorkPermissions(session) {
  return {
    canPrewarehouseCount: hasPrewarehouseCountAccess(session),
    canPrewarehouseStock: hasPrewarehouseStockAccess(session),
    canPrewarehouseOutbound: hasPrewarehouseOutboundAccess(session),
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
    canPrewarehouseCount: false,
    canPrewarehouseStock: false,
    canPrewarehouseOutbound: false,
    countPermissionLoading: false,
    countPermissionRetryable: false,
    countPermissionError: '',
    ...emptyOutboundCountState(),
    ...emptyDailyNeedsSummaryState(),
  },

  onLoad() {
    this.permissionSeq = 0;
    this.warehouseSeq = 0;
    this.outboundCountSeq = 0;
    this.dailySummarySeq = 0;
  },

  onShow() {
    const session = requireSession();
    if (!session) return Promise.resolve();
    const permissionSeq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = permissionSeq;
    const warehouseSeq = (this.warehouseSeq || 0) + 1;
    this.warehouseSeq = warehouseSeq;
    const countState = prewarehouseCountPermissionState(session);
    const warehouseChanged = String(this.data.warehouseId ?? '')
      !== String(session.warehouseId ?? '');
    if (warehouseChanged) {
      this.outboundCountSeq = (this.outboundCountSeq || 0) + 1;
      this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
    }
    const patch = {
      session,
      warehouseId: String(session.warehouseId || ''),
      ...resolveWorkPermissions(session),
      ...countState,
    };
    if (warehouseChanged) {
      Object.assign(patch, emptyOutboundCountState(), emptyDailyNeedsSummaryState());
    }
    this.setData(patch);
    const tasks = [
      this.loadWarehouses(session, warehouseSeq),
      this.syncOutboundCounts(session),
      this.syncDailyNeedsSummary(session),
    ];
    if (session.user && !Array.isArray(session.user.allowed_pages)) {
      tasks.push(this.loadPagePermissions(
        session,
        permissionSeq,
        countState.countPermissionLoading,
      ));
    }
    return Promise.all(tasks);
  },

  onUnload() {
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.warehouseSeq = (this.warehouseSeq || 0) + 1;
    this.outboundCountSeq = (this.outboundCountSeq || 0) + 1;
    this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
  },

  async loadPagePermissions(session, permissionSeq, countConfirming = false) {
    if (!session?.user || Array.isArray(session.user.allowed_pages)) return;
    try {
      const data = await request({ path: '/auth/me' });
      if (permissionSeq !== this.permissionSeq) return;
      if (!Array.isArray(data?.allowed_pages)) {
        this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
        this.setData(emptyDailyNeedsSummaryState());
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
      return Promise.all([
        this.syncOutboundCounts(next),
        this.syncDailyNeedsSummary(next),
      ]);
    } catch (error) {
      if (permissionSeq !== this.permissionSeq) return;
      this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
      this.setData(emptyDailyNeedsSummaryState());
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

  syncOutboundCounts(session) {
    if (!hasPrewarehouseOutboundAccess(session)) {
      this.outboundCountSeq = (this.outboundCountSeq || 0) + 1;
      this.setData(emptyOutboundCountState());
      return undefined;
    }
    return this.loadOutboundCounts(session);
  },

  async loadOutboundCounts(session) {
    if (!hasPrewarehouseOutboundAccess(session)) return undefined;
    const warehouseId = String(session.warehouseId ?? '').trim();
    const seq = (this.outboundCountSeq || 0) + 1;
    this.outboundCountSeq = seq;
    const hadPrevious = Boolean(this.data.outboundCountReady);
    this.setData({
      outboundCountLoading: true,
      outboundCountError: '',
      outboundCountStale: hadPrevious && Boolean(this.data.outboundCountStale),
    });
    const stillCurrent = () => seq === this.outboundCountSeq
      && String(this.data.warehouseId ?? '').trim() === warehouseId
      && String(this.data.session?.warehouseId ?? '').trim() === warehouseId
      && hasPrewarehouseOutboundAccess(this.data.session)
      && Boolean(this.data.canPrewarehouseOutbound);
    try {
      const orders = await loadCompletedLogisticsOrders({
        requestFn: request,
        warehouseId,
        isCurrent: stillCurrent,
      });
      if (orders === null || !stillCurrent()) return undefined;
      const summary = summarizeOutboundCounts(orders);
      this.setData({
        outboundCountLoading: false,
        outboundCountError: '',
        outboundCountReady: true,
        outboundCountStale: false,
        outboundCountEmpty: summary.empty,
        outboundCountCards: summary.cards,
        outboundCountTotal: summary.total,
      });
      return undefined;
    } catch (error) {
      if (!stillCurrent()) return undefined;
      if (Number(error?.statusCode) === 403 || Number(error?.statusCode) === 401) {
        this.setData({
          ...emptyOutboundCountState(),
          outboundCountError: describeOutboundCountError(error),
        });
        return undefined;
      }
      const hadData = Boolean(this.data.outboundCountReady);
      this.setData({
        outboundCountLoading: false,
        outboundCountError: describeOutboundCountError(error),
        outboundCountStale: hadData,
      });
      return undefined;
    }
  },

  retryOutboundCounts() {
    if (this.data.outboundCountLoading) return undefined;
    const session = this.data.session || requireSession();
    if (!hasPrewarehouseOutboundAccess(session)) return undefined;
    if (String(session.warehouseId ?? '').trim()
      !== String(this.data.warehouseId ?? '').trim()) return undefined;
    return this.loadOutboundCounts(session);
  },

  syncDailyNeedsSummary(session) {
    if (!hasPrewarehouseOutboundAccess(session)
      || !normalizeDailyNeedsWarehouseId(session?.warehouseId)) {
      this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
      this.setData(emptyDailyNeedsSummaryState());
      return undefined;
    }
    return this.loadDailySummary(session);
  },

  async loadDailySummary(session) {
    if (!hasPrewarehouseOutboundAccess(session)) return undefined;
    const warehouseId = normalizeDailyNeedsWarehouseId(session?.warehouseId);
    if (!warehouseId) {
      this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
      this.setData(emptyDailyNeedsSummaryState());
      return undefined;
    }
    const seq = (this.dailySummarySeq || 0) + 1;
    this.dailySummarySeq = seq;
    const hadPrevious = Boolean(this.data.dailySummaryReady);
    this.setData({
      dailySummaryLoading: true,
      dailySummaryError: '',
      dailySummaryStale: hadPrevious && Boolean(this.data.dailySummaryStale),
    });
    const stillCurrent = () => seq === this.dailySummarySeq
      && normalizeDailyNeedsWarehouseId(this.data.warehouseId) === warehouseId
      && normalizeDailyNeedsWarehouseId(this.data.session?.warehouseId) === warehouseId
      && hasPrewarehouseOutboundAccess(this.data.session)
      && Boolean(this.data.canPrewarehouseOutbound);
    try {
      const summary = await loadDailyNeedsSummary({
        requestFn: request,
        warehouseId,
        isCurrent: stillCurrent,
      });
      if (summary === null || !stillCurrent()) return undefined;
      this.setData({
        dailySummaryLoading: false,
        dailySummaryError: '',
        dailySummaryReady: true,
        dailySummaryStale: false,
        dailySummaryEmpty: summary.empty,
        dailySummaryProgressEmpty: summary.progress_empty,
        dailySummaryTotal: summary.total,
        dailySummaryApprovedTotal: summary.approved_total,
        dailySummaryApplicationCards: summary.application_cards,
        dailySummaryProgressCards: summary.progress_cards,
      });
      return undefined;
    } catch (error) {
      if (!stillCurrent()) return undefined;
      const statusCode = Number(error?.statusCode);
      if (statusCode === 401 || statusCode === 403) {
        this.setData({
          ...emptyDailyNeedsSummaryState(),
          dailySummaryError: describeDailyNeedsSummaryError(error),
        });
        return undefined;
      }
      const hadData = Boolean(this.data.dailySummaryReady);
      this.setData({
        dailySummaryLoading: false,
        dailySummaryError: describeDailyNeedsSummaryError(error),
        dailySummaryStale: hadData,
      });
      return undefined;
    }
  },

  retryDailyNeedsSummary() {
    if (this.data.dailySummaryLoading) return undefined;
    const session = this.data.session || requireSession();
    if (!hasPrewarehouseOutboundAccess(session)) return undefined;
    const currentWarehouseId = normalizeDailyNeedsWarehouseId(session?.warehouseId);
    if (!currentWarehouseId
      || currentWarehouseId !== normalizeDailyNeedsWarehouseId(this.data.warehouseId)) {
      return undefined;
    }
    return this.loadDailySummary(session);
  },

  async onPullDownRefresh() {
    try {
      await this.onShow();
    } finally {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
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
    this.outboundCountSeq = (this.outboundCountSeq || 0) + 1;
    this.dailySummarySeq = (this.dailySummarySeq || 0) + 1;
    const countState = prewarehouseCountPermissionState(session);
    this.setData({
      session,
      warehouseId: String(warehouseId),
      warehouseName: warehouse
        ? warehouse.warehouse_name || warehouse.warehouse_code
        : '',
      ...resolveWorkPermissions(session),
      ...countState,
      ...emptyOutboundCountState(),
      ...emptyDailyNeedsSummaryState(),
    });
    const tasks = [
      this.syncOutboundCounts(session),
      this.syncDailyNeedsSummary(session),
    ];
    if (session.user && !Array.isArray(session.user.allowed_pages)) {
      tasks.push(this.loadPagePermissions(
        session,
        permissionSeq,
        countState.countPermissionLoading,
      ));
    }
    return Promise.all(tasks);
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

  openPrewarehouseOutbound() {
    if (!this.data.canPrewarehouseOutbound) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-outbound/index' });
  },

  openPrewarehouseOutboundLogistics() {
    if (!this.data.canPrewarehouseOutbound) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-outbound-logistics/index' });
  },

  openPrewarehouseDailyNeeds() {
    if (!this.data.canPrewarehouseOutbound) {
      wx.showToast({
        title: this.data.warehouseId ? '当前账号没有该作业权限' : '请先选择仓库',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({ url: '/pages/prewarehouse-daily-needs/index' });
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
