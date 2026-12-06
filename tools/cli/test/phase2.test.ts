import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { pruneVault } from '../src/prune.js';
import { loadRegistry } from '../src/registry.js';
import { loadState } from '../src/store.js';
import { sha256 } from '../src/hash.js';
import { copySchemas, gitAvailable, lockFrom, makeTempDir, stamp, writeJson } from './helpers.js';

const execFileAsync = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function temp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function manifest(id: string): Buffer {
  return Buffer.from(JSON.stringify({ id, name: id, version: '1.0.0', minAppVersion: '0.15.0' }));
}

function installFetch(handler: (url: string) => Response): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], {
    cwd,
  });
}

async function emptyRegistry(): Promise<string> {
  const root = await temp('registry-');
  await copySchemas(root);
  await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default' });
  await writeJson(path.join(root, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
  return root;
}

describe('lock 与 update', () => {
  it('只补未入锁的插件，已有版本保持不动', async () => {
    const root = await emptyRegistry();
    const oldMain = Buffer.from('old-alpha');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'off',
    });
    await writeJson(path.join(root, 'registry', 'plugins', 'beta.json'), {
      id: 'beta',
      name: 'Beta',
      source: 'github',
      repo: 'me/beta',
      settings: 'off',
    });
    await writeJson(
      path.join(root, 'registry', 'plugins.lock.json'),
      lockFrom({
        alpha: { repo: 'me/alpha', version: '0.9.0', files: { 'manifest.json': manifest('alpha'), 'main.js': oldMain } },
      }),
    );
    const vault = await temp('vault-');
    await fs.writeFile(path.join(vault, 'keep.txt'), 'stay');
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      obsidianVersion: '1.7.7',
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    const restore = installFetch((url) => {
      if (url.includes('community-plugins.json') || url.includes('/me/alpha/')) throw new Error(`不应请求 ${url}`);
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: '1.0.0', draft: false });
      if (url.endsWith('/manifest.json')) return new Response(manifest('beta'));
      if (url.endsWith('/main.js')) return new Response(Buffer.from('beta-body'));
      return new Response('missing', { status: 404 });
    });
    try {
      expect(await run(['--config-dir', configDir, 'lock'])).toBe(0);
      const lock = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')) as {
        plugins: Record<string, { version: string; files: Record<string, { sha256: string }> }>;
      };
      expect(lock.plugins.alpha?.version).toBe('0.9.0');
      expect(lock.plugins.alpha?.files['main.js']?.sha256).toBe(sha256(oldMain));
      expect(lock.plugins.beta?.version).toBe('1.0.0');
      expect(lock.plugins.beta?.files['styles.css']).toBeUndefined();
      expect(await fs.readFile(path.join(vault, 'keep.txt'), 'utf8')).toBe('stay');
      await expect(fs.access(path.join(vault, '.obsidian'))).rejects.toThrow();
    } finally {
      restore();
    }
  });

  it('community 仓库与官方列表不一致时不写锁', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'community',
      repo: 'evil/alpha',
      settings: 'off',
    });
    const before = await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8');
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), { registry: root, vaults: [] });
    const restore = installFetch((url) => {
      if (url.includes('community-plugins.json')) {
        return Response.json([{ id: 'alpha', name: 'Alpha', repo: 'me/alpha' }]);
      }
      throw new Error(`不应请求 ${url}`);
    });
    try {
      expect(await run(['--config-dir', configDir, 'lock'])).toBe(1);
      expect(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')).toBe(before);
    } finally {
      restore();
    }
  });

  it('update 把指定插件推进到最新 Release，已是最新时不改锁文件', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'off',
    });
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), { registry: root, vaults: [] });
    const bodies: Record<string, Buffer> = { '1.0.0': Buffer.from('v1'), '2.0.0': Buffer.from('v2') };
    let latest = '1.0.0';
    const restore = installFetch((url) => {
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: latest, draft: false });
      const tag = url.match(/download\/([^/]+)\//)?.[1];
      if (url.endsWith('/manifest.json')) return new Response(manifest('alpha'));
      if (url.endsWith('/main.js')) return new Response(bodies[tag ?? ''] ?? Buffer.from('missing'));
      return new Response('missing', { status: 404 });
    });
    try {
      expect(await run(['--config-dir', configDir, 'update'])).toBe(2);
      expect(await run(['--config-dir', configDir, 'update', 'missing'])).toBe(2);
      expect(await run(['--config-dir', configDir, 'update', 'alpha'])).toBe(0);
      const first = await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8');
      expect(first).toContain('"1.0.0"');
      latest = '1.0.0';
      expect(await run(['--config-dir', configDir, 'update', 'alpha'])).toBe(0);
      expect(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')).toBe(first);
      latest = '2.0.0';
      expect(await run(['--config-dir', configDir, 'update', '--all'])).toBe(0);
      const second = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')) as {
        plugins: { alpha: { version: string; files: { 'main.js': { sha256: string } } } };
      };
      expect(second.plugins.alpha.version).toBe('2.0.0');
      expect(second.plugins.alpha.files['main.js'].sha256).toBe(sha256(bodies['2.0.0'] ?? Buffer.from('')));
    } finally {
      restore();
    }
  });
});

describe('两台机器同步锁', () => {
  it('推进锁并提交后，另一台 pull 再 apply 得到同一哈希', async () => {
    if (!(await gitAvailable())) return;
    const parent = await temp('machines-');
    const origin = path.join(parent, 'origin');
    await fs.mkdir(origin);
    await copySchemas(origin);
    await writeJson(path.join(origin, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'off',
    });
    await writeJson(path.join(origin, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true } },
    });
    await writeJson(path.join(origin, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
    await git(origin, ['init', '-b', 'main']);
    await git(origin, ['add', '-A']);
    await git(origin, ['commit', '-m', 'init']);
    const other = path.join(parent, 'other');
    await execFileAsync('git', ['-c', 'core.autocrlf=false', 'clone', origin, other]);
    const vault = await temp('vault-');
    const configA = await temp('config-a-');
    const configB = await temp('config-b-');
    await writeJson(path.join(configA, 'config.json'), { registry: origin, vaults: [] });
    await writeJson(path.join(configB, 'config.json'), {
      registry: other,
      obsidianVersion: '1.7.7',
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    const bodies: Record<string, Buffer> = { '1.0.0': Buffer.from('machine-v1'), '2.0.0': Buffer.from('machine-v2') };
    let latest = '1.0.0';
    const restore = installFetch((url) => {
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: latest, draft: false });
      const tag = decodeURIComponent(url.match(/download\/([^/]+)\//)?.[1] ?? '');
      if (url.endsWith('/manifest.json')) return new Response(manifest('alpha'));
      if (url.endsWith('/main.js')) return new Response(bodies[tag] ?? Buffer.from('missing'));
      return new Response('missing', { status: 404 });
    });
    try {
      expect(await run(['--config-dir', configA, 'lock'])).toBe(0);
      await git(origin, ['add', '-A']);
      await git(origin, ['commit', '-m', 'lock 1.0.0']);
      expect(await run(['--config-dir', configB, 'pull'])).toBe(0);
      expect(await run(['--config-dir', configB, 'apply', '--vault', 'notes'])).toBe(0);
      const installed = await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'));
      expect(installed.equals(bodies['1.0.0'] ?? Buffer.from(''))).toBe(true);
      latest = '2.0.0';
      expect(await run(['--config-dir', configA, 'update', 'alpha'])).toBe(0);
      await git(origin, ['add', '-A']);
      await git(origin, ['commit', '-m', 'lock 2.0.0']);
      expect(await run(['--config-dir', configB, 'pull'])).toBe(0);
      expect(await run(['--config-dir', configB, 'apply', '--vault', 'notes'])).toBe(0);
      const updated = await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'));
      const lock = JSON.parse(await fs.readFile(path.join(other, 'registry', 'plugins.lock.json'), 'utf8')) as {
        plugins: { alpha: { files: { 'main.js': { sha256: string } } } };
      };
      expect(updated.equals(bodies['2.0.0'] ?? Buffer.from(''))).toBe(true);
      expect(sha256(updated)).toBe(lock.plugins.alpha.files['main.js'].sha256);
    } finally {
      restore();
    }
  });
});

describe('export 与 prune', () => {
  it('只写回官方插件，不把密钥字段写入模板', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'plugins', 'gamma.json'), {
      id: 'gamma',
      name: 'Gamma',
      source: 'community',
      repo: 'me/gamma',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'registry', 'plugins', 'delta.json'), {
      id: 'delta',
      name: 'Delta',
      source: 'community',
      repo: 'me/delta',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'gamma.json'), {
      keys: ['format'],
      values: { format: 'old' },
    });
    const deltaTemplate = `${JSON.stringify({ keys: ['apiKey'], values: { apiKey: 'old' } }, null, 2)}\n`;
    await fs.writeFile(path.join(root, 'settings', 'plugins', 'delta.json'), deltaTemplate);
    const vault = await temp('vault-');
    const plugins = path.join(vault, '.obsidian', 'plugins');
    await fs.mkdir(path.join(plugins, 'alpha'), { recursive: true });
    await fs.mkdir(path.join(plugins, 'beta'), { recursive: true });
    await fs.mkdir(path.join(plugins, 'gamma'), { recursive: true });
    await fs.mkdir(path.join(plugins, 'delta'), { recursive: true });
    await fs.writeFile(path.join(plugins, 'alpha', 'manifest.json'), manifest('alpha'));
    await fs.writeFile(path.join(plugins, 'alpha', 'data.json'), 'not-json{');
    await fs.writeFile(path.join(plugins, 'beta', 'manifest.json'), manifest('beta'));
    await fs.writeFile(path.join(plugins, 'gamma', 'manifest.json'), manifest('gamma'));
    await fs.writeFile(path.join(plugins, 'gamma', 'data.json'), JSON.stringify({ format: 'new', token: 'secret-value' }));
    await fs.writeFile(path.join(plugins, 'delta', 'manifest.json'), manifest('delta'));
    await fs.writeFile(path.join(plugins, 'delta', 'data.json'), JSON.stringify({ apiKey: 'sek' }));
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    const restore = installFetch((url) => {
      if (!url.includes('community-plugins.json')) return new Response('no', { status: 404 });
      return Response.json([
        { id: 'alpha', name: 'Alpha', repo: 'me/alpha' },
        { id: 'gamma', name: 'Gamma', repo: 'me/gamma' },
        { id: 'delta', name: 'Delta', repo: 'me/delta' },
      ]);
    });
    try {
      expect(await run(['--config-dir', configDir, 'export', '--vault', 'notes'])).toBe(1);
      const alpha = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins', 'alpha.json'), 'utf8')) as {
        settings: string;
        repo: string;
      };
      expect(alpha).toMatchObject({ id: 'alpha', source: 'community', repo: 'me/alpha', settings: 'off' });
      await expect(fs.access(path.join(root, 'registry', 'plugins', 'beta.json'))).rejects.toThrow();
      await expect(fs.access(path.join(root, 'settings', 'plugins', 'alpha.json'))).rejects.toThrow();
      const gamma = JSON.parse(await fs.readFile(path.join(root, 'settings', 'plugins', 'gamma.json'), 'utf8')) as {
        keys: string[];
        values: Record<string, unknown>;
      };
      expect(gamma.keys).toEqual(['format']);
      expect(gamma.values).toEqual({ format: 'new' });
      expect(await fs.readFile(path.join(root, 'settings', 'plugins', 'delta.json'), 'utf8')).toBe(deltaTemplate);
    } finally {
      restore();
    }
  });

  it('prune 只删除 CLI 安装且已离开 Profile 的插件', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true } },
    });
    const vault = await temp('vault-');
    const plugins = path.join(vault, '.obsidian', 'plugins');
    for (const id of ['alpha', 'beta', 'mine']) {
      await fs.mkdir(path.join(plugins, id), { recursive: true });
      await fs.writeFile(path.join(plugins, id, 'main.js'), id);
    }
    await fs.writeFile(path.join(vault, '.obsidian', 'community-plugins.json'), '["alpha","beta","mine"]\n');
    const configDir = await temp('config-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      obsidianVersion: '1.7.7',
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    await writeJson(path.join(configDir, 'state.json'), {
      vaults: { notes: { installedByTool: ['alpha', 'beta'] } },
    });
    expect(await run(['--config-dir', configDir, 'prune', '--vault', 'notes'])).toBe(0);
    await expect(fs.access(path.join(plugins, 'beta'))).rejects.toThrow();
    expect(await fs.readFile(path.join(plugins, 'alpha', 'main.js'), 'utf8')).toBe('alpha');
    expect(await fs.readFile(path.join(plugins, 'mine', 'main.js'), 'utf8')).toBe('mine');
    expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'community-plugins.json'), 'utf8'))).toEqual(['alpha', 'mine']);
    expect((await loadState(configDir)).vaults.notes?.installedByTool).toEqual(['alpha']);
    const before = await stamp(vault);
    expect(await run(['--config-dir', configDir, 'prune', '--vault', 'notes'])).toBe(0);
    expect(await stamp(vault)).toBe(before);

    const registry = await loadRegistry(root);
    await expect(
      pruneVault({
        registry,
        vault: { id: 'notes', path: vault, profile: 'default' },
        installedByTool: ['alpha', 'beta'],
        isVaultBusy: async () => ({ busy: true }),
        log: () => undefined,
      }),
    ).rejects.toThrow(/未删除插件/);
    expect(await fs.readFile(path.join(plugins, 'alpha', 'main.js'), 'utf8')).toBe('alpha');
  });
});
