import { describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import { buildPlan, compareVersions, writeActions } from '../src/plan.js';
import type { LockFile, PluginRecord, VaultView } from '../src/types.js';

const plugins = new Map<string, PluginRecord>([
  ['alpha', { id: 'alpha', name: 'Alpha', source: 'github', repo: 'me/alpha', settings: 'off', tags: [] }],
  ['beta', { id: 'beta', name: 'Beta', source: 'github', repo: 'me/beta', settings: 'managed', tags: [] }],
]);

const lock: LockFile = {
  lockVersion: 1,
  plugins: {
    alpha: {
      version: '1.0.0',
      repo: 'me/alpha',
      minAppVersion: '1.5.0',
      desktopOnly: false,
      files: { 'manifest.json': { sha256: 'a'.repeat(64) }, 'main.js': { sha256: 'b'.repeat(64) } },
    },
    beta: {
      version: '1.0.0',
      repo: 'me/beta',
      minAppVersion: '0.1.0',
      desktopOnly: false,
      files: { 'manifest.json': { sha256: 'c'.repeat(64) }, 'main.js': { sha256: 'd'.repeat(64) } },
    },
  },
};

function view(partial: Partial<VaultView> = {}): VaultView {
  return {
    enabled: [],
    dirs: new Set<string>(),
    hashes: new Map(),
    ...partial,
  };
}

describe('compareVersions', () => {
  it('按数字段比较', () => {
    expect(compareVersions('1.7.7', '1.7.6')).toBe(1);
    expect(compareVersions('1.4', '1.4.1')).toBe(-1);
    expect(compareVersions('0.15.0', '0.15.0')).toBe(0);
  });
});

describe('buildPlan', () => {
  it('目录不存在时安装并启用，已有本地插件保持不动', () => {
    const plan = buildPlan({
      resolved: new Map([['alpha', true]]),
      plugins,
      lock,
      view: view({ enabled: ['mine'], dirs: new Set(['mine']) }),
      installedByTool: [],
      obsidianVersion: '1.7.7',
    });
    expect(plan.items.map((item) => `${item.id}:${item.action}`)).toEqual(['alpha:install', 'alpha:enable', 'mine:keep']);
    expect(writeActions(plan)).toHaveLength(2);
    expect(plan.notices).toEqual([]);
  });

  it('本机版本过低时只标记 blocked', () => {
    const plan = buildPlan({
      resolved: new Map([['alpha', true]]),
      plugins,
      lock,
      view: view(),
      installedByTool: [],
      obsidianVersion: '1.0.0',
    });
    expect(plan.items).toEqual([
      expect.objectContaining({ id: 'alpha', action: 'blocked' }),
    ]);
    expect(writeActions(plan)).toHaveLength(0);
  });

  it('哈希不符且仍在启用列表中时恢复并禁用', () => {
    const plan = buildPlan({
      resolved: new Map([['alpha', false]]),
      plugins,
      lock,
      view: view({
        enabled: ['alpha'],
        dirs: new Set(['alpha']),
        hashes: new Map([['alpha', new Map([['manifest.json', 'a'.repeat(64)], ['main.js', 'f'.repeat(64)]])]]),
      }),
      installedByTool: [],
      obsidianVersion: '1.7.7',
    });
    expect(plan.items.map((item) => item.action)).toEqual(['restore', 'disable']);
  });

  it('CLI 装过但已离开 Profile 的插件只取消启用', () => {
    const plan = buildPlan({
      resolved: new Map(),
      plugins,
      lock,
      view: view({ enabled: ['alpha'], dirs: new Set(['alpha']) }),
      installedByTool: ['alpha'],
      obsidianVersion: '1.7.7',
    });
    expect(plan.items.map((item) => item.action)).toEqual(['retire']);
  });

  it('缺少锁记录时拒绝整个计划', () => {
    expect(() =>
      buildPlan({
        resolved: new Map([['gamma', true]]),
        plugins,
        lock,
        view: view(),
        installedByTool: [],
        obsidianVersion: '1.7.7',
      }),
    ).toThrow(AppError);
  });

  it('未配置 Obsidian 版本时给出一次提示，并计划写入 managed 配置', () => {
    const plan = buildPlan({
      resolved: new Map([['beta', true]]),
      plugins,
      lock,
      view: view(),
      installedByTool: [],
      templates: new Map([['beta', { keys: ['format'], values: { format: 'yyyy-MM-dd' } }]]),
      pluginData: new Map([['beta', { exists: false, invalid: false, value: undefined }]]),
    });
    expect(plan.notices).toEqual(['未配置 obsidianVersion，已跳过 minAppVersion 检查。']);
    expect(plan.items.map((item) => `${item.id}:${item.action}`)).toEqual(['beta:install', 'beta:enable', 'beta:settings']);
    expect(writeActions(plan)).toHaveLength(3);
  });

  it('配置冲突不计入待写入', () => {
    const plan = buildPlan({
      resolved: new Map([['beta', true]]),
      plugins,
      lock,
      view: view({
        dirs: new Set(['beta']),
        hashes: new Map([['beta', new Map([['manifest.json', 'c'.repeat(64)], ['main.js', 'd'.repeat(64)]])]]),
        enabled: ['beta'],
      }),
      installedByTool: [],
      obsidianVersion: '1.7.7',
      templates: new Map([['beta', { keys: ['format'], values: { format: 'new' } }]]),
      pluginData: new Map([['beta', { exists: true, invalid: false, value: { format: 'local' } }]]),
      settingsSnapshots: { beta: { format: 'old' } },
    });
    expect(plan.items.map((item) => item.action)).toEqual(['conflict']);
    expect(writeActions(plan)).toHaveLength(0);
  });
});
