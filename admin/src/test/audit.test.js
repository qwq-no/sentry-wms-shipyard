import { describe, it, expect } from 'vitest';
import {
  ACTION_CATEGORY,
  ACTION_VALUES,
  AUDIT_ENTITY_TYPES,
  LEGACY_ACTION_VALUES,
  SHIPYARD_ACTION_VALUES,
  auditActionCategory,
  auditActionTagClass,
  extractAuditBusinessId,
  parseAuditDetails,
} from '../audit.js';
import zh from '../i18n/zh-CN.json';
import en from '../i18n/en.json';

describe('audit presentation helpers', () => {
  it('covers every shipyard action constant and keeps legacy actions', () => {
    expect(SHIPYARD_ACTION_VALUES).toHaveLength(40);
    expect(new Set(SHIPYARD_ACTION_VALUES).size).toBe(SHIPYARD_ACTION_VALUES.length);
    expect(SHIPYARD_ACTION_VALUES.filter(
      (action) => LEGACY_ACTION_VALUES.includes(action),
    )).toEqual([]);
    expect(ACTION_VALUES).toEqual(
      [...SHIPYARD_ACTION_VALUES, ...LEGACY_ACTION_VALUES].sort(),
    );
  });

  it('labels every known action and entity in both language packs', () => {
    for (const action of ACTION_VALUES) {
      expect(ACTION_CATEGORY[action]).toBeTruthy();
      expect(zh.audit.actions[action]).toBeTruthy();
      expect(en.audit.actions[action]).toBeTruthy();
    }
    for (const entity of AUDIT_ENTITY_TYPES) {
      expect(zh.audit.entities[entity]).toBeTruthy();
      expect(en.audit.entities[entity]).toBeTruthy();
    }
  });

  it('labels the B94 pallet-plan action in both languages', () => {
    expect(ACTION_CATEGORY.SHIPYARD_TICKET_PALLET_PLAN_UPDATED).toBe('config');
    expect(zh.audit.actions.SHIPYARD_TICKET_PALLET_PLAN_UPDATED).toBe('维护预计托盘');
    expect(en.audit.actions.SHIPYARD_TICKET_PALLET_PLAN_UPDATED).toBe('Pallet plan updated');
  });

  it('uses a safe tag class for unknown actions', () => {
    expect(auditActionTagClass('SHIPYARD_TICKET_RECEIVED')).toBe('tag-info');
    expect(auditActionTagClass('FUTURE_ACTION')).toBe('tag-gray');
    expect(auditActionCategory('FUTURE_ACTION')).toBe('config');
  });

  it('extracts business identifiers from details in priority order', () => {
    expect(extractAuditBusinessId({
      manifest_no: 'IN-1',
      ticket_no: 'SY-1',
    })).toBe('SY-1');
    expect(extractAuditBusinessId({
      manifest_no: 'IN-1',
      outbound_order_no: 'OUT-1',
    })).toBe('IN-1');
    expect(extractAuditBusinessId({ outbound_order_no: 'OUT-1' })).toBe('OUT-1');
    expect(extractAuditBusinessId({
      after: { ship_no: 'H9909' },
    })).toBe('H9909');
    expect(extractAuditBusinessId({
      applied: [{ ticket_no: 'SY-2', on_hand_quantity: '5.000' }],
    })).toBe('SY-2');
    expect(extractAuditBusinessId({ ticket_no: null, manifest_no: 'IN-2' })).toBe('IN-2');
    expect(extractAuditBusinessId('not-json')).toBeNull();
    expect(extractAuditBusinessId({ entity_id: 0 })).toBeNull();
  });

  it('parses JSON details and tolerates missing payloads', () => {
    expect(parseAuditDetails('{"ticket_no":"SY-1"}')).toEqual({ ticket_no: 'SY-1' });
    expect(parseAuditDetails({ manifest_no: 'IN-1' })).toEqual({ manifest_no: 'IN-1' });
    expect(parseAuditDetails(null)).toBeNull();
    expect(parseAuditDetails('{bad')).toBeNull();
  });
});
