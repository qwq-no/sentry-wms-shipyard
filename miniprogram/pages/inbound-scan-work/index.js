const { request, upload } = require('../../utils/request');
const { getApiBase, requireSession } = require('../../utils/session');
const { formatQuantity } = require('../../utils/quantity');
const {
  EDIT_ROLES,
  batchView,
  decorateManifest,
  scanView,
  validateScanForm,
} = require('../../utils/inbound-scan');

function normalizeParam(value) {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (!text) return '';
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function emptyForm() {
  return {
    actual_quantity: '',
    quality_status: 'QUALIFIED',
    quality_reason: '',
    tag_suffix: '',
    physical_bin_id: '',
    bin_path: '',
    note: '',
  };
}

function editFormFrom(scan) {
  return {
    actual_quantity: String(scan.actual_quantity ?? ''),
    quality_status: scan.quality_status || 'QUALIFIED',
    quality_reason: scan.quality_reason || '',
    tag_suffix: scan.tag_suffix || '',
    physical_bin_id: scan.physical_bin_id ? String(scan.physical_bin_id) : '',
    bin_path: scan.physical_location_path || '',
    note: scan.note || '',
  };
}

function activeScanCount(scans) {
  return (Array.isArray(scans) ? scans : [])
    .filter((item) => item && !item.is_void && item.status !== 'VOID')
    .length;
}

Page({
  data: {
    session: null,
    warehouseId: 1,
    batchId: '',
    batch: null,
    scans: [],
    loading: false,
    busy: false,
    error: '',
    canEditScans: false,
    form: emptyForm(),
    bins: [],
    binsLoading: false,
    editVisible: false,
    editScanId: '',
    editForm: emptyForm(),
  },

  onLoad(options) {
    const session = requireSession();
    if (!session) return;
    const batchId = normalizeParam(options?.batch_id);
    this.setData({
      session,
      warehouseId: session.warehouseId,
      batchId,
      canEditScans: EDIT_ROLES.includes(session?.user?.role),
    });
    if (!batchId) {
      this.bailOut('缺少批次参数，请返回重试');
      return;
    }
    this.hasShown = false;
    this.loadBatch();
    this.loadBins();
  },

  onShow() {
    if (!this.data.session) return;
    if (this.hasShown) this.loadBatch();
    this.hasShown = true;
  },

  onPullDownRefresh() {
    return this.loadBatch().finally(() => wx.stopPullDownRefresh());
  },

  bailOut(message) {
    wx.showToast({ title: message, icon: 'none' });
    if (typeof wx.navigateBack === 'function') {
      wx.navigateBack({ delta: 1 });
    }
  },

  async loadBatch() {
    if (!this.data.batchId) return;
    this.setData({ loading: true, error: '' });
    try {
      const data = await request({
        path: `/shipyard/inbound/receipt-batches/${this.data.batchId}`,
      });
      let manifest = null;
      if (data?.batch?.manifest_id) {
        try {
          const manifestData = await request({
            path: `/shipyard/inbound/manifests/${data.batch.manifest_id}`,
          });
          manifest = decorateManifest(manifestData.manifest || {});
        } catch {
          manifest = null;
        }
      }
      const batch = batchView({
        ...(data.batch || {}),
        ...(manifest ? { feature_title: manifest.feature_title } : {}),
      });
      const rawScans = data.scan_pallets
        || data.batch?.scan_pallets
        || [];
      const scans = rawScans.map(scanView);
      const count = activeScanCount(scans);
      this.setData({
        batch: {
          ...batch,
          scan_pallet_count: count,
          scan_count_text: formatQuantity(count, '0'),
        },
        scans,
      });
    } catch (error) {
      const message = error?.message || '加载批次失败，请重试';
      this.setData({ error: message });
      wx.showToast({ title: message, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  async loadBins() {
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
    } catch {
      this.setData({ bins: [] });
    } finally {
      this.setData({ binsLoading: false });
    }
  },

  onFormInput(event) {
    const field = event?.currentTarget?.dataset?.field;
    if (!field) return;
    this.setData({
      form: {
        ...this.data.form,
        [field]: event.detail.value,
      },
    });
  },

  onFormQualityTap(event) {
    const quality = event?.currentTarget?.dataset?.quality;
    if (!['QUALIFIED', 'UNQUALIFIED'].includes(quality)) return;
    this.setData({
      form: {
        ...this.data.form,
        quality_status: quality,
      },
    });
  },

  onFormBinChange(event) {
    const bin = this.data.bins[Number(event.detail.value)];
    if (!bin) return;
    this.setData({
      form: {
        ...this.data.form,
        physical_bin_id: String(bin.bin_id),
        bin_path: bin.location_path,
      },
    });
  },

  clearFormBin() {
    this.setData({
      form: {
        ...this.data.form,
        physical_bin_id: '',
        bin_path: '',
      },
    });
  },

  async chooseScanPhoto(event) {
    if (!this.data.batch?.can_scan || this.data.busy) return;
    const validation = validateScanForm(this.data.form);
    if (!validation.ok) {
      wx.showToast({ title: validation.message, icon: 'none' });
      return;
    }
    const source = event?.currentTarget?.dataset?.source === 'album'
      ? 'album'
      : 'camera';
    this.setData({ busy: true });
    try {
      const media = await wx.chooseMedia({
        count: 1,
        mediaType: ['image'],
        sourceType: [source],
        sizeType: ['compressed'],
      });
      const filePath = media?.tempFiles?.[0]?.tempFilePath;
      if (!filePath) throw new Error('未选择吊牌照片');
      const result = await upload({
        path: `/shipyard/inbound/receipt-batches/${this.data.batchId}/scan-pallets`,
        filePath,
        timeout: 45000,
        formData: {
          actual_quantity: String(validation.data.actual_quantity),
          quality_status: validation.data.quality_status,
          quality_reason: validation.data.quality_reason,
          quality_source: validation.data.quality_source,
          tag_suffix: validation.data.tag_suffix,
          physical_bin_id: validation.data.physical_bin_id
            ? String(validation.data.physical_bin_id)
            : '',
          note: validation.data.note,
        },
      });
      const scan = result?.scan_pallet;
      if (!scan) throw new Error('登记接口未返回扫描记录');
      const decorated = scanView(scan);
      const scans = this.data.scans.some((item) => item.scan_id === decorated.scan_id)
        ? this.data.scans.map((item) => (
          item.scan_id === decorated.scan_id ? decorated : item
        ))
        : [...this.data.scans, decorated];
      const count = activeScanCount(scans);
      this.setData({
        scans,
        batch: {
          ...this.data.batch,
          scan_pallet_count: count,
          scan_count_text: formatQuantity(count, '0'),
        },
        form: {
          ...this.data.form,
          actual_quantity: '',
          tag_suffix: '',
          note: '',
        },
      });
      if (!decorated.recognized || !decorated.tag_suffix) {
        if (this.data.canEditScans) {
          this.startEdit(decorated);
          wx.showToast({ title: '照片已留存，请补录后缀', icon: 'none' });
        } else {
          wx.showToast({ title: '照片已保存，后缀待主管补录', icon: 'none' });
        }
      } else {
        wx.showToast({ title: `托盘 ${decorated.tag_suffix} 已登记`, icon: 'success' });
      }
    } catch (error) {
      if (error?.errMsg && error.errMsg.includes('cancel')) return;
      wx.showToast({ title: error?.message || '扫描登记失败，请重试', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  openEdit(event) {
    if (!this.data.canEditScans) {
      wx.showToast({ title: '仅主管/管理员可修正扫描', icon: 'none' });
      return;
    }
    const scanId = event?.currentTarget?.dataset?.id;
    const scan = this.data.scans.find((item) => item.scan_id === scanId);
    if (scan) this.startEdit(scan);
  },

  startEdit(scan) {
    if (!scan || !this.data.canEditScans) return;
    this.setData({
      editVisible: true,
      editScanId: scan.scan_id,
      editForm: editFormFrom(scan),
    });
  },

  closeEdit() {
    if (this.data.busy) return;
    this.setData({
      editVisible: false,
      editScanId: '',
      editForm: emptyForm(),
    });
  },

  onEditInput(event) {
    const field = event?.currentTarget?.dataset?.field;
    if (!field) return;
    this.setData({
      editForm: {
        ...this.data.editForm,
        [field]: event.detail.value,
      },
    });
  },

  onEditQualityTap(event) {
    const quality = event?.currentTarget?.dataset?.quality;
    if (!['QUALIFIED', 'UNQUALIFIED'].includes(quality)) return;
    this.setData({
      editForm: {
        ...this.data.editForm,
        quality_status: quality,
      },
    });
  },

  onEditBinChange(event) {
    const bin = this.data.bins[Number(event.detail.value)];
    if (!bin) return;
    this.setData({
      editForm: {
        ...this.data.editForm,
        physical_bin_id: String(bin.bin_id),
        bin_path: bin.location_path,
      },
    });
  },

  clearEditBin() {
    this.setData({
      editForm: {
        ...this.data.editForm,
        physical_bin_id: '',
        bin_path: '',
      },
    });
  },

  async submitEdit() {
    if (!this.data.canEditScans || this.data.busy) return;
    const validation = validateScanForm(this.data.editForm);
    if (!validation.ok) {
      wx.showToast({ title: validation.message, icon: 'none' });
      return;
    }
    if (!this.data.editScanId) return;
    const data = validation.data;
    this.setData({ busy: true });
    try {
      const result = await request({
        path: `/shipyard/inbound/receipt-batches/${this.data.batchId}`
          + `/scan-pallets/${this.data.editScanId}`,
        method: 'PATCH',
        data: {
          actual_quantity: data.actual_quantity,
          quality_status: data.quality_status,
          quality_reason: data.quality_reason || null,
          quality_source: 'MANUAL',
          tag_suffix: data.tag_suffix || null,
          physical_bin_id: data.physical_bin_id,
          note: data.note || null,
        },
      });
      const updated = result?.scan_pallet;
      if (!updated) throw new Error('修正接口未返回扫描记录');
      const decorated = scanView(updated);
      this.setData({
        scans: this.data.scans.map((item) => (
          item.scan_id === decorated.scan_id ? decorated : item
        )),
        editVisible: false,
        editScanId: '',
        editForm: emptyForm(),
      });
      wx.showToast({ title: '扫描记录已修正', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: error?.message || '修正失败，请重试', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  openVoid(event) {
    if (!this.data.canEditScans) {
      wx.showToast({ title: '仅主管/管理员可作废扫描', icon: 'none' });
      return;
    }
    if (!this.data.batch?.can_scan || this.data.busy) return;
    const scanId = event?.currentTarget?.dataset?.id;
    const scan = this.data.scans.find((item) => item.scan_id === scanId);
    if (!scan || scan.is_void) return;
    wx.showModal({
      title: '作废扫描记录',
      content: `托盘 ${scan.suffix_text} 将不再计入阶段 1 登记；照片和识别记录保留，不会影响票货、库存或异常。`,
      confirmText: '作废',
      confirmColor: '#8a3030',
      success: (result) => {
        if (result?.confirm) this.voidScan(scan.scan_id);
      },
    });
  },

  async voidScan(scanId) {
    if (!this.data.canEditScans) {
      wx.showToast({ title: '仅主管/管理员可作废扫描', icon: 'none' });
      return;
    }
    if (!this.data.batch?.can_scan || this.data.busy) return;
    const scan = this.data.scans.find((item) => item.scan_id === scanId);
    if (!scan || scan.is_void) return;
    this.setData({ busy: true });
    try {
      const result = await request({
        path: `/shipyard/inbound/receipt-batches/${this.data.batchId}`
          + `/scan-pallets/${scanId}/void`,
        method: 'POST',
      });
      const updated = result?.scan_pallet;
      if (!updated) throw new Error('作废接口未返回扫描记录');
      const decorated = scanView(updated);
      const scans = this.data.scans.map((item) => (
        item.scan_id === decorated.scan_id ? decorated : item
      ));
      const count = activeScanCount(scans);
      this.setData({
        scans,
        batch: {
          ...this.data.batch,
          scan_pallet_count: count,
          scan_count_text: formatQuantity(count, '0'),
        },
      });
      wx.showToast({ title: '扫描已作废，照片和识别记录仍保留', icon: 'none' });
    } catch (error) {
      wx.showToast({ title: error?.message || '作废失败，请重试', icon: 'none' });
    } finally {
      this.setData({ busy: false });
    }
  },

  noop() {},

  previewPhoto(event) {
    const scanId = event?.currentTarget?.dataset?.id;
    const scan = this.data.scans.find((item) => item.scan_id === scanId);
    if (!scan?.photo_url) {
      wx.showToast({ title: '该记录没有照片入口', icon: 'none' });
      return;
    }
    const url = String(scan.photo_url).startsWith('http')
      ? scan.photo_url
      : `${getApiBase()}${scan.photo_url}`;
    const token = this.data.session?.token;
    if (typeof wx.downloadFile !== 'function') {
      wx.previewImage({ current: url, urls: [url] });
      return;
    }
    wx.downloadFile({
      url,
      header: token ? { Authorization: `Bearer ${token}` } : {},
      success(result) {
        if (result.statusCode === 200 && result.tempFilePath) {
          wx.previewImage({
            current: result.tempFilePath,
            urls: [result.tempFilePath],
          });
          return;
        }
        wx.showToast({ title: '照片加载失败', icon: 'none' });
      },
      fail() {
        wx.showToast({ title: '照片加载失败', icon: 'none' });
      },
    });
  },
});
