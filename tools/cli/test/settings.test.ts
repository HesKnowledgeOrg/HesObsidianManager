import { describe, expect, it } from 'vitest';
import { decideSettings } from '../src/settings-merge.js';

const template = { keys: ['format', 'weekStart'], values: { format: 'yyyy-MM-dd', weekStart: 'monday' } };

describe('decideSettings', () => {
  it('seed 只在没有 data.json 时写入整份 values', () => {
    const created = decideSettings({
      id: 'alpha',
      policy: 'seed',
      template,
      data: { exists: false, invalid: false, value: undefined },
    });
    expect(created).toMatchObject({ kind: 'settings', next: template.values });
    expect(created.kind === 'settings' ? created.snapshot : undefined).toBeUndefined();

    const existing = decideSettings({
      id: 'alpha',
      policy: 'seed',
      template,
      data: { exists: true, invalid: false, value: { format: 'local' } },
    });
    expect(existing).toEqual({ kind: 'none', notices: [] });
  });

  it('没有快照时用模板覆盖列出的键，并保留本地其余键', () => {
    const decision = decideSettings({
      id: 'alpha',
      policy: 'managed',
      template,
      data: { exists: true, invalid: false, value: { format: 'local', extra: 1 } },
    });
    expect(decision).toMatchObject({
      kind: 'settings',
      next: { format: 'yyyy-MM-dd', extra: 1, weekStart: 'monday' },
      snapshot: { format: 'yyyy-MM-dd', weekStart: 'monday' },
    });
  });

  it('模板变化且本地未变时写入，本地变化且模板未变时保留', () => {
    const updated = decideSettings({
      id: 'alpha',
      policy: 'managed',
      template: { ...template, values: { ...template.values, format: 'dd/MM/yyyy' } },
      data: { exists: true, invalid: false, value: { format: 'yyyy-MM-dd', weekStart: 'monday', extra: true } },
      snapshot: { format: 'yyyy-MM-dd', weekStart: 'monday' },
    });
    expect(updated).toMatchObject({
      kind: 'settings',
      next: { format: 'dd/MM/yyyy', weekStart: 'monday', extra: true },
      snapshot: { format: 'dd/MM/yyyy', weekStart: 'monday' },
    });

    const drifted = decideSettings({
      id: 'alpha',
      policy: 'managed',
      template,
      data: { exists: true, invalid: false, value: { format: 'local', weekStart: 'monday' } },
      snapshot: { format: 'yyyy-MM-dd', weekStart: 'monday' },
    });
    expect(drifted.kind).toBe('none');
    expect(drifted.notices[0]).toContain('format');
  });

  it('同一个键两边都改了时不返回写入内容', () => {
    const decision = decideSettings({
      id: 'alpha',
      policy: 'managed',
      template: { ...template, values: { format: 'template', weekStart: 'sunday' } },
      data: { exists: true, invalid: false, value: { format: 'local', weekStart: 'monday' } },
      snapshot: { format: 'yyyy-MM-dd', weekStart: 'monday' },
    });
    expect(decision.kind).toBe('conflict');
    expect(decision.kind === 'conflict' ? decision.detail : '').toContain('format');
  });

  it('data.json 不是对象时跳过', () => {
    const decision = decideSettings({
      id: 'alpha',
      policy: 'managed',
      template,
      data: { exists: true, invalid: false, value: [] },
    });
    expect(decision.kind).toBe('none');
    expect(decision.notices[0]).toContain('不是对象');
  });
});
