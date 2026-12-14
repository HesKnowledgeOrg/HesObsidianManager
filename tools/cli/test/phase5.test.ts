import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli.js';
import { findRegistryRoot, loadRegistry, resolveProfile } from '../src/registry.js';
import { loadConfig, samePath, selectRegistry } from '../src/store.js';
import { copySchemas, filesOf, gitAvailable, lockFrom, makeTempDir, stamp, writeJson } from './helpers.js';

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

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', '-c', 'core.autocrlf=false', ...args], {
    cwd,
  });
}

function installFetch(files: Record<string, Record<string, Buffer>>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const matched = url.match(/github\.com\/([^/]+\/[^/]+)\/releases\/download\/[^/]+\/([^/]+)$/);
    if (!matched) return new Response('no', { status: 404 });
    const body = files[matched[1] ?? '']?.[matched[2] ?? ''];
    if (!body) return new Response('missing', { status: 404 });
    return new Response(body);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

async function pair(): Promise<{ root: string; overlay: string; files: Record<string, Record<string, Buffer>> }> {
  const root = await temp('registry-');
  const overlay = path.join(root, 'HesObsidianProfiles');
  await copySchemas(root);
  const alpha = filesOf('alpha', 'alpha-body');
  await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
    id: 'alpha',
    name: 'Alpha',
    source: 'github',
    repo: 'me/alpha',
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
  });
  await writeJson(path.join(root, 'registry', 'plugins.lock.json'), lockFrom({ alpha: { repo: 'me/alpha', files: alpha } }));
  await writeJson(path.join(overlay, 'profiles', 'course-ddd.json'), {
    name: 'course-ddd',
    extends: 'default',
  });
  await writeJson(path.join(overlay, 'profiles', 'writing.json'), { name: 'writing' });
  return { root, overlay, files: { 'me/alpha': alpha } };
}

describe('私有 Profile', () => {
  it('私有 Profile 继承公开 default，同名 writing 用私有文件', async () => {
    const { root, overlay, files } = await pair();
    const writingBefore = await fs.readFile(path.join(root, 'profiles', 'writing.json'), 'utf8');
    const loaded = await loadRegistry(root);
    expect([...resolveProfile('course-ddd', loaded.profiles).keys()]).toEqual(['alpha']);
    expect([...resolveProfile('writing', loaded.profiles).keys()]).toEqual([]);
    expect(loaded.layers.profiles.get('course-ddd')).toBe('overlay');
    expect(loaded.layers.profiles.get('default')).toBe('public');
    expect(await fs.readFile(path.join(root, 'profiles', 'writing.json'), 'utf8')).toBe(writingBefore);

    const configDir = await temp('config-');
    const vault = await temp('vault-');
    const args = ['--config-dir', configDir];
    expect(
      await run([
        ...args,
        'init', '--registry', root, 'notes', vault,
        '--profile',
        'course-ddd',
        '--obsidian-version',
        '1.7.7',
      ]),
    ).toBe(0);
    expect(await run([...args, 'init', '--registry', root, 'notes', vault, '--profile', 'default'])).toBe(0);
    const config = await loadConfig(configDir);
    const raw = JSON.parse(await fs.readFile(path.join(configDir, 'config.json'), 'utf8')) as { overlay?: unknown };
    expect(raw.overlay).toBeUndefined();
    expect(config.vaults[0]?.profile).toBe('default');
    await writeJson(path.join(configDir, 'config.json'), {
      ...config,
      vaults: [{ id: 'notes', path: vault, profile: 'course-ddd' }],
    });

    const restore = installFetch(files);
    try {
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'main.js'), 'utf8')).toBe('alpha-body');
      const before = [await stamp(vault), await stamp(configDir), await stamp(root), await stamp(overlay)].join('\n---\n');
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect([await stamp(vault), await stamp(configDir), await stamp(root), await stamp(overlay)].join('\n---\n')).toBe(before);

      const beta = filesOf('beta', 'beta-body');
      files['me/beta'] = beta;
      await writeJson(path.join(root, 'registry', 'plugins', 'beta.json'), {
        id: 'beta',
        name: 'Beta',
        source: 'github',
        repo: 'me/beta',
        settings: 'off',
      });
      await writeJson(path.join(root, 'profiles', 'default.json'), {
        name: 'default',
        use: { alpha: { enabled: true }, beta: { enabled: true } },
      });
      await writeJson(
        path.join(root, 'registry', 'plugins.lock.json'),
        lockFrom({
          alpha: { repo: 'me/alpha', files: files['me/alpha'] ?? {} },
          beta: { repo: 'me/beta', files: beta },
        }),
      );
      expect(await run([...args, 'apply', '--vault', 'notes'])).toBe(0);
      expect(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'beta', 'main.js'), 'utf8')).toBe('beta-body');
      expect(await fs.readFile(path.join(root, 'profiles', 'writing.json'), 'utf8')).toBe(writingBefore);
    } finally {
      restore();
    }
  });

  it('同一插件出现在两层时，apply 在写入 Vault 之前失败', async () => {
    const { root, overlay } = await pair();
    await fs.mkdir(path.join(overlay, 'registry', 'plugins'), { recursive: true });
    await fs.copyFile(
      path.join(root, 'registry', 'plugins', 'alpha.json'),
      path.join(overlay, 'registry', 'plugins', 'alpha.json'),
    );
    await expect(loadRegistry(root)).rejects.toThrow('插件 alpha 同时出现在公开仓库和私有检出');
    const configDir = await temp('config-');
    const vault = await temp('vault-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      vaults: [{ id: 'notes', path: vault, profile: 'course-ddd' }],
    });
    expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(2);
    await expect(fs.access(path.join(vault, '.obsidian', 'plugins', 'alpha'))).rejects.toThrow();
  });

  it('清单和锁必须在同一层，off 不能带模板，私有模板可以托管公开插件', async () => {
    const { root, overlay, files } = await pair();
    const alphaLock = lockFrom({ alpha: { repo: 'me/alpha', files: files['me/alpha'] ?? {} } });
    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), { lockVersion: 1, plugins: {} });
    await writeJson(path.join(overlay, 'registry', 'plugins.lock.json'), alphaLock);
    await expect(loadRegistry(root)).rejects.toThrow('插件 alpha 的清单在公开仓库，锁在私有检出');

    await writeJson(path.join(root, 'registry', 'plugins.lock.json'), alphaLock);
    await fs.rm(path.join(overlay, 'registry', 'plugins.lock.json'));
    await writeJson(path.join(overlay, 'settings', 'plugins', 'alpha.json'), {
      keys: ['format'],
      values: { format: 'hidden' },
    });
    await expect(loadRegistry(root)).rejects.toThrow('alpha 的 settings 为 off，不应存在配置模板');

    await fs.rm(path.join(overlay, 'settings', 'plugins', 'alpha.json'));
    await writeJson(path.join(root, 'registry', 'plugins', 'alpha.json'), {
      id: 'alpha',
      name: 'Alpha',
      source: 'github',
      repo: 'me/alpha',
      settings: 'seed',
    });
    await writeJson(path.join(overlay, 'settings', 'plugins', 'alpha.json'), {
      keys: ['format'],
      values: { format: 'overlay' },
    });
    const loaded = await loadRegistry(root);
    expect(loaded.settings.get('alpha')?.values).toEqual({ format: 'overlay' });
    expect(loaded.layers.settings.get('alpha')).toBe('overlay');

    const configDir = await temp('config-');
    const vault = await temp('vault-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: root,
      obsidianVersion: '1.7.7',
      vaults: [{ id: 'notes', path: vault, profile: 'course-ddd' }],
    });
    const restore = installFetch(files);
    try {
      expect(await run(['--config-dir', configDir, 'apply', '--vault', 'notes'])).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(vault, '.obsidian', 'plugins', 'alpha', 'data.json'), 'utf8'))).toEqual({
        format: 'overlay',
      });
      await expect(fs.access(path.join(root, 'settings', 'plugins', 'alpha.json'))).rejects.toThrow();
    } finally {
      restore();
    }
  });

  it('snippet add 写入私有层，add 写入公开层', async () => {
    const { root, overlay } = await pair();
    const configDir = await temp('config-');
    const vault = await temp('vault-');
    const css = await temp('css-');
    await fs.writeFile(path.join(css, 'course.css'), 'body { color: red; }\n');
    expect(
      await run([
        '--config-dir',
        configDir,
        'init', '--registry', root, 'notes', vault,
        '--profile',
        'course-ddd',
      ]),
    ).toBe(0);
    expect(await run(['--config-dir', configDir, 'snippet', 'add', path.join(css, 'course.css'), '--profile', 'course-ddd'])).toBe(0);
    expect(await fs.readFile(path.join(overlay, 'snippets', 'course.css'), 'utf8')).toBe('body { color: red; }\n');
    await expect(fs.access(path.join(root, 'snippets', 'course.css'))).rejects.toThrow();
    const course = JSON.parse(await fs.readFile(path.join(overlay, 'profiles', 'course-ddd.json'), 'utf8')) as {
      snippets: { use: Record<string, { enabled: boolean }> };
    };
    expect(course.snippets.use.course).toEqual({ enabled: true });

    const restore = installFetch({});
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('community-plugins.json')) {
        return Response.json([{ id: 'shared-plugin', name: 'Shared', repo: 'me/shared' }]);
      }
      if (url.endsWith('/releases/latest')) return Response.json({ tag_name: '1.2.0', draft: false });
      if (url.endsWith('/manifest.json')) return new Response(JSON.stringify({ id: 'shared-plugin', name: 'Shared', minAppVersion: '0.15.0' }));
      if (url.endsWith('/main.js')) return new Response('shared');
      return new Response('missing', { status: 404 });
    }) as typeof fetch;
    try {
      expect(await run(['--config-dir', configDir, 'add', 'shared-plugin', '--profile', 'default'])).toBe(0);
      const catalog = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins', 'shared-plugin.json'), 'utf8')) as {
        repo: string;
      };
      expect(catalog.repo).toBe('me/shared');
      const lock = JSON.parse(await fs.readFile(path.join(root, 'registry', 'plugins.lock.json'), 'utf8')) as {
        plugins: Record<string, { version: string }>;
      };
      expect(lock.plugins['shared-plugin']?.version).toBe('1.2.0');
      await expect(fs.access(path.join(overlay, 'registry', 'plugins', 'shared-plugin.json'))).rejects.toThrow();
      await expect(fs.access(path.join(overlay, 'registry', 'plugins.lock.json'))).rejects.toThrow();
    } finally {
      globalThis.fetch = original;
      restore();
    }
  });

  it('list 在尚未 init 时说明没有 Vault', async () => {
    const configDir = await temp('config-');
    const lines: string[] = [];
    const log = console.log;
    console.log = (message?: unknown) => {
      lines.push(String(message));
    };
    try {
      expect(await run(['--config-dir', configDir, 'list'])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(lines).toEqual(['还没有绑定 Vault。']);
  });

  it('省略 --registry 时从当前目录向上找到仓库根', async () => {
    const { root } = await pair();
    const configDir = await temp('config-');
    const vault = await temp('vault-');
    const previous = process.cwd();
    process.chdir(path.join(root, 'schemas'));
    try {
      const found = await findRegistryRoot(process.cwd());
      expect(found && samePath(found, root)).toBe(true);
      expect(
        await run(['--config-dir', configDir, 'init', 'notes', vault, '--profile', 'course-ddd']),
      ).toBe(0);
    } finally {
      process.chdir(previous);
    }
    const config = await loadConfig(configDir);
    expect(config.registries).toHaveLength(1);
    expect(config.registries[0]?.id).toBe(path.basename(root));
    expect(samePath(config.registries[0]?.path ?? '', root)).toBe(true);
    expect(config.vaults[0]?.registry).toBe(path.basename(root));
  });

  it('多份仓库用本地名字区分，Vault 记住自己的仓库', async () => {
    const first = await pair();
    const second = await pair();
    const configDir = await temp('config-');
    const notes = await temp('vault-');
    const dev = await temp('vault-');
    const previous = process.cwd();
    try {
      process.chdir(first.root);
      expect(
        await run(['--config-dir', configDir, 'init', '--name', 'alpha', 'notes', notes, '--profile', 'course-ddd']),
      ).toBe(0);
      process.chdir(second.root);
      expect(
        await run(['--config-dir', configDir, 'init', '--name', 'beta', 'dev', dev, '--profile', 'course-ddd']),
      ).toBe(0);
    } finally {
      process.chdir(previous);
    }
    const config = await loadConfig(configDir);
    expect(config.registries.map((item) => item.id)).toEqual(['alpha', 'beta']);
    expect(config.vaults.find((item) => item.id === 'notes')?.registry).toBe('alpha');
    expect(config.vaults.find((item) => item.id === 'dev')?.registry).toBe('beta');
    const notesVault = config.vaults.find((item) => item.id === 'notes');
    if (!notesVault) throw new Error('缺少 notes');
    expect(samePath(selectRegistry(config, { vault: notesVault }).path, first.root)).toBe(true);
    expect(selectRegistry(config, { inside: second.root }).id).toBe('beta');
    const listed: string[] = [];
    const log = console.log;
    console.log = (message?: unknown) => {
      listed.push(String(message));
    };
    try {
      expect(await run(['--config-dir', configDir, 'list'])).toBe(0);
      expect(await run(['--config-dir', configDir, 'list', '--registry', 'alpha'])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(listed).toContain(`notes  course-ddd  alpha  ${path.resolve(notes)}`);
    expect(listed).toContain(`dev  course-ddd  beta  ${path.resolve(dev)}`);
    expect(listed.filter((line) => line.startsWith('notes'))).toHaveLength(2);
    expect(listed.filter((line) => line.startsWith('dev'))).toHaveLength(1);
    expect(() => selectRegistry(config, {})).toThrow(/有多个仓库/);
    const errors: string[] = [];
    const original = console.error;
    console.error = (message?: unknown) => {
      errors.push(String(message));
    };
    try {
      expect(await run(['--config-dir', configDir, 'pull'])).toBe(2);
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toContain('有多个仓库，请指定 --registry');
  });

  it('只读取 HesObsidianProfiles，不读取其他子目录', async () => {
    const { root } = await pair();
    await writeJson(path.join(root, 'private', 'profiles', 'secret.json'), { name: 'secret' });
    const loaded = await loadRegistry(root);
    expect(loaded.profiles.has('secret')).toBe(false);
    expect(loaded.profiles.has('course-ddd')).toBe(true);
    expect(loaded.overlay).toBe(path.resolve(root, 'HesObsidianProfiles'));
  });

  it('公开仓库不能快进时不拉取私有检出', async () => {
    if (!(await gitAvailable())) return;
    const parent = await temp('pull-');
    const publicOrigin = path.join(parent, 'public-origin');
    const publicClone = path.join(parent, 'public-clone');
    const overlayOrigin = path.join(parent, 'overlay-origin');
    const overlayClone = path.join(publicClone, 'HesObsidianProfiles');
    await fs.mkdir(publicOrigin);
    await fs.mkdir(overlayOrigin);
    await fs.writeFile(path.join(publicOrigin, 'readme.txt'), 'public\n');
    await fs.writeFile(path.join(overlayOrigin, 'readme.txt'), 'private\n');
    await git(publicOrigin, ['init', '-b', 'main']);
    await git(publicOrigin, ['add', '-A']);
    await git(publicOrigin, ['commit', '-m', 'init']);
    await git(overlayOrigin, ['init', '-b', 'main']);
    await git(overlayOrigin, ['add', '-A']);
    await git(overlayOrigin, ['commit', '-m', 'init']);
    await execFileAsync('git', ['-c', 'core.autocrlf=false', 'clone', publicOrigin, publicClone]);
    await execFileAsync('git', ['-c', 'core.autocrlf=false', 'clone', overlayOrigin, overlayClone]);
    await fs.writeFile(path.join(publicClone, 'local.txt'), 'local\n');
    await git(publicClone, ['add', 'local.txt']);
    await git(publicClone, ['commit', '-m', 'local']);
    await fs.writeFile(path.join(publicOrigin, 'remote.txt'), 'remote\n');
    await git(publicOrigin, ['add', 'remote.txt']);
    await git(publicOrigin, ['commit', '-m', 'remote']);
    await fs.writeFile(path.join(overlayOrigin, 'secret.txt'), 'secret\n');
    await git(overlayOrigin, ['add', 'secret.txt']);
    await git(overlayOrigin, ['commit', '-m', 'secret']);

    const configDir = await temp('config-');
    const vault = await temp('vault-');
    await fs.writeFile(path.join(vault, 'keep.txt'), 'stay\n');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: publicClone,
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    const vaultBefore = await stamp(vault);
    const errors: string[] = [];
    const original = console.error;
    console.error = (message?: unknown) => {
      errors.push(String(message));
    };
    try {
      expect(await run(['--config-dir', configDir, 'pull'])).toBe(2);
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toContain('公开仓库');
    expect(errors.join('\n')).toContain('git pull --ff-only 失败');
    await expect(fs.access(path.join(publicClone, 'remote.txt'))).rejects.toThrow();
    await expect(fs.access(path.join(overlayClone, 'secret.txt'))).rejects.toThrow();
    expect(await stamp(vault)).toBe(vaultBefore);
  });

  it('真实 git submodule 处于 detached HEAD 时，hom pull 按父仓库指针更新子模块', async () => {
    if (!(await gitAvailable())) return;
    const parent = await temp('submodule-pull-');
    const overlayOrigin = path.join(parent, 'overlay-origin');
    const publicOrigin = path.join(parent, 'public-origin');
    const publicClone = path.join(parent, 'public-clone');
    const barePublicClone = path.join(parent, 'public-clone-no-sub');
    await fs.mkdir(overlayOrigin);
    await fs.mkdir(publicOrigin);
    await fs.writeFile(path.join(overlayOrigin, 'v1.txt'), 'v1\n');
    await git(overlayOrigin, ['init', '-b', 'main']);
    await git(overlayOrigin, ['add', '-A']);
    await git(overlayOrigin, ['commit', '-m', 'overlay v1']);

    await fs.writeFile(path.join(publicOrigin, 'readme.txt'), 'public\n');
    await git(publicOrigin, ['init', '-b', 'main']);
    await git(publicOrigin, ['add', '-A']);
    await git(publicOrigin, ['commit', '-m', 'public init']);
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', overlayOrigin, 'HesObsidianProfiles'], {
      cwd: publicOrigin,
    });
    await git(publicOrigin, ['commit', '-m', 'add submodule']);

    await execFileAsync('git', ['-c', 'protocol.file.allow=always', '-c', 'core.autocrlf=false', 'clone', '--recurse-submodules', publicOrigin, publicClone]);
    await execFileAsync('git', ['-c', 'core.autocrlf=false', 'clone', publicOrigin, barePublicClone]);
    // 允许测试环境里 file:// 协议的子模块更新
    await git(publicClone, ['config', 'protocol.file.allow', 'always']);

    // 确认子模块确实处于 detached HEAD
    const headRef = await execFileAsync('git', ['symbolic-ref', '-q', 'HEAD'], {
      cwd: path.join(publicClone, 'HesObsidianProfiles'),
    }).then(() => 'branch', () => 'detached');
    expect(headRef).toBe('detached');

    // 远端更新子模块并在父仓库推进指针
    await fs.writeFile(path.join(overlayOrigin, 'v2.txt'), 'v2\n');
    await git(overlayOrigin, ['add', 'v2.txt']);
    await git(overlayOrigin, ['commit', '-m', 'overlay v2']);
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'pull', '--ff-only'], {
      cwd: path.join(publicOrigin, 'HesObsidianProfiles'),
    });
    await git(publicOrigin, ['add', 'HesObsidianProfiles']);
    await git(publicOrigin, ['commit', '-m', 'bump submodule']);

    const configDir = await temp('config-');
    const vault = await temp('vault-');
    await writeJson(path.join(configDir, 'config.json'), {
      registry: publicClone,
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    expect(await run(['--config-dir', configDir, 'pull'])).toBe(0);
    expect(await fs.readFile(path.join(publicClone, 'HesObsidianProfiles', 'v2.txt'), 'utf8')).toBe('v2\n');

    // 未初始化子模块的克隆也能正常 pull，不会因私有子模块失败
    const bareConfigDir = await temp('config-bare-');
    await writeJson(path.join(bareConfigDir, 'config.json'), {
      registry: barePublicClone,
      vaults: [{ id: 'notes', path: vault, profile: 'default' }],
    });
    expect(await run(['--config-dir', bareConfigDir, 'pull'])).toBe(0);
    await expect(fs.access(path.join(barePublicClone, 'HesObsidianProfiles', 'v2.txt'))).rejects.toThrow();
  });
});
