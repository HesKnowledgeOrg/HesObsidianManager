import path from 'node:path';
import { AppError } from './errors.js';
import { fetchCommunityIndex, fetchLatestTag, type CommunityPlugin } from './github-api.js';
import { writeJsonAtomic } from './json-file.js';
import { pinPlugin } from './pin.js';
import { formatErrors, layerRoot, loadSchemas, type LayerName, type LoadedRegistry } from './registry.js';
import type { LockFile, LockFileEntry, PluginRecord } from './types.js';

async function pinTargets(
  registry: LoadedRegistry,
  targets: PluginRecord[],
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
  for (const plugin of targets) {
    try {
      if (plugin.source === 'community') {
        community ??= await fetchCommunityIndex(fetchImpl);
        const official = community.get(plugin.id);
        if (!official) throw new AppError(`${plugin.id} 不在官方插件列表中`);
        if (official.repo !== plugin.repo) throw new AppError(`${plugin.id} 的仓库与官方列表不一致`);
      }
      const tag = await fetchLatestTag(plugin.repo, fetchImpl);
      const current = registry.lock.plugins[plugin.id];
      if (current?.version === tag) {
        log(`${plugin.id}  已是 ${tag}`);
        continue;
      }
      const entry = await pinPlugin(plugin, tag, fetchImpl);
      updates.set(plugin.id, entry);
      log(current ? `${plugin.id}  ${current.version} -> ${tag}` : `${plugin.id}  锁定 ${tag}`);
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      log(`${plugin.id}  失败  ${message}`);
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

export async function lockMissing(
  registry: LoadedRegistry,
  log: (line: string) => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<number> {
  const targets = [...registry.plugins.values()].filter((plugin) => registry.lock.plugins[plugin.id] === undefined);
  return pinTargets(registry, targets, log, fetchImpl);
}

export async function updatePlugins(
  registry: LoadedRegistry,
  ids: readonly string[],
  log: (line: string) => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<number> {
  const missing = ids.filter((id) => !registry.plugins.has(id));
  if (missing.length > 0) throw new AppError(`清单中没有插件: ${missing.join(', ')}`);
  const targets = ids.map((id) => registry.plugins.get(id)).filter((plugin): plugin is PluginRecord => plugin !== undefined);
  return pinTargets(registry, targets, log, fetchImpl);
}
