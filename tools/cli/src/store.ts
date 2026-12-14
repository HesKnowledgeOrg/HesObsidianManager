import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { readJson, writeJsonAtomic } from './json-file.js';
import { samePath } from './paths.js';
import type { HotkeyChord, HotkeyModifier, LocalConfig, LocalState, RegistryBinding, VaultBinding, VaultState } from './types.js';

const MODIFIERS = new Set<HotkeyModifier>(['Alt', 'Ctrl', 'Meta', 'Mod', 'Shift']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asSnapshots(value: unknown): Record<string, Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  const snapshots: Record<string, Record<string, unknown>> = {};
  for (const [id, snapshot] of Object.entries(value)) {
    if (isRecord(snapshot)) snapshots[id] = snapshot;
  }
  return Object.keys(snapshots).length > 0 ? snapshots : undefined;
}

function asStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string');
  return items.length > 0 ? items : undefined;
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const map: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') map[key] = item;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function asChord(value: unknown): HotkeyChord | undefined {
  if (!isRecord(value) || typeof value.key !== 'string' || !Array.isArray(value.modifiers)) return undefined;
  const modifiers: HotkeyModifier[] = [];
  for (const modifier of value.modifiers) {
    if (typeof modifier !== 'string' || !MODIFIERS.has(modifier as HotkeyModifier) || modifiers.includes(modifier as HotkeyModifier)) return undefined;
    modifiers.push(modifier as HotkeyModifier);
  }
  return { modifiers, key: value.key };
}

function asHotkeys(value: unknown): Record<string, HotkeyChord[]> | undefined {
  if (!isRecord(value)) return undefined;
  const map: Record<string, HotkeyChord[]> = {};
  for (const [id, chords] of Object.entries(value)) {
    if (!Array.isArray(chords) || chords.length > 8) continue;
    const parsed: HotkeyChord[] = [];
    let ok = true;
    for (const chord of chords) {
      const item = asChord(chord);
      if (!item) {
        ok = false;
        break;
      }
      parsed.push(item);
    }
    if (ok) map[id] = parsed;
  }
  return Object.keys(map).length > 0 ? map : undefined;
}

function asVault(value: unknown, file: string, index: number): VaultBinding {
  if (!isRecord(value)) throw new AppError(`${file} 的 vaults[${index}] 不是对象`);
  const id = value.id;
  const vaultPath = value.path;
  const profile = value.profile;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new AppError(`${file} 的 vault id 无效`);
  }
  if (typeof vaultPath !== 'string' || vaultPath.trim() === '') {
    throw new AppError(`${file} 的 Vault ${id} 缺少 path`);
  }
  if (typeof profile !== 'string' || !/^[A-Za-z0-9_-]+$/.test(profile)) {
    throw new AppError(`${file} 的 Vault ${id} 的 profile 无效`);
  }
  if (value.registry !== undefined && (typeof value.registry !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value.registry))) {
    throw new AppError(`${file} 的 Vault ${id} 的 registry 无效`);
  }
  return {
    id,
    path: path.resolve(vaultPath),
    profile,
    registry: typeof value.registry === 'string' ? value.registry : '',
  };
}

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export { samePath };

export function registryIdFromPath(registryPath: string): string {
  const base = path.basename(path.resolve(registryPath));
  return ID_PATTERN.test(base) ? base : 'main';
}

function asRegistry(value: unknown, file: string, index: number): RegistryBinding {
  if (!isRecord(value)) throw new AppError(`${file} 的 registries[${index}] 不是对象`);
  const id = value.id;
  const registryPath = value.path;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new AppError(`${file} 的仓库 id 无效`);
  if (typeof registryPath !== 'string' || registryPath.trim() === '') throw new AppError(`${file} 的仓库 ${id} 缺少 path`);
  return { id, path: path.resolve(registryPath) };
}

export function configPath(configDir: string): string {
  return path.join(configDir, 'config.json');
}

export function statePath(configDir: string): string {
  return path.join(configDir, 'state.json');
}

export function vaultStatePath(vaultPath: string): string {
  return path.join(vaultPath, '.obsidian', 'hom-state.json');
}

function parseVaultState(value: unknown, label: string): VaultState {
  if (!isRecord(value)) throw new AppError(`${label} 不是对象`);
  if (
    value.installedByTool !== undefined &&
    (!Array.isArray(value.installedByTool) || value.installedByTool.some((item) => typeof item !== 'string'))
  ) {
    throw new AppError(`${label} 的 installedByTool 无效`);
  }
  const installed = Array.isArray(value.installedByTool) ? (value.installedByTool as string[]) : [];
  const settings = asSnapshots(value.settings);
  const next: VaultState = { installedByTool: installed };
  const retiredPlugins = asStringList(value.retiredPlugins);
  const retiredSnippets = asStringList(value.retiredSnippets);
  if (retiredPlugins) next.retiredPlugins = retiredPlugins;
  if (settings) next.settings = settings;
  const themes = asStringList(value.installedThemes);
  const snippets = asStringList(value.installedSnippets);
  const hashes = asStringMap(value.snippets);
  const hotkeys = asHotkeys(value.hotkeys);
  if (themes) next.installedThemes = themes;
  if (snippets) next.installedSnippets = snippets;
  if (retiredSnippets) next.retiredSnippets = retiredSnippets;
  if (hashes) next.snippets = hashes;
  if (hotkeys) next.hotkeys = hotkeys;
  if (typeof value.cssTheme === 'string') next.cssTheme = value.cssTheme;
  return next;
}

export async function loadConfig(configDir: string): Promise<LocalConfig> {
  const file = configPath(configDir);
  const raw = await readJson(file);
  if (!isRecord(raw) || !Array.isArray(raw.vaults)) throw new AppError(`${file} 格式无效`);
  if (raw.obsidianVersion !== undefined && typeof raw.obsidianVersion !== 'string') {
    throw new AppError(`${file} 的 obsidianVersion 无效`);
  }
  let registries: RegistryBinding[];
  if (Array.isArray(raw.registries)) {
    registries = raw.registries.map((entry, index) => asRegistry(entry, file, index));
  } else if (typeof raw.registry === 'string' && raw.registry.trim() !== '') {
    const registryPath = path.resolve(raw.registry);
    registries = [{ id: registryIdFromPath(registryPath), path: registryPath }];
  } else {
    throw new AppError(`${file} 格式无效`);
  }
  const registryIds = new Set<string>();
  for (const registry of registries) {
    if (registryIds.has(registry.id)) throw new AppError(`${file} 中仓库 id 重复: ${registry.id}`);
    registryIds.add(registry.id);
    if (registries.some((other) => other.id !== registry.id && samePath(other.path, registry.path))) {
      throw new AppError(`${file} 中仓库路径重复: ${registry.path}`);
    }
  }
  const vaults = raw.vaults.map((entry, index) => asVault(entry, file, index));
  const ids = new Set<string>();
  for (const vault of vaults) {
    if (ids.has(vault.id)) throw new AppError(`${file} 中 Vault id 重复: ${vault.id}`);
    ids.add(vault.id);
    if (vault.registry === '') {
      if (registries.length !== 1) throw new AppError(`${file} 的 Vault ${vault.id} 缺少 registry`);
      vault.registry = registries[0]?.id ?? '';
    }
    if (!registryIds.has(vault.registry)) throw new AppError(`${file} 的 Vault ${vault.id} 指向未知仓库: ${vault.registry}`);
  }
  const config: LocalConfig = { registries, vaults };
  if (typeof raw.obsidianVersion === 'string' && raw.obsidianVersion.trim() !== '') {
    config.obsidianVersion = raw.obsidianVersion.trim();
  }
  return config;
}

export function selectRegistry(
  config: LocalConfig,
  options: { name?: string; vault?: VaultBinding; inside?: string },
): RegistryBinding {
  if (options.name) {
    const found = config.registries.find((item) => item.id === options.name);
    if (!found) throw new AppError(`配置中没有仓库: ${options.name}`);
    if (options.vault && options.vault.registry !== found.id) {
      throw new AppError(`Vault ${options.vault.id} 属于仓库 ${options.vault.registry}`);
    }
    return found;
  }
  if (options.vault) {
    const found = config.registries.find((item) => item.id === options.vault?.registry);
    if (!found) throw new AppError(`配置中没有仓库: ${options.vault.registry}`);
    return found;
  }
  if (options.inside) {
    const found = config.registries.find((item) => samePath(item.path, options.inside ?? ''));
    if (found) return found;
  }
  if (config.registries.length === 1) {
    const only = config.registries[0];
    if (only) return only;
  }
  if (config.registries.length === 0) throw new AppError('配置中还没有仓库，请先 init');
  throw new AppError('有多个仓库，请指定 --registry');
}

export function selectVault(config: LocalConfig, vaultId: string | undefined): VaultBinding {
  if (vaultId) {
    const found = config.vaults.find((vault) => vault.id === vaultId);
    if (!found) throw new AppError(`配置中没有 Vault: ${vaultId}`);
    return found;
  }
  if (config.vaults.length === 1) return config.vaults[0] as VaultBinding;
  if (config.vaults.length === 0) throw new AppError('配置中还没有 Vault，请先 init');
  throw new AppError('有多个 Vault，请指定 --vault');
}

export async function loadState(configDir: string): Promise<LocalState> {
  const file = statePath(configDir);
  try {
    await fs.access(file);
  } catch {
    return { vaults: {} };
  }
  const raw = await readJson(file);
  // 状态里记录着所有权和快照。结构不对时不能当成空状态，否则下次 apply 会按“没有快照”覆盖本地配置。
  if (!isRecord(raw) || !isRecord(raw.vaults)) {
    throw new AppError(`${file} 格式无效。请修复或备份后删除该文件再试。`);
  }
  const vaults: Record<string, VaultState> = {};
  for (const [id, value] of Object.entries(raw.vaults)) {
    vaults[id] = parseVaultState(value, `${file} 中 Vault ${id} 的状态`);
  }
  return { vaults };
}

/** 优先读取 Vault 内随 Vault 同步的状态文件（.obsidian/hom-state.json），不存在时回退到本机 state.json。 */
export async function loadVaultState(vaultPath: string, configDir?: string, vaultId?: string): Promise<VaultState> {
  const file = vaultStatePath(vaultPath);
  let exists = false;
  try {
    await fs.access(file);
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    const raw = await readJson(file);
    return parseVaultState(raw, file);
  }
  if (configDir && vaultId) {
    const local = await loadState(configDir);
    return local.vaults[vaultId] ?? { installedByTool: [] };
  }
  return { installedByTool: [] };
}

export async function saveVaultState(vaultPath: string, state: VaultState): Promise<void> {
  await writeJsonAtomic(vaultStatePath(vaultPath), state);
}

export async function saveState(configDir: string, state: LocalState): Promise<void> {
  await writeJsonAtomic(statePath(configDir), state);
}

export async function saveConfig(configDir: string, config: LocalConfig): Promise<void> {
  await writeJsonAtomic(configPath(configDir), config);
}
