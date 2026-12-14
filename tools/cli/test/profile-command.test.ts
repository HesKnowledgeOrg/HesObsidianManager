import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { loadConfig, saveConfig } from '../src/store.js';
import { copySchemas, makeTempDir, writeJson } from './helpers.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function temp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

async function setup(): Promise<{ configDir: string; registry: string; vault: string }> {
  const configDir = await temp('config-');
  const registry = await temp('registry-');
  const vault = await temp('vault-');
  await copySchemas(registry);
  await writeJson(path.join(registry, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
  await writeJson(path.join(registry, 'profiles', 'default.json'), { name: 'default' });
  await writeJson(path.join(registry, 'profiles', 'blog.json'), { name: 'blog' });
  await saveConfig(configDir, {
    registries: [{ id: 'registry', path: registry }],
    vaults: [{ id: 'notes', path: vault, profile: 'default', registry: 'registry' }],
  });
  return { configDir, registry, vault };
}

describe('profile commands', () => {
  it('切换 Vault 的 Profile，并提示预览和同步步骤', async () => {
    const { configDir, vault } = await setup();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => lines.push(String(message));
    try {
      expect(await run(['--config-dir', configDir, 'profile', 'use', 'blog', '--vault', 'notes'])).toBe(0);
    } finally {
      console.log = originalLog;
    }

    const config = await loadConfig(configDir);
    expect(config.vaults[0]?.profile).toBe('blog');
    expect(await fs.readdir(vault)).toEqual([]);
    expect(lines).toEqual([
      'notes: default -> blog',
      '运行 hom diff --vault notes 预览，再运行 hom apply --vault notes 同步。',
    ]);
  });

  it('列出 Profile 并标出当前 Vault 正在使用的项', async () => {
    const { configDir } = await setup();
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (message?: unknown) => lines.push(String(message));
    try {
      expect(await run(['--config-dir', configDir, 'profile', 'list', '--vault', 'notes'])).toBe(0);
    } finally {
      console.log = originalLog;
    }

    expect(lines).toEqual(['blog', 'default  (当前: notes)']);
  });

  it('拒绝不存在的 Profile，且不改动 Vault 配置', async () => {
    const { configDir } = await setup();
    const originalError = console.error;
    console.error = () => undefined;
    try {
      expect(await run(['--config-dir', configDir, 'profile', 'use', 'missing', '--vault', 'notes'])).toBe(2);
    } finally {
      console.error = originalError;
    }
    const config = await loadConfig(configDir);
    expect(config.vaults[0]?.profile).toBe('default');
  });
});
