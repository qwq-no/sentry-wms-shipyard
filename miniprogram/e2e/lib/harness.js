'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('miniprogram-automator');
const { sleep } = require('./api');

const WS_ENDPOINT = process.env.F90_WS_ENDPOINT || 'ws://127.0.0.1:9420';

function fitPngToBounds(filePath, maxWidth, maxHeight) {
  const { PNG } = require('pngjs');
  const source = PNG.sync.read(fs.readFileSync(filePath));
  const original = { width: source.width, height: source.height };
  if (source.width <= maxWidth && source.height <= maxHeight) {
    return {
      ...original,
      originalWidth: source.width,
      originalHeight: source.height,
    };
  }
  const scale = Math.min(maxWidth / source.width, maxHeight / source.height);
  const width = Math.max(1, Math.floor(source.width * scale));
  const height = Math.max(1, Math.floor(source.height * scale));
  const target = new PNG({ width, height });
  const ratioX = source.width / width;
  const ratioY = source.height / height;
  for (let y = 0; y < height; y += 1) {
    const sourceY = (y + 0.5) * ratioY - 0.5;
    const y0 = Math.max(0, Math.min(source.height - 1, Math.floor(sourceY)));
    const y1 = Math.min(source.height - 1, y0 + 1);
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    for (let x = 0; x < width; x += 1) {
      const sourceX = (x + 0.5) * ratioX - 0.5;
      const x0 = Math.max(0, Math.min(source.width - 1, Math.floor(sourceX)));
      const x1 = Math.min(source.width - 1, x0 + 1);
      const fx = Math.max(0, Math.min(1, sourceX - x0));
      const targetIndex = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const topLeft = source.data[(y0 * source.width + x0) * 4 + channel];
        const topRight = source.data[(y0 * source.width + x1) * 4 + channel];
        const bottomLeft = source.data[(y1 * source.width + x0) * 4 + channel];
        const bottomRight = source.data[(y1 * source.width + x1) * 4 + channel];
        const top = topLeft + (topRight - topLeft) * fx;
        const bottom = bottomLeft + (bottomRight - bottomLeft) * fx;
        target.data[targetIndex + channel] = Math.round(top + (bottom - top) * fy);
      }
    }
  }
  fs.writeFileSync(filePath, PNG.sync.write(target));
  return {
    width,
    height,
    originalWidth: original.width,
    originalHeight: original.height,
  };
}

class Harness {
  constructor({
    evidenceDir = path.resolve(__dirname, '../../../docs/evidence/90'),
    logFile = path.join(evidenceDir, '90-run.jsonl'),
    wsEndpoint = WS_ENDPOINT,
  } = {}) {
    this.evidenceDir = evidenceDir;
    this.screenshotDir = path.join(evidenceDir, 'screenshots');
    this.logFile = logFile;
    this.wsEndpoint = wsEndpoint;
    this.mini = null;
    this.page = null;
    this.consoleErrors = [];
    this.exceptions = [];
    this.events = [];
  }

  async connect() {
    fs.mkdirSync(this.screenshotDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    fs.writeFileSync(this.logFile, '');
    this.mini = await automator.connect({ wsEndpoint: this.wsEndpoint });
    this.mini.on('console', (entry) => {
      if (entry && entry.type === 'error') this.consoleErrors.push(entry);
    });
    this.mini.on('exception', (entry) => {
      this.exceptions.push(entry);
    });
    await this.installSystemMocks();
    return this;
  }

  async disconnect() {
    if (!this.mini) return;
    for (const method of [
      'showToast',
      'showModal',
      'chooseMedia',
      'previewImage',
      'uploadFile',
      'request',
    ]) {
      try {
        await this.mini.restoreWxMethod(method);
      } catch {
        // A method that was never mocked is fine to restore.
      }
    }
    await this.mini.disconnect();
    this.mini = null;
  }

  log(kind, payload = {}) {
    const record = {
      at: new Date().toISOString(),
      kind,
      ...payload,
    };
    this.events.push(record);
    fs.appendFileSync(this.logFile, `${JSON.stringify(record)}\n`);
    const suffix = payload.label ? ` ${payload.label}` : '';
    if (kind === 'case') console.log(`[CASE]${suffix}${payload.status ? ` ${payload.status}` : ''}`);
    else if (kind === 'error') console.error(`[ERROR]${suffix}`, payload.message || '');
    else if (kind === 'info') console.log(`[INFO]${suffix}`, payload.detail || '');
  }

  note(detail, extra = {}) {
    this.log('info', { detail, ...extra });
  }

  assert(condition, message, extra = {}) {
    try {
      assert.ok(condition, message);
    } catch (error) {
      this.log('error', { message, ...extra });
      throw error;
    }
  }

  equal(actual, expected, message) {
    try {
      assert.deepEqual(actual, expected, message);
    } catch (error) {
      this.log('error', {
        message,
        actual,
        expected,
      });
      throw error;
    }
  }

  async installSystemMocks() {
    const mini = this.mini;
    await mini.mockWxMethod('showToast', function mockShowToast(options) {
      const key = '__f90_toasts';
      const list = wx.getStorageSync(key) || [];
      list.push({
        title: options.title || '',
        icon: options.icon || '',
      });
      wx.setStorageSync(key, list);
      return { errMsg: 'showToast:ok' };
    });
    await mini.mockWxMethod('showModal', function mockShowModal(options) {
      const listKey = '__f90_modals';
      const list = wx.getStorageSync(listKey) || [];
      list.push({
        title: options.title || '',
        content: options.content || '',
        editable: Boolean(options.editable),
        placeholderText: options.placeholderText || '',
        confirmText: options.confirmText || '',
        cancelText: options.cancelText || '',
      });
      wx.setStorageSync(listKey, list);
      const queue = wx.getStorageSync('__f90_modal_queue') || [];
      const next = queue.length
        ? queue.shift()
        : (wx.getStorageSync('__f90_modal_default') || { confirm: true });
      wx.setStorageSync('__f90_modal_queue', queue);
      return {
        confirm: next.confirm !== false,
        cancel: Boolean(next.cancel),
        content: next.content || '',
      };
    });
    await mini.mockWxMethod('chooseMedia', function mockChooseMedia() {
      const filePath = wx.getStorageSync('__f90_media_path');
      if (!filePath) {
        return { tempFiles: [], type: 'image', errMsg: 'chooseMedia:fail no fixture configured' };
      }
      return {
        tempFiles: [{ tempFilePath: filePath, fileType: 'image', size: 0 }],
        type: 'image',
        errMsg: 'chooseMedia:ok',
      };
    });
    await mini.mockWxMethod('previewImage', function mockPreviewImage(options) {
      const listKey = '__f90_previews';
      const list = wx.getStorageSync(listKey) || [];
      list.push({ current: options.current || '', urls: options.urls || [] });
      wx.setStorageSync(listKey, list);
      return { errMsg: 'previewImage:ok' };
    });
  }

  async clearSession() {
    await this.mini.callWxMethod('clearStorageSync');
    this.page = null;
  }

  queueModal(decision) {
    return this.mini.callWxMethod('setStorageSync', '__f90_modal_queue', [decision]);
  }

  async stageFixture(localPath, sandboxName) {
    const base64 = fs.readFileSync(localPath).toString('base64');
    return this.mini.evaluate(function writeFixture(data) {
      const filePath = `${wx.env.USER_DATA_PATH}/${data.name}`;
      wx.getFileSystemManager().writeFileSync(filePath, data.base64, 'base64');
      return filePath;
    }, { name: sandboxName, base64 });
  }

  async useFixture(localPath, sandboxName) {
    const sandboxPath = await this.stageFixture(localPath, sandboxName);
    await this.mini.mockWxMethod('chooseMedia', {
      tempFiles: [{ tempFilePath: sandboxPath, fileType: 'image', size: 0 }],
      type: 'image',
      errMsg: 'chooseMedia:ok',
    });
    return sandboxPath;
  }

  async modals() {
    return (await this.mini.callWxMethod('getStorageSync', '__f90_modals')) || [];
  }

  async clearModals() {
    await this.mini.callWxMethod('setStorageSync', '__f90_modals', []);
  }

  async toasts() {
    return (await this.mini.callWxMethod('getStorageSync', '__f90_toasts')) || [];
  }

  async clearToasts() {
    await this.mini.callWxMethod('setStorageSync', '__f90_toasts', []);
  }

  async clearPreviews() {
    await this.mini.callWxMethod('setStorageSync', '__f90_previews', []);
  }

  async previews() {
    return (await this.mini.callWxMethod('getStorageSync', '__f90_previews')) || [];
  }

  async currentPage() {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        this.page = await this.mini.currentPage();
        return this.page;
      } catch (error) {
        lastError = error;
        await sleep(300);
      }
    }
    throw lastError;
  }

  async waitForPage(expectedPath, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastPath = '';
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        this.page = await this.mini.currentPage();
        lastPath = this.page.path;
        if (lastPath === expectedPath) return this.page;
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    throw new Error(
      `等待页面 ${expectedPath} 超时，当前 ${lastPath}${lastError ? `（${lastError.message}）` : ''}`,
    );
  }

  async waitForData(predicate, label, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        this.page = await this.mini.currentPage();
        const snapshot = await this.page.data();
        if (predicate(snapshot)) return snapshot;
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    throw new Error(
      `等待页面状态超时：${label}${lastError ? `（${lastError.message}）` : ''}`,
    );
  }

  async data() {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        this.page = await this.currentPage();
        return await this.page.data();
      } catch (error) {
        lastError = error;
        await sleep(300);
      }
    }
    throw lastError;
  }

  async waitUntil(check, label, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const result = await check();
        if (result) return result;
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    throw new Error(
      `等待条件超时：${label}${lastError ? `（${lastError.message}）` : ''}`,
    );
  }

  async login(username, password = process.env.F90_DEMO_PASSWORD) {
    if (!password) throw new Error('缺少环境变量 F90_DEMO_PASSWORD');
    await this.clearSession();
    await this.mini.reLaunch('/pages/login/index');
    await this.waitForPage('pages/login/index');
    const page = this.page;
    const inputs = await page.$$('.input');
    this.assert(inputs.length === 2, `登录页应有 2 个输入框，实际 ${inputs.length}`);
    await inputs[0].input(username);
    await inputs[1].input(password);
    const button = await page.$('button');
    this.assert(button, '登录页缺少登录按钮');
    await button.tap();
    await this.waitForPage('pages/home/index');
    return this.page;
  }

  async openHomeCard(kind) {
    const cards = {
      'inbound-scan': { selector: '.scan-card', target: 'pages/inbound-scan/index' },
      'ticket-status': { selector: '.status-card', target: 'pages/ticket-status/index' },
      outbound: { selector: '.outbound-card', target: 'pages/outbound/index' },
      'prewarehouse-receipt': {
        selector: '.prewarehouse-card',
        target: 'pages/prewarehouse-receipt/index',
      },
    };
    const entry = cards[kind];
    this.assert(entry, `未知首页卡片类型 ${kind}`);
    const page = await this.waitForPage('pages/home/index');
    const card = await page.$(entry.selector);
    this.assert(card, `首页缺少 ${entry.selector}`);
    await card.tap();
    return this.waitForPage(entry.target);
  }

  async findText(selector, text, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        this.page = await this.mini.currentPage();
        const elements = await this.page.$$(selector);
        for (const element of elements) {
          const content = await element.text();
          if (String(content || '').includes(text)) return element;
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    throw new Error(
      `找不到包含文本“${text}”的元素 ${selector}${lastError ? `（${lastError.message}）` : ''}`,
    );
  }

  async findCard(text) {
    return this.findText('.card', text);
  }

  async findTextIn(element, selector, text) {
    const deadline = Date.now() + 10000;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const elements = await element.$$(selector);
        for (const item of elements) {
          const content = await item.text();
          if (String(content || '').includes(text)) return item;
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(200);
    }
    throw new Error(
      `元素内找不到包含文本“${text}”的 ${selector}${lastError ? `（${lastError.message}）` : ''}`,
    );
  }

  async tapText(selector, text) {
    const element = await this.findText(selector, text);
    await this.tapElement(element);
  }

  async tapElement(element, margin = 110) {
    let info = null;
    let windowInfo = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        info = await element.offset();
        windowInfo = await this.mini.systemInfo();
        break;
      } catch (error) {
        if (attempt === 2) throw error;
        await sleep(300);
      }
    }
    const top = Number(info?.top || 0);
    const current = Number(await this.page.scrollTop()) || 0;
    const viewportTop = top - current;
    if (
      viewportTop < margin
      || viewportTop > Number(windowInfo.windowHeight || 800) - margin
    ) {
      await this.scrollTo(Math.max(0, top - 220));
    }
    const isButton = String(element.tagName || '').toLowerCase() === 'button';
    let beforePath = '';
    try {
      beforePath = (await this.currentPage()).path;
    } catch {
      beforePath = '';
    }
    try {
      await element.tap();
    } catch (error) {
      // The IDE can time out the RPC after the tap already reached the
      // simulator.
      if (!/timeout waiting for automator response/.test(error.message)) throw error;
      this.log('info', {
        detail: `element.tap response timeout (${element.tagName || 'unknown'})`,
      });
    }
    // Simulator taps are occasionally acknowledged but dropped. After a short
    // settle, tap again only when the element is still attached and enabled.
    // Successful actions remove the element, close its sheet, or set busy
    // (disabled), so they do not receive a second tap.
    await sleep(500);
    let pageChanged = false;
    if (beforePath) {
      try {
        const now = await this.mini.currentPage();
        pageChanged = now.path !== beforePath;
      } catch {
        pageChanged = true;
      }
    }
    let stillAttached = false;
    let enabled = true;
    try {
      await element.text();
      stillAttached = true;
      if (isButton) {
        const disabled = await element.attribute('disabled');
        enabled = !(disabled === true || disabled === 'true' || disabled === '');
      }
    } catch {
      stillAttached = false;
    }
    this.log('info', {
      detail: `tap ${!isButton && stillAttached && !pageChanged ? 'retry' : 'single'} (${element.tagName || 'unknown'})`,
    });
    if (!isButton && stillAttached && !pageChanged) {
      try {
        await element.tap();
      } catch (retryError) {
        if (!/timeout waiting for automator response/.test(retryError.message)) {
          throw retryError;
        }
        this.log('info', {
          detail: `element.tap retry response timeout (${element.tagName || 'unknown'})`,
        });
      }
    }
    await sleep(400);
  }

  async screenshot(name, { maxWidth = 0, maxHeight = 0 } = {}) {
    const filePath = path.join(this.screenshotDir, `${name}.png`);
    let lastError = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await this.mini.screenshot({ path: filePath });
      } catch (error) {
        lastError = error;
        if (!/timeout waiting for automator response/.test(error.message)) throw error;
      }
      await sleep(800);
      if (fs.existsSync(filePath)) {
        const stat = fs.statSync(filePath);
        if (stat.size > 1000) {
          const dimensions = maxWidth > 0 && maxHeight > 0
            ? fitPngToBounds(filePath, maxWidth, maxHeight)
            : {};
          const finalBytes = dimensions.width ? fs.statSync(filePath).size : stat.size;
          this.log('screenshot', {
            name,
            path: filePath,
            bytes: finalBytes,
            ...dimensions,
          });
          return filePath;
        }
      }
      await sleep(1000);
    }
    throw new Error(
      `截图 ${name} 写入失败${lastError ? `：${lastError.message}` : ''}`,
    );
  }

  async scrollTo(top) {
    await this.mini.pageScrollTo(top);
    await sleep(400);
  }

  async assertNoUncaught() {
    this.equal(this.exceptions.length, 0, `存在小程序未捕获异常：${JSON.stringify(this.exceptions)}`);
  }
}

module.exports = {
  Harness,
  WS_ENDPOINT,
};
