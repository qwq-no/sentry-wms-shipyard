import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  MAX_OCR_IMAGE_BYTES,
  drawOcrImageToCanvas,
  exportSanitizedOcrBlob,
  getOcrImageFileError,
  isValidOcrMask,
  normalizeOcrRotation,
  parseOcrCrop,
  rotatedImageSize,
  sanitizedOcrFileName,
} from '../utils/ocrDispatchImage.js';

describe('F178 本地脱敏图像处理', () => {
  let originalGetContext;
  let originalToBlob;
  let context;
  let toBlob;

  beforeEach(() => {
    originalGetContext = HTMLCanvasElement.prototype.getContext;
    originalToBlob = HTMLCanvasElement.prototype.toBlob;
    context = {
      save: vi.fn(),
      restore: vi.fn(),
      fillRect: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: vi.fn(),
    };
    HTMLCanvasElement.prototype.getContext = vi.fn(() => context);
    toBlob = vi.fn((callback, mime) => {
      callback(new Blob(['canvas-output'], { type: mime || 'image/jpeg' }));
    });
    HTMLCanvasElement.prototype.toBlob = toBlob;
  });

  afterEach(() => {
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    HTMLCanvasElement.prototype.toBlob = originalToBlob;
    vi.restoreAllMocks();
  });

  test('只接受非空、≤10 MB 的 jpeg/png/webp 原图，输出文件名带独立 ocr 后缀', () => {
    expect(getOcrImageFileError(null)).toBe('missing');
    expect(getOcrImageFileError({ type: 'image/jpeg', size: 1 })).toBe('');
    expect(getOcrImageFileError({ type: 'image/png', size: 1024 })).toBe('');
    expect(getOcrImageFileError({ type: 'image/webp', size: MAX_OCR_IMAGE_BYTES })).toBe('');
    expect(getOcrImageFileError({ type: 'image/gif', size: 1 })).toBe('type');
    expect(getOcrImageFileError({ type: 'image/jpeg', size: 0 })).toBe('empty');
    expect(getOcrImageFileError({
      type: 'image/jpeg',
      size: MAX_OCR_IMAGE_BYTES + 1,
    })).toBe('tooLarge');
    expect(sanitizedOcrFileName('C:\\fakepath\\派工单.PNG')).toBe('派工单-ocr.jpg');
    expect(sanitizedOcrFileName('scan.webp')).toBe('scan-ocr.jpg');
    expect(sanitizedOcrFileName('')).toBe('outbound-dispatch-ocr.jpg');
  });

  test('旋转角度/尺寸归一化，裁切和遮盖只接受整数且在边界内', () => {
    expect(normalizeOcrRotation(-90)).toBe(270);
    expect(normalizeOcrRotation(450)).toBe(90);
    expect(rotatedImageSize(800, 600, 0)).toEqual({ width: 800, height: 600 });
    expect(rotatedImageSize(800, 600, 90)).toEqual({ width: 600, height: 800 });
    expect(rotatedImageSize(800, 600, 180)).toEqual({ width: 800, height: 600 });
    expect(rotatedImageSize(800, 600, 270)).toEqual({ width: 600, height: 800 });
    expect(parseOcrCrop({ x: '10', y: '20', width: '300', height: '400' }, 600, 800))
      .toEqual({ x: 10, y: 20, width: 300, height: 400 });
    expect(parseOcrCrop({ x: 0, y: 0, width: 800, height: 600 }, 800, 600)).not.toBeNull();
    expect(parseOcrCrop({ x: 1.5, y: 0, width: 10, height: 10 }, 800, 600)).toBeNull();
    expect(parseOcrCrop({ x: -1, y: 0, width: 10, height: 10 }, 800, 600)).toBeNull();
    expect(parseOcrCrop({ x: 0, y: 0, width: 0, height: 10 }, 800, 600)).toBeNull();
    expect(parseOcrCrop({ x: 1, y: 0, width: 800, height: 10 }, 800, 600)).toBeNull();
    expect(parseOcrCrop({ x: 0, y: 1, width: 10, height: 600 }, 800, 600)).toBeNull();
    expect(isValidOcrMask({ x: 5, y: 10, width: 100, height: 40 }, 300, 400)).toBe(true);
    expect(isValidOcrMask({ x: 0, y: 0, width: 30, height: 40 }, 300, 400)).toBe(true);
    expect(isValidOcrMask({ x: -1, y: 0, width: 30, height: 40 }, 300, 400)).toBe(false);
    expect(isValidOcrMask({ x: 0, y: 0, width: 0, height: 40 }, 300, 400)).toBe(false);
    expect(isValidOcrMask({ x: 1, y: 0, width: 300, height: 40 }, 300, 400)).toBe(false);
    expect(isValidOcrMask({ x: 0, y: 1, width: 30, height: 400 }, 300, 400)).toBe(false);
  });

  test('canvas 按旋转方向绘制，先裁切再涂黑遮盖；遮盖在最终裁切坐标系内', () => {
    const canvas = document.createElement('canvas');
    const image = { naturalWidth: 800, naturalHeight: 600 };
    const crop = drawOcrImageToCanvas(canvas, image, {
      rotation: 90,
      crop: { x: '10', y: '20', width: '300', height: '400' },
      masks: [{ x: 1, y: 2, width: 30, height: 40 }],
    });
    expect(crop).toEqual({ x: 10, y: 20, width: 300, height: 400 });
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(400);
    expect(context.save).toHaveBeenCalledTimes(1);
    expect(context.translate).toHaveBeenNthCalledWith(1, -10, -20);
    expect(context.translate).toHaveBeenNthCalledWith(2, 600, 0);
    expect(context.rotate).toHaveBeenCalledWith(Math.PI / 2);
    expect(context.drawImage).toHaveBeenCalledWith(image, 0, 0, 800, 600);
    expect(context.restore).toHaveBeenCalledTimes(1);
    expect(context.fillRect).toHaveBeenNthCalledWith(1, 0, 0, 300, 400);
    expect(context.fillRect).toHaveBeenNthCalledWith(2, 1, 2, 30, 40);
    expect(context.restore.mock.invocationCallOrder[0])
      .toBeLessThan(context.fillRect.mock.invocationCallOrder[1]);

    context.translate.mockClear();
    context.rotate.mockClear();
    const canvas180 = document.createElement('canvas');
    drawOcrImageToCanvas(canvas180, image, {
      rotation: 180,
      crop: { x: 0, y: 0, width: 800, height: 600 },
    });
    expect(context.translate).toHaveBeenNthCalledWith(1, 0, 0);
    expect(context.translate).toHaveBeenNthCalledWith(2, 800, 600);
    expect(context.rotate).toHaveBeenCalledWith(Math.PI);

    context.translate.mockClear();
    context.rotate.mockClear();
    const canvas270 = document.createElement('canvas');
    drawOcrImageToCanvas(canvas270, image, {
      rotation: 270,
      crop: { x: 0, y: 0, width: 600, height: 800 },
    });
    expect(context.translate).toHaveBeenNthCalledWith(1, 0, 0);
    expect(context.translate).toHaveBeenNthCalledWith(2, 0, 800);
    expect(context.rotate).toHaveBeenCalledWith(-Math.PI / 2);
  });

  test('非法裁切/遮盖/尺寸报错，导出前不调用 toBlob，不产生半成品', async () => {
    const canvas = document.createElement('canvas');
    const image = { naturalWidth: 800, naturalHeight: 600 };
    expect(() => drawOcrImageToCanvas(canvas, image, {
      rotation: 0,
      crop: { x: 0, y: 0, width: 801, height: 600 },
    })).toThrow('INVALID_CROP');
    expect(() => drawOcrImageToCanvas(canvas, image, {
      rotation: 0,
      crop: { x: 0, y: 0, width: 800, height: 600 },
      masks: [{ x: 790, y: 0, width: 20, height: 10 }],
    })).toThrow('INVALID_MASK');
    expect(() => drawOcrImageToCanvas(canvas, null, {
      crop: { x: 0, y: 0, width: 10, height: 10 },
    })).toThrow('CANVAS_OR_IMAGE_REQUIRED');
    expect(() => drawOcrImageToCanvas(canvas, { naturalWidth: 0, naturalHeight: 0 }, {
      crop: { x: 0, y: 0, width: 10, height: 10 },
    })).toThrow('INVALID_IMAGE_SIZE');
    await expect(exportSanitizedOcrBlob(image, {
      rotation: 0,
      crop: { x: 0, y: 0, width: 801, height: 600 },
    })).rejects.toThrow('INVALID_CROP');
    expect(toBlob).not.toHaveBeenCalled();
  });

  test('canvas.toBlob 产出独立 JPEG Blob 与最终宽高；空结果/超过 10 MB 失败', async () => {
    const image = { naturalWidth: 800, naturalHeight: 600 };
    const result = await exportSanitizedOcrBlob(image, {
      rotation: 90,
      crop: { x: 10, y: 20, width: 300, height: 400 },
      masks: [{ x: 1, y: 2, width: 30, height: 40 }],
    });
    expect(result.width).toBe(300);
    expect(result.height).toBe(400);
    expect(result.blob).toBeInstanceOf(Blob);
    expect(result.blob.size).toBeGreaterThan(0);
    expect(result.blob.type).toBe('image/jpeg');
    expect(toBlob).toHaveBeenCalledTimes(1);
    expect(toBlob.mock.calls[0][1]).toBe('image/jpeg');
    expect(toBlob.mock.calls[0][2]).toBe(0.9);
    expect(result.blob).not.toBe(image);

    toBlob.mockImplementationOnce((callback) => callback(null));
    await expect(exportSanitizedOcrBlob(image, {
      rotation: 0,
      crop: { x: 0, y: 0, width: 800, height: 600 },
    })).rejects.toThrow('CANVAS_EXPORT_FAILED');

    toBlob.mockImplementationOnce((callback) => callback({ size: MAX_OCR_IMAGE_BYTES + 1 }));
    await expect(exportSanitizedOcrBlob(image, {
      rotation: 0,
      crop: { x: 0, y: 0, width: 800, height: 600 },
    })).rejects.toThrow('OUTPUT_TOO_LARGE');
  });
});
