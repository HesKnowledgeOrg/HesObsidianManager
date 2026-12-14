import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { fetchCommunityIndex, fetchLatestTag, type CommunityPlugin } from './github-api.js';
import { sha256 } from './hash.js';
import { readJson, writeJsonAtomic } from './json-file.js';
import { pinPlugin } from './pin.js';
import { compareVersions } from './plan.js';
import { formatErrors, layerRoot, loadSchemas, type LayerName, type LoadedRegistry } from './registry.js';
import type { LockFile, LockFileEntry, PluginRecord } from './types.js';
import { errorMessage, isRecord } from './util.js';
import { assertPluginId } from './vault.js';

interface PinTarget {
  plugin: PluginRecord;
  explicitTag?: string;
  verifyVaultPath?: string;
}

async function verifyLocalMatchesRelease(vaultPath: string, pluginId: string, entry: LockFileEntry): Promise<void> {
  const dir = path.join(vaultPath, '.obsidian', 'plugins', pluginId);
  for (const [fileName, spec] of Object.entries(entry.files)) {
    let body: Buffer;
    try {
      body = await fs.readFile(path.join(dir, fileName));
    } catch {
      throw new AppError(`${pluginId} 在 Vault 中缺少 ${fileName}，无法与 GitHub Release ${entry.version} 核对哈希`);
    }
    if (sha256(body) !== spec.sha256) {
      throw new AppError(`${pluginId} 的本地 ${fileName} 哈希与 GitHub Release ${entry.version} 不一致，已拒绝接纳`);
    }
  }
}

async function pinTargets(
  registry: LoadedRegistry,
  targets: PinTarget[],
  log: (line: string) => void,
  fetchImpl: typeof fetch,
): Promise<number> {
  if (targets.length === 0) {
    log('没有需要写入锁的插件。');
    return 0;
  }
  let community: Map<string, CommunityPlugin> | undefined;
  const updates = new Map<string, LockFileEntry>();
  let failed = 0;
  for (const { plugin, explicitTag, verifyVaultPath } of targets) {
    try {
      if (plugin.source === 'community') {
        community ??= await fetchCommunityIndex(fetchImpl);
        const official = community.get(plugin.id);
        if (!official) throw new AppError(`${plugin.id} 不在官方插件列表中`);
        if (official.repo !== plugin.repo) throw new AppError(`${plugin.id} 的仓库与官方列表不一致`);
      }
      const tag = explicitTag ?? (await fetchLatestTag(plugin.repo, fetchImpl));
      const current = registry.lock.plugins[plugin.id];
      if (current?.version === tag) {
        log(`${plugin.id}  已是 ${tag}`);
        continue;
      }
      if (!explicitTag && current && compareVersions(tag, current.version) < 0) {
        throw new AppError(`最新 Release ${tag} 低于当前锁版本 ${current.version}，已阻止降级（如确认回退请使用 ${plugin.id}@${tag}）`);
      }
      const entry = await pinPlugin(plugin, tag, fetchImpl);
      if (verifyVaultPath) {
        await verifyLocalMatchesRelease(verifyVaultPath, plugin.id, entry);
      }
      updates.set(plugin.id, entry);
      log(current ? `${plugin.id}  ${current.version} -> ${tag}` : `${plugin.id}  锁定 ${tag}`);
    } catch (error) {
      failed += 1;
      log(`${plugin.id}  失败  ${errorMessage(error)}`);
    }
  }
  if (updates.size > 0) {
    const grouped = new Map<LayerName, Map<string, LockFileEntry>>();
    for (const [id, entry] of updates) {
      const layer = registry.layers.plugins.get(id) ?? 'public';
      const bucket = grouped.get(layer) ?? new Map<string, LockFileEntry>();
      bucket.set(id, entry);
      grouped.set(layer, bucket);
    }
    const schemas = await loadSchemas(registry.root);
    const pending: { layer: LayerName; next: LockFile }[] = [];
    for (const [layer, bucket] of grouped) {
      const current = layer === 'overlay' ? registry.layerLocks.overlay : registry.layerLocks.public;
      const next: LockFile = { lockVersion: 1, plugins: { ...current.plugins } };
      for (const [id, entry] of bucket) next.plugins[id] = entry;
      if (!schemas.lock(next)) throw new AppError(`锁文件 ${formatErrors(schemas.lock.errors)}`);
      pending.push({ layer, next });
    }
    for (const item of pending) {
      await writeJsonAtomic(path.join(layerRoot(registry, item.layer), 'registry', 'plugins.lock.json'), item.next);
      if (item.layer === 'overlay') registry.layerLocks.overlay = item.next;
      else registry.layerLocks.public = item.next;
      for (const [id, entry] of Object.entries(item.next.plugins)) registry.lock.plugins[id] = entry;
    }
  } else if (failed === 0) {
    log('锁没有变化。');
  }
  return failed === 0 ? 0 : 1;
}

export function parsePluginSpec(spec: string): { id: string; tag?: string } {
  const at = spec.indexOf('@');
  if (at === -1) return { id: spec };
  const id = spec.slice(0, at);
  const tag = spec.slice(at + 1).trim();
  if (!id || !tag) throw new AppError(`插件版本写法无效: ${spec}`);
  return { id, tag };
}

export async function lockMissing(
  registry: LoadedRegistry,
  log: (line: string) => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<number> {
  const targets = [...registry.plugins.values()]
    .filter((plugin) => registry.lock.plugins[plugin.id] === undefined)
    .map((plugin) => ({ plugin }));
  return pinTargets(registry, targets, log, fetchImpl);
}

export async function updatePlugins(
  registry: LoadedRegistry,
  specs: readonly string[],
  log: (line: string) => void,
  fetchImpl: typeof fetch = globalThis.fetch,
  options?: { fromVaultPath?: string },
): Promise<number> {
  const parsed = specs.map((spec) => parsePluginSpec(spec));
  const missing = parsed.filter(({ id }) => !registry.plugins.has(id)).map(({ id }) => id);
  if (missing.length > 0) throw new AppError(`清单中没有插件: ${missing.join(', ')}`);
  const targets: PinTarget[] = [];
  for (const { id, tag } of parsed) {
    const plugin = registry.plugins.get(id);
    if (!plugin) continue;
    let explicitTag = tag;
    if (options?.fromVaultPath) {
      if (explicitTag) throw new AppError('不能同时指定 @版本 和 --from-vault');
      assertPluginId(id);
      const manifestPath = path.join(options.fromVaultPath, '.obsidian', 'plugins', id, 'manifest.json');
      const manifest = await readJson(manifestPath);
      if (!isRecord(manifest) || typeof manifest.version !== 'string' || manifest.version.trim() === '') {
        throw new AppError(`${manifestPath} 缺少有效的 version`);
      }
      explicitTag = manifest.version.trim();
    }
    targets.push({ plugin, explicitTag, verifyVaultPath: options?.fromVaultPath });
  }
  return pinTargets(registry, targets, log, fetchImpl);
}
