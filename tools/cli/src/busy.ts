import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { obsidianConfigPath, samePath } from './paths.js';

const execFileAsync = promisify(execFile);

export type OpenFlag = boolean | 'invalid';

export function readOpenFlag(json: unknown, vaultPath: string): OpenFlag {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return 'invalid';
  const vaults = (json as { vaults?: unknown }).vaults;
  if (vaults == null) return false;
  if (typeof vaults !== 'object' || Array.isArray(vaults)) return 'invalid';
  for (const value of Object.values(vaults)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
    const entry = value as { path?: unknown; open?: unknown };
    if (typeof entry.path !== 'string') continue;
    if (samePath(entry.path, vaultPath) && entry.open === true) return true;
  }
  return false;
}

export interface BusyIo {
  isRunning: () => Promise<boolean>;
  readConfig: () => Promise<unknown>;
}

async function obsidianIsRunning(): Promise<boolean> {
  if (process.platform === 'win32') {
    try {
      const { stdout } = await execFileAsync('tasklist', ['/FI', 'IMAGENAME eq Obsidian.exe', '/NH'], {
        windowsHide: true,
      });
      return stdout.toLowerCase().includes('obsidian.exe');
    } catch {
      return false;
    }
  }
  const name = process.platform === 'darwin' ? 'Obsidian' : 'obsidian';
  try {
    await execFileAsync('pgrep', ['-x', name], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

export function defaultBusyIo(): BusyIo {
  return {
    isRunning: obsidianIsRunning,
    readConfig: async () => {
      const text = await fs.readFile(obsidianConfigPath(), 'utf8');
      return JSON.parse(text) as unknown;
    },
  };
}

export async function inspectVaultBusy(vaultPath: string, io: BusyIo = defaultBusyIo()): Promise<{ busy: boolean; warning?: string }> {
  let running = false;
  try {
    running = await io.isRunning();
  } catch {
    return { busy: false, warning: '无法检查 Obsidian 是否在运行，未把 Vault 视为占用。' };
  }
  if (!running) return { busy: false };
  let parsed: unknown;
  try {
    parsed = await io.readConfig();
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return { busy: false };
    return { busy: false, warning: '无法读取 Obsidian 的 obsidian.json，未把 Vault 视为占用。' };
  }
  const open = readOpenFlag(parsed, vaultPath);
  if (open === 'invalid') {
    return { busy: false, warning: 'Obsidian 的 obsidian.json 无法识别，未把 Vault 视为占用。' };
  }
  return { busy: open };
}
