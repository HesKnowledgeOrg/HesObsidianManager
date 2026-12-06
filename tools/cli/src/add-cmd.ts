import path from 'node:path';
import { downloadReleaseFile } from './download.js';
import { AppError } from './errors.js';
import { fetchCommunityIndex, fetchLatestTag, type CommunityPlugin } from './github-api.js';
import { writeJsonAtomic } from './json-file.js';
import { updatePlugins } from './lock-cmd.js';
import { profileToJson } from './profile-file.js';
import { formatErrors, layerRoot, loadSchemas, type LayerName, type LoadedRegistry } from './registry.js';
import type { ProfileFile } from './types.js';

const ID_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type PluginRef = { kind: 'id'; id: string } | { kind: 'repo'; repo: string };

export function parsePluginRef(input: string): PluginRef {
  let text = input.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const fromUrl = text.match(/github\.com\/([^/\s]+)\/([^/\s?#]+)/i);
  if (fromUrl?.[1] && fromUrl[2]) text = `${fromUrl[1]}/${fromUrl[2]}`;
  if (REPO_PATTERN.test(text) && text.includes('/')) return { kind: 'repo', repo: text };
  if (ID_PATTERN.test(text)) return { kind: 'id', id: text };
  throw new AppError(`无法识别插件: ${input}`);
}

function findByRepo(index: Map<string, CommunityPlugin>, repo: string): CommunityPlugin[] {
  const needle = repo.toLowerCase();
  return [...index.values()].filter((plugin) => plugin.repo.toLowerCase() === needle);
}

async function resolvePlugin(
  ref: PluginRef,
  fetchImpl: typeof fetch,
): Promise<{ id: string; name: string; source: 'community' | 'github'; repo: string }> {
  const community = await fetchCommunityIndex(fetchImpl);
  if (ref.kind === 'id') {
    const official = community.get(ref.id);
    if (!official) {
      throw new AppError(`${ref.id} 不在官方插件列表中。未发布到社区的插件请传入 GitHub 仓库地址。`);
    }
    return { id: official.id, name: official.name, source: 'community', repo: official.repo };
  }
  const matches = findByRepo(community, ref.repo);
  if (matches.length > 1) {
    throw new AppError(`这个仓库对应多个插件: ${matches.map((plugin) => plugin.id).join(', ')}。请改用插件 ID。`);
  }
  const official = matches[0];
  if (official) return { id: official.id, name: official.name, source: 'community', repo: official.repo };
  const tag = await fetchLatestTag(ref.repo, fetchImpl);
  const manifestBody = await downloadReleaseFile(ref.repo, tag, 'manifest.json', fetchImpl);
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestBody.toString('utf8')) as unknown;
  } catch {
    throw new AppError(`${ref.repo} 的 manifest.json 无法解析`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new AppError(`${ref.repo} 的 manifest.json 不是对象`);
  }
  const id = (manifest as { id?: unknown }).id;
  const name = (manifest as { name?: unknown }).name;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new AppError(`${ref.repo} 的 manifest id 无效`);
  return {
    id,
    name: typeof name === 'string' && name.trim() !== '' ? name : id,
    source: 'github',
    repo: ref.repo,
  };
}

export async function addPlugin(input: {
  registry: LoadedRegistry;
  ref: string;
  profileName: string;
  enabled: boolean;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const profile = input.registry.profiles.get(input.profileName);
  if (!profile) throw new AppError(`Profile 不存在: ${input.profileName}`);
  const resolved = await resolvePlugin(parsePluginRef(input.ref), fetchImpl);
  const existing = input.registry.plugins.get(resolved.id);
  if (existing && existing.repo.toLowerCase() !== resolved.repo.toLowerCase()) {
    throw new AppError(`${resolved.id} 的清单仓库是 ${existing.repo}，与 ${resolved.repo} 不一致`);
  }

  const schemas = await loadSchemas(input.registry.root);
  const profileLayer = input.registry.layers.profiles.get(profile.name);
  if (!profileLayer) throw new AppError(`Profile 不存在: ${profile.name}`);
  const catalogLayer: LayerName = input.registry.layers.plugins.get(resolved.id) ?? profileLayer;
  if (!existing) {
    const record = {
      id: resolved.id,
      name: resolved.name,
      source: resolved.source,
      repo: resolved.repo,
      settings: 'off' as const,
    };
    if (!schemas.plugin(record)) throw new AppError(`${resolved.id} ${formatErrors(schemas.plugin.errors)}`);
    await writeJsonAtomic(path.join(layerRoot(input.registry, catalogLayer), 'registry', 'plugins', `${resolved.id}.json`), record);
    input.registry.plugins.set(resolved.id, { ...record, tags: [] });
    input.registry.layers.plugins.set(resolved.id, catalogLayer);
    input.log(`${resolved.id}  写入清单`);
  }

  const already =
    profile.use[resolved.id]?.enabled === input.enabled && !profile.exclude.includes(resolved.id);
  if (!already) {
    const next: ProfileFile = {
      ...profile,
      use: { ...profile.use, [resolved.id]: { enabled: input.enabled } },
      exclude: profile.exclude.filter((id) => id !== resolved.id),
    };
    const body = profileToJson(next);
    if (!schemas.profile(body)) throw new AppError(`Profile ${profile.name} ${formatErrors(schemas.profile.errors)}`);
    await writeJsonAtomic(path.join(layerRoot(input.registry, profileLayer), 'profiles', `${profile.name}.json`), body);
    input.registry.profiles.set(profile.name, next);
    input.log(`${resolved.id}  加入 ${profile.name}`);
  } else {
    input.log(`${resolved.id}  已在 ${profile.name}`);
  }

  return updatePlugins(input.registry, [resolved.id], input.log, fetchImpl);
}
