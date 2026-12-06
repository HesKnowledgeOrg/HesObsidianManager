import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readOpenFlag } from '../src/busy.js';
import { releaseFileUrl } from '../src/download.js';
import { defaultConfigDir } from '../src/paths.js';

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
    expect(readOpenFlag(json, 'D:\\Notes')).toBe(true);
    expect(readOpenFlag(json, 'D:/Other')).toBe(false);
    expect(readOpenFlag([], 'D:/Notes')).toBe('invalid');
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
