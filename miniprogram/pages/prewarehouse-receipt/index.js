const { request } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const { formatQuantity } = require('../../utils/quantity');
const {
  buildReceiptPayload,
  decoratePalletGroup,
  describeLoadError,
  describeReceiptError,
  fetchPendingGroups,
  filterGroups,
  hasPrewarehouseReceiptAccess,
  isReceiptConflict,
  receiptDetailView,
  validateReceiptForm,
} = require('../../utils/prewarehouse-receipt');

const GROUPS_PATH = '/shipyard/prewarehouse/pallet-groups';

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

Page({
  data: {
    session: null,
    warehouseId: '',
    canUse: false,
    loading: false,
    error: '',
    keyword: '',
    pendingGroups: [],
    pendingCount: 0,
    visibleGroups: [],
    selectedGroupId: '',
    detailLoading: false,
    detailError: '',
    detail: null,
    items: [],
    canSubmit: false,
    blockedReason: '',
    actualStorageLocation: '',
    note: '',
    locationError: '',
    formError: '',
    submitError: '',
    submitting: false,
    permissionLoading: false,
    permissionRetryable: false,
    draftPreserved: false,
    success: null,
  },

  onLoad() {
    const session = requireSession();
    if (!session) return;
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseReceiptAccess(session);
    const mustConfirmPages = !canUse
      && Boolean(warehouseId)
      && Boolean(session.user)
      && !Array.isArray(session.user.allowed_pages);
    const error = !canUse && !mustConfirmPages
      ? (warehouseId ? '当前账号没有该作业权限' : '请先选择仓库')
      : '';
    this.groupsSeq = 0;
    this.detailSeq = 0;
    this.submitSeq = 0;
    this.permissionSeq = 0;
    this.setData({
      session,
      warehouseId,
      canUse,
      error,
      permissionLoading: mustConfirmPages,
      permissionRetryable: false,
    });
    if (mustConfirmPages) return this.loadPagePermissions();
  },

  onShow() {
    if (!this.data.canUse || this.data.submitting) return;
    return this.loadGroups();
  },

  async loadPagePermissions() {
    if (!this.data.session?.user) return;
    const seq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = seq;
    this.setData({
      permissionLoading: true,
      permissionRetryable: false,
      canUse: false,
      error: '',
    });
    try {
      const data = await request({ path: '/auth/me' });
      if (seq !== this.permissionSeq) return;
      if (!Array.isArray(data?.allowed_pages)) {
        this.setData({
          permissionLoading: false,
          permissionRetryable: true,
          error: '未能确认当前账号的作业权限，请重试',
        });
        return;
      }
      const current = this.data.session;
      const next = saveSession({
        ...current,
        user: {
          ...current.user,
          allowed_pages: data.allowed_pages,
        },
      });
      const warehouseId = cleanText(next.warehouseId);
      const canUse = hasPrewarehouseReceiptAccess(next);
      this.setData({
        session: next,
        warehouseId,
        canUse,
        error: canUse
          ? ''
          : (warehouseId ? '当前账号没有该作业权限' : '请先选择仓库'),
        permissionLoading: false,
        permissionRetryable: false,
      });
      if (canUse) await this.loadGroups();
    } catch {
      if (seq !== this.permissionSeq) return;
      this.setData({
        permissionLoading: false,
        permissionRetryable: true,
        canUse: false,
        error: '无法确认当前账号的作业权限，请重试',
      });
    }
  },

  onUnload() {
    this.groupsSeq = (this.groupsSeq || 0) + 1;
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.submitSeq = (this.submitSeq || 0) + 1;
    this.permissionSeq = (this.permissionSeq || 0) + 1;
  },

  async onPullDownRefresh() {
    if (!this.data.canUse || this.data.submitting) {
      if (wx.stopPullDownRefresh) wx.stopPullDownRefresh();
      return;
    }
    try {
      await this.loadGroups();
      if (this.data.selectedGroupId && this.data.detail) {
        await this.loadSelectedGroup({
          preserveInputs: true,
          preserveSubmitError: true,
        });
      }
    } finally {
      if (wx.stopPullDownRefresh) wx.stopPullDownRefresh();
    }
  },

  async loadGroups() {
    if (!this.data.canUse || this.data.submitting) return;
    const seq = (this.groupsSeq || 0) + 1;
    this.groupsSeq = seq;
    this.setData({ loading: true, error: '' });
    try {
      const groups = await fetchPendingGroups(({ limit, offset }) => request({
        path: `${GROUPS_PATH}?warehouse_id=${encodeURIComponent(this.data.warehouseId)}`
          + `&limit=${limit}&offset=${offset}`,
      }));
      if (seq !== this.groupsSeq) return;
      const pendingGroups = groups.map(decoratePalletGroup);
      this.setData({
        loading: false,
        error: '',
        pendingGroups,
        pendingCount: pendingGroups.length,
        visibleGroups: filterGroups(pendingGroups, this.data.keyword),
      });
    } catch (error) {
      if (seq !== this.groupsSeq) return;
      this.setData({
        loading: false,
        error: describeLoadError(error, '读取待实收托盘失败'),
      });
    }
  },

  onRetry() {
    if (this.data.permissionRetryable && !this.data.canUse) {
      return this.loadPagePermissions();
    }
    return this.loadGroups();
  },

  onSearchInput(event) {
    const keyword = event?.detail?.value || '';
    this.setData({
      keyword,
      visibleGroups: filterGroups(this.data.pendingGroups, keyword),
    });
  },

  onSearchClear() {
    this.setData({
      keyword: '',
      visibleGroups: filterGroups(this.data.pendingGroups, ''),
    });
  },

  onGroupTap(event) {
    return this.openGroup(event?.currentTarget?.dataset?.id);
  },

  async openGroup(groupId) {
    const id = cleanText(groupId);
    if (!id || !this.data.canUse || this.data.submitting) return;
    this.submitSeq = (this.submitSeq || 0) + 1;
    this.setData({
      selectedGroupId: id,
      detail: null,
      detailLoading: true,
      detailError: '',
      items: [],
      canSubmit: false,
      blockedReason: '',
      actualStorageLocation: '',
      note: '',
      locationError: '',
      formError: '',
      submitError: '',
      submitting: false,
      draftPreserved: false,
      success: null,
    });
    await this.loadSelectedGroup({
      preserveInputs: false,
      preserveSubmitError: false,
    });
  },

  async loadSelectedGroup(options = {}) {
    const groupId = cleanText(this.data.selectedGroupId);
    if (!groupId || !this.data.canUse || this.data.submitting) return;
    const seq = (this.detailSeq || 0) + 1;
    this.detailSeq = seq;
    const patch = {
      selectedGroupId: groupId,
      detailLoading: true,
      detailError: '',
    };
    if (!options.preserveSubmitError) patch.submitError = '';
    if (!options.preserveInputs) {
      patch.actualStorageLocation = '';
      patch.note = '';
    }
    this.setData(patch);
    try {
      const payload = await request({
        path: `${GROUPS_PATH}/${encodeURIComponent(groupId)}`,
      });
      if (seq !== this.detailSeq) return;
      const view = receiptDetailView(payload);
      let items = view.items;
      if (options.preserveInputs) {
        const previous = new Map(
          (this.data.items || []).map((item) => [item.item_id, item.actual_quantity]),
        );
        items = items.map((item) => (
          previous.has(item.item_id)
            ? { ...item, actual_quantity: previous.get(item.item_id) }
            : item
        ));
      }
      this.setData({
        detail: view.detail,
        items,
        canSubmit: view.canSubmit,
        blockedReason: view.blockReason,
        draftPreserved: Boolean(options.preserveInputs),
        detailLoading: false,
        detailError: '',
      });
    } catch (error) {
      if (seq !== this.detailSeq) return;
      this.setData({
        detailLoading: false,
        detailError: describeLoadError(error, '读取托盘组明细失败'),
      });
    }
  },

  onDetailRetry() {
    return this.loadSelectedGroup({
      preserveInputs: true,
      preserveSubmitError: true,
    });
  },

  onQuantityInput(event) {
    if (this.data.submitting) return;
    const index = Number(event?.currentTarget?.dataset?.index);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.items.length) return;
    const value = String(event?.detail?.value ?? '');
    const items = this.data.items.map((item, itemIndex) => (
      itemIndex === index
        ? { ...item, actual_quantity: value, error: '' }
        : item
    ));
    this.setData({
      items,
      formError: '',
      submitError: '',
    });
  },

  onLocationInput(event) {
    if (this.data.submitting) return;
    this.setData({
      actualStorageLocation: String(event?.detail?.value ?? ''),
      locationError: '',
      formError: '',
      submitError: '',
    });
  },

  onNoteInput(event) {
    if (this.data.submitting) return;
    this.setData({
      note: String(event?.detail?.value ?? ''),
      submitError: '',
    });
  },

  async submitReceipt() {
    if (this.data.submitting || this.data.detailLoading) return;
    const groupId = cleanText(this.data.selectedGroupId);
    if (!groupId || !this.data.detail || !this.data.canSubmit) return;

    const validation = validateReceiptForm(
      this.data.items,
      this.data.actualStorageLocation,
    );
    const itemErrors = new Map(
      validation.errors
        .filter((error) => error.field === 'actual_quantity')
        .map((error) => [error.index, error.message]),
    );
    const locationError = validation.errors
      .find((error) => error.field === 'actual_storage_location')?.message || '';
    const checkedItems = this.data.items.map((item, index) => ({
      ...item,
      error: itemErrors.get(index) || '',
    }));
    if (!validation.ok) {
      this.setData({
        items: checkedItems,
        locationError,
        formError: validation.errors.map((error) => error.message).join('；'),
        submitError: '',
      });
      return;
    }

    const payload = buildReceiptPayload(
      checkedItems,
      this.data.actualStorageLocation,
      this.data.note,
    );
    const submissionSeq = (this.submitSeq || 0) + 1;
    this.submitSeq = submissionSeq;
    this.setData({
      items: checkedItems,
      submitting: true,
      formError: '',
      locationError: '',
      submitError: '',
    });
    try {
      const response = await request({
        path: `${GROUPS_PATH}/${encodeURIComponent(groupId)}/receipts`,
        method: 'POST',
        data: payload,
      });
      if (
        submissionSeq !== this.submitSeq
        || cleanText(this.data.selectedGroupId) !== groupId
      ) return;
      const view = receiptDetailView(response);
      const group = view.detail.pallet_group;
      const receipt = view.detail.receipt || {};
      const pendingGroups = this.data.pendingGroups.filter(
        (item) => item.group_id !== groupId,
      );
      this.setData({
        pendingGroups,
        pendingCount: pendingGroups.length,
        visibleGroups: filterGroups(pendingGroups, this.data.keyword),
        success: {
          group_id: group.group_id || groupId,
          ship_no: group.ship_no || '',
          pallet_no: group.pallet_no || '',
          actual_storage_location: receipt.actual_storage_location
            || cleanText(this.data.actualStorageLocation),
          actual_quantity_total_text: group.actual_quantity_total_text
            || formatQuantity(group.actual_quantity_total),
          inventory_quantity_total_text: group.inventory_quantity_total_text || '—',
          difference_quantity_total_text: group.difference_quantity_total_text || '—',
        },
        selectedGroupId: '',
        detail: null,
        detailLoading: false,
        detailError: '',
        items: [],
        canSubmit: false,
        blockedReason: '',
        actualStorageLocation: '',
        note: '',
        locationError: '',
        formError: '',
        submitError: '',
        submitting: false,
        draftPreserved: false,
      });
      await this.loadGroups();
    } catch (error) {
      if (
        submissionSeq !== this.submitSeq
        || cleanText(this.data.selectedGroupId) !== groupId
      ) return;
      this.setData({
        submitting: false,
        submitError: describeReceiptError(error),
      });
      if (isReceiptConflict(error) && this.data.selectedGroupId === groupId) {
        await this.loadSelectedGroup({
          preserveInputs: true,
          preserveSubmitError: true,
        });
        await this.loadGroups();
      }
    }
  },

  continueAfterSuccess() {
    this.setData({ success: null });
  },

  backToHome() {
    wx.reLaunch({ url: '/pages/home/index' });
  },
});
