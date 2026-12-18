const { request } = require('../../utils/request');
const { requireSession } = require('../../utils/session');
const {
  statusErrorMessage,
  ticketList,
} = require('../../utils/ticket-status');

const PAGE_LIMIT = 50;
const SEARCH_DELAY = 300;

function text(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function parseWarehouseId(value) {
  const raw = text(value);
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) return '';
  return String(Number(raw));
}

Page({
  data: {
    session: null,
    warehouseId: '',
    loading: false,
    loadingMore: false,
    error: '',
    q: '',
    appliedQ: '',
    tickets: [],
    total: 0,
    limit: PAGE_LIMIT,
    hasMore: false,
  },

  onLoad(options = {}) {
    const session = requireSession();
    if (!session) return;
    const warehouseId = parseWarehouseId(options.warehouse_id)
      || parseWarehouseId(session.warehouseId);
    this.setData({
      session,
      warehouseId,
      q: text(options.q),
    });
    this.requestSeq = 0;
    this.searchTimer = null;
    this.hasShown = false;
    if (!warehouseId) {
      this.setData({ error: '请先选择仓库' });
      return;
    }
    this.loadTickets();
  },

  onShow() {
    if (!this.data.session) return;
    if (!this.hasShown) {
      this.hasShown = true;
      return;
    }
    const latest = requireSession() || this.data.session;
    const latestWarehouseId = parseWarehouseId(latest.warehouseId);
    const warehouseChanged = Boolean(latestWarehouseId)
      && latestWarehouseId !== this.data.warehouseId;
    if (warehouseChanged) {
      this.setData({
        session: latest,
        warehouseId: latestWarehouseId,
        q: '',
      });
      this.loadTickets({ q: '' });
      return;
    }
    this.loadTickets();
  },

  onUnload() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.requestSeq = (this.requestSeq || 0) + 1;
  },

  onPullDownRefresh() {
    return this.loadTickets().finally(() => wx.stopPullDownRefresh());
  },

  onSearchInput(event) {
    this.setData({ q: text(event?.detail?.value) });
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      this.applySearch();
    }, SEARCH_DELAY);
  },

  onSearchConfirm() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.applySearch();
  },

  onSearchClear() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.searchTimer = null;
    this.setData({ q: '' });
    this.loadTickets({ q: '' });
  },

  applySearch() {
    this.loadTickets({ q: this.data.q });
  },

  onRetry() {
    this.loadTickets();
  },

  onLoadMore() {
    if (this.data.loading || this.data.loadingMore || !this.data.hasMore) return;
    this.loadTickets({ append: true });
  },

  async loadTickets(options = {}) {
    if (!this.data.warehouseId) {
      this.setData({ error: '请先选择仓库' });
      return;
    }
    const append = Boolean(options.append);
    const q = options.q !== undefined
      ? text(options.q)
      : text(this.data.appliedQ);
    const offset = append ? this.data.tickets.length : 0;
    const seq = (this.requestSeq || 0) + 1;
    this.requestSeq = seq;
    this.setData({
      loading: !append,
      loadingMore: append,
      error: '',
      appliedQ: q,
      ...(append
        ? {}
        : { tickets: [], total: 0, hasMore: false }),
    });
    const params = [
      `warehouse_id=${encodeURIComponent(this.data.warehouseId)}`,
      `limit=${PAGE_LIMIT}`,
      `offset=${offset}`,
    ];
    if (q) params.push(`q=${encodeURIComponent(q)}`);
    try {
      const payload = await request({
        path: `/shipyard/inbound/ticket-status?${params.join('&')}`,
      });
      if (seq !== this.requestSeq) return;
      const page = ticketList(payload);
      const tickets = append
        ? [...this.data.tickets, ...page.items]
        : page.items;
      this.setData({
        tickets,
        total: page.total,
        limit: page.limit,
        appliedQ: q,
        hasMore: tickets.length < page.total,
        loading: false,
        loadingMore: false,
        error: '',
      });
    } catch (error) {
      if (seq !== this.requestSeq) return;
      this.setData({
        error: statusErrorMessage(error),
        loading: false,
        loadingMore: false,
      });
    }
  },
});
