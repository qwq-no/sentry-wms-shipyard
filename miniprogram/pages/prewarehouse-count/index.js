const { request } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateCountPayload,
  decorateDeliveryNote,
  describeCountError,
  exactPalletMatches,
  groupVisibleObjects,
  hasPrewarehouseCountAccess,
  isCountConflictError,
  mergeDraftIntoObject,
  needsPrewarehouseCountPermission,
  prewarehouseCountAccessError,
  validateRegistrationForm,
  visibleObjectsForTab,
} = require('../../utils/prewarehouse-count');

const EMPTY_LIST = {
  deliveryNotes: [],
  listTotal: 0,
  listLoading: false,
  listError: '',
  opening: false,
  openingDeliveryNoteNo: '',
  openError: '',
  openRetryNoteNo: '',
};

const EMPTY_WORKBENCH = {
  activeSessionId: '',
  activeDeliveryNoteNo: '',
  countSession: null,
  objects: [],
  visibleObjects: [],
  displayGroups: [],
  activeTab: 'unregistered',
  keyword: '',
  keywordFocus: false,
  selectedObjectKey: '',
  selectedObject: null,
  formLocation: '',
  locationError: '',
  formError: '',
  submitError: '',
  submitting: false,
  closing: false,
  closePromptOpen: false,
  closeError: '',
  sessionRefreshing: false,
  sessionError: '',
  sessionStale: false,
};

function cleanText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function warehousePayloadId(value) {
  const number = Number(value);
  if (Number.isInteger(number) && number > 0) return number;
  return value;
}

function isCurrentScope(page, scope) {
  return scope === page.scopeSeq;
}

Page({
  data: {
    session: null,
    warehouseId: '',
    canUse: false,
    permissionLoading: false,
    permissionRetryable: false,
    accessError: '',
    ...EMPTY_LIST,
    ...EMPTY_WORKBENCH,
  },

  onLoad() {
    this.scopeSeq = 0;
    this.permissionSeq = 0;
    this.listSeq = 0;
    this.openSeq = 0;
    this.sessionSeq = 0;
    this.registrationSeq = 0;
    this.closeSeq = 0;
    this.openingLock = false;
    const session = requireSession();
    if (!session) return undefined;
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseCountAccess(session);
    const mustConfirm = needsPrewarehouseCountPermission(session);
    this.setData({
      session,
      warehouseId,
      canUse,
      permissionLoading: mustConfirm,
      permissionRetryable: false,
      accessError: canUse || mustConfirm
        ? ''
        : prewarehouseCountAccessError(session),
    });
    if (mustConfirm) return this.loadPagePermissions();
    return undefined;
  },

  async onShow() {
    const session = requireSession();
    if (!session) return undefined;
    const warehouseId = cleanText(session.warehouseId);
    const canUse = hasPrewarehouseCountAccess(session);
    const mustConfirm = needsPrewarehouseCountPermission(session);
    const warehouseChanged = warehouseId !== cleanText(this.data.warehouseId);

    if (warehouseChanged) {
      this.invalidateAllRequests();
      this.openingLock = false;
      this.setData({
        ...EMPTY_LIST,
        ...EMPTY_WORKBENCH,
        session,
        warehouseId,
        canUse,
        permissionLoading: mustConfirm,
        permissionRetryable: false,
        accessError: canUse || mustConfirm
          ? ''
          : prewarehouseCountAccessError(session),
      });
      if (mustConfirm) return this.loadPagePermissions();
      if (canUse) return this.loadDeliveryNotes();
      return undefined;
    }

    if (this.data.permissionLoading) {
      this.setData({ session });
      return undefined;
    }

    if (mustConfirm) {
      if (this.data.canUse || !this.data.permissionRetryable) {
        this.invalidateAllRequests();
        this.openingLock = false;
        this.setData({
          ...EMPTY_LIST,
          ...EMPTY_WORKBENCH,
          session,
          warehouseId,
          canUse: false,
          permissionLoading: true,
          permissionRetryable: false,
          accessError: '',
        });
        return this.loadPagePermissions();
      }
      return undefined;
    }

    if (!canUse) {
      if (this.data.canUse || this.data.activeSessionId || this.data.deliveryNotes.length) {
        this.invalidateAllRequests();
        this.openingLock = false;
        this.setData({
          ...EMPTY_LIST,
          ...EMPTY_WORKBENCH,
          session,
          warehouseId,
          canUse: false,
          permissionLoading: false,
          permissionRetryable: false,
          accessError: prewarehouseCountAccessError(session),
        });
        return undefined;
      }
      this.setData({
        session,
        canUse: false,
        permissionLoading: false,
        accessError: prewarehouseCountAccessError(session),
      });
      return undefined;
    }

    this.setData({
      session,
      canUse: true,
      permissionLoading: false,
      permissionRetryable: false,
      accessError: '',
    });
    if (this.isWriteBusy()) return undefined;
    if (this.data.activeSessionId) {
      return this.refreshActiveSession({ preserveDraft: true });
    }
    return this.loadDeliveryNotes();
  },

  onUnload() {
    this.invalidateAllRequests();
    this.openingLock = false;
  },

  invalidateAllRequests() {
    this.scopeSeq = (this.scopeSeq || 0) + 1;
    this.permissionSeq = (this.permissionSeq || 0) + 1;
    this.listSeq = (this.listSeq || 0) + 1;
    this.openSeq = (this.openSeq || 0) + 1;
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.registrationSeq = (this.registrationSeq || 0) + 1;
    this.closeSeq = (this.closeSeq || 0) + 1;
  },

  isWriteBusy() {
    return Boolean(
      this.data.submitting
      || this.data.closing
      || this.data.opening
      || this.data.closePromptOpen,
    );
  },

  async loadPagePermissions() {
    const session = this.data.session;
    if (!session?.user || !cleanText(this.data.warehouseId)) return;
    const seq = (this.permissionSeq || 0) + 1;
    this.permissionSeq = seq;
    const scope = this.scopeSeq;
    this.setData({
      permissionLoading: true,
      permissionRetryable: false,
      canUse: false,
      accessError: '',
    });
    try {
      const data = await request({ path: '/auth/me' });
      if (!isCurrentScope(this, scope) || seq !== this.permissionSeq) return;
      if (!Array.isArray(data?.allowed_pages)) {
        this.setData({
          permissionLoading: false,
          permissionRetryable: true,
          canUse: false,
          accessError: '未能确认当前账号的作业权限，请重试',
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
      const canUse = hasPrewarehouseCountAccess(next);
      this.setData({
        session: next,
        warehouseId,
        canUse,
        permissionLoading: false,
        permissionRetryable: false,
        accessError: canUse ? '' : prewarehouseCountAccessError(next),
      });
      if (canUse) await this.loadDeliveryNotes();
    } catch (error) {
      if (!isCurrentScope(this, scope) || seq !== this.permissionSeq) return;
      this.setData({
        permissionLoading: false,
        permissionRetryable: true,
        canUse: false,
        accessError: error?.statusCode === 403
          ? '当前账号没有该作业权限'
          : '无法确认当前账号的作业权限，请重试',
      });
    }
  },

  onRetryPermission() {
    if (!this.data.permissionRetryable || this.data.canUse) return undefined;
    return this.loadPagePermissions();
  },

  async onPullDownRefresh() {
    try {
      if (!this.data.canUse || this.isWriteBusy()) return;
      if (this.data.activeSessionId) {
        await this.refreshActiveSession({ preserveDraft: true });
      } else {
        await this.loadDeliveryNotes();
      }
    } finally {
      if (wx.stopPullDownRefresh) wx.stopPullDownRefresh();
    }
  },

  backToHome() {
    wx.reLaunch({ url: '/pages/home/index' });
  },

  async loadDeliveryNotes({ preserveOpenError = false } = {}) {
    if (!this.data.canUse || !cleanText(this.data.warehouseId)) return;
    const scope = this.scopeSeq;
    const seq = (this.listSeq || 0) + 1;
    this.listSeq = seq;
    const clearingOpenError = !preserveOpenError;
    this.setData({
      listLoading: true,
      listError: '',
      ...(clearingOpenError ? { openError: '', openRetryNoteNo: '' } : {}),
    });
    try {
      const data = await request({
        path: buildDeliveryNotesPath(this.data.warehouseId),
        method: 'GET',
      });
      if (!isCurrentScope(this, scope) || seq !== this.listSeq) return;
      const notes = (Array.isArray(data?.delivery_notes) ? data.delivery_notes : [])
        .map(decorateDeliveryNote);
      const total = Number(data?.total);
      this.setData({
        deliveryNotes: notes,
        listTotal: Number.isFinite(total) ? total : notes.length,
        listLoading: false,
        listError: '',
      });
    } catch (error) {
      if (!isCurrentScope(this, scope) || seq !== this.listSeq) return;
      this.setData({
        listLoading: false,
        listError: describeCountError(error, '读取待清点送货单失败，请稍后重试'),
      });
    }
  },

  onRetryList() {
    if (this.data.listLoading) return undefined;
    return this.loadDeliveryNotes();
  },

  onRefreshFromOpenError() {
    if (this.data.listLoading || this.data.opening) return undefined;
    return this.loadDeliveryNotes();
  },

  onRetryOpen() {
    const noteNo = this.data.openRetryNoteNo;
    if (!noteNo || this.data.opening || this.data.openingLock) return undefined;
    const note = this.data.deliveryNotes.find(
      (item) => item.delivery_note_no === noteNo,
    );
    if (!note) return this.loadDeliveryNotes();
    return this.onDeliveryNoteTap({
      currentTarget: { dataset: { note: note.delivery_note_no } },
    });
  },

  async onDeliveryNoteTap(event) {
    if (this.openingLock || this.isWriteBusy()) return undefined;
    const noteNo = cleanText(
      event?.currentTarget?.dataset?.note
      ?? event?.currentTarget?.dataset?.deliveryNoteNo,
    );
    const note = this.data.deliveryNotes.find(
      (item) => item.delivery_note_no === noteNo,
    );
    if (!note) return undefined;

    const scope = this.scopeSeq;
    const seq = (this.openSeq || 0) + 1;
    this.openSeq = seq;
    this.openingLock = true;
    this.setData({
      opening: true,
      openingDeliveryNoteNo: note.delivery_note_no,
      openError: '',
      openRetryNoteNo: '',
    });
    try {
      let payload;
      if (note.status === 'NOT_STARTED') {
        payload = await request({
          path: buildCreateSessionPath(),
          method: 'POST',
          data: {
            warehouse_id: warehousePayloadId(this.data.warehouseId),
            delivery_note_no: note.delivery_note_no,
          },
        });
      } else {
        if (!note.session_id) throw new Error('missing session id');
        payload = await request({
          path: buildSessionPath(note.session_id),
          method: 'GET',
        });
      }
      if (!isCurrentScope(this, scope) || seq !== this.openSeq) return;
      if (!payload?.session?.session_id) throw new Error('invalid session payload');
      this.openingLock = false;
      this.activateSession(payload);
      return undefined;
    } catch (error) {
      if (!isCurrentScope(this, scope) || seq !== this.openSeq) return undefined;
      this.openingLock = false;
      this.setData({
        opening: false,
        openingDeliveryNoteNo: '',
        openError: describeCountError(error, '打开送货单失败，请稍后重试'),
        openRetryNoteNo: note.delivery_note_no,
      });
      if (error?.statusCode === 409 || error?.statusCode === 404) {
        await this.loadDeliveryNotes({ preserveOpenError: true });
      }
      return undefined;
    }
  },

  mergeSessionIntoNotes(session) {
    const replacement = decorateDeliveryNote(session);
    return this.data.deliveryNotes.map((note) => (
      note.delivery_note_no === replacement.delivery_note_no
        || (replacement.session_id && note.session_id === replacement.session_id)
        ? replacement
        : note
    ));
  },

  refreshVisibleObjects() {
    const objects = Array.isArray(this.data.objects) ? this.data.objects : [];
    const visibleObjects = visibleObjectsForTab(
      objects,
      this.data.activeTab,
      this.data.keyword,
    );
    const { palletObjects, poolObjects } = groupVisibleObjects(visibleObjects);
    const displayGroups = [];
    if (palletObjects.length) {
      displayGroups.push({
        key: 'pallet',
        title: '托盘对象',
        items: palletObjects,
      });
    }
    if (poolObjects.length) {
      displayGroups.push({
        key: 'pool',
        title: '无托盘货',
        items: poolObjects,
      });
    }
    this.setData({ visibleObjects, displayGroups });
  },

  activateSession(payload) {
    const decorated = decorateCountPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      activeSessionId: decorated.session.session_id || '',
      activeDeliveryNoteNo: decorated.session.delivery_note_no || '',
      countSession: decorated.session,
      objects: decorated.objects,
      opening: false,
      openingDeliveryNoteNo: '',
      openError: '',
      openRetryNoteNo: '',
      listLoading: false,
      listError: '',
    });
    this.refreshVisibleObjects();
  },

  async refreshActiveSession({
    preserveDraft = true,
    markStaleOnFailure = false,
  } = {}) {
    if (!this.data.canUse || !this.data.activeSessionId) return undefined;
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.sessionSeq || 0) + 1;
    this.sessionSeq = seq;
    this.setData({ sessionRefreshing: true, sessionError: '' });
    try {
      const payload = await request({
        path: buildSessionPath(sessionId),
        method: 'GET',
      });
      if (
        !isCurrentScope(this, scope)
        || seq !== this.sessionSeq
        || this.data.activeSessionId !== sessionId
      ) return;
      if (!payload?.session?.session_id) throw new Error('invalid session payload');
      if (cleanText(payload.session.session_id) !== sessionId) {
        this.setData({
          sessionRefreshing: false,
          sessionError: '会话状态已变化，请返回清单后重试',
        });
        return;
      }
      this.applyRefreshedPayload(payload, { preserveDraft });
    } catch (error) {
      if (
        !isCurrentScope(this, scope)
        || seq !== this.sessionSeq
        || this.data.activeSessionId !== sessionId
      ) return;
      this.setData({
        sessionRefreshing: false,
        sessionError: describeCountError(error, '读取当前送货单失败，请稍后重试'),
        ...(markStaleOnFailure ? { sessionStale: true } : {}),
      });
    }
  },

  applyRefreshedPayload(payload, { preserveDraft = true } = {}) {
    const fresh = decorateCountPayload(payload);
    const old = this.data;
    const freshByKey = new Map(fresh.objects.map((object) => [object.key, object]));
    let activeTab = old.activeTab;
    let selectedObjectKey = old.selectedObjectKey;
    let selectedObject = null;
    let formLocation = old.formLocation;
    let locationError = old.locationError;
    let formError = old.formError;
    const freshSelected = selectedObjectKey
      ? freshByKey.get(selectedObjectKey)
      : undefined;

    if (freshSelected) {
      const hasDraft = preserveDraft
        && old.selectedObject
        && !old.selectedObject.registered;
      if (hasDraft && !freshSelected.registered) {
        selectedObject = mergeDraftIntoObject(freshSelected, old.selectedObject);
      } else {
        selectedObject = freshSelected;
      }
      if (!preserveDraft) {
        formLocation = '';
        locationError = '';
        formError = '';
      }
      if (freshSelected.registered) activeTab = 'registered';
      else if (activeTab === 'registered') activeTab = 'unregistered';
    } else {
      selectedObjectKey = '';
      selectedObject = null;
      formLocation = '';
      locationError = '';
      formError = '';
    }

    this.setData({
      countSession: fresh.session,
      objects: fresh.objects,
      deliveryNotes: this.mergeSessionIntoNotes(fresh.session),
      activeTab,
      selectedObjectKey,
      selectedObject,
      formLocation,
      locationError,
      formError,
      sessionRefreshing: false,
      sessionError: '',
      sessionStale: false,
    });
    this.refreshVisibleObjects();
  },

  onRetrySession() {
    if (this.data.sessionRefreshing) return undefined;
    return this.refreshActiveSession({ preserveDraft: true });
  },

  onTabTap(event) {
    if (this.isWriteBusy()) return;
    const rawTab = event?.currentTarget?.dataset?.tab;
    const activeTab = rawTab === 'registered' ? 'registered' : 'unregistered';
    if (activeTab === this.data.activeTab) return;
    this.setData({
      activeTab,
      selectedObjectKey: '',
      selectedObject: null,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
    });
    this.refreshVisibleObjects();
  },

  onKeywordInput(event) {
    if (this.isWriteBusy()) return;
    const value = event?.detail?.value;
    this.setData({ keyword: value === null || value === undefined ? '' : String(value) });
    this.refreshVisibleObjects();
  },

  onClearKeyword() {
    if (this.isWriteBusy()) return;
    this.setData({ keyword: '' });
    this.refreshVisibleObjects();
  },

  onConfirmObjectSearch() {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const query = cleanText(this.data.keyword);
    this.setData({ keyword: query });
    this.refreshVisibleObjects();
    if (!query) return;
    const matches = exactPalletMatches(this.data.objects, query);
    if (matches.length === 1) {
      this.selectObject(matches[0]);
      return;
    }
    this.setData({
      selectedObjectKey: '',
      selectedObject: null,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
    });
  },

  onObjectTap(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const key = event?.currentTarget?.dataset?.key;
    const object = this.data.objects.find((item) => item.key === key);
    if (!object) return;
    this.selectObject(object);
  },

  selectObject(object) {
    if (!object) return;
    const editable = Boolean(this.data.countSession?.is_open)
      && !object.registered;
    const selectedObject = editable
      ? {
        ...object,
        lines: object.lines.map((line) => ({
          ...line,
          actual_quantity: '',
          error: '',
        })),
      }
      : { ...object };
    this.setData({
      activeTab: object.registered ? 'registered' : 'unregistered',
      selectedObjectKey: object.key,
      selectedObject,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
    });
    this.refreshVisibleObjects();
  },

  onCancelSelection() {
    if (this.data.submitting || this.data.closing) return;
    this.setData({
      selectedObjectKey: '',
      selectedObject: null,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
    });
  },

  onLineQuantityInput(event) {
    if (this.data.submitting || this.data.closing || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedObject
      || this.data.selectedObject.registered) return;
    const index = Number(event?.currentTarget?.dataset?.index);
    const selected = this.data.selectedObject;
    if (!Number.isInteger(index) || index < 0 || index >= selected.lines.length) return;
    const value = event?.detail?.value;
    const lines = selected.lines.map((line, lineIndex) => (
      lineIndex === index
        ? {
          ...line,
          actual_quantity: value === null || value === undefined ? '' : String(value),
          error: '',
        }
        : line
    ));
    this.setData({
      selectedObject: { ...selected, lines },
      formError: '',
    });
  },

  onFormLocationInput(event) {
    if (this.data.submitting || this.data.closing || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedObject
      || this.data.selectedObject.registered) return;
    const value = event?.detail?.value;
    this.setData({
      formLocation: value === null || value === undefined ? '' : String(value),
      locationError: '',
      formError: '',
    });
  },

  async submitRegistration() {
    if (
      this.data.submitting
      || this.data.closing
      || this.data.opening
      || this.data.sessionStale
    ) return undefined;
    const countSession = this.data.countSession;
    const selected = this.data.selectedObject;
    if (!countSession?.is_open || !selected || selected.registered) return undefined;

    const validation = validateRegistrationForm(selected.lines, this.data.formLocation);
    if (!validation.ok) {
      const lineErrors = {};
      let locationError = '';
      let linesError = '';
      for (const error of validation.errors) {
        if (error.field === 'actual_quantity') lineErrors[error.index] = error.message;
        else if (error.field === 'actual_storage_location') locationError = error.message;
        else if (error.field === 'lines') linesError = error.message;
      }
      const lines = selected.lines.map((line, index) => ({
        ...line,
        error: lineErrors[index] || '',
      }));
      this.setData({
        selectedObject: { ...selected, lines },
        locationError,
        formError: linesError || '请修正表单中标出的问题',
        submitError: '',
      });
      return undefined;
    }

    const payload = buildRegistrationPayload(selected, this.data.formLocation);
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.registrationSeq || 0) + 1;
    this.registrationSeq = seq;
    const clearedLines = selected.lines.map((line) => ({ ...line, error: '' }));
    this.setData({
      submitting: true,
      selectedObject: { ...selected, lines: clearedLines },
      formError: '',
      locationError: '',
      submitError: '',
    });
    try {
      const data = await request({
        path: buildRegistrationPath(sessionId),
        method: 'POST',
        data: payload,
      });
      if (
        !isCurrentScope(this, scope)
        || seq !== this.registrationSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({ submitting: false });
      this.applyRegistrationSuccess(data);
      return undefined;
    } catch (error) {
      if (
        !isCurrentScope(this, scope)
        || seq !== this.registrationSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({
        submitting: false,
        submitError: describeCountError(error, '登记失败，请稍后重试'),
      });
      if (isCountConflictError(error)) {
        this.setData({ sessionStale: true });
        await this.refreshActiveSession({
          preserveDraft: true,
          markStaleOnFailure: true,
        });
      }
      return undefined;
    }
  },

  applyRegistrationSuccess(payload) {
    const decorated = decorateCountPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.setData({
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      objects: decorated.objects,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      activeTab: 'unregistered',
      keyword: '',
      keywordFocus: false,
      selectedObjectKey: '',
      selectedObject: null,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
      sessionError: '',
      sessionRefreshing: false,
      sessionStale: false,
      closeError: '',
    });
    this.refreshVisibleObjects();
    if (typeof wx.nextTick === 'function') {
      wx.nextTick(() => this.setData({ keywordFocus: true }));
    } else {
      this.setData({ keywordFocus: true });
    }
  },

  async onCloseSession() {
    if (
      !this.data.countSession?.is_open
      || this.data.submitting
      || this.data.closing
      || this.data.opening
      || this.data.closePromptOpen
      || this.data.sessionStale
    ) return undefined;
    const scope = this.scopeSeq;
    const content = closeConfirmText(this.data.countSession);
    const confirmed = await new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (isCurrentScope(this, scope)) this.setData({ closePromptOpen: false });
        resolve(value);
      };
      this.setData({ closePromptOpen: true });
      try {
        wx.showModal({
          title: '结束登记',
          content,
          confirmText: '确认结束',
          cancelText: '取消',
          success: (result) => finish(Boolean(result?.confirm)),
          fail: () => finish(false),
        });
      } catch {
        finish(false);
      }
    });
    if (!isCurrentScope(this, scope) || !confirmed) return undefined;
    if (
      !this.data.countSession?.is_open
      || this.data.submitting
      || this.data.closing
      || this.data.sessionStale
    ) return undefined;
    return this.postCloseSession();
  },

  async postCloseSession() {
    if (
      !this.data.countSession?.is_open
      || this.data.submitting
      || this.data.closing
      || this.data.sessionStale
    ) return undefined;
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.closeSeq || 0) + 1;
    this.closeSeq = seq;
    this.setData({ closing: true, closeError: '' });
    try {
      const data = await request({
        path: buildCloseSessionPath(sessionId),
        method: 'POST',
      });
      if (
        !isCurrentScope(this, scope)
        || seq !== this.closeSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({ closing: false });
      this.applyClosedPayload(data);
      return undefined;
    } catch (error) {
      if (
        !isCurrentScope(this, scope)
        || seq !== this.closeSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({
        closing: false,
        closeError: describeCountError(error, '结束登记失败，请稍后重试'),
      });
      if (isCountConflictError(error)) {
        this.setData({ sessionStale: true });
        await this.refreshActiveSession({
          preserveDraft: true,
          markStaleOnFailure: true,
        });
      }
      return undefined;
    }
  },

  applyClosedPayload(payload) {
    const decorated = decorateCountPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.setData({
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      objects: decorated.objects,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      closing: false,
      closePromptOpen: false,
      closeError: '',
      sessionError: '',
      sessionRefreshing: false,
      sessionStale: false,
      selectedObjectKey: '',
      selectedObject: null,
      formLocation: '',
      locationError: '',
      formError: '',
      submitError: '',
      keywordFocus: false,
    });
    this.refreshVisibleObjects();
  },

  async onBackToList() {
    if (this.isWriteBusy()) return undefined;
    this.invalidateAllRequests();
    this.openingLock = false;
    this.setData({
      ...EMPTY_WORKBENCH,
      listError: '',
      openError: '',
      openRetryNoteNo: '',
      opening: false,
      openingDeliveryNoteNo: '',
    });
    return this.loadDeliveryNotes();
  },
});
