const { request } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  buildImportFacetsPath,
  buildInStockDetailPath,
  buildInStockLocationsPath,
  buildInStockObjectsPath,
  buildUnfilteredLocationsPath,
  decorateImportOptions,
  decorateLocationBuckets,
  decorateStockDetail,
  decorateStockObject,
  describeStockError,
  fetchImportOptions,
  hasActiveStockFilters,
  hasPrewarehouseStockAccess,
  mergeUniqueStockObjects,
  normalizeObjectsPage,
  normalizeStockFilters,
  nonLocationFilterKey,
} = require('../../utils/prewarehouse-stock');

const HAS_PALLET_OPTIONS = [
  { value: null, label: '全部' },
  { value: true, label: '有托盘' },
  { value: false, label: '无托盘' },
];

const EMPTY_FILTERS = {
  q: '',
  locations: [],
  locationMissing: false,
  deliveryNotes: [],
  importIds: [],
  hasPallet: null,
  hasPalletIndex: 0,
  hasPalletLabel: '全部',
  hasActiveFilters: false,
  locationFilterActive: false,
};

const EMPTY_STOCK_DATA = {
  objects: [],
  total: 0,
  offset: 0,
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: '',
  loadMoreError: '',
  locationsSummary: [],
  summaryLoading: false,
  summaryError: '',
  locationOptions: [],
  locationOptionsLoading: false,
  locationOptionsError: '',
  importOptions: [],
  importOptionsLoading: false,
  importOptionsError: '',
  detailObjectId: '',
  detailLoading: false,
  detailError: '',
  detail: null,
};

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function currentFilters(page) {
  return normalizeStockFilters({
    q: page.data.q,
    locations: page.data.locations,
    locationMissing: page.data.locationMissing,
    deliveryNotes: page.data.deliveryNotes,
    importIds: page.data.importIds,
    hasPallet: page.data.hasPallet,
  });
}

function hasPalletIndex(value) {
  const index = HAS_PALLET_OPTIONS.findIndex((option) => option.value === value);
  return index < 0 ? 0 : index;
}

function hasPalletLabel(value) {
  return HAS_PALLET_OPTIONS[hasPalletIndex(value)].label;
}

function permissionError(warehouseId, session) {
  if (!warehouseId) return '请先选择仓库';
  if (!session?.user) return '当前账号无可查看权限';
  return '当前账号无可查看权限';
}

function mustConfirmAllowedPages(warehouseId, session) {
  return Boolean(warehouseId)
    && Boolean(session?.user)
    && !Array.isArray(session.user.allowed_pages);
}

Page({
  data: {
    session: null,
    warehouseId: '',
    canUse: false,
    permissionLoading: false,
    permissionRetryable: false,
    accessError: '',
    ...EMPTY_FILTERS,
    ...EMPTY_STOCK_DATA,
    filtersExpanded: true,
    queryInput: '',
    deliveryNoteInput: '',
    hasPalletOptions: HAS_PALLET_OPTIONS,
  },

  onLoad() {
    const session = requireSession();
    if (!session) return undefined;
    this.listSeq = 0;
    this.summarySeq = 0;
    this.locationOptionsSeq = 0;
    this.importOptionsSeq = 0;
    this.detailSeq = 0;
    this.permissionSeq = 0;
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseStockAccess(session);
    const mustConfirm = mustConfirmAllowedPages(warehouseId, session);
    this.setData({
      session,
      warehouseId,
      canUse,
      permissionLoading: mustConfirm,
      permissionRetryable: false,
      accessError: canUse || mustConfirm
        ? ''
        : permissionError(warehouseId, session),
    });
    if (mustConfirm) return this.loadPagePermissions();
    return undefined;
  },

  async onShow() {
    const session = requireSession();
    if (!session) return;
    const warehouseId = cleanText(session.warehouseId);
    if (warehouseId !== cleanText(this.data.warehouseId)) {
      this.invalidateAllRequests();
      const canUse = hasPrewarehouseStockAccess(session);
      const mustConfirm = mustConfirmAllowedPages(warehouseId, session);
      this.setData({
        session,
        warehouseId,
        canUse,
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: canUse || mustConfirm
          ? ''
          : permissionError(warehouseId, session),
        ...EMPTY_FILTERS,
        ...EMPTY_STOCK_DATA,
        queryInput: '',
        deliveryNoteInput: '',
      });
      if (mustConfirm) return this.loadPagePermissions();
      if (canUse) return this.loadStock();
      return;
    }
    if (!this.data.canUse) return;
    this.setData({ session });
    await this.loadStock();
  },

  onUnload() {
    this.invalidateAllRequests();
  },

  invalidateAllRequests() {
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.listSeq = (this.listSeq || 0) + 1;
    this.summarySeq = (this.summarySeq || 0) + 1;
    this.locationOptionsSeq = (this.locationOptionsSeq || 0) + 1;
    this.importOptionsSeq = (this.importOptionsSeq || 0) + 1;
    this.detailSeq = (this.detailSeq || 0) + 1;
  },

  async loadPagePermissions() {
    if (!this.data.session?.user || !cleanText(this.data.warehouseId)) return;
    const seq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = seq;
    this.setData({
      permissionLoading: true,
      permissionRetryable: false,
      canUse: false,
      accessError: '',
    });
    try {
      const data = await request({ path: '/auth/me' });
      if (seq !== this.permissionSeq) return;
      if (!Array.isArray(data?.allowed_pages)) {
        this.setData({
          permissionLoading: false,
          permissionRetryable: true,
          canUse: false,
          accessError: '未能确认当前账号的查看权限，请重试',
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
      const canUse = hasPrewarehouseStockAccess(next);
      this.setData({
        session: next,
        warehouseId,
        canUse,
        permissionLoading: false,
        permissionRetryable: false,
        accessError: canUse ? '' : permissionError(warehouseId, next),
      });
      if (canUse) await this.loadStock();
    } catch (error) {
      if (seq !== this.permissionSeq) return;
      this.setData({
        permissionLoading: false,
        permissionRetryable: true,
        canUse: false,
        accessError: error?.statusCode === 403
          ? '当前账号无可查看权限'
          : '无法确认当前账号的查看权限，请重试',
      });
    }
  },

  onRetryPermission() {
    if (!this.data.permissionRetryable || this.data.canUse) return undefined;
    return this.loadPagePermissions();
  },

  async loadStock() {
    if (!this.data.canUse || !cleanText(this.data.warehouseId)) return;
    await Promise.all([
      this.loadObjects({ reset: true }),
      this.loadSummary(),
      this.loadLocationOptions(),
      this.loadImportOptions(),
    ]);
  },

  async onPullDownRefresh() {
    try {
      if (!this.data.canUse) return;
      await this.loadStock();
      if (this.data.detailObjectId) {
        await this.loadDetail(this.data.detailObjectId);
      }
    } finally {
      if (wx.stopPullDownRefresh) wx.stopPullDownRefresh();
    }
  },

  async loadObjects({ reset = true } = {}) {
    if (!this.data.canUse) return;
    if (!reset) return this.loadMoreObjects();

    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    this.setData({
      loading: true,
      loadingMore: false,
      error: '',
      loadMoreError: '',
      objects: [],
      total: 0,
      offset: 0,
      hasMore: false,
    });
    try {
      const payload = await request({
        path: buildInStockObjectsPath({
          warehouseId: this.data.warehouseId,
          filters: currentFilters(this),
          offset: 0,
        }),
      });
      if (seq !== this.listSeq) return;
      const page = normalizeObjectsPage(payload, 0);
      const objects = mergeUniqueStockObjects(
        [],
        page.objects.map((item) => decorateStockObject(item)),
      );
      const nextOffset = page.offset + page.objects.length;
      this.setData({
        objects,
        total: page.total,
        offset: nextOffset,
        hasMore: page.objects.length > 0 && nextOffset < page.total,
        loading: false,
        error: '',
      });
    } catch (error) {
      if (seq !== this.listSeq) return;
      this.setData({
        loading: false,
        error: describeStockError(error, '读取在库对象失败，请稍后重试'),
        objects: [],
        total: 0,
        offset: 0,
        hasMore: false,
      });
    }
  },

  async loadMoreObjects() {
    if (
      !this.data.canUse
      || this.data.loading
      || this.data.loadingMore
      || !this.data.hasMore
    ) return;
    const seq = this.listSeq || 0;
    const requestedOffset = this.data.offset;
    this.setData({ loadingMore: true, loadMoreError: '' });
    try {
      const payload = await request({
        path: buildInStockObjectsPath({
          warehouseId: this.data.warehouseId,
          filters: currentFilters(this),
          offset: requestedOffset,
        }),
      });
      if (seq !== this.listSeq) return;
      const page = normalizeObjectsPage(payload, requestedOffset);
      const incoming = page.objects.map((item) => decorateStockObject(item));
      const objects = mergeUniqueStockObjects(this.data.objects, incoming);
      const nextOffset = page.offset + page.objects.length;
      this.setData({
        objects,
        total: page.total,
        offset: nextOffset,
        hasMore: page.objects.length > 0 && nextOffset < page.total,
        loadingMore: false,
        loadMoreError: '',
      });
    } catch (error) {
      if (seq !== this.listSeq) return;
      this.setData({
        loadingMore: false,
        loadMoreError: describeStockError(error, '加载更多失败，请重试'),
      });
    }
  },

  onLoadMore() {
    return this.loadMoreObjects();
  },

  onReachBottom() {
    if (this.data.detailObjectId) return undefined;
    return this.loadMoreObjects();
  },

  onRetryObjects() {
    if (!this.data.canUse) return undefined;
    return this.loadObjects({ reset: true });
  },

  onRetryLoadMore() {
    return this.loadMoreObjects();
  },

  async loadSummary() {
    if (!this.data.canUse) return;
    const seq = (this.summarySeq || 0) + 1;
    this.summarySeq = seq;
    this.setData({
      summaryLoading: true,
      summaryError: '',
      locationsSummary: [],
    });
    try {
      const payload = await request({
        path: buildInStockLocationsPath({
          warehouseId: this.data.warehouseId,
          filters: currentFilters(this),
        }),
      });
      if (seq !== this.summarySeq) return;
      const locations = Array.isArray(payload?.locations) ? payload.locations : [];
      this.setData({
        locationsSummary: decorateLocationBuckets(locations, currentFilters(this)),
        summaryLoading: false,
        summaryError: '',
      });
    } catch (error) {
      if (seq !== this.summarySeq) return;
      this.setData({
        summaryLoading: false,
        summaryError: describeStockError(error, '读取库位情况失败，请稍后重试'),
        locationsSummary: [],
      });
    }
  },

  onRetrySummary() {
    if (!this.data.canUse) return undefined;
    return this.loadSummary();
  },

  async loadLocationOptions() {
    if (!this.data.canUse) return;
    const seq = (this.locationOptionsSeq || 0) + 1;
    this.locationOptionsSeq = seq;
    this.setData({
      locationOptionsLoading: true,
      locationOptionsError: '',
      locationOptions: [],
    });
    try {
      const payload = await request({
        path: buildUnfilteredLocationsPath(this.data.warehouseId),
      });
      if (seq !== this.locationOptionsSeq) return;
      const locations = Array.isArray(payload?.locations) ? payload.locations : [];
      this.setData({
        locationOptions: decorateLocationBuckets(locations, currentFilters(this)),
        locationOptionsLoading: false,
        locationOptionsError: '',
      });
    } catch (error) {
      if (seq !== this.locationOptionsSeq) return;
      this.setData({
        locationOptionsLoading: false,
        locationOptionsError: describeStockError(error, '读取库位候选失败，请稍后重试'),
        locationOptions: [],
      });
    }
  },

  onRetryLocationOptions() {
    if (!this.data.canUse) return undefined;
    return this.loadLocationOptions();
  },

  async loadImportOptions() {
    if (!this.data.canUse) return;
    const seq = (this.importOptionsSeq || 0) + 1;
    this.importOptionsSeq = seq;
    this.setData({
      importOptionsLoading: true,
      importOptionsError: '',
      importOptions: [],
    });
    try {
      const warehouseId = this.data.warehouseId;
      const options = await fetchImportOptions(({ offset }) => request({
        path: buildImportFacetsPath(warehouseId, offset),
      }));
      if (seq !== this.importOptionsSeq) return;
      this.setData({
        importOptions: decorateImportOptions(options, currentFilters(this)),
        importOptionsLoading: false,
        importOptionsError: '',
      });
    } catch (error) {
      if (seq !== this.importOptionsSeq) return;
      this.setData({
        importOptionsLoading: false,
        importOptionsError: describeStockError(error, '读取来源清单选项失败，请稍后重试'),
        importOptions: [],
      });
    }
  },

  onRetryImportOptions() {
    if (!this.data.canUse) return undefined;
    return this.loadImportOptions();
  },

  toggleFilters() {
    this.setData({ filtersExpanded: !this.data.filtersExpanded });
  },

  onQueryInput(event) {
    this.setData({ queryInput: String(event?.detail?.value ?? '') });
  },

  onConfirmSearch(event) {
    if (!this.data.canUse) return undefined;
    const raw = event?.detail?.value !== undefined
      ? event.detail.value
      : this.data.queryInput;
    const q = cleanText(raw);
    return this.applyFilterPatch({ q }, { queryInput: q });
  },

  onHasPalletChange(event) {
    const index = Number(event?.detail?.value);
    const option = HAS_PALLET_OPTIONS[index];
    if (!option || !Number.isInteger(index)) return undefined;
    return this.applyFilterPatch({ hasPallet: option.value });
  },

  toggleLocation(location) {
    if (location === null || location === undefined) {
      return this.applyFilterPatch({
        locationMissing: !this.data.locationMissing,
      });
    }
    const value = cleanText(location);
    if (!value) {
      return this.applyFilterPatch({
        locationMissing: !this.data.locationMissing,
      });
    }
    const selected = this.data.locations.includes(value);
    return this.applyFilterPatch({
      locations: selected
        ? this.data.locations.filter((item) => item !== value)
        : [...this.data.locations, value],
    });
  },

  onLocationOptionTap(event) {
    const index = Number(event?.currentTarget?.dataset?.index);
    if (!Number.isInteger(index) || index < 0) return undefined;
    const option = this.data.locationOptions[index];
    if (!option) return undefined;
    return this.toggleLocation(
      option.key === 'missing-location' ? null : option.actual_storage_location,
    );
  },

  onLocationCardTap(event) {
    const index = Number(event?.currentTarget?.dataset?.index);
    if (!Number.isInteger(index) || index < 0) return undefined;
    const bucket = this.data.locationsSummary[index];
    if (!bucket) return undefined;
    return this.toggleLocation(
      bucket.key === 'missing-location' ? null : bucket.actual_storage_location,
    );
  },

  clearLocations() {
    if (!this.data.canUse || !this.data.locationFilterActive) return undefined;
    return this.applyFilterPatch({ locations: [], locationMissing: false });
  },

  onDeliveryNoteInput(event) {
    this.setData({
      deliveryNoteInput: String(event?.detail?.value ?? ''),
    });
  },

  onAddDeliveryNote(event) {
    if (!this.data.canUse) return undefined;
    const raw = event?.detail?.value !== undefined
      ? event.detail.value
      : this.data.deliveryNoteInput;
    const deliveryNote = cleanText(raw);
    if (!deliveryNote) {
      this.setData({ deliveryNoteInput: '' });
      return undefined;
    }
    if (this.data.deliveryNotes.includes(deliveryNote)) {
      this.setData({ deliveryNoteInput: '' });
      return undefined;
    }
    return this.applyFilterPatch(
      { deliveryNotes: [...this.data.deliveryNotes, deliveryNote] },
      { deliveryNoteInput: '' },
    );
  },

  onRemoveDeliveryNote(event) {
    const deliveryNote = cleanText(event?.currentTarget?.dataset?.value);
    if (!deliveryNote || !this.data.canUse) return undefined;
    return this.applyFilterPatch({
      deliveryNotes: this.data.deliveryNotes.filter(
        (item) => item !== deliveryNote,
      ),
    });
  },

  onImportOptionTap(event) {
    const index = Number(event?.currentTarget?.dataset?.index);
    if (!Number.isInteger(index) || index < 0) return undefined;
    const option = this.data.importOptions[index];
    if (!option) return undefined;
    const importId = option.import_id;
    const selected = this.data.importIds.includes(importId);
    return this.applyFilterPatch({
      importIds: selected
        ? this.data.importIds.filter((item) => item !== importId)
        : [...this.data.importIds, importId],
    });
  },

  clearFilters() {
    if (!this.data.canUse) return undefined;
    return this.applyFilterPatch(
      {
        q: '',
        locations: [],
        locationMissing: false,
        deliveryNotes: [],
        importIds: [],
        hasPallet: null,
      },
      { queryInput: '', deliveryNoteInput: '' },
    );
  },

  applyFilterPatch(patch = {}, extraData = {}) {
    if (!this.data.canUse) return undefined;
    const previous = currentFilters(this);
    const next = normalizeStockFilters({ ...previous, ...patch });
    const nonLocationChanged = nonLocationFilterKey(previous)
      !== nonLocationFilterKey(next);

    this.detailSeq = (this.detailSeq || 0) + 1;
    this.setData({
      q: next.q,
      locations: next.locations,
      locationMissing: next.locationMissing,
      deliveryNotes: next.deliveryNotes,
      importIds: next.importIds,
      hasPallet: next.hasPallet,
      hasPalletIndex: hasPalletIndex(next.hasPallet),
      hasPalletLabel: hasPalletLabel(next.hasPallet),
      hasActiveFilters: hasActiveStockFilters(next),
      locationFilterActive: next.locations.length > 0 || next.locationMissing,
      locationOptions: decorateLocationBuckets(this.data.locationOptions, next),
      locationsSummary: decorateLocationBuckets(this.data.locationsSummary, next),
      importOptions: decorateImportOptions(this.data.importOptions, next),
      detailObjectId: '',
      detailLoading: false,
      detailError: '',
      detail: null,
      ...extraData,
    });

    const tasks = [this.loadObjects({ reset: true })];
    if (nonLocationChanged) tasks.push(this.loadSummary());
    return Promise.all(tasks);
  },

  async loadDetail(objectId) {
    const id = cleanText(objectId);
    if (!this.data.canUse || !id) return;
    const seq = (this.detailSeq || 0) + 1;
    this.detailSeq = seq;
    this.setData({
      detailObjectId: id,
      detailLoading: true,
      detailError: '',
      detail: null,
    });
    try {
      const payload = await request({ path: buildInStockDetailPath(id) });
      if (seq !== this.detailSeq) return;
      const detail = decorateStockDetail(payload);
      if (!detail) {
        this.setData({
          detailLoading: false,
          detailError: '详情数据不完整，请重试',
          detail: null,
        });
        return;
      }
      this.setData({
        detail,
        detailLoading: false,
        detailError: '',
      });
    } catch (error) {
      if (seq !== this.detailSeq) return;
      this.setData({
        detailLoading: false,
        detail: null,
        detailError: describeStockError(error, '读取在库对象详情失败，请稍后重试'),
      });
    }
  },

  openDetail(objectId) {
    if (!this.data.canUse) return undefined;
    return this.loadDetail(objectId);
  },

  onObjectTap(event) {
    return this.openDetail(event?.currentTarget?.dataset?.id);
  },

  onDetailRetry() {
    if (!this.data.detailObjectId) return undefined;
    return this.loadDetail(this.data.detailObjectId);
  },

  closeDetail() {
    this.detailSeq = (this.detailSeq || 0) + 1;
    this.setData({
      detailObjectId: '',
      detailLoading: false,
      detailError: '',
      detail: null,
    });
  },

  backToHome() {
    wx.reLaunch({ url: '/pages/home/index' });
  },
});
