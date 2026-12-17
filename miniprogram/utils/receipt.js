function toNumber(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

function remainingQuantity(ticket) {
  return Math.max(
    toNumber(ticket?.declared_quantity) - toNumber(ticket?.received_quantity),
    0,
  );
}

function normalizeSuffixes(values) {
  if (!Array.isArray(values)) return [];
  return values
    .map((value) => String(value ?? '').trim())
    .filter(Boolean);
}

function expectedSuffixText(ticket) {
  const suffixes = normalizeSuffixes(ticket?.expected_tag_suffixes);
  return suffixes.length ? suffixes.join('、') : '未配置';
}

function scanProgress(ticket, scans) {
  const expected = toNumber(ticket?.expected_pallet_count);
  const registered = toNumber(ticket?.pallet_count) + (scans?.length || 0);
  const remaining = expected ? Math.max(expected - registered, 0) : null;
  const expectedSuffixes = normalizeSuffixes(ticket?.expected_tag_suffixes);
  const scannedSuffixes = new Set(
    (Array.isArray(scans) ? scans : [])
      .map((scan) => String(scan?.suffix ?? '').trim())
      .filter(Boolean),
  );
  const unscannedSuffixes = expectedSuffixes.filter(
    (suffix) => !scannedSuffixes.has(suffix),
  );
  const baseText = expected
    ? `${registered} / ${expected} 托`
    : `已登记 ${registered} 托`;
  return {
    expected,
    registered,
    remaining,
    expectedSuffixes,
    unscannedSuffixes,
    text: expectedSuffixes.length
      ? `${baseText} · 预计后缀 ${expectedSuffixes.join('、')}`
      : baseText,
  };
}

function nextSuffixText(progress) {
  if (!progress) return '';
  let text = '';
  if (progress.remaining === null) {
    text = '可继续拍摄下一托';
  } else if (progress.remaining > 0) {
    text = `还差 ${progress.remaining} 托`;
  }
  if (!text || !progress.unscannedSuffixes?.length) return text;
  return `${text} · 本次未扫 ${progress.unscannedSuffixes.join('、')}`;
}

function notInPalletPlanText(item) {
  const unexpected = normalizeSuffixes(item?.unexpected_tag_suffixes);
  const actual = String(item?.actual ?? '').trim() || unexpected[0] || '';
  const expected = normalizeSuffixes(item?.expected);
  const base = actual
    ? `托盘后缀 ${actual} 不在本票预计清单内`
    : '托盘后缀不在本票预计清单内';
  return expected.length ? `${base}（预计 ${expected.join('、')}）` : base;
}

function receiptPlanErrorText(data) {
  if (!data || typeof data !== 'object') return '';
  const missing = normalizeSuffixes(data.missing_tag_suffixes);
  const unexpected = normalizeSuffixes(data.unexpected_tag_suffixes);
  if (!missing.length && !unexpected.length) return '';
  const lines = [];
  if (missing.length) lines.push(`缺少预计后缀：${missing.join('、')}`);
  if (unexpected.length) lines.push(`清单外后缀：${unexpected.join('、')}`);
  return lines.join('\n');
}

function validateReceiptDraft({
  ticket,
  scans,
  quantity,
  differenceReason,
}) {
  if (!ticket) return { ok: false, error: '请先选择收货任务' };
  if (!scans?.length) return { ok: false, error: '请先拍摄并识别吊牌' };

  const remaining = remainingQuantity(ticket);
  const receivedNow = toNumber(quantity);
  if (receivedNow <= 0) {
    return { ok: false, error: '请填写本次实收数量' };
  }
  if (receivedNow > remaining) {
    return {
      ok: false,
      error: `本次实收数量不能超过剩余应收 ${remaining}`,
    };
  }
  if (receivedNow < remaining && !String(differenceReason || '').trim()) {
    return {
      ok: false,
      error: '本次实收少于应收数量，请填写差异原因',
    };
  }

  const progress = scanProgress(ticket, scans);
  if (progress.expected && progress.registered > progress.expected) {
    return {
      ok: false,
      error: `本次识别托盘超过预计数量，预计 ${progress.expected} 托`,
    };
  }

  const willBeComplete = (
    toNumber(ticket.received_quantity) + receivedNow
    >= toNumber(ticket.declared_quantity)
  );
  if (
    willBeComplete
    && progress.expected
    && progress.registered < progress.expected
  ) {
    return {
      ok: false,
      error: `整票数量已到齐，但托盘尚未齐套，还缺 ${progress.expected - progress.registered} 托`,
    };
  }

  return { ok: true, error: '', progress };
}

const MAX_SPLIT_GROUPS = 5;
const SPLIT_SOURCE_EMPTY_CODE = 'ticket_split_would_empty_source';
const SPLIT_VALIDATION_CODES = [
  'pallet_validation_failed',
  'shipyard_validation_error',
  'bin_inactive',
];

function scanBinTarget(scan) {
  const binId = Number(scan?.bin_id || 0);
  if (!binId) return null;
  return { bin_id: binId, location_path: scan.bin_path || '' };
}

/** Group the pallets the receiver moved to another bin, in scan order (D-25). */
function splitGroups(scans, reason) {
  const groups = [];
  const byBin = new Map();
  (scans || []).forEach((scan) => {
    const target = scanBinTarget(scan);
    if (!target) return;
    let group = byBin.get(target.bin_id);
    if (!group) {
      group = {
        bin_id: target.bin_id,
        location_path: target.location_path,
        tag_suffixes: [],
        reason,
      };
      byBin.set(target.bin_id, group);
      groups.push(group);
    }
    group.tag_suffixes.push(scan.suffix);
  });
  return groups;
}

function validateSplitGroups({ groups, differenceReason }) {
  if (!groups?.length) return { ok: true, error: '' };
  if (groups.length > MAX_SPLIT_GROUPS) {
    return {
      ok: false,
      error: `一次最多拆 ${MAX_SPLIT_GROUPS} 个库位，请分批收货`,
    };
  }
  if (!String(differenceReason || '').trim()) {
    return { ok: false, error: '拆到其它库位的托盘必须填写差异原因' };
  }
  return { ok: true, error: '' };
}

/** Local copy for the two split failure families; the backend text is never shown. */
function splitErrorMessage(error) {
  if (!error) return '';
  if (error.code === SPLIT_SOURCE_EMPTY_CODE) {
    return '原票不能全部拆走，请留至少 1 件/1 托';
  }
  if (SPLIT_VALIDATION_CODES.includes(error.code)) {
    return '拆票信息有误，请检查勾选的托盘与库位';
  }
  return '';
}

module.exports = {
  MAX_SPLIT_GROUPS,
  expectedSuffixText,
  nextSuffixText,
  notInPalletPlanText,
  receiptPlanErrorText,
  remainingQuantity,
  scanProgress,
  splitErrorMessage,
  splitGroups,
  validateReceiptDraft,
  validateSplitGroups,
};
