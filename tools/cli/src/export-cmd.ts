import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { fetchCommunityIndex } from './github-api.js';
import { sha256 } from './hash.js';
import { readJson, writeBufferAtomic, writeJsonAtomic } from './json-file.js';
import { formatErrors, layerRoot, loadSchemas, resolveHotkeyName, resolveHotkeys, resolveSnippets, type LoadedRegistry } from './registry.js';
import { deepEqual } from './settings-merge.js';
import { canonicalizeChords, sameChords } from './surface.js';
import { readHotkeys } from './surface-io.js';
import type { HotkeyDocument, VaultState } from './types.js';
import { errorCode, errorMessage, isRecord } from './util.js';
import { assertPluginId } from './vault.js';

const SECRET_KEY = /token|secret|password|api[-_]?key|credential|private[-_]?key|auth|cookie|session|webhook|access[-_]?key/i;

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

function findNestedSecretKey(value: unknown, prefix = ''): string | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findNestedSecretKey(value[i], `${prefix}[${i}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [k, v] of Object.entries(value)) {
    const label = prefix ? `${prefix}.${k}` : k;
    if (isSecretKey(k)) return label;
    const nested = findNestedSecretKey(v, label);
    if (nested) return nested;
  }
  return undefined;
}

function cloneState(state?: VaultState): VaultState {
  const next: VaultState = { installedByTool: [...(state?.installedByTool ?? [])] };
  if (state?.retiredPlugins) next.retiredPlugins = [...state.retiredPlugins];
  if (state?.settings) {
    next.settings = Object.fromEntries(
      Object.entries(state.settings).map(([id, snap]) => [id, { ...snap }]),
    );
  }
  if (state?.installedThemes) next.installedThemes = [...state.installedThemes];
  if (state?.installedSnippets) next.installedSnippets = [...state.installedSnippets];
  if (state?.retiredSnippets) next.retiredSnippets = [...state.retiredSnippets];
  if (state?.snippets) next.snippets = { ...state.snippets };
  if (state?.hotkeys) next.hotkeys = { ...state.hotkeys };
  if (state?.cssTheme !== undefined) next.cssTheme = state.cssTheme;
  return next;
}

export interface ExportResult {
  exitCode: number;
  state: VaultState;
}

export async function exportVault(input: {
  registry: LoadedRegistry;
  vaultPath: string;
  profileName?: string;
  vaultState?: VaultState;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<ExportResult> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const community = await fetchCommunityIndex(fetchImpl);
  const schemas = await loadSchemas(input.registry.root);
  const nextState = cloneState(input.vaultState);
  const pluginsDir = path.join(input.vaultPath, '.obsidian', 'plugins');
  let names: string[] = [];
  try {
    names = await fs.readdir(pluginsDir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      input.log('Vault 里没有插件目录。');
    } else {
      throw new AppError(`无法读取 ${pluginsDir}`);
    }
  }
  let failed = 0;
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, name);
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) continue;
    const manifestPath = path.join(dir, 'manifest.json');
    let manifest: unknown;
    try {
      manifest = await readJson(manifestPath);
    } catch (error) {
      if (error instanceof AppError && error.message.startsWith('找不到文件')) continue;
      failed += 1;
      input.log(`${name}  失败  ${errorMessage(error)}`);
      continue;
    }
    if (!isRecord(manifest) || manifest.id !== name) {
      input.log(`${name}  目录名与 manifest id 不一致，已跳过`);
      continue;
    }
    const official = community.get(name);
    if (!official) continue;
    try {
      assertPluginId(name);
    } catch (error) {
      failed += 1;
      input.log(`${name}  失败  ${errorMessage(error)}`);
      continue;
    }
    const catalogPath = path.join(input.registry.root, 'registry', 'plugins', `${name}.json`);
    const existing = input.registry.plugins.get(name);
    if (!existing) {
      const record = {
        id: name,
        name: typeof manifest.name === 'string' && manifest.name.trim() !== '' ? manifest.name : official.name,
        source: 'community',
        repo: official.repo,
        settings: 'off',
      };
      if (!schemas.plugin(record)) {
        failed += 1;
        input.log(`${name}  失败  ${formatErrors(schemas.plugin.errors)}`);
        continue;
      }
      await writeJsonAtomic(catalogPath, record);
      input.log(`${name}  写入清单`);
      continue;
    }
    if (existing.repo !== official.repo) {
      failed += 1;
      input.log(`${name}  清单仓库与官方列表不一致，未覆盖`);
      continue;
    }
    input.log(`${name}  已在清单中`);
    if (existing.settings === 'off') continue;
    const settingsLayer = input.registry.layers.settings.get(name) ?? 'public';
    const settingsPath = path.join(layerRoot(input.registry, settingsLayer), 'settings', 'plugins', `${name}.json`);
    const pluginSnapshot = nextState.settings?.[name];
    const problem = await exportSettings(name, settingsPath, path.join(dir, 'data.json'), schemas, pluginSnapshot, input.log, (updated) => {
      if (!nextState.settings) nextState.settings = {};
      nextState.settings[name] = { ...(nextState.settings[name] ?? {}), ...updated };
    });
    if (problem) failed += 1;
  }
  if (input.profileName) {
    failed += await exportSurface(input.registry, input.vaultPath, input.profileName, nextState, input.log);
  }
  return { exitCode: failed === 0 ? 0 : 1, state: nextState };
}

async function exportSurface(
  registry: LoadedRegistry,
  vaultPath: string,
  profileName: string,
  nextState: VaultState,
  log: (line: string) => void,
): Promise<number> {
  let failed = 0;
  const snippets = resolveSnippets(profileName, registry.profiles);
  for (const name of [...snippets.keys()].sort()) {
    const snippetLayer = registry.layers.snippets.get(name) ?? 'public';
    const repoFile = path.join(layerRoot(registry, snippetLayer), 'snippets', `${name}.css`);
    const vaultFile = path.join(vaultPath, '.obsidian', 'snippets', `${name}.css`);
    let vaultBody: Buffer;
    try {
      vaultBody = await fs.readFile(vaultFile);
    } catch {
      log(`${name}  没有片段文件，正文未改`);
      continue;
    }
    let repoBody: Buffer;
    try {
      repoBody = await fs.readFile(repoFile);
    } catch {
      log(`${name}  仓库里没有片段文件，正文未改`);
      continue;
    }
    const vaultHash = sha256(vaultBody);
    const repoHash = sha256(repoBody);
    if (vaultHash === repoHash) {
      log(`${name}  片段没有变化`);
      continue;
    }
    const snapshot = nextState.snippets?.[name];
    if (snapshot !== undefined) {
      const localSame = vaultHash === snapshot;
      const repoSame = repoHash === snapshot;
      if (localSame && !repoSame) {
        log(`${name}  仓库片段较新，Vault 未改，已跳过（请先 apply）`);
        continue;
      }
      if (!localSame && !repoSame) {
        log(`${name}  冲突  片段在 Vault 和仓库两边都已修改，未覆盖`);
        failed += 1;
        continue;
      }
    }
    await writeBufferAtomic(repoFile, vaultBody);
    if (snapshot !== undefined) {
      if (!nextState.snippets) nextState.snippets = {};
      nextState.snippets[name] = vaultHash;
    }
    log(`${name}  更新片段`);
  }
  const hotkeyName = resolveHotkeyName(profileName, registry.profiles);
  if (!hotkeyName) return failed;
  const view = await readHotkeys(vaultPath);
  if (view.invalid) {
    log('hotkeys.json 不是对象，快捷键未改');
    return failed + 1;
  }
  const resolved = resolveHotkeys(hotkeyName, registry.hotkeys);
  const dirty = new Set<string>();
  for (const id of resolved.keys()) {
    if (view.unreadable.has(id) || !view.commands.has(id)) {
      log(`${id}  在 Vault 中沿用默认，文档未改`);
      continue;
    }
    const local = canonicalizeChords(view.commands.get(id) ?? []);
    const owner = hotkeyOwner(hotkeyName, id, registry.hotkeys);
    if (!owner) continue;
    const current = owner.commands[id];
    if (current && sameChords(current, local)) continue;
    const snapshot = nextState.hotkeys?.[id];
    if (snapshot !== undefined) {
      const localSame = sameChords(local, snapshot);
      const repoSame = current !== undefined && sameChords(current, snapshot);
      if (localSame && !repoSame) {
        log(`${id}  仓库快捷键较新，Vault 未改，已跳过（请先 apply）`);
        continue;
      }
      if (!localSame && !repoSame) {
        log(`${id}  冲突  快捷键在 Vault 和仓库两边都已修改，未覆盖`);
        failed += 1;
        continue;
      }
    }
    owner.commands[id] = local;
    dirty.add(owner.name);
    if (snapshot !== undefined) {
      if (!nextState.hotkeys) nextState.hotkeys = {};
      nextState.hotkeys[id] = local;
    }
    if (owner.name !== hotkeyName) {
      log(`${id}  更新快捷键（写回上游文档 ${owner.name}）`);
    } else {
      log(`${id}  更新快捷键`);
    }
  }
  for (const name of dirty) {
    const doc = registry.hotkeys.get(name);
    if (!doc) continue;
    const hotkeyLayer = registry.layers.hotkeys.get(name) ?? 'public';
    await writeJsonAtomic(path.join(layerRoot(registry, hotkeyLayer), 'hotkeys', `${name}.json`), hotkeyBody(doc));
  }
  return failed;
}

function hotkeyOwner(name: string, id: string, docs: LoadedRegistry['hotkeys']): HotkeyDocument | undefined {
  const seen = new Set<string>();
  let current: string | undefined = name;
  while (current && !seen.has(current)) {
    seen.add(current);
    const doc = docs.get(current);
    if (!doc) return undefined;
    if (Object.prototype.hasOwnProperty.call(doc.commands, id)) return doc;
    current = doc.extends;
  }
  return undefined;
}

function hotkeyBody(doc: HotkeyDocument): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (doc.extends) body.extends = doc.extends;
  if (doc.exclude.length > 0) body.exclude = doc.exclude;
  body.commands = doc.commands;
  return body;
}

async function exportSettings(
  id: string,
  settingsPath: string,
  dataPath: string,
  schemas: Awaited<ReturnType<typeof loadSchemas>>,
  snapshot: Readonly<Record<string, unknown>> | undefined,
  log: (line: string) => void,
  onSnapshotUpdate: (updated: Record<string, unknown>) => void,
): Promise<boolean> {
  const template = await readJson(settingsPath);
  if (!isRecord(template) || !Array.isArray(template.keys) || !isRecord(template.values)) {
    log(`${id}  配置模板无法读取`);
    return true;
  }
  const keys = template.keys.filter((key): key is string => typeof key === 'string');
  const secret = keys.find((key) => isSecretKey(key));
  if (secret) {
    log(`${id}  配置字段 ${secret} 不允许入库，已跳过`);
    return true;
  }
  let data: unknown;
  try {
    data = await readJson(dataPath);
  } catch (error) {
    if (error instanceof AppError && error.message.startsWith('找不到文件')) {
      log(`${id}  没有 data.json，配置未改`);
      return false;
    }
    log(`${id}  配置未改  ${errorMessage(error)}`);
    return true;
  }
  if (!isRecord(data)) {
    log(`${id}  的 data.json 不是对象，配置未改`);
    return true;
  }
  const values = { ...template.values };
  const exportedKeys: string[] = [];
  const updatedSnapshots: Record<string, unknown> = {};
  let hadProblem = false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
    const localVal = data[key];
    const repoVal = template.values[key];
    if (deepEqual(localVal, repoVal)) continue;
    const nestedSecret = findNestedSecretKey(localVal, key);
    if (nestedSecret) {
      log(`${id}  配置字段 ${nestedSecret} 包含敏感键，不允许入库，已跳过`);
      hadProblem = true;
      continue;
    }
    const hasSnapshot = snapshot !== undefined && Object.prototype.hasOwnProperty.call(snapshot, key);
    if (hasSnapshot) {
      const snapVal = snapshot[key];
      const localSame = deepEqual(localVal, snapVal);
      const repoSame = deepEqual(repoVal, snapVal);
      if (localSame && !repoSame) {
        log(`${id}.${key}  仓库配置较新，Vault 未改，已跳过（请先 apply）`);
        continue;
      }
      if (!localSame && !repoSame) {
        log(`${id}.${key}  冲突  配置在 Vault 和仓库两边都已修改，未覆盖`);
        hadProblem = true;
        continue;
      }
      updatedSnapshots[key] = localVal;
    }
    values[key] = localVal;
    exportedKeys.push(key);
  }
  if (exportedKeys.length === 0) {
    if (!hadProblem) log(`${id}  配置没有变化`);
    return hadProblem;
  }
  const next = { keys, values };
  if (!schemas.settings(next)) {
    log(`${id}  配置模板 ${formatErrors(schemas.settings.errors)}`);
    return true;
  }
  await writeJsonAtomic(settingsPath, next);
  if (Object.keys(updatedSnapshots).length > 0) onSnapshotUpdate(updatedSnapshots);
  log(`${id}  更新配置 ${exportedKeys.join(', ')}`);
  return hadProblem;
}
