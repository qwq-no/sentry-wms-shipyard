const { request, upload } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  allocationSelectionSummary,
  buildConfirmationPayload,
  buildOutboundCandidatesPath,
  buildOutboundConfirmationPath,
  buildOutboundLabelPhotoUploadPath,
  buildOutboundOrderPath,
  buildOutboundOrdersPath,
  canWritePrewarehouseOutbound,
  decorateOutboundCandidate,
  decorateOutboundLine,
  decorateOutboundOrder,
  decorateOutboundPhoto,
  describeOutboundConflict,
  describeOutboundError,
  errorStatus,
  generateClientRequestId,
  hasPrewarehouseOutboundAccess,
  isAmbiguousOutboundSubmitError,
  mergeUniqueOutboundOrders,
  needsPrewarehouseOutboundPermission,
  normalizeOutboundOrderPage,
  outboundConflictReason,
  outboundErrorData,
  validateSpecAllocations,
} = require('../../utils/prewarehouse-outbound');

const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 'PENDING', label: '待出库' },
  { value: 'PARTIAL', label: '部分出库' },
  { value: 'COMPLETED', label: '已出库' },
];

const PULL_DOWN_DRAFT_BLOCKED_MESSAGE = '当前有出库草稿，请先完成或返回';

const EMPTY_LIST_STATE = {
  orders: [],
  total: 0,
  offset: 0,
  hasMore: false,
  listLoading: false,
  listLoadingMore: false,
  listError: '',
  listMoreError: '',
};

const EMPTY_DETAIL_STATE = {
  detailOrderId: '',
  detail: null,
  detailLoading: false,
  detailError: '',
  detailRefreshError: '',
};

function emptyInteractionPatch() {
  return {
    selectedLineId: '',
    candidate: null,
    candidateLine: null,
    candidateLoading: false,
    candidateError: '',
    candidateNotice: '',
    draftPhotos: [],
    pendingPhotoPath: '',
    uploading: false,
    uploadError: '',
    photoError: '',
    submitting: false,
    submissionLocked: false,
    resyncing: false,
    lastSubmittedPayload: null,
    clientRequestId: '',
    submitError: '',
    successMessage: '',
    allocationTotalText: '—',
    selectedAllocationCount: 0,
  };
}

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

// A line tap, an unfinished candidate, any local photo evidence or an
// unresolved request belongs to one outbound interaction. Pull-down must not
// reload only half of that interaction or clear the draft behind it.
function hasUnfinishedOutboundInteraction(state) {
  const draftPhotos = Array.isArray(state?.draftPhotos) ? state.draftPhotos : [];
  return Boolean(
    cleanText(state?.selectedLineId)
    || state?.candidate
    || state?.candidateLine
    || draftPhotos.length
    || cleanText(state?.pendingPhotoPath)
    || state?.candidateLoading
    || state?.uploading
    || state?.submitting
    || state?.resyncing
    || state?.submissionLocked
    || state?.lastSubmittedPayload
    || cleanText(state?.clientRequestId),
  );
}

function isChooseMediaCancel(error) {
  const message = cleanText(error?.errMsg || error?.message).toLowerCase();
  return message.includes('cancel');
}

function accessErrorText(warehouseId, session) {
  if (!warehouseId) return '请先选择仓库';
  if (!session?.user) return '当前账号无可查看权限';
  return '当前账号无可查看权限';
}

// Derived WXML flags are always rebuilt from one state object so disabled
// buttons and handlers agree, including while an upload or confirmation runs.
function deriveUiFlags(state) {
  const candidate = state.candidate;
  const candidateLine = state.candidateLine;
  const resyncing = Boolean(state.resyncing);
  const submitting = Boolean(state.submitting);
  const uploading = Boolean(state.uploading);
  const candidateLoading = Boolean(state.candidateLoading);
  const locked = Boolean(state.submissionLocked);
  const lineOpen = Boolean(
    candidateLine
    && (candidateLine.status === 'PENDING' || candidateLine.status === 'PARTIAL'),
  );
  const active = Boolean(
    state.canUse
    && state.canWrite
    && candidate
    && candidate.has_stock
    && lineOpen
    && !submitting
    && !uploading
    && !candidateLoading
    && !resyncing
    && !locked
    && !state.detailLoading
    && !state.detailError
    && state.detail?.withdrawn !== true,
  );
  const navigationDisabled = Boolean(
    submitting || uploading || candidateLoading || locked || resyncing,
  );
  const confirmDisabled = locked
    ? Boolean(submitting || resyncing)
    : !active;
  return {
    editDisabled: !(active && candidate.mode === 'SPEC'),
    photoButtonDisabled: !active,
    retryPhotoDisabled: !(active && Boolean(state.pendingPhotoPath)),
    photoRemoveDisabled: !active,
    confirmDisabled,
    reconcileDisabled: !(locked && !submitting && !resyncing),
    navigationDisabled,
    candidateRetryDisabled: Boolean(submitting || uploading || resyncing || candidateLoading),
    filterDisabled: navigationDisabled || Boolean(state.listLoading || state.listLoadingMore),
    orderTapDisabled: navigationDisabled || Boolean(state.listLoading),
    refreshDisabled: navigationDisabled || Boolean(state.listLoading || state.detailLoading),
  };
}

function detailWithLatestLine(detail, latestLine) {
  if (!detail || !latestLine) return detail;
  return {
    ...detail,
    lines: detail.lines.map((line) => (
      line.line_id === latestLine.line_id ? latestLine : line
    )),
  };
}

Page({
  data: {
    session: null,
    warehouseId: '',
    canUse: false,
    canWrite: false,
    permissionLoading: false,
    permissionRetryable: false,
    accessError: '',
    statusOptions: STATUS_OPTIONS,
    statusIndex: 0,
    statusFilter: '',
    statusFilterLabel: '全部状态',
    ...EMPTY_LIST_STATE,
    ...EMPTY_DETAIL_STATE,
    ...emptyInteractionPatch(),
    editDisabled: true,
    photoButtonDisabled: true,
    retryPhotoDisabled: true,
    photoRemoveDisabled: true,
    confirmDisabled: true,
    reconcileDisabled: true,
    navigationDisabled: false,
    candidateRetryDisabled: false,
    filterDisabled: false,
    orderTapDisabled: false,
    refreshDisabled: false,
  },

  onLoad() {
    this.permissionSeq = 0;
    this.listSeq = 0;
    this.detailSeq = 0;
    this.viewSeq = 0;
    this.lineSeq = 0;
    this.candidateSeq = 0;
    this.uploadSeq = 0;
    this.confirmSeq = 0;
    this.reconcileSeq = 0;
    const session = requireSession();
    if (!session) return undefined;
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseOutboundAccess(session);
    const mustConfirm = needsPrewarehouseOutboundPermission(session);
    this.applyPatch({
      session,
      warehouseId,
      canUse,
      canWrite: canUse && canWritePrewarehouseOutbound(session),
      permissionLoading: mustConfirm,
      permissionRetryable: false,
      accessError: canUse || mustConfirm
        ? ''
        : accessErrorText(warehouseId, session),
    });
    if (mustConfirm) return this.loadPagePermissions();
    return undefined;
  },

  async onShow() {
    const session = requireSession();
    if (!session) return undefined;
    const warehouseId = cleanText(session.warehouseId);
    if (warehouseId !== cleanText(this.data.warehouseId)) {
      this.invalidateAllRequests();
      const canUse = hasPrewarehouseOutboundAccess(session);
      const mustConfirm = needsPrewarehouseOutboundPermission(session);
      this.setData({
        ...EMPTY_LIST_STATE,
        ...EMPTY_DETAIL_STATE,
        ...emptyInteractionPatch(),
        statusIndex: 0,
        statusFilter: '',
        statusFilterLabel: '全部状态',
        session,
        warehouseId,
        canUse,
        canWrite: canUse && canWritePrewarehouseOutbound(session),
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: canUse || mustConfirm
          ? ''
          : accessErrorText(warehouseId, session),
      });
      this.refreshDerivedFlags();
      if (mustConfirm) return this.loadPagePermissions();
      if (canUse) return this.loadOrders({ reset: true });
      return undefined;
    }
    if (!this.data.canUse) {
      this.applyPatch({
        session,
        canWrite: false,
      });
      return undefined;
    }
    this.applyPatch({
      session,
      canUse: true,
      canWrite: canWritePrewarehouseOutbound(session),
    });
    if (!this.data.detailOrderId
      && !this.data.listLoading
      && !this.data.orders.length
      && !this.data.listError) {
      return this.loadOrders({ reset: true });
    }
    return undefined;
  },

  onUnload() {
    this.invalidateAllRequests();
  },

  invalidateAllRequests() {
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.listSeq = (this.listSeq || 0) + 1;
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.viewSeq = (this.viewSeq || 0) + 1;
    this.lineSeq = (this.lineSeq || 0) + 1;
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.confirmSeq = (this.confirmSeq || 0) + 1;
    this.reconcileSeq = (this.reconcileSeq || 0) + 1;
  },

  invalidateViewRequests() {
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.viewSeq = (this.viewSeq || 0) + 1;
    this.lineSeq = (this.lineSeq || 0) + 1;
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.confirmSeq = (this.confirmSeq || 0) + 1;
    this.reconcileSeq = (this.reconcileSeq || 0) + 1;
  },

  refreshDerivedFlags() {
    this.setData(deriveUiFlags(this.data));
  },

  applyPatch(patch) {
    const next = { ...this.data, ...patch };
    this.setData({ ...patch, ...deriveUiFlags(next) });
  },

  async loadPagePermissions() {
    if (!this.data.session?.user || !cleanText(this.data.warehouseId)) return undefined;
    const seq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = seq;
    this.applyPatch({
      permissionLoading: true,
      permissionRetryable: false,
      canUse: false,
      canWrite: false,
      accessError: '',
    });
    try {
      const data = await request({ path: '/auth/me' });
      if (seq !== this.permissionSeq) return undefined;
      if (!Array.isArray(data?.allowed_pages)) {
        this.applyPatch({
          permissionLoading: false,
          permissionRetryable: true,
          canUse: false,
          canWrite: false,
          accessError: '未能确认当前账号的查看权限，请重试',
        });
        return undefined;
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
      const canUse = hasPrewarehouseOutboundAccess(next);
      this.applyPatch({
        session: next,
        warehouseId,
        canUse,
        canWrite: canUse && canWritePrewarehouseOutbound(next),
        permissionLoading: false,
        permissionRetryable: false,
        accessError: canUse ? '' : accessErrorText(warehouseId, next),
      });
      if (canUse) return this.loadOrders({ reset: true });
      return undefined;
    } catch (error) {
      if (seq !== this.permissionSeq) return undefined;
      this.applyPatch({
        permissionLoading: false,
        permissionRetryable: true,
        canUse: false,
        canWrite: false,
        accessError: errorStatus(error) === 403
          ? '当前账号无可查看权限'
          : '无法确认当前账号的查看权限，请重试',
      });
      return undefined;
    }
  },

  onRetryPermission() {
    if (!this.data.permissionRetryable || this.data.canUse) return undefined;
    return this.loadPagePermissions();
  },

  async loadOrders({ reset = true } = {}) {
    if (!this.data.canUse || !cleanText(this.data.warehouseId)) return undefined;
    if (!reset) return this.loadMoreOrders();
    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    const warehouseId = this.data.warehouseId;
    const status = this.data.statusFilter;
    this.applyPatch({
      orders: [],
      total: 0,
      offset: 0,
      hasMore: false,
      listLoading: true,
      listLoadingMore: false,
      listError: '',
      listMoreError: '',
    });
    try {
      const payload = await request({
        path: buildOutboundOrdersPath({
          warehouseId,
          status,
          limit: 50,
          offset: 0,
        }),
      });
      if (seq !== this.listSeq
        || warehouseId !== this.data.warehouseId
        || !this.data.canUse) return undefined;
      const page = normalizeOutboundOrderPage(payload, 0);
      const orders = mergeUniqueOutboundOrders(
        [],
        page.orders.map(decorateOutboundOrder),
      );
      const nextOffset = page.offset + page.orders.length;
      this.applyPatch({
        orders,
        total: page.total,
        offset: nextOffset,
        hasMore: page.orders.length > 0 && nextOffset < page.total,
        listLoading: false,
        listError: '',
      });
      return undefined;
    } catch (error) {
      if (seq !== this.listSeq
        || warehouseId !== this.data.warehouseId
        || !this.data.canUse) return undefined;
      this.applyPatch({
        orders: [],
        total: 0,
        offset: 0,
        hasMore: false,
        listLoading: false,
        listError: describeOutboundError(error, '出库单加载失败，请重试'),
      });
      return undefined;
    }
  },

  async loadMoreOrders() {
    if (!this.data.canUse
      || this.data.listLoading
      || this.data.listLoadingMore
      || !this.data.hasMore) return undefined;
    const seq = this.listSeq || 0;
    const warehouseId = this.data.warehouseId;
    const status = this.data.statusFilter;
    const requestedOffset = this.data.offset;
    this.applyPatch({ listLoadingMore: true, listMoreError: '' });
    try {
      const payload = await request({
        path: buildOutboundOrdersPath({
          warehouseId,
          status,
          limit: 50,
          offset: requestedOffset,
        }),
      });
      if (seq !== this.listSeq
        || warehouseId !== this.data.warehouseId
        || !this.data.canUse) return undefined;
      const page = normalizeOutboundOrderPage(payload, requestedOffset);
      const incoming = page.orders.map(decorateOutboundOrder);
      const orders = mergeUniqueOutboundOrders(this.data.orders, incoming);
      const nextOffset = page.offset + page.orders.length;
      this.applyPatch({
        orders,
        total: page.total,
        offset: nextOffset,
        hasMore: page.orders.length > 0 && nextOffset < page.total,
        listLoadingMore: false,
        listMoreError: '',
      });
      return undefined;
    } catch (error) {
      if (seq !== this.listSeq
        || warehouseId !== this.data.warehouseId
        || !this.data.canUse) return undefined;
      this.applyPatch({
        listLoadingMore: false,
        listMoreError: describeOutboundError(error, '加载更多出库单失败，请重试'),
      });
      return undefined;
    }
  },

  onLoadMore() {
    return this.loadMoreOrders();
  },

  onReachBottom() {
    if (this.data.detailOrderId) return undefined;
    return this.loadMoreOrders();
  },

  async onPullDownRefresh() {
    try {
      if (!this.data.canUse) return undefined;
      if (hasUnfinishedOutboundInteraction(this.data)) {
        if (typeof wx.showToast === 'function') {
          wx.showToast({ title: PULL_DOWN_DRAFT_BLOCKED_MESSAGE, icon: 'none' });
        }
        return undefined;
      }
      if (this.data.detailOrderId) {
        await Promise.all([
          this.loadDetail(this.data.detailOrderId, { preserveInteraction: true }),
          this.loadOrders({ reset: true }),
        ]);
        return undefined;
      }
      await this.loadOrders({ reset: true });
      return undefined;
    } finally {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
    }
  },

  onRetryOrders() {
    if (!this.data.canUse) return undefined;
    return this.loadOrders({ reset: true });
  },

  onRetryLoadMore() {
    return this.loadMoreOrders();
  },

  onStatusChange(event) {
    if (this.data.filterDisabled) return undefined;
    const raw = Number(event?.detail?.value);
    const option = STATUS_OPTIONS[raw];
    if (!option) return undefined;
    this.applyPatch({
      statusIndex: raw,
      statusFilter: option.value,
      statusFilterLabel: option.label,
    });
    return this.loadOrders({ reset: true });
  },

  openDetail(orderId) {
    const normalized = cleanText(orderId);
    if (!this.data.canUse || this.data.orderTapDisabled || !normalized) return undefined;
    this.invalidateViewRequests();
    this.setData({
      detailOrderId: normalized,
      detail: null,
      detailLoading: true,
      detailError: '',
      detailRefreshError: '',
      ...emptyInteractionPatch(),
    });
    this.refreshDerivedFlags();
    return this.loadDetail(normalized, { opening: true });
  },

  onOrderTap(event) {
    return this.openDetail(event?.currentTarget?.dataset?.id);
  },

  async loadDetail(orderId, { opening = false, preserveInteraction = false } = {}) {
    if (!this.data.canUse || !cleanText(orderId)) return undefined;
    const seq = (this.detailSeq || 0) + 1;
    this.detailSeq = seq;
    const viewSeq = this.viewSeq;
    const warehouseId = this.data.warehouseId;
    this.applyPatch({
      detailLoading: true,
      detailError: '',
      detailRefreshError: '',
      ...(opening ? { detail: null } : {}),
    });
    try {
      const payload = await request({ path: buildOutboundOrderPath(orderId) });
      if (seq !== this.detailSeq
        || viewSeq !== this.viewSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId) return undefined;
      const detail = decorateOutboundOrder(payload);
      this.applyPatch({
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
        ...(detail.withdrawn === true ? emptyInteractionPatch() : {}),
      });
      return undefined;
    } catch (error) {
      if (seq !== this.detailSeq
        || viewSeq !== this.viewSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId) return undefined;
      const message = describeOutboundError(error, '出库单详情加载失败，请重试');
      if (preserveInteraction && this.data.detail) {
        this.applyPatch({
          detailLoading: false,
          detailRefreshError: `刷新详情失败：${message}。已保留当前页面和已有内容。`,
        });
        return undefined;
      }
      this.applyPatch({
        detailLoading: false,
        detail: null,
        detailError: message,
      });
      return undefined;
    }
  },

  onDetailRefreshRetry() {
    const orderId = cleanText(this.data.detailOrderId);
    if (!this.data.canUse || !orderId || this.data.navigationDisabled) return undefined;
    if (hasUnfinishedOutboundInteraction(this.data)) {
      if (typeof wx.showToast === 'function') {
        wx.showToast({ title: PULL_DOWN_DRAFT_BLOCKED_MESSAGE, icon: 'none' });
      }
      return undefined;
    }
    return this.loadDetail(orderId, { preserveInteraction: true });
  },

  onDetailRetry() {
    const orderId = cleanText(this.data.detailOrderId);
    if (!this.data.canUse || !orderId || this.data.navigationDisabled) return undefined;
    // A failed non-destructive refresh leaves the displayed detail in place.
    // Never fall through to clearing its selection/photos/drafts from here.
    if (this.data.detail) return this.onDetailRefreshRetry();
    this.invalidateViewRequests();
    this.setData({
      detail: null,
      detailLoading: true,
      detailError: '',
      ...emptyInteractionPatch(),
    });
    this.refreshDerivedFlags();
    return this.loadDetail(orderId, { opening: true });
  },

  closeDetail() {
    if (this.data.navigationDisabled) return undefined;
    this.invalidateViewRequests();
    this.setData({
      ...EMPTY_DETAIL_STATE,
      ...emptyInteractionPatch(),
    });
    this.refreshDerivedFlags();
    return undefined;
  },

  backToHome() {
    if (this.data.navigationDisabled) return undefined;
    wx.reLaunch({ url: '/pages/home/index' });
    return undefined;
  },

  openLogistics() {
    if (!this.data.canUse || this.data.navigationDisabled) return undefined;
    wx.navigateTo({ url: '/pages/prewarehouse-outbound-logistics/index' });
    return undefined;
  },

  onLineOutboundTap(event) {
    const lineId = cleanText(event?.currentTarget?.dataset?.id);
    if (!this.data.canUse
      || !this.data.canWrite
      || this.data.detail?.withdrawn === true
      || this.data.navigationDisabled
      || !lineId) return undefined;
    if (this.data.selectedLineId === lineId
      && (this.data.candidate || this.data.candidateError)) return undefined;
    const line = (this.data.detail?.lines || [])
      .find((item) => item.line_id === lineId);
    if (!line || line.status === 'COMPLETED') return undefined;
    this.lineSeq = (this.lineSeq || 0) + 1;
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.confirmSeq = (this.confirmSeq || 0) + 1;
    this.setData({
      ...emptyInteractionPatch(),
      selectedLineId: lineId,
      candidateLoading: true,
      clientRequestId: generateClientRequestId(),
    });
    this.refreshDerivedFlags();
    return this.fetchLineCandidate(lineId);
  },

  async fetchLineCandidate(lineId) {
    const normalized = cleanText(lineId);
    const orderId = cleanText(this.data.detailOrderId);
    if (!this.data.canUse || !this.data.canWrite
      || this.data.detail?.withdrawn === true
      || !normalized || !orderId) {
      return undefined;
    }
    const seq = (this.candidateSeq || 0) + 1;
    this.candidateSeq = seq;
    const viewSeq = this.viewSeq;
    const lineSeq = this.lineSeq;
    const warehouseId = this.data.warehouseId;
    this.applyPatch({
      candidateLoading: true,
      candidateError: '',
      candidate: null,
      candidateLine: null,
      allocationTotalText: '—',
      selectedAllocationCount: 0,
    });
    try {
      const payload = await request({
        path: buildOutboundCandidatesPath(orderId, normalized),
      });
      if (seq !== this.candidateSeq
        || viewSeq !== this.viewSeq
        || lineSeq !== this.lineSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId
        || this.data.selectedLineId !== normalized) return undefined;
      const mode = cleanText(payload?.mode).toUpperCase();
      if (!payload?.line || (mode !== 'PALLET' && mode !== 'SPEC')) {
        this.applyPatch({
          candidateLoading: false,
          candidate: null,
          candidateLine: null,
          candidateError: '候选响应不完整，请重试',
        });
        return undefined;
      }
      const candidate = decorateOutboundCandidate(payload);
      const candidateLine = decorateOutboundLine(payload.line);
      this.applyPatch({
        candidate,
        candidateLine,
        candidateLoading: false,
        candidateError: '',
        candidateNotice: '',
        detail: detailWithLatestLine(this.data.detail, candidateLine),
        detailRefreshError: '',
        allocationTotalText: '—',
        selectedAllocationCount: 0,
      });
      return undefined;
    } catch (error) {
      if (seq !== this.candidateSeq
        || viewSeq !== this.viewSeq
        || lineSeq !== this.lineSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId
        || this.data.selectedLineId !== normalized) return undefined;
      this.applyPatch({
        candidateLoading: false,
        candidate: null,
        candidateLine: null,
        candidateError: describeOutboundError(error, '候选加载失败，请重试'),
      });
      return undefined;
    }
  },

  onRetryCandidate() {
    if (!this.data.selectedLineId || this.data.candidateRetryDisabled) return undefined;
    return this.fetchLineCandidate(this.data.selectedLineId);
  },

  onCandidateSelectionChange(event) {
    if (this.data.editDisabled || this.data.candidate?.mode !== 'SPEC') return undefined;
    const key = cleanText(event?.currentTarget?.dataset?.key);
    const values = Array.isArray(event?.detail?.value) ? event.detail.value : [];
    const checked = values.includes('selected');
    let found = false;
    const rows = this.data.candidate.candidates.map((row) => {
      if (row.key !== key) return { ...row, quantity_error: '' };
      found = true;
      return {
        ...row,
        selected: checked,
        quantity: checked ? row.quantity : '',
        quantity_error: '',
      };
    });
    if (!found) return undefined;
    const summary = allocationSelectionSummary(rows);
    this.applyPatch({
      candidate: { ...this.data.candidate, candidates: rows },
      selectedAllocationCount: summary.selectedCount,
      allocationTotalText: summary.totalText,
      clientRequestId: generateClientRequestId(),
      lastSubmittedPayload: null,
      submitError: '',
      photoError: '',
      candidateNotice: '',
      successMessage: '',
    });
    return undefined;
  },

  onAllocationQuantityInput(event) {
    if (this.data.editDisabled || this.data.candidate?.mode !== 'SPEC') return undefined;
    const key = cleanText(event?.currentTarget?.dataset?.key);
    const value = event?.detail?.value;
    const quantity = value === null || value === undefined ? '' : String(value);
    let found = false;
    const rows = this.data.candidate.candidates.map((row) => {
      if (row.key !== key) return row;
      found = true;
      return { ...row, quantity, quantity_error: '' };
    });
    if (!found) return undefined;
    const summary = allocationSelectionSummary(rows);
    this.applyPatch({
      candidate: { ...this.data.candidate, candidates: rows },
      selectedAllocationCount: summary.selectedCount,
      allocationTotalText: summary.totalText,
      clientRequestId: generateClientRequestId(),
      lastSubmittedPayload: null,
      submitError: '',
      photoError: '',
      candidateNotice: '',
      successMessage: '',
    });
    return undefined;
  },

  isUploadCurrent(tokens, seq) {
    return seq === this.uploadSeq
      && tokens.viewSeq === this.viewSeq
      && tokens.lineSeq === this.lineSeq
      && tokens.warehouseId === this.data.warehouseId
      && tokens.orderId === this.data.detailOrderId
      && tokens.lineId === this.data.selectedLineId;
  },

  async onChoosePhoto() {
    if (this.data.photoButtonDisabled
      || this.data.detail?.withdrawn === true) return undefined;
    const tokens = {
      viewSeq: this.viewSeq,
      lineSeq: this.lineSeq,
      warehouseId: this.data.warehouseId,
      orderId: this.data.detailOrderId,
      lineId: this.data.selectedLineId,
    };
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    this.applyPatch({
      uploading: true,
      uploadError: '',
      photoError: '',
      submitError: '',
      successMessage: '',
    });
    let filePath = '';
    try {
      const media = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['original'],
        camera: 'back',
      });
      if (!this.isUploadCurrent(tokens, seq)) return undefined;
      filePath = cleanText(media?.tempFiles?.[0]?.tempFilePath);
      if (!filePath) {
        this.applyPatch({ uploading: false, uploadError: '未选择现场出库照片' });
        return undefined;
      }
      this.applyPatch({ pendingPhotoPath: filePath });
    } catch (error) {
      if (!this.isUploadCurrent(tokens, seq)) return undefined;
      this.applyPatch({
        uploading: false,
        ...(isChooseMediaCancel(error)
          ? {}
          : { uploadError: '未能取得现场照片，请重试' }),
      });
      return undefined;
    }
    return this.performPhotoUpload(filePath, tokens, seq);
  },

  async onRetryUploadPhoto() {
    if (this.data.retryPhotoDisabled
      || this.data.detail?.withdrawn === true
      || !cleanText(this.data.pendingPhotoPath)) {
      return undefined;
    }
    const tokens = {
      viewSeq: this.viewSeq,
      lineSeq: this.lineSeq,
      warehouseId: this.data.warehouseId,
      orderId: this.data.detailOrderId,
      lineId: this.data.selectedLineId,
    };
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    this.applyPatch({ uploading: true, uploadError: '', photoError: '', submitError: '' });
    return this.performPhotoUpload(this.data.pendingPhotoPath, tokens, seq);
  },

  async performPhotoUpload(filePath, tokens, seq) {
    if (this.data.detail?.withdrawn === true) return undefined;
    try {
      const payload = await upload({
        path: buildOutboundLabelPhotoUploadPath(tokens.orderId),
        filePath,
        timeout: 45000,
      });
      if (!this.isUploadCurrent(tokens, seq)) return undefined;
      const rawPhoto = payload?.photo || {};
      const photoId = cleanText(rawPhoto.photo_id);
      if (!photoId) throw new Error('照片上传结果缺少照片标识');
      const newPhoto = {
        ...decorateOutboundPhoto(rawPhoto),
        photo_id: photoId,
        preview_path: filePath,
      };
      const oldPhotos = Array.isArray(this.data.draftPhotos)
        ? this.data.draftPhotos
        : [];
      const draftPhotos = oldPhotos.some((photo) => photo.photo_id === photoId)
        ? oldPhotos
        : [...oldPhotos, newPhoto];
      this.applyPatch({
        uploading: false,
        uploadError: '',
        pendingPhotoPath: '',
        draftPhotos,
        photoError: '',
        submitError: '',
        clientRequestId: generateClientRequestId(),
        lastSubmittedPayload: null,
      });
      return undefined;
    } catch (error) {
      if (!this.isUploadCurrent(tokens, seq)) return undefined;
      this.applyPatch({
        uploading: false,
        uploadError: describeOutboundError(error, '照片上传失败，请重试'),
      });
      return undefined;
    }
  },

  onRemoveDraftPhoto(event) {
    if (this.data.photoRemoveDisabled) return undefined;
    const photoId = cleanText(event?.currentTarget?.dataset?.id);
    const oldPhotos = Array.isArray(this.data.draftPhotos)
      ? this.data.draftPhotos
      : [];
    const draftPhotos = oldPhotos.filter((photo) => photo.photo_id !== photoId);
    if (draftPhotos.length === oldPhotos.length) return undefined;
    this.applyPatch({
      draftPhotos,
      photoError: '',
      submitError: '',
      clientRequestId: generateClientRequestId(),
      lastSubmittedPayload: null,
    });
    return undefined;
  },

  onConfirmOutbound() {
    if (this.data.submitting || this.data.resyncing) return undefined;
    if (this.data.detail?.withdrawn === true) return undefined;
    if (this.data.submissionLocked) return this.retryUnresolvedConfirmation();
    if (this.data.confirmDisabled) return undefined;
    return this.prepareAndSubmitConfirmation();
  },

  async prepareAndSubmitConfirmation() {
    const candidate = this.data.candidate;
    const candidateLine = this.data.candidateLine;
    if (!this.data.canUse
      || !this.data.canWrite
      || this.data.detail?.withdrawn === true
      || !candidate
      || !candidate.has_stock
      || !candidateLine
      || (candidateLine.status !== 'PENDING' && candidateLine.status !== 'PARTIAL')
      ) return undefined;
    const photoIds = Array.from(new Set(
      (Array.isArray(this.data.draftPhotos) ? this.data.draftPhotos : [])
        .map((photo) => cleanText(photo?.photo_id))
        .filter(Boolean),
    ));
    if (!photoIds.length) {
      this.applyPatch({
        photoError: '请至少拍照上传一张本单整张现场出库照片',
        submitError: '请先拍照上传本单出库原照，再确认出库',
      });
      return undefined;
    }
    let allocations = [];
    if (candidate.mode === 'SPEC') {
      const validation = validateSpecAllocations(
        candidate.candidates,
        candidateLine.remaining_quantity,
      );
      if (!validation.ok) {
        const byKey = new Map();
        for (const error of validation.errors) {
          if (error.field === 'candidate_quantity' && error.key) {
            byKey.set(error.key, error.message);
          }
        }
        const rows = candidate.candidates.map((row) => ({
          ...row,
          quantity_error: byKey.get(row.key) || '',
        }));
        const summary = allocationSelectionSummary(rows);
        this.applyPatch({
          candidate: { ...candidate, candidates: rows },
          selectedAllocationCount: summary.selectedCount,
          allocationTotalText: summary.totalText,
          submitError: validation.errors[0]?.message || '请修正本次出库数量',
        });
        return undefined;
      }
      allocations = validation.allocations;
    }
    const key = cleanText(this.data.clientRequestId) || generateClientRequestId();
    const payload = buildConfirmationPayload({
      mode: candidate.mode,
      clientRequestId: key,
      labelPhotoIds: photoIds,
      allocations,
    });
    return this.sendConfirmationPayload(payload);
  },

  async sendConfirmationPayload(payload) {
    const orderId = cleanText(this.data.detailOrderId);
    const lineId = cleanText(this.data.selectedLineId);
    if (!orderId || !lineId || !payload?.client_request_id
      || this.data.detail?.withdrawn === true) return undefined;
    const seq = (this.confirmSeq || 0) + 1;
    this.confirmSeq = seq;
    const tokens = {
      seq,
      viewSeq: this.viewSeq,
      lineSeq: this.lineSeq,
      warehouseId: this.data.warehouseId,
      orderId,
      lineId,
    };
    this.applyPatch({
      submitting: true,
      submitError: '',
      photoError: '',
      clientRequestId: payload.client_request_id,
      lastSubmittedPayload: payload,
    });
    try {
      const data = await request({
        path: buildOutboundConfirmationPath(orderId, lineId),
        method: 'POST',
        data: payload,
      });
      if (seq !== this.confirmSeq
        || tokens.viewSeq !== this.viewSeq
        || tokens.lineSeq !== this.lineSeq
        || tokens.warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId
        || this.data.selectedLineId !== lineId) return undefined;
      await this.applyConfirmationSuccess(data);
      return undefined;
    } catch (error) {
      if (seq !== this.confirmSeq
        || tokens.viewSeq !== this.viewSeq
        || tokens.lineSeq !== this.lineSeq
        || tokens.warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId
        || this.data.selectedLineId !== lineId) return undefined;
      await this.handleConfirmationError(error, payload, tokens);
      return undefined;
    }
  },

  async handleConfirmationError(error, payload, tokens) {
    const status = errorStatus(error);
    if (status === 409) {
      if (outboundConflictReason(error) === 'ORDER_WITHDRAWN') {
        await this.resyncAfterWithdrawn(tokens);
        return;
      }
      await this.resyncAfterConflict(error, tokens);
      return;
    }
    if (status === 422) {
      this.applyPatch({
        submitting: false,
        submissionLocked: false,
        resyncing: false,
        lastSubmittedPayload: null,
        submitError: describeOutboundError(error, '确认出库失败，请核对本次内容后重试'),
      });
      return;
    }
    if (isAmbiguousOutboundSubmitError(error)) {
      this.applyPatch({
        submitting: false,
        submissionLocked: true,
        resyncing: false,
        clientRequestId: payload.client_request_id,
        lastSubmittedPayload: payload,
        submitError: '结果暂不确定：已保留本次请求号和提交内容。请先点击“重试同一确认请求”，或刷新单据确认是否已成功；确认前不能改选、改数量或更换照片。',
      });
      return;
    }
    this.applyPatch({
      submitting: false,
      submissionLocked: false,
      resyncing: false,
      lastSubmittedPayload: null,
      submitError: describeOutboundError(error, '确认出库失败，请稍后重试'),
    });
  },

  retryUnresolvedConfirmation() {
    const payload = this.data.lastSubmittedPayload;
    if (!this.data.submissionLocked
      || !payload
      || cleanText(payload.client_request_id) !== cleanText(this.data.clientRequestId)) {
      this.applyPatch({
        submitError: '未找到可重试的原始请求，请刷新单据确认结果后再操作。',
      });
      return undefined;
    }
    return this.sendConfirmationPayload(payload);
  },

  async resyncAfterWithdrawn(tokens) {
    const message = describeOutboundConflict('ORDER_WITHDRAWN');
    const detailSeq = (this.detailSeq || 0) + 1;
    this.detailSeq = detailSeq;
    this.lineSeq = (this.lineSeq || 0) + 1;
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.confirmSeq = (this.confirmSeq || 0) + 1;
    this.applyPatch({
      submitting: false,
      submissionLocked: false,
      resyncing: true,
      candidateLoading: false,
      candidate: null,
      candidateLine: null,
      candidateError: '',
      candidateNotice: '',
      submitError: '',
      uploadError: '',
      photoError: '',
      lastSubmittedPayload: null,
      allocationTotalText: '—',
      selectedAllocationCount: 0,
    });
    try {
      const payload = await request({ path: buildOutboundOrderPath(tokens.orderId) });
      if (detailSeq !== this.detailSeq
        || tokens.viewSeq !== this.viewSeq
        || tokens.warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== tokens.orderId) return undefined;
      const detail = decorateOutboundOrder(payload);
      this.setData({
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
        ...emptyInteractionPatch(),
        submitError: message,
      });
      this.refreshDerivedFlags();
      await this.loadOrders({ reset: true });
      return undefined;
    } catch {
      if (detailSeq !== this.detailSeq
        || tokens.viewSeq !== this.viewSeq
        || tokens.warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== tokens.orderId) return undefined;
      this.setData({
        detail: null,
        detailLoading: false,
        detailError: `${message} 最新单据读取失败，请重试刷新详情。`,
        detailRefreshError: '',
        ...emptyInteractionPatch(),
      });
      this.refreshDerivedFlags();
      return undefined;
    }
  },

  async resyncAfterConflict(error, tokens) {
    const message = describeOutboundConflict(outboundConflictReason(error));
    const invalidPhotoId = cleanText(outboundErrorData(error).photo_id);
    const detailSeq = (this.detailSeq || 0) + 1;
    this.detailSeq = detailSeq;
    const candidateSeq = (this.candidateSeq || 0) + 1;
    this.candidateSeq = candidateSeq;
    this.applyPatch({
      submitting: false,
      submissionLocked: false,
      resyncing: true,
      candidateLoading: true,
      candidate: null,
      candidateLine: null,
      candidateError: '',
      candidateNotice: '',
      submitError: '',
      uploadError: '',
      photoError: '',
      lastSubmittedPayload: null,
      allocationTotalText: '—',
      selectedAllocationCount: 0,
    });
    const detailResult = await request({
      path: buildOutboundOrderPath(tokens.orderId),
    }).then((data) => ({ data })).catch((requestError) => ({ error: requestError }));
    const candidateResult = await request({
      path: buildOutboundCandidatesPath(tokens.orderId, tokens.lineId),
    }).then((data) => ({ data })).catch((requestError) => ({ error: requestError }));
    if (detailSeq !== this.detailSeq
      || candidateSeq !== this.candidateSeq
      || tokens.viewSeq !== this.viewSeq
      || tokens.lineSeq !== this.lineSeq
      || tokens.warehouseId !== this.data.warehouseId
      || this.data.detailOrderId !== tokens.orderId
      || this.data.selectedLineId !== tokens.lineId) return;

    if (detailResult.error) {
      this.lineSeq = (this.lineSeq || 0) + 1;
      this.uploadSeq = (this.uploadSeq || 0) + 1;
      this.setData({
        ...emptyInteractionPatch(),
        detail: null,
        detailLoading: false,
        detailError: `${message} 最新单据读取失败，请重试刷新详情。`,
      });
      this.refreshDerivedFlags();
      return;
    }
    const detail = decorateOutboundOrder(detailResult.data);
    if (detail.withdrawn === true) {
      this.lineSeq = (this.lineSeq || 0) + 1;
      this.uploadSeq = (this.uploadSeq || 0) + 1;
      this.confirmSeq = (this.confirmSeq || 0) + 1;
      this.setData({
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
        ...emptyInteractionPatch(),
        submitError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
      });
      this.refreshDerivedFlags();
      await this.loadOrders({ reset: true });
      return;
    }
    const oldPhotos = Array.isArray(this.data.draftPhotos) ? this.data.draftPhotos : [];
    const remainingPhotos = invalidPhotoId
      ? oldPhotos.filter((photo) => photo.photo_id !== invalidPhotoId)
      : oldPhotos;
    if (candidateResult.error) {
      this.applyPatch({
        detail,
        detailRefreshError: '',
        resyncing: false,
        candidateLoading: false,
        candidate: null,
        candidateLine: null,
        candidateError: `${message} 最新候选读取失败，请点击“重试候选”。`,
        draftPhotos: remainingPhotos,
        clientRequestId: generateClientRequestId(),
        submitError: message,
      });
      return;
    }
    const mode = cleanText(candidateResult.data?.mode).toUpperCase();
    if (!candidateResult.data?.line || (mode !== 'PALLET' && mode !== 'SPEC')) {
      this.applyPatch({
        detail,
        detailRefreshError: '',
        resyncing: false,
        candidateLoading: false,
        candidate: null,
        candidateLine: null,
        candidateError: `${message} 最新候选响应不完整，请点击“重试候选”。`,
        draftPhotos: remainingPhotos,
        clientRequestId: generateClientRequestId(),
        submitError: message,
      });
      return;
    }
    const candidate = decorateOutboundCandidate(candidateResult.data);
    const candidateLine = decorateOutboundLine(candidateResult.data.line);
    this.applyPatch({
      detail: detailWithLatestLine(detail, candidateLine),
      detailRefreshError: '',
      candidate,
      candidateLine,
      resyncing: false,
      candidateLoading: false,
      candidateError: '',
      candidateNotice: '',
      submitError: message,
      photoError: invalidPhotoId
        ? '有照片已不可用或已被绑定，已从本次草稿移除，请重新拍照上传。'
        : '',
      draftPhotos: remainingPhotos,
      allocationTotalText: '—',
      selectedAllocationCount: 0,
      clientRequestId: generateClientRequestId(),
      lastSubmittedPayload: null,
    });
  },

  async onReconcileUnknownResult() {
    if (!this.data.submissionLocked
      || this.data.submitting
      || this.data.resyncing) return undefined;
    const orderId = cleanText(this.data.detailOrderId);
    const lineId = cleanText(this.data.selectedLineId);
    const key = cleanText(this.data.clientRequestId);
    if (!orderId || !lineId || !key) return undefined;
    const seq = (this.reconcileSeq || 0) + 1;
    this.reconcileSeq = seq;
    const viewSeq = this.viewSeq;
    const lineSeq = this.lineSeq;
    const warehouseId = this.data.warehouseId;
    this.applyPatch({
      resyncing: true,
      submitError: '正在刷新单据，核对本次确认结果…',
    });
    try {
      const payload = await request({ path: buildOutboundOrderPath(orderId) });
      if (seq !== this.reconcileSeq
        || viewSeq !== this.viewSeq
        || lineSeq !== this.lineSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== orderId
        || this.data.selectedLineId !== lineId) return undefined;
      const detail = decorateOutboundOrder(payload);
      if (detail.withdrawn === true) {
        this.setData({
          detail,
          detailLoading: false,
          detailError: '',
          detailRefreshError: '',
          ...emptyInteractionPatch(),
          submitError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
        });
        this.refreshDerivedFlags();
        await this.loadOrders({ reset: true });
        return undefined;
      }
      const matched = detail.confirmations.some(
        (confirmation) => cleanText(confirmation.client_request_id) === key,
      );
      if (matched) {
        await this.applyConfirmationSuccess(detail);
        return undefined;
      }
      this.applyPatch({
        detail,
        detailRefreshError: '',
        resyncing: false,
        submitError: '刷新后仍未看到这次确认记录；本次请求号和内容继续保留，请点击“重试同一确认请求”核对结果，确认前不能改选或换照片。',
      });
      return undefined;
    } catch (error) {
      if (seq !== this.reconcileSeq
        || viewSeq !== this.viewSeq
        || lineSeq !== this.lineSeq
        || warehouseId !== this.data.warehouseId) return undefined;
      this.applyPatch({
        resyncing: false,
        submitError: `刷新结果失败：${describeOutboundError(error, '请稍后重试')}。本次请求号和内容继续保留，请重试同一确认请求。`,
      });
      return undefined;
    }
  },

  async applyConfirmationSuccess(payload) {
    const detail = decorateOutboundOrder(payload);
    this.lineSeq = (this.lineSeq || 0) + 1;
    this.candidateSeq = (this.candidateSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.confirmSeq = (this.confirmSeq || 0) + 1;
    this.setData({
      detail,
      detailLoading: false,
      detailError: '',
      detailRefreshError: '',
      ...emptyInteractionPatch(),
      successMessage: '出库确认成功，已刷新出库单详情。',
    });
    this.refreshDerivedFlags();
    await this.loadOrders({ reset: true });
  },
});
