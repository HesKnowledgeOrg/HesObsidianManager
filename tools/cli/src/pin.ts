import { DownloadError, downloadReleaseFile } from './download.js';
import { AppError } from './errors.js';
import { sha256 } from './hash.js';
import type { LockFileEntry, PluginRecord } from './types.js';

const APP_VERSION = /^[0-9]+(\.[0-9]+){0,3}$/;

function readManifest(body: Buffer, pluginId: string): { minAppVersion: string; desktopOnly: boolean } {
  let manifest: unknown;
  try {
    manifest = JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new AppError(`${pluginId} 的 manifest.json 无法解析`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new AppError(`${pluginId} 的 manifest.json 不是对象`);
  }
  const record = manifest as { id?: unknown; minAppVersion?: unknown; isDesktopOnly?: unknown };
  if (record.id !== pluginId) throw new AppError(`${pluginId} 的 manifest id 为 ${String(record.id)}`);
  if (typeof record.minAppVersion !== 'string' || !APP_VERSION.test(record.minAppVersion)) {
    throw new AppError(`${pluginId} 的 minAppVersion 无效`);
  }
  return { minAppVersion: record.minAppVersion, desktopOnly: record.isDesktopOnly === true };
}

export async function pinPlugin(
  plugin: PluginRecord,
  tag: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<LockFileEntry> {
  const manifest = await downloadReleaseFile(plugin.repo, tag, 'manifest.json', fetchImpl);
  const main = await downloadReleaseFile(plugin.repo, tag, 'main.js', fetchImpl);
  let styles: Buffer | null = null;
  try {
    styles = await downloadReleaseFile(plugin.repo, tag, 'styles.css', fetchImpl);
  } catch (error) {
    if (!(error instanceof DownloadError) || error.status !== 404) throw error;
  }
  const meta = readManifest(manifest, plugin.id);
  const files: LockFileEntry['files'] = {
    'manifest.json': { sha256: sha256(manifest) },
    'main.js': { sha256: sha256(main) },
  };
  if (styles) files['styles.css'] = { sha256: sha256(styles) };
  return {
    version: tag,
    repo: plugin.repo,
    minAppVersion: meta.minAppVersion,
    desktopOnly: meta.desktopOnly,
    files,
  };
}
