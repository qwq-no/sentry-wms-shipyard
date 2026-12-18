const { request } = require('../../utils/request');
const { requireSession } = require('../../utils/session');
const { decorateManifestPayload } = require('../../utils/inbound-scan');
const { readDraft } = require('../../utils/workflow');
const {
  SHORTAGE_ACTIONS,
  SHORTAGE_NOTE_LIMIT,
  decorateTicket,
  receiptDraftScope,
  shortageErrorText,
} = require('../../utils/receive-page');

function normalizeParam(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text) return '';
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

function manifestErrorText(error) {
  if (error?.statusCode === 403) return '没有权限查看该清单';
  if (error?.statusCode === 404) return '清单不存在，请刷新后重试';
  return error?.message || '加载票货任务失败，请重试';
}

Page({
  data: {
    session: null,
    warehouseId: 1,
    manifestId: '',
    selectedManifestId: '',
    selectedManifest: null,
    loading: false,
    busy: false,
    error: '',
    draftTicketId: '',
    shortageVisible: false,
    shortageTicket: null,
    shortageStatus: '',
    shortageActionLabel: '',
    shortageNote: '',
    shortageError: '',
    shortageBusy: false,
  },

  onLoad(options) {
    const session = requireSession();
    if (!session) return;
    const manifestId = normalizeParam(options?.manifest_id);
    this.setData({
      session,
      warehouseId: session.warehouseId,
      manifestId,
    });
    this.draftScope = receiptDraftScope(session, session.warehouseId);
    this.hasShown = false;
    if (!manifestId) {
      this.bailOut('缺少清单参数，请返回重试');
      return;
    }
    this.openManifest(manifestId);
    this.refreshDraftMarker();
  },

  onShow() {
    if (!this.data.session) return;
    if (this.hasShown) this.refresh();
    this.hasShown = true;
  },

  onPullDownRefresh() {
    if (this.data.busy || this.data.shortageBusy) {
      wx.stopPullDownRefresh();
      wx.showToast({ title: '正在处理，请稍候', icon: 'none' });
      return;
    }
    return this.refresh().finally(() => wx.stopPullDownRefresh());
  },

  async refresh() {
    if (!this.data.manifestId) return;
    await this.openManifest(this.data.manifestId);
    this.refreshDraftMarker();
  },

  bailOut(message) {
    this.setData({
      selectedManifest: null,
      selectedManifestId: '',
      loading: false,
      busy: false,
      error: '',
    });
    wx.showToast({ title: message, icon: 'none' });
    if (typeof wx.navigateBack === 'function') {
      wx.navigateBack({ delta: 1 });
    }
  },

  refreshDraftMarker() {
    const draft = readDraft(this.draftScope);
    const draftTicketId = draft && draft.manifest_id === this.data.manifestId
      ? draft.ticket_id || ''
      : '';
    this.setData({ draftTicketId });
  },

  async fetchManifest(manifestId) {
    const data = await request({
      path: `/shipyard/inbound/manifests/${manifestId}`,
    });
    const decorated = decorateManifestPayload(data);
    return {
      ...decorated,
      tickets: (decorated.tickets || []).map(decorateTicket),
    };
  },

  async openManifest(manifestId) {
    const id = manifestId || this.data.manifestId;
    if (!id) {
      this.bailOut('缺少清单参数，请返回重试');
      return false;
    }
    this.setData({ busy: true, loading: true, error: '' });
    try {
      const selectedManifest = await this.fetchManifest(id);
      this.setData({
        selectedManifest,
        selectedManifestId: id,
        manifestId: id,
        error: '',
      });
      return true;
    } catch (error) {
      const statusCode = error?.statusCode;
      if (statusCode === 403 || statusCode === 404) {
        this.bailOut(manifestErrorText(error));
        return false;
      }
      const message = manifestErrorText(error);
      this.setData({ error: message });
      wx.showToast({ title: message, icon: 'none' });
      return false;
    } finally {
      this.setData({ busy: false, loading: false });
    }
  },

  // Refresh only the ticket cards so an open receipt workbench keeps its
  // scanned pallets and draft.
  async reloadTickets() {
    const manifestId = this.data.selectedManifestId || this.data.manifestId;
    if (!manifestId) return;
    try {
      const selectedManifest = await this.fetchManifest(manifestId);
      this.setData({ selectedManifest });
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' });
    }
  },

  async refreshShortageSurface() {
    await this.reloadTickets();
    this.refreshDraftMarker();
  },

  onTicketTap(event) {
    this.startTicket(event);
  },

  startTicket(event) {
    if (this.data.busy || this.data.shortageBusy) {
      wx.showToast({ title: '正在处理，请稍候', icon: 'none' });
      return;
    }
    const ticketId = event?.currentTarget?.dataset?.id;
    const manifestId = this.data.manifestId || this.data.selectedManifestId;
    if (!ticketId || !manifestId) return;
    const ticket = (this.data.selectedManifest?.tickets || []).find(
      (item) => item.ticket_id === ticketId,
    );
    if (!ticket) return;
    if (!['EXPECTED', 'PARTIAL'].includes(ticket.status)) {
      wx.showToast({ title: '该票当前不能收货', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/receive-work/index?manifest_id=${encodeURIComponent(manifestId)}`
        + `&ticket_id=${encodeURIComponent(ticketId)}`,
    });
  },

  openShortage(event) {
    if (this.data.shortageBusy || this.data.busy) return;
    const ticketId = event.currentTarget.dataset.id;
    const ticket = (this.data.selectedManifest?.tickets || []).find(
      (item) => item.ticket_id === ticketId,
    );
    if (!ticket) return;
    const action = SHORTAGE_ACTIONS[ticket.shortage_status];
    if (!action) return;
    this.setData({
      shortageVisible: true,
      shortageTicket: ticket,
      shortageStatus: action.status,
      shortageActionLabel: action.label,
      shortageNote: '',
      shortageError: '',
    });
  },

  closeShortage() {
    if (this.data.shortageBusy) return;
    this.setData({
      shortageVisible: false,
      shortageTicket: null,
      shortageStatus: '',
      shortageActionLabel: '',
      shortageNote: '',
      shortageError: '',
    });
  },

  onShortageNoteInput(event) {
    this.setData({ shortageNote: event.detail.value, shortageError: '' });
  },

  async submitShortage() {
    const {
      shortageTicket,
      shortageStatus,
      shortageNote,
    } = this.data;
    if (this.data.shortageBusy) return;
    if (!shortageTicket || !shortageStatus) return;
    const note = String(shortageNote || '').trim();
    if (!note) {
      this.setData({ shortageError: '缺件备注必填，请写清缺件情况' });
      return;
    }
    if ([...note].length > SHORTAGE_NOTE_LIMIT) {
      this.setData({ shortageError: `缺件备注最多 ${SHORTAGE_NOTE_LIMIT} 个字` });
      return;
    }
    this.setData({ shortageBusy: true, shortageError: '' });
    try {
      await request({
        path: `/shipyard/inbound/tickets/${shortageTicket.ticket_id}/shortage`,
        method: 'PUT',
        data: { status: shortageStatus, note },
      });
      this.setData({
        shortageVisible: false,
        shortageTicket: null,
        shortageStatus: '',
        shortageActionLabel: '',
        shortageNote: '',
        shortageBusy: false,
      });
      await this.refreshShortageSurface();
      wx.showToast({ title: '已更新缺件状态', icon: 'success' });
    } catch (error) {
      const stale = [404, 409].includes(error.statusCode);
      this.setData({
        shortageBusy: false,
        shortageError: shortageErrorText(error),
      });
      if (stale) await this.refreshShortageSurface();
    }
  },

  noop() {},
});
