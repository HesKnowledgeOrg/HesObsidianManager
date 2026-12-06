import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePluginRef } from '../src/add-cmd.js';
import { run } from '../src/cli.js';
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

async function registry(): Promise<{ root: string; configDir: string }> {
  const root = await temp('registry-');
  await copySchemas(root);
  await writeJson(path.join(root, 'profiles', 'default.json'), {
    name: 'default',
    use: {},
    exclude: ['templater-obsidian'],
  });
  await writeJson(path.join(root, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
  const configDir = await temp('config-');
  await writeJson(path.join(configDir, 'config.json'), { registry: root, vaults: [] });
  return { root, configDir };
}

describe('parsePluginRef', () => {
  it('识别插件 ID 和 GitHub 地址', () => {
    expect(parsePluginRef('templater-obsidian')).toEqual({ kind: 'id', id: 'templater-obsidian' });
    expect(parsePluginRef('https://github.com/SilentVoid13/Templater.git')).toEqual({
      kind: 'repo',
      repo: 'SilentVoid13/Templater',
    });
  });
});

describe('add', () => {
  it('用官方列表登记插件，写入 Profile 并补锁', async () => {
    const { root, configDir } = await registry();
    const restore = installFetch((url) => {
      if (url.includes('community-plugins.json')) {
        return Response.json([{ id: 'templater-obsidian', name: 'Templater', repo: 'silentvoid13/Templater' }]);
      }
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: '2.27.0', draft: false });
      if (url.endsWith('/manifest.json')) {
        return new Response(JSON.stringify({ id: 'templater-obsidian', name: 'Templater', minAppVersion: '1.5.0' }));
      }
      if (url.endsWith('/main.js')) return new Response('templater');
      return new Response('missing', { status: 404 });
    });
    try {
      expect(await run(['--config-dir', configDir, 'add', 'https://github.com/SilentVoid13/Templater'])).toBe(0);
      const plugin = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins', 'templater-obsidian.json'), 'utf8')) as {
        repo: string;
        source: string;
      };
      expect(plugin).toMatchObject({ id: 'templater-obsidian', source: 'community', repo: 'silentvoid13/Templater', settings: 'off' });
      const profile = JSON.parse(await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8')) as {
        use: Record<string, { enabled: boolean }>;
        exclude?: string[];
      };
      expect(profile.use['templater-obsidian']).toEqual({ enabled: true });
      expect(profile.exclude ?? []).not.toContain('templater-obsidian');
      const lockText = await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8');
      const profileText = await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8');
      expect(lockText).toContain('"2.27.0"');
      expect(await run(['--config-dir', configDir, 'add', 'templater-obsidian'])).toBe(0);
      expect(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')).toBe(lockText);
      expect(await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8')).toBe(profileText);
    } finally {
      restore();
    }
  });

  it('官方列表中没有的 ID 不写文件', async () => {
    const { root, configDir } = await registry();
    const before = await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8');
    const restore = installFetch((url) => {
      if (url.includes('community-plugins.json')) return Response.json([]);
      throw new Error(`不应请求 ${url}`);
    });
    try {
      expect(await run(['--config-dir', configDir, 'add', 'missing-plugin'])).toBe(2);
      await expect(fs.access(path.join(root, 'registry', 'plugins', 'missing-plugin.json'))).rejects.toThrow();
      expect(await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8')).toBe(before);
    } finally {
      restore();
    }
  });

  it('未进入社区的仓库按 manifest id 登记，并可以先不启用', async () => {
    const { root, configDir } = await registry();
    const restore = installFetch((url) => {
      if (url.includes('community-plugins.json')) return Response.json([]);
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: '1.0.0', draft: false });
      if (url.endsWith('/manifest.json')) return new Response(JSON.stringify({ id: 'my-plugin', name: 'Mine', minAppVersion: '0.15.0' }));
      if (url.endsWith('/main.js')) return new Response('mine');
      return new Response('missing', { status: 404 });
    });
    try {
      expect(await run(['--config-dir', configDir, 'add', 'https://github.com/me/my-plugin', '--disabled'])).toBe(0);
      const plugin = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins', 'my-plugin.json'), 'utf8')) as {
        source: string;
      };
      expect(plugin).toMatchObject({ source: 'github', repo: 'me/my-plugin', settings: 'off' });
      const profile = JSON.parse(await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8')) as {
        use: Record<string, { enabled: boolean }>;
      };
      expect(profile.use['my-plugin']).toEqual({ enabled: false });
    } finally {
      restore();
    }
  });
});
