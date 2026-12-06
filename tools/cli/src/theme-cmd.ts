import path from 'node:path';
import { downloadReleaseFile } from './download.js';
import { AppError } from './errors.js';
import { fetchCommunityThemes, fetchLatestTag, type CommunityTheme } from './github-api.js';
import { writeJsonAtomic } from './json-file.js';
import { sha256 } from './hash.js';
import { profileToJson } from './profile-file.js';
import { assertThemeName, formatErrors, layerRoot, loadSchemas, type LayerName, type LoadedRegistry } from './registry.js';
import type { ProfileFile, ThemeLockEntry, ThemeLockFile, ThemeRecord } from './types.js';

const ID_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export function themeIdFromName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!ID_PATTERN.test(slug)) throw new AppError(`无法从主题名得到 ID: ${name}`);
  return slug;
}

export function parseThemeRef(input: string): { kind: 'repo'; repo: string } | { kind: 'text'; text: string } {
  let text = input.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
  const fromUrl = text.match(/github\.com\/([^/\s]+)\/([^/\s?#]+)/i);
  if (fromUrl?.[1] && fromUrl[2]) text = `${fromUrl[1]}/${fromUrl[2]}`;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) return { kind: 'repo', repo: text };
  if (text !== '') return { kind: 'text', text };
  throw new AppError(`无法识别主题: ${input}`);
}

async function resolveTheme(
  ref: ReturnType<typeof parseThemeRef>,
  registry: LoadedRegistry,
  fetchImpl: typeof fetch,
): Promise<ThemeRecord> {
  const community = await fetchCommunityThemes(fetchImpl);
  if (ref.kind === 'repo') {
    const matches = community.filter((theme) => theme.repo.toLowerCase() === ref.repo.toLowerCase() && !theme.legacy);
    if (matches.length > 1) throw new AppError(`这个仓库对应多个主题: ${matches.map((theme) => theme.name).join(', ')}。请改用主题名。`);
    const legacyOnly = matches.length === 0 && community.some((theme) => theme.repo.toLowerCase() === ref.repo.toLowerCase() && theme.legacy);
    if (legacyOnly) throw new AppError(`${ref.repo} 是旧式主题，这一期不安装`);
    const official = matches[0];
    if (official) return officialRecord(official);
    const tag = await fetchLatestTag(ref.repo, fetchImpl);
    const manifest = await downloadReleaseFile(ref.repo, tag, 'manifest.json', fetchImpl);
    const name = manifestName(manifest, ref.repo);
    assertThemeName(name);
    return { id: themeIdFromName(name), name, source: 'github', repo: ref.repo };
  }
  const catalog = registry.themes.get(ref.text);
  if (catalog) return catalog;
  const byName = community.find((theme) => theme.name === ref.text);
  if (byName?.legacy) throw new AppError(`${byName.name} 是旧式主题，这一期不安装`);
  if (byName) return officialRecord(byName);
  const bySlug = community.filter((theme) => !theme.legacy && themeIdFromName(theme.name) === ref.text);
  if (bySlug.length > 1) throw new AppError(`这个 ID 对应多个主题: ${bySlug.map((theme) => theme.name).join(', ')}。请改用主题名。`);
  const slugMatch = bySlug[0];
  if (slugMatch) return officialRecord(slugMatch);
  throw new AppError(`${ref.text} 不在官方主题列表中。未发布到社区的主题请传入 GitHub 仓库地址。`);
}

function officialRecord(theme: CommunityTheme): ThemeRecord {
  assertThemeName(theme.name);
  return { id: themeIdFromName(theme.name), name: theme.name, source: 'community', repo: theme.repo };
}

function manifestName(body: Buffer, label: string): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new AppError(`${label} 的 manifest.json 无法解析`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) throw new AppError(`${label} 的 manifest.json 不是对象`);
  const name = (manifest as { name?: unknown }).name;
  if (typeof name !== 'string' || name.trim() === '') throw new AppError(`${label} 的 manifest 缺少 name`);
  return name;
}

async function pinTheme(theme: ThemeRecord, tag: string, fetchImpl: typeof fetch): Promise<ThemeLockEntry> {
  const manifest = await downloadReleaseFile(theme.repo, tag, 'manifest.json', fetchImpl);
  const css = await downloadReleaseFile(theme.repo, tag, 'theme.css', fetchImpl);
  const name = manifestName(manifest, theme.id);
  if (name !== theme.name) throw new AppError(`${theme.id} 的 manifest name 为 ${name}`);
  let parsed: { minAppVersion?: unknown };
  try {
    parsed = JSON.parse(manifest.toString('utf8')) as { minAppVersion?: unknown };
  } catch {
    throw new AppError(`${theme.id} 的 manifest.json 无法解析`);
  }
  if (typeof parsed.minAppVersion !== 'string' || !/^[0-9]+(\.[0-9]+){0,3}$/.test(parsed.minAppVersion)) {
    throw new AppError(`${theme.id} 的 minAppVersion 无效`);
  }
  return {
    version: tag,
    repo: theme.repo,
    name: theme.name,
    minAppVersion: parsed.minAppVersion,
    files: {
      'manifest.json': { sha256: sha256(manifest) },
      'theme.css': { sha256: sha256(css) },
    },
  };
}

export async function addTheme(input: {
  registry: LoadedRegistry;
  ref: string;
  profileName: string;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
}): Promise<number> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const profile = input.registry.profiles.get(input.profileName);
  if (!profile) throw new AppError(`Profile 不存在: ${input.profileName}`);
  const resolved = await resolveTheme(parseThemeRef(input.ref), input.registry, fetchImpl);
  const existing = input.registry.themes.get(resolved.id);
  if (existing && (existing.repo.toLowerCase() !== resolved.repo.toLowerCase() || existing.name !== resolved.name)) {
    throw new AppError(`${resolved.id} 的清单是 ${existing.name} ${existing.repo}，与 ${resolved.name} ${resolved.repo} 不一致`);
  }
  const schemas = await loadSchemas(input.registry.root);
  const profileLayer = input.registry.layers.profiles.get(profile.name);
  if (!profileLayer) throw new AppError(`Profile 不存在: ${profile.name}`);
  const catalogLayer: LayerName = input.registry.layers.themes.get(resolved.id) ?? profileLayer;
  if (!existing) {
    const themeId = resolved.id;
    if (!schemas.theme(resolved)) throw new AppError(`${themeId} ${formatErrors(schemas.theme.errors)}`);
    await writeJsonAtomic(path.join(layerRoot(input.registry, catalogLayer), 'registry', 'themes', `${resolved.id}.json`), resolved);
    input.registry.themes.set(resolved.id, resolved);
    input.registry.layers.themes.set(resolved.id, catalogLayer);
    input.log(`${resolved.id}  写入主题清单`);
  }
  if (profile.theme !== resolved.id) {
    const next: ProfileFile = { ...profile, theme: resolved.id };
    const body = profileToJson(next);
    if (!schemas.profile(body)) throw new AppError(`Profile ${profile.name} ${formatErrors(schemas.profile.errors)}`);
    await writeJsonAtomic(path.join(layerRoot(input.registry, profileLayer), 'profiles', `${profile.name}.json`), body);
    input.registry.profiles.set(profile.name, next);
    input.log(`${resolved.id}  设为 ${profile.name} 的主题`);
  } else {
    input.log(`${resolved.id}  已是 ${profile.name} 的主题`);
  }
  return updateThemes(input.registry, [resolved.id], input.log, fetchImpl);
}

export async function updateThemes(
  registry: LoadedRegistry,
  ids: readonly string[],
  log: (line: string) => void,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<number> {
  const missing = ids.filter((id) => !registry.themes.has(id));
  if (missing.length > 0) throw new AppError(`清单中没有主题: ${missing.join(', ')}`);
  const needsCommunity = ids.some((id) => registry.themes.get(id)?.source === 'community');
  const community = needsCommunity ? await fetchCommunityThemes(fetchImpl) : [];
  const updates = new Map<string, ThemeLockEntry>();
  let failed = 0;
  for (const id of ids) {
    const theme = registry.themes.get(id);
    if (!theme) continue;
    try {
      if (theme.source === 'community') {
        const official = community.find((item) => item.name === theme.name);
        if (!official) throw new AppError(`${theme.name} 不在官方主题列表中`);
        if (official.legacy) throw new AppError(`${theme.name} 是旧式主题，这一期不安装`);
        if (official.repo !== theme.repo) throw new AppError(`${theme.id} 的仓库与官方列表不一致`);
      }
      const current = registry.themeLock.themes[id];
      const tag = await fetchLatestTag(theme.repo, fetchImpl);
      if (current?.version === tag) {
        log(`${id}  已是 ${tag}`);
        continue;
      }
      const entry = await pinTheme(theme, tag, fetchImpl);
      if (current?.version === entry.version && current.files['theme.css'].sha256 === entry.files['theme.css'].sha256) {
        log(`${id}  已是 ${entry.version}`);
        continue;
      }
      updates.set(id, entry);
      log(current ? `${id}  ${current.version} -> ${entry.version}` : `${id}  锁定 ${entry.version}`);
    } catch (error) {
      failed += 1;
      log(`${id}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (updates.size > 0) {
    const grouped = new Map<LayerName, Map<string, ThemeLockEntry>>();
    for (const [id, entry] of updates) {
      const layer = registry.layers.themes.get(id) ?? 'public';
      const bucket = grouped.get(layer) ?? new Map<string, ThemeLockEntry>();
      bucket.set(id, entry);
      grouped.set(layer, bucket);
    }
    const schemas = await loadSchemas(registry.root);
    const pending: { layer: LayerName; next: ThemeLockFile }[] = [];
    for (const [layer, bucket] of grouped) {
      const current = layer === 'overlay' ? registry.layerThemeLocks.overlay : registry.layerThemeLocks.public;
      const next: ThemeLockFile = { lockVersion: 1, themes: { ...current.themes } };
      for (const [id, entry] of bucket) next.themes[id] = entry;
      if (!schemas.themeLock(next)) throw new AppError(`主题锁 ${formatErrors(schemas.themeLock.errors)}`);
      pending.push({ layer, next });
    }
    for (const item of pending) {
      await writeJsonAtomic(path.join(layerRoot(registry, item.layer), 'registry', 'themes.lock.json'), item.next);
      if (item.layer === 'overlay') registry.layerThemeLocks.overlay = item.next;
      else registry.layerThemeLocks.public = item.next;
      for (const [id, entry] of Object.entries(item.next.themes)) registry.themeLock.themes[id] = entry;
    }
  } else if (failed === 0) {
    log('主题锁没有变化。');
  }
  return failed === 0 ? 0 : 1;
}
