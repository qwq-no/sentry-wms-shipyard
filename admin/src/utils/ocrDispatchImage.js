export const MAX_OCR_IMAGE_BYTES = 10 * 1024 * 1024;
export const OCR_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

export function getOcrImageFileError(file) {
  if (!file) return 'missing';
  if (!OCR_IMAGE_TYPES.includes(String(file.type || '').toLowerCase())) return 'type';
  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) return 'empty';
  if (size > MAX_OCR_IMAGE_BYTES) return 'tooLarge';
  return '';
}

export function normalizeOcrRotation(value) {
  const quarter = Number(value);
  if (!Number.isFinite(quarter)) return 0;
  return ((Math.round(quarter / 90) * 90) % 360 + 360) % 360;
}

export function rotatedImageSize(width, height, rotation) {
  const normalized = normalizeOcrRotation(rotation);
  return normalized === 90 || normalized === 270
    ? { width: height, height: width }
    : { width, height };
}

function safeInteger(value) {
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseOcrCrop(crop, width, height) {
  if (!crop || typeof crop !== 'object') return null;
  const x = safeInteger(crop.x);
  const y = safeInteger(crop.y);
  const cropWidth = safeInteger(crop.width);
  const cropHeight = safeInteger(crop.height);
  if (
    x === null
    || y === null
    || cropWidth === null
    || cropHeight === null
    || x < 0
    || y < 0
    || cropWidth <= 0
    || cropHeight <= 0
    || x + cropWidth > width
    || y + cropHeight > height
  ) {
    return null;
  }
  return { x, y, width: cropWidth, height: cropHeight };
}

export function isValidOcrMask(mask, width, height) {
  if (!mask || typeof mask !== 'object') return false;
  const x = safeInteger(mask.x);
  const y = safeInteger(mask.y);
  const maskWidth = safeInteger(mask.width);
  const maskHeight = safeInteger(mask.height);
  return (
    x !== null
    && y !== null
    && maskWidth !== null
    && maskHeight !== null
    && x >= 0
    && y >= 0
    && maskWidth > 0
    && maskHeight > 0
    && x + maskWidth <= width
    && y + maskHeight <= height
  );
}

export function sanitizedOcrFileName(originalName) {
  const base = String(originalName || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.[^.]+$/, '')
    .trim()
    .slice(0, 160);
  return `${base || 'outbound-dispatch'}-ocr.jpg`;
}

/**
 * Draw the oriented, cropped image on a fresh canvas. Opaque black rectangles
 * are painted last, in coordinates relative to the final cropped image.
 */
export function drawOcrImageToCanvas(canvas, image, options = {}) {
  if (!canvas || !image) throw new Error('CANVAS_OR_IMAGE_REQUIRED');
  const sourceWidth = Math.floor(Number(image.naturalWidth ?? image.width));
  const sourceHeight = Math.floor(Number(image.naturalHeight ?? image.height));
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) throw new Error('INVALID_IMAGE_SIZE');

  const rotation = normalizeOcrRotation(options.rotation);
  const rotated = rotatedImageSize(sourceWidth, sourceHeight, rotation);
  const crop = parseOcrCrop(options.crop, rotated.width, rotated.height);
  if (!crop) throw new Error('INVALID_CROP');

  canvas.width = crop.width;
  canvas.height = crop.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('CANVAS_UNAVAILABLE');

  context.save();
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, crop.width, crop.height);
  context.translate(crop.x === 0 ? 0 : -crop.x, crop.y === 0 ? 0 : -crop.y);
  if (rotation === 90) {
    context.translate(rotated.width, 0);
    context.rotate(Math.PI / 2);
  } else if (rotation === 180) {
    context.translate(rotated.width, rotated.height);
    context.rotate(Math.PI);
  } else if (rotation === 270) {
    context.translate(0, rotated.height);
    context.rotate(-Math.PI / 2);
  }
  context.drawImage(image, 0, 0, sourceWidth, sourceHeight);
  context.restore();

  context.fillStyle = '#000000';
  for (const mask of Array.isArray(options.masks) ? options.masks : []) {
    if (!isValidOcrMask(mask, crop.width, crop.height)) {
      throw new Error('INVALID_MASK');
    }
    context.fillRect(
      Number(mask.x),
      Number(mask.y),
      Number(mask.width),
      Number(mask.height),
    );
  }
  return crop;
}

export async function exportSanitizedOcrBlob(image, options = {}) {
  const canvas = document.createElement('canvas');
  const crop = drawOcrImageToCanvas(canvas, image, options);
  const blob = await new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('CANVAS_EXPORT_UNAVAILABLE'));
      return;
    }
    canvas.toBlob((result) => {
      if (result) resolve(result);
      else reject(new Error('CANVAS_EXPORT_FAILED'));
    }, 'image/jpeg', 0.9);
  });
  if (!blob || !(Number(blob.size) > 0)) throw new Error('CANVAS_EXPORT_FAILED');
  if (Number(blob.size) > MAX_OCR_IMAGE_BYTES) throw new Error('OUTPUT_TOO_LARGE');
  return { blob, width: crop.width, height: crop.height };
}
