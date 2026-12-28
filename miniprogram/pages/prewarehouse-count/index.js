const { request, upload } = require('../../utils/request');
const { requireSession, saveSession } = require('../../utils/session');
const {
  UNEXPECTED_KIND_OPTIONS,
  buildCloseSessionPath,
  buildCreateSessionPath,
  buildDeliveryNotesPath,
  buildLabelPhotoPath,
  buildRegistrationPath,
  buildRegistrationPayload,
  buildSelectionScope,
  buildSessionPath,
  buildUnexpectedReceiptPayload,
  buildUnexpectedReceiptsPath,
  closeConfirmText,
  decorateDeliveryNote,
  decorateLabelPhotoUpload,
  decorateSessionPayload,
  describeCountError,
  describeUnexpectedReceiptError,
  hasPrewarehouseCountAccess,
  isCountConflictError,
  isFullListedQuantity,
  isValidActualQuantity,
  needsPrewarehouseCountPermission,
  normalizeQuantity,
  prewarehouseCountAccessError,
  resolutionHint,
  resolveDrawingLookup,
  resolvePalletLookup,
  resolveTargetCandidates,
  shouldRefreshUnexpectedSession,
  unexpectedFieldFromError,
  validLookupValue,
  validateRegistrationForm,
  validateUnexpectedReceiptForm,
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

const EMPTY_CANDIDATES = {
  ocrCandidates: [],
  candidateKind: '',
  candidateDrawingNo: '',
  candidateQuery: '',
  candidateHint: '',
};

const EMPTY_SELECTION = {
  selectedScope: null,
  bucketRows: [],
  editableBucketCount: 0,
  unregisteredTotalText: '0',
  fullResetAvailable: false,
  allocationTouched: false,
  reportedQuantity: '',
  reportedQuantityError: '',
  photoError: '',
  formError: '',
  submitError: '',
  ...EMPTY_CANDIDATES,
};

const EMPTY_UNEXPECTED_FORM = {
  target_kind: 'PALLET',
  ship_no: '',
  pallet_no: '',
  drawing_no: '',
  item_name: '',
  material_spec: '',
  actual_quantity: '',
  actual_storage_location: '',
};

const EMPTY_UNEXPECTED = {
  unexpectedReceipts: [],
  unexpectedFormOpen: false,
  unexpectedForm: EMPTY_UNEXPECTED_FORM,
  unexpectedErrors: {},
  unexpectedFormError: '',
  unexpectedSubmitError: '',
  unexpectedSuccess: '',
  unexpectedSubmitting: false,
  unexpectedUploading: false,
  unexpectedUploadError: '',
  unexpectedPendingPhotoPath: '',
  unexpectedPendingPhotoPreview: '',
  unexpectedPhotos: [],
};

const EMPTY_WORKBENCH = {
  activeSessionId: '',
  activeDeliveryNoteNo: '',
  countSession: null,
  targets: [],
  manualTargets: [],
  registrations: [],
  ...EMPTY_SELECTION,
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
  candidateQuantityPrefill: '',
  manualLookup: '',
  manualLookupError: '',
  scanMessage: '',
  registrationSuccess: '',
  ...EMPTY_UNEXPECTED,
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

function resetUnexpectedPatch(receipts = []) {
  return {
    ...EMPTY_UNEXPECTED,
    unexpectedReceipts: receipts,
    unexpectedForm: { ...EMPTY_UNEXPECTED_FORM },
    unexpectedErrors: {},
    unexpectedPhotos: [],
  };
}

function unexpectedDraftFromData(data) {
  return {
    unexpectedReceipts: data.unexpectedReceipts,
    unexpectedFormOpen: data.unexpectedFormOpen,
    unexpectedForm: data.unexpectedForm,
    unexpectedErrors: data.unexpectedErrors,
    unexpectedFormError: data.unexpectedFormError,
    unexpectedSubmitError: data.unexpectedSubmitError,
    unexpectedSuccess: data.unexpectedSuccess,
    unexpectedSubmitting: data.unexpectedSubmitting,
    unexpectedUploading: data.unexpectedUploading,
    unexpectedUploadError: data.unexpectedUploadError,
    unexpectedPendingPhotoPath: data.unexpectedPendingPhotoPath,
    unexpectedPendingPhotoPreview: data.unexpectedPendingPhotoPreview,
    unexpectedPhotos: data.unexpectedPhotos,
  };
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

function rowKeyFromEvent(event) {
  return cleanText(event?.currentTarget?.dataset?.key);
}

function filterBoundDraftPhotos(photos, registrations) {
  const boundIds = new Set();
  for (const event of Array.isArray(registrations) ? registrations : []) {
    for (const photo of Array.isArray(event?.label_photos) ? event.label_photos : []) {
      const photoId = cleanText(photo?.photo_id);
      if (photoId) boundIds.add(photoId);
    }
  }
  const source = Array.isArray(photos) ? photos : [];
  const kept = source.filter((photo) => !boundIds.has(cleanText(photo?.photo_id)));
  return { photos: kept, removed: source.length - kept.length };
}

function invalidPhotoIdsFromError(error) {
  const ids = [];
  const diagnostics = Array.isArray(error?.response?.data?.diagnostics)
    ? error.response.data.diagnostics
    : [];
  for (const diagnostic of diagnostics) {
    const code = cleanText(diagnostic?.code).toUpperCase();
    const photoId = cleanText(diagnostic?.photo_id);
    if (photoId
      && (code === 'LABEL_PHOTO_ALREADY_BOUND' || code === 'LABEL_PHOTO_NOT_USABLE')
      && !ids.includes(photoId)) {
      ids.push(photoId);
    }
  }
  return ids;
}

function fillFullListedBuckets(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (row.registered) return row;
    return {
      ...row,
      selected: true,
      actualQuantity: normalizeQuantity(row.listed_quantity),
      quantityError: '',
      locationError: '',
    };
  });
}

function clearAutoBuckets(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    if (row.registered) return row;
    return {
      ...row,
      selected: false,
      actualQuantity: '',
      quantityError: '',
      locationError: '',
    };
  });
}

function mergeDraftBuckets(freshRows, oldRows) {
  const oldByKey = new Map(
    (Array.isArray(oldRows) ? oldRows : []).map((row) => [row.key, row]),
  );
  return (Array.isArray(freshRows) ? freshRows : []).map((row) => {
    if (row.registered) return row;
    const previous = oldByKey.get(row.key);
    if (!previous || previous.registered) return row;
    return {
      ...row,
      selected: previous.selected === true,
      actualQuantity: previous.actualQuantity === null
        || previous.actualQuantity === undefined
        ? ''
        : String(previous.actualQuantity),
      actualLocation: previous.actualLocation === null
        || previous.actualLocation === undefined
        ? ''
        : String(previous.actualLocation),
      quantityError: previous.quantityError || '',
      locationError: previous.locationError || '',
    };
  });
}

function selectorForCandidate(candidate, kind, drawingNo) {
  if (kind === 'PALLET_DIRECT') {
    return {
      entry_mode: 'PALLET',
      target_kind: 'PALLET',
      ship_no: candidate.ship_no,
      selection_key: candidate.pallet_no,
    };
  }
  if (kind === 'PALLET_BY_DRAWING') {
    return {
      entry_mode: 'DRAWING',
      target_kind: 'PALLET',
      ship_no: candidate.ship_no,
      selection_key: drawingNo,
    };
  }
  if (kind === 'DRAWING_TARGET') {
    return {
      entry_mode: 'DRAWING',
      target_kind: 'DRAWING',
      ship_no: candidate.ship_no,
      selection_key: candidate.drawing_no,
    };
  }
  return null;
}

Page({
  data: {
    session: null,
    warehouseId: '',
    canUse: false,
    permissionLoading: false,
    permissionRetryable: false,
    accessError: '',
    unexpectedKindOptions: UNEXPECTED_KIND_OPTIONS,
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
    this.unexpectedSeq = 0;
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
    this.unexpectedSeq = (this.unexpectedSeq || 0) + 1;
    this.closeSeq = (this.closeSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
  },

  isWriteBusy() {
    return Boolean(
      this.data.submitting
      || this.data.closing
      || this.data.opening
      || this.data.closePromptOpen
      || this.data.uploading
      || this.data.unexpectedSubmitting
      || this.data.unexpectedUploading,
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
    this.unexpectedSeq = (this.unexpectedSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      activeSessionId: decorated.session.session_id || '',
      activeDeliveryNoteNo: decorated.session.delivery_note_no || '',
      countSession: decorated.session,
      targets: decorated.targets,
      manualTargets: decorated.manualTargets,
      registrations: decorated.registrations,
      unexpectedReceipts: decorated.unexpectedReceipts,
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
    const common = {
      countSession: fresh.session,
      targets: fresh.targets,
      manualTargets: fresh.manualTargets,
      registrations: fresh.registrations,
      unexpectedReceipts: fresh.unexpectedReceipts,
      deliveryNotes: this.mergeSessionIntoNotes(fresh.session),
      sessionRefreshing: false,
      sessionError: '',
      sessionStale: false,
      uploading: false,
      opening: false,
      openingDeliveryNoteNo: '',
    };

    if (!fresh.session.is_open) {
      this.setData({
        ...EMPTY_WORKBENCH,
        ...common,
        activeSessionId: fresh.session.session_id || old.activeSessionId,
        activeDeliveryNoteNo: fresh.session.delivery_note_no
          || old.activeDeliveryNoteNo,
      });
      return;
    }

    if (!preserveDraft) {
      this.setData({
        ...common,
        ...resetUnexpectedPatch(fresh.unexpectedReceipts),
        ...EMPTY_SELECTION,
        ...EMPTY_CANDIDATES,
        draftPhotos: [],
        draftPhotoPreview: '',
        pendingPhotoPath: '',
        pendingPhotoPreview: '',
        uploadError: '',
        manualLookup: '',
        manualLookupError: '',
        scanMessage: '',
        registrationSuccess: '',
      });
      return;
    }

    if (old.selectedScope) {
      const view = buildSelectionScope(fresh.targets, old.selectedScope);
      if (view) {
        if (view.editableBucketCount === 0) {
          this.setData({
            ...common,
            ...EMPTY_SELECTION,
            selectedScope: view.scope,
            bucketRows: view.bucketRows,
            editableBucketCount: 0,
            unregisteredTotalText: view.unregisteredTotalText,
            draftPhotos: [],
            draftPhotoPreview: '',
            pendingPhotoPath: '',
            pendingPhotoPreview: '',
            uploadError: '',
            manualLookupError: old.manualLookupError || '',
            scanMessage: '该对象的规格桶已全部登记，仅可查看。',
            registrationSuccess: old.registrationSuccess || '',
          });
          return;
        }
        const bucketRows = mergeDraftBuckets(view.bucketRows, old.bucketRows);
        const reportedQuantity = old.reportedQuantity || '';
        const filteredDraft = filterBoundDraftPhotos(old.draftPhotos, fresh.registrations);
        const removedBoundPhotos = filteredDraft.removed > 0;
        this.setData({
          ...common,
          selectedScope: view.scope,
          bucketRows,
          editableBucketCount: view.editableBucketCount,
          unregisteredTotalText: view.unregisteredTotalText,
          fullResetAvailable: isFullListedQuantity(reportedQuantity, bucketRows),
          allocationTouched: old.allocationTouched === true,
          reportedQuantity,
          reportedQuantityError: old.reportedQuantityError || '',
          photoError: removedBoundPhotos
            ? '有照片已随已登记记录绑定，已从本次草稿移除，请重新拍摄上传。'
            : (old.photoError || ''),
          formError: old.formError || '',
          submitError: old.submitError || '',
          ...EMPTY_CANDIDATES,
          draftPhotos: filteredDraft.photos,
          draftPhotoPreview: filteredDraft.photos.length ? (old.draftPhotoPreview || '') : '',
          pendingPhotoPath: old.pendingPhotoPath || '',
          pendingPhotoPreview: old.pendingPhotoPreview || '',
          uploadError: old.uploadError || '',
          manualLookup: old.manualLookup || '',
          manualLookupError: old.manualLookupError || '',
          scanMessage: removedBoundPhotos
            ? '有照片已随上次登记绑定，已从草稿移除；请重新拍摄照片后继续登记。'
            : (old.scanMessage || ''),
          registrationSuccess: old.registrationSuccess || '',
        });
        return;
      }
    }

    const filteredDraft = filterBoundDraftPhotos(old.draftPhotos, fresh.registrations);
    const removedBoundPhotos = filteredDraft.removed > 0;
    const patch = {
      ...common,
      ...EMPTY_SELECTION,
      ...EMPTY_CANDIDATES,
      draftPhotos: filteredDraft.photos,
      draftPhotoPreview: filteredDraft.photos.length ? (old.draftPhotoPreview || '') : '',
      pendingPhotoPath: old.pendingPhotoPath || '',
      pendingPhotoPreview: old.pendingPhotoPreview || '',
      uploadError: old.uploadError || '',
      candidateQuantityPrefill: old.candidateQuantityPrefill || '',
      manualLookup: old.manualLookup || '',
      manualLookupError: old.manualLookupError || '',
      scanMessage: removedBoundPhotos
        ? '有照片已随已登记记录绑定，已从草稿移除；请重新拍摄照片后继续登记。'
        : (old.scanMessage || ''),
      registrationSuccess: old.registrationSuccess || '',
    };
    if (removedBoundPhotos) {
      patch.photoError = '有照片已随已登记记录绑定，已从本次草稿移除，请重新拍摄上传。';
    }

    if (old.candidateKind
      && Array.isArray(old.ocrCandidates)
      && old.ocrCandidates.length) {
      let resolution = null;
      if (old.candidateKind === 'PALLET_BY_DRAWING') {
        resolution = resolveDrawingLookup(
          fresh.targets,
          old.candidateDrawingNo || old.candidateQuery || '',
        );
      } else if (old.candidateKind === 'PALLET_DIRECT') {
        resolution = resolvePalletLookup(fresh.targets, old.candidateQuery || '');
      } else if (old.candidateKind === 'DRAWING_TARGET') {
        resolution = resolveDrawingLookup(fresh.targets, old.candidateQuery || '');
      }
      if (resolution && resolution.candidates.length
        && resolution.kind === old.candidateKind) {
        Object.assign(patch, {
          ocrCandidates: resolution.candidates,
          candidateKind: resolution.kind,
          candidateDrawingNo: resolution.drawing_no || '',
          candidateQuery: resolution.query || '',
          candidateHint: resolutionHint(resolution),
        });
      } else {
        Object.assign(patch, {
          ...EMPTY_CANDIDATES,
          scanMessage: '候选对象在当前单已不存在，请重新拍照或手工输入。',
        });
      }
    }
    this.setData(patch);
  },

  onRetrySession() {
    if (this.data.sessionRefreshing || this.isWriteBusy()) return undefined;
    return this.refreshActiveSession({ preserveDraft: true });
  },

  selectScope(selector, { prefillQuantity = '', message = '' } = {}) {
    const view = buildSelectionScope(this.data.targets, selector);
    if (!view) return false;
    const initialReported = isValidActualQuantity(prefillQuantity)
      ? normalizeQuantity(prefillQuantity)
      : '';
    const bucketRows = isFullListedQuantity(initialReported, view.bucketRows)
      ? fillFullListedBuckets(view.bucketRows)
      : view.bucketRows;
    this.setData({
      selectedScope: view.scope,
      bucketRows,
      editableBucketCount: view.editableBucketCount,
      unregisteredTotalText: view.unregisteredTotalText,
      fullResetAvailable: isFullListedQuantity(initialReported, bucketRows),
      allocationTouched: false,
      reportedQuantity: initialReported,
      reportedQuantityError: '',
      photoError: '',
      formError: '',
      submitError: '',
      ...EMPTY_CANDIDATES,
      manualLookupError: '',
      scanMessage: message || '',
      registrationSuccess: '',
    });
    return true;
  },

  presentResolution(resolution, { prefillQuantity = '', message = '' } = {}) {
    if (!resolution || !Array.isArray(resolution.candidates)
      || !resolution.candidates.length) return false;
    if (resolution.kind === 'PALLET_BY_DRAWING'
      || resolution.candidates.length > 1) {
      this.setData({
        ...EMPTY_SELECTION,
        ...EMPTY_CANDIDATES,
        ocrCandidates: resolution.candidates,
        candidateKind: resolution.kind,
        candidateDrawingNo: resolution.drawing_no || '',
        candidateQuery: resolution.query || '',
        candidateHint: resolutionHint(resolution),
        scanMessage: resolutionHint(resolution),
        manualLookupError: '',
        registrationSuccess: '',
      });
      return true;
    }
    const candidate = resolution.candidates[0];
    const selector = selectorForCandidate(
      candidate,
      resolution.kind,
      resolution.drawing_no || '',
    );
    if (!selector) return false;
    return this.selectScope(selector, { prefillQuantity, message });
  },

  onCandidateTap(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const key = cleanText(event?.currentTarget?.dataset?.key);
    const candidate = this.data.ocrCandidates.find((item) => item.key === key);
    if (!candidate) return;
    const kind = this.data.candidateKind;
    const drawingNo = this.data.candidateDrawingNo || '';
    const selector = selectorForCandidate(candidate, kind, drawingNo);
    if (!selector) return;
    let message = '';
    if (kind === 'PALLET_BY_DRAWING') {
      message = `已打开图号 ${drawingNo} 的候选托盘集合，本次只可落这些候选托盘。`;
    } else if (kind === 'PALLET_DIRECT') {
      message = `已打开托盘 ${candidate.pallet_no}。`;
    } else if (kind === 'DRAWING_TARGET') {
      message = `图号 ${candidate.drawing_no} 无候选托盘，已打开无托盘图号。`;
    }
    const opened = this.selectScope(selector, {
      prefillQuantity: this.data.candidateQuantityPrefill || '',
      message,
    });
    if (!opened) {
      this.setData({ scanMessage: '候选对象已不在当前单，请重新拍照或手工输入。' });
    }
  },

  onManualTargetTap(event) {
    if (this.isWriteBusy() || this.data.sessionStale || !this.data.countSession?.is_open) {
      return;
    }
    const key = cleanText(event?.currentTarget?.dataset?.key);
    const target = this.data.manualTargets.find((item) => item.key === key);
    if (!target) return;
    this.selectScope({
      entry_mode: 'MANUAL',
      target_kind: 'MANUAL',
      ship_no: target.ship_no,
      selection_key: target.item_name,
    }, { prefillQuantity: this.data.candidateQuantityPrefill || '' });
  },

  onManualLookupInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const value = event?.detail?.value;
    this.setData({
      manualLookup: value === null || value === undefined ? '' : String(value),
      manualLookupError: '',
    });
  },

  onManualLookupConfirm() {
    if (!this.data.countSession?.is_open || this.data.sessionStale
      || this.isWriteBusy() || this.data.selectedScope) return;
    const query = cleanText(this.data.manualLookup);
    this.setData({
      manualLookup: query,
      manualLookupError: '',
      scanMessage: '',
      registrationSuccess: '',
    });
    if (!query) {
      this.setData({ manualLookupError: '请输入托盘号或图号' });
      return;
    }
    const resolution = resolveTargetCandidates(this.data.targets, query);
    if (!resolution.candidates.length) {
      this.setData({
        ...EMPTY_SELECTION,
        ...EMPTY_CANDIDATES,
        manualLookup: query,
        manualLookupError: `本单未找到托盘号或图号“${query}”，请核对后重试。`,
        scanMessage: '',
        registrationSuccess: '',
      });
      return;
    }
    if (resolution.kind === 'PALLET_BY_DRAWING'
      || resolution.candidates.length > 1) {
      this.setData({
        ...EMPTY_SELECTION,
        ...EMPTY_CANDIDATES,
        ocrCandidates: resolution.candidates,
        candidateKind: resolution.kind,
        candidateDrawingNo: resolution.drawing_no || '',
        candidateQuery: resolution.query || '',
        candidateHint: resolutionHint(resolution),
        manualLookup: query,
        manualLookupError: '',
        scanMessage: resolutionHint(resolution),
        registrationSuccess: '',
      });
      return;
    }
    const candidate = resolution.candidates[0];
    const selector = selectorForCandidate(candidate, resolution.kind, query);
    if (!selector) return;
    this.selectScope(selector, {
      prefillQuantity: this.data.candidateQuantityPrefill || '',
      message: resolution.kind === 'PALLET_DIRECT'
        ? `已按托盘号 ${query} 打开托盘。`
        : `图号 ${query} 无候选托盘，已打开无托盘图号。`,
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
      manualLookupError: '',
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
      manualLookupError: '',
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
      this.setData({
        uploading: false,
        uploadError: '',
        pendingPhotoPath: '',
        pendingPhotoPreview: '',
        draftPhotos,
        draftPhotoPreview: cleanText(filePath),
        candidateQuantityPrefill: uploaded.quantity_prefill,
        registrationSuccess: '',
      });

      const editable = Boolean(
        this.data.selectedScope && this.data.editableBucketCount > 0,
      );
      if (editable) {
        const patch = {};
        if (uploaded.quantity_prefill && !cleanText(this.data.reportedQuantity)) {
          const reportedQuantity = uploaded.quantity_prefill;
          let bucketRows = this.data.bucketRows;
          if (!this.data.allocationTouched) {
            bucketRows = isFullListedQuantity(reportedQuantity, bucketRows)
              ? fillFullListedBuckets(bucketRows)
              : bucketRows;
          }
          patch.reportedQuantity = reportedQuantity;
          patch.bucketRows = bucketRows;
          patch.reportedQuantityError = '';
          patch.fullResetAvailable = isFullListedQuantity(reportedQuantity, bucketRows);
        }
        patch.photoError = '';
        patch.submitError = '';
        patch.scanMessage = uploaded.recognition_status === 'OK'
          ? '照片已加入当前登记，识别候选请以现场吊牌为准。'
          : `照片已加入当前登记。${uploaded.recognition_label}。`;
        this.setData(patch);
        return undefined;
      }

      this.setData({
        ...EMPTY_SELECTION,
        ...EMPTY_CANDIDATES,
        manualLookup: '',
        manualLookupError: '',
        scanMessage: '',
      });
      let resolution = resolvePalletLookup(
        this.data.targets,
        uploaded.fields.pallet_no,
      );
      if (!resolution.candidates.length) {
        resolution = resolveDrawingLookup(
          this.data.targets,
          uploaded.fields.drawing_no,
        );
      }
      if (resolution.candidates.length) {
        let message = '';
        if (resolution.kind === 'PALLET_DIRECT'
          && resolution.candidates.length === 1) {
          message = `已按托盘号 ${resolution.query} 打开托盘。`;
        } else if (resolution.kind === 'DRAWING_TARGET'
          && resolution.candidates.length === 1) {
          message = `图号 ${resolution.query} 无候选托盘，已打开无托盘图号。`;
        }
        if (resolution.kind === 'PALLET_BY_DRAWING'
          || resolution.candidates.length > 1) {
          this.setData({
            ocrCandidates: resolution.candidates,
            candidateKind: resolution.kind,
            candidateDrawingNo: resolution.drawing_no || '',
            candidateQuery: resolution.query || '',
            candidateHint: resolutionHint(resolution),
            scanMessage: resolutionHint(resolution),
          });
        } else {
          const candidate = resolution.candidates[0];
          const selector = selectorForCandidate(
            candidate,
            resolution.kind,
            resolution.drawing_no || '',
          );
          if (selector) {
            this.selectScope(selector, {
              prefillQuantity: uploaded.quantity_prefill,
              message,
            });
          }
        }
      } else {
        const palletNo = cleanText(uploaded.fields.pallet_no);
        const drawingNo = cleanText(uploaded.fields.drawing_no);
        let scanMessage = '';
        if (!validLookupValue(palletNo) && !validLookupValue(drawingNo)) {
          scanMessage = '未识别到有效托盘号或图号，请手工输入托盘号或图号，或从无图号/无托盘物资区选择。';
        } else {
          const parts = [];
          if (validLookupValue(palletNo)) parts.push(`托盘号“${palletNo}”`);
          if (validLookupValue(drawingNo)) parts.push(`图号“${drawingNo}”`);
          scanMessage = `本单未找到${parts.join('或')}的可登记对象，请手工输入托盘号或图号。`;
        }
        this.setData({
          ...EMPTY_CANDIDATES,
          manualLookupError: '',
          scanMessage,
        });
      }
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

  openUnexpectedForm() {
    if (
      !this.data.canUse
      || !this.data.countSession?.is_open
      || this.data.sessionStale
      || this.isWriteBusy()
    ) return undefined;
    this.setData({
      ...resetUnexpectedPatch(this.data.unexpectedReceipts),
      unexpectedFormOpen: true,
    });
    return undefined;
  },

  onCancelUnexpectedForm() {
    if (this.isWriteBusy()) return undefined;
    this.setData(resetUnexpectedPatch(this.data.unexpectedReceipts));
    return undefined;
  },

  onUnexpectedKindTap(event) {
    if (
      !this.data.unexpectedFormOpen
      || !this.data.countSession?.is_open
      || this.data.sessionStale
      || this.isWriteBusy()
    ) return undefined;
    const kind = cleanText(event?.currentTarget?.dataset?.kind);
    if (!UNEXPECTED_KIND_OPTIONS.some((option) => option.value === kind)) return undefined;
    if (this.data.unexpectedForm.target_kind === kind) return undefined;
    const errors = { ...(this.data.unexpectedErrors || {}) };
    delete errors.target_kind;
    delete errors.pallet_no;
    delete errors.drawing_no;
    delete errors.item_name;
    this.setData({
      unexpectedForm: {
        ...this.data.unexpectedForm,
        target_kind: kind,
        pallet_no: '',
        drawing_no: '',
        item_name: '',
      },
      unexpectedErrors: errors,
      unexpectedFormError: '',
      unexpectedSubmitError: '',
    });
    return undefined;
  },

  onUnexpectedFieldInput(event) {
    if (
      !this.data.unexpectedFormOpen
      || !this.data.countSession?.is_open
      || this.data.sessionStale
      || this.isWriteBusy()
    ) return undefined;
    const field = cleanText(event?.currentTarget?.dataset?.field);
    if (![
      'ship_no',
      'pallet_no',
      'drawing_no',
      'item_name',
      'material_spec',
      'actual_quantity',
      'actual_storage_location',
    ].includes(field)) return undefined;
    const value = event?.detail?.value;
    const nextValue = value === null || value === undefined ? '' : String(value);
    const errors = { ...(this.data.unexpectedErrors || {}) };
    delete errors[field];
    this.setData({
      unexpectedForm: { ...this.data.unexpectedForm, [field]: nextValue },
      unexpectedErrors: errors,
      unexpectedFormError: '',
      unexpectedSubmitError: '',
    });
    return undefined;
  },

  async onTakeUnexpectedPhoto() {
    if (
      !this.data.unexpectedFormOpen
      || !this.data.countSession?.is_open
      || this.data.sessionStale
      || this.isWriteBusy()
    ) return undefined;
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    const errors = { ...(this.data.unexpectedErrors || {}) };
    delete errors.label_photo_ids;
    this.setData({
      unexpectedUploading: true,
      unexpectedUploadError: '',
      unexpectedErrors: errors,
      unexpectedFormError: '',
      unexpectedSubmitError: '',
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
        this.setData({ unexpectedUploading: false, unexpectedUploadError: '未选择照片' });
        return undefined;
      }
    } catch (error) {
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      if (isChooseMediaCancel(error)) {
        this.setData({ unexpectedUploading: false });
      } else {
        this.setData({
          unexpectedUploading: false,
          unexpectedUploadError: '未能取得计划外到货照片，请重试',
        });
      }
      return undefined;
    }
    await this.uploadUnexpectedPhoto(filePath, { scope, seq, sessionId });
    return undefined;
  },

  async onRetryUnexpectedPhoto() {
    if (
      !this.data.unexpectedFormOpen
      || !this.data.countSession?.is_open
      || this.data.sessionStale
      || this.isWriteBusy()
    ) return undefined;
    const filePath = cleanText(this.data.unexpectedPendingPhotoPath);
    if (!filePath) {
      this.setData({ unexpectedUploadError: '没有可重试的照片，请重新拍摄' });
      return undefined;
    }
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.uploadSeq || 0) + 1;
    this.uploadSeq = seq;
    this.setData({
      unexpectedUploading: true,
      unexpectedUploadError: '',
      unexpectedFormError: '',
      unexpectedSubmitError: '',
    });
    await this.uploadUnexpectedPhoto(filePath, { scope, seq, sessionId });
    return undefined;
  },

  async uploadUnexpectedPhoto(filePath, { scope, seq, sessionId }) {
    this.setData({
      unexpectedPendingPhotoPath: filePath,
      unexpectedPendingPhotoPreview: filePath,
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
      const oldPhotos = Array.isArray(this.data.unexpectedPhotos)
        ? this.data.unexpectedPhotos
        : [];
      const unexpectedPhotos = oldPhotos.some((photo) => photo.photo_id === uploaded.photo_id)
        ? oldPhotos
        : [...oldPhotos, newPhoto];
      const errors = { ...(this.data.unexpectedErrors || {}) };
      delete errors.label_photo_ids;
      this.setData({
        unexpectedUploading: false,
        unexpectedUploadError: '',
        unexpectedPendingPhotoPath: '',
        unexpectedPendingPhotoPreview: '',
        unexpectedPhotos,
        unexpectedErrors: errors,
        unexpectedSubmitError: '',
      });
      return undefined;
    } catch (error) {
      if (!this.isUploadCurrent(scope, seq, sessionId)) return undefined;
      this.setData({
        unexpectedUploading: false,
        unexpectedUploadError: describeUnexpectedReceiptError(
          error,
          '计划外到货照片上传失败，请稍后重试',
        ),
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

  async submitUnexpectedReceipt() {
    if (
      this.isWriteBusy()
      || this.data.sessionStale
      || !this.data.unexpectedFormOpen
    ) return undefined;
    if (!this.data.canUse || !this.data.countSession?.is_open) return undefined;
    const form = {
      ...this.data.unexpectedForm,
      label_photo_ids: (Array.isArray(this.data.unexpectedPhotos)
        ? this.data.unexpectedPhotos
        : []).map((photo) => photo.photo_id),
    };
    const validation = validateUnexpectedReceiptForm(form);
    if (!validation.ok) {
      const errors = {};
      for (const error of validation.errors) {
        if (!errors[error.field]) errors[error.field] = error.message;
      }
      this.setData({
        unexpectedErrors: errors,
        unexpectedFormError: '请修正计划外到货表单中标出的问题',
        unexpectedSubmitError: '',
      });
      return undefined;
    }

    const payload = buildUnexpectedReceiptPayload(form);
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.unexpectedSeq || 0) + 1;
    this.unexpectedSeq = seq;
    this.setData({
      unexpectedSubmitting: true,
      unexpectedErrors: {},
      unexpectedFormError: '',
      unexpectedSubmitError: '',
      unexpectedSuccess: '',
    });
    try {
      const data = await request({
        path: buildUnexpectedReceiptsPath(sessionId),
        method: 'POST',
        data: payload,
      });
      if (
        !isCurrentScope(this, scope)
        || seq !== this.unexpectedSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      this.setData({ unexpectedSubmitting: false });
      this.applyUnexpectedSuccess(data);
      return undefined;
    } catch (error) {
      if (
        !isCurrentScope(this, scope)
        || seq !== this.unexpectedSeq
        || this.data.activeSessionId !== sessionId
      ) return undefined;
      const message = describeUnexpectedReceiptError(
        error,
        '计划外到货登记失败，请稍后重试',
      );
      const field = unexpectedFieldFromError(error);
      let errors = field ? { [field]: message } : {};
      const invalidPhotoIds = invalidPhotoIdsFromError(error);
      if (invalidPhotoIds.length) {
        const oldPhotos = Array.isArray(this.data.unexpectedPhotos)
          ? this.data.unexpectedPhotos
          : [];
        const unexpectedPhotos = oldPhotos.filter((photo) => (
          !invalidPhotoIds.includes(cleanText(photo?.photo_id))
        ));
        errors = {
          ...errors,
          label_photo_ids: '有照片不可用或已绑定到其他登记，已从计划外草稿移除，请重新拍摄上传。',
        };
        this.setData({ unexpectedPhotos });
      }
      const patch = {
        unexpectedSubmitting: false,
        unexpectedErrors: errors,
        unexpectedSubmitError: message,
      };
      if (shouldRefreshUnexpectedSession(error)) {
        patch.sessionStale = true;
        this.setData(patch);
        await this.refreshActiveSession({
          preserveDraft: true,
          markStaleOnFailure: true,
        });
        if (
          isCurrentScope(this, scope)
          && seq === this.unexpectedSeq
          && this.data.activeSessionId === sessionId
        ) {
          this.setData({ unexpectedSubmitError: message });
        }
        return undefined;
      }
      this.setData(patch);
      return undefined;
    }
  },

  applyUnexpectedSuccess(payload) {
    const decorated = decorateSessionPayload(payload);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.unexpectedSeq = (this.unexpectedSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...resetUnexpectedPatch(decorated.unexpectedReceipts),
      unexpectedSuccess: '计划外到货登记成功，已计入计划外到货记录；正常清点计数不变。',
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      targets: decorated.targets,
      manualTargets: decorated.manualTargets,
      registrations: decorated.registrations,
      deliveryNotes: this.mergeSessionIntoNotes(decorated.session),
      sessionRefreshing: false,
      sessionError: '',
      sessionStale: false,
    });
  },

  onCancelSelection() {
    if (this.isWriteBusy()) return;
    this.setData({
      ...EMPTY_SELECTION,
      uploading: false,
      uploadError: '',
      pendingPhotoPath: '',
      pendingPhotoPreview: '',
      draftPhotos: [],
      draftPhotoPreview: '',
      candidateQuantityPrefill: '',
      manualLookup: '',
      manualLookupError: '',
      scanMessage: '',
      registrationSuccess: '',
    });
  },

  onBucketToggle(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedScope
      || !(this.data.editableBucketCount > 0)) return;
    const key = rowKeyFromEvent(event);
    const target = this.data.bucketRows.find((row) => row.key === key);
    if (!target || target.registered) return;
    const bucketRows = this.data.bucketRows.map((row) => (
      row.key === key
        ? { ...row, selected: !row.selected, quantityError: '', locationError: '' }
        : row
    ));
    this.setData({
      bucketRows,
      allocationTouched: true,
      reportedQuantityError: '',
      formError: '',
      submitError: '',
    });
  },

  onBucketQuantityInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedScope
      || !(this.data.editableBucketCount > 0)) return;
    const key = rowKeyFromEvent(event);
    const value = event?.detail?.value;
    const nextValue = value === null || value === undefined ? '' : String(value);
    let found = false;
    const bucketRows = this.data.bucketRows.map((row) => {
      if (row.key !== key || row.registered) return row;
      found = true;
      return { ...row, actualQuantity: nextValue, quantityError: '' };
    });
    if (!found) return;
    this.setData({
      bucketRows,
      allocationTouched: true,
      reportedQuantityError: '',
      formError: '',
      submitError: '',
    });
  },

  onBucketLocationInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedScope
      || !(this.data.editableBucketCount > 0)) return;
    const key = rowKeyFromEvent(event);
    const value = event?.detail?.value;
    const nextValue = value === null || value === undefined ? '' : String(value);
    let found = false;
    const bucketRows = this.data.bucketRows.map((row) => {
      if (row.key !== key || row.registered) return row;
      found = true;
      return { ...row, actualLocation: nextValue, locationError: '' };
    });
    if (!found) return;
    this.setData({
      bucketRows,
      allocationTouched: true,
      formError: '',
      submitError: '',
    });
  },

  onReportedQuantityInput(event) {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    const value = event?.detail?.value;
    const reportedQuantity = value === null || value === undefined ? '' : String(value);
    if (!this.data.countSession?.is_open || !this.data.selectedScope
      || !(this.data.editableBucketCount > 0)) return;
    let bucketRows = this.data.bucketRows;
    if (!this.data.allocationTouched) {
      bucketRows = isFullListedQuantity(reportedQuantity, bucketRows)
        ? fillFullListedBuckets(bucketRows)
        : clearAutoBuckets(bucketRows);
    }
    this.setData({
      reportedQuantity,
      bucketRows,
      reportedQuantityError: '',
      formError: '',
      submitError: '',
      fullResetAvailable: isFullListedQuantity(reportedQuantity, bucketRows),
    });
  },

  onResetFullAllocation() {
    if (this.isWriteBusy() || this.data.sessionStale) return;
    if (!this.data.countSession?.is_open || !this.data.selectedScope
      || !this.data.editableBucketCount) return;
    if (!isFullListedQuantity(this.data.reportedQuantity, this.data.bucketRows)) return;
    const bucketRows = fillFullListedBuckets(this.data.bucketRows);
    this.setData({
      bucketRows,
      allocationTouched: false,
      reportedQuantityError: '',
      formError: '',
      submitError: '',
      fullResetAvailable: true,
    });
  },

  async submitRegistration() {
    if (this.isWriteBusy() || this.data.sessionStale) return undefined;
    const countSession = this.data.countSession;
    const selectedScope = this.data.selectedScope;
    if (!countSession?.is_open || !selectedScope
      || !(this.data.editableBucketCount > 0)) return undefined;

    const form = {
      reportedQuantity: this.data.reportedQuantity,
      buckets: this.data.bucketRows,
      labelPhotoIds: (Array.isArray(this.data.draftPhotos) ? this.data.draftPhotos : [])
        .map((photo) => photo.photo_id),
    };
    const validation = validateRegistrationForm(form);
    if (!validation.ok) {
      let reportedQuantityError = '';
      let photoError = '';
      let formError = '';
      const bucketRows = this.data.bucketRows.map((row) => ({
        ...row,
        quantityError: '',
        locationError: '',
      }));
      const byKey = new Map(bucketRows.map((row, index) => [row.key, index]));
      for (const error of validation.errors) {
        if (error.field === 'reported_quantity') {
          reportedQuantityError = error.message;
          formError = error.message;
        } else if (error.field === 'label_photo_ids') {
          photoError = error.message;
          formError = formError || error.message;
        } else if (error.field === 'allocations') {
          formError = error.message;
          if (error.key && byKey.has(error.key)) {
            const index = byKey.get(error.key);
            bucketRows[index].locationError = error.message;
          }
        } else if (error.field === 'bucket_quantity' && byKey.has(error.key)) {
          bucketRows[byKey.get(error.key)].quantityError = error.message;
        } else if (error.field === 'bucket_location' && byKey.has(error.key)) {
          bucketRows[byKey.get(error.key)].locationError = error.message;
        }
      }
      if (!formError && validation.errors.length) {
        formError = '请修正表单中标出的问题';
      }
      this.setData({
        bucketRows,
        reportedQuantityError,
        photoError,
        formError: formError || '请修正表单中标出的问题',
        submitError: '',
      });
      return undefined;
    }

    const payload = buildRegistrationPayload(selectedScope, form);
    const scope = this.scopeSeq;
    const sessionId = this.data.activeSessionId;
    const seq = (this.registrationSeq || 0) + 1;
    this.registrationSeq = seq;
    this.setData({
      submitting: true,
      reportedQuantityError: '',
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
      const submitPatch = {
        submitting: false,
        submitError: describeCountError(error, '登记失败，请稍后重试'),
      };
      const invalidPhotoIds = invalidPhotoIdsFromError(error);
      if (invalidPhotoIds.length) {
        const oldPhotos = Array.isArray(this.data.draftPhotos)
          ? this.data.draftPhotos
          : [];
        const draftPhotos = oldPhotos.filter((photo) => (
          !invalidPhotoIds.includes(cleanText(photo?.photo_id))
        ));
        if (draftPhotos.length !== oldPhotos.length) {
          submitPatch.draftPhotos = draftPhotos;
          submitPatch.draftPhotoPreview = draftPhotos.length
            ? (this.data.draftPhotoPreview || '')
            : '';
          submitPatch.photoError = '有照片不可用或已绑定到其他登记，已从本次草稿移除，请重新拍摄上传后再提交。';
        }
      }
      this.setData(submitPatch);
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
    const preservedUnexpected = unexpectedDraftFromData(this.data);
    this.sessionSeq = (this.sessionSeq || 0) + 1;
    this.unexpectedSeq = (this.unexpectedSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      ...preservedUnexpected,
      unexpectedReceipts: decorated.unexpectedReceipts,
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      targets: decorated.targets,
      manualTargets: decorated.manualTargets,
      registrations: decorated.registrations,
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
    this.unexpectedSeq = (this.unexpectedSeq || 0) + 1;
    this.uploadSeq = (this.uploadSeq || 0) + 1;
    this.setData({
      ...EMPTY_WORKBENCH,
      activeSessionId: decorated.session.session_id || this.data.activeSessionId,
      activeDeliveryNoteNo: decorated.session.delivery_note_no
        || this.data.activeDeliveryNoteNo,
      countSession: decorated.session,
      targets: decorated.targets,
      manualTargets: decorated.manualTargets,
      registrations: decorated.registrations,
      unexpectedReceipts: decorated.unexpectedReceipts,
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
