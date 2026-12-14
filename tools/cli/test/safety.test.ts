import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { sha256 } from '../src/hash.js';
import { loadState } from '../src/store.js';
import { copySchemas, makeTempDir, stamp, writeJson } from './helpers.js';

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

async function bind(root: string, vault: string): Promise<string> {
  const configDir = await temp('config-');
  expect(await run(['--config-dir', configDir, 'init', '--registry', root, 'notes', vault, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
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

async function quiet<T>(work: () => Promise<T>): Promise<{ value: T; out: string }> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (message?: unknown) => lines.push(String(message));
  console.error = (message?: unknown) => lines.push(String(message));
  try {
    return { value: await work(), out: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe('数据安全', () => {
  it('还原已存在的主题目录时不记为 CLI 所有，prune 不会删除它', async () => {
    const name = 'Topaz';
    const manifest = Buffer.from(JSON.stringify({ name, version: '1.0.0', minAppVersion: '0.16.0' }));
    const css = Buffer.from('body { color: blue; }\n');
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'themes', 'topaz.json'), { id: 'topaz', name, source: 'github', repo: 'me/topaz' });
    await writeJson(path.join(root, 'registry', 'themes.lock.json'), {
      lockVersion: 1,
      themes: {
        topaz: {
          version: '1.0.0',
          repo: 'me/topaz',
          name,
          minAppVersion: '0.16.0',
          files: { 'manifest.json': { sha256: sha256(manifest) }, 'theme.css': { sha256: sha256(css) } },
        },
      },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', theme: 'topaz' });
    const vault = await temp('vault-');
    // 用户自己装过同名主题（内容不同）
    await fs.mkdir(path.join(vault, '.obsidian', 'themes', name), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'themes', name, 'theme.css'), 'user\n');
    const configDir = await bind(root, vault);
    const restore = withFetch((url) => {
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/theme.css')) return new Response(css);
      throw new Error(url);
    });
    try {
      expect((await quiet(() => run(['--config-dir', configDir, 'apply', '--vault', 'notes']))).value).toBe(0);
    } finally {
      restore();
    }
    expect(await fs.readFile(path.join(vault, '.obsidian', 'themes', name, 'theme.css'), 'utf8')).toBe(css.toString());
    expect((await loadState(configDir)).vaults.notes?.installedThemes).toBeUndefined();

    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', theme: '' });
    expect((await quiet(() => run(['--config-dir', configDir, 'prune', '--vault', 'notes']))).value).toBe(0);
    await expect(fs.access(path.join(vault, '.obsidian', 'themes', name))).resolves.toBeUndefined();
  });

  it('prune 保留本地改过的片段、备份插件 data.json、不删正在使用的主题，--dry-run 不改任何东西', async () => {
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'themes', 'gone.json'), { id: 'gone', name: 'Gone', source: 'github', repo: 'me/gone' });
    await writeJson(path.join(root, 'registry', 'themes', 'used.json'), { id: 'used', name: 'Used', source: 'github', repo: 'me/used' });
    await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default', theme: '' });
    const vault = await temp('vault-');
    const obsidian = path.join(vault, '.obsidian');
    await fs.mkdir(path.join(obsidian, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(obsidian, 'snippets', 'clean.css'), 'clean\n');
    await fs.writeFile(path.join(obsidian, 'snippets', 'edited.css'), 'edited by user\n');
    await fs.mkdir(path.join(obsidian, 'plugins', 'old'), { recursive: true });
    await fs.writeFile(path.join(obsidian, 'plugins', 'old', 'main.js'), 'x');
    await fs.writeFile(path.join(obsidian, 'plugins', 'old', 'data.json'), '{"secret":1}');
    await fs.mkdir(path.join(obsidian, 'themes', 'Gone'), { recursive: true });
    await fs.mkdir(path.join(obsidian, 'themes', 'Used'), { recursive: true });
    await writeJson(path.join(obsidian, 'appearance.json'), { cssTheme: 'Used', enabledCssSnippets: ['clean', 'edited'] });
    await writeJson(path.join(obsidian, 'community-plugins.json'), ['old']);
    const configDir = await bind(root, vault);
    await writeJson(path.join(configDir, 'state.json'), {
      vaults: {
        notes: {
          installedByTool: ['old'],
          installedSnippets: ['clean', 'edited'],
          installedThemes: ['gone', 'used'],
          snippets: { clean: sha256(Buffer.from('clean\n')), edited: sha256(Buffer.from('original\n')) },
        },
      },
    });

    const vaultBefore = await stamp(vault);
    const stateBefore = await fs.readFile(path.join(configDir, 'state.json'), 'utf8');
    const dry = await quiet(() => run(['--config-dir', configDir, 'prune', '--vault', 'notes', '--dry-run']));
    expect(dry.value).toBe(0);
    expect(dry.out).toContain('dry-run');
    expect(await stamp(vault)).toBe(vaultBefore);
    expect(await fs.readFile(path.join(configDir, 'state.json'), 'utf8')).toBe(stateBefore);

    expect((await quiet(() => run(['--config-dir', configDir, 'prune', '--vault', 'notes']))).value).toBe(0);
    await expect(fs.access(path.join(obsidian, 'snippets', 'clean.css'))).rejects.toThrow();
    expect(await fs.readFile(path.join(obsidian, 'snippets', 'edited.css'), 'utf8')).toBe('edited by user\n');
    await expect(fs.access(path.join(obsidian, 'plugins', 'old'))).rejects.toThrow();
    const backups = await fs.readdir(path.join(configDir, 'backups', 'notes'));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(configDir, 'backups', 'notes', backups[0] ?? ''), 'utf8')).toBe('{"secret":1}');
    await expect(fs.access(path.join(obsidian, 'themes', 'Gone'))).rejects.toThrow();
    await expect(fs.access(path.join(obsidian, 'themes', 'Used'))).resolves.toBeUndefined();
    const appearance = JSON.parse(await fs.readFile(path.join(obsidian, 'appearance.json'), 'utf8')) as { enabledCssSnippets: string[] };
    expect(appearance.enabledCssSnippets).toEqual(['edited']);
    const state = (await loadState(configDir)).vaults.notes;
    expect(state?.installedByTool).toEqual([]);
    expect(state?.installedSnippets).toBeUndefined();
    expect(state?.snippets).toBeUndefined();
    expect(state?.installedThemes).toEqual(['used']);
  });

  it('state.json 结构无效时报错，而不是当作空状态', async () => {
    const root = await emptyRegistry();
    const vault = await temp('vault-');
    const configDir = await bind(root, vault);
    await writeJson(path.join(configDir, 'state.json'), { vaults: [] });
    await expect(loadState(configDir)).rejects.toThrow(/格式无效/);
    expect((await quiet(() => run(['--config-dir', configDir, 'apply', '--vault', 'notes']))).value).toBe(2);
    await writeJson(path.join(configDir, 'state.json'), { vaults: { notes: { installedByTool: 'dataview' } } });
    await expect(loadState(configDir)).rejects.toThrow(/installedByTool/);
  });

  it('export 使用三方快照：仓库较新时不回退，两边都改时报冲突，仅 Vault 改动时写回', async () => {
    const root = await emptyRegistry();
    await fs.mkdir(path.join(root, 'snippets'), { recursive: true });
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), '/* v1 */\n');
    await writeJson(path.join(root, 'hotkeys', 'base.json'), {
      commands: { 'editor:save': [{ modifiers: ['Mod'], key: 'S' }] },
    });
    await writeJson(path.join(root, 'hotkeys', 'writing.json'), {
      extends: 'base',
      commands: {},
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      snippets: { use: { wide: { enabled: true } } },
      hotkeys: 'writing',
    });
    const vault = await temp('vault-');
    const configDir = await bind(root, vault);
    expect((await quiet(() => run(['--config-dir', configDir, 'apply', '--vault', 'notes']))).value).toBe(0);

    // 模拟设备 A 更新了仓库（片段和快捷键都变新），设备 B 还没 apply 就执行 export -> 不应回退仓库
    await fs.writeFile(path.join(root, 'snippets', 'wide.css'), '/* v2 from A */\n');
    await writeJson(path.join(root, 'hotkeys', 'base.json'), {
      commands: { 'editor:save': [{ modifiers: ['Mod', 'Shift'], key: 'S' }] },
    });
    const restore = withFetch(() => new Response(JSON.stringify([])));
    try {
      const skipped = await quiet(() => run(['--config-dir', configDir, 'export', '--vault', 'notes']));
      expect(skipped.value).toBe(0);
      expect(skipped.out).toContain('仓库片段较新');
      expect(skipped.out).toContain('仓库快捷键较新');
      expect(await fs.readFile(path.join(root, 'snippets', 'wide.css'), 'utf8')).toBe('/* v2 from A */\n');

      // 两边都修改 -> 报冲突且退出码 1，不覆盖仓库
      await fs.writeFile(path.join(vault, '.obsidian', 'snippets', 'wide.css'), '/* local B */\n');
      const conflict = await quiet(() => run(['--config-dir', configDir, 'export', '--vault', 'notes']));
      expect(conflict.value).toBe(1);
      expect(conflict.out).toContain('冲突');
      expect(await fs.readFile(path.join(root, 'snippets', 'wide.css'), 'utf8')).toBe('/* v2 from A */\n');

      // 仅 Vault 修改快捷键（且写回上游文档 base）-> 成功写回并提示上游文档名
      await writeJson(path.join(root, 'hotkeys', 'base.json'), {
        commands: { 'editor:save': [{ modifiers: ['Mod'], key: 'S' }] },
      });
      await fs.writeFile(path.join(root, 'snippets', 'wide.css'), '/* v1 */\n');
      await writeJson(path.join(vault, '.obsidian', 'hotkeys.json'), {
        'editor:save': [{ modifiers: ['Alt'], key: 'S' }],
      });
      const ok = await quiet(() => run(['--config-dir', configDir, 'export', '--vault', 'notes']));
      expect(ok.value).toBe(0);
      expect(ok.out).toContain('写回上游文档 base');
      expect(await fs.readFile(path.join(root, 'snippets', 'wide.css'), 'utf8')).toBe('/* local B */\n');
      const baseDoc = JSON.parse(await fs.readFile(path.join(root, 'hotkeys', 'base.json'), 'utf8')) as {
        commands: Record<string, { modifiers: string[]; key: string }[]>;
      };
      expect(baseDoc.commands['editor:save']).toEqual([{ modifiers: ['Alt'], key: 'S' }]);
    } finally {
      restore();
    }
  });

  it('多设备共用同一 Vault：状态随 .obsidian/hom-state.json 同步，第二台设备不覆盖配置且可正常 prune', async () => {
    const manifest = Buffer.from(JSON.stringify({ id: 'alpha', name: 'Alpha', version: '1.0.0', minAppVersion: '0.16.0' }));
    const mainJs = Buffer.from('module.exports = {};\n');
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'managed',
    });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), {
      lockVersion: 1,
      plugins: {
        alpha: {
          version: '1.0.0',
          repo: 'me/alpha',
          minAppVersion: '0.16.0',
          desktopOnly: false,
          files: {
            'manifest.json': { sha256: sha256(manifest) },
            'main.js': { sha256: sha256(mainJs) },
          },
        },
      },
    });
    await writeJson(path.join(root, 'settings', 'plugins', 'alpha.json'), {
      keys: ['format'],
      values: { format: 'YYYY-MM-DD' },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true } },
    });
    const vault = await temp('vault-shared-');
    const configA = await bind(root, vault);
    const configB = await bind(root, vault);

    const restore = withFetch((url) => {
      if (url.endsWith('/manifest.json')) return new Response(manifest);
      if (url.endsWith('/main.js')) return new Response(mainJs);
      throw new Error(url);
    });
    try {
      // 设备 A 首次部署，状态写入 Vault 内的 .obsidian/hom-state.json
      expect((await quiet(() => run(['--config-dir', configA, 'apply', '--vault', 'notes']))).value).toBe(0);
      await expect(fs.access(path.join(vault, '.obsidian', 'hom-state.json'))).resolves.toBeUndefined();

      // 用户在设备 A 修改了 managed 配置
      await writeJson(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), { format: 'DD/MM/YYYY' });

      // 设备 B（全新本机配置，无 state.json）执行 apply：应读取 Vault 内状态，不覆盖用户修改
      const resB = await quiet(() => run(['--config-dir', configB, 'apply', '--vault', 'notes']));
      expect(resB.value).toBe(0);
      const dataAfterB = JSON.parse(
        await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'),
      ) as { format: string };
      expect(dataAfterB.format).toBe('DD/MM/YYYY');

      // 插件离开 Profile 后，设备 B 执行 apply（retire 只执行一次）再手动重新启用，再次 apply 不应重复强制停用
      await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default' });
      expect((await quiet(() => run(['--config-dir', configB, 'apply', '--vault', 'notes']))).value).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'community-plugins.json'), 'utf8'))).toEqual([]);
      await writeJson(path.join(vault, '.obsidian', 'community-plugins.json'), ['alpha']);
      expect((await quiet(() => run(['--config-dir', configB, 'apply', '--vault', 'notes']))).value).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'community-plugins.json'), 'utf8'))).toEqual(['alpha']);

      // 设备 B 执行 prune 能识别设备 A 安装的所有权并删除插件
      expect((await quiet(() => run(['--config-dir', configB, 'prune', '--vault', 'notes']))).value).toBe(0);
      await expect(fs.access(path.join(vault, '.obsidian', 'plugins', 'alpha'))).rejects.toThrow();
    } finally {
      restore();
    }
  });

  it('本地升级插件时 diff 给出提示，update --from-vault 接纳本地版本，update 阻止意外降级', async () => {
    const manifest1 = Buffer.from(JSON.stringify({ id: 'alpha', name: 'Alpha', version: '1.0.0', minAppVersion: '0.16.0' }));
    const main1 = Buffer.from('/* 1.0.0 */\n');
    const manifest2 = Buffer.from(JSON.stringify({ id: 'alpha', name: 'Alpha', version: '1.2.0', minAppVersion: '0.16.0' }));
    const main2 = Buffer.from('/* 1.2.0 */\n');
    const manifestOld = Buffer.from(JSON.stringify({ id: 'alpha', name: 'Alpha', version: '0.9.0', minAppVersion: '0.16.0' }));
    const mainOld = Buffer.from('/* 0.9.0 */\n');
    const root = await emptyRegistry();
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
    });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), {
      lockVersion: 1,
      plugins: {
        alpha: {
          version: '1.0.0',
          repo: 'me/alpha',
          minAppVersion: '0.16.0',
          desktopOnly: false,
          files: {
            'manifest.json': { sha256: sha256(manifest1) },
            'main.js': { sha256: sha256(main1) },
          },
        },
      },
    });
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true } },
    });
    const vault = await temp('vault-upgrade-');
    await fs.mkdir(path.join(vault, '.obsidian', 'plugins', 'alpha'), { recursive: true });
    await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'manifest.json'), manifest2);
    await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), main2);
    await writeJson(path.join(vault, '.obsidian', 'community-plugins.json'), ['alpha']);
    const configDir = await bind(root, vault);

    const diff = await quiet(() => run(['--config-dir', configDir, 'diff', '--vault', 'notes']));
    expect(diff.value).toBe(1);
    expect(diff.out).toContain('ahead');
    expect(diff.out).toContain('本地版本 1.2.0 高于锁版本 1.0.0');
    expect(diff.out).toContain('--from-vault');

    // apply 默认跳过还原，不把本地 1.2.0 降级回 1.0.0
    const applied = await quiet(() => run(['--config-dir', configDir, 'apply', '--vault', 'notes']));
    expect(applied.value).toBe(0);
    expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('/* 1.2.0 */\n');

    const restore = withFetch((url) => {
      if (url.endsWith('/releases/latest')) return new Response(JSON.stringify({ tag_name: '0.9.0' }));
      if (url.includes('/download/1.2.0/manifest.json')) return new Response(manifest2);
      if (url.includes('/download/1.2.0/main.js')) return new Response(main2);
      if (url.includes('/download/1.2.0/styles.css')) return new Response('', { status: 404 });
      if (url.includes('/download/0.9.0/manifest.json')) return new Response(manifestOld);
      if (url.includes('/download/0.9.0/main.js')) return new Response(mainOld);
      if (url.includes('/download/0.9.0/styles.css')) return new Response('', { status: 404 });
      throw new Error(url);
    });
    try {
      // 本地 main.js 被改动、与 GitHub Release 哈希不一致时，--from-vault 应拒绝接纳
      await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), '/* tampered */\n');
      const rejected = await quiet(() => run(['--config-dir', configDir, 'update', 'alpha', '--from-vault', '--vault', 'notes']));
      expect(rejected.value).toBe(1);
      expect(rejected.out).toContain('哈希与 GitHub Release 1.2.0 不一致');
      await fs.writeFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), main2);

      // 哈希一致时，--from-vault 接纳 1.2.0
      const adopted = await quiet(() => run(['--config-dir', configDir, 'update', 'alpha', '--from-vault', '--vault', 'notes']));
      expect(adopted.value).toBe(0);
      expect(adopted.out).toContain('1.0.0 -> 1.2.0');

      // latest 是 0.9.0 < 1.2.0，默认阻止意外降级
      const blocked = await quiet(() => run(['--config-dir', configDir, 'update', 'alpha']));
      expect(blocked.value).toBe(1);
      expect(blocked.out).toContain('已阻止降级');

      // 显式指定 @0.9.0 允许回退
      const pinned = await quiet(() => run(['--config-dir', configDir, 'update', 'alpha@0.9.0']));
      expect(pinned.value).toBe(0);
      expect(pinned.out).toContain('1.2.0 -> 0.9.0');
    } finally {
      restore();
    }
  });
});
