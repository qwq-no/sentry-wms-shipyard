const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const templatePath = path.join(
  __dirname,
  '..',
  'pages',
  'prewarehouse-count',
  'index.wxml',
);
const templateSource = fs.readFileSync(templatePath, 'utf8');

function parseAttributes(text) {
  const attrs = {};
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;

    const nameStart = index;
    while (index < text.length && !/[\s=]/.test(text[index])) index += 1;
    const name = text.slice(nameStart, index);
    assert.notEqual(name, '', 'attribute name is present');

    while (index < text.length && /\s/.test(text[index])) index += 1;
    let value = true;
    if (text[index] === '=') {
      index += 1;
      while (index < text.length && /\s/.test(text[index])) index += 1;
      const quote = text[index];
      assert.ok(quote === '"' || quote === "'", `quoted value for ${name}`);
      index += 1;
      const valueStart = index;
      while (index < text.length && text[index] !== quote) index += 1;
      assert.ok(index < text.length, `closed value for ${name}`);
      value = text.slice(valueStart, index);
      index += 1;
    }
    assert.equal(Object.hasOwn(attrs, name), false, `unique attribute ${name}`);
    attrs[name] = value;
  }
  return attrs;
}

function parseTemplate(source) {
  const root = { tag: '#document', attrs: {}, children: [], parent: null };
  const stack = [root];
  let cursor = 0;

  function addText(text) {
    if (!text.trim()) return;
    stack.at(-1).children.push({
      tag: '#text',
      text,
      attrs: {},
      children: [],
      parent: stack.at(-1),
    });
  }

  while (true) {
    const tagStart = source.indexOf('<', cursor);
    if (tagStart < 0) {
      addText(source.slice(cursor));
      break;
    }
    addText(source.slice(cursor, tagStart));

    if (source.startsWith('<!--', tagStart)) {
      const commentEnd = source.indexOf('-->', tagStart + 4);
      assert.ok(commentEnd >= 0, 'comment is closed');
      cursor = commentEnd + 3;
      continue;
    }

    let tagEnd = tagStart + 1;
    let quote = null;
    while (tagEnd < source.length) {
      const character = source[tagEnd];
      if (quote) {
        if (character === quote) quote = null;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        break;
      }
      tagEnd += 1;
    }
    assert.ok(tagEnd < source.length, 'tag is closed');
    const inner = source.slice(tagStart + 1, tagEnd).trim();

    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim();
      const node = stack.pop();
      assert.notEqual(node, root, `no extra closing tag </${name}>`);
      assert.equal(node.tag, name, `closing tag matches <${name}>`);
    } else if (!inner.startsWith('!') && !inner.startsWith('?')) {
      const selfClosing = /\/\s*$/.test(inner);
      const body = selfClosing ? inner.replace(/\/\s*$/, '').trimEnd() : inner;
      const nameMatch = /^[A-Za-z][\w-]*/.exec(body);
      assert.ok(nameMatch, 'tag has a name');
      const tag = nameMatch[0];
      const node = {
        tag,
        attrs: parseAttributes(body.slice(tag.length)),
        children: [],
        parent: stack.at(-1),
      };
      stack.at(-1).children.push(node);
      if (!selfClosing) stack.push(node);
    }
    cursor = tagEnd + 1;
  }

  assert.equal(stack.length, 1, 'all tags are closed');
  return root;
}

function interpolationExpression(raw) {
  const match = /^\{\{([\s\S]*)\}\}$/.exec(String(raw).trim());
  assert.ok(match, `WXML expression: ${raw}`);
  return match[1];
}

function evaluate(raw, data, scope) {
  const expression = interpolationExpression(raw);
  const environment = new Proxy(Object.assign({}, data, scope), {
    has: () => true,
    get: (target, key) => (
      key === Symbol.unscopables ? undefined : target[key]
    ),
  });
  return Function(
    'environment',
    `with (environment) { return (${expression}); }`,
  )(environment);
}

function branchIsVisible(node, data, scope) {
  assert.ok(node.parent, `node has a parent: ${node.tag}`);
  let chain = null;
  for (const sibling of node.parent.children) {
    if (sibling.tag === '#text') continue;
    let visible = true;
    if (Object.hasOwn(sibling.attrs, 'wx:if')) {
      visible = Boolean(evaluate(sibling.attrs['wx:if'], data, scope));
      chain = { taken: visible };
    } else if (Object.hasOwn(sibling.attrs, 'wx:elif')) {
      assert.ok(chain, 'wx:elif follows wx:if or wx:elif');
      visible = !chain.taken && Boolean(evaluate(sibling.attrs['wx:elif'], data, scope));
      if (visible) chain.taken = true;
    } else if (Object.hasOwn(sibling.attrs, 'wx:else')) {
      assert.ok(chain, 'wx:else follows a conditional sibling');
      visible = !chain.taken;
      chain = null;
    } else {
      chain = null;
    }
    if (sibling === node) return visible;
  }
  assert.fail(`node is a child of its parent: ${node.tag}`);
}

function visibleScopes(node, data) {
  const chain = [];
  for (let current = node; current && current.tag !== '#document'; current = current.parent) {
    chain.unshift(current);
  }

  let scopes = [{}];
  for (const current of chain) {
    const nextScopes = [];
    for (const scope of scopes) {
      if (!branchIsVisible(current, data, scope)) continue;
      if (!Object.hasOwn(current.attrs, 'wx:for')) {
        nextScopes.push(scope);
        continue;
      }
      const items = evaluate(current.attrs['wx:for'], data, scope);
      if (!Array.isArray(items) || !items.length) continue;
      const itemName = current.attrs['wx:for-item'] || 'item';
      for (const item of items) {
        nextScopes.push({ ...scope, [itemName]: item });
      }
    }
    scopes = nextScopes;
    if (!scopes.length) return [];
  }
  return scopes;
}

function walkElements(node, output = []) {
  if (node.tag !== '#text' && node.tag !== '#document') output.push(node);
  for (const child of node.children) walkElements(child, output);
  return output;
}

function hasClass(node, className) {
  return typeof node.attrs.class === 'string'
    && node.attrs.class.split(/\s+/).includes(className);
}

function textContent(node) {
  if (node.tag === '#text') return node.text;
  return node.children.map(textContent).join('');
}

function eventAttributes(node) {
  return Object.entries(node.attrs)
    .filter(([name]) => /^(?:bind|catch)/.test(name))
    .map(([, action]) => action);
}

function renderData({ open, selectedScope = null }) {
  return {
    permissionLoading: false,
    canUse: true,
    activeSessionId: open ? '00000000-0000-4000-8000-000000000166' : 'closed-166',
    countSession: {
      is_open: open,
      is_closed: !open,
      bucket_unregistered: 1,
    },
    registrations: [
      {
        event_id: 'event-166-1',
        entry_mode_label: '托盘直开',
        selection_text: 'P-A1',
        ship_no_text: '船A',
        allocation_summary_text: '2 个规格桶',
        reported_quantity_text: '6',
        recorded_by_text: '验收员',
        recorded_at_text: '2026-12-27 14:00',
        photo_summary_text: '吊牌1.jpg',
        allocations: [
          {
            receipt_id: 'receipt-166-1',
            target_kind_label: '托盘',
            object_text: 'P-A1',
            material_spec_text: '规格甲',
            actual_quantity_text: '4',
            actual_storage_location_text: 'A-01',
          },
          {
            receipt_id: 'receipt-166-2',
            target_kind_label: '托盘',
            object_text: 'P-A1',
            material_spec_text: '规格乙',
            actual_quantity_text: '2',
            actual_storage_location_text: 'A-02',
          },
        ],
        label_photos: [{ photo_id: 'photo-166-1', file_name: '吊牌1.jpg' }],
      },
      {
        event_id: 'event-166-2',
        entry_mode_label: '手工',
        selection_text: 'M-166',
        ship_no_text: '船B',
        allocation_summary_text: '1 个规格桶',
        reported_quantity_text: '1',
        recorded_by_text: '验收员',
        recorded_at_text: '2026-12-27 14:05',
        photo_summary_text: '吊牌2.jpg',
        allocations: [
          {
            receipt_id: 'receipt-166-3',
            target_kind_label: '手工',
            object_text: 'M-166',
            material_spec_text: '规格丙',
            actual_quantity_text: '1',
            actual_storage_location_text: 'B-01',
          },
        ],
        label_photos: [{ photo_id: 'photo-166-2', file_name: '吊牌2.jpg' }],
      },
    ],
    selectedScope,
    manualTargets: [{ key: 'manual-166' }],
    ocrCandidates: [],
    draftPhotos: [],
    unexpectedReceipts: [],
    unexpectedFormOpen: false,
    unexpectedForm: { target_kind: 'PALLET' },
    unexpectedKindOptions: [],
  };
}

const document = parseTemplate(templateSource);
const elements = walkElements(document);
const registryTitle = elements.find((node) => hasClass(node, 'registry-section-title'));
const allocationRows = elements.filter((node) => hasClass(node, 'allocation-row'));
const unexpectedCard = elements.find((node) => hasClass(node, 'unexpected-card'));
const unexpectedHistoryTitle = elements.find(
  (node) => hasClass(node, 'unexpected-history-title'),
);
const unexpectedRecordCard = elements.find(
  (node) => hasClass(node, 'unexpected-record-card'),
);
assert.ok(registryTitle, 'registry title exists');
assert.equal(allocationRows.length, 1, 'allocation row template exists');
const allocationRow = allocationRows[0];
assert.ok(unexpectedCard, 'unexpected registration area exists');
assert.ok(unexpectedHistoryTitle, 'unexpected history title exists');
assert.ok(unexpectedRecordCard, 'unexpected history card exists');

const READ_ONLY_ACTIONS = new Set([
  'backToHome',
  'onRetryPermission',
  'onRetryOpen',
  'onRefreshFromOpenError',
  'onRetryList',
  'onDeliveryNoteTap',
  'onBackToList',
  'onRetrySession',
]);
const EDIT_ACTIONS = new Set([
  'onCloseSession',
  'onTakeLabelPhoto',
  'onRetryUploadPhoto',
  'onCandidateTap',
  'onManualLookupInput',
  'onManualLookupConfirm',
  'onReportedQuantityInput',
  'onResetFullAllocation',
  'onBucketToggle',
  'onBucketQuantityInput',
  'onBucketLocationInput',
  'submitRegistration',
  'onCancelSelection',
  'onManualTargetTap',
  'openUnexpectedForm',
  'onUnexpectedKindTap',
  'onUnexpectedFieldInput',
  'onTakeUnexpectedPhoto',
  'onRetryUnexpectedPhoto',
  'submitUnexpectedReceipt',
  'onCancelUnexpectedForm',
]);

function actionsIn(nodes, data) {
  return nodes
    .filter((node) => eventAttributes(node).length)
    .filter((node) => visibleScopes(node, data).length)
    .flatMap(eventAttributes);
}

test('registry title and allocation rows are outside the edit-only scope and render for OPEN and CLOSED records', () => {
  const editOnlyBlock = elements.find(
    (node) => node.attrs['wx:if'] === '{{countSession.is_open}}',
  );
  assert.ok(editOnlyBlock, 'the edit-only block exists');
  assert.equal(
    visibleScopes(registryTitle, renderData({ open: true })).length,
    1,
    'OPEN with records renders the registry title',
  );
  assert.equal(
    visibleScopes(registryTitle, renderData({ open: false })).length,
    1,
    'CLOSED with records renders the registry title',
  );
  assert.ok(textContent(registryTitle).includes('已登记记录（只读）'));
  assert.equal(
    visibleScopes(allocationRow, renderData({ open: true })).length,
    3,
    'OPEN renders both registrations and all three allocation rows',
  );
  assert.equal(
    visibleScopes(allocationRow, renderData({ open: false })).length,
    3,
    'CLOSED renders both registrations and all three allocation rows',
  );
  assert.ok(textContent(allocationRow).includes('规格'));
  assert.ok(textContent(allocationRow).includes('实际库位'));

  for (const node of [registryTitle, allocationRow]) {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      assert.notEqual(
        ancestor,
        editOnlyBlock,
        'registry title/allocation rows are not descendants of the OPEN edit block',
      );
    }
  }
});

test('unexpected area and read-only history render for OPEN and CLOSED without editing affordances on history cards', () => {
  const openData = renderData({ open: true });
  const closedData = renderData({ open: false });
  assert.equal(visibleScopes(unexpectedCard, openData).length, 1);
  assert.equal(visibleScopes(unexpectedCard, closedData).length, 1);
  assert.equal(visibleScopes(unexpectedHistoryTitle, openData).length, 1);
  assert.equal(visibleScopes(unexpectedHistoryTitle, closedData).length, 1);
  assert.ok(textContent(unexpectedHistoryTitle).includes('计划外到货记录（只读）'));
  assert.equal(visibleScopes(unexpectedRecordCard, {
    ...closedData,
    unexpectedReceipts: [{
      receipt_id: 'receipt-unexpected-191',
      target_kind_label: '托盘',
      object_text: '托盘 P-191',
      ship_no_text: 'H-A',
      material_spec_text: '规格U',
      actual_quantity_text: '1',
      actual_storage_location_text: 'U-01',
      recorded_by_text: '验收员',
      recorded_at_text: '2026-12-28 10:00',
    }],
  }).length, 1, 'CLOSED renders an existing unexpected record in the separate read-only area');
  assert.deepEqual(eventAttributes(unexpectedRecordCard), [], 'unexpected history cards expose no edit/delete actions');
  assert.ok(textContent(unexpectedCard).includes('本单预期/交货明细找不到它也先按实际收货登记'));
  assert.ok(textContent(unexpectedCard).includes('清点完毕会自动生成计划外异常'));
});

test('CLOSED renders no editing controls and every editing action stays inside an OPEN-only conditional scope', () => {
  const allActions = new Set(elements.flatMap(eventAttributes));
  assert.deepEqual(
    [...allActions].sort(),
    [...READ_ONLY_ACTIONS, ...EDIT_ACTIONS].sort(),
    'every event handler is classified as read-only or editing',
  );

  const openData = renderData({ open: true });
  const closedData = renderData({ open: false });
  const fullOpenData = {
    ...openData,
    uploadError: '上传失败',
    pendingPhotoPath: '/tmp/166.jpg',
    scanMessage: '请选择',
    registrationSuccess: '登记成功',
    draftPhotos: [{ photo_id: 'draft-166', recognition_label: '草稿' }],
    ocrCandidates: [{ key: 'candidate-166' }],
  };
  const openActions = actionsIn(elements, fullOpenData);
  const closedActions = actionsIn(elements, closedData);
  for (const action of ['onCloseSession', 'onTakeLabelPhoto', 'onManualLookupConfirm', 'onManualTargetTap']) {
    assert.ok(openActions.includes(action), `OPEN renders ${action}`);
  }
  assert.ok(closedActions.length > 0, 'CLOSED still renders the return controls');
  assert.equal(closedActions.every((action) => action === 'onBackToList'), true);
  for (const action of closedActions) {
    assert.equal(READ_ONLY_ACTIONS.has(action), true, `CLOSED only exposes read-only ${action}`);
    assert.equal(EDIT_ACTIONS.has(action), false, `CLOSED does not expose editing ${action}`);
  }

  for (const node of elements) {
    for (const action of eventAttributes(node)) {
      if (!EDIT_ACTIONS.has(action)) continue;
      const hasOpenOnlyAncestor = (() => {
        for (let ancestor = node; ancestor; ancestor = ancestor.parent) {
          const condition = ancestor.attrs['wx:if'];
          if (typeof condition !== 'string') continue;
          if (!condition.includes('countSession.is_open')) continue;
          if (
            Boolean(evaluate(condition, openData, {}))
            && !Boolean(evaluate(condition, closedData, {}))
          ) return true;
        }
        return false;
      })();
      assert.equal(
        hasOpenOnlyAncestor,
        true,
        `${action} is structurally confined to an OPEN-only conditional scope`,
      );
    }
  }
});
