const { request } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  canWritePrewarehouseOutbound,
  buildOutboundOrderPath,
  mergeUniqueOutboundOrders,
  needsPrewarehouseOutboundPermission,
} = require('../../utils/prewarehouse-outbound');
const {
  ACTION_DEFINITIONS,
  LIST_PAGE_LIMIT,
  buildLogisticsActionPath,
  buildLogisticsActionPayload,
  buildLogisticsFilterOptions,
  buildOutboundOrdersPath,
  cleanText,
  decorateLogisticsDetail,
  decorateLogisticsOrder,
  deriveLogisticsActions,
  describeLogisticsError,
  filterLogisticsOrders,
  generateClientRequestId,
  hasPrewarehouseOutboundAccess,
  isAmbiguousOutboundSubmitError,
  isLogisticsActionAvailable,
  makePendingAction,
  normalizeLogisticsFilter,
  normalizeLogisticsListPage,
  reconcilePendingAction,
} = require('../../utils/prewarehouse-outbound-logistics');
const { errorStatus } = require('../../utils/prewarehouse-outbound');

const EMPTY_LIST_STATE = {
  orders: [],
  filteredOrders: [],
  total: 0,
  filterOptions: buildLogisticsFilterOptions([], ''),
  statusFilter: '',
  listLoading: false,
  listError: '',
};

const EMPTY_DETAIL_STATE = {
  detailOrderId: '',
  detail: null,
  detailLoading: false,
  detailError: '',
  detailRefreshError: '',
};

function emptyFormPatch() {
  return {
    formAction: '',
    formTitle: '',
    formSubmitLabel: '',
    formNeedsCounterparty: false,
    formIsVoid: false,
    formCounterparty: '',
    formNotes: '',
    formReason: '',
    formError: '',
  };
}

const EMPTY_PENDING_STATE = {
  pendingRequest: null,
};

function accessErrorText(warehouseId, session) {
  if (!warehouseId) return '请先选择仓库';
  if (!session?.user) return '当前账号无可查看权限';
  return '当前账号无可查看权限';
}

function deriveLogisticsUi(state) {
  const submitting = Boolean(state.submitting);
  const pending = state.pendingRequest || null;
  const formOpen = Boolean(state.formAction);
  const detailLoading = Boolean(state.detailLoading);
  const blockedForActions = Boolean(pending)
    || Boolean(state.detailRefreshError);
  return {
    ...deriveLogisticsActions(state.detail, state.canWrite, blockedForActions),
    formOpen,
    submitting,
    pendingTitle: pending?.title || '',
    actionButtonsDisabled: submitting || formOpen || detailLoading,
    formSubmitDisabled: submitting
      || detailLoading
      || Boolean(pending)
      || Boolean(state.detailRefreshError)
      || !formOpen,
    formCancelDisabled: submitting,
    pendingRetryDisabled: submitting || detailLoading || !state.canWrite,
    pendingRefreshDisabled: submitting || detailLoading || !state.canUse,
    listRefreshDisabled: !state.canUse || submitting || Boolean(state.listLoading),
    detailRefreshDisabled: !state.canUse || submitting || detailLoading,
    navigationDisabled: submitting || Boolean(pending),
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
    ...EMPTY_LIST_STATE,
    ...EMPTY_DETAIL_STATE,
    ...emptyFormPatch(),
    ...EMPTY_PENDING_STATE,
    submitting: false,
    submitError: '',
    successMessage: '',
    ...deriveLogisticsUi({
      detail: null,
      canWrite: false,
      canUse: false,
      submitting: false,
      formAction: '',
      detailLoading: false,
      pendingRequest: null,
      detailRefreshError: '',
    }),
  },

  onLoad() {
    this.permissionSeq = 0;
    this.listSeq = 0;
    this.detailSeq = 0;
    this.submitSeq = 0;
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
        ...emptyFormPatch(),
        ...EMPTY_PENDING_STATE,
        submitting: false,
        submitError: '',
        successMessage: '',
      });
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
      if (canUse) return this.loadOrders();
      return undefined;
    }
    const canUse = hasPrewarehouseOutboundAccess(session);
    const canWrite = canUse && canWritePrewarehouseOutbound(session);
    const mustConfirm = needsPrewarehouseOutboundPermission(session);
    if (mustConfirm && this.data.permissionLoading) {
      this.applyPatch({ session });
      return undefined;
    }
    if (!canUse) {
      this.invalidateAllRequests();
      this.setData({
        ...EMPTY_LIST_STATE,
        ...EMPTY_DETAIL_STATE,
        ...emptyFormPatch(),
        ...EMPTY_PENDING_STATE,
        submitting: false,
        submitError: '',
        successMessage: '',
      });
      this.applyPatch({
        session,
        canUse: false,
        canWrite: false,
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: mustConfirm
          ? ''
          : accessErrorText(warehouseId, session),
      });
      if (mustConfirm) return this.loadPagePermissions();
      return undefined;
    }
    const statusPatch = { session, canUse: true, canWrite };
    if (!canWrite && this.data.formAction) {
      Object.assign(statusPatch, emptyFormPatch(), {
        submitError: '当前账号已无办理权限，原操作表单已关闭。',
      });
    }
    this.applyPatch(statusPatch);
    if (this.data.submitting) return undefined;
    const tasks = [this.loadOrders()];
    const orderId = cleanText(this.data.detailOrderId);
    if (orderId) {
      tasks.push(this.loadDetail(orderId, { preserve: true }));
    }
    await Promise.all(tasks);
    return undefined;
  },

  onUnload() {
    this.invalidateAllRequests();
  },

  invalidateAllRequests() {
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.listSeq = (this.listSeq || 0) + 1;
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.submitSeq = (this.submitSeq || 0) + 1;
  },

  applyPatch(patch) {
    const next = { ...this.data, ...patch };
    this.setData({ ...patch, ...deriveLogisticsUi(next) });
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
      const canWrite = canUse && canWritePrewarehouseOutbound(next);
      if (!canUse) {
        this.invalidateAllRequests();
        this.applyPatch({
          ...EMPTY_LIST_STATE,
          ...EMPTY_DETAIL_STATE,
          ...emptyFormPatch(),
          ...EMPTY_PENDING_STATE,
          submitting: false,
          submitError: '',
          successMessage: '',
          session: next,
          warehouseId,
          canUse: false,
          canWrite: false,
          permissionLoading: false,
          permissionRetryable: false,
          accessError: accessErrorText(warehouseId, next),
        });
        return undefined;
      }
      this.applyPatch({
        session: next,
        warehouseId,
        canUse: true,
        canWrite,
        permissionLoading: false,
        permissionRetryable: false,
        accessError: '',
      });
      return this.loadOrders();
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

  async loadOrders() {
    if (!this.data.canUse || !cleanText(this.data.warehouseId)) return undefined;
    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    const warehouseId = this.data.warehouseId;
    this.applyPatch({ listLoading: true, listError: '' });
    try {
      const collected = [];
      let requestedOffset = 0;
      let total = 0;
      let reachedEnd = false;
      for (let pageNo = 0; pageNo < 1000; pageNo += 1) {
        const payload = await request({
          path: buildOutboundOrdersPath({
            warehouseId,
            status: 'COMPLETED',
            limit: LIST_PAGE_LIMIT,
            offset: requestedOffset,
          }),
        });
        if (seq !== this.listSeq
          || warehouseId !== this.data.warehouseId
          || !this.data.canUse) return undefined;
        const page = normalizeLogisticsListPage(payload, requestedOffset);
        total = page.total;
        if (!page.orders.length) {
          reachedEnd = true;
          break;
        }
        for (const raw of page.orders) {
          if (cleanText(raw?.status).toUpperCase() !== 'COMPLETED') continue;
          if (cleanText(raw?.warehouse_id) !== warehouseId) {
            throw new Error('返回的出库单不属于当前仓库，请重试');
          }
          collected.push(decorateLogisticsOrder(raw));
        }
        requestedOffset += page.orders.length;
        if (requestedOffset >= total) {
          reachedEnd = true;
          break;
        }
      }
      if (!reachedEnd || requestedOffset < total) {
        throw new Error('出库单列表未读取完整，请重试');
      }
      const orders = mergeUniqueOutboundOrders([], collected);
      if (orders.length !== total) {
        throw new Error('出库单列表未读取完整，请重试');
      }
      const statusFilter = normalizeLogisticsFilter(this.data.statusFilter);
      this.applyPatch({
        orders,
        filteredOrders: filterLogisticsOrders(orders, statusFilter),
        total,
        filterOptions: buildLogisticsFilterOptions(orders, statusFilter),
        statusFilter,
        listLoading: false,
        listError: '',
      });
      return undefined;
    } catch (error) {
      if (seq !== this.listSeq
        || warehouseId !== this.data.warehouseId
        || !this.data.canUse) return undefined;
      this.applyPatch({
        listLoading: false,
        listError: describeLogisticsError(
          error, '已确认整单列表加载失败，请重试',
        ),
      });
      return undefined;
    }
  },

  onRetryOrders() {
    if (!this.data.canUse || this.data.submitting) return undefined;
    return this.loadOrders();
  },

  onRefreshOrders() {
    return this.onRetryOrders();
  },

  onStatusFilterTap(event) {
    if (!this.data.canUse) return undefined;
    const value = normalizeLogisticsFilter(event?.currentTarget?.dataset?.value);
    const orders = this.data.orders;
    this.applyPatch({
      statusFilter: value,
      filteredOrders: filterLogisticsOrders(orders, value),
      filterOptions: buildLogisticsFilterOptions(orders, value),
    });
    return undefined;
  },

  onOrderTap(event) {
    return this.openDetail(event?.currentTarget?.dataset?.id);
  },

  openDetail(orderId) {
    const normalized = cleanText(orderId);
    if (!this.data.canUse || this.data.submitting || !normalized) return undefined;
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.applyPatch({
      ...EMPTY_DETAIL_STATE,
      ...emptyFormPatch(),
      ...EMPTY_PENDING_STATE,
      detailOrderId: normalized,
      detailLoading: true,
      submitError: '',
      successMessage: '',
    });
    return this.loadDetail(normalized);
  },

  async loadDetail(orderId, { preserve = false } = {}) {
    const normalized = cleanText(orderId);
    if (!this.data.canUse || !normalized) return undefined;
    const seq = (this.detailSeq || 0) + 1;
    this.detailSeq = seq;
    const warehouseId = this.data.warehouseId;
    this.applyPatch({
      detailLoading: true,
      detailError: '',
      detailRefreshError: '',
    });
    try {
      const payload = await request({
        path: buildOutboundOrderPath(normalized),
      });
      if (seq !== this.detailSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== normalized
        || !this.data.canUse) return undefined;
      if (cleanText(payload?.order_id) !== normalized
        || cleanText(payload?.warehouse_id) !== warehouseId) {
        throw new Error('返回的出库单与当前查看不一致，请重试');
      }
      const detail = decorateLogisticsDetail(payload);
      const pending = this.data.pendingRequest;
      let pendingVerdict = '';
      let nextPending = pending;
      let pendingMessage = '';
      if (pending) {
        pendingVerdict = reconcilePendingAction(pending, detail);
        if (pendingVerdict === 'success' || pendingVerdict === 'changed') {
          nextPending = null;
          pendingMessage = pendingVerdict === 'success'
            ? '服务端已确认原请求成功，已按最新状态刷新。'
            : (detail.withdrawn === true
              ? '该出库单已撤回入库，不能继续办理；已按最新状态刷新；未自动重发原请求。'
              : '服务端状态已变化，已按最新状态刷新；未自动重发原请求。');
        }
      }
      let closedStaleForm = {};
      let staleFormMessage = '';
      if (this.data.formAction
        && !isLogisticsActionAvailable(
          this.data.formAction, detail, this.data.canWrite, false,
        )) {
        closedStaleForm = emptyFormPatch();
        staleFormMessage = detail.withdrawn === true
          ? '该出库单已撤回入库，不能继续办理；原操作表单已关闭，请按最新状态查看。'
          : '服务端状态已变化，原操作表单已关闭，请按最新状态重新办理。';
      }
      this.applyPatch({
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
        pendingRequest: nextPending,
        ...closedStaleForm,
        ...(pendingMessage ? { successMessage: pendingMessage } : {}),
        ...(staleFormMessage ? { submitError: staleFormMessage } : {}),
      });
      return pendingVerdict || 'none';
    } catch (error) {
      if (seq !== this.detailSeq
        || warehouseId !== this.data.warehouseId
        || this.data.detailOrderId !== normalized
        || !this.data.canUse) return undefined;
      const message = describeLogisticsError(
        error, '出库单详情加载失败，请重试',
      );
      if (preserve && this.data.detail) {
        this.applyPatch({
          detailLoading: false,
          detailRefreshError: `刷新详情失败：${message}。已保留当前详情，请稍后重试。`,
        });
        return 'failed';
      }
      this.applyPatch({
        detailLoading: false,
        detail: null,
        detailError: message,
        detailRefreshError: '',
      });
      return 'failed';
    }
  },

  onRetryDetail() {
    const orderId = cleanText(this.data.detailOrderId);
    if (!this.data.canUse || !orderId || this.data.submitting) return undefined;
    if (this.data.detail) {
      return this.loadDetail(orderId, { preserve: true });
    }
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.applyPatch({
      detail: null,
      detailLoading: true,
      detailError: '',
      detailRefreshError: '',
    });
    return this.loadDetail(orderId);
  },

  onRefreshDetail() {
    const orderId = cleanText(this.data.detailOrderId);
    if (!this.data.canUse || !orderId || this.data.submitting) return undefined;
    return this.loadDetail(orderId, { preserve: Boolean(this.data.detail) });
  },

  closeDetail() {
    if (this.data.submitting) return undefined;
    if (this.data.pendingRequest) {
      if (typeof wx.showToast === 'function') {
        wx.showToast({
          title: '原请求结果待确认，请先重试原请求或刷新结果',
          icon: 'none',
        });
      }
      return undefined;
    }
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.applyPatch({
      ...EMPTY_DETAIL_STATE,
      ...emptyFormPatch(),
      ...EMPTY_PENDING_STATE,
      submitError: '',
      successMessage: '',
    });
    return undefined;
  },

  backToHome() {
    if (this.data.navigationDisabled) return undefined;
    wx.reLaunch({ url: '/pages/home/index' });
    return undefined;
  },

  async onPullDownRefresh() {
    try {
      if (this.data.permissionRetryable && !this.data.canUse) {
        await this.loadPagePermissions();
        return undefined;
      }
      if (!this.data.canUse || this.data.submitting) return undefined;
      const tasks = [this.loadOrders()];
      const orderId = cleanText(this.data.detailOrderId);
      if (orderId) {
        tasks.push(this.loadDetail(orderId, { preserve: Boolean(this.data.detail) }));
      }
      await Promise.all(tasks);
      return undefined;
    } finally {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
    }
  },

  openActionForm(event) {
    const action = cleanText(event?.currentTarget?.dataset?.action);
    const definition = ACTION_DEFINITIONS[action];
    if (!definition
      || !this.data.canUse
      || !this.data.canWrite
      || this.data.detail?.withdrawn === true
      || this.data.actionButtonsDisabled
      || this.data.pendingRequest
      || this.data.formAction
      || !isLogisticsActionAvailable(
        action,
        this.data.detail,
        this.data.canWrite,
        Boolean(this.data.detailRefreshError),
      )) return undefined;
    this.applyPatch({
      formAction: action,
      formTitle: definition.title,
      formSubmitLabel: definition.submitLabel,
      formNeedsCounterparty: Boolean(definition.needsCounterparty),
      formIsVoid: definition.kind === 'void',
      formCounterparty: '',
      formNotes: '',
      formReason: '',
      formError: '',
    });
    return undefined;
  },

  onFormCounterpartyInput(event) {
    if (!this.data.formAction || this.data.submitting) return undefined;
    this.applyPatch({ formCounterparty: cleanText(event?.detail?.value) });
    return undefined;
  },

  onFormNotesInput(event) {
    if (!this.data.formAction || this.data.submitting) return undefined;
    this.applyPatch({ formNotes: String(event?.detail?.value ?? '') });
    return undefined;
  },

  onFormReasonInput(event) {
    if (!this.data.formAction || this.data.submitting) return undefined;
    this.applyPatch({ formReason: String(event?.detail?.value ?? '') });
    return undefined;
  },

  cancelActionForm() {
    if (this.data.submitting) return undefined;
    this.applyPatch(emptyFormPatch());
    return undefined;
  },

  submitAction() {
    const action = this.data.formAction;
    const definition = ACTION_DEFINITIONS[action];
    if (!definition
      || !this.data.canUse
      || !this.data.canWrite
      || this.data.submitting
      || this.data.pendingRequest
      || this.data.detailLoading
      || !this.data.detail
      || !this.data.detailOrderId) return undefined;
    if (this.data.detail.withdrawn === true) {
      this.applyPatch({
        formError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
      });
      return undefined;
    }
    if (!isLogisticsActionAvailable(
      action,
      this.data.detail,
      this.data.canWrite,
      Boolean(this.data.detailRefreshError),
    )) {
      this.applyPatch({ formError: '当前状态已变化，请返回并刷新后重试。' });
      return undefined;
    }
    const key = definition.kind === 'create' ? generateClientRequestId() : '';
    const built = buildLogisticsActionPayload(action, {
      counterparty: this.data.formCounterparty,
      notes: this.data.formNotes,
      reason: this.data.formReason,
    }, key);
    if (built.error) {
      this.applyPatch({ formError: built.error });
      return undefined;
    }
    const attempt = makePendingAction({
      action,
      orderId: this.data.detailOrderId,
      warehouseId: this.data.warehouseId,
      payload: built.payload,
      detail: this.data.detail,
    });
    if (!attempt) return undefined;
    return this.dispatchLogisticsRequest(attempt, false);
  },

  async dispatchLogisticsRequest(attempt, isRetry) {
    if (this.data.submitting
      || !attempt
      || !ACTION_DEFINITIONS[attempt.action]) return undefined;
    const currentDetail = this.data.detail;
    if (currentDetail?.withdrawn === true
      && cleanText(currentDetail.order_id) === cleanText(attempt.orderId)) {
      this.applyPatch({
        pendingRequest: null,
        ...emptyFormPatch(),
        submitError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
        successMessage: '',
      });
      return Promise.all([
        this.loadDetail(attempt.orderId, { preserve: true }),
        this.loadOrders(),
      ]);
    }
    const seq = (this.submitSeq || 0) + 1;
    this.submitSeq = seq;
    const isCurrent = () => seq === this.submitSeq
      && this.data.canUse
      && this.data.warehouseId === attempt.warehouseId
      && this.data.detailOrderId === attempt.orderId;
    this.applyPatch({
      submitting: true,
      formError: '',
      submitError: '',
      successMessage: '',
      ...(isRetry ? {} : { pendingRequest: null }),
    });
    try {
      const payload = await request({
        path: buildLogisticsActionPath(attempt.orderId, attempt.action),
        method: 'POST',
        data: attempt.payload,
      });
      if (!isCurrent()) return undefined;
      if (cleanText(payload?.order_id) !== attempt.orderId
        || cleanText(payload?.warehouse_id) !== attempt.warehouseId) {
        const mismatch = new Error('服务端返回的详情与当前出库单不一致，请刷新核对。');
        mismatch.statusCode = 422;
        throw mismatch;
      }
      const detail = decorateLogisticsDetail(payload);
      const definition = ACTION_DEFINITIONS[attempt.action];
      this.applyPatch({
        submitting: false,
        pendingRequest: null,
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
        ...emptyFormPatch(),
        submitError: '',
        successMessage: definition.successMessage,
      });
      await this.loadOrders();
      return undefined;
    } catch (error) {
      if (!isCurrent()) return undefined;
      if (isAmbiguousOutboundSubmitError(error)) {
        this.applyPatch({
          submitting: false,
          pendingRequest: attempt,
          ...emptyFormPatch(),
          submitError: '',
          successMessage: '',
        });
        return undefined;
      }
      const message = describeLogisticsError(
        error, '操作失败，请核对最新状态后重试',
      );
      this.applyPatch({
        submitting: false,
        pendingRequest: null,
        ...emptyFormPatch(),
        submitError: message,
        successMessage: '',
      });
      if (errorStatus(error) === 401) return undefined;
      await Promise.all([
        this.loadDetail(attempt.orderId, { preserve: Boolean(this.data.detail) }),
        this.loadOrders(),
      ]);
      return undefined;
    }
  },

  onRetryPending() {
    const pending = this.data.pendingRequest;
    if (!pending
      || this.data.submitting
      || this.data.detailLoading
      || !this.data.canUse
      || !this.data.canWrite) return undefined;
    if (pending.orderId !== cleanText(this.data.detailOrderId)
      || pending.warehouseId !== cleanText(this.data.warehouseId)) return undefined;
    if (!ACTION_DEFINITIONS[pending.action]) {
      this.applyPatch({
        pendingRequest: null,
        submitError: '该操作已停用，不会重发；请按最新状态办理。',
      });
      return Promise.all([
        this.loadDetail(pending.orderId, { preserve: true }),
        this.loadOrders(),
      ]);
    }
    if (this.data.detail?.withdrawn === true
      && cleanText(this.data.detail.order_id) === cleanText(pending.orderId)) {
      this.applyPatch({
        pendingRequest: null,
        submitError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
        successMessage: '',
      });
      return Promise.all([
        this.loadDetail(pending.orderId, { preserve: true }),
        this.loadOrders(),
      ]);
    }
    return this.dispatchLogisticsRequest(pending, true);
  },

  async onRefreshPendingResult() {
    const pending = this.data.pendingRequest;
    if (!pending
      || this.data.submitting
      || this.data.detailLoading
      || !this.data.canUse) return undefined;
    const verdict = await this.loadDetail(pending.orderId, { preserve: true });
    if (this.data.detail?.withdrawn === true && this.data.pendingRequest) {
      this.applyPatch({
        pendingRequest: null,
        submitError: '该出库单已撤回入库，不能继续办理；已刷新最新状态。',
      });
      await this.loadOrders();
      return undefined;
    }
    if (!ACTION_DEFINITIONS[pending.action] && this.data.pendingRequest) {
      this.applyPatch({
        pendingRequest: null,
        submitError: '该操作已停用，不会重发；请按最新状态办理。',
      });
      await this.loadOrders();
      return undefined;
    }
    if ((verdict === 'success' || verdict === 'changed')
      && !this.data.pendingRequest) {
      await this.loadOrders();
    }
    return undefined;
  },
});
