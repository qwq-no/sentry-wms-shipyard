const { request, upload } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildLabelPhotoPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSessionPath,
  closeConfirmText,
  decorateDeliveryNote,
  decorateLabelPhotoUpload,
  decorateSessionPayload,
  describeCountError,
  hasPrewarehouseCountAccess,
  isCountConflictError,
  matchDrawingGroups,
  needsPrewarehouseCountPermission,
  prewarehouseCountAccessError,
  validateRegistrationForm,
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
  groups: [],
  manualGroups: [],
  selectedGroupKey: '',
  selectedGroup: null,
  formQuantity: '',
  formLocation: '',
  quantityError: '',
  locationError: '',
  photoError: '',
  formError: '',
  submitError: '',
  submitting: false,
  closing: false,
  closePromptOpen: false,
  closeError: '',
  sessionRefreshing: false,
  sessionError: '',
  sessionStale: false,
  uploading: false,
  uploadError: '',
  pendingPhotoPath: '',
  pendingPhotoPreview: '',
  draftPhotos: [],
  draftPhotoPreview: '',
  ocrCandidates: [],
  candidateDrawingNo: '',
  candidateQuantityPrefill: '',
  manualDrawingNo: '',
  manualDrawingError: '',
  scanMessage: '',
  registrationSuccess: '',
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

function isChooseMediaCancel(error) {
  const message = cleanText(error?.errMsg || error?.message).toLowerCase();
  return message.includes('cancel');
}

function draftPhotoFromUpload(uploaded, filePath) {
  return {
    photo_id: uploaded.photo_id,
    preview_path: cleanText(filePath),
    file_name: uploaded.file_name,
    recognition_status: uploaded.recognition_status,
    recognition_label: uploaded.recognition_label,
    fields: uploaded.fields,
  };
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
    this.uploadSeq = 0;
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
    this.uploadSeq = (this.uploadSeq || 0) + 1;
  },

  isWriteBusy() {
    return Boolean(
      this.data.submitting
      || this.data.closing
      || this.data.opening
      || this.data.closePromptOpen
      || this.data.uploading,
    );
  },

  isUploadCurrent(scope, seq, sessionId) {
    return isCurrentScope(this, scope)
      && seq === this.uploadSeq
      && this.data.activeSessionId === sessionId
      && Boolean(this.data.countSession?.is_open);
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
        listError: describeCountError(error, '读取清点送货单失败，请稍后重试'),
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
    if (!noteNo || this.data.opening || this.openingLock) return undefined;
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

  activateSession(payload) {
    const decorated = decorateSessionPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      activeSessionId: decorated.session.session_id || '',
      activeDeliveryNoteNo: decorated.session.delivery_note_no || '',
      countSession: decorated.session,
      groups: decorated.groups,
      manualGroups: decorated.manualGroups,
      opening: false,
      openingDeliveryNoteNo: '',
      openError: '',
      openRetryNoteNo: '',
      listLoading: false,
      listError: '',
    });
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
      ) return undefined;
      if (!payload?.session?.session_id) throw new Error('invalid session payload');
      if (cleanText(payload.session.session_id) !== sessionId) {
        this.setData({
          sessionRefreshing: false,
          sessionError: '会话状态已变化，请返回清单后重试',
        });
        return undefined;
      }
      this.applyRefreshedPayload(payload, { preserveDraft });
      return undefined;
    } catch (error) {
      if (
        !isCurrentScope(this, scope)
        || seq !== this.sessionSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({
        sessionRefreshing: false,
        sessionError: describeCountError(error, '读取当前送货单失败，请稍后重试'),
        ...(markStaleOnFailure ? { sessionStale: true } : {}),
      });
      return undefined;
    }
  },

  applyRefreshedPayload(payload, { preserveDraft = true } = {}) {
    const fresh = decorateSessionPayload(payload);
    const old = this.data;
    const freshSelected = old.selectedGroupKey
      ? fresh.groups.find((group) => group.key === old.selectedGroupKey)
      : undefined;
    const keepEditable = Boolean(
      fresh.session.is_open
      && freshSelected
      && !freshSelected.registered
      && preserveDraft,
    );

    let selectedGroupKey = '';
    let selectedGroup = null;
    let formQuantity = old.formQuantity || '';
    let formLocation = old.formLocation || '';
    let quantityError = old.quantityError || '';
    let locationError = old.locationError || '';
    let photoError = old.photoError || '';
    let formError = old.formError || '';
    let submitError = old.submitError || '';
    let draftPhotos = Array.isArray(old.draftPhotos) ? old.draftPhotos : [];
    let draftPhotoPreview = old.draftPhotoPreview || '';
    let pendingPhotoPath = old.pendingPhotoPath || '';
    let pendingPhotoPreview = old.pendingPhotoPreview || '';
    let uploadError = old.uploadError || '';
    let manualDrawingNo = old.manualDrawingNo || '';
    let manualDrawingError = old.manualDrawingError || '';
    let scanMessage = old.scanMessage || '';
    let ocrCandidates = [];
    let candidateDrawingNo = old.candidateDrawingNo || '';
    const candidateQuantityPrefill = old.candidateQuantityPrefill || '';

    if (keepEditable) {
      selectedGroupKey = freshSelected.key;
      selectedGroup = freshSelected;
    } else if (freshSelected) {
      selectedGroupKey = freshSelected.key;
      selectedGroup = freshSelected;
      formQuantity = '';
      formLocation = '';
      quantityError = '';
      locationError = '';
      photoError = '';
      formError = '';
      submitError = '';
      draftPhotos = [];
      draftPhotoPreview = '';
      pendingPhotoPath = '';
      pendingPhotoPreview = '';
      uploadError = '';
      manualDrawingNo = '';
      manualDrawingError = '';
      candidateDrawingNo = '';
      scanMessage = freshSelected.registered
        ? '该图号组已登记，仅可查看登记信息。'
        : '';
    } else {
      selectedGroupKey = '';
      selectedGroup = null;
      formQuantity = '';
      formLocation = '';
      quantityError = '';
      locationError = '';
      photoError = '';
      formError = '';
      submitError = '';
      if (!fresh.session.is_open) {
        draftPhotos = [];
        draftPhotoPreview = '';
        pendingPhotoPath = '';
        pendingPhotoPreview = '';
        uploadError = '';
      }
    }

    if (
      fresh.session.is_open
      && !selectedGroup
      && candidateDrawingNo
      && Array.isArray(old.ocrCandidates)
      && old.ocrCandidates.length
    ) {
      ocrCandidates = matchDrawingGroups(fresh.groups, candidateDrawingNo);
      if (ocrCandidates.length) {
        scanMessage = old.scanMessage || '当前单有多个同图号组，请现场点选。';
      } else {
        candidateDrawingNo = '';
        scanMessage = '候选图号在当前单已不存在，请重新拍摄或手工输入图号。';
      }
    }

    if (!fresh.session.is_open) {
      ocrCandidates = [];
      candidateDrawingNo = '';
      manualDrawingNo = '';
      manualDrawingError = '';
      scanMessage = '';
    }

    this.setData({
      countSession: fresh.session,
      groups: fresh.groups,
      manualGroups: fresh.manualGroups,
      deliveryNotes: this.mergeSessionIntoNotes(fresh.session),
      selectedGroupKey,
      selectedGroup,
      formQuantity,
      formLocation,
      quantityError,
      locationError,
      photoError,
      formError,
      submitError,
      draftPhotos,
      draftPhotoPreview,
      pendingPhotoPath,
      pendingPhotoPreview,
      uploadError,
      manualDrawingNo,
      manualDrawingError,
      scanMessage,
      ocrCandidates,
      candidateDrawingNo,
      candidateQuantityPrefill,
      sessionRefreshing: false,
      sessionError: '',
      sessionStale: false,
    });
  },

  onRetrySession() {
    if (this.data.sessionRefreshing || this.isWriteBusy()) return undefined;
    return this.refreshActiveSession({ preserveDraft: true });
  },

  selectGroup(group, { prefillQuantity = '' } = {}) {
    if (!group) return;
    const editable = Boolean(this.data.countSession?.is_open) && !group.registered;
    if (editable) {
      this.setData({
        selectedGroupKey: group.key,
        selectedGroup: group,
        formQuantity: prefillQuantity || '',
        formLocation: '',
        quantityError: '',
        locationError: '',
        photoError: '',
        formError: '',
        submitError: '',
        ocrCandidates: [],
        candidateDrawingNo: '',
        candidateQuantityPrefill: '',
        manualDrawingNo: '',
        manualDrawingError: '',
        scanMessage: '',
        registrationSuccess: '',
      });
      return;
    }
    if (!group.registered) return;
    this.setData({
      selectedGroupKey: group.key,
      selectedGroup: group,
      formQuantity: '',
      formLocation: '',
      quantityError: '',
      locationError: '',
      photoError: '',
      formError: '',
      submitError: '',
      ocrCandidates: [],
      candidateDrawingNo: '',
      candidateQuantityPrefill: '',
      manualDrawingNo: '',
      manualDrawingError: '',
      scanMessage: '',
      registrationSuccess: '',
      draftPhotos: [],
      draftPhotoPreview: '',
      pendingPhotoPath: '',
      pendingPhotoPreview: '',
      uploadError: '',
      uploading: false,
    });
  },

  onManualGroupTap(event) {
    if (this.isWriteBusy() || this.data.sessionStale || !this.data.countSession?.is_open) {
      return;
    }
    const key = event?.currentTarget?.dataset?.key;
    const group = this.data.manualGroups.find((item) => item.key === key);
    if (!group) return;
    this.selectGroup(group);
  },

  onCandidateTap(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const key = event?.currentTarget?.dataset?.key;
    const group = this.data.ocrCandidates.find((item) => item.key === key);
    if (!group) return;
    this.selectGroup(group, {
      prefillQuantity: this.data.candidateQuantityPrefill || '',
    });
  },

  onManualDrawingInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const value = event?.detail?.value;
    this.setData({
      manualDrawingNo: value === null || value === undefined ? '' : String(value),
      manualDrawingError: '',
    });
  },

  onManualDrawingConfirm() {
    if (!this.data.countSession?.is_open || this.data.sessionStale
      || this.isWriteBusy() || this.data.selectedGroup) return;
    const query = cleanText(this.data.manualDrawingNo);
    this.setData({
      manualDrawingNo: query,
      manualDrawingError: '',
      registrationSuccess: '',
    });
    if (!query) {
      this.setData({ manualDrawingError: '请输入图号' });
      return;
    }
    const matches = matchDrawingGroups(this.data.groups, query);
    if (!matches.length) {
      this.setData({
        ocrCandidates: [],
        candidateDrawingNo: '',
        manualDrawingError: '本单没找到该图号',
      });
      return;
    }
    if (matches.length > 1) {
      this.setData({
        selectedGroupKey: '',
        selectedGroup: null,
        formQuantity: '',
        formLocation: '',
        quantityError: '',
        locationError: '',
        photoError: '',
        formError: '',
        submitError: '',
        ocrCandidates: matches,
        candidateDrawingNo: query,
        scanMessage: `当前单有 ${matches.length} 个同图号组，请现场点选。`,
      });
      return;
    }
    this.selectGroup(matches[0], {
      prefillQuantity: this.data.candidateQuantityPrefill || '',
    });
  },

  async onTakeLabelPhoto() {
    if (!this.data.countSession?.is_open || this.data.sessionStale
      || this.isWriteBusy()) return undefined;
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    this.setData({
      uploading: true,
      uploadError: '',
      scanMessage: '',
      manualDrawingError: '',
      registrationSuccess: '',
    });
    let filePath = '';
    try {
      const media = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['camera'],
        sizeType: ['original'],
        camera: 'back',
      });
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      filePath = cleanText(media?.tempFiles?.[0]?.tempFilePath);
      if (!filePath) {
        this.setData({ uploading: false, uploadError: '未选择吊牌照片' });
        return undefined;
      }
    } catch (error) {
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      if (isChooseMediaCancel(error)) {
        this.setData({ uploading: false });
      } else {
        this.setData({
          uploading: false,
          uploadError: '未能取得吊牌照片，请重试',
        });
      }
      return undefined;
    }
    await this.uploadLabelPhoto(filePath, { scope, seq, sessionId });
    return undefined;
  },

  async onRetryUploadPhoto() {
    if (!this.data.countSession?.is_open || this.data.sessionStale
      || this.isWriteBusy()) return undefined;
    const filePath = cleanText(this.data.pendingPhotoPath);
    if (!filePath) {
      this.setData({ uploadError: '没有可重试的照片，请重新拍摄' });
      return undefined;
    }
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    this.setData({
      uploading: true,
      uploadError: '',
      scanMessage: '',
      manualDrawingError: '',
      registrationSuccess: '',
    });
    await this.uploadLabelPhoto(filePath, { scope, seq, sessionId });
    return undefined;
  },

  async uploadLabelPhoto(filePath, { scope, seq, sessionId }) {
    this.setData({
      pendingPhotoPath: filePath,
      pendingPhotoPreview: filePath,
    });
    try {
      const data = await upload({
        path: buildLabelPhotoPath(sessionId),
        filePath,
        timeout: 45000,
      });
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      const uploaded = decorateLabelPhotoUpload(data);
      if (!uploaded.photo_id) throw new Error('照片上传结果缺少照片标识');
      const newPhoto = draftPhotoFromUpload(uploaded, filePath);
      const oldPhotos = Array.isArray(this.data.draftPhotos) ? this.data.draftPhotos : [];
      const draftPhotos = oldPhotos.some((photo) => photo.photo_id === uploaded.photo_id)
        ? oldPhotos
        : [...oldPhotos, newPhoto];
      const patch = {
        uploading: false,
        uploadError: '',
        pendingPhotoPath: '',
        pendingPhotoPreview: '',
        draftPhotos,
        draftPhotoPreview: cleanText(filePath),
        candidateQuantityPrefill: uploaded.quantity_prefill,
        registrationSuccess: '',
      };
      const selectedEditable = Boolean(
        this.data.countSession?.is_open
        && this.data.selectedGroup
        && !this.data.selectedGroup.registered,
      );
      if (selectedEditable) {
        if (uploaded.quantity_prefill && !cleanText(this.data.formQuantity)) {
          patch.formQuantity = uploaded.quantity_prefill;
        }
        patch.quantityError = '';
        patch.scanMessage = uploaded.recognition_status === 'OK'
          ? '照片已加入当前登记，识别候选请以现场吊牌为准。'
          : `照片已加入当前登记。${uploaded.recognition_label}。`;
      } else {
        Object.assign(patch, {
          selectedGroupKey: '',
          selectedGroup: null,
          formQuantity: '',
          formLocation: '',
          quantityError: '',
          locationError: '',
          photoError: '',
          formError: '',
          submitError: '',
          ocrCandidates: [],
          candidateDrawingNo: '',
          manualDrawingNo: '',
          manualDrawingError: '',
          scanMessage: '',
        });
        const matches = matchDrawingGroups(
          this.data.groups,
          uploaded.drawing_no_candidate,
        );
        if (matches.length === 1) {
          const group = matches[0];
          patch.selectedGroupKey = group.key;
          patch.selectedGroup = group;
          if (group.registered) {
            patch.draftPhotos = [];
            patch.draftPhotoPreview = '';
            patch.scanMessage = '该图号组已登记，仅可查看登记信息。';
          } else {
            patch.formQuantity = uploaded.quantity_prefill || '';
            patch.scanMessage = `已打开当前单的图号组 ${group.drawing_no_text}。`;
          }
        } else if (matches.length > 1) {
          patch.candidateDrawingNo = uploaded.drawing_no_candidate;
          patch.ocrCandidates = matches;
          patch.scanMessage = `当前单有 ${matches.length} 个同图号组，请现场点选。`;
        } else if (uploaded.drawing_no_candidate) {
          patch.scanMessage = `本单没找到该图号“${uploaded.drawing_no_candidate}”，请手工输入图号。`;
        } else {
          patch.scanMessage = '未识别到有效图号，请手工输入图号或选择无图号物资。';
        }
      }
      this.setData(patch);
      return undefined;
    } catch (error) {
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      this.setData({
        uploading: false,
        uploadError: describeCountError(error, '吊牌照片上传失败，请稍后重试'),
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

  onCancelSelection() {
    if (this.isWriteBusy()) return;
    this.setData({
      selectedGroupKey: '',
      selectedGroup: null,
      formQuantity: '',
      formLocation: '',
      quantityError: '',
      locationError: '',
      photoError: '',
      formError: '',
      submitError: '',
      uploading: false,
      uploadError: '',
      pendingPhotoPath: '',
      pendingPhotoPreview: '',
      draftPhotos: [],
      draftPhotoPreview: '',
      ocrCandidates: [],
      candidateDrawingNo: '',
      candidateQuantityPrefill: '',
      manualDrawingNo: '',
      manualDrawingError: '',
      scanMessage: '',
      registrationSuccess: '',
    });
  },

  onFormQuantityInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedGroup
      || this.data.selectedGroup.registered) return;
    const value = event?.detail?.value;
    this.setData({
      formQuantity: value === null || value === undefined ? '' : String(value),
      quantityError: '',
      formError: '',
      submitError: '',
    });
  },

  onFormLocationInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedGroup
      || this.data.selectedGroup.registered) return;
    const value = event?.detail?.value;
    this.setData({
      formLocation: value === null || value === undefined ? '' : String(value),
      locationError: '',
      formError: '',
      submitError: '',
    });
  },

  async submitRegistration() {
    if (this.isWriteBusy() || this.data.sessionStale) return undefined;
    const countSession = this.data.countSession;
    const selected = this.data.selectedGroup;
    if (!countSession?.is_open || !selected || selected.registered) return undefined;

    const form = {
      actualQuantity: this.data.formQuantity,
      actualStorageLocation: this.data.formLocation,
      labelPhotoIds: (Array.isArray(this.data.draftPhotos) ? this.data.draftPhotos : [])
        .map((photo) => photo.photo_id),
    };
    const validation = validateRegistrationForm(form);
    if (!validation.ok) {
      let quantityError = '';
      let locationError = '';
      let photoError = '';
      for (const error of validation.errors) {
        if (error.field === 'actual_quantity') quantityError = error.message;
        else if (error.field === 'actual_storage_location') {
          locationError = error.message;
        } else if (error.field === 'label_photo_ids') photoError = error.message;
      }
      this.setData({
        quantityError,
        locationError,
        photoError,
        formError: '请修正表单中标出的问题',
        submitError: '',
      });
      return undefined;
    }

    const payload = buildRegistrationPayload(selected, form);
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.registrationSeq || 0) + 1;
    this.registrationSeq = seq;
    this.setData({
      submitting: true,
      quantityError: '',
      locationError: '',
      photoError: '',
      formError: '',
      submitError: '',
      registrationSuccess: '',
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
    const decorated = decorateSessionPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      groups: decorated.groups,
      manualGroups: decorated.manualGroups,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      registrationSuccess: '登记成功。本次实收已实时计入在库。',
      sessionError: '',
      sessionRefreshing: false,
      sessionStale: false,
    });
  },

  async onCloseSession() {
    if (
      !this.data.countSession?.is_open
      || this.isWriteBusy()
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
          title: '标记清点完毕',
          content,
          confirmText: '确认标记',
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
      || this.isWriteBusy()
      || this.data.sessionStale
    ) return undefined;
    return this.postCloseSession();
  },

  async postCloseSession() {
    if (
      !this.data.countSession?.is_open
      || this.isWriteBusy()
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
        closeError: describeCountError(error, '标记清点完毕失败，请稍后重试'),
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
    const decorated = decorateSessionPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      groups: decorated.groups,
      manualGroups: decorated.manualGroups,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      sessionError: '',
      sessionRefreshing: false,
      sessionStale: false,
    });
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
