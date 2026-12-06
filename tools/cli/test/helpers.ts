import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sha256 } from '../src/hash.js';
import type { LockFile } from '../src/types.js';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));

export const repoRoot = path.resolve(here, '../../..');

export async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function copySchemas(registry: string): Promise<void> {
  await fs.cp(path.join(repoRoot, 'schemas'), path.join(registry, 'schemas'), { recursive: true });
  await fs.mkdir(path.join(registry, 'settings', 'plugins'), { recursive: true });
}

export function filesOf(id: string, source: string): Record<string, Buffer> {
  return {
    'manifest.json': Buffer.from(JSON.stringify({ id, name: id, version: '1.0.0' })),
    'main.js': Buffer.from(source),
  };
}

export function lockFrom(
  plugins: Record<string, { repo: string; version?: string; minAppVersion?: string; files: Record<string, Buffer> }>,
): LockFile {
  const entries: LockFile['plugins'] = {};
  for (const [id, plugin] of Object.entries(plugins)) {
    const files: LockFile['plugins'][string]['files'] = {};
    for (const [fileName, body] of Object.entries(plugin.files)) {
      files[fileName] = { sha256: sha256(body) };
    }
    entries[id] = {
      version: plugin.version ?? '1.0.0',
      repo: plugin.repo,
      minAppVersion: plugin.minAppVersion ?? '0.15.0',
      desktopOnly: false,
      files,
    };
  }
  return { lockVersion: 1, plugins: entries };
}

export async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export async function stamp(root: string): Promise<string> {
  const lines: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const [stat, body] = await Promise.all([fs.stat(full), fs.readFile(full)]);
      lines.push(`${path.relative(root, full)} ${stat.mtimeMs} ${sha256(body)}`);
    }
  }
  await walk(root);
  return lines.join('\n');
}

export async function gitAvailable(): Promise<boolean> {
  try {
    await execFileAsync('git', ['--version']);
    return true;
  } catch {
    return false;
  }
}
