const { request } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const { errorStatus } = require('../../utils/prewarehouse-outbound');
const {
  APPLICATION_STATUS_OPTIONS,
  LIST_PAGE_LIMIT,
  SITE_FIELDS,
  buildAssignmentsPayload,
  buildDailyNeedApplicationSubmitPath,
  buildDailyNeedAssignmentsPath,
  buildDailyNeedHistoryPath,
  buildDailyNeedPath,
  buildDailyNeedSiteStatusPath,
  buildDailyNeedsPath,
  buildDeliveryResourcesPath,
  buildDeliveryWorkersPath,
  buildSiteStatusPayload,
  canWritePrewarehouseDailyNeeds,
  cleanText,
  decorateDailyNeedDetail,
  describeApplicationSubmitError,
  describeAssignmentSaveError,
  describeDailyNeedError,
  describeDailyNeedSaveError,
  emptySiteForm,
  hasPrewarehouseDailyNeedsAccess,
  isEditableApplicationStatus,
  isReadAccessError,
  isSiteField,
  mergeUniqueDailyNeeds,
  needsPrewarehouseDailyNeedsPermission,
  normalizeApplicationStatusFilter,
  normalizeDailyNeedsPage,
  normalizeDeliveryOptions,
  normalizeFilterInput,
  normalizeHistoryPayload,
  savedAssignmentsValid,
  siteFormFromDetail,
} = require('../../utils/prewarehouse-daily-needs');

function emptyFilterDraftState() {
  return {
    draftApplicationStatus: '',
    draftShipNo: '',
    draftPalletNo: '',
    draftQ: '',
  };
}

function emptyFilterAppliedState() {
  return {
    appliedApplicationStatus: '',
    appliedShipNo: '',
    appliedPalletNo: '',
    appliedQ: '',
  };
}

function emptyListState() {
  return {
    items: [],
    total: 0,
    nextOffset: 0,
    listReady: false,
    listLoading: false,
    listRefreshing: false,
    listError: '',
    listStale: false,
    listHasMore: false,
    listMoreLoading: false,
    listMoreError: '',
    listMoreNeedsRefresh: false,
  };
}

function emptyDetailState() {
  return {
    detailId: '',
    detail: null,
    detailLoading: false,
    detailError: '',
    detailRefreshError: '',
    history: [],
    historyLoading: false,
    historyReady: false,
    historyError: '',
  };
}

function emptySiteState() {
  return {
    siteForm: emptySiteForm(),
    siteFormDirty: false,
    saving: false,
    saveError: '',
    saveMessage: '',
  };
}

function emptyAssignmentState() {
  return {
    resourceOptions: [],
    workerOptions: [],
    assignmentRows: [],
    assignmentsDirty: false,
    assignmentOptionsLoading: false,
    assignmentOptionsLoaded: false,
    assignmentOptionsError: '',
    assignmentSaving: false,
    assignmentError: '',
    assignmentSuccess: '',
    submittingApplication: false,
    submitError: '',
    submitSuccess: '',
    assignmentEditable: false,
    canSubmitApplication: false,
  };
}

function emptyBusinessState() {
  return {
    ...emptyListState(),
    ...emptyDetailState(),
    ...emptySiteState(),
    ...emptyAssignmentState(),
  };
}

function deriveAssignmentUi(state) {
  const assignmentEditable = Boolean(
    state.canUse
    && state.canWrite
    && state.detail
    && isEditableApplicationStatus(state.detail.application_status),
  );
  return {
    assignmentEditable,
    canSubmitApplication: Boolean(
      assignmentEditable
      && !state.assignmentsDirty
      && savedAssignmentsValid(state.detail)
      && !state.assignmentSaving
      && !state.submittingApplication
      && !state.saving,
    ),
  };
}

function draftFiltersFromState(state) {
  return normalizeFilterInput({
    applicationStatus: state.draftApplicationStatus,
    shipNo: state.draftShipNo,
    palletNo: state.draftPalletNo,
    q: state.draftQ,
  });
}

function appliedFiltersFromState(state) {
  return normalizeFilterInput({
    applicationStatus: state.appliedApplicationStatus,
    shipNo: state.appliedShipNo,
    palletNo: state.appliedPalletNo,
    q: state.appliedQ,
  });
}

function sameFilters(left, right) {
  return left.applicationStatus === right.applicationStatus
    && left.shipNo === right.shipNo
    && left.palletNo === right.palletNo
    && left.q === right.q;
}

function draftFilterPatch(filters) {
  return {
    draftApplicationStatus: filters.applicationStatus,
    draftShipNo: filters.shipNo,
    draftPalletNo: filters.palletNo,
    draftQ: filters.q,
  };
}

function appliedFilterPatch(filters) {
  return {
    appliedApplicationStatus: filters.applicationStatus,
    appliedShipNo: filters.shipNo,
    appliedPalletNo: filters.palletNo,
    appliedQ: filters.q,
  };
}

function allFilterState() {
  return {
    ...emptyFilterDraftState(),
    ...emptyFilterAppliedState(),
  };
}

function accessErrorText(warehouseId, session) {
  if (!cleanText(warehouseId)) return '请先选择仓库';
  if (!session?.user) return '当前账号没有该作业权限';
  return '当前账号没有该作业权限';
}

function permissionErrorMessage(error) {
  const status = errorStatus(error);
  if (status === 401) return '登录已过期，请重新登录';
  if (status === 403) return '当前账号没有该作业权限';
  return '无法确认当前账号的查看权限，请重试';
}

function pageError(message) {
  const error = new Error(message);
  error.local = true;
  return error;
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
    statusOptions: APPLICATION_STATUS_OPTIONS,
    ...allFilterState(),
    ...emptyBusinessState(),
  },

  onLoad() {
    this.permissionSeq = 0;
    this.listSeq = 0;
    this.detailSeq = 0;
    this.historySeq = 0;
    this.saveSeq = 0;
    this.assignmentOptionsSeq = 0;
    this.assignmentSaveSeq = 0;
    this.applicationSubmitSeq = 0;
    this.assignmentRowSeq = 0;
    const session = requireSession();
    if (!session) {
      this.setData({ accessError: '请先登录' });
      return undefined;
    }
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseDailyNeedsAccess(session);
    const canWrite = canUse && canWritePrewarehouseDailyNeeds(session);
    const mustConfirm = needsPrewarehouseDailyNeedsPermission(session);
    this.setData({
      session,
      warehouseId,
      canUse,
      canWrite,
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
    if (!session) {
      this.invalidateAllRequests();
      this.setData({
        ...allFilterState(),
        ...emptyBusinessState(),
        session: null,
        warehouseId: '',
        canUse: false,
        canWrite: false,
        permissionLoading: false,
        permissionRetryable: false,
        accessError: '请先登录',
      });
      return undefined;
    }
    const warehouseId = cleanText(session.warehouseId);
    const warehouseChanged = warehouseId !== cleanText(this.data.warehouseId);
    const canUse = hasPrewarehouseDailyNeedsAccess(session);
    const canWrite = canUse && canWritePrewarehouseDailyNeeds(session);
    const mustConfirm = needsPrewarehouseDailyNeedsPermission(session);
    if (warehouseChanged) {
      this.invalidateAllRequests();
      this.setData({
        ...allFilterState(),
        ...emptyBusinessState(),
        session,
        warehouseId,
        canUse,
        canWrite,
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: canUse || mustConfirm
          ? ''
          : accessErrorText(warehouseId, session),
      });
      if (mustConfirm) return this.loadPagePermissions();
      if (canUse) return this.loadFirstPage();
      return undefined;
    }
    if (mustConfirm && this.data.permissionLoading) {
      this.setData({ session, warehouseId });
      return undefined;
    }
    if (!canUse) {
      this.invalidateAllRequests();
      this.setData({
        ...allFilterState(),
        ...emptyBusinessState(),
        session,
        warehouseId,
        canUse: false,
        canWrite: false,
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: mustConfirm ? '' : accessErrorText(warehouseId, session),
      });
      if (mustConfirm) return this.loadPagePermissions();
      return undefined;
    }
    this.setData({
      session,
      warehouseId,
      canUse: true,
      canWrite,
      permissionLoading: false,
      permissionRetryable: false,
      accessError: '',
    });
    if (this.data.saving || this.data.assignmentSaving
      || this.data.submittingApplication) return undefined;
    const tasks = [this.loadFirstPage()];
    const detailId = cleanText(this.data.detailId);
    if (detailId) {
      tasks.push(this.loadDetail(detailId, { preserve: Boolean(this.data.detail) }));
      tasks.push(this.loadHistory(detailId, {
        preserve: Boolean(this.data.historyReady || this.data.history.length),
      }));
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
    this.historySeq = (this.historySeq || 0) + 1;
    this.saveSeq = (this.saveSeq || 0) + 1;
    this.assignmentOptionsSeq = (this.assignmentOptionsSeq || 0) + 1;
    this.assignmentSaveSeq = (this.assignmentSaveSeq || 0) + 1;
    this.applicationSubmitSeq = (this.applicationSubmitSeq || 0) + 1;
  },

  async loadPagePermissions() {
    if (!this.data.session?.user || !cleanText(this.data.warehouseId)) return undefined;
    const seq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = seq;
    this.setData({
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
        this.invalidateAllRequests();
        this.setData({
          ...allFilterState(),
          ...emptyBusinessState(),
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
      if (seq !== this.permissionSeq) return undefined;
      const warehouseId = cleanText(next.warehouseId);
      const canUse = hasPrewarehouseDailyNeedsAccess(next);
      const canWrite = canUse && canWritePrewarehouseDailyNeeds(next);
      if (!canUse) {
        this.invalidateAllRequests();
        this.setData({
          ...allFilterState(),
          ...emptyBusinessState(),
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
      this.setData({
        session: next,
        warehouseId,
        canUse: true,
        canWrite,
        permissionLoading: false,
        permissionRetryable: false,
        accessError: '',
      });
      return this.loadFirstPage();
    } catch (error) {
      if (seq !== this.permissionSeq) return undefined;
      this.setData({
        permissionLoading: false,
        permissionRetryable: true,
        canUse: false,
        canWrite: false,
        accessError: permissionErrorMessage(error),
      });
      return undefined;
    }
  },

  onRetryPermission() {
    if (!this.data.permissionRetryable || this.data.canUse) return undefined;
    return this.loadPagePermissions();
  },

  clearBusinessForAccessLoss(error) {
    const message = describeDailyNeedError(error, '当前账号没有该作业权限');
    this.invalidateAllRequests();
    this.setData({
      ...allFilterState(),
      ...emptyBusinessState(),
      canWrite: false,
      listError: message,
    });
  },

  isCurrentListContext(seq, warehouseId, filters) {
    return seq === this.listSeq
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse
      && sameFilters(appliedFiltersFromState(this.data), filters);
  },

  async loadFirstPage() {
    if (!this.data.canUse) return undefined;
    const warehouseId = cleanText(this.data.warehouseId);
    if (!warehouseId) return undefined;
    const filters = appliedFiltersFromState(this.data);
    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    const hadRows = this.data.items.length > 0;
    this.setData({
      listLoading: true,
      listRefreshing: hadRows,
      listError: '',
      listStale: false,
      listMoreLoading: false,
      listMoreError: '',
      listMoreNeedsRefresh: false,
    });
    try {
      const payload = await request({
        path: buildDailyNeedsPath({
          warehouseId,
          ...filters,
          limit: LIST_PAGE_LIMIT,
          offset: 0,
        }),
      });
      if (!this.isCurrentListContext(seq, warehouseId, filters)) return undefined;
      const page = normalizeDailyNeedsPage(payload, 0);
      for (const item of page.items) {
        const itemWarehouse = cleanText(item.warehouse_id);
        if (itemWarehouse && itemWarehouse !== warehouseId) {
          throw pageError('日需列表返回的记录不属于当前仓库，请重试');
        }
      }
      if (page.received > page.total) {
        throw pageError('日需列表数量与总数不一致，请重试');
      }
      const nextOffset = page.received;
      const hasMore = nextOffset < page.total;
      const items = mergeUniqueDailyNeeds([], page.items);
      if (hasMore && page.received === 0) {
        throw pageError('日需列表未读取完整，请重试');
      }
      if (!hasMore && items.length !== page.total) {
        throw pageError('日需列表数量与总数不一致，请重试');
      }
      this.setData({
        items,
        total: page.total,
        nextOffset,
        listHasMore: hasMore,
        listLoading: false,
        listRefreshing: false,
        listReady: true,
        listError: '',
        listStale: false,
        listMoreLoading: false,
        listMoreError: '',
        listMoreNeedsRefresh: false,
        canWrite: canWritePrewarehouseDailyNeeds(this.data.session),
      });
      return undefined;
    } catch (error) {
      if (!this.isCurrentListContext(seq, warehouseId, filters)) return undefined;
      if (isReadAccessError(error)) {
        this.clearBusinessForAccessLoss(error);
        return undefined;
      }
      const message = describeDailyNeedError(error, '日需列表加载失败，请重试');
      const hasRows = this.data.items.length > 0;
      this.setData({
        listLoading: false,
        listRefreshing: false,
        listError: hasRows
          ? `刷新失败：${message}。已保留上次结果。`
          : message,
        listStale: hasRows,
      });
      return undefined;
    }
  },

  onRetryList() {
    if (!this.data.canUse || this.data.saving) return undefined;
    return this.loadFirstPage();
  },

  async loadMore() {
    if (!this.data.canUse || !this.data.listHasMore
      || this.data.listLoading || this.data.listMoreLoading || this.data.saving) {
      return undefined;
    }
    const warehouseId = cleanText(this.data.warehouseId);
    const filters = appliedFiltersFromState(this.data);
    const offset = this.data.nextOffset;
    const total = this.data.total;
    const previous = this.data.items;
    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    this.setData({
      listMoreLoading: true,
      listMoreError: '',
      listMoreNeedsRefresh: false,
    });
    let needsRefreshOnError = false;
    try {
      const payload = await request({
        path: buildDailyNeedsPath({
          warehouseId,
          ...filters,
          limit: LIST_PAGE_LIMIT,
          offset,
        }),
      });
      if (!this.isCurrentListContext(seq, warehouseId, filters)) return undefined;
      const page = normalizeDailyNeedsPage(payload, offset);
      for (const item of page.items) {
        const itemWarehouse = cleanText(item.warehouse_id);
        if (itemWarehouse && itemWarehouse !== warehouseId) {
          needsRefreshOnError = true;
          throw pageError('日需列表返回的记录不属于当前仓库，请刷新后重试');
        }
      }
      if (page.total !== total) {
        needsRefreshOnError = true;
        throw pageError('日需列表总数已变化，请刷新列表后重试');
      }
      if (page.received === 0) {
        needsRefreshOnError = true;
        throw pageError('日需列表未读取完整，请重试');
      }
      const nextOffset = offset + page.received;
      if (nextOffset > page.total) {
        needsRefreshOnError = true;
        throw pageError('日需列表数量与总数不一致，请刷新后重试');
      }
      const items = mergeUniqueDailyNeeds(previous, page.items);
      const hasMore = nextOffset < page.total;
      let listMoreError = '';
      if (!hasMore && items.length !== page.total) {
        listMoreError = '日需列表数量与总数不一致，请刷新列表后重试';
        needsRefreshOnError = true;
      }
      this.setData({
        items,
        nextOffset,
        total: page.total,
        listHasMore: hasMore && !needsRefreshOnError,
        listMoreLoading: false,
        listMoreError,
        listMoreNeedsRefresh: needsRefreshOnError,
      });
      return undefined;
    } catch (error) {
      if (!this.isCurrentListContext(seq, warehouseId, filters)) return undefined;
      if (isReadAccessError(error)) {
        this.clearBusinessForAccessLoss(error);
        return undefined;
      }
      const message = describeDailyNeedError(error, '日需列表加载更多失败，请重试');
      this.setData({
        listMoreLoading: false,
        listMoreError: `加载更多失败：${message}`,
        listMoreNeedsRefresh: needsRefreshOnError,
        ...(needsRefreshOnError ? { listHasMore: false } : {}),
      });
      return undefined;
    }
  },

  onLoadMore() {
    if (this.data.listMoreLoading) return undefined;
    return this.loadMore();
  },

  onRetryLoadMore() {
    if (this.data.listMoreLoading) return undefined;
    if (this.data.listMoreNeedsRefresh) return this.loadFirstPage();
    return this.loadMore();
  },

  onReachBottom() {
    if (this.data.detailId || this.data.listMoreError) return undefined;
    return this.loadMore();
  },

  onDraftStatusTap(event) {
    if (this.data.saving) return undefined;
    this.setData({
      draftApplicationStatus: normalizeApplicationStatusFilter(
        event?.currentTarget?.dataset?.value,
      ),
    });
    return undefined;
  },

  onDraftShipNoInput(event) {
    this.setData({ draftShipNo: String(event?.detail?.value ?? '') });
  },

  onDraftPalletNoInput(event) {
    this.setData({ draftPalletNo: String(event?.detail?.value ?? '') });
  },

  onDraftQInput(event) {
    this.setData({ draftQ: String(event?.detail?.value ?? '') });
  },

  onApplyFilters() {
    if (!this.data.canUse || this.data.saving) return undefined;
    const filters = draftFiltersFromState(this.data);
    this.setData({
      ...draftFilterPatch(filters),
      ...appliedFilterPatch(filters),
      ...emptyListState(),
    });
    return this.loadFirstPage();
  },

  onClearFilters() {
    if (!this.data.canUse || this.data.saving) return undefined;
    const filters = normalizeFilterInput({});
    this.setData({
      ...draftFilterPatch(filters),
      ...appliedFilterPatch(filters),
      ...emptyListState(),
    });
    return this.loadFirstPage();
  },

  openDetail(event) {
    const id = cleanText(event?.currentTarget?.dataset?.id);
    if (!this.data.canUse || this.data.saving || this.data.assignmentSaving
      || this.data.submittingApplication || !id) return undefined;
    this.assignmentOptionsSeq = (this.assignmentOptionsSeq || 0) + 1;
    this.assignmentSaveSeq = (this.assignmentSaveSeq || 0) + 1;
    this.applicationSubmitSeq = (this.applicationSubmitSeq || 0) + 1;
    this.setData({
      ...emptyDetailState(),
      ...emptySiteState(),
      ...emptyAssignmentState(),
      detailId: id,
      detailLoading: true,
      historyLoading: true,
    });
    return Promise.all([
      this.loadDetail(id, { resetForm: true, resetAssignments: true }),
      this.loadHistory(id),
    ]);
  },

  isCurrentDetailContext(seq, needId, warehouseId) {
    return seq === this.detailSeq
      && needId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse;
  },

  newAssignmentRow(source = {}) {
    this.assignmentRowSeq = (this.assignmentRowSeq || 0) + 1;
    const item = source && typeof source === 'object' ? source : {};
    return {
      key: `assignment-row-${this.assignmentRowSeq}`,
      resourceId: cleanText(item.resourceId ?? item.resource_id),
      workerId: cleanText(item.workerId ?? item.worker_id),
      resourceName: cleanText(item.resourceName ?? item.resource_name),
      workerName: cleanText(item.workerName ?? item.worker_name),
    };
  },

  createAssignmentRows(assignments) {
    const list = Array.isArray(assignments) ? assignments : [];
    if (!list.length) return [this.newAssignmentRow()];
    return list.map((item) => this.newAssignmentRow(item));
  },

  refreshAssignmentUi(patch = {}) {
    const next = { ...this.data, ...patch };
    this.setData({ ...patch, ...deriveAssignmentUi(next) });
  },

  async loadDetail(needId, {
    preserve = false,
    resetForm = false,
    resetAssignments = false,
    forceOptions = false,
  } = {}) {
    const id = cleanText(needId);
    if (!this.data.canUse || !id) return undefined;
    const warehouseId = cleanText(this.data.warehouseId);
    const seq = (this.detailSeq || 0) + 1;
    this.detailSeq = seq;
    this.setData({
      detailLoading: true,
      detailError: '',
      detailRefreshError: '',
    });
    try {
      const payload = await request({ path: buildDailyNeedPath(id) });
      if (!this.isCurrentDetailContext(seq, id, warehouseId)) return undefined;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw pageError('日需详情返回格式不正确，请重试');
      }
      if (cleanText(payload.id).toLowerCase() !== id.toLowerCase()) {
        throw pageError('日需详情与当前查看不一致，请重试');
      }
      const returnedWarehouse = cleanText(payload.warehouse_id);
      if (returnedWarehouse && returnedWarehouse !== warehouseId) {
        throw pageError('日需记录不存在或不属于当前仓库，请返回列表重试');
      }
      const detail = decorateDailyNeedDetail(payload);
      const previousDetail = this.data.detail;
      const wasAssignmentDirty = Boolean(this.data.assignmentsDirty);
      const shouldResetForm = Boolean(resetForm)
        || !this.data.detail
        || !this.data.siteFormDirty;
      const patch = {
        detail,
        detailLoading: false,
        detailError: '',
        detailRefreshError: '',
      };
      if (shouldResetForm) {
        patch.siteForm = siteFormFromDetail(detail);
        patch.siteFormDirty = false;
      }
      if (!this.data.canWrite || !isEditableApplicationStatus(detail.application_status)) {
        this.assignmentOptionsSeq = (this.assignmentOptionsSeq || 0) + 1;
        Object.assign(patch, emptyAssignmentState(), {
          assignmentSaving: this.data.assignmentSaving,
          submittingApplication: this.data.submittingApplication,
        });
      } else if (resetAssignments || !previousDetail || !wasAssignmentDirty) {
        Object.assign(patch, {
          assignmentRows: this.createAssignmentRows(detail.assignments),
          assignmentsDirty: false,
          assignmentError: '',
          assignmentSuccess: '',
        });
      }
      this.refreshAssignmentUi(patch);
      if (this.data.assignmentEditable) {
        await this.loadAssignmentOptions({ force: forceOptions });
        if (!this.isCurrentDetailContext(seq, id, warehouseId)) return undefined;
      }
      return 'ok';
    } catch (error) {
      if (!this.isCurrentDetailContext(seq, id, warehouseId)) return undefined;
      if (isReadAccessError(error)) {
        this.clearBusinessForAccessLoss(error);
        return 'denied';
      }
      const message = describeDailyNeedError(error, '日需详情加载失败，请重试');
      if (preserve && this.data.detail) {
        this.setData({
          detailLoading: false,
          detailRefreshError: `刷新详情失败：${message}。已保留当前详情。`,
        });
        return 'failed';
      }
      this.setData({
        detailLoading: false,
        detail: null,
        detailError: message,
        detailRefreshError: '',
      });
      return 'failed';
    }
  },

  onRetryDetail() {
    const detailId = cleanText(this.data.detailId);
    if (!this.data.canUse || !detailId || this.data.saving
      || this.data.assignmentSaving || this.data.submittingApplication) {
      return undefined;
    }
    return this.loadDetail(detailId, {
      preserve: Boolean(this.data.detail),
    });
  },

  isCurrentAssignmentOptionsContext(seq, detailId, warehouseId) {
    return seq === this.assignmentOptionsSeq
      && detailId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse
      && this.data.canWrite
      && Boolean(this.data.detail)
      && isEditableApplicationStatus(this.data.detail.application_status);
  },

  async loadAssignmentOptions({ force = false } = {}) {
    if (!this.data.canUse || !this.data.canWrite || !this.data.detail
      || !isEditableApplicationStatus(this.data.detail.application_status)) {
      return undefined;
    }
    if (!force && this.data.assignmentOptionsLoaded
      && !this.data.assignmentOptionsError) return 'ok';
    const detailId = cleanText(this.data.detailId);
    const warehouseId = cleanText(this.data.warehouseId);
    const seq = (this.assignmentOptionsSeq || 0) + 1;
    this.assignmentOptionsSeq = seq;
    this.refreshAssignmentUi({
      assignmentOptionsLoading: true,
      assignmentOptionsError: '',
    });
    try {
      const [resourcesPayload, workersPayload] = await Promise.all([
        request({ path: buildDeliveryResourcesPath(warehouseId) }),
        request({ path: buildDeliveryWorkersPath(warehouseId) }),
      ]);
      if (!this.isCurrentAssignmentOptionsContext(seq, detailId, warehouseId)) {
        return undefined;
      }
      const resourceOptions = normalizeDeliveryOptions(resourcesPayload, warehouseId);
      const workerOptions = normalizeDeliveryOptions(workersPayload, warehouseId);
      this.refreshAssignmentUi({
        resourceOptions,
        workerOptions,
        assignmentOptionsLoading: false,
        assignmentOptionsLoaded: true,
        assignmentOptionsError: '',
      });
      return 'ok';
    } catch (error) {
      if (!this.isCurrentAssignmentOptionsContext(seq, detailId, warehouseId)) {
        return undefined;
      }
      if (isReadAccessError(error)) {
        this.clearBusinessForAccessLoss(error);
        return 'denied';
      }
      const message = describeDailyNeedError(error, '基础资料加载失败，请重试');
      this.refreshAssignmentUi({
        assignmentOptionsLoading: false,
        assignmentOptionsLoaded: false,
        assignmentOptionsError: `基础资料加载失败：${message}`,
      });
      return 'failed';
    }
  },

  onRetryAssignmentOptions() {
    if (!this.data.assignmentEditable || this.data.assignmentOptionsLoading
      || this.data.assignmentSaving || this.data.submittingApplication) {
      return undefined;
    }
    return this.loadAssignmentOptions({ force: true });
  },

  isCurrentHistoryContext(seq, needId, warehouseId) {
    return seq === this.historySeq
      && needId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse;
  },

  async loadHistory(needId, { preserve = false } = {}) {
    const id = cleanText(needId);
    if (!this.data.canUse || !id) return undefined;
    const warehouseId = cleanText(this.data.warehouseId);
    const seq = (this.historySeq || 0) + 1;
    this.historySeq = seq;
    this.setData({ historyLoading: true, historyError: '' });
    try {
      const payload = await request({ path: buildDailyNeedHistoryPath(id) });
      if (!this.isCurrentHistoryContext(seq, id, warehouseId)) return undefined;
      const history = normalizeHistoryPayload(payload);
      this.setData({
        history,
        historyLoading: false,
        historyReady: true,
        historyError: '',
      });
      return 'ok';
    } catch (error) {
      if (!this.isCurrentHistoryContext(seq, id, warehouseId)) return undefined;
      if (isReadAccessError(error)) {
        this.clearBusinessForAccessLoss(error);
        return 'denied';
      }
      const message = describeDailyNeedError(error, '日需修改历史加载失败，请重试');
      if (preserve && this.data.history.length) {
        this.setData({
          historyLoading: false,
          historyError: `刷新历史失败：${message}。已保留当前历史。`,
        });
        return 'failed';
      }
      this.setData({
        historyLoading: false,
        historyReady: false,
        historyError: message,
      });
      return 'failed';
    }
  },

  onRetryHistory() {
    const detailId = cleanText(this.data.detailId);
    if (!this.data.canUse || !detailId || this.data.saving
      || this.data.assignmentSaving || this.data.submittingApplication) {
      return undefined;
    }
    return this.loadHistory(detailId, {
      preserve: Boolean(this.data.historyReady || this.data.history.length),
    });
  },

  onRefreshDetail() {
    const detailId = cleanText(this.data.detailId);
    if (!this.data.canUse || !detailId || this.data.saving
      || this.data.detailLoading || this.data.historyLoading
      || this.data.assignmentSaving || this.data.submittingApplication) {
      return undefined;
    }
    return Promise.all([
      this.loadDetail(detailId, { preserve: Boolean(this.data.detail) }),
      this.loadHistory(detailId, {
        preserve: Boolean(this.data.historyReady || this.data.history.length),
      }),
    ]);
  },

  closeDetail() {
    if (this.data.saving || this.data.assignmentSaving
      || this.data.submittingApplication) return undefined;
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.historySeq = (this.historySeq || 0) + 1;
    this.assignmentOptionsSeq = (this.assignmentOptionsSeq || 0) + 1;
    this.assignmentSaveSeq = (this.assignmentSaveSeq || 0) + 1;
    this.applicationSubmitSeq = (this.applicationSubmitSeq || 0) + 1;
    this.setData({
      ...emptyDetailState(),
      ...emptySiteState(),
      ...emptyAssignmentState(),
    });
    return undefined;
  },

  backToHome() {
    wx.reLaunch({ url: '/pages/home/index' });
    return undefined;
  },

  onSiteFieldInput(event) {
    if (this.data.saving || this.data.assignmentSaving
      || this.data.submittingApplication || !this.data.canWrite) {
      return undefined;
    }
    const field = cleanText(event?.currentTarget?.dataset?.field);
    if (!isSiteField(field)) return undefined;
    const value = event?.detail?.value;
    this.setData({
      siteForm: {
        ...emptySiteForm(),
        ...(this.data.siteForm || {}),
        [field]: value === null || value === undefined ? '' : String(value),
      },
      siteFormDirty: true,
      saveError: '',
      saveMessage: '',
    });
    return undefined;
  },

  isCurrentSave(seq, needId, warehouseId) {
    return seq === this.saveSeq
      && needId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse
      && Boolean(this.data.detail);
  },

  async saveSiteStatus() {
    const detailId = cleanText(this.data.detailId);
    if (!detailId || !this.data.canUse || !this.data.canWrite
      || !this.data.detail || this.data.saving || this.data.detailLoading
      || this.data.detailError || this.data.assignmentSaving
      || this.data.submittingApplication) {
      return undefined;
    }
    const warehouseId = cleanText(this.data.warehouseId);
    const payload = buildSiteStatusPayload(this.data.siteForm);
    const seq = (this.saveSeq || 0) + 1;
    this.saveSeq = seq;
    this.setData({ saving: true, saveError: '', saveMessage: '' });
    try {
      const result = await request({
        path: buildDailyNeedSiteStatusPath(detailId),
        method: 'PATCH',
        data: payload,
      });
      if (!this.isCurrentSave(seq, detailId, warehouseId)) return undefined;
      let patchDetail = null;
      if (result && typeof result === 'object' && !Array.isArray(result)
        && cleanText(result.id).toLowerCase() === detailId.toLowerCase()
        && (!cleanText(result.warehouse_id)
          || cleanText(result.warehouse_id) === warehouseId)) {
        try {
          patchDetail = decorateDailyNeedDetail(result);
        } catch {
          patchDetail = null;
        }
      }
      if (patchDetail) {
        this.refreshAssignmentUi({
          detail: patchDetail,
          siteForm: siteFormFromDetail(patchDetail),
          siteFormDirty: false,
          saveError: '',
          saveMessage: '现场状态已保存，正在刷新详情和历史…',
        });
      } else {
        this.refreshAssignmentUi({
          siteFormDirty: false,
          saveError: '',
          saveMessage: '现场状态已保存，正在刷新详情和历史…',
        });
      }
      const [detailResult, historyResult] = await Promise.all([
        this.loadDetail(detailId, { preserve: true }),
        this.loadHistory(detailId, { preserve: true }),
      ]);
      if (!this.isCurrentSave(seq, detailId, warehouseId)) return undefined;
      const detailOk = detailResult === 'ok';
      const historyOk = historyResult === 'ok';
      let message = '现场状态已保存，详情和历史已刷新';
      if (!detailOk && !historyOk) {
        message = '现场状态已保存，但详情和历史刷新失败，请点击刷新重试';
      } else if (!detailOk) {
        message = '现场状态已保存，但详情刷新失败，请点击“刷新详情”重试';
      } else if (!historyOk) {
        message = '现场状态已保存，但历史刷新失败，请点击“重试历史”重试';
      }
      this.setData({
        saving: false,
        saveError: '',
        saveMessage: message,
      });
      return undefined;
    } catch (error) {
      if (!this.isCurrentSave(seq, detailId, warehouseId)) return undefined;
      const accessLost = isReadAccessError(error);
      this.setData({
        saving: false,
        saveError: describeDailyNeedSaveError(error),
        ...(accessLost ? { canWrite: false } : {}),
      });
      return undefined;
    }
  },

  canModifyAssignments() {
    return Boolean(
      this.data.canUse
      && this.data.canWrite
      && this.data.detail
      && isEditableApplicationStatus(this.data.detail.application_status)
      && !this.data.detailLoading
      && !this.data.saving
      && !this.data.assignmentSaving
      && !this.data.submittingApplication,
    );
  },

  onAssignmentResourceChange(event) {
    if (!this.canModifyAssignments()) return undefined;
    const rowIndex = Number(event?.currentTarget?.dataset?.index);
    const optionIndex = Number(event?.detail?.value);
    const rows = Array.isArray(this.data.assignmentRows) ? this.data.assignmentRows : [];
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length
      || !Number.isInteger(optionIndex) || optionIndex < 0
      || optionIndex >= this.data.resourceOptions.length) {
      return undefined;
    }
    const option = this.data.resourceOptions[optionIndex];
    const nextRows = rows.map((row, index) => (
      index === rowIndex
        ? { ...row, resourceId: option.id, resourceName: option.name }
        : row
    ));
    this.refreshAssignmentUi({
      assignmentRows: nextRows,
      assignmentsDirty: true,
      assignmentError: '',
      assignmentSuccess: '',
      submitError: '',
      submitSuccess: '',
    });
    return undefined;
  },

  onAssignmentWorkerChange(event) {
    if (!this.canModifyAssignments()) return undefined;
    const rowIndex = Number(event?.currentTarget?.dataset?.index);
    const optionIndex = Number(event?.detail?.value);
    const rows = Array.isArray(this.data.assignmentRows) ? this.data.assignmentRows : [];
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length
      || !Number.isInteger(optionIndex) || optionIndex < 0
      || optionIndex >= this.data.workerOptions.length) {
      return undefined;
    }
    const option = this.data.workerOptions[optionIndex];
    const nextRows = rows.map((row, index) => (
      index === rowIndex
        ? { ...row, workerId: option.id, workerName: option.name }
        : row
    ));
    this.refreshAssignmentUi({
      assignmentRows: nextRows,
      assignmentsDirty: true,
      assignmentError: '',
      assignmentSuccess: '',
      submitError: '',
      submitSuccess: '',
    });
    return undefined;
  },

  onAddAssignment() {
    if (!this.canModifyAssignments()) return undefined;
    const rows = Array.isArray(this.data.assignmentRows) ? this.data.assignmentRows : [];
    this.refreshAssignmentUi({
      assignmentRows: [...rows, this.newAssignmentRow()],
      assignmentsDirty: true,
      assignmentError: '',
      assignmentSuccess: '',
      submitError: '',
      submitSuccess: '',
    });
    return undefined;
  },

  onRemoveAssignment(event) {
    if (!this.canModifyAssignments()) return undefined;
    const rowIndex = Number(event?.currentTarget?.dataset?.index);
    const rows = Array.isArray(this.data.assignmentRows) ? this.data.assignmentRows : [];
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rows.length) {
      return undefined;
    }
    this.refreshAssignmentUi({
      assignmentRows: rows.filter((row, index) => index !== rowIndex),
      assignmentsDirty: true,
      assignmentError: '',
      assignmentSuccess: '',
      submitError: '',
      submitSuccess: '',
    });
    return undefined;
  },

  isCurrentAssignmentSave(seq, needId, warehouseId) {
    return seq === this.assignmentSaveSeq
      && needId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse
      && Boolean(this.data.detail);
  },

  async onSaveAssignments() {
    const detailId = cleanText(this.data.detailId);
    if (!detailId || !this.data.canUse || !this.data.canWrite || !this.data.detail
      || !isEditableApplicationStatus(this.data.detail.application_status)
      || this.data.detailLoading || this.data.saving
      || this.data.assignmentSaving || this.data.submittingApplication) {
      return undefined;
    }
    const built = buildAssignmentsPayload(this.data.assignmentRows);
    if (built.error) {
      this.refreshAssignmentUi({
        assignmentError: built.error,
        assignmentSuccess: '',
        submitError: '',
        submitSuccess: '',
      });
      return undefined;
    }
    const warehouseId = cleanText(this.data.warehouseId);
    const seq = (this.assignmentSaveSeq || 0) + 1;
    this.assignmentSaveSeq = seq;
    this.refreshAssignmentUi({
      assignmentSaving: true,
      assignmentError: '',
      assignmentSuccess: '',
      submitError: '',
      submitSuccess: '',
    });
    try {
      await request({
        path: buildDailyNeedAssignmentsPath(detailId),
        method: 'PUT',
        data: built.payload,
      });
      if (!this.isCurrentAssignmentSave(seq, detailId, warehouseId)) return undefined;
      const [detailResult, historyResult] = await Promise.all([
        this.loadDetail(detailId, { preserve: true, resetAssignments: true }),
        this.loadHistory(detailId, { preserve: true }),
      ]);
      if (!this.isCurrentAssignmentSave(seq, detailId, warehouseId)) return undefined;
      const bothOk = detailResult === 'ok' && historyResult === 'ok';
      this.refreshAssignmentUi({
        assignmentSaving: false,
        assignmentsDirty: false,
        assignmentError: '',
        assignmentSuccess: bothOk
          ? '资源安排已保存，详情和历史已刷新'
          : '资源安排已保存，但详情或历史刷新失败，请点击刷新重试',
      });
      return undefined;
    } catch (error) {
      if (!this.isCurrentAssignmentSave(seq, detailId, warehouseId)) return undefined;
      const status = errorStatus(error);
      const message = describeAssignmentSaveError(error);
      const accessLost = isReadAccessError(error);
      if (status === 409) {
        await Promise.all([
          this.loadDetail(detailId, { preserve: true, resetAssignments: true }),
          this.loadHistory(detailId, { preserve: true }),
        ]);
        if (!this.isCurrentAssignmentSave(seq, detailId, warehouseId)) return undefined;
      }
      this.refreshAssignmentUi({
        assignmentSaving: false,
        assignmentError: message,
        assignmentSuccess: '',
        ...(accessLost ? { canWrite: false } : {}),
      });
      return undefined;
    }
  },

  isCurrentApplicationSubmit(seq, needId, warehouseId) {
    return seq === this.applicationSubmitSeq
      && needId === cleanText(this.data.detailId)
      && warehouseId === cleanText(this.data.warehouseId)
      && this.data.canUse
      && Boolean(this.data.detail);
  },

  async onSubmitApplication() {
    const detailId = cleanText(this.data.detailId);
    if (!detailId || !this.data.canUse || !this.data.canWrite || !this.data.detail
      || !this.data.canSubmitApplication || this.data.assignmentsDirty
      || this.data.assignmentSaving || this.data.submittingApplication
      || this.data.saving || this.data.detailLoading
      || !isEditableApplicationStatus(this.data.detail.application_status)
      || !savedAssignmentsValid(this.data.detail)) {
      return undefined;
    }
    const warehouseId = cleanText(this.data.warehouseId);
    const seq = (this.applicationSubmitSeq || 0) + 1;
    this.applicationSubmitSeq = seq;
    this.refreshAssignmentUi({
      submittingApplication: true,
      submitError: '',
      submitSuccess: '',
      assignmentError: '',
      assignmentSuccess: '',
    });
    try {
      const result = await request({
        path: buildDailyNeedApplicationSubmitPath(detailId),
        method: 'POST',
        data: {},
      });
      if (!this.isCurrentApplicationSubmit(seq, detailId, warehouseId)) return undefined;
      let provisional = null;
      if (result && typeof result === 'object' && !Array.isArray(result)
        && cleanText(result.id).toLowerCase() === detailId.toLowerCase()
        && (!cleanText(result.warehouse_id)
          || cleanText(result.warehouse_id) === warehouseId)) {
        try {
          provisional = decorateDailyNeedDetail(result);
        } catch {
          provisional = null;
        }
      }
      if (provisional) this.refreshAssignmentUi({ detail: provisional });
      const [detailResult, historyResult] = await Promise.all([
        this.loadDetail(detailId, { preserve: true, resetAssignments: true }),
        this.loadHistory(detailId, { preserve: true }),
        this.loadFirstPage(),
      ]);
      if (!this.isCurrentApplicationSubmit(seq, detailId, warehouseId)) return undefined;
      let message = '申请已提交，详情、列表和历史已刷新。';
      if (detailResult !== 'ok' || historyResult !== 'ok') {
        message = '申请已提交，但最新详情或历史刷新失败，请点击刷新重试。';
      }
      this.refreshAssignmentUi({
        submittingApplication: false,
        submitError: '',
        submitSuccess: message,
      });
      return undefined;
    } catch (error) {
      if (!this.isCurrentApplicationSubmit(seq, detailId, warehouseId)) return undefined;
      const status = errorStatus(error);
      const message = describeApplicationSubmitError(error);
      const accessLost = isReadAccessError(error);
      if (status === 409 || status === 422) {
        await Promise.all([
          this.loadDetail(detailId, { preserve: true, resetAssignments: true }),
          this.loadHistory(detailId, { preserve: true }),
          this.loadFirstPage(),
        ]);
        if (!this.isCurrentApplicationSubmit(seq, detailId, warehouseId)) return undefined;
      }
      this.refreshAssignmentUi({
        submittingApplication: false,
        submitError: message,
        submitSuccess: '',
        ...(accessLost ? { canWrite: false } : {}),
      });
      return undefined;
    }
  },

  async onPullDownRefresh() {
    try {
      if (this.data.permissionRetryable && !this.data.canUse) {
        await this.loadPagePermissions();
        return undefined;
      }
      if (!this.data.canUse || this.data.saving || this.data.assignmentSaving
        || this.data.submittingApplication) return undefined;
      const tasks = [this.loadFirstPage()];
      const detailId = cleanText(this.data.detailId);
      if (detailId) {
        tasks.push(this.loadDetail(detailId, { preserve: Boolean(this.data.detail) }));
        tasks.push(this.loadHistory(detailId, {
          preserve: Boolean(this.data.historyReady || this.data.history.length),
        }));
      }
      await Promise.all(tasks);
      return undefined;
    } finally {
      if (typeof wx.stopPullDownRefresh === 'function') wx.stopPullDownRefresh();
    }
  },
});
