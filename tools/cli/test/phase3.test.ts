import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { deployVault } from '../src/deploy.js';
import { loadRegistry } from '../src/registry.js';
import { loadState } from '../src/store.js';
import { copySchemas, filesOf, lockFrom, makeTempDir, stamp, writeJson } from './helpers.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function temp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

async function vaultWith(id: string, files: Record<string, Buffer>, data?: string): Promise<string> {
  const vault = await temp('vault-');
  const dir = path.join(vault, '.obsidian', 'plugins', id);
  await fs.mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(dir, name), body);
  await fs.writeFile(path.join(vault, '.obsidian', 'community-plugins.json'), '["alpha"]\n');
  if (data !== undefined) await fs.writeFile(path.join(dir, 'data.json'), data);
  return vault;
}

describe('配置同步', () => {
  it('seed 只在缺少 data.json 时写入，已有文件保持不动', async () => {
    const root = await temp('registry-');
    await copySchemas(root);
    const files = filesOf('alpha', 'alpha-body');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'seed',
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), {
      keys: ['format'],
      values: { format: 'yyyy-MM-dd', extra: 'seed' },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', use: { alpha: { enabled: true } } });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), lockFrom({ alpha: { repo: 'me/alpha', files } }));
    const configDir = await temp('config-');
    const fresh = await vaultWith('alpha', files);
    const kept = await vaultWith('alpha', files, '{"format":"local"}\n');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('不应下载');
    }) as typeof fetch;
    try {
      expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'fresh', '--path', fresh, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'kept', '--path', kept, '--profile', 'default'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'fresh'])).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(fresh, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'))).toEqual({
        format: 'yyyy-MM-dd',
        extra: 'seed',
      });
      const before = await fs.readFile(path.join(kept, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8');
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'kept'])).toBe(0);
      expect(await fs.readFile(path.join(kept, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe(before);
      expect((await loadState(configDir)).vaults.fresh?.settings).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('managed 写入模板更新，两边同时修改时保持 data.json 不动', async () => {
    const root = await temp('registry-');
    await copySchemas(root);
    const alphaFiles = filesOf('alpha', 'alpha-body');
    const betaFiles = filesOf('beta', 'beta-body');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'registry', 'plugins', 'beta.json'), {
      id: 'beta',
      name: 'Beta',
      source: 'github',
      repo: 'me/beta',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), {
      keys: ['format'],
      values: { format: 'yyyy-MM-dd' },
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'beta.json'), {
      keys: ['format'],
      values: { format: 'beta' },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true }, beta: { enabled: true } },
    });
    await writeJson(
      path.join(root, 'registry', 'plugins.lock.json'),
      lockFrom({ alpha: { repo: 'me/alpha', files: alphaFiles }, beta: { repo: 'me/beta', files: betaFiles } }),
    );
    const vault = await temp('vault-');
    for (const [id, files] of [['alpha', alphaFiles] as const, ['beta', betaFiles] as const]) {
      const dir = path.join(vault, '.obsidian', 'plugins', id);
      await fs.mkdir(dir, { recursive: true });
      for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(dir, name), body);
    }
    await fs.writeFile(path.join(vault, '.obsidian', 'community-plugins.json'), '["alpha","beta"]\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), '{"format":"local","extra":1}\n');
    const configDir = await temp('config-');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('不应下载');
    }) as typeof fetch;
    try {
      expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', vault, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'diff', '--vault', 'notes'])).toBe(1);
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'))).toEqual({
        format: 'yyyy-MM-dd',
        extra: 1,
      });
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'beta', 'data.json'), 'utf8'))).toEqual({
        format: 'beta',
      });
      expect((await loadState(configDir)).vaults.notes?.settings).toEqual({
        alpha: { format: 'yyyy-MM-dd' },
        beta: { format: 'beta' },
      });

      await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), { keys: ['format'], values: { format: 'dd/MM/yyyy' } });
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'))).toEqual({
        format: 'dd/MM/yyyy',
        extra: 1,
      });

      const drifted = '{"format":"local-again","extra":1}\n';
      await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), drifted);
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe(drifted);
      expect((await loadState(configDir)).vaults.notes?.settings?.alpha).toEqual({ format: 'dd/MM/yyyy' });

      await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), { keys: ['format'], values: { format: 'template' } });
      const conflicted = await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8');
      const betaBefore = await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'beta', 'data.json'), 'utf8');
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe(conflicted);
      await writeJson(path.join(root, 'settings', 'plugins', 'beta.json'), { keys: ['format'], values: { format: 'beta-new' } });
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe(conflicted);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'beta', 'data.json'), 'utf8'))).toEqual({
        format: 'beta-new',
      });
      expect(betaBefore).toContain('beta');

      const marked = [await stamp(vault), await stamp(configDir)].join('\n---\n');
      expect(await run(['--config-dir', configDir, 'check', '--vault', 'notes'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect([await stamp(vault), await stamp(configDir)].join('\n---\n')).toBe(marked);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('Obsidian 占用时写入插件文件，但推迟 data.json', async () => {
    const root = await temp('registry-');
    await copySchemas(root);
    const files = filesOf('alpha', 'alpha-body');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), { keys: ['format'], values: { format: 'yyyy-MM-dd' } });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', use: { alpha: { enabled: true } } });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), lockFrom({ alpha: { repo: 'me/alpha', files } }));
    const vault = await temp('vault-');
    const registry = await loadRegistry(root);
    const lines: string[] = [];
    const busy = await deployVault({
      mode: 'apply',
      registry,
      vault: { id: 'notes', path: vault, profile: 'default' },
      obsidianVersion: '1.7.7',
      installedByTool: [],
      download: async (_repo, _version, fileName) => {
        const body = files[fileName];
        if (!body) throw new Error(`missing ${fileName}`);
        return body;
      },
      isVaultBusy: async () => ({ busy: true }),
      log: (line) => lines.push(line),
    });
    expect(busy.exitCode).toBe(0);
    expect(busy.settingsSnapshots).toEqual({});
    expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('alpha-body');
    await expect(fs.access(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'))).rejects.toThrow();
    expect(lines.join('\n')).toContain('插件配置');

    const open = await deployVault({
      mode: 'apply',
      registry,
      vault: { id: 'notes', path: vault, profile: 'default' },
      obsidianVersion: '1.7.7',
      installedByTool: busy.installedByTool,
      settingsSnapshots: busy.settingsSnapshots,
      download: async () => {
        throw new Error('不应下载');
      },
      isVaultBusy: async () => ({ busy: false }),
      log: () => undefined,
    });
    expect(open.exitCode).toBe(0);
    expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'))).toEqual({
      format: 'yyyy-MM-dd',
    });
    expect(open.settingsSnapshots.alpha).toEqual({ format: 'yyyy-MM-dd' });
  });

  it('data.json 不是对象时保持原文件', async () => {
    const root = await temp('registry-');
    await copySchemas(root);
    const files = filesOf('alpha', 'alpha-body');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), { keys: ['format'], values: { format: 'yyyy-MM-dd' } });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', use: { alpha: { enabled: true } } });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), lockFrom({ alpha: { repo: 'me/alpha', files } }));
    const vault = await vaultWith('alpha', files, '[]\n');
    const configDir = await temp('config-');
    expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', vault, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe('[]\n');
  });

  it('prune 去掉已删除插件的配置快照', async () => {
    const root = await temp('registry-');
    await copySchemas(root);
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', use: { alpha: { enabled: true } } });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'plugins', 'beta'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'community-plugins.json'), '["beta"]\n');
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      obsidianVersion: '1.7.7',
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    await writeJson(path.join(configDir, 'state.json'), {
      vaults: { notes: { installedByTool: ['beta'], settings: { beta: { format: 'old' }, alpha: { format: 'keep' } } } },
    });
    expect(await run(['--config-dir', configDir, 'prune', '--vault', 'notes'])).toBe(0);
    expect((await loadState(configDir)).vaults.notes?.settings).toEqual({ alpha: { format: 'keep' } });
  });
});
