const { request } = require('../../utils/request');
const { requireSession } = require('../../utils/session');
const {
  batchView,
  decorateManifest,
  findOpenBatch,
} = require('../../utils/inbound-scan');

Page({
  data: {
    session: null,
    warehouseId: 1,
    loading: false,
    busy: false,
    tab: 'manifest',
    manifests: [],
    batches: [],
    noTicketDeliveryNote: '',
    noTicketArrivalDate: '',
    error: '',
  },

  onLoad() {
    const session = requireSession();
    if (!session) return;
    this.setData({
      session,
      warehouseId: session.warehouseId,
    });
    this.hasShown = false;
    this.loadData();
  },

  onShow() {
    if (!this.data.session) return;
    if (this.hasShown) this.loadData();
    this.hasShown = true;
  },

  onPullDownRefresh() {
    return this.loadData().finally(() => wx.stopPullDownRefresh());
  },

  onTabTap(event) {
    const tab = event?.currentTarget?.dataset?.tab;
    if (!['manifest', 'no_ticket'].includes(tab)) return;
    this.setData({ tab });
  },

  onNoTicketDeliveryInput(event) {
    this.setData({ noTicketDeliveryNote: event.detail.value });
  },

  onNoTicketArrivalChange(event) {
    this.setData({ noTicketArrivalDate: event.detail.value });
  },

  async loadData() {
    this.setData({ loading: true, error: '' });
    try {
      const [manifestData, batchData] = await Promise.all([
        request({
          path: `/shipyard/inbound/manifests?warehouse_id=${this.data.warehouseId}`,
        }),
        request({
          path: `/shipyard/inbound/receipt-batches?warehouse_id=${this.data.warehouseId}&status=OPEN`,
        }),
      ]);
      const batches = (batchData.batches || []).map(batchView);
      const manifests = (manifestData.manifests || []).map((manifest) => {
        const decorated = decorateManifest(manifest);
        const openBatch = findOpenBatch(batches, {
          source: 'MANIFEST',
          manifestId: manifest.manifest_id,
        });
        return {
          ...decorated,
          open_batch_id: openBatch ? openBatch.batch_id : '',
          open_batch_count_text: openBatch ? openBatch.scan_count_text : '',
        };
      });
      this.setData({ manifests, batches });
    } catch (error) {
      const message = error?.message || '加载进货批次失败，请重试';
      this.setData({ error: message });
      wx.showToast({ title: message, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  onManifestTap(event) {
    if (this.data.busy) return;
    const manifestId = event?.currentTarget?.dataset?.id;
    const manifest = this.data.manifests.find(
      (item) => item.manifest_id === manifestId,
    );
    if (!manifest) {
      wx.showToast({ title: '清单参数缺失，请刷新后重试', icon: 'none' });
      return;
    }
    if (manifest.open_batch_id) {
      this.openBatchById(manifest.open_batch_id);
      return;
    }
    this.createManifestBatch(manifest.manifest_id);
  },

  async createManifestBatch(manifestId) {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const result = await request({
        path: '/shipyard/inbound/receipt-batches',
        method: 'POST',
        data: {
          warehouse_id: this.data.warehouseId,
          manifest_id: manifestId,
        },
      });
      const batchId = result?.batch?.batch_id;
      if (!batchId) throw new Error('批次创建未返回编号，请重试');
      this.openBatchById(batchId);
    } catch (error) {
      wx.showToast({ title: error?.message || '创建收货批次失败', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  async createNoTicketBatch() {
    if (this.data.busy) return;
    const deliveryNoteNo = this.data.noTicketDeliveryNote.trim();
    const existing = findOpenBatch(this.data.batches, {
      source: 'NO_TICKET',
      deliveryNoteNo,
    });
    if (existing) {
      this.openBatchById(existing.batch_id);
      return;
    }
    const payload = {
      warehouse_id: this.data.warehouseId,
      source: 'NO_TICKET',
    };
    if (deliveryNoteNo) payload.delivery_note_no = deliveryNoteNo;
    if (this.data.noTicketArrivalDate) {
      payload.arrival_date = this.data.noTicketArrivalDate;
    }
    this.setData({ busy: true });
    try {
      const result = await request({
        path: '/shipyard/inbound/receipt-batches',
        method: 'POST',
        data: payload,
      });
      const batchId = result?.batch?.batch_id;
      if (!batchId) throw new Error('批次创建未返回编号，请重试');
      this.openBatchById(batchId);
    } catch (error) {
      wx.showToast({ title: error?.message || '创建无票批次失败', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  onBatchTap(event) {
    if (this.data.busy) return;
    const batchId = event?.currentTarget?.dataset?.id;
    if (!batchId) return;
    this.openBatchById(batchId);
  },

  openBatchById(batchId) {
    if (!batchId) return;
    wx.navigateTo({
      url: `/pages/inbound-scan-work/index?batch_id=${encodeURIComponent(batchId)}`,
    });
  },
});
