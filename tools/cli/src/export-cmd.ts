import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { fetchCommunityIndex } from './github-api.js';
import { sha256 } from './hash.js';
import { readJson, writeJsonAtomic } from './json-file.js';
import { formatErrors, layerRoot, loadSchemas, resolveHotkeyName, resolveHotkeys, resolveSnippets, type LoadedRegistry } from './registry.js';
import { canonicalizeChords, sameChords } from './surface.js';
import { readHotkeys } from './surface-io.js';
import type { HotkeyDocument } from './types.js';
import { assertPluginId } from './vault.js';

const SECRET_KEY = /token|secret|password|api[-_]?key|credential|private[-_]?key/i;

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function exportVault(input: {
  registry: LoadedRegistry;
  vaultPath: string;
  profileName?: string;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const community = await fetchCommunityIndex(fetchImpl);
  const schemas = await loadSchemas(input.registry.root);
  const pluginsDir = path.join(input.vaultPath, '.obsidian', 'plugins');
  let names: string[] = [];
  try {
    names = await fs.readdir(pluginsDir);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') {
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
      input.log(`${name}  失败  ${error instanceof Error ? error.message : String(error)}`);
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
      input.log(`${name}  失败  ${error instanceof Error ? error.message : String(error)}`);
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
    const problem = await exportSettings(name, settingsPath, path.join(dir, 'data.json'), schemas, input.log);
    if (problem) failed += 1;
  }
  if (input.profileName) failed += await exportSurface(input.registry, input.vaultPath, input.profileName, input.log);
  return failed === 0 ? 0 : 1;
}

async function exportSurface(registry: LoadedRegistry, vaultPath: string, profileName: string, log: (line: string) => void): Promise<number> {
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
    if (sha256(vaultBody) === sha256(repoBody)) {
      log(`${name}  片段没有变化`);
      continue;
    }
    await fs.writeFile(repoFile, vaultBody);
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
    owner.commands[id] = local;
    dirty.add(owner.name);
    log(`${id}  更新快捷键`);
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
  log: (line: string) => void,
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
    log(`${id}  配置未改  ${error instanceof Error ? error.message : String(error)}`);
    return true;
  }
  if (!isRecord(data)) {
    log(`${id}  的 data.json 不是对象，配置未改`);
    return true;
  }
  const values = { ...template.values };
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key)) values[key] = data[key];
  }
  if (JSON.stringify(values) === JSON.stringify(template.values)) {
    log(`${id}  配置没有变化`);
    return false;
  }
  const next = { keys, values };
  if (!schemas.settings(next)) {
    log(`${id}  配置模板 ${formatErrors(schemas.settings.errors)}`);
    return true;
  }
  await writeJsonAtomic(settingsPath, next);
  log(`${id}  更新配置 ${keys.join(', ')}`);
  return false;
}
