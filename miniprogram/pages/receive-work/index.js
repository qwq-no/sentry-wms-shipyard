const { buildReceiptConfirmation } = require('../../utils/payload');
const {
  nextSuffixText,
  notInPalletPlanText,
  receiptPlanErrorText,
  remainingQuantity,
  scanProgress,
  splitErrorMessage,
  splitGroups,
  validateReceiptDraft,
  validateSplitGroups,
} = require('../../utils/receipt');
const { request, upload } = require('../../utils/request');
const { normalizeSuffix } = require('../../utils/pallet');
const { requireSession } = require('../../utils/session');
const {
  clearDraft,
  clearSubmissionKey,
  getOrCreateSubmissionKey,
  isAmbiguousSubmissionError,
  readDraft,
  writeDraft,
} = require('../../utils/workflow');
const {
  decorateTicket,
  receiptDraftScope,
  receiptSubmissionScope,
} = require('../../utils/receive-page');
const { formatQuantity } = require('../../utils/quantity');

function normalizeParam(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text) return '';
  try {
    return decodeURIComponent(text);
  } catch (error) {
    return text;
  }
}

function ticketErrorText(error) {
  if (error?.statusCode === 403) return '没有权限查看该票货';
  if (error?.statusCode === 404) return '票货不存在或清单已变更，请返回重试';
  return error?.message || '加载票货任务失败，请重试';
}

Page({
  data: {
    session: null,
    warehouseId: 1,
    manifestId: '',
    ticketId: '',
    selectedManifestId: '',
    selectedTicket: null,
    scans: [],
    quantity: '',
    differenceReason: '',
    busy: false,
    submitUncertain: false,
    loading: false,
    cameraVisible: false,
    pendingSuffix: '',
    nextSuffix: '',
    palletProgressText: '',
    remainingQuantityText: '',
    bins: [],
    binsLoading: false,
    binPickerVisible: false,
    binPickerSuffix: '',
    error: '',
  },

  onLoad(options) {
    const session = requireSession();
    if (!session) return;
    const manifestId = normalizeParam(options?.manifest_id);
    const ticketId = normalizeParam(options?.ticket_id);
    this.skipDraftPersist = false;
    this.submissionPending = false;
    this.setData({
      session,
      warehouseId: session.warehouseId,
      manifestId,
      ticketId,
      selectedManifestId: manifestId,
    });
    this.draftScope = receiptDraftScope(session, session.warehouseId);
    if (!manifestId || !ticketId) {
      this.bailOut('缺少清单或票货参数，请返回重试');
      return;
    }
    this.loadTicket(manifestId, ticketId);
  },

  bailOut(message) {
    this.setData({
      selectedTicket: null,
      scans: [],
      quantity: '',
      differenceReason: '',
      nextSuffix: '',
      palletProgressText: '',
      remainingQuantityText: '',
      loading: false,
      busy: false,
      error: '',
    });
    wx.showToast({ title: message, icon: 'none' });
    if (typeof wx.navigateBack === 'function') {
      wx.navigateBack({ delta: 1 });
    }
  },

  async fetchManifest(manifestId) {
    const data = await request({
      path: `/shipyard/inbound/manifests/${manifestId}`,
    });
    return {
      ...data,
      tickets: (data.tickets || []).map(decorateTicket),
    };
  },

  async loadTicket(manifestId, ticketId) {
    const targetManifestId = manifestId || this.data.manifestId;
    const targetTicketId = ticketId || this.data.ticketId;
    if (!targetManifestId || !targetTicketId) {
      this.bailOut('缺少清单或票货参数，请返回重试');
      return false;
    }
    this.setData({ loading: true, busy: true, error: '' });
    try {
      const manifest = await this.fetchManifest(targetManifestId);
      const raw = (manifest.tickets || []).find(
        (item) => item.ticket_id === targetTicketId,
      );
      if (!raw) {
        this.bailOut('票货不存在，请返回清单重试');
        return false;
      }
      if (!['EXPECTED', 'PARTIAL'].includes(raw.status)) {
        const draft = readDraft(this.draftScope);
        if (draft && draft.ticket_id === targetTicketId) {
          clearDraft(this.draftScope);
          clearSubmissionKey(
            receiptSubmissionScope(this.data.session, targetTicketId),
          );
          wx.showModal({
            title: '上次操作已处理',
            content: '任务状态已经变化，草稿已清理。请按最新票货状态操作。',
            showCancel: false,
          });
        }
        this.bailOut('该票当前不能收货');
        return false;
      }
      this.applyTicket(raw);
      return true;
    } catch (error) {
      this.bailOut(ticketErrorText(error));
      return false;
    } finally {
      this.setData({ loading: false, busy: false });
    }
  },

  applyTicket(ticket) {
    const draft = readDraft(this.draftScope);
    const sameTicket = draft
      && draft.ticket_id === ticket.ticket_id
      && (!draft.manifest_id || draft.manifest_id === this.data.manifestId);
    if (sameTicket) {
      this.restoreDraftInto(ticket, draft);
      return true;
    }
    clearDraft(this.draftScope);
    clearSubmissionKey(
      receiptSubmissionScope(this.data.session, ticket.ticket_id),
    );
    this.skipDraftPersist = false;
    this.submissionPending = false;
    const remaining = Math.max(remainingQuantity(ticket), 0);
    const progress = scanProgress(ticket, []);
    this.setData({
      selectedTicket: ticket,
      scans: [],
      quantity: formatQuantity(remaining),
      differenceReason: '',
      submitUncertain: false,
      palletProgressText: progress.text,
      remainingQuantityText: formatQuantity(remaining),
      nextSuffix: nextSuffixText(progress),
    });
    return false;
  },

  restoreDraftInto(ticket, draft) {
    const scans = Array.isArray(draft.scans) ? draft.scans : [];
    const splitTargets = Array.isArray(draft.split_targets)
      ? draft.split_targets
      : [];
    const restoredScans = scans.map((item) => {
      const target = splitTargets.find(
        (candidate) => candidate?.suffix === item.suffix,
      );
      if (!target || !Number(target.bin_id)) return item;
      return {
        ...item,
        bin_id: Number(target.bin_id),
        bin_path: target.bin_path || '',
      };
    });
    const progress = scanProgress(ticket, restoredScans);
    const remaining = formatQuantity(remainingQuantity(ticket));
    this.skipDraftPersist = false;
    this.submissionPending = false;
    this.setData({
      selectedTicket: ticket,
      scans: restoredScans,
      quantity: draft.quantity || remaining,
      differenceReason: draft.difference_reason || '',
      submitUncertain: Boolean(
        draft.submit_uncertain || draft.submission_pending,
      ),
      palletProgressText: progress.text,
      remainingQuantityText: remaining,
      nextSuffix: nextSuffixText(progress),
    });
    wx.showToast({ title: '已恢复上次收货草稿', icon: 'none' });
  },

  async restoreDraft(draft) {
    if (!draft?.manifest_id || !draft?.ticket_id) {
      clearDraft(this.draftScope);
      return;
    }
    const ticket = this.data.selectedTicket;
    if (!ticket || ticket.ticket_id !== draft.ticket_id) return;
    if (!['EXPECTED', 'PARTIAL'].includes(ticket.status)) {
      clearDraft(this.draftScope);
      clearSubmissionKey(
        receiptSubmissionScope(this.data.session, draft.ticket_id),
      );
      wx.showModal({
        title: '上次操作已处理',
        content: '任务状态已经变化，草稿已清理。请按最新票货状态操作。',
        showCancel: false,
      });
      return;
    }
    this.restoreDraftInto(ticket, draft);
  },

  async captureLabel() {
    const ticket = this.data.selectedTicket;
    if (!ticket || this.data.busy || this.data.submitUncertain) return;
    this.setData({ busy: true });
    try {
      const media = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: ['camera'],
        sizeType: ['compressed'],
      });
      const filePath = media.tempFiles[0].tempFilePath;
      const result = await upload({
        path: `/shipyard/inbound/tickets/${ticket.ticket_id}/label-recognition`,
        filePath,
        timeout: 45000,
      });
      const mismatches = result.mismatches || [];
      const blocking = mismatches.filter((item) => item.field !== 'tag_suffix');
      if (blocking.length) {
        this.showLabelError(blocking);
        return;
      }
      let suffix = normalizeSuffix(result.recognized?.tag_suffix);
      if (result.needs_suffix || !suffix) {
        suffix = await this.askSuffix();
      } else {
        const suffixMismatch = mismatches.find((item) => item.field === 'tag_suffix');
        if (suffixMismatch) {
          this.showLabelError([suffixMismatch]);
          return;
        }
      }
      if (!suffix) return;
      if (this.data.scans.some((item) => item.suffix === suffix)) {
        wx.showToast({ title: `托盘 ${suffix} 已拍摄，请检查是否拿错`, icon: 'none' });
        return;
      }
      const scans = [
        ...this.data.scans,
        {
          suffix,
          localPath: filePath,
          recognition: result.recognition,
          recognized: result.recognized || {},
          photo: result.photo,
          validation: result,
        },
      ];
      const progress = scanProgress(ticket, scans);
      const nextSuffix = nextSuffixText(progress);
      this.setData({
        scans,
        nextSuffix,
        palletProgressText: progress.text,
      });
      this.persistDraft();
      wx.showToast({ title: `托盘 ${suffix} 已识别`, icon: 'success' });
    } catch (error) {
      if (error.errMsg && error.errMsg.includes('cancel')) return;
      this.showLabelError(
        error.response?.data?.mismatches || [],
        error.message || '吊牌识别失败，请重拍',
      );
    } finally {
      this.setData({ busy: false });
    }
  },

  showLabelError(mismatches, fallback = '吊牌字段与当前票货不一致') {
    const labels = {
      ship_no: '船号',
      engineering_no: '工程号',
      production_drawing_no: '制作图号',
      material_code: '物料编码',
      item_name: '品名',
      item_spec: '规格',
      label_quantity: '件数',
      tag_suffix: '托盘后缀',
    };
    const content = mismatches.length
      ? mismatches.slice(0, 4).map((item) => {
        const label = labels[item.field] || item.field;
        if (item.reason === 'REQUIRED') return `${label}未识别，请重拍`;
        if (item.reason === 'DUPLICATE') return `${label} ${item.actual || ''} 已使用`;
        if (item.reason === 'NOT_IN_PALLET_PLAN') {
          return notInPalletPlanText(item);
        }
        if (item.reason === 'TOO_MANY') {
          return `本票托盘数量已满，预计 ${item.expected} 托`;
        }
        return `${label}不一致，应为 ${item.expected || '—'}，识别为 ${item.actual || '—'}`;
      }).join('\n')
      : fallback;
    wx.showModal({
      title: '吊牌未通过',
      content: `${content}\n\n照片已留证，本次未计入收货。`,
      showCancel: false,
      confirmText: '重拍',
    });
  },

  askSuffix() {
    return new Promise((resolve) => {
      wx.showModal({
        title: '补录托盘后缀',
        content: 'OCR 未读到后缀，请按吊牌核对后输入。',
        editable: true,
        placeholderText: '例如 1-1',
        success(result) {
          if (!result.confirm) {
            resolve('');
            return;
          }
          const suffix = normalizeSuffix(result.content);
          if (!suffix) {
            wx.showToast({ title: '后缀格式应为 1-1', icon: 'none' });
          }
          resolve(suffix);
        },
        fail() {
          resolve('');
        },
      });
    });
  },

  onQuantityInput(event) {
    if (this.data.submitUncertain) return;
    this.setData({ quantity: event.detail.value });
    this.persistDraft();
  },

  onDifferenceReasonInput(event) {
    if (this.data.submitUncertain) return;
    this.setData({ differenceReason: event.detail.value });
    this.persistDraft();
  },

  removeScan(event) {
    if (this.data.submitUncertain) return;
    const suffix = event.currentTarget.dataset.suffix;
    const scans = this.data.scans.filter((item) => item.suffix !== suffix);
    const progress = scanProgress(this.data.selectedTicket, scans);
    this.setData({
      scans,
      palletProgressText: progress.text,
      nextSuffix: nextSuffixText(progress),
    });
    this.persistDraft();
  },

  async openBinPicker(event) {
    if (this.data.submitUncertain || this.data.busy) return;
    const suffix = event.currentTarget.dataset.suffix;
    this.setData({ binPickerVisible: true, binPickerSuffix: suffix });
    if (this.data.bins.length) return;
    await this.loadReceivingBins();
  },

  async loadReceivingBins() {
    this.setData({ binsLoading: true });
    try {
      const data = await request({
        path: `/shipyard/inbound/receiving-bins?warehouse_id=${this.data.warehouseId}`,
      });
      const bins = (data.bins || [])
        .map((item) => ({
          bin_id: Number(item.bin_id),
          location_path: item.location_path || '',
        }))
        .filter((item) => item.bin_id && item.location_path);
      this.setData({ bins });
    } catch (error) {
      this.setData({ binPickerVisible: false, binPickerSuffix: '' });
      wx.showToast({ title: error.message, icon: 'none' });
    } finally {
      this.setData({ binsLoading: false });
    }
  },

  closeBinPicker() {
    if (this.data.binsLoading) return;
    this.setData({ binPickerVisible: false, binPickerSuffix: '' });
  },

  chooseBin(event) {
    const binId = Number(event.currentTarget.dataset.bin);
    const bin = this.data.bins.find((item) => item.bin_id === binId);
    const suffix = this.data.binPickerSuffix;
    if (!bin || !suffix) return;
    const scans = this.data.scans.map((item) => (
      item.suffix === suffix
        ? { ...item, bin_id: bin.bin_id, bin_path: bin.location_path }
        : item
    ));
    this.setData({
      scans,
      binPickerVisible: false,
      binPickerSuffix: '',
    });
    this.persistDraft();
  },

  clearBinTarget(event) {
    if (this.data.submitUncertain) return;
    const suffix = event.currentTarget.dataset.suffix;
    const scans = this.data.scans.map((item) => {
      if (item.suffix !== suffix) return item;
      const next = { ...item };
      delete next.bin_id;
      delete next.bin_path;
      return next;
    });
    this.setData({ scans });
    this.persistDraft();
  },

  noop() {},

  previewScanPhoto(event) {
    const localPath = event.currentTarget.dataset.path;
    if (!localPath) return;
    wx.previewImage({
      current: localPath,
      urls: [localPath],
    });
  },

  onHide() {
    this.persistDraft();
  },

  onUnload() {
    this.persistDraft();
  },

  persistDraft() {
    if (
      this.skipDraftPersist
      || !this.draftScope
      || !this.data.selectedTicket
    ) return;
    writeDraft(this.draftScope, {
      manifest_id: this.data.manifestId || this.data.selectedManifestId,
      ticket_id: this.data.selectedTicket.ticket_id,
      scans: this.data.scans,
      split_targets: this.data.scans
        .filter((item) => Number(item.bin_id))
        .map((item) => ({
          suffix: item.suffix,
          bin_id: Number(item.bin_id),
          bin_path: item.bin_path || '',
        })),
      quantity: this.data.quantity,
      difference_reason: this.data.differenceReason,
      submit_uncertain: this.data.submitUncertain,
      submission_pending: Boolean(this.submissionPending),
    });
  },

  successText(result) {
    const name = result?.ticket?.item_name || '';
    const location = result?.receipt?.location_path_snapshot || '';
    const splits = Array.isArray(result?.splits) ? result.splits : [];
    if (!splits.length) {
      return `${name}\n实收 ${formatQuantity(result.ticket.received_quantity, '')} 件\n区域 ${location}`;
    }
    // `receipt.received_quantity` is only the part left on the source ticket
    // (B39); the pallets moved elsewhere sit in `splits[]`.
    const splitQuantity = splits.reduce(
      (sum, item) => sum + Number(item.quantity || 0),
      0,
    );
    const sourceQuantity = Number(
      result?.receipt?.received_quantity
      ?? result?.ticket?.received_quantity
      ?? 0,
    );
    const totalQuantity = sourceQuantity + splitQuantity;
    return `${name}\n本次共收 ${formatQuantity(totalQuantity)} 件，`
      + `其中拆到别处 ${formatQuantity(splitQuantity)} 件`
      + `（${splits.length} 个库位）\n区域 ${location}`;
  },

  async confirmReceipt() {
    const { selectedTicket, scans, quantity } = this.data;
    const differenceReason = this.data.differenceReason.trim();
    const draft = validateReceiptDraft({
      ticket: selectedTicket,
      scans,
      quantity,
      differenceReason,
    });
    if (!draft.ok) {
      wx.showModal({
        title: '还不能提交收货',
        content: draft.error,
        showCancel: false,
      });
      return;
    }
    const groups = splitGroups(scans, differenceReason);
    const splitCheck = validateSplitGroups({
      groups,
      differenceReason,
    });
    if (!splitCheck.ok) {
      wx.showModal({
        title: '还不能提交收货',
        content: splitCheck.error,
        showCancel: false,
      });
      return;
    }
    const submissionScope = receiptSubmissionScope(
      this.data.session,
      selectedTicket.ticket_id,
    );
    const submissionKey = getOrCreateSubmissionKey(
      submissionScope,
      'receipt',
    );
    const body = buildReceiptConfirmation({
      idempotencyKey: submissionKey,
      quantity,
      evidence: scans,
      differenceReason,
      deviceId: `wx-${this.data.session.user.username}`,
      splits: groups,
    });
    this.skipDraftPersist = false;
    this.submissionPending = true;
    this.setData({ busy: true, submitUncertain: false });
    this.persistDraft();
    try {
      const result = await request({
        path: `/shipyard/inbound/tickets/${selectedTicket.ticket_id}/receipts`,
        method: 'POST',
        data: body,
      });
      this.skipDraftPersist = true;
      this.submissionPending = false;
      clearDraft(this.draftScope);
      clearSubmissionKey(submissionScope);
      wx.showModal({
        title: '收货已完成',
        content: this.successText(result),
        showCancel: false,
        success: () => {
          this.setData({
            selectedTicket: null,
            scans: [],
            nextSuffix: '',
            palletProgressText: '',
            remainingQuantityText: '',
          });
          if (typeof wx.navigateBack === 'function') {
            wx.navigateBack({ delta: 1 });
          }
        },
      });
    } catch (error) {
      const splitFailure = groups.length ? splitErrorMessage(error) : '';
      const planError = error.statusCode === 409
        ? ''
        : receiptPlanErrorText(error.response?.data);
      if (isAmbiguousSubmissionError(error)) {
        this.skipDraftPersist = false;
        this.submissionPending = false;
        this.setData({ submitUncertain: true });
        this.persistDraft();
        wx.showModal({
          title: '提交结果未确认',
          content: '网络中断或服务暂不可用，操作可能已经完成。请重试上次提交，系统不会重复入库。',
          showCancel: false,
          confirmText: '知道了',
        });
      } else if (planError) {
        this.skipDraftPersist = false;
        this.submissionPending = false;
        clearSubmissionKey(submissionScope);
        this.setData({ submitUncertain: false });
        this.persistDraft();
        wx.showModal({
          title: '托盘与预计清单不一致',
          content: `${error.message || '收货未通过'}\n${planError}\n\n请调整已扫描托盘后重试。`,
          showCancel: false,
        });
      } else if (splitFailure) {
        this.skipDraftPersist = false;
        this.submissionPending = false;
        clearSubmissionKey(submissionScope);
        this.setData({ submitUncertain: false });
        this.persistDraft();
        wx.showModal({
          title: '拆票未通过',
          content: splitFailure,
          showCancel: false,
        });
      } else if (error.statusCode === 409) {
        this.skipDraftPersist = true;
        this.submissionPending = false;
        clearDraft(this.draftScope);
        clearSubmissionKey(submissionScope);
        this.setData({ submitUncertain: false });
        wx.showModal({
          title: '状态已更新',
          content: '该票货状态已经变化，已刷新最新任务。',
          showCancel: false,
          success: () => {
            if (typeof wx.navigateBack === 'function') {
              wx.navigateBack({ delta: 1 });
            }
          },
        });
      } else {
        this.skipDraftPersist = false;
        this.submissionPending = false;
        clearSubmissionKey(submissionScope);
        this.setData({ submitUncertain: false });
        this.persistDraft();
        wx.showToast({ title: error.message, icon: 'none' });
      }
    } finally {
      this.setData({ busy: false });
    }
  },
});
