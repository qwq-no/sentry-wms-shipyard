import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api.js';
import DataTable from '../components/DataTable.jsx';
import Modal from '../components/Modal.jsx';
import {
  drawOcrImageToCanvas,
  exportSanitizedOcrBlob,
  getOcrImageFileError,
  isValidOcrMask,
  parseOcrCrop,
  rotatedImageSize,
  sanitizedOcrFileName,
} from '../utils/ocrDispatchImage.js';
import { formatDateTime } from '../utils/shipyardDisplay.js';

const OCR_BASE = '/shipyard/prewarehouse/outbound-ocr-drafts';
const HISTORY_PAGE_SIZE = 50;
const DRAFT_STATUSES = ['DRAFT', 'CONFIRMED'];
const OCR_FIELDS = [
  'ship_no',
  'pallet_no',
  'material_spec',
  'requested_quantity',
  'unit',
  'remark',
];
const EMPTY_MASK = { x: '', y: '', width: '', height: '' };

function textOrDash(value, t) {
  if (value === null || value === undefined || value === '') {
    return t('shipyardPrewarehouse.outboundOcr.emptyValue');
  }
  return String(value);
}

function formatFileSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function draftStatusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outboundOcr.emptyValue');
  return t(`shipyardPrewarehouse.outboundOcr.statuses.${value}`, {
    defaultValue: String(value),
  });
}

function ocrStatusText(value, t) {
  if (!value) return t('shipyardPrewarehouse.outboundOcr.emptyValue');
  return t(`shipyardPrewarehouse.outboundOcr.ocrStatuses.${value}`, {
    defaultValue: String(value),
  });
}

function draftStatusClass(value) {
  return value === 'CONFIRMED' ? 'is-completed' : 'is-pending';
}

function releaseObjectUrl(ref) {
  if (ref.current) {
    URL.revokeObjectURL(ref.current);
    ref.current = '';
  }
}

function errorReason(error, fallback = '') {
  if (typeof error === 'string') return error.trim() || fallback;
  if (!error || typeof error !== 'object') return fallback;
  const value = [error.message, error.detail, error.reason, error.code]
    .find((part) => typeof part === 'string' && part.trim());
  return value ? value.trim() : fallback;
}

async function readResponseJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function readFailure(response, fallback) {
  const data = await readResponseJson(response);
  return {
    message: errorReason(data, fallback),
    field: typeof data?.field === 'string' ? data.field : '',
    status: response.status,
    reason: [data?.reason, data?.code, data?.error?.reason, data?.details?.reason]
      .find((value) => typeof value === 'string' && value.trim()) || '',
  };
}

function isValidDraftDetail(data, expectedDraftId = '') {
  return Boolean(
    data
    && typeof data === 'object'
    && typeof data.draft_id === 'string'
    && data.draft_id
    && (data.status === 'DRAFT' || data.status === 'CONFIRMED')
    && Array.isArray(data.rows)
    && (!expectedDraftId || data.draft_id === expectedDraftId),
  );
}

function hasOcrCopy(detail) {
  return Boolean(detail && (detail.has_ocr_file === true || detail.ocr_file));
}

function hasSavedManualReview(detail) {
  return Boolean(detail?.reviewed_at && String(detail.reviewed_at).trim());
}

function isRecognizedDetail(detail) {
  return Boolean(
    detail?.ocr_status === 'OCR_DONE'
    || detail?.latest_attempt?.status === 'OCR_DONE',
  );
}

function isReviewLockedError(error) {
  return error?.reason === 'OCR_REVIEW_LOCKED';
}

const REVIEW_LOCKED_HINTS = {
  zh: '已保存人工校对，不能再重跑 OCR 覆盖；如需重新识别请新建草稿',
  en: 'Manual review has been saved, so OCR cannot be rerun to overwrite it. Create a new draft to recognize again.',
};

function reviewLockedHint(language) {
  return String(language || '').toLowerCase().startsWith('en')
    ? REVIEW_LOCKED_HINTS.en
    : REVIEW_LOCKED_HINTS.zh;
}

function formRowFromServer(row, index) {
  const source = row && typeof row === 'object' ? row : {};
  const item = {
    key: typeof source.row_id === 'string' && source.row_id
      ? source.row_id
      : `server-row-${index + 1}`,
    row_id: source.row_id || null,
    row_no: source.row_no ?? null,
    ocr_suggestion: source.ocr_suggestion && typeof source.ocr_suggestion === 'object'
      ? source.ocr_suggestion
      : null,
    errors: Array.isArray(source.errors) ? source.errors : [],
  };
  for (const field of OCR_FIELDS) {
    item[field] = source[field] === null || source[field] === undefined
      ? ''
      : String(source[field]);
  }
  return item;
}

function formFromDetail(detail) {
  return {
    source_document_no: detail?.source_document_no === null || detail?.source_document_no === undefined
      ? ''
      : String(detail.source_document_no),
    source_date_raw: detail?.source_date_raw === null || detail?.source_date_raw === undefined
      ? ''
      : String(detail.source_date_raw),
    rows: Array.isArray(detail?.rows)
      ? detail.rows.map(formRowFromServer)
      : [],
  };
}

function blankDraftRow(key) {
  return {
    key,
    row_id: null,
    row_no: null,
    ocr_suggestion: null,
    errors: [],
    ship_no: '',
    pallet_no: '',
    material_spec: '',
    requested_quantity: '',
    unit: '',
    remark: '',
  };
}

function optionalText(value) {
  return String(value || '').trim() || null;
}

function payloadFromForm(form) {
  return {
    source_document_no: optionalText(form.source_document_no),
    source_date_raw: optionalText(form.source_date_raw),
    rows: form.rows.map((row) => ({
      ship_no: String(row.ship_no || '').trim(),
      pallet_no: optionalText(row.pallet_no),
      material_spec: optionalText(row.material_spec),
      requested_quantity: String(row.requested_quantity || '').trim(),
      unit: optionalText(row.unit),
      remark: optionalText(row.remark),
    })),
  };
}

function ocrFailureMessage(detail, actionFailure) {
  return errorReason(actionFailure)
    || errorReason(detail?.ocr_error)
    || errorReason(detail?.latest_attempt?.error_message)
    || errorReason(detail?.latest_attempt?.error_code);
}

function rowErrorMessage(error, fallback = '') {
  return errorReason(error, fallback);
}

function OcrErrorList({
  errors, title, testId, t,
}) {
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return (
    <div className="prewarehouse-ocr-errors" role="alert" data-testid={testId}>
      <strong>{title}</strong>
      <ul>
        {errors.map((error, index) => {
          const message = rowErrorMessage(error, t('shipyardPrewarehouse.outboundOcr.detail.errors.unknown'));
          const field = error && typeof error === 'object' && typeof error.field === 'string'
            ? error.field
            : '';
          return (
            <li key={`${field || 'error'}-${index}`}>
              {field && (
                <span className="prewarehouse-ocr-error-field">
                  {t('shipyardPrewarehouse.outboundOcr.failure.field', { field })}
                </span>
              )}
              {message}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ocrTableGroups(table) {
  const cells = Array.isArray(table?.cells) ? table.cells : [];
  const validCells = cells
    .filter((cell) => (
      cell
      && typeof cell === 'object'
      && typeof cell.text === 'string'
      && Number.isFinite(Number(cell.row_start))
      && Number.isFinite(Number(cell.col_start))
    ))
    .map((cell) => ({
      row: Number(cell.row_start),
      col: Number(cell.col_start),
      text: cell.text,
    }))
    .sort((left, right) => left.row - right.row || left.col - right.col);
  const groups = new Map();
  for (const cell of validCells) {
    if (!groups.has(cell.row)) groups.set(cell.row, []);
    groups.get(cell.row).push(cell);
  }
  return [...groups.entries()];
}

function OcrRawTables({ tables, t }) {
  if (!Array.isArray(tables) || tables.length === 0) return null;
  return (
    <details className="prewarehouse-ocr-raw" data-testid="prewarehouse-outbound-ocr-raw">
      <summary>{t('shipyardPrewarehouse.outboundOcr.detail.raw.summary')}</summary>
      <p className="settings-note">
        {t('shipyardPrewarehouse.outboundOcr.detail.raw.note')}
      </p>
      {tables.map((table, index) => {
        const groups = ocrTableGroups(table);
        if (groups.length === 0) return null;
        return (
          <div
            className="prewarehouse-ocr-raw-table"
            key={`ocr-table-${index}`}
            data-testid="prewarehouse-outbound-ocr-raw-table"
          >
            <h5>
              {t('shipyardPrewarehouse.outboundOcr.detail.raw.tableTitle', {
                index: index + 1,
              })}
            </h5>
            <div className="prewarehouse-ocr-table-wrap">
              <table className="prewarehouse-ocr-table">
                <tbody>
                  {groups.map(([row, cells]) => (
                    <tr key={`ocr-row-${row}`}>
                      {cells.map((cell, cellIndex) => (
                        <td key={`ocr-cell-${row}-${cell.col}-${cellIndex}`}>
                          {cell.text}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </details>
  );
}

function photoErrorKey(status) {
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  return 'loadError';
}

function OcrBlobPreviewModal({
  draftId, kind, onClose, t,
}) {
  const [state, setState] = useState({ loading: true, errorKey: '', url: '' });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let createdUrl = '';
    async function load() {
      const suffix = kind === 'ocr' ? 'ocr-file' : 'original';
      try {
        const response = await api.get(
          `${OCR_BASE}/${encodeURIComponent(draftId)}/${suffix}`,
          {
            signal: controller.signal,
            cache: 'no-store',
            silentPermissionDenied: true,
          },
        );
        if (cancelled) return;
        if (!response.ok) {
          setState({
            loading: false,
            errorKey: photoErrorKey(response.status),
            url: '',
          });
          return;
        }
        const blob = await response.blob();
        if (cancelled) return;
        if (!blob || !(Number(blob.size) > 0)) {
          setState({ loading: false, errorKey: 'loadError', url: '' });
          return;
        }
        const url = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setState({ loading: false, errorKey: '', url });
      } catch {
        if (cancelled || controller.signal.aborted) return;
        setState({ loading: false, errorKey: 'loadError', url: '' });
      }
    }
    load();
    return () => {
      cancelled = true;
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [draftId, kind, t, tick]);

  const prefix = 'shipyardPrewarehouse.outboundOcr.detail.images';
  const isOcr = kind === 'ocr';
  function retry() {
    setState({ loading: true, errorKey: '', url: '' });
    setTick((value) => value + 1);
  }

  return (
    <Modal
      title={t(`${prefix}.${isOcr ? 'ocrFileTitle' : 'originalTitle'}`)}
      onClose={onClose}
      size="wide"
      footer={(
        <button type="button" className="btn" onClick={onClose}>
          {t('common.close')}
        </button>
      )}
    >
      <div data-testid="prewarehouse-outbound-ocr-image-modal">
        <p className="settings-note">
          {t(`${prefix}.${isOcr ? 'ocrFileNote' : 'originalNote'}`)}
        </p>
        {state.loading && (
          <div className="prewarehouse-empty" role="status">
            {t(`${prefix}.loading`)}
          </div>
        )}
        {state.errorKey && (
          <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
            <span>{t(`${prefix}.errors.${state.errorKey}`)}</span>
            <button type="button" className="btn btn-sm" onClick={retry}>
              {t('common.retry')}
            </button>
          </div>
        )}
        {!state.loading && !state.errorKey && state.url && (
          <div className="prewarehouse-ocr-image-frame">
            <img
              src={state.url}
              alt={t(`${prefix}.${isOcr ? 'ocrFileAlt' : 'originalAlt'}`)}
              data-testid="prewarehouse-outbound-ocr-image"
            />
          </div>
        )}
      </div>
    </Modal>
  );
}

function OcrNewDraftModal({
  warehouseId, onClose, onUploaded,
}) {
  const { t } = useTranslation();
  const aliveRef = useRef(true);
  const generationRef = useRef(0);
  const sourceUrlRef = useRef('');
  const sanitizedUrlRef = useRef('');
  const uploadControllerRef = useRef(null);
  const processingRef = useRef(false);
  const uploadBusyRef = useRef(false);
  const previewCanvasRef = useRef(null);
  const maskKeyRef = useRef(0);

  const [selectedFile, setSelectedFile] = useState(null);
  const [source, setSource] = useState(null);
  const [rotation, setRotation] = useState(0);
  const [crop, setCrop] = useState({ x: '0', y: '0', width: '0', height: '0' });
  const [maskDraft, setMaskDraft] = useState(EMPTY_MASK);
  const [masks, setMasks] = useState([]);
  const [acknowledged, setAcknowledged] = useState(false);
  const [sanitized, setSanitized] = useState(null);
  const [editorError, setEditorError] = useState('');
  const [notice, setNotice] = useState('');
  const [processing, setProcessing] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadMode, setUploadMode] = useState('');
  const [uploadError, setUploadError] = useState(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      generationRef.current += 1;
      uploadControllerRef.current?.abort();
      releaseObjectUrl(sourceUrlRef);
      releaseObjectUrl(sanitizedUrlRef);
    };
  }, []);

  const oriented = source?.image
    ? rotatedImageSize(source.width, source.height, rotation)
    : null;
  const parsedCrop = oriented
    ? parseOcrCrop(crop, oriented.width, oriented.height)
    : null;

  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas || !source?.image || !parsedCrop) return;
    try {
      drawOcrImageToCanvas(canvas, source.image, {
        rotation,
        crop: parsedCrop,
        masks,
      });
    } catch {
      /* Preview is best-effort; export reports its own failure. */
    }
  }, [masks, parsedCrop, rotation, source]);

  function discardSanitized() {
    releaseObjectUrl(sanitizedUrlRef);
    setSanitized(null);
  }

  function chooseFile(file) {
    if (processingRef.current || uploadBusyRef.current || !aliveRef.current) return;
    generationRef.current += 1;
    const generation = generationRef.current;
    uploadControllerRef.current?.abort();
    uploadControllerRef.current = null;
    releaseObjectUrl(sourceUrlRef);
    releaseObjectUrl(sanitizedUrlRef);
    setSource(null);
    setSanitized(null);
    setSelectedFile(null);
    setRotation(0);
    setCrop({ x: '0', y: '0', width: '0', height: '0' });
    setMasks([]);
    setMaskDraft(EMPTY_MASK);
    setAcknowledged(false);
    setEditorError('');
    setNotice('');
    setUploadError(null);
    const errorKey = getOcrImageFileError(file);
    if (errorKey === 'missing') return;
    if (errorKey) {
      setEditorError(t(`shipyardPrewarehouse.outboundOcr.upload.errors.${errorKey}`));
      return;
    }
    setSelectedFile(file);
    const url = URL.createObjectURL(file);
    sourceUrlRef.current = url;
    setSource({ url, image: null, width: 0, height: 0 });
    const image = new Image();
    image.onload = () => {
      if (!aliveRef.current || generationRef.current !== generation) return;
      const width = Number(image.naturalWidth) || Number(image.width);
      const height = Number(image.naturalHeight) || Number(image.height);
      if (!(width > 0) || !(height > 0)) {
        setEditorError(t('shipyardPrewarehouse.outboundOcr.upload.errors.loadFailed'));
        setSource({ url, image: null, width: 0, height: 0 });
        return;
      }
      setRotation(0);
      setCrop({
        x: '0',
        y: '0',
        width: String(width),
        height: String(height),
      });
      setSource({
        url,
        image,
        width: Math.floor(width),
        height: Math.floor(height),
      });
    };
    image.onerror = () => {
      if (!aliveRef.current || generationRef.current !== generation) return;
      setEditorError(t('shipyardPrewarehouse.outboundOcr.upload.errors.loadFailed'));
      setSource({ url, image: null, width: 0, height: 0 });
    };
    image.src = url;
  }

  function rotateSource() {
    if (!source?.image || processingRef.current || uploadBusyRef.current) return;
    const nextRotation = (rotation + 90) % 360;
    const nextSize = rotatedImageSize(source.width, source.height, nextRotation);
    discardSanitized();
    setRotation(nextRotation);
    setCrop({
      x: '0',
      y: '0',
      width: String(nextSize.width),
      height: String(nextSize.height),
    });
    setMasks([]);
    setMaskDraft(EMPTY_MASK);
    setAcknowledged(false);
    setEditorError('');
    setNotice('');
  }

  function updateCrop(field, value) {
    if (!source?.image || processingRef.current || uploadBusyRef.current) return;
    discardSanitized();
    setCrop((previous) => ({ ...previous, [field]: value }));
    setMasks([]);
    setMaskDraft(EMPTY_MASK);
    setAcknowledged(false);
    setEditorError('');
    setNotice('');
  }

  function addMask() {
    if (processingRef.current || uploadBusyRef.current) return;
    if (!parsedCrop) {
      setEditorError(t('shipyardPrewarehouse.outboundOcr.upload.cropInvalid'));
      return;
    }
    const candidate = {
      x: Number(maskDraft.x),
      y: Number(maskDraft.y),
      width: Number(maskDraft.width),
      height: Number(maskDraft.height),
    };
    if (!isValidOcrMask(candidate, parsedCrop.width, parsedCrop.height)) {
      setEditorError(t('shipyardPrewarehouse.outboundOcr.upload.maskInvalid'));
      return;
    }
    maskKeyRef.current += 1;
    setMasks((previous) => [...previous, { ...candidate, id: maskKeyRef.current }]);
    setMaskDraft(EMPTY_MASK);
    discardSanitized();
    setAcknowledged(false);
    setEditorError('');
    setNotice('');
  }

  function removeMask(id) {
    if (processingRef.current || uploadBusyRef.current) return;
    setMasks((previous) => previous.filter((mask) => mask.id !== id));
    discardSanitized();
    setAcknowledged(false);
    setEditorError('');
    setNotice('');
  }

  async function generateSanitized() {
    if (
      processingRef.current
      || uploadBusyRef.current
      || !source?.image
      || !acknowledged
      || !parsedCrop
    ) {
      if (!parsedCrop && source?.image) {
        setEditorError(t('shipyardPrewarehouse.outboundOcr.upload.cropInvalid'));
      }
      return;
    }
    processingRef.current = true;
    setProcessing(true);
    setEditorError('');
    setNotice('');
    const generation = generationRef.current;
    try {
      const result = await exportSanitizedOcrBlob(source.image, {
        rotation,
        crop: parsedCrop,
        masks,
      });
      if (!aliveRef.current || generationRef.current !== generation) return;
      releaseObjectUrl(sanitizedUrlRef);
      const url = URL.createObjectURL(result.blob);
      sanitizedUrlRef.current = url;
      setSanitized({
        blob: result.blob,
        url,
        width: result.width,
        height: result.height,
        size: result.blob.size,
        name: sanitizedOcrFileName(selectedFile?.name),
      });
      setNotice(t('shipyardPrewarehouse.outboundOcr.upload.generated', {
        size: formatFileSize(result.blob.size),
        width: result.width,
        height: result.height,
      }));
    } catch (error) {
      if (!aliveRef.current || generationRef.current !== generation) return;
      releaseObjectUrl(sanitizedUrlRef);
      setSanitized(null);
      setEditorError(t(
        error?.message === 'OUTPUT_TOO_LARGE'
          ? 'shipyardPrewarehouse.outboundOcr.upload.outputTooLarge'
          : 'shipyardPrewarehouse.outboundOcr.upload.generateFailed',
      ));
    } finally {
      if (generationRef.current === generation) {
        processingRef.current = false;
        if (aliveRef.current) setProcessing(false);
      }
    }
  }

  async function uploadSelected(mode) {
    if (uploadBusyRef.current || processingRef.current || !selectedFile) return;
    if (mode === 'ocr' && (!acknowledged || !sanitized || !source?.image)) return;
    uploadBusyRef.current = true;
    setUploadBusy(true);
    setUploadMode(mode);
    setUploadError(null);
    setNotice('');
    const generation = generationRef.current;
    const controller = new AbortController();
    uploadControllerRef.current = controller;
    const form = new FormData();
    form.append('warehouse_id', String(warehouseId));
    form.append('original_file', selectedFile, selectedFile.name || 'dispatch-original');
    if (mode === 'ocr') {
      form.append('ocr_file', sanitized.blob, sanitized.name);
    }
    try {
      const response = await api.postForm(OCR_BASE, form, { signal: controller.signal });
      if (
        !aliveRef.current
        || generationRef.current !== generation
        || uploadControllerRef.current !== controller
      ) return;
      if (!response.ok) {
        const failure = await readFailure(
          response,
          t('shipyardPrewarehouse.outboundOcr.upload.uploadFailed'),
        );
        if (
          !aliveRef.current
          || generationRef.current !== generation
          || uploadControllerRef.current !== controller
        ) return;
        setUploadError(failure);
        return;
      }
      const data = await readResponseJson(response);
      if (
        !aliveRef.current
        || generationRef.current !== generation
        || uploadControllerRef.current !== controller
      ) return;
      if (!isValidDraftDetail(data)) {
        setUploadError({
          message: t('shipyardPrewarehouse.outboundOcr.upload.invalidUploadResponse'),
          field: '',
          status: response.status,
        });
        return;
      }
      onUploaded(data);
    } catch {
      if (
        controller.signal.aborted
        || !aliveRef.current
        || generationRef.current !== generation
      ) return;
      setUploadError({
        message: t('shipyardPrewarehouse.outboundOcr.upload.uploadFailed'),
        field: '',
        status: 0,
      });
    } finally {
      if (uploadControllerRef.current === controller) {
        uploadControllerRef.current = null;
        uploadBusyRef.current = false;
        if (aliveRef.current) {
          setUploadBusy(false);
          setUploadMode('');
        }
      }
    }
  }

  function closeModal() {
    if (processingRef.current || uploadBusyRef.current) return;
    onClose();
  }

  const locked = processing || uploadBusy;
  const canGenerate = Boolean(
    source?.image
    && parsedCrop
    && acknowledged
    && !locked,
  );
  const canUploadSanitized = Boolean(
    selectedFile
    && source?.image
    && sanitized
    && acknowledged
    && !locked,
  );
  const editorDisabled = !source?.image || locked;
  const uploadModeLabel = uploadMode === 'ocr'
    ? 'shipyardPrewarehouse.outboundOcr.upload.uploading'
    : 'shipyardPrewarehouse.outboundOcr.upload.uploadingOriginalOnly';

  return (
    <Modal
      title={t('shipyardPrewarehouse.outboundOcr.upload.title')}
      onClose={closeModal}
      disableClose={locked}
      size="wide"
      footer={(
        <>
          <button
            type="button"
            className="btn"
            disabled={locked}
            onClick={closeModal}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn"
            data-testid="prewarehouse-outbound-ocr-original-only-upload"
            disabled={!selectedFile || locked}
            onClick={() => uploadSelected('original')}
          >
            {uploadMode === 'original'
              ? t(uploadModeLabel)
              : t('shipyardPrewarehouse.outboundOcr.upload.originalOnly')}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="prewarehouse-outbound-ocr-sanitized-upload"
            disabled={!canUploadSanitized}
            onClick={() => uploadSelected('ocr')}
          >
            {uploadMode === 'ocr'
              ? t(uploadModeLabel)
              : t('shipyardPrewarehouse.outboundOcr.upload.uploadSanitized')}
          </button>
        </>
      )}
    >
      <div data-testid="prewarehouse-outbound-ocr-upload-dialog">
        <p className="settings-note">
          {t('shipyardPrewarehouse.outboundOcr.upload.note')}
        </p>
        <div className="prewarehouse-ocr-file-row">
          <label htmlFor="prewarehouse-outbound-ocr-file">
            {t('shipyardPrewarehouse.outboundOcr.upload.chooseLabel')}
          </label>
          <input
            id="prewarehouse-outbound-ocr-file"
            type="file"
            accept="image/jpeg,image/png,image/webp"
            disabled={locked}
            onChange={(event) => {
              const file = event.target.files?.[0] || null;
              event.target.value = '';
              chooseFile(file);
            }}
          />
          <div
            className="prewarehouse-import-selected-file"
            data-testid="prewarehouse-outbound-ocr-selected-file"
          >
            {selectedFile
              ? t('shipyardPrewarehouse.outboundOcr.upload.selected', {
                name: selectedFile.name,
                size: formatFileSize(selectedFile.size),
              })
              : t('shipyardPrewarehouse.outboundOcr.upload.noFile')}
          </div>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundOcr.upload.originalOnlyHint')}
          </p>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundOcr.upload.uploadSanitizedHint')}
          </p>
        </div>

        {selectedFile && source && (
          <div className="prewarehouse-ocr-source-grid">
            <figure className="prewarehouse-ocr-figure">
              <figcaption>
                {t('shipyardPrewarehouse.outboundOcr.upload.sourceLabel')}
              </figcaption>
              <div className="prewarehouse-ocr-image-frame">
                <img
                  src={source.url}
                  alt={t('shipyardPrewarehouse.outboundOcr.upload.sourceLabel')}
                  data-testid="prewarehouse-outbound-ocr-source-image"
                />
              </div>
            </figure>
            <div className="prewarehouse-ocr-editor">
              <h4>{t('shipyardPrewarehouse.outboundOcr.upload.editorTitle')}</h4>
              <p className="settings-note">
                {t('shipyardPrewarehouse.outboundOcr.upload.editorNote')}
              </p>
              {source.image ? (
                <>
                  <div className="prewarehouse-ocr-toolbar">
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="prewarehouse-outbound-ocr-rotate"
                      disabled={editorDisabled}
                      onClick={rotateSource}
                    >
                      {t('shipyardPrewarehouse.outboundOcr.upload.rotate')}
                    </button>
                    <span className="settings-note">
                      {t('shipyardPrewarehouse.outboundOcr.upload.rotated', { rotation })}
                    </span>
                  </div>
                  <div className="prewarehouse-ocr-preview">
                    <canvas
                      ref={previewCanvasRef}
                      aria-label={t('shipyardPrewarehouse.outboundOcr.upload.editorPreview')}
                      data-testid="prewarehouse-outbound-ocr-preview-canvas"
                    />
                  </div>
                  <h5>{t('shipyardPrewarehouse.outboundOcr.upload.cropTitle')}</h5>
                  <p className="settings-note">
                    {t('shipyardPrewarehouse.outboundOcr.upload.cropClearsMasks')}
                  </p>
                  <div className="prewarehouse-ocr-number-grid">
                    {['x', 'y', 'width', 'height'].map((field) => (
                      <label key={field} htmlFor={`prewarehouse-outbound-ocr-crop-${field}`}>
                        <span>{t(`shipyardPrewarehouse.outboundOcr.upload.cropFields.${field}`)}</span>
                        <input
                          id={`prewarehouse-outbound-ocr-crop-${field}`}
                          className="form-input"
                          type="number"
                          min="0"
                          step="1"
                          value={crop[field]}
                          disabled={editorDisabled}
                          onChange={(event) => updateCrop(field, event.target.value)}
                        />
                      </label>
                    ))}
                  </div>
                  {!parsedCrop && (
                    <p className="prewarehouse-ocr-inline-error" role="alert">
                      {t('shipyardPrewarehouse.outboundOcr.upload.cropInvalid')}
                    </p>
                  )}
                  <h5>{t('shipyardPrewarehouse.outboundOcr.upload.maskTitle')}</h5>
                  <div className="prewarehouse-ocr-number-grid">
                    {['x', 'y', 'width', 'height'].map((field) => (
                      <label key={field} htmlFor={`prewarehouse-outbound-ocr-mask-${field}`}>
                        <span>{t(`shipyardPrewarehouse.outboundOcr.upload.maskFields.${field}`)}</span>
                        <input
                          id={`prewarehouse-outbound-ocr-mask-${field}`}
                          className="form-input"
                          type="number"
                          min="0"
                          step="1"
                          value={maskDraft[field]}
                          disabled={editorDisabled}
                          onChange={(event) => {
                            setMaskDraft((previous) => ({
                              ...previous,
                              [field]: event.target.value,
                            }));
                            setEditorError('');
                          }}
                        />
                      </label>
                    ))}
                  </div>
                  <div className="prewarehouse-ocr-toolbar">
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-testid="prewarehouse-outbound-ocr-add-mask"
                      disabled={editorDisabled}
                      onClick={addMask}
                    >
                      {t('shipyardPrewarehouse.outboundOcr.upload.addMask')}
                    </button>
                    <span className="settings-note" data-testid="prewarehouse-outbound-ocr-mask-list">
                      {masks.length === 0
                        ? t('shipyardPrewarehouse.outboundOcr.upload.maskEmpty')
                        : t('shipyardPrewarehouse.outboundOcr.upload.maskList', { count: masks.length })}
                    </span>
                  </div>
                  {masks.length > 0 && (
                    <ul className="prewarehouse-ocr-mask-list">
                      {masks.map((mask, index) => (
                        <li key={mask.id}>
                          <span>
                            {`${mask.x}, ${mask.y} · ${mask.width} × ${mask.height}`}
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={editorDisabled}
                            aria-label={t('shipyardPrewarehouse.outboundOcr.upload.removeMask', {
                              index: index + 1,
                            })}
                            onClick={() => removeMask(mask.id)}
                          >
                            {t('shipyardPrewarehouse.outboundOcr.upload.removeMaskShort')}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <label className="prewarehouse-ocr-checkbox" htmlFor="prewarehouse-outbound-ocr-ack">
                    <input
                      id="prewarehouse-outbound-ocr-ack"
                      type="checkbox"
                      checked={acknowledged}
                      disabled={editorDisabled}
                      onChange={(event) => setAcknowledged(event.target.checked)}
                    />
                    <span>{t('shipyardPrewarehouse.outboundOcr.upload.privacyAck')}</span>
                  </label>
                  <div className="prewarehouse-ocr-toolbar">
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="prewarehouse-outbound-ocr-generate"
                      disabled={!canGenerate}
                      onClick={generateSanitized}
                    >
                      {processing
                        ? t('shipyardPrewarehouse.outboundOcr.upload.generating')
                        : t(
                          sanitized
                            ? 'shipyardPrewarehouse.outboundOcr.upload.regenerate'
                            : 'shipyardPrewarehouse.outboundOcr.upload.generate',
                        )}
                    </button>
                  </div>
                  {sanitized && (
                    <figure className="prewarehouse-ocr-figure">
                      <figcaption>
                        {t('shipyardPrewarehouse.outboundOcr.upload.sanitizedLabel')}
                      </figcaption>
                      <div className="prewarehouse-ocr-image-frame">
                        <img
                          src={sanitized.url}
                          alt={t('shipyardPrewarehouse.outboundOcr.upload.sanitizedLabel')}
                          data-testid="prewarehouse-outbound-ocr-sanitized-preview"
                        />
                      </div>
                    </figure>
                  )}
                </>
              ) : (
                <p className="settings-note" role="status">
                  {t('shipyardPrewarehouse.outboundOcr.upload.loading')}
                </p>
              )}
              {notice && (
                <div
                  className="shipyard-notice shipyard-notice-success"
                  role="status"
                  data-testid="prewarehouse-outbound-ocr-upload-notice"
                >
                  {notice}
                </div>
              )}
            </div>
          </div>
        )}

        {editorError && (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="prewarehouse-outbound-ocr-editor-error"
          >
            {editorError}
          </div>
        )}
        {uploadError && (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="prewarehouse-outbound-ocr-upload-error"
          >
            <span>{uploadError.message}</span>
            {uploadError.field && (
              <span className="prewarehouse-outbound-error-field">
                {t('shipyardPrewarehouse.outboundOcr.failure.field', {
                  field: uploadError.field,
                })}
              </span>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

function OcrFieldLabel({ label, children, htmlFor, invalid = false }) {
  const content = (
    <>
      <span>{label}</span>
      {children}
    </>
  );
  if (htmlFor) {
    return (
      <label htmlFor={htmlFor} data-invalid={invalid ? 'true' : undefined}>
        {content}
      </label>
    );
  }
  return (
    <div>
      <span className="detail-label">{label}</span>
      <span>{children}</span>
    </div>
  );
}

export default function ShipyardPrewarehouseOutboundOcrWorkbench({
  warehouseId,
  canWrite,
  onClose,
  onConfirmed,
  onOpenOrder,
}) {
  const { t, i18n } = useTranslation();
  const aliveRef = useRef(true);
  const historyControllerRef = useRef(null);
  const detailControllerRef = useRef(null);
  const actionControllerRef = useRef(null);
  const detailGenerationRef = useRef(0);
  const busyRef = useRef(null);
  const rowKeyRef = useRef(0);

  const [historyStatus, setHistoryStatus] = useState('');
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyTick, setHistoryTick] = useState(0);
  const [historyState, setHistoryState] = useState({
    drafts: [],
    total: 0,
    loading: true,
    error: '',
  });
  const [detailState, setDetailState] = useState(null);
  const [form, setForm] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [busyKind, setBusyKind] = useState(null);
  const [notice, setNotice] = useState('');
  const [saveError, setSaveError] = useState(null);
  const [recognizeError, setRecognizeError] = useState(null);
  const [confirmTarget, setConfirmTarget] = useState(null);
  const [confirmError, setConfirmError] = useState(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [previewKind, setPreviewKind] = useState('');

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      historyControllerRef.current?.abort();
      detailControllerRef.current?.abort();
      actionControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    historyControllerRef.current?.abort();
    historyControllerRef.current = controller;
    const params = new URLSearchParams({
      warehouse_id: String(warehouseId),
      limit: String(HISTORY_PAGE_SIZE),
      offset: String(historyOffset),
    });
    if (historyStatus) params.set('status', historyStatus);
    Promise.resolve().then(async () => {
      if (!aliveRef.current || controller.signal.aborted) return;
      setHistoryState((previous) => ({ ...previous, loading: true, error: '' }));
      try {
        const response = await api.get(`${OCR_BASE}?${params.toString()}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!aliveRef.current || controller.signal.aborted) return;
        if (!response.ok) {
          setHistoryState((previous) => ({
            ...previous,
            loading: false,
            error: t('shipyardPrewarehouse.outboundOcr.history.loadError'),
          }));
          return;
        }
        const data = await readResponseJson(response);
        if (!aliveRef.current || controller.signal.aborted) return;
        const drafts = Array.isArray(data?.drafts) ? data.drafts : [];
        const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : 0;
        if (drafts.length === 0 && total > 0 && historyOffset > 0) {
          setHistoryOffset(
            Math.max(0, (Math.ceil(total / HISTORY_PAGE_SIZE) - 1) * HISTORY_PAGE_SIZE),
          );
          return;
        }
        setHistoryState({
          drafts,
          total,
          loading: false,
          error: '',
        });
      } catch {
        if (!aliveRef.current || controller.signal.aborted) return;
        setHistoryState((previous) => ({
          ...previous,
          loading: false,
          error: t('shipyardPrewarehouse.outboundOcr.history.loadError'),
        }));
      }
    });
    return () => {
      controller.abort();
      if (historyControllerRef.current === controller) historyControllerRef.current = null;
    };
  }, [historyOffset, historyStatus, historyTick, t, warehouseId]);

  const server = detailState?.data || null;
  const isDraft = server?.status === 'DRAFT';
  const editable = Boolean(canWrite && server && isDraft);
  const isBusy = busyKind !== null;

  function beginBusy(kind) {
    if (busyRef.current || !aliveRef.current) return false;
    busyRef.current = kind;
    setBusyKind(kind);
    return true;
  }

  function finishBusy(kind, controller) {
    if (actionControllerRef.current === controller) {
      actionControllerRef.current = null;
      busyRef.current = null;
      if (aliveRef.current) setBusyKind(null);
    } else if (busyRef.current === kind) {
      busyRef.current = null;
      if (aliveRef.current) setBusyKind(null);
    }
  }

  function applyServerDetail(data, { keepRecognizeError = false } = {}) {
    setDetailState({
      draftId: data.draft_id,
      loading: false,
      error: '',
      data,
    });
    setForm(formFromDetail(data));
    setDirty(false);
    setSaveError(null);
    setConfirmTarget(null);
    setConfirmError(null);
    if (!keepRecognizeError) setRecognizeError(null);
  }

  async function openDraft(draftId) {
    if (!draftId || busyRef.current || !aliveRef.current) return;
    detailGenerationRef.current += 1;
    const generation = detailGenerationRef.current;
    detailControllerRef.current?.abort();
    const controller = new AbortController();
    detailControllerRef.current = controller;
    setDetailState({ draftId, loading: true, error: '', data: null });
    setForm(null);
    setDirty(false);
    setNotice('');
    setSaveError(null);
    setRecognizeError(null);
    setConfirmTarget(null);
    setConfirmError(null);
    setPreviewKind('');
    try {
      const response = await api.get(`${OCR_BASE}/${encodeURIComponent(draftId)}`, {
        signal: controller.signal,
        cache: 'no-store',
      });
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || controller.signal.aborted
      ) return;
      if (!response.ok) {
        setDetailState({
          draftId,
          loading: false,
          error: t('shipyardPrewarehouse.outboundOcr.detail.loadError'),
          data: null,
        });
        return;
      }
      const data = await readResponseJson(response);
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || controller.signal.aborted
      ) return;
      if (!isValidDraftDetail(data, draftId)) {
        setDetailState({
          draftId,
          loading: false,
          error: t('shipyardPrewarehouse.outboundOcr.detail.invalidResponse'),
          data: null,
        });
        return;
      }
      applyServerDetail(data);
    } catch {
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || controller.signal.aborted
      ) return;
      setDetailState({
        draftId,
        loading: false,
        error: t('shipyardPrewarehouse.outboundOcr.detail.loadError'),
        data: null,
      });
    } finally {
      if (detailControllerRef.current === controller) detailControllerRef.current = null;
    }
  }

  function clearDetail() {
    if (busyRef.current) return;
    detailGenerationRef.current += 1;
    detailControllerRef.current?.abort();
    detailControllerRef.current = null;
    setDetailState(null);
    setForm(null);
    setDirty(false);
    setNotice('');
    setSaveError(null);
    setRecognizeError(null);
    setConfirmTarget(null);
    setConfirmError(null);
    setPreviewKind('');
  }

  function updateHeader(field, value) {
    if (!editable || busyRef.current) return;
    setForm((previous) => (previous ? { ...previous, [field]: value } : previous));
    setDirty(true);
    setSaveError(null);
    setNotice('');
  }

  function updateRow(key, field, value) {
    if (!editable || busyRef.current) return;
    setForm((previous) => (previous
      ? {
        ...previous,
        rows: previous.rows.map((row) => (
          row.key === key ? { ...row, [field]: value } : row
        )),
      }
      : previous));
    setDirty(true);
    setSaveError(null);
    setNotice('');
  }

  function addRow() {
    if (!editable || busyRef.current) return;
    rowKeyRef.current += 1;
    const key = `local-${rowKeyRef.current}`;
    setForm((previous) => (previous
      ? { ...previous, rows: [...previous.rows, blankDraftRow(key)] }
      : previous));
    setDirty(true);
    setSaveError(null);
    setNotice('');
  }

  function removeRow(key) {
    if (!editable || busyRef.current) return;
    setForm((previous) => (previous
      ? { ...previous, rows: previous.rows.filter((row) => row.key !== key) }
      : previous));
    setDirty(true);
    setSaveError(null);
    setNotice('');
  }

  async function saveDraft() {
    if (!editable || !form || !server?.draft_id) return;
    if (!beginBusy('save')) return;
    const targetId = server.draft_id;
    const generation = detailGenerationRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;
    setSaveError(null);
    setNotice('');
    try {
      const response = await api.put(
        `${OCR_BASE}/${encodeURIComponent(targetId)}`,
        payloadFromForm(form),
        { signal: controller.signal },
      );
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      if (!response.ok) {
        const failure = await readFailure(
          response,
          t('shipyardPrewarehouse.outboundOcr.detail.saveFailed'),
        );
        if (
          !aliveRef.current
          || detailGenerationRef.current !== generation
          || actionControllerRef.current !== controller
        ) return;
        setSaveError(failure);
        return;
      }
      const data = await readResponseJson(response);
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      if (!isValidDraftDetail(data, targetId)) {
        setSaveError({
          message: t('shipyardPrewarehouse.outboundOcr.detail.invalidResponse'),
          field: '',
        });
        return;
      }
      applyServerDetail(data);
      setNotice(t('shipyardPrewarehouse.outboundOcr.detail.saved'));
      setHistoryTick((value) => value + 1);
    } catch {
      if (
        controller.signal.aborted
        || !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      setSaveError({
        message: t('shipyardPrewarehouse.outboundOcr.detail.networkSaveFailed'),
        field: '',
      });
    } finally {
      finishBusy('save', controller);
    }
  }

  async function recognizeDraft() {
    if (
      !editable
      || !server?.draft_id
      || !hasOcrCopy(server)
      || isRecognizedDetail(server)
      || hasSavedManualReview(server)
      || isReviewLockedError(recognizeError)
      || dirty
    ) return;
    if (!beginBusy('recognize')) return;
    const targetId = server.draft_id;
    const generation = detailGenerationRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;
    setRecognizeError(null);
    setSaveError(null);
    setNotice('');
    try {
      const response = await api.post(
        `${OCR_BASE}/${encodeURIComponent(targetId)}/recognize`,
        null,
        { signal: controller.signal },
      );
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      if (!response.ok) {
        const failure = await readFailure(
          response,
          t('shipyardPrewarehouse.outboundOcr.detail.recognizeFailed'),
        );
        if (
          !aliveRef.current
          || detailGenerationRef.current !== generation
          || actionControllerRef.current !== controller
        ) return;
        setRecognizeError(failure);
        try {
          const latest = await api.get(
            `${OCR_BASE}/${encodeURIComponent(targetId)}`,
            { signal: controller.signal, cache: 'no-store' },
          );
          if (
            !aliveRef.current
            || detailGenerationRef.current !== generation
            || actionControllerRef.current !== controller
          ) return;
          if (latest.ok) {
            const latestData = await readResponseJson(latest);
            if (
              !aliveRef.current
              || detailGenerationRef.current !== generation
              || actionControllerRef.current !== controller
            ) return;
            if (isValidDraftDetail(latestData, targetId)) {
              const latestRecognized = isRecognizedDetail(latestData);
              applyServerDetail(latestData, { keepRecognizeError: !latestRecognized });
              if (latestRecognized) {
                setNotice(t('shipyardPrewarehouse.outboundOcr.detail.recognized'));
              }
              setHistoryTick((value) => value + 1);
            }
          }
        } catch {
          /* Keep the original failure and the current editable draft. */
        }
        return;
      }
      const data = await readResponseJson(response);
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      if (!isValidDraftDetail(data, targetId)) {
        setRecognizeError({
          message: t('shipyardPrewarehouse.outboundOcr.detail.invalidResponse'),
          field: '',
        });
        return;
      }
      applyServerDetail(data);
      setNotice(t('shipyardPrewarehouse.outboundOcr.detail.recognized'));
      setHistoryTick((value) => value + 1);
    } catch {
      if (
        controller.signal.aborted
        || !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      setRecognizeError({
        message: t('shipyardPrewarehouse.outboundOcr.detail.networkRecognizeFailed'),
        field: '',
      });
    } finally {
      finishBusy('recognize', controller);
    }
  }

  function isCurrentConfirmable(detail) {
    return Boolean(
      canWrite
      && detail
      && detail === server
      && detailState?.draftId
      && detail.draft_id === detailState.draftId
      && detail.status === 'DRAFT'
      && detail.can_confirm === true
      && Number(detail.error_count) === 0
      && Array.isArray(detail.rows)
      && detail.rows.length > 0
      && form
      && !dirty
      && !busyRef.current,
    );
  }

  function openConfirm() {
    if (!isCurrentConfirmable(server)) return;
    setConfirmError(null);
    setConfirmTarget({
      draftId: server.draft_id,
      sourceDocumentNo: server.source_document_no,
      rowCount: Number.isFinite(Number(server.row_count))
        ? Number(server.row_count)
        : server.rows.length,
    });
  }

  function closeConfirm() {
    if (busyRef.current) return;
    setConfirmTarget(null);
    setConfirmError(null);
  }

  async function submitConfirm() {
    if (!confirmTarget || busyRef.current || !server || dirty) return;
    const target = confirmTarget;
    if (
      server.draft_id !== target.draftId
      || !isCurrentConfirmable(server)
      || !form
    ) return;
    if (!beginBusy('confirm')) return;
    const generation = detailGenerationRef.current;
    const controller = new AbortController();
    actionControllerRef.current = controller;
    setConfirmError(null);
    setNotice('');
    try {
      const response = await api.post(
        `${OCR_BASE}/${encodeURIComponent(target.draftId)}/confirm`,
        null,
        { signal: controller.signal },
      );
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      if (!response.ok) {
        const failure = await readFailure(
          response,
          t('shipyardPrewarehouse.outboundOcr.confirm.failed'),
        );
        if (
          !aliveRef.current
          || detailGenerationRef.current !== generation
          || actionControllerRef.current !== controller
        ) return;
        setConfirmError(failure);
        return;
      }
      const data = await readResponseJson(response);
      if (
        !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      const confirmedDraft = data?.draft;
      const createdOrderId = typeof confirmedDraft?.created_order_id === 'string'
        ? confirmedDraft.created_order_id
        : '';
      const orderMatches = Boolean(
        data?.order
        && typeof data.order === 'object'
        && data.order.order_id
        && data.order.order_id === createdOrderId,
      );
      if (
        !isValidDraftDetail(confirmedDraft, target.draftId)
        || confirmedDraft.status !== 'CONFIRMED'
        || !createdOrderId
        || !orderMatches
      ) {
        setConfirmError({
          message: t('shipyardPrewarehouse.outboundOcr.confirm.invalidResponse'),
          field: '',
          status: response.status,
        });
        return;
      }
      applyServerDetail(confirmedDraft);
      setConfirmTarget(null);
      setConfirmError(null);
      setNotice(t(
        response.status === 201
          ? 'shipyardPrewarehouse.outboundOcr.confirm.successCreated'
          : 'shipyardPrewarehouse.outboundOcr.confirm.successExisting',
        { orderId: createdOrderId },
      ));
      setHistoryTick((value) => value + 1);
      if (typeof onConfirmed === 'function') onConfirmed(createdOrderId);
    } catch {
      if (
        controller.signal.aborted
        || !aliveRef.current
        || detailGenerationRef.current !== generation
        || actionControllerRef.current !== controller
      ) return;
      setConfirmError({
        message: t('shipyardPrewarehouse.outboundOcr.confirm.networkFailed'),
        field: '',
        status: 0,
      });
    } finally {
      finishBusy('confirm', controller);
    }
  }

  function openCreate() {
    if (!canWrite || busyRef.current) return;
    setCreateOpen(true);
  }

  function handleUploaded(data) {
    setCreateOpen(false);
    setNotice(t('shipyardPrewarehouse.outboundOcr.upload.success'));
    setDetailGenerationRefCurrent(data);
    setHistoryTick((value) => value + 1);
  }

  function setDetailGenerationRefCurrent(data) {
    detailGenerationRef.current += 1;
    detailControllerRef.current?.abort();
    detailControllerRef.current = null;
    setSaveError(null);
    setRecognizeError(null);
    setConfirmTarget(null);
    setConfirmError(null);
    setPreviewKind('');
    applyServerDetail(data);
  }

  const historyPage = Math.floor(historyOffset / HISTORY_PAGE_SIZE) + 1;
  const historyPages = Math.max(1, Math.ceil(historyState.total / HISTORY_PAGE_SIZE));
  const historyEmpty = historyState.loading
    ? t('shipyardPrewarehouse.outboundOcr.history.loading')
    : (historyStatus
      ? t('shipyardPrewarehouse.outboundOcr.history.emptyFiltered')
      : t('shipyardPrewarehouse.outboundOcr.history.empty'));

  const historyColumns = [
    {
      key: 'status',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.status'),
      render: (row) => (
        <span className={`prewarehouse-outbound-status ${draftStatusClass(row.status)}`}>
          {draftStatusText(row.status, t)}
        </span>
      ),
    },
    {
      key: 'ocr_status',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.ocrStatus'),
      render: (row) => (
        <span
          className={`prewarehouse-ocr-badge is-${String(row.ocr_status || 'unknown').toLowerCase()}`}
        >
          {ocrStatusText(row.ocr_status, t)}
        </span>
      ),
    },
    {
      key: 'draft_id',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.draftId'),
      render: (row) => <span className="mono">{textOrDash(row.draft_id, t)}</span>,
    },
    {
      key: 'source_document_no',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.sourceDocumentNo'),
      render: (row) => textOrDash(row.source_document_no, t),
    },
    {
      key: 'counts',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.counts'),
      render: (row) => t('shipyardPrewarehouse.outboundOcr.history.counts', {
        rows: textOrDash(row.row_count, t),
        errors: textOrDash(row.error_count, t),
      }),
    },
    {
      key: 'uploaded_at',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.uploadedByAt'),
      render: (row) => (
        <span className="prewarehouse-outbound-created">
          <span>{textOrDash(row.uploaded_by, t)}</span>
          <span>{formatDateTime(row.uploaded_at)}</span>
        </span>
      ),
    },
    {
      key: 'created_order_id',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.createdOrderId'),
      render: (row) => (
        row.created_order_id
          ? (
            <span className="prewarehouse-import-order-cell">
              <span className="mono">{row.created_order_id}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onOpenOrder?.(row.created_order_id)}
              >
                {t('shipyardPrewarehouse.outboundOcr.history.openOrder')}
              </button>
            </span>
          )
          : textOrDash(null, t)
      ),
    },
    {
      key: 'actions',
      label: t('shipyardPrewarehouse.outboundOcr.history.columns.actions'),
      render: (row) => (
        <button
          type="button"
          className="btn btn-sm"
          disabled={isBusy}
          onClick={() => openDraft(row.draft_id)}
        >
          {t('shipyardPrewarehouse.outboundOcr.history.openDraft')}
        </button>
      ),
    },
  ];

  const draftErrors = Array.isArray(server?.draft_errors) ? server.draft_errors : [];
  const hasResolvedCopy = hasOcrCopy(server);
  const recognized = isRecognizedDetail(server);
  const displayOcrStatus = recognized ? 'OCR_DONE' : (server?.ocr_status || '');
  const reviewLocked = Boolean(
    isDraft && (hasSavedManualReview(server) || isReviewLockedError(recognizeError)),
  );
  const recognizeFailure = recognized ? '' : ocrFailureMessage(server, recognizeError);
  const showRecognizeButton = Boolean(
    editable
    && server
    && hasResolvedCopy
    && !recognized
    && !reviewLocked,
  );
  const reviewLockedMessage = reviewLockedHint(i18n?.resolvedLanguage || i18n?.language);
  const canConfirm = Boolean(
    editable
    && server
    && server.can_confirm === true
    && Number(server.error_count) === 0
    && Array.isArray(server.rows)
    && server.rows.length > 0
    && !dirty
    && !isBusy,
  );

  return (
    <section
      className="settings-section prewarehouse-ocr-panel"
      data-testid="prewarehouse-outbound-ocr"
      aria-labelledby="prewarehouse-outbound-ocr-title"
    >
      <div className="shipyard-section-heading">
        <div>
          <h3 id="prewarehouse-outbound-ocr-title">
            {t('shipyardPrewarehouse.outboundOcr.title')}
          </h3>
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundOcr.note')}
          </p>
        </div>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          {t('shipyardPrewarehouse.outboundOcr.close')}
        </button>
      </div>

      {canWrite ? (
        <div className="prewarehouse-ocr-new-row">
          <p className="settings-note">
            {t('shipyardPrewarehouse.outboundOcr.upload.note')}
          </p>
          <button
            type="button"
            className="btn btn-primary"
            data-testid="prewarehouse-outbound-ocr-new"
            disabled={isBusy}
            onClick={openCreate}
          >
            {t('shipyardPrewarehouse.outboundOcr.newButton')}
          </button>
        </div>
      ) : (
        <p
          className="settings-note"
          data-testid="prewarehouse-outbound-ocr-readonly"
        >
          {t('shipyardPrewarehouse.outboundOcr.readOnly')}
        </p>
      )}

      {notice && (
        <div
          className="shipyard-notice shipyard-notice-success"
          role="status"
          data-testid="prewarehouse-outbound-ocr-notice"
        >
          <span>{notice}</span>
        </div>
      )}

      {detailState && (
        <section
          className="prewarehouse-ocr-detail"
          data-testid="prewarehouse-outbound-ocr-detail"
        >
          <div className="prewarehouse-ocr-detail-head">
            <h4>{t('shipyardPrewarehouse.outboundOcr.detail.title')}</h4>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isBusy}
              onClick={clearDetail}
            >
              {t('common.close')}
            </button>
          </div>
          {detailState.loading && (
            <div className="prewarehouse-empty" role="status">
              {t('shipyardPrewarehouse.outboundOcr.detail.loading')}
            </div>
          )}
          {detailState.error && (
            <div className="prewarehouse-empty prewarehouse-detail-error" role="alert">
              <span>{detailState.error}</span>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => openDraft(detailState.draftId)}
              >
                {t('common.retry')}
              </button>
            </div>
          )}
          {server && (
            <>
              <div className="prewarehouse-ocr-detail-meta" data-testid="prewarehouse-outbound-ocr-meta">
                <span className="mono" data-testid="prewarehouse-outbound-ocr-active-id">
                  {server.draft_id}
                </span>
                <span className={`prewarehouse-outbound-status ${draftStatusClass(server.status)}`}>
                  {draftStatusText(server.status, t)}
                </span>
                <span
                  className={`prewarehouse-ocr-badge is-${String(displayOcrStatus || 'unknown').toLowerCase()}`}
                  data-testid="prewarehouse-outbound-ocr-status-badge"
                >
                  {ocrStatusText(displayOcrStatus, t)}
                </span>
                <span>{t('shipyardPrewarehouse.outboundOcr.detail.counts', {
                  rows: textOrDash(server.row_count, t),
                  errors: textOrDash(server.error_count, t),
                })}</span>
                <span>
                  {t('shipyardPrewarehouse.outboundOcr.detail.fields.canConfirm')}
                  {'：'}
                  {server.can_confirm === true
                    ? t('shipyardPrewarehouse.outboundOcr.detail.yes')
                    : t('shipyardPrewarehouse.outboundOcr.detail.no')}
                </span>
              </div>

              <div className="prewarehouse-ocr-image-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid="prewarehouse-outbound-ocr-view-original"
                  onClick={() => setPreviewKind('original')}
                >
                  {t('shipyardPrewarehouse.outboundOcr.detail.viewOriginal')}
                </button>
                {hasResolvedCopy && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="prewarehouse-outbound-ocr-view-ocr"
                    onClick={() => setPreviewKind('ocr')}
                  >
                    {t('shipyardPrewarehouse.outboundOcr.detail.viewOcrFile')}
                  </button>
                )}
                {server.status === 'CONFIRMED' && server.created_order_id && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    data-testid="prewarehouse-outbound-ocr-open-order"
                    onClick={() => onOpenOrder?.(server.created_order_id)}
                  >
                    {t('shipyardPrewarehouse.outboundOcr.detail.openOrder')}
                  </button>
                )}
              </div>

              <div
                className="prewarehouse-ocr-status-box"
                data-testid="prewarehouse-outbound-ocr-state"
                data-ocr-status={displayOcrStatus}
                data-ocr-review-locked={reviewLocked ? 'true' : 'false'}
              >
                {recognized ? (
                  <p>{t('shipyardPrewarehouse.outboundOcr.detail.state.ocrDone')}</p>
                ) : reviewLocked ? (
                  <p
                    className="prewarehouse-ocr-inline-note"
                    data-testid="prewarehouse-outbound-ocr-review-lock"
                  >
                    {reviewLockedMessage}
                  </p>
                ) : server.ocr_status === 'UNAVAILABLE' || server.ocr_status === 'FAILED' ? (
                  <p>
                    {t(`shipyardPrewarehouse.outboundOcr.detail.state.${server.ocr_status === 'UNAVAILABLE' ? 'unavailable' : 'failed'}`)}
                  </p>
                ) : hasResolvedCopy ? (
                  <p>{t('shipyardPrewarehouse.outboundOcr.detail.state.notRunWithCopy')}</p>
                ) : (
                  <p data-testid="prewarehouse-outbound-ocr-manual">
                    {t('shipyardPrewarehouse.outboundOcr.detail.state.notRunManual')}
                  </p>
                )}
                {reviewLocked && recognized && (
                  <p
                    className="prewarehouse-ocr-inline-note"
                    data-testid="prewarehouse-outbound-ocr-review-lock"
                  >
                    {reviewLockedMessage}
                  </p>
                )}
                {!recognized && recognizeFailure && (
                  <p
                    className="prewarehouse-ocr-backend-reason"
                    role="alert"
                    data-testid="prewarehouse-outbound-ocr-recognize-error"
                  >
                    {recognizeFailure}
                  </p>
                )}
                {!recognized
                  && !reviewLocked
                  && (server.ocr_status === 'UNAVAILABLE' || server.ocr_status === 'FAILED')
                  && recognizeFailure && (
                    <p className="prewarehouse-ocr-retry-note">
                      {t('shipyardPrewarehouse.outboundOcr.detail.state.retryHint')}
                    </p>
                  )}
                {showRecognizeButton && (
                  <div className="prewarehouse-ocr-recognize-row">
                    {dirty && (
                      <p className="prewarehouse-ocr-inline-note">
                        {t('shipyardPrewarehouse.outboundOcr.detail.state.dirtyBlocked')}
                      </p>
                    )}
                    {!dirty && (
                      <p className="settings-note">
                        {t('shipyardPrewarehouse.outboundOcr.detail.state.willReplace')}
                      </p>
                    )}
                    <button
                      type="button"
                      className="btn btn-primary"
                      data-testid="prewarehouse-outbound-ocr-recognize"
                      disabled={isBusy || dirty}
                      onClick={recognizeDraft}
                    >
                      {busyKind === 'recognize'
                        ? t('shipyardPrewarehouse.outboundOcr.detail.state.recognizing')
                        : t(
                            server.ocr_status === 'UNAVAILABLE' || server.ocr_status === 'FAILED'
                              ? 'shipyardPrewarehouse.outboundOcr.detail.state.retry'
                              : 'shipyardPrewarehouse.outboundOcr.detail.state.recognize',
                        )}
                    </button>
                  </div>
                )}
              </div>

              {server.status === 'CONFIRMED' && (
                <p className="settings-note" data-testid="prewarehouse-outbound-ocr-readonly-detail">
                  {t('shipyardPrewarehouse.outboundOcr.detail.readOnly')}
                </p>
              )}
              {!canWrite && server.status === 'DRAFT' && (
                <p className="settings-note">
                  {t('shipyardPrewarehouse.outboundOcr.readOnly')}
                </p>
              )}
              {editable && dirty && (
                <p
                  className="shipyard-notice shipyard-notice-warning"
                  role="status"
                  data-testid="prewarehouse-outbound-ocr-dirty"
                >
                  {t('shipyardPrewarehouse.outboundOcr.detail.dirty')}
                </p>
              )}

              <OcrErrorList
                errors={draftErrors}
                title={t('shipyardPrewarehouse.outboundOcr.detail.errors.draftTitle', {
                  count: draftErrors.length,
                })}
                testId="prewarehouse-outbound-ocr-draft-errors"
                t={t}
              />
              {saveError && (
                <div
                  className="shipyard-notice shipyard-notice-error"
                  role="alert"
                  data-testid="prewarehouse-outbound-ocr-save-error"
                >
                  <span>{saveError.message}</span>
                  {saveError.field && (
                    <span className="prewarehouse-outbound-error-field">
                      {t('shipyardPrewarehouse.outboundOcr.failure.field', {
                        field: saveError.field,
                      })}
                    </span>
                  )}
                </div>
              )}

              {form && (
                <>
                  <div className="prewarehouse-ocr-header-fields">
                    <h5>{t('shipyardPrewarehouse.outboundOcr.detail.headers.title')}</h5>
                    <p className="settings-note">
                      {t('shipyardPrewarehouse.outboundOcr.detail.headers.note')}
                    </p>
                    <div className="prewarehouse-ocr-number-grid is-two">
                      <OcrFieldLabel
                        label={t('shipyardPrewarehouse.outboundOcr.detail.fields.sourceDocumentNo')}
                        htmlFor={editable ? 'prewarehouse-outbound-ocr-source-document' : undefined}
                      >
                        {editable ? (
                          <input
                            id="prewarehouse-outbound-ocr-source-document"
                            className="form-input"
                            value={form.source_document_no}
                            disabled={isBusy}
                            onChange={(event) => updateHeader('source_document_no', event.target.value)}
                          />
                        ) : (
                          <span>{textOrDash(server.source_document_no, t)}</span>
                        )}
                      </OcrFieldLabel>
                      <OcrFieldLabel
                        label={t('shipyardPrewarehouse.outboundOcr.detail.fields.sourceDateRaw')}
                        htmlFor={editable ? 'prewarehouse-outbound-ocr-source-date' : undefined}
                      >
                        {editable ? (
                          <input
                            id="prewarehouse-outbound-ocr-source-date"
                            className="form-input"
                            value={form.source_date_raw}
                            disabled={isBusy}
                            onChange={(event) => updateHeader('source_date_raw', event.target.value)}
                          />
                        ) : (
                          <span>{textOrDash(server.source_date_raw, t)}</span>
                        )}
                      </OcrFieldLabel>
                    </div>
                  </div>

                  <div className="prewarehouse-ocr-rows">
                    <h5>
                      {t('shipyardPrewarehouse.outboundOcr.detail.rows.listTitle', {
                        count: form.rows.length,
                      })}
                    </h5>
                    {editable && (
                      <p className="settings-note">
                        {t('shipyardPrewarehouse.outboundOcr.detail.errors.stale')}
                      </p>
                    )}
                    {form.rows.length === 0 && (
                      <p className="prewarehouse-muted">
                        {t('shipyardPrewarehouse.outboundOcr.detail.rows.empty')}
                      </p>
                    )}
                    {form.rows.map((row, index) => {
                      const rowNo = row.row_no ?? index + 1;
                      const rowErrors = Array.isArray(row.errors) ? row.errors : [];
                      const rowInvalid = rowErrors.length > 0;
                      return (
                        <fieldset
                          key={row.key}
                          className={`prewarehouse-ocr-row${rowInvalid ? ' is-invalid' : ''}`}
                          data-testid="prewarehouse-outbound-ocr-row"
                          data-row-no={row.row_no ?? ''}
                          aria-invalid={rowInvalid ? 'true' : undefined}
                        >
                          <legend className="prewarehouse-ocr-row-head">
                            <span>
                              {t('shipyardPrewarehouse.outboundOcr.detail.rows.title', { rowNo })}
                            </span>
                            {row.ocr_suggestion && (
                              <span className="prewarehouse-ocr-original-tag">
                                {t('shipyardPrewarehouse.outboundOcr.detail.rows.ocrOriginal')}
                              </span>
                            )}
                            {editable && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={isBusy}
                                onClick={() => removeRow(row.key)}
                              >
                                {t('shipyardPrewarehouse.outboundOcr.detail.rows.remove', { rowNo })}
                              </button>
                            )}
                          </legend>
                          {row.ocr_suggestion && (
                            <div
                              className="prewarehouse-ocr-suggestion"
                              data-testid="prewarehouse-outbound-ocr-suggestion"
                            >
                              <strong>
                                {t('shipyardPrewarehouse.outboundOcr.detail.rows.ocrOriginal')}
                              </strong>
                              <span>
                                {OCR_FIELDS.map((field) => (
                                  <span key={field} className="prewarehouse-ocr-suggestion-item">
                                    {`${t(`shipyardPrewarehouse.outboundOcr.detail.fields.${field}`)}：${textOrDash(row.ocr_suggestion[field], t)}`}
                                  </span>
                                ))}
                              </span>
                            </div>
                          )}
                          <div className="prewarehouse-ocr-row-grid">
                            {OCR_FIELDS.map((field) => {
                              const inputId = `prewarehouse-outbound-ocr-${row.key}-${field}`;
                              const invalid = rowErrors.some(
                                (error) => error && typeof error === 'object' && error.field === field,
                              );
                              return (
                                <OcrFieldLabel
                                  key={field}
                                  label={t(`shipyardPrewarehouse.outboundOcr.detail.fields.${field}`)}
                                  htmlFor={editable ? inputId : undefined}
                                  invalid={invalid}
                                >
                                  {editable ? (
                                    <input
                                      id={inputId}
                                      className="form-input"
                                      value={row[field]}
                                      disabled={isBusy}
                                      aria-invalid={invalid ? 'true' : undefined}
                                      inputMode={field === 'requested_quantity' ? 'decimal' : undefined}
                                      onChange={(event) => updateRow(row.key, field, event.target.value)}
                                    />
                                  ) : (
                                    <span className="mono">
                                      {textOrDash(row[field], t)}
                                    </span>
                                  )}
                                </OcrFieldLabel>
                              );
                            })}
                          </div>
                          <OcrErrorList
                            errors={rowErrors}
                            title={t('shipyardPrewarehouse.outboundOcr.detail.errors.rowTitle', {
                              count: rowErrors.length,
                            })}
                            testId="prewarehouse-outbound-ocr-row-errors"
                            t={t}
                          />
                        </fieldset>
                      );
                    })}
                    {editable && (
                      <button
                        type="button"
                        className="btn"
                        data-testid="prewarehouse-outbound-ocr-add-row"
                        disabled={isBusy}
                        onClick={addRow}
                      >
                        {t('shipyardPrewarehouse.outboundOcr.detail.rows.add')}
                      </button>
                    )}
                  </div>

                  {recognized && (
                    <OcrRawTables tables={server.ocr_tables} t={t} />
                  )}

                  {editable && (
                    <div className="prewarehouse-ocr-actions">
                      <div className="prewarehouse-ocr-action-copy">
                        {dirty && (
                          <p>{t('shipyardPrewarehouse.outboundOcr.detail.dirty')}</p>
                        )}
                        {!dirty && server.can_confirm === true && (
                          <p>{t('shipyardPrewarehouse.outboundOcr.detail.confirmEligible')}</p>
                        )}
                        {!dirty && server.can_confirm !== true && (
                          <p>{t('shipyardPrewarehouse.outboundOcr.detail.confirmBlocked')}</p>
                        )}
                      </div>
                      <div className="prewarehouse-ocr-action-buttons">
                        <button
                          type="button"
                          className="btn btn-primary"
                          data-testid="prewarehouse-outbound-ocr-save"
                          disabled={isBusy || !form}
                          onClick={saveDraft}
                        >
                          {busyKind === 'save'
                            ? t('shipyardPrewarehouse.outboundOcr.detail.saving')
                            : t('shipyardPrewarehouse.outboundOcr.detail.save')}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          data-testid="prewarehouse-outbound-ocr-confirm-button"
                          disabled={!canConfirm}
                          onClick={openConfirm}
                        >
                          {t('shipyardPrewarehouse.outboundOcr.detail.confirm')}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}

      <div className="prewarehouse-ocr-history">
        <div className="prewarehouse-import-history-head">
          <h4>{t('shipyardPrewarehouse.outboundOcr.history.title')}</h4>
          <button
            type="button"
            className="btn btn-sm"
            disabled={historyState.loading}
            onClick={() => setHistoryTick((value) => value + 1)}
          >
            {historyState.loading
              ? t('common.loading')
              : t('shipyardPrewarehouse.outboundOcr.history.refresh')}
          </button>
        </div>
        <div className="prewarehouse-outbound-filter">
          <label htmlFor="prewarehouse-outbound-ocr-status-filter">
            <span>{t('shipyardPrewarehouse.outboundOcr.filters.status')}</span>
            <select
              id="prewarehouse-outbound-ocr-status-filter"
              className="form-select"
              value={historyStatus}
              onChange={(event) => {
                setHistoryStatus(event.target.value);
                setHistoryOffset(0);
              }}
            >
              <option value="">{t('shipyardPrewarehouse.outboundOcr.filters.all')}</option>
              {DRAFT_STATUSES.map((status) => (
                <option key={status} value={status}>
                  {draftStatusText(status, t)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {historyState.error ? (
          <div
            className="shipyard-notice shipyard-notice-error"
            role="alert"
            data-testid="prewarehouse-outbound-ocr-history-error"
          >
            <span>{historyState.error}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setHistoryTick((value) => value + 1)}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : (
          <div className="prewarehouse-ocr-history-list">
            <DataTable
              columns={historyColumns}
              data={historyState.drafts}
              rowKey="draft_id"
              emptyMessage={historyEmpty}
              pagination={historyState.total > 0
                ? { page: historyPage, pages: historyPages, total: historyState.total }
                : null}
              onPageChange={(nextPage) => setHistoryOffset((nextPage - 1) * HISTORY_PAGE_SIZE)}
              exportable={false}
            />
          </div>
        )}
      </div>

      {previewKind && server && (
        <OcrBlobPreviewModal
          key={`${server.draft_id}:${previewKind}`}
          draftId={server.draft_id}
          kind={previewKind}
          onClose={() => setPreviewKind('')}
          t={t}
        />
      )}

      {createOpen && (
        <OcrNewDraftModal
          warehouseId={warehouseId}
          onClose={() => setCreateOpen(false)}
          onUploaded={handleUploaded}
        />
      )}

      {confirmTarget && (
        <Modal
          title={t('shipyardPrewarehouse.outboundOcr.confirm.title')}
          onClose={closeConfirm}
          disableClose={busyKind === 'confirm'}
          footer={(
            <>
              <button
                type="button"
                className="btn"
                disabled={busyKind === 'confirm'}
                onClick={closeConfirm}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-testid="prewarehouse-outbound-ocr-confirm-submit"
                disabled={busyKind === 'confirm'}
                onClick={submitConfirm}
              >
                {busyKind === 'confirm'
                  ? t('shipyardPrewarehouse.outboundOcr.confirm.submitting')
                  : t('shipyardPrewarehouse.outboundOcr.confirm.submit')}
              </button>
            </>
          )}
        >
          <div data-testid="prewarehouse-outbound-ocr-confirm-dialog">
            <p>{t('shipyardPrewarehouse.outboundOcr.confirm.message')}</p>
            <div className="prewarehouse-import-meta">
              <div>
                <span className="detail-label">
                  {t('shipyardPrewarehouse.outboundOcr.confirm.sourceDocumentNo')}
                </span>
                <span>{textOrDash(confirmTarget.sourceDocumentNo, t)}</span>
              </div>
              <div>
                <span className="detail-label">
                  {t('shipyardPrewarehouse.outboundOcr.confirm.rowCount')}
                </span>
                <span>{confirmTarget.rowCount}</span>
              </div>
              <div>
                <span className="detail-label">
                  {t('shipyardPrewarehouse.outboundOcr.confirm.target')}
                </span>
                <span>{t('shipyardPrewarehouse.outboundOcr.confirm.targetValue')}</span>
              </div>
            </div>
            {confirmError && (
              <div
                className="shipyard-notice shipyard-notice-error"
                role="alert"
                data-testid="prewarehouse-outbound-ocr-confirm-error"
              >
                <span>{confirmError.message}</span>
                <span className="settings-note">
                  {t('shipyardPrewarehouse.outboundOcr.confirm.kept')}
                </span>
              </div>
            )}
          </div>
        </Modal>
      )}
    </section>
  );
}
