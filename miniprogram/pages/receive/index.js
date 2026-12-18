const { request } = require('../../utils/request');
const { requireSession } = require('../../utils/session');
const { formatBeijing } = require('../../utils/time');
const { decorateManifest } = require('../../utils/inbound-scan');
const {
  CATEGORY_STATUS,
  STATUS_LABELS,
  statusClass,
  summaryView,
  visibleManifestsFor,
} = require('../../utils/receive-page');

Page({
  data: {
    session: null,
    warehouseId: 1,
    manifests: [],
    category: 'confirmed',
    visibleManifests: [],
    loading: false,
    busy: false,
    submissionPending: false,
    summary: null,
    summaryUnavailable: false,
    summaryLoading: false,
  },

  onLoad() {
    const session = requireSession();
    if (!session) return;
    this.setData({
      session,
      warehouseId: session.warehouseId,
    });
    this.hasShown = false;
    this.loadManifests();
    this.loadSummary();
  },

  onShow() {
    if (!this.data.session) return;
    if (this.hasShown) {
      this.loadManifests();
      this.loadSummary();
    }
    this.hasShown = true;
  },

  onPullDownRefresh() {
    if (this.data.busy || this.data.submissionPending) {
      wx.stopPullDownRefresh();
      wx.showToast({ title: '正在提交，请等待结果', icon: 'none' });
      return;
    }
    return Promise.all([this.loadManifests(), this.loadSummary()])
      .finally(() => wx.stopPullDownRefresh());
  },

  onCategoryTap(event) {
    const category = event?.currentTarget?.dataset?.category;
    if (!CATEGORY_STATUS[category]) return;
    this.setData({
      category,
      visibleManifests: visibleManifestsFor(this.data.manifests, category),
    });
  },

  async loadManifests() {
    this.setData({ loading: true });
    try {
      const data = await request({
        path: `/shipyard/inbound/manifests?warehouse_id=${this.data.warehouseId}`,
      });
      const manifests = (data.manifests || []).map((item) => decorateManifest({
        ...item,
        status_label: STATUS_LABELS[item.status] || item.status,
        status_class: statusClass(item.status),
        created_at_text: formatBeijing(item.created_at),
      }));
      this.setData({
        manifests,
        visibleManifests: visibleManifestsFor(manifests, this.data.category),
      });
    } catch (error) {
      wx.showToast({ title: error.message, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  // The summary is a convenience banner: a failure flips it into its own
  // fallback state and never blocks the manifest list.
  async loadSummary() {
    this.setData({ summaryLoading: true });
    try {
      const data = await request({
        path: `/shipyard/inbound/summary?warehouse_id=${this.data.warehouseId}`,
      });
      this.setData({ summary: summaryView(data || {}), summaryUnavailable: false });
      return true;
    } catch (error) {
      this.setData({ summaryUnavailable: true });
      return false;
    } finally {
      this.setData({ summaryLoading: false });
    }
  },

  onManifestTap(event) {
    if (this.data.busy || this.data.submissionPending) {
      wx.showToast({ title: '正在提交，请等待结果', icon: 'none' });
      return;
    }
    const manifestId = event?.currentTarget?.dataset?.id;
    if (!manifestId) {
      wx.showToast({ title: '清单参数缺失，请刷新后重试', icon: 'none' });
      return;
    }
    wx.navigateTo({
      url: `/pages/receive-tasks/index?manifest_id=${encodeURIComponent(manifestId)}`,
    });
  },
});
