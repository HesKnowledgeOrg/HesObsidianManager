import { AppError } from './errors.js';
import { decideSettings } from './settings-merge.js';
import type {
  LockFile,
  Plan,
  PlanItem,
  PluginDataFile,
  PluginRecord,
  SettingsTemplate,
  VaultView,
} from './types.js';

const WRITE_ACTIONS = new Set([
  'install',
  'restore',
  'enable',
  'disable',
  'retire',
  'settings',
  'snippet',
  'snippet-on',
  'snippet-off',
  'hotkey',
  'forget',
  'theme',
  'css-theme',
]);

export function compareVersions(left: string, right: string): number {
  const a = left.split('.').map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : 0));
  const b = right.split('.').map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : 0));
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

export function writeActions(plan: Plan): PlanItem[] {
  return plan.items.filter((item) => WRITE_ACTIONS.has(item.action));
}

export function buildPlan(input: {
  resolved: Map<string, boolean>;
  plugins: Map<string, PluginRecord>;
  lock: LockFile;
  view: VaultView;
  installedByTool: readonly string[];
  retiredPlugins?: readonly string[];
  obsidianVersion?: string;
  templates?: Map<string, SettingsTemplate>;
  pluginData?: Map<string, PluginDataFile>;
  settingsSnapshots?: Record<string, Record<string, unknown>>;
}): Plan {
  const missing: string[] = [];
  for (const id of input.resolved.keys()) {
    const plugin = input.plugins.get(id);
    const locked = input.lock.plugins[id];
    if (!plugin) missing.push(`${id} 缺少清单`);
    else if (!locked) missing.push(`${id} 缺少锁记录`);
    else if (locked.repo !== plugin.repo) missing.push(`${id} 的锁仓库与清单不一致`);
  }
  if (missing.length > 0) {
    throw new AppError(missing.join('；'));
  }

  const items: PlanItem[] = [];
  const notices: string[] = [];
  const templates = input.templates ?? new Map<string, SettingsTemplate>();
  const pluginData = input.pluginData ?? new Map<string, PluginDataFile>();
  const snapshots = input.settingsSnapshots ?? {};
  if (!input.obsidianVersion) {
    notices.push('未配置 obsidianVersion，已跳过 minAppVersion 检查。');
  }

  const enabled = new Set(input.view.enabled);
  for (const [id, shouldEnable] of input.resolved) {
    const locked = input.lock.plugins[id];
    if (!locked) continue;
    if (input.obsidianVersion && compareVersions(input.obsidianVersion, locked.minAppVersion) < 0) {
      items.push({
        id,
        action: 'blocked',
        detail: `本机 Obsidian ${input.obsidianVersion} 低于 minAppVersion ${locked.minAppVersion}`,
      });
      continue;
    }
    const dirExists = input.view.dirs.has(id);
    const have = input.view.hashes.get(id) ?? new Map<string, string>();
    const mismatched = Object.keys(locked.files).filter((fileName) => have.get(fileName) !== locked.files[fileName]?.sha256);
    if (!dirExists) items.push({ id, action: 'install', detail: '未安装' });
    else if (mismatched.length > 0) {
      const localVersion = input.view.versions?.get(id);
      if (localVersion && compareVersions(localVersion, locked.version) > 0) {
        items.push({
          id,
          action: 'ahead',
          detail: `本地版本 ${localVersion} 高于锁版本 ${locked.version}，已跳过还原（可用 hom update ${id} --from-vault 接纳）`,
        });
      } else {
        items.push({ id, action: 'restore', detail: `哈希不符: ${mismatched.join(', ')}` });
      }
    }
    if (shouldEnable && !enabled.has(id)) items.push({ id, action: 'enable', detail: '未启用' });
    if (!shouldEnable && enabled.has(id)) items.push({ id, action: 'disable', detail: '应禁用' });
    const plugin = input.plugins.get(id);
    if (!plugin || plugin.settings === 'off') continue;
    const template = templates.get(id);
    if (!template) {
      notices.push(`${id} 的 settings 为 ${plugin.settings}，缺少配置模板，已跳过配置。`);
      continue;
    }
    const decision = decideSettings({
      id,
      policy: plugin.settings,
      template,
      data: pluginData.get(id) ?? { exists: false, invalid: false, value: undefined },
      snapshot: snapshots[id],
    });
    notices.push(...decision.notices);
    if (decision.kind === 'settings') {
      items.push({
        id,
        action: 'settings',
        detail: decision.detail,
        settings: { next: decision.next, snapshot: decision.snapshot },
      });
    } else if (decision.kind === 'conflict') {
      items.push({ id, action: 'conflict', detail: decision.detail });
    }
  }

  const managed = new Set(input.resolved.keys());
  const retired = new Set(input.retiredPlugins ?? []);
  const seen = new Set<string>([...input.view.dirs, ...input.view.enabled, ...input.installedByTool]);
  for (const id of [...seen].sort()) {
    if (managed.has(id)) continue;
    if (input.installedByTool.includes(id)) {
      if (enabled.has(id) && !retired.has(id)) {
        items.push({ id, action: 'retire', detail: '已不在 Profile，仍在启用列表中' });
      }
      continue;
    }
    if (input.view.dirs.has(id) || enabled.has(id)) {
      items.push({ id, action: 'keep', detail: '本地插件，不修改' });
    }
  }

  return { items, notices };
}

export function formatPlan(vaultId: string, profile: string, plan: Plan, mode: 'diff' | 'apply' | 'check'): string {
  const lines = [`${vaultId} / ${profile}`];
  for (const notice of plan.notices) lines.push(notice);
  for (const item of plan.items) {
    lines.push(item.detail ? `  ${item.id}  ${item.action}  ${item.detail}` : `  ${item.id}  ${item.action}`);
  }
  const count = writeActions(plan).length;
  const conflicts = plan.items.filter((item) => item.action === 'conflict').length;
  const ahead = plan.items.filter((item) => item.action === 'ahead').length;
  if (mode === 'check') lines.push(count === 0 && ahead === 0 ? '与 Profile 一致。' : `发现 ${count + ahead} 处不一致。`);
  else lines.push(count === 0 ? '无变更。' : `${count} 项待写入。`);
  if (ahead > 0) lines.push(`${ahead} 项本地版本高于锁，apply 默认跳过还原。`);
  if (conflicts > 0) lines.push(`${conflicts} 处存在冲突，对应条目保持原样。`);
  return lines.join('\n');
}
