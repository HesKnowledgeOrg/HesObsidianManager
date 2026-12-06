import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { loadRegistry, resolveProfile } from '../src/registry.js';
import { loadConfig, loadState } from '../src/store.js';
import { copySchemas, filesOf, gitAvailable, lockFrom, makeTempDir, repoRoot, stamp, writeJson } from './helpers.js';

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function temp(prefix: string): Promise<string> {
  const dir = await makeTempDir(prefix);
  dirs.push(dir);
  return dir;
}

async function buildRegistry(): Promise<{
  root: string;
  files: Record<string, Record<string, Buffer>>;
}> {
  const root = await temp('registry-');
  await copySchemas(root);
  const alpha = filesOf('alpha', 'alpha-body');
  const beta = filesOf('beta', 'beta-body');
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
  await writeJson(path.join(root, 'profiles', 'default.json'), {
    name: 'default',
    use: { alpha: { enabled: true } },
  });
  await writeJson(path.join(root, 'profiles', 'writing.json'), {
    name: 'writing',
    extends: 'default',
    use: { beta: { enabled: true } },
    exclude: ['alpha'],
  });
  await writeJson(
    path.join(root, 'registry', 'plugins.lock.json'),
    lockFrom({
      alpha: { repo: 'me/alpha', files: alpha },
      beta: { repo: 'me/beta', files: beta },
    }),
  );
  return { root, files: { 'me/alpha': alpha, 'me/beta': beta } };
}

describe('sample registry', () => {
  it('仓库里的清单和锁可以通过校验', async () => {
    const loaded = await loadRegistry(repoRoot);
    expect(loaded.layers.profiles.get('default')).toBe('overlay');
    const enabled = [...resolveProfile('default', loaded.profiles).entries()].filter(([, on]) => on).map(([id]) => id);
    expect(enabled.sort()).toEqual(['dataview', 'obsidian-tasks-plugin', 'templater-obsidian']);
    for (const id of enabled) {
      expect(loaded.lock.plugins[id]?.repo).toBe(loaded.plugins.get(id)?.repo);
    }
    expect(loaded.layers.plugins.get('dataview')).toBe('overlay');
    expect(loaded.plugins.get('dataview')?.repo).toBe('blacksmithgu/obsidian-dataview');
    expect(loaded.plugins.get('templater-obsidian')?.repo).toBe('silentvoid13/Templater');
    expect(loaded.plugins.get('obsidian-tasks-plugin')?.repo).toBe('obsidian-tasks-group/obsidian-tasks');
  });
});

describe('初代部署', () => {
  it('两个 Vault 使用不同 Profile，重复 apply 不再改文件', async () => {
    const { root, files } = await buildRegistry();
    const configDir = await temp('config-');
    const notes = await temp('notes-');
    const dev = await temp('dev-');
    await fs.mkdir(path.join(notes, '.obsidian', 'plugins', 'mine'), { recursive: true });
    await fs.writeFile(path.join(notes, '.obsidian', 'plugins', 'mine', 'main.js'), 'local');
    await fs.writeFile(path.join(notes, '.obsidian', 'community-plugins.json'), '["mine"]\n');

    const args = ['--config-dir', configDir];
    expect(await run([...args, 'init', '--registry', root, '--vault', 'notes', '--path', notes, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
    expect(await run([...args, 'init', '--registry', root, '--vault', 'dev', '--path', dev, '--profile', 'writing'])).toBe(0);
    const config = await loadConfig(configDir);
    expect(config.obsidianVersion).toBe('1.7.7');
    expect(config.vaults.map((vault) => vault.id)).toEqual(['notes', 'dev']);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const matched = url.match(/github\.com\/([^/]+\/[^/]+)\/releases\/download\/[^/]+\/([^/]+)$/);
      if (!matched) return new Response('no', { status: 404 });
      const body = files[matched[1] ?? '']?.[matched[2] ?? ''];
      if (!body) return new Response('missing', { status: 404 });
      return new Response(body);
    }) as typeof fetch;

    try {
      expect(await run([...args, 'diff'])).toBe(2);
      expect(await run([...args, 'diff', '--vault', 'notes'])).toBe(1);
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await run([...args, 'apply', '--vault', 'dev'])).toBe(0);

      const notesEnabled = JSON.parse(await fs.readFile(path.join(notes, '.obsidian', 'community-plugins.json'), 'utf8')) as string[];
      const devEnabled = JSON.parse(await fs.readFile(path.join(dev, '.obsidian', 'community-plugins.json'), 'utf8')) as string[];
      expect(notesEnabled).toEqual(['mine', 'alpha']);
      expect(devEnabled).toEqual(['beta']);
      expect(await fs.readFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('alpha-body');
      expect(await fs.readFile(path.join(dev, '.obsidian', 'plugins', 'beta', 'main.js'), 'utf8')).toBe('beta-body');
      await expect(fs.access(path.join(dev, '.obsidian', 'plugins', 'alpha'))).rejects.toThrow();
      expect(await fs.readFile(path.join(notes, '.obsidian', 'plugins', 'mine', 'main.js'), 'utf8')).toBe('local');

      const before = [await stamp(notes), await stamp(dev), await stamp(configDir)].join('\n---\n');
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await run([...args, 'apply', '--vault', 'dev'])).toBe(0);
      expect(await run([...args, 'check', '--vault', 'notes'])).toBe(0);
      expect(await run([...args, 'check', '--vault', 'dev'])).toBe(0);
      const after = [await stamp(notes), await stamp(dev), await stamp(configDir)].join('\n---\n');
      expect(after).toBe(before);

      await fs.writeFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'data.json'), '{"local":true}\n');
      await fs.writeFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'main.js'), 'changed');
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('alpha-body');
      expect(await fs.readFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8')).toBe('{"local":true}\n');

      await writeJson(path.join(root, 'profiles', 'default.json'), { name: 'default' });
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      const retired = JSON.parse(await fs.readFile(path.join(notes, '.obsidian', 'community-plugins.json'), 'utf8')) as string[];
      expect(retired).toEqual(['mine']);
      expect(await fs.readFile(path.join(notes, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('alpha-body');
      const state = await loadState(configDir);
      expect(state.vaults.notes?.installedByTool).toEqual(['alpha']);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('锁或清单不完整时不写入 Vault', async () => {
    const { root } = await buildRegistry();
    const configDir = await temp('config-');
    const notes = await temp('notes-');
    await writeJson(path.join(root, 'profiles', 'default.json'), {
      name: 'default',
      use: { alpha: { enabled: true }, gamma: { enabled: true } },
    });
    expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', notes, '--profile', 'default'])).toBe(0);
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(2);
    await expect(fs.access(path.join(notes, '.obsidian'))).rejects.toThrow();
  });

  it('下载内容与锁不一致时不写入该插件', async () => {
    const { root } = await buildRegistry();
    const configDir = await temp('config-');
    const notes = await temp('notes-');
    expect(await run(['--config-dir', configDir, 'init', '--registry', root, '--vault', 'notes', '--path', notes, '--profile', 'default', '--obsidian-version', '1.7.7'])).toBe(0);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(Buffer.from('wrong'))) as typeof fetch;
    try {
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(1);
      await expect(fs.access(path.join(notes, '.obsidian', 'plugins', 'alpha'))).rejects.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('pull', () => {
  it('只快进拉取 Registry', async () => {
    if (!(await gitAvailable())) return;
    const parent = await temp('pull-');
    const origin = path.join(parent, 'origin');
    const work = path.join(parent, 'work');
    const configDir = await temp('config-');
    await fs.mkdir(origin);
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const git = promisify(execFile);
    const runGit = (cwd: string, args: string[]) =>
      git('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], { cwd });
    await runGit(origin, ['init', '-b', 'main']);
    await fs.writeFile(path.join(origin, 'marker.txt'), 'one\n');
    await runGit(origin, ['add', 'marker.txt']);
    await runGit(origin, ['commit', '-m', 'init']);
    await git('git', ['-c', 'core.autocrlf=false', 'clone', origin, work]);
    await fs.writeFile(path.join(origin, 'marker.txt'), 'two\n');
    await runGit(origin, ['add', 'marker.txt']);
    await runGit(origin, ['commit', '-m', 'next']);
    await writeJson(path.join(configDir, 'config.json'), {
      registry: work,
      vaults: [],
    });
    expect(await run(['--config-dir', configDir, 'pull'])).toBe(0);
    expect((await fs.readFile(path.join(work, 'marker.txt'), 'utf8')).replace(/\r\n/g, '\n')).toBe('two\n');
  });
});
