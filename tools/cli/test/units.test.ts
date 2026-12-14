import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readOpenFlag } from '../src/busy.js';
import { releaseFileUrl } from '../src/download.js';
import { detectObsidianVersion } from '../src/obsidian-version.js';
import { defaultConfigDir, samePath } from '../src/paths.js';

describe('defaultConfigDir', () => {
  it('三个系统使用各自的配置目录', () => {
    expect(defaultConfigDir('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'C:\\Users\\a')).toBe(
      path.join('C:\\Users\\a\\AppData\\Roaming', 'hes-obsidian-manager'),
    );
    expect(defaultConfigDir('darwin', {}, '/Users/a')).toBe(
      path.join('/Users/a', 'Library', 'Application Support', 'hes-obsidian-manager'),
    );
    expect(defaultConfigDir('linux', {}, '/home/a')).toBe(path.join('/home/a', '.config', 'hes-obsidian-manager'));
    expect(defaultConfigDir('linux', { XDG_CONFIG_HOME: '/xdg' }, '/home/a')).toBe(
      path.join('/xdg', 'hes-obsidian-manager'),
    );
  });
});

describe('readOpenFlag', () => {
  it('只把 open 为 true 且路径相同的 Vault 视为打开', () => {
    const json = {
      vaults: {
        a: { path: 'D:/Notes', open: true },
        b: { path: 'D:/Other', open: false },
      },
    };
    expect(readOpenFlag(json, 'D:\\Notes', 'win32')).toBe(true);
    expect(readOpenFlag(json, 'D:/Other', 'win32')).toBe(false);
    expect(readOpenFlag([], 'D:/Notes', 'win32')).toBe('invalid');
  });
});

describe('samePath', () => {
  it('解析符号链接，并在 macOS / Windows 上不区分大小写', async () => {
    expect(samePath('D:\\Notes', 'd:/notes', 'win32')).toBe(true);
    expect(samePath('/Users/a/Notes', '/Users/a/notes', 'darwin')).toBe(true);
    expect(samePath('/home/a/Notes', '/home/a/notes', 'linux')).toBe(false);
    if (process.platform !== 'win32') {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'same-path-'));
      const real = path.join(dir, 'real');
      const link = path.join(dir, 'link');
      await fs.mkdir(real);
      await fs.symlink(real, link);
      try {
        expect(samePath(real, link)).toBe(true);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });
});

describe('detectObsidianVersion', () => {
  it('从配置目录里最高的 obsidian-<版本>.asar 读取版本', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'obsidian-app-'));
    await fs.writeFile(path.join(dir, 'obsidian-1.7.7.asar'), '');
    await fs.writeFile(path.join(dir, 'obsidian-1.15.0.asar'), '');
    await fs.writeFile(path.join(dir, 'obsidian.json'), '{}');
    expect(await detectObsidianVersion(dir)).toBe('1.15.0');
    expect(await detectObsidianVersion(path.join(dir, 'missing'))).toBeUndefined();
  });
});

describe('releaseFileUrl', () => {
  it('只拼出 Release 资产地址', () => {
    expect(releaseFileUrl('me/plugin', '1.2.3', 'main.js')).toBe(
      'https://github.com/me/plugin/releases/download/1.2.3/main.js',
    );
    expect(releaseFileUrl('me/plugin', '1.0.0+build', 'manifest.json')).toBe(
      'https://github.com/me/plugin/releases/download/1.0.0%2Bbuild/manifest.json',
    );
    expect(() => releaseFileUrl('me/plugin', '1.0.0', '../main.js')).toThrow(/不允许下载/);
  });
});
