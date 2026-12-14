import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { sha256 } from './hash.js';
import { writeBufferAtomic, writeJsonAtomic } from './json-file.js';
import { assertThemeName } from './registry.js';
import type { SurfacePlan } from './surface.js';
import { canonicalizeChords } from './surface.js';
import type { HotkeyChord, HotkeyModifier, ThemeLockEntry } from './types.js';

const MODIFIERS = new Set<HotkeyModifier>(['Alt', 'Ctrl', 'Meta', 'Mod', 'Shift']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface AppearanceView {
  invalid: boolean;
  cssTheme?: string;
  cssThemeInvalid: boolean;
  snippets: string[] | null;
  raw: Record<string, unknown>;
}

export interface HotkeyView {
  invalid: boolean;
  commands: Map<string, HotkeyChord[]>;
  unreadable: Set<string>;
  raw: Record<string, unknown>;
}

async function readObject(file: string): Promise<{ missing: true } | { invalid: true } | { value: Record<string, unknown> }> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return { missing: true };
    throw new AppError(`无法读取 ${file}`);
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) return { invalid: true };
    return { value: parsed };
  } catch {
    return { invalid: true };
  }
}

function asChords(value: unknown): HotkeyChord[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined;
  const chords: HotkeyChord[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.key !== 'string' || !/^\S+$/.test(item.key) || !Array.isArray(item.modifiers)) return undefined;
    const modifiers: HotkeyModifier[] = [];
    for (const modifier of item.modifiers) {
      if (typeof modifier !== 'string' || !MODIFIERS.has(modifier as HotkeyModifier) || modifiers.includes(modifier as HotkeyModifier)) {
        return undefined;
      }
      modifiers.push(modifier as HotkeyModifier);
    }
    chords.push({ modifiers, key: item.key });
  }
  return chords;
}

export async function readAppearance(vaultPath: string): Promise<AppearanceView> {
  const file = path.join(vaultPath, '.obsidian', 'appearance.json');
  const read = await readObject(file);
  if ('missing' in read) return { invalid: false, cssThemeInvalid: false, snippets: [], raw: {} };
  if ('invalid' in read) return { invalid: true, cssThemeInvalid: false, snippets: null, raw: {} };
  const cssTheme = read.value.cssTheme;
  const list = read.value.enabledCssSnippets;
  const present = Object.prototype.hasOwnProperty.call(read.value, 'cssTheme');
  return {
    invalid: false,
    cssTheme: typeof cssTheme === 'string' ? cssTheme : undefined,
    cssThemeInvalid: present && typeof cssTheme !== 'string',
    snippets: Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : list === undefined ? [] : null,
    raw: read.value,
  };
}

export async function readHotkeys(vaultPath: string): Promise<HotkeyView> {
  const file = path.join(vaultPath, '.obsidian', 'hotkeys.json');
  const read = await readObject(file);
  if ('missing' in read) return { invalid: false, commands: new Map(), unreadable: new Set(), raw: {} };
  if ('invalid' in read) return { invalid: true, commands: new Map(), unreadable: new Set(), raw: {} };
  const commands = new Map<string, HotkeyChord[]>();
  const unreadable = new Set<string>();
  for (const [id, value] of Object.entries(read.value)) {
    const chords = asChords(value);
    if (!chords) unreadable.add(id);
    else commands.set(id, chords);
  }
  return { invalid: false, commands, unreadable, raw: read.value };
}

export async function readSnippetHash(vaultPath: string, name: string): Promise<string | undefined> {
  const file = path.join(vaultPath, '.obsidian', 'snippets', `${name}.css`);
  try {
    return sha256(await fs.readFile(file));
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return undefined;
    throw new AppError(`无法读取 ${file}`);
  }
}

export async function readRepoSnippetHash(root: string, name: string): Promise<string> {
  const file = path.join(root, 'snippets', `${name}.css`);
  try {
    return sha256(await fs.readFile(file));
  } catch {
    throw new AppError(`缺少片段 snippets/${name}.css`);
  }
}

export async function themeFilesReady(vaultPath: string, themeName: string, entry: ThemeLockEntry): Promise<boolean> {
  assertThemeName(themeName);
  const dir = path.join(vaultPath, '.obsidian', 'themes', themeName);
  for (const fileName of ['manifest.json', 'theme.css'] as const) {
    try {
      const body = await fs.readFile(path.join(dir, fileName));
      if (sha256(body) !== entry.files[fileName].sha256) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export async function themeDirPresent(vaultPath: string, themeName: string): Promise<boolean> {
  assertThemeName(themeName);
  try {
    const stat = await fs.stat(path.join(vaultPath, '.obsidian', 'themes', themeName));
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export async function writeSnippetFile(vaultPath: string, name: string, body: Buffer): Promise<void> {
  await writeBufferAtomic(path.join(vaultPath, '.obsidian', 'snippets', `${name}.css`), body);
}

export async function writeThemeFiles(vaultPath: string, themeName: string, files: Record<string, Buffer>): Promise<void> {
  assertThemeName(themeName);
  const dir = path.join(vaultPath, '.obsidian', 'themes', themeName);
  for (const [fileName, body] of Object.entries(files)) {
    if (fileName !== 'manifest.json' && fileName !== 'theme.css') throw new AppError(`${themeName} 包含不允许写入的文件 ${fileName}`);
    await writeBufferAtomic(path.join(dir, fileName), body);
  }
}

export function verifyThemeRelease(themeName: string, files: Record<string, Buffer>, entry: ThemeLockEntry): void {
  for (const fileName of ['manifest.json', 'theme.css'] as const) {
    const body = files[fileName];
    if (!body) throw new AppError(`${themeName} 缺少 ${fileName}`);
    if (sha256(body) !== entry.files[fileName].sha256) throw new AppError(`${themeName} 的 ${fileName} 哈希与锁不符`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(files['manifest.json']?.toString('utf8') ?? '') as unknown;
  } catch {
    throw new AppError(`${themeName} 的 manifest.json 无法解析`);
  }
  if (!isRecord(manifest) || manifest.name !== themeName) {
    throw new AppError(`${themeName} 的 manifest name 为 ${String(isRecord(manifest) ? manifest.name : manifest)}`);
  }
}

export async function writeAppearance(
  vaultPath: string,
  raw: Record<string, unknown>,
  patch: { snippetList?: string[]; cssThemeWrite?: string },
): Promise<void> {
  if (patch.snippetList === undefined && patch.cssThemeWrite === undefined) return;
  const next = { ...raw };
  if (patch.snippetList) next.enabledCssSnippets = patch.snippetList;
  if (patch.cssThemeWrite !== undefined) next.cssTheme = patch.cssThemeWrite;
  await writeJsonAtomic(path.join(vaultPath, '.obsidian', 'appearance.json'), next);
}

export async function writeHotkeys(vaultPath: string, raw: Record<string, unknown>, plan: SurfacePlan): Promise<void> {
  if (plan.hotkeyMutations.length === 0) return;
  const next = { ...raw };
  for (const mutation of plan.hotkeyMutations) {
    if (mutation.chords === null) delete next[mutation.id];
    else next[mutation.id] = canonicalizeChords(mutation.chords);
  }
  await writeJsonAtomic(path.join(vaultPath, '.obsidian', 'hotkeys.json'), next);
}
