import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { sha256 } from './hash.js';
import { writeBufferAtomic, writeJsonAtomic } from './json-file.js';
import type { LockFileEntry, PluginDataFile, VaultView } from './types.js';

const SAFE_ID = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

export function assertPluginId(id: string): void {
  if (!SAFE_ID.test(id)) throw new AppError(`插件 id 无效: ${id}`);
}

export async function readVaultView(vaultPath: string, filesByPlugin: Map<string, string[]>): Promise<VaultView> {
  const enabled = await readEnabled(vaultPath);
  const pluginsDir = path.join(vaultPath, '.obsidian', 'plugins');
  const dirs = new Set<string>();
  const hashes = new Map<string, Map<string, string>>();
  const versions = new Map<string, string>();
  let names: string[] = [];
  try {
    names = await fs.readdir(pluginsDir);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT') throw new AppError(`无法读取 ${pluginsDir}`);
  }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, name);
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) continue;
    dirs.add(name);
    const wanted = filesByPlugin.get(name);
    if (!wanted) continue;
    const fileHashes = new Map<string, string>();
    for (const fileName of wanted) {
      try {
        const data = await fs.readFile(path.join(dir, fileName));
        fileHashes.set(fileName, sha256(data));
        if (fileName === 'manifest.json') {
          try {
            const parsed = JSON.parse(data.toString('utf8')) as { version?: unknown };
            if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
              versions.set(name, parsed.version.trim());
            }
          } catch {
            // 忽略无法解析的 manifest，交给哈希校验处理
          }
        }
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        if (code !== 'ENOENT') throw new AppError(`无法读取 ${path.join(dir, fileName)}`);
      }
    }
    hashes.set(name, fileHashes);
  }
  return { enabled, dirs, hashes, versions };
}

export async function readEnabled(vaultPath: string): Promise<string[]> {
  const file = path.join(vaultPath, '.obsidian', 'community-plugins.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return [];
    throw new AppError(`无法读取 ${file}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new AppError(`JSON 无法解析: ${file}`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new AppError(`${file} 必须是插件 ID 数组`);
  }
  return parsed;
}

export function filesToHash(lockPlugins: Record<string, LockFileEntry>, ids: Iterable<string>): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const id of ids) {
    const entry = lockPlugins[id];
    if (!entry) continue;
    map.set(id, Object.keys(entry.files));
  }
  return map;
}

export function verifyRelease(pluginId: string, files: Record<string, Buffer>, entry: LockFileEntry): void {
  for (const [fileName, spec] of Object.entries(entry.files)) {
    const body = files[fileName];
    if (!body) throw new AppError(`${pluginId} 缺少 ${fileName}`);
    const hash = sha256(body);
    if (hash !== spec.sha256) throw new AppError(`${pluginId} 的 ${fileName} 哈希与锁不符`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(files['manifest.json']?.toString('utf8') ?? '') as unknown;
  } catch {
    throw new AppError(`${pluginId} 的 manifest.json 无法解析`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new AppError(`${pluginId} 的 manifest.json 不是对象`);
  }
  const id = (manifest as { id?: unknown }).id;
  if (id !== pluginId) throw new AppError(`${pluginId} 的 manifest id 为 ${String(id)}`);
}

export async function writePluginFiles(vaultPath: string, pluginId: string, files: Record<string, Buffer>): Promise<void> {
  assertPluginId(pluginId);
  const dir = path.join(vaultPath, '.obsidian', 'plugins', pluginId);
  for (const [fileName, body] of Object.entries(files)) {
    if (fileName !== 'manifest.json' && fileName !== 'main.js' && fileName !== 'styles.css') {
      throw new AppError(`${pluginId} 包含不允许写入的文件 ${fileName}`);
    }
    await writeBufferAtomic(path.join(dir, fileName), body);
  }
}

export function nextEnabled(current: readonly string[], changes: { id: string; action: 'enable' | 'disable' | 'retire' }[]): string[] {
  let next = [...current];
  for (const change of changes) {
    if (change.action === 'enable') {
      if (!next.includes(change.id)) next.push(change.id);
      continue;
    }
    next = next.filter((id) => id !== change.id);
  }
  return next;
}

export function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

export async function readPluginData(vaultPath: string, pluginId: string): Promise<PluginDataFile> {
  assertPluginId(pluginId);
  const file = path.join(vaultPath, '.obsidian', 'plugins', pluginId, 'data.json');
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return { exists: false, invalid: false, value: undefined };
    throw new AppError(`无法读取 ${file}`);
  }
  try {
    return { exists: true, invalid: false, value: JSON.parse(text) as unknown };
  } catch {
    return { exists: true, invalid: true, value: undefined };
  }
}

export async function writePluginData(vaultPath: string, pluginId: string, value: Record<string, unknown>): Promise<void> {
  assertPluginId(pluginId);
  await writeJsonAtomic(path.join(vaultPath, '.obsidian', 'plugins', pluginId, 'data.json'), value);
}

export async function writeEnabled(vaultPath: string, ids: readonly string[]): Promise<void> {
  const file = path.join(vaultPath, '.obsidian', 'community-plugins.json');
  await writeJsonAtomic(file, [...ids]);
}
