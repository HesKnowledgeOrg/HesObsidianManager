import type { PluginDataFile, SettingsPolicy, SettingsTemplate } from './types.js';

export type SettingsDecision =
  | { kind: 'none'; notices: string[] }
  | {
      kind: 'settings';
      detail: string;
      notices: string[];
      next: Record<string, unknown>;
      snapshot?: Record<string, unknown>;
    }
  | { kind: 'conflict'; detail: string; notices: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length || leftKeys.some((key, index) => key !== rightKeys[index])) return false;
    return leftKeys.every((key) => deepEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
  }
  return false;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function decideSettings(input: {
  id: string;
  policy: Exclude<SettingsPolicy, 'off'>;
  template: SettingsTemplate;
  data: PluginDataFile;
  snapshot?: Record<string, unknown>;
}): SettingsDecision {
  if (input.data.exists && (input.data.invalid || !isRecord(input.data.value))) {
    return { kind: 'none', notices: [`${input.id} 的 data.json 不是对象，已跳过配置。`] };
  }
  if (input.policy === 'seed') {
    if (input.data.exists) return { kind: 'none', notices: [] };
    return {
      kind: 'settings',
      detail: '新建 data.json',
      notices: [],
      next: cloneJson(input.template.values),
    };
  }

  const missing = input.template.keys.filter((key) => !hasOwn(input.template.values, key));
  if (missing.length > 0) {
    return { kind: 'none', notices: [`${input.id} 的配置模板缺少 ${missing.join(', ')}，已跳过配置。`] };
  }

  const local = input.data.exists && isRecord(input.data.value) ? input.data.value : undefined;
  const conflicts: string[] = [];
  const toWrite: string[] = [];
  const drifts: string[] = [];
  for (const key of input.template.keys) {
    const desired = input.template.values[key];
    const baseHas = input.snapshot !== undefined && hasOwn(input.snapshot, key);
    if (!baseHas) {
      toWrite.push(key);
      continue;
    }
    const baseValue = input.snapshot?.[key];
    const templateChanged = !deepEqual(desired, baseValue);
    const localHas = local !== undefined && hasOwn(local, key);
    const localChanged = !localHas || !deepEqual(local[key], baseValue);
    if (templateChanged && localChanged) conflicts.push(key);
    else if (templateChanged) toWrite.push(key);
    else if (localChanged) drifts.push(key);
  }

  if (conflicts.length > 0) {
    return { kind: 'conflict', detail: `${conflicts.join(', ')} 两边都已修改`, notices: [] };
  }
  const driftNotice =
    drifts.length > 0 ? [`${input.id} 的 ${drifts.join(', ')} 已偏离模板，保留 Vault 中的值。`] : [];
  if (toWrite.length === 0) return { kind: 'none', notices: driftNotice };

  const next: Record<string, unknown> = local ? cloneJson(local) : {};
  const snapshot: Record<string, unknown> = {};
  for (const key of input.template.keys) {
    if (toWrite.includes(key)) {
      next[key] = cloneJson(input.template.values[key]);
      snapshot[key] = cloneJson(input.template.values[key]);
    } else if (input.snapshot !== undefined && hasOwn(input.snapshot, key)) {
      snapshot[key] = cloneJson(input.snapshot[key]);
    }
  }
  return { kind: 'settings', detail: `写入 ${toWrite.join(', ')}`, notices: driftNotice, next, snapshot };
}
