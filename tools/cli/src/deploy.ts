import fs from 'node:fs/promises';
import { AppError } from './errors.js';
import { buildPlan, formatPlan, writeActions } from './plan.js';
import { resolveProfile, type LoadedRegistry } from './registry.js';
import { applySurface, prepareSurface } from './surface-run.js';
import type { FileDownloader, PlanItem, VaultState } from './types.js';
import {
  filesToHash,
  nextEnabled,
  readPluginData,
  readVaultView,
  sameList,
  verifyRelease,
  writeEnabled,
  writePluginData,
  writePluginFiles,
} from './vault.js';

export interface DeployInput {
  mode: 'diff' | 'apply' | 'check';
  registry: LoadedRegistry;
  vault: { id: string; path: string; profile: string };
  obsidianVersion?: string;
  installedByTool: readonly string[];
  settingsSnapshots?: Record<string, Record<string, unknown>>;
  vaultState?: VaultState;
  download: FileDownloader;
  isVaultBusy: (vaultPath: string) => Promise<{ busy: boolean; warning?: string }>;
  log: (line: string) => void;
}

export interface DeployResult {
  exitCode: number;
  installedByTool: string[];
  settingsSnapshots: Record<string, Record<string, unknown>>;
  vaultState: VaultState;
}

async function ensureVault(vaultPath: string): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(vaultPath);
  } catch {
    throw new AppError(`Vault 目录不存在: ${vaultPath}`);
  }
  if (!stat.isDirectory()) throw new AppError(`Vault 路径不是目录: ${vaultPath}`);
}

function deferredLabel(enableList: boolean, settings: boolean): string {
  if (enableList && settings) return '启用列表和插件配置';
  if (enableList) return '启用列表';
  return '插件配置';
}

export async function deployVault(input: DeployInput): Promise<DeployResult> {
  await ensureVault(input.vault.path);
  const resolved = resolveProfile(input.vault.profile, input.registry.profiles);
  const view = await readVaultView(input.vault.path, filesToHash(input.registry.lock.plugins, resolved.keys()));
  const pluginData = new Map<string, Awaited<ReturnType<typeof readPluginData>>>();
  for (const id of resolved.keys()) {
    const plugin = input.registry.plugins.get(id);
    if (!plugin || plugin.settings === 'off') continue;
    pluginData.set(id, await readPluginData(input.vault.path, id));
  }
  const snapshots = input.settingsSnapshots ?? input.vaultState?.settings ?? {};
  const previousRetired = input.vaultState?.retiredPlugins ?? [];
  const plan = buildPlan({
    resolved,
    plugins: input.registry.plugins,
    lock: input.registry.lock,
    view,
    installedByTool: input.installedByTool,
    retiredPlugins: previousRetired,
    obsidianVersion: input.obsidianVersion,
    templates: input.registry.settings,
    pluginData,
    settingsSnapshots: snapshots,
  });
  const previous = input.vaultState ?? { installedByTool: [...input.installedByTool], settings: snapshots };
  const prepared = await prepareSurface({
    registry: input.registry,
    profile: input.vault.profile,
    vaultPath: input.vault.path,
    state: previous,
    obsidianVersion: input.obsidianVersion,
  });
  const merged = {
    items: [...plan.items, ...prepared.plan.items],
    notices: [...plan.notices, ...prepared.plan.notices],
  };
  input.log(formatPlan(input.vault.id, input.vault.profile, merged, input.mode));
  const writes = writeActions(merged);
  const done = (exitCode: number, installedByTool: string[], settingsSnapshots: Record<string, Record<string, unknown>>, vaultState: VaultState): DeployResult => {
    const next: VaultState = { ...vaultState, installedByTool };
    if (!next.settings || Object.keys(next.settings).length === 0) delete next.settings;
    return { exitCode, installedByTool, settingsSnapshots, vaultState: next };
  };
  if (input.mode !== 'apply') {
    const hasAhead = merged.items.some((item) => item.action === 'ahead');
    return done(writes.length > 0 || hasAhead ? 1 : 0, [...input.installedByTool], snapshots, previous);
  }
  if (writes.length === 0) {
    const surface = await applySurface({
      registry: input.registry,
      vaultPath: input.vault.path,
      prepared,
      previous,
      busy: false,
      download: input.download,
      log: input.log,
    });
    return done(surface.failed === 0 ? 0 : 1, [...input.installedByTool], snapshots, {
      ...surface.state,
      settings: Object.keys(snapshots).length > 0 ? snapshots : undefined,
    });
  }

  const installed = [...input.installedByTool];
  const failed = new Set<string>();
  const fileItems = writes.filter((item) => item.action === 'install' || item.action === 'restore');
  const fileIds = [...new Set(fileItems.map((item) => item.id))];
  for (const id of fileIds) {
    const entry = input.registry.lock.plugins[id];
    const install = fileItems.some((item) => item.id === id && item.action === 'install');
    if (!entry) {
      failed.add(id);
      input.log(`${id}  失败  缺少锁记录`);
      continue;
    }
    try {
      const files: Record<string, Buffer> = {};
      for (const fileName of Object.keys(entry.files)) {
        files[fileName] = await input.download(entry.repo, entry.version, fileName);
      }
      verifyRelease(id, files, entry);
      await writePluginFiles(input.vault.path, id, files);
      if (install && !installed.includes(id)) installed.push(id);
    } catch (error) {
      failed.add(id);
      const message = error instanceof Error ? error.message : String(error);
      input.log(`${id}  失败  ${message}`);
    }
  }

  const listChanges = writes.filter(
    (item): item is PlanItem & { action: 'enable' | 'disable' | 'retire' } =>
      (item.action === 'enable' || item.action === 'disable' || item.action === 'retire') && !failed.has(item.id),
  );
  const settingsChanges = writes.filter((item) => item.action === 'settings' && !failed.has(item.id) && item.settings);
  const surfaceJson =
    prepared.plan.snippetList !== undefined ||
    prepared.plan.cssThemeWrite !== undefined ||
    prepared.plan.hotkeyMutations.length > 0;
  const pluginJson = listChanges.length > 0 || settingsChanges.length > 0;
  let busy = false;
  if (pluginJson || surfaceJson) {
    const vaultBusy = await input.isVaultBusy(input.vault.path);
    if (vaultBusy.warning) input.log(vaultBusy.warning);
    busy = vaultBusy.busy;
  }
  const surface = await applySurface({
    registry: input.registry,
    vaultPath: input.vault.path,
    prepared,
    previous: { ...previous, installedByTool: installed },
    busy,
    download: input.download,
    log: input.log,
  });
  if (busy && pluginJson) {
    const wroteFiles = fileIds.some((id) => !failed.has(id));
    const label = deferredLabel(listChanges.length > 0, settingsChanges.length > 0);
    input.log(
      wroteFiles
        ? `Obsidian 正在使用此 Vault。插件文件已处理，${label}留到关闭后再执行。`
        : `Obsidian 正在使用此 Vault，${label}未修改。`,
    );
    const total = failed.size + surface.failed;
    input.log(total === 0 ? '已写入。' : `${total} 项未能写入。`);
    return done(total === 0 ? 0 : 1, installed, snapshots, surface.state);
  }
  const nextRetiredPlugins = new Set(previousRetired.filter((id) => !resolved.has(id)));
  if (!busy && listChanges.length > 0) {
    const next = nextEnabled(view.enabled, listChanges);
    if (!sameList(view.enabled, next)) await writeEnabled(input.vault.path, next);
    for (const change of listChanges) {
      if (change.action === 'retire') nextRetiredPlugins.add(change.id);
    }
  }
  const nextSnapshots: Record<string, Record<string, unknown>> = { ...snapshots };
  if (!busy) {
    for (const item of settingsChanges) {
      const payload = item.settings;
      if (!payload) continue;
      try {
        await writePluginData(input.vault.path, item.id, payload.next);
        if (payload.snapshot) nextSnapshots[item.id] = payload.snapshot;
      } catch (error) {
        failed.add(item.id);
        const message = error instanceof Error ? error.message : String(error);
        input.log(`${item.id}  失败  ${message}`);
      }
    }
  }
  const total = failed.size + surface.failed;
  input.log(total === 0 ? '已写入。' : `${total} 项未能写入。`);
  const savedSettings = Object.keys(nextSnapshots).length > 0 ? nextSnapshots : undefined;
  const savedState: VaultState = { ...surface.state, settings: savedSettings };
  if (nextRetiredPlugins.size > 0) savedState.retiredPlugins = [...nextRetiredPlugins].sort();
  else delete savedState.retiredPlugins;
  return done(total === 0 ? 0 : 1, installed, nextSnapshots, savedState);
}
