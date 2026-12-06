import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { deployVault } from '../src/deploy.js';
import { sha256 } from '../src/hash.js';
import { loadRegistry, resolveHotkeys, resolveSnippets, resolveThemeChoice } from '../src/registry.js';
import { loadState } from '../src/store.js';
import { canonicalizeChords, decideSnippet, sameChords } from '../src/surface.js';
import { themeIdFromName } from '../src/theme-cmd.js';
import type { ProfileFile } from '../src/types.js';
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

async function emptyRegistry(): Promise<string> {
  const root = await temp('registry-');
  await copySchemas(root);
  await writeJson(path.join(root, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
  await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default' });
  return root;
}

async function bind(root: string, vault: string, profile = 'default', version?: string): Promise<string> {
  const configDir = await temp('config-');
  const args = ['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', vault, '--profile', profile];
  if (version) args.push('--obsidian-version', version);
  expect(await run(args)).toBe(0);
  return configDir;
}

function withFetch(handler: (url: string) => Response): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
}

describe('片段、快捷键和主题', () => {
  it('合并片段、主题和快捷键时按条目覆盖，不连带改掉别的字段', () => {
    const parent: ProfileFile = {
      name: 'default',
      use: {},
      exclude: [],
      theme: 'minimal',
      hotkeys: 'base',
      snippets: { use: { wide: { enabled: true } }, exclude: [] },
    };
    const child: ProfileFile = {
      name: 'writing',
      extends: 'default',
      use: {},
      exclude: [],
      theme: '',
      snippets: { use: { narrow: { enabled: false } }, exclude: ['wide'] },
    };
    const profiles = new Map<string, ProfileFile>([
      ['default', parent],
      ['writing', child],
    ]);
    expect([...resolveSnippets('writing', profiles)]).toEqual([['narrow', false]]);
    expect(resolveThemeChoice('writing', profiles)).toEqual({ managed: true, id: '' });
    expect(resolveThemeChoice('default', profiles)).toEqual({ managed: true, id: 'minimal' });
    const docs = new Map([
      [
        'base',
        {
          name: 'base',
          exclude: [],
          commands: { 'editor:save': [{ modifiers: ['Mod' as const], key: 'S' }] },
        },
      ],
      [
        'extra',
        {
          name: 'extra',
          extends: 'base',
          exclude: [] as string[],
          commands: { 'editor:save': [{ modifiers: ['Ctrl' as const, 'Shift' as const], key: 'S' }] },
        },
      ],
    ]);
    expect(resolveHotkeys('extra', docs).get('editor:save')).toEqual([{ modifiers: ['Ctrl', 'Shift'], key: 'S' }]);
    docs.get('extra')!.exclude = ['editor:save'];
    docs.get('extra')!.commands = {};
    expect(resolveHotkeys('extra', docs).has('editor:save')).toBe(false);
    expect(themeIdFromName('Blue Topaz')).toBe('blue-topaz');
    expect(sameChords([{ modifiers: ['Shift', 'Ctrl'], key: 'B' }], [{ modifiers: ['Ctrl', 'Shift'], key: 'B' }])).toBe(true);
    expect(canonicalizeChords([{ modifiers: ['Shift', 'Ctrl'], key: 'B' }])).toEqual([{ modifiers: ['Ctrl', 'Shift'], key: 'B' }]);
    expect(decideSnippet({ name: 'wide', repoHash: 'a', vaultHash: 'b', installed: false }).conflict).toBe(true);
    expect(decideSnippet({ name: 'wide', repoHash: 'a', vaultHash: 'a', installed: false })).toMatchObject({ write: false, hash: 'a', own: false });
  });

  it('按 Profile 写入片段，保留外观里的其他设置，并在再次 apply 时保持不变', async () => {
    const root = await emptyRegistry();
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), 'table { width: 100%; }\n');
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      snippets: { use: { wide: { enabled: true } } },
    });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'snippets'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'local.css'), 'local\n');
    await writeJson(path.join(vault, '.obsidian', 'appearance.json'), {
      theme: 'moonstone',
      baseFontSize: 16,
      accentColor: '#ff0000',
      cssTheme: 'Kept',
      enabledCssSnippets: ['local', 'wide'],
    });
    const configDir = await bind(root, vault);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    const appearance = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8')) as Record<string, unknown>;
    expect(appearance.theme).toBe('moonstone');
    expect(appearance.baseFontSize).toBe(16);
    expect(appearance.accentColor).toBe('#ff0000');
    expect(appearance.cssTheme).toBe('Kept');
    expect(appearance.enabledCssSnippets).toEqual(['local', 'wide']);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'utf8')).toBe('table { width: 100%; }\n');
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'local.css'), 'utf8')).toBe('local\n');
    const state = await loadState(configDir);
    expect(state.vaults.notes?.installedSnippets).toEqual(['wide']);
    expect(state.vaults.notes?.snippets?.wide).toBe(sha256(Buffer.from('table { width: 100%; }\n')));
    const vaultStamp = await stamp(vault);
    const stateStamp = await stamp(configDir);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    expect(await stamp(vault)).toBe(vaultStamp);
    expect(await stamp(configDir)).toBe(stateStamp);
  });

  it('没有快照且内容不同的片段不被覆盖，不在 Profile 中的片段保持原样', async () => {
    const root = await emptyRegistry();
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), 'repo\n');
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      snippets: { use: { wide: { enabled: true } } },
    });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'snippets'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'vault\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'local.css'), 'local\n');
    await writeJson(path.join(vault, '.obsidian', 'appearance.json'), {
      theme: 'obsidian',
      enabledCssSnippets: ['local'],
    });
    const before = await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'));
    const configDir = await bind(root, vault);
    expect(await run(['--config-dir', configDir, 'diff', '--vault', 'notes'])).toBe(1);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'))).toEqual(before);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'local.css'), 'utf8')).toBe('local\n');
    const appearance = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8')) as { enabledCssSnippets: string[]; theme: string };
    expect(appearance.theme).toBe('obsidian');
    expect(appearance.enabledCssSnippets).toEqual(['local', 'wide']);
    expect((await loadState(configDir)).vaults.notes?.installedSnippets).toBeUndefined();
  });

  it('快捷键只改点名的命令，空数组会卸掉按键，离开管理且未改动时恢复默认', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'hotkeys', 'main.json'), {
      commands: {
        'editor:save': [{ modifiers: ['Mod'], key: 'S' }],
        'editor:toggle-bold': [{ modifiers: ['Shift', 'Ctrl'], key: 'B' }],
        'app:go-back': [],
      },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', hotkeys: 'main' });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian'), { recursive: true });
    await writeJson(path.join(vault, '.obsidian', 'hotkeys.json'), {
      'editor:save': [{ modifiers: ['Mod'], key: 'S' }],
      'editor:toggle-bold': [{ modifiers: ['Mod'], key: 'B' }],
      'graph:open': [{ modifiers: ['Mod'], key: 'G' }],
    });
    const configDir = await bind(root, vault);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    const written = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'hotkeys.json'), 'utf8')) as Record<string, { modifiers: string[]; key: string }[]>;
    expect(written['editor:save']).toEqual([{ modifiers: ['Mod'], key: 'S' }]);
    expect(written['editor:toggle-bold']).toEqual([{ modifiers: ['Ctrl', 'Shift'], key: 'B' }]);
    expect(written['app:go-back']).toEqual([]);
    expect(written['graph:open']).toEqual([{ modifiers: ['Mod'], key: 'G' }]);

    await writeJson(path.join(root, 'hotkeys', 'main.json'), {
      commands: {
        'editor:save': [{ modifiers: ['Mod', 'Shift'], key: 'S' }],
        'editor:toggle-bold': [{ modifiers: ['Alt'], key: 'B' }],
        'app:go-back': [],
      },
    });
    await writeJson(path.join(vault, '.obsidian', 'hotkeys.json'), {
      ...written,
      'editor:toggle-bold': [{ modifiers: ['Meta'], key: 'B' }],
    });
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    const conflicted = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'hotkeys.json'), 'utf8')) as Record<string, { modifiers: string[]; key: string }[]>;
    expect(conflicted['editor:save']).toEqual([{ modifiers: ['Mod', 'Shift'], key: 'S' }]);
    expect(conflicted['editor:toggle-bold']).toEqual([{ modifiers: ['Meta'], key: 'B' }]);
    expect(conflicted['app:go-back']).toEqual([]);

    await writeJson(path.join(root, 'hotkeys', 'main.json'), {
      commands: {
        'editor:save': [{ modifiers: ['Mod', 'Shift'], key: 'S' }],
        'editor:toggle-bold': [{ modifiers: ['Alt'], key: 'B' }],
      },
    });
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
    const restored = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'hotkeys.json'), 'utf8')) as Record<string, unknown>;
    expect(restored['app:go-back']).toBeUndefined();
    expect(restored['graph:open']).toEqual([{ modifiers: ['Mod'], key: 'G' }]);
    expect(restored['editor:toggle-bold']).toEqual([{ modifiers: ['Meta'], key: 'B' }]);
  });

  it('安装社区主题并只改 cssTheme；哈希不符或版本过低时不改外观', async () => {
    const themeName = 'Blue Topaz';
    const manifest = Buffer.from(JSON.stringify({ name: themeName, version: '1.2.0', minAppVersion: '0.16.0' }));
    const css = Buffer.from('body { color: blue; }\n');
    const root = await emptyRegistry();
    const restore = withFetch((url) => {
      if (url.includes('community-css-themes.json')) {
        return jsonResponse([
          { name: themeName, repo: 'me/topaz' },
          { name: 'Old Theme', repo: 'me/old', legacy: true },
        ]);
      }
      if (url.includes('/releases/latest')) return jsonResponse({ tag_name: '1.2.0' });
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/theme.css')) return new Response(css);
      throw new Error(url);
    });
    try {
      const legacyRoot = await emptyRegistry();
      const legacyConfig = await temp('config-');
      expect(
        await run(['--config-dir', legacyConfig, 'init', '--registry', legacyRoot, '--vault', 'notes', '--path', await temp('vault-'), '--profile', 'default']),
      ).toBe(0);
      expect(await run(['--config-dir', legacyConfig, 'theme', 'add', 'Old Theme'])).toBe(2);
      await expect(fs.access(path.join(legacyRoot, 'registry', 'themes', 'old-theme.json'))).rejects.toThrow();
    } finally {
      restore();
    }

    const catalog = await emptyRegistry();
    const restoreAdd = withFetch((url) => {
      if (url.includes('community-css-themes.json')) return jsonResponse([{ name: themeName, repo: 'me/topaz' }]);
      if (url.includes('/releases/latest')) return jsonResponse({ tag_name: '1.2.0' });
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/theme.css')) return new Response(css);
      throw new Error(url);
    });
    let configDir = '';
    try {
      configDir = await temp('config-');
      expect(await run(['--config-dir', configDir, 'init', '--registry', catalog, '--vault', 'notes', '--path', await temp('vault-'), '--profile', 'default'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'theme', 'add', 'https://github.com/me/topaz'])).toBe(0);
    } finally {
      restoreAdd();
    }
    const record = JSON.parse(await fs.readFile(path.join(catalog, 'registry', 'themes', 'blue-topaz.json'), 'utf8')) as { id: string; name: string; repo: string };
    expect(record).toMatchObject({ id: 'blue-topaz', name: themeName, repo: 'me/topaz', source: 'community' });
    const profile = JSON.parse(await fs.readFile(path.join(catalog, 'profiles', 'default.json'), 'utf8')) as { theme: string };
    expect(profile.theme).toBe('blue-topaz');

    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian'), { recursive: true });
    await writeJson(path.join(vault, '.obsidian', 'appearance.json'), {
      theme: 'moonstone',
      baseFontSize: 18,
      cssTheme: 'Local',
    });
    const applyConfig = await bind(catalog, vault, 'default', '1.7.7');
    const wrong = JSON.parse(await fs.readFile(path.join(catalog, 'registry', 'themes.lock.json'), 'utf8')) as {
      themes: { 'blue-topaz': { files: { 'theme.css': { sha256: string } } } };
    };
    const savedHash = wrong.themes['blue-topaz'].files['theme.css'].sha256;
    wrong.themes['blue-topaz'].files['theme.css'].sha256 = 'a'.repeat(64);
    await writeJson(path.join(catalog, 'registry', 'themes.lock.json'), wrong);
    const restoreBad = withFetch((url) => {
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/theme.css')) return new Response(css);
      throw new Error(url);
    });
    try {
      expect(await run(['--config-dir', applyConfig, 'apply', '--vault', 'notes'])).toBe(1);
    } finally {
      restoreBad();
    }
    expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8'))).toMatchObject({
      theme: 'moonstone',
      baseFontSize: 18,
      cssTheme: 'Local',
    });
    await expect(fs.access(path.join(vault, '.obsidian', 'themes', themeName))).rejects.toThrow();

    wrong.themes['blue-topaz'].files['theme.css'].sha256 = savedHash;
    await writeJson(path.join(catalog, 'registry', 'themes.lock.json'), wrong);
    const restoreGood = withFetch((url) => {
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/theme.css')) return new Response(css);
      throw new Error(url);
    });
    try {
      expect(await run(['--config-dir', applyConfig, 'apply', '--vault', 'notes'])).toBe(0);
    } finally {
      restoreGood();
    }
    const appearance = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8')) as Record<string, unknown>;
    expect(appearance).toMatchObject({ theme: 'moonstone', baseFontSize: 18, cssTheme: themeName });
    expect(await fs.readFile(path.join(vault, '.obsidian', 'themes', themeName, 'theme.css'), 'utf8')).toBe(css.toString('utf8'));
    expect((await loadState(applyConfig)).vaults.notes?.installedThemes).toEqual(['blue-topaz']);
    expect((await loadState(applyConfig)).vaults.notes?.cssTheme).toBe(themeName);
    const vaultStamp = await stamp(vault);
    const stateStamp = await stamp(applyConfig);
    const restoreIdle = withFetch(() => {
      throw new Error('不应下载');
    });
    try {
      expect(await run(['--config-dir', applyConfig, 'apply', '--vault', 'notes'])).toBe(0);
    } finally {
      restoreIdle();
    }
    expect(await stamp(vault)).toBe(vaultStamp);
    expect(await stamp(applyConfig)).toBe(stateStamp);

    const blocked = JSON.parse(await fs.readFile(path.join(catalog, 'registry', 'themes.lock.json'), 'utf8')) as {
      themes: { 'blue-topaz': { minAppVersion: string } };
    };
    blocked.themes['blue-topaz'].minAppVersion = '9.0.0';
    await writeJson(path.join(catalog, 'registry', 'themes.lock.json'), blocked);
    const low = await bind(catalog, vault, 'default', '1.0.0');
    const before = await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8');
    const restoreBlocked = withFetch(() => {
      throw new Error('不应下载');
    });
    try {
      expect(await run(['--config-dir', low, 'apply', '--vault', 'notes'])).toBe(0);
    } finally {
      restoreBlocked();
    }
    expect(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8')).toBe(before);
  });

  it('snippet add 从 CSS 文件或 Vault 写入片段，内容不同时不覆盖', async () => {
    const root = await emptyRegistry();
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'snippets'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'from-vault.css'), 'vault-css\n');
    const configDir = await bind(root, vault);
    const externalDir = await temp('css-');
    const external = path.join(externalDir, 'wide-tables.css');
    await fs.writeFile(external, 'table { width: 100%; }\n');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', external])).toBe(0);
    expect(await fs.readFile(path.join(root, 'snippets', 'wide-tables.css'), 'utf8')).toBe('table { width: 100%; }\n');
    const profilePath = path.join(root, 'profiles', 'default.json');
    const written = JSON.parse(await fs.readFile(profilePath, 'utf8')) as {
      snippets: { use: Record<string, { enabled: boolean }> };
    };
    expect(written.snippets.use['wide-tables']).toEqual({ enabled: true });

    const fileStamp = await stamp(path.join(root, 'snippets'));
    const profileBefore = await fs.readFile(profilePath, 'utf8');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', external])).toBe(0);
    expect(await stamp(path.join(root, 'snippets'))).toBe(fileStamp);
    expect(await fs.readFile(profilePath, 'utf8')).toBe(profileBefore);

    const other = path.join(externalDir, 'wide-tables.css');
    await fs.writeFile(other, 'different\n');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', other])).toBe(2);
    expect(await fs.readFile(path.join(root, 'snippets', 'wide-tables.css'), 'utf8')).toBe('table { width: 100%; }\n');
    expect(await fs.readFile(profilePath, 'utf8')).toBe(profileBefore);

    const quiet = path.join(externalDir, 'quiet.css');
    await fs.writeFile(quiet, 'quiet\n');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', quiet, '--disabled'])).toBe(0);
    expect(await fs.readFile(path.join(root, 'snippets', 'quiet.css'), 'utf8')).toBe('quiet\n');
    const withQuiet = JSON.parse(await fs.readFile(profilePath, 'utf8')) as {
      snippets: { use: Record<string, { enabled: boolean }> };
    };
    expect(withQuiet.snippets.use.quiet).toEqual({ enabled: false });

    expect(await run(['--config-dir', configDir, 'snippet', 'add', 'from-vault', '--vault', 'notes'])).toBe(0);
    expect(await fs.readFile(path.join(root, 'snippets', 'from-vault.css'), 'utf8')).toBe('vault-css\n');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', 'missing', '--vault', 'notes'])).toBe(2);
    await expect(fs.access(path.join(root, 'snippets', 'missing.css'))).rejects.toThrow();
  });

  it('snippet add 不覆盖已有文件，theme 和 snippet 的 prune 只删除 CLI 安装的那一份', async () => {
    const root = await emptyRegistry();
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), 'keep\n');
    const configDir = await temp('config-');
    expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', await temp('vault-'), '--profile', 'default'])).toBe(0);
    expect(await run(['--config-dir', configDir, 'snippet', 'add', 'wide'])).toBe(0);
    expect(await fs.readFile(path.join(root, 'snippets', 'wide.css'), 'utf8')).toBe('keep\n');
    expect(await run(['--config-dir', configDir, 'snippet', 'add', 'quiet', '--disabled'])).toBe(0);
    const profile = JSON.parse(await fs.readFile(path.join(root, 'profiles', 'default.json'), 'utf8')) as {
      snippets: { use: Record<string, { enabled: boolean }> };
    };
    expect(profile.snippets.use.wide).toEqual({ enabled: true });
    expect(profile.snippets.use.quiet).toEqual({ enabled: false });
    expect(await fs.readFile(path.join(root, 'snippets', 'quiet.css'), 'utf8')).toBe('');

    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'snippets'), { recursive: true });
    await fs.mkdir(path.join(vault, '.obsidian', 'themes', 'Other'), { recursive: true });
    await fs.mkdir(path.join(vault, '.obsidian', 'themes', 'Kept'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'keep\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'gone.css'), 'gone\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'user.css'), 'user\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'themes', 'Other', 'theme.css'), 'other');
    await fs.writeFile(path.join(vault, '.obsidian', 'themes', 'Kept', 'theme.css'), 'kept');
    await writeJson(path.join(vault, '.obsidian', 'appearance.json'), {
      theme: 'moonstone',
      enabledCssSnippets: ['wide', 'gone', 'user'],
    });
    await writeJson(path.join(root, 'registry', 'themes', 'other.json'), {
      id: 'other',
      name: 'Other',
      source: 'github',
      repo: 'me/other',
    });
    const pruneConfig = await bind(root, vault);
    await writeJson(path.join(pruneConfig, 'state.json'), {
      vaults: {
        notes: {
          installedByTool: [],
          installedSnippets: ['wide', 'gone'],
          installedThemes: ['other'],
          snippets: { wide: sha256(Buffer.from('keep\n')), gone: sha256(Buffer.from('gone\n')) },
        },
      },
    });
    expect(await run(['--config-dir', pruneConfig, 'prune', '--vault', 'notes'])).toBe(0);
    await expect(fs.access(path.join(vault, '.obsidian', 'snippets', 'gone.css'))).rejects.toThrow();
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'utf8')).toBe('keep\n');
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'user.css'), 'utf8')).toBe('user\n');
    expect(await fs.readFile(path.join(vault, '.obsidian', 'themes', 'Other', 'theme.css'), 'utf8')).toBe('other');
    expect(await fs.readFile(path.join(vault, '.obsidian', 'themes', 'Kept', 'theme.css'), 'utf8')).toBe('kept');
    const listed = JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8')) as { enabledCssSnippets: string[]; theme: string };
    expect(listed.theme).toBe('moonstone');
    expect(listed.enabledCssSnippets).toEqual(['wide', 'user']);

    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', theme: '', snippets: { use: { wide: { enabled: true } } } });
    expect(await run(['--config-dir', pruneConfig, 'prune', '--vault', 'notes'])).toBe(0);
    await expect(fs.access(path.join(vault, '.obsidian', 'themes', 'Other'))).rejects.toThrow();
    expect(await fs.readFile(path.join(vault, '.obsidian', 'themes', 'Kept', 'theme.css'), 'utf8')).toBe('kept');
  });

  it('export 只更新已经管理的片段和快捷键', async () => {
    const root = await emptyRegistry();
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), 'old\n');
    await writeJson(path.join(root, 'hotkeys', 'base.json'), {
      commands: { 'editor:save': [{ modifiers: ['Mod'], key: 'S' }] },
    });
    await writeJson(path.join(root, 'hotkeys', 'child.json'), { extends: 'base', commands: {} });
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      hotkeys: 'child',
      snippets: { use: { wide: { enabled: true } } },
    });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian', 'snippets'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'from-vault\n');
    await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'local.css'), 'local\n');
    await writeJson(path.join(vault, '.obsidian', 'hotkeys.json'), {
      'editor:save': [{ modifiers: ['Shift', 'Mod'], key: 'S' }],
      'graph:open': [{ modifiers: ['Mod'], key: 'G' }],
    });
    const configDir = await bind(root, vault);
    const restore = withFetch((url) => {
      if (url.includes('community-plugins.json')) return jsonResponse([]);
      throw new Error(url);
    });
    try {
      expect(await run(['--config-dir', configDir, 'export', '--vault', 'notes'])).toBe(0);
    } finally {
      restore();
    }
    expect(await fs.readFile(path.join(root, 'snippets', 'wide.css'), 'utf8')).toBe('from-vault\n');
    await expect(fs.access(path.join(root, 'snippets', 'local.css'))).rejects.toThrow();
    const base = JSON.parse(await fs.readFile(path.join(root, 'hotkeys', 'base.json'), 'utf8')) as {
      commands: Record<string, { modifiers: string[]; key: string }[]>;
    };
    expect(base.commands['editor:save']).toEqual([{ modifiers: ['Mod', 'Shift'], key: 'S' }]);
    expect(base.commands['graph:open']).toBeUndefined();
    const child = JSON.parse(await fs.readFile(path.join(root, 'hotkeys', 'child.json'), 'utf8')) as { commands: Record<string, unknown> };
    expect(child.commands).toEqual({});
  });

  it('缺少片段时不写 Vault，Obsidian 占用时先写片段文件并延后外观', async () => {
    const root = await emptyRegistry();
    const files = filesOf('alpha', 'alpha-body');
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
    });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), lockFrom({ alpha: { repo: 'me/alpha', files } }));
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true } },
      snippets: { use: { missing: { enabled: true } } },
    });
    const vault = await temp('vault-');
    await fs.mkdir(path.join(vault, '.obsidian'), { recursive: true });
    const configDir = await bind(root, vault);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(2);
    await expect(fs.access(path.join(vault, '.obsidian', 'plugins', 'alpha'))).rejects.toThrow();

    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      snippets: { use: { wide: { enabled: true } } },
    });
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), 'wide\n');
    await writeJson(path.join(vault, '.obsidian', 'appearance.json'), { theme: 'moonstone', enabledCssSnippets: [] });
    const registry = await loadRegistry(root);
    const result = await deployVault({
      mode: 'apply',
      registry,
      vault: { id: 'notes', path: vault, profile: 'default' },
      installedByTool: [],
      settingsSnapshots: {},
      vaultState: { installedByTool: [] },
      download: async () => {
        throw new Error('不应下载');
      },
      isVaultBusy: async () => ({ busy: true }),
      log: () => undefined,
    });
    expect(result.exitCode).toBe(0);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), 'utf8')).toBe('wide\n');
    expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'appearance.json'), 'utf8'))).toEqual({
      theme: 'moonstone',
      enabledCssSnippets: [],
    });
    expect(result.vaultState.installedSnippets).toEqual(['wide']);
    expect(result.vaultState.snippets?.wide).toBe(sha256(Buffer.from('wide\n')));
  });
});
