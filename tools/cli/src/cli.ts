import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import { addPlugin } from './add-cmd.js';
import { inspectVaultBusy } from './busy.js';
import { deployVault } from './deploy.js';
import { downloadReleaseFile } from './download.js';
import { AppError } from './errors.js';
import { exportVault } from './export-cmd.js';
import { hasGitDir, isGitSubmodule, pullRegistry, updateSubmodule } from './git.js';
import { lockMissing, updatePlugins } from './lock-cmd.js';
import { detectObsidianVersion, isAppVersion } from './obsidian-version.js';
import { resolveConfigDir } from './paths.js';
import { pruneVault } from './prune.js';
import { assertRegistry, findRegistryRoot, loadRegistry, PRIVATE_CHECKOUT, privateCheckout } from './registry.js';
import { addSnippet, snippetNameFromRef } from './snippet-cmd.js';
import { deepEqual } from './settings-merge.js';
import { loadConfig, loadState, loadVaultState, registryIdFromPath, samePath, saveConfig, saveState, saveVaultState, selectRegistry, selectVault } from './store.js';
import { addTheme, updateThemes } from './theme-cmd.js';
import type { LocalConfig, RegistryBinding, VaultState } from './types.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

function extractConfigDir(argv: readonly string[]): { argv: string[]; configDir?: string } {
  const rest: string[] = [];
  let configDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--config-dir') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new AppError('缺少 --config-dir 的值');
      configDir = value;
      index += 1;
      continue;
    }
    if (arg?.startsWith('--config-dir=')) {
      configDir = arg.slice('--config-dir='.length);
      continue;
    }
    if (arg !== undefined) rest.push(arg);
  }
  return { argv: rest, configDir };
}

function looksLikePath(value: string): boolean {
  return /[/\\]/.test(value) || /^[A-Za-z]:/.test(value) || value.startsWith('.');
}

async function registryPathFrom(explicit: string, config: LocalConfig): Promise<string> {
  if (!looksLikePath(explicit) && config.registries.some((item) => item.id === explicit)) {
    return config.registries.find((item) => item.id === explicit)?.path ?? explicit;
  }
  const registry = path.resolve(explicit);
  try {
    await assertRegistry(registry);
  } catch (error) {
    if (!looksLikePath(explicit) && /^[A-Za-z0-9_-]+$/.test(explicit)) {
      throw new AppError(`配置中没有仓库: ${explicit}`);
    }
    throw error;
  }
  return registry;
}

async function bindRegistry(config: LocalConfig, options: { registry?: string; name?: string }): Promise<RegistryBinding> {
  let registryPath: string;
  let id = options.name?.trim();
  if (options.registry?.trim()) {
    const explicit = options.registry.trim();
    if (!looksLikePath(explicit) && config.registries.some((item) => item.id === explicit)) {
      if (id && id !== explicit) throw new AppError(`--name 与仓库 ${explicit} 不一致`);
      id = explicit;
      registryPath = await registryPathFrom(explicit, config);
    } else {
      registryPath = await registryPathFrom(explicit, config);
    }
  } else {
    const found = await findRegistryRoot(process.cwd());
    const saved = config.registries.find((item) => id !== undefined && item.id === id);
    if (found) registryPath = found;
    else if (saved) registryPath = saved.path;
    else if (config.registries.length === 1 && !id) registryPath = config.registries[0]?.path ?? '';
    else throw new AppError('找不到 Registry。请在仓库目录中执行，或使用 --registry 指定根目录。');
  }
  await assertRegistry(registryPath);
  const pathOwner = config.registries.find((item) => samePath(item.path, registryPath));
  if (!id) id = pathOwner?.id ?? (config.registries.length === 0 ? registryIdFromPath(registryPath) : '');
  if (!id) throw new AppError('请用 --name 给仓库起一个本地名字');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new AppError(`仓库名字无效: ${id}`);
  if (pathOwner && pathOwner.id !== id) throw new AppError(`仓库路径已绑定为 ${pathOwner.id}`);
  const idOwner = config.registries.find((item) => item.id === id);
  if (idOwner) idOwner.path = registryPath;
  else config.registries.push({ id, path: registryPath });
  const bound = config.registries.find((item) => item.id === id);
  if (!bound) throw new AppError(`配置中没有仓库: ${id}`);
  return bound;
}

async function upsertVault(configDir: string, options: {
  registry?: string;
  name?: string;
  vault: string;
  path: string;
  profile: string;
  obsidianVersion?: string;
}): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(options.vault)) throw new AppError(`Vault id 无效: ${options.vault}`);
  const vaultPath = path.resolve(options.path);
  let stat;
  try {
    stat = await fs.stat(vaultPath);
  } catch {
    throw new AppError(`Vault 目录不存在: ${vaultPath}`);
  }
  if (!stat.isDirectory()) throw new AppError(`Vault 路径不是目录: ${vaultPath}`);

  let config: LocalConfig;
  try {
    config = await loadConfig(configDir);
  } catch (error) {
    if (error instanceof AppError && error.message.startsWith('找不到文件')) {
      config = { registries: [], vaults: [] };
    } else {
      throw error;
    }
  }
  const bound = await bindRegistry(config, options);
  const loaded = await loadRegistry(bound.path);
  if (!loaded.profiles.has(options.profile)) throw new AppError(`Profile 不存在: ${options.profile}`);
  await resolveObsidianVersion(config, options.obsidianVersion);
  const next = { id: options.vault, path: vaultPath, profile: options.profile, registry: bound.id };
  const index = config.vaults.findIndex((vault) => vault.id === next.id);
  if (index === -1) config.vaults.push(next);
  else config.vaults[index] = next;
  await saveConfig(configDir, config);
  console.log(`已写入 ${path.join(configDir, 'config.json')}`);
}

async function listVaults(configDir: string, registryName?: string): Promise<void> {
  let config: LocalConfig;
  try {
    config = await loadConfig(configDir);
  } catch (error) {
    if (error instanceof AppError && error.message.startsWith('找不到文件')) {
      console.log('还没有绑定 Vault。');
      return;
    }
    throw error;
  }
  const name = registryName?.trim();
  if (name && !config.registries.some((item) => item.id === name)) throw new AppError(`配置中没有仓库: ${name}`);
  const vaults = name ? config.vaults.filter((vault) => vault.registry === name) : config.vaults;
  if (vaults.length === 0) {
    console.log(name ? `仓库 ${name} 还没有 Vault。` : '还没有绑定 Vault。');
    return;
  }
  for (const vault of vaults) {
    console.log(`${vault.id}  ${vault.profile}  ${vault.registry}  ${vault.path}`);
  }
}

async function listProfiles(configDir: string, options: { vault?: string; registry?: string }): Promise<void> {
  const config = await loadConfig(configDir);
  const vault = options.vault ? selectVault(config, options.vault) : undefined;
  const inside = await findRegistryRoot(process.cwd());
  const bound = selectRegistry(config, { name: options.registry, vault, inside });
  await assertRegistry(bound.path);
  const registry = await loadRegistry(bound.path);
  if (registry.profiles.size === 0) throw new AppError(`仓库 ${bound.id} 没有可用 Profile`);

  for (const name of [...registry.profiles.keys()].sort()) {
    const activeVaults = config.vaults.filter((item) => item.registry === bound.id && item.profile === name);
    const status = vault?.profile === name
      ? `  (当前: ${vault.id})`
      : activeVaults.length > 0
        ? `  (使用中: ${activeVaults.map((item) => item.id).join(', ')})`
        : '';
    console.log(`${name}${status}`);
  }
}

async function useProfile(configDir: string, profileName: string, vaultId?: string): Promise<void> {
  const config = await loadConfig(configDir);
  const vault = selectVault(config, vaultId);
  const bound = selectRegistry(config, { vault });
  await assertRegistry(bound.path);
  const registry = await loadRegistry(bound.path);
  if (!registry.profiles.has(profileName)) {
    throw new AppError(`Profile 不存在: ${profileName}。运行 hom profile list --vault ${vault.id} 查看可用 Profile`);
  }
  if (vault.profile === profileName) {
    console.log(`${vault.id} 已在使用 Profile ${profileName}。`);
    return;
  }
  const previous = vault.profile;
  vault.profile = profileName;
  await saveConfig(configDir, config);
  console.log(`${vault.id}: ${previous} -> ${profileName}`);
  console.log(`运行 hom diff --vault ${vault.id} 预览，再运行 hom apply --vault ${vault.id} 同步。`);
}

async function resolveObsidianVersion(config: LocalConfig, explicit?: string): Promise<void> {
  const given = explicit?.trim();
  if (given) {
    if (!isAppVersion(given)) throw new AppError(`Obsidian 版本无效: ${given}`);
    config.obsidianVersion = given;
    return;
  }
  const detected = await detectObsidianVersion();
  if (!detected || detected === config.obsidianVersion) return;
  config.obsidianVersion = detected;
  console.log(`已检测到 Obsidian ${detected}。`);
}

async function persistVaultState(configDir: string, vaultId: string, vaultPath: string, next: VaultState): Promise<void> {
  await saveVaultState(vaultPath, next);
  try {
    const state = await loadState(configDir);
    state.vaults[vaultId] = next;
    await saveState(configDir, state);
  } catch {
    // 若本机旧 state.json 不可写/格式损坏，不阻塞已写入的 Vault 内状态
  }
}

async function withVault(configDir: string, vaultId: string | undefined, registryName: string | undefined, mode: 'diff' | 'apply' | 'check'): Promise<number> {
  const config = await loadConfig(configDir);
  const savedVersion = config.obsidianVersion;
  await resolveObsidianVersion(config);
  if (mode === 'apply' && config.obsidianVersion !== savedVersion) await saveConfig(configDir, config);
  const vault = selectVault(config, vaultId);
  const bound = selectRegistry(config, { name: registryName, vault });
  await assertRegistry(bound.path);
  const registry = await loadRegistry(bound.path);
  const previous = await loadVaultState(vault.path, configDir, vault.id);
  const installed = previous.installedByTool ?? [];
  const result = await deployVault({
    mode,
    registry,
    vault,
    obsidianVersion: config.obsidianVersion,
    installedByTool: installed,
    settingsSnapshots: previous.settings ?? {},
    vaultState: previous,
    download: downloadReleaseFile,
    isVaultBusy: inspectVaultBusy,
    log: (line) => console.log(line),
  });
  if (mode === 'apply' && !deepEqual(previous, result.vaultState)) {
    await persistVaultState(configDir, vault.id, vault.path, result.vaultState);
  }
  return result.exitCode;
}

async function withRegistry(configDir: string, registryName?: string): Promise<Awaited<ReturnType<typeof loadRegistry>>> {
  const config = await loadConfig(configDir);
  const inside = await findRegistryRoot(process.cwd());
  const bound = selectRegistry(config, { name: registryName, inside });
  await assertRegistry(bound.path);
  return loadRegistry(bound.path);
}

export async function run(argv: string[]): Promise<number> {
  let exitCode = 0;
  const program = new Command();
  program
    .name('hom')
    .description('管理 Obsidian Vault 使用的插件、主题、片段与 Profile')
    .version(pkg.version)
    .option('--config-dir <dir>', '本机配置目录，默认使用系统配置目录')
    .addHelpText('after', [
      '',
      '常用流程:',
      '  hom init notes /path/to/vault --profile default',
      '  hom profile list --vault notes',
      '  hom profile use blog --vault notes',
      '  hom diff --vault notes',
      '  hom apply --vault notes',
      '  hom check --vault notes',
      '',
      '切换 Profile 后先用 diff 预览，再用 apply 同步。每类命令的详细用法：hom <命令> --help',
    ].join('\n'))
    .exitOverride();

  let configDirFlag: string | undefined;
  let commandArgv = argv;

  program
    .command('init <vault> <vaultPath>')
    .description('登记 Vault 和 Profile。在仓库目录中执行时不必指定根目录')
    .option('--registry <path-or-name>', '仓库路径或已有名字。省略时从当前目录向上查找')
    .option('--name <id>', '本机仓库名字。只有一个仓库且省略时，用目录名')
    .option('--profile <name>', 'Profile 名称', 'default')
    .option('--obsidian-version <version>', '本机 Obsidian 版本。省略时从 Obsidian 配置目录自动检测')
    .action(async (vault: string, vaultPath: string, opts: {
      registry?: string;
      name?: string;
      profile: string;
      obsidianVersion?: string;
    }) => {
      await upsertVault(resolveConfigDir(configDirFlag), {
        ...opts,
        vault,
        path: vaultPath,
      });
    });

  program
    .command('list')
    .description('列出本机已绑定的 Vault')
    .option('--registry <name>', '只列出属于该仓库的 Vault')
    .action(async (opts: { registry?: string }) => {
      await listVaults(resolveConfigDir(configDirFlag), opts.registry);
    });

  const profile = program
    .command('profile')
    .description('查看可用 Profile，或切换 Vault 使用的 Profile')
    .addHelpText('after', [
      '',
      '示例:',
      '  hom profile list --vault notes',
      '  hom profile use blog --vault notes',
      '  hom diff --vault notes',
      '  hom apply --vault notes',
    ].join('\n'));
  profile
    .command('list')
    .description('列出某个仓库中的 Profile')
    .option('--vault <id>', '按该 Vault 所属仓库列出 Profile')
    .option('--registry <name>', '本机仓库名字；多份仓库时可指定')
    .action(async (opts: { vault?: string; registry?: string }) => {
      await listProfiles(resolveConfigDir(configDirFlag), opts);
    });
  profile
    .command('use <name>')
    .description('切换 Vault 使用的 Profile；随后运行 diff 和 apply 同步')
    .option('--vault <id>', 'Vault 标识；只有一个 Vault 时可省略')
    .action(async (name: string, opts: { vault?: string }) => {
      await useProfile(resolveConfigDir(configDirFlag), name, opts.vault);
    });

  program
    .command('pull')
    .description('快进拉取公开仓库，并按父仓库指针更新已初始化的 HesObsidianProfiles 子模块，不修改 Vault')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (opts: { registry?: string }) => {
      const config = await loadConfig(resolveConfigDir(configDirFlag));
      const inside = await findRegistryRoot(process.cwd());
      const bound = selectRegistry(config, { name: opts.registry, inside });
      await pullRegistry(bound.path, '公开仓库');
      const checkout = await privateCheckout(bound.path);
      if (!checkout || !(await hasGitDir(checkout))) return;
      if (await isGitSubmodule(bound.path, PRIVATE_CHECKOUT)) {
        await updateSubmodule(bound.path, PRIVATE_CHECKOUT, '私有子模块');
      } else {
        await pullRegistry(checkout, '私有检出');
      }
    });

  for (const mode of ['diff', 'apply', 'check'] as const) {
    const descriptions = {
      diff: '比较 Registry 与 Vault，不写入',
      apply: '按计划安装插件、主题和片段，并更新启用列表、快捷键和已声明的配置',
      check: '检查 Vault 是否与 Profile 一致',
    };
    program
      .command(mode)
      .description(descriptions[mode])
      .option('--vault <id>', 'Vault 标识；只有一个 Vault 时可省略')
      .option('--registry <name>', '本机仓库名字。由 Vault 可以确定时省略')
      .action(async (opts: { vault?: string; registry?: string }) => {
        exitCode = await withVault(resolveConfigDir(configDirFlag), opts.vault, opts.registry, mode);
      });
  }

  program
    .command('add')
    .description('把插件写入清单和 Profile，并补记锁')
    .argument('<plugin>', '插件 ID，或 GitHub 仓库地址')
    .option('--profile <name>', '要加入的 Profile', 'default')
    .option('--disabled', '加入 Profile 但不启用')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (plugin: string, opts: { profile: string; disabled?: boolean; registry?: string }) => {
      const registry = await withRegistry(resolveConfigDir(configDirFlag), opts.registry);
      exitCode = await addPlugin({
        registry,
        ref: plugin,
        profileName: opts.profile,
        enabled: opts.disabled !== true,
        log: (line) => console.log(line),
      });
    });

  program
    .command('lock')
    .description('为尚未入锁的清单插件补记当前 Release')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (opts: { registry?: string }) => {
      const registry = await withRegistry(resolveConfigDir(configDirFlag), opts.registry);
      exitCode = await lockMissing(registry, (line) => console.log(line));
    });

  program
    .command('update')
    .description('把插件锁推进到最新 Release，或按 id@tag / --from-vault 锁定指定版本')
    .argument('[id]', '插件 ID，可写成 id@tag 锁定指定版本')
    .option('--all', '处理清单中的全部插件')
    .option('--from-vault', '接纳 Vault 中当前已安装的插件版本')
    .option('--vault <id>', '配合 --from-vault 使用的 Vault 标识；只有一个 Vault 时可省略')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (id: string | undefined, opts: { all?: boolean; fromVault?: boolean; vault?: string; registry?: string }) => {
      if (opts.all && id) throw new AppError('不能同时指定插件 ID 和 --all');
      if (!opts.all && !id) throw new AppError('请指定插件 ID，或使用 --all');
      if (opts.all && opts.fromVault) throw new AppError('不能同时使用 --all 和 --from-vault');
      const configDir = resolveConfigDir(configDirFlag);
      let fromVaultPath: string | undefined;
      let registryName = opts.registry;
      if (opts.fromVault) {
        const config = await loadConfig(configDir);
        const vault = selectVault(config, opts.vault);
        fromVaultPath = vault.path;
        registryName ??= vault.registry;
      }
      const registry = await withRegistry(configDir, registryName);
      const ids = opts.all ? [...registry.plugins.keys()] : [id as string];
      exitCode = await updatePlugins(registry, ids, (line) => console.log(line), globalThis.fetch, { fromVaultPath });
    });

  program
    .command('export')
    .description('把 Vault 中的官方插件、已管理片段和快捷键写回仓库')
    .option('--vault <id>', 'Vault 标识；只有一个 Vault 时可省略')
    .option('--registry <name>', '本机仓库名字。由 Vault 可以确定时省略')
    .action(async (opts: { vault?: string; registry?: string }) => {
      const configDir = resolveConfigDir(configDirFlag);
      const config = await loadConfig(configDir);
      const vault = selectVault(config, opts.vault);
      const bound = selectRegistry(config, { name: opts.registry, vault });
      await assertRegistry(bound.path);
      const registry = await loadRegistry(bound.path);
      const previous = await loadVaultState(vault.path, configDir, vault.id);
      const result = await exportVault({
        registry,
        vaultPath: vault.path,
        profileName: vault.profile,
        vaultState: previous,
        log: (line) => console.log(line),
      });
      exitCode = result.exitCode;
      if (!deepEqual(previous, result.state)) {
        await persistVaultState(configDir, vault.id, vault.path, result.state);
      }
    });

  program
    .command('prune')
    .description('删除 CLI 安装且已不在 Profile 中的插件、主题和片段')
    .option('--vault <id>', 'Vault 标识；只有一个 Vault 时可省略')
    .option('--registry <name>', '本机仓库名字。由 Vault 可以确定时省略')
    .option('--dry-run', '只打印将要删除的内容，不修改 Vault')
    .action(async (opts: { vault?: string; registry?: string; dryRun?: boolean }) => {
      const configDir = resolveConfigDir(configDirFlag);
      const config = await loadConfig(configDir);
      const vault = selectVault(config, opts.vault);
      const bound = selectRegistry(config, { name: opts.registry, vault });
      await assertRegistry(bound.path);
      const registry = await loadRegistry(bound.path);
      const previous = await loadVaultState(vault.path, configDir, vault.id);
      const installed = previous.installedByTool ?? [];
      const result = await pruneVault({
        registry,
        vault,
        installedByTool: installed,
        retiredPlugins: previous.retiredPlugins ?? [],
        installedThemes: previous.installedThemes ?? [],
        installedSnippets: previous.installedSnippets ?? [],
        retiredSnippets: previous.retiredSnippets ?? [],
        snippetHashes: previous.snippets ?? {},
        isVaultBusy: inspectVaultBusy,
        log: (line) => console.log(line),
        dryRun: opts.dryRun === true,
        backupDir: path.join(configDir, 'backups'),
      });
      const removed = installed.filter((id) => !result.installedByTool.includes(id));
      const settings = { ...(previous.settings ?? {}) };
      for (const id of removed) delete settings[id];
      const next: VaultState = {
        ...previous,
        installedByTool: result.installedByTool,
      };
      if (result.retiredPlugins.length > 0) next.retiredPlugins = result.retiredPlugins;
      else delete next.retiredPlugins;
      if (Object.keys(settings).length > 0) next.settings = settings;
      else delete next.settings;
      if (result.installedThemes.length > 0) next.installedThemes = result.installedThemes;
      else delete next.installedThemes;
      if (result.installedSnippets.length > 0) next.installedSnippets = result.installedSnippets;
      else delete next.installedSnippets;
      if (result.retiredSnippets.length > 0) next.retiredSnippets = result.retiredSnippets;
      else delete next.retiredSnippets;
      if (Object.keys(result.snippetHashes).length > 0) next.snippets = result.snippetHashes;
      else delete next.snippets;
      if (!deepEqual(previous, next)) {
        await persistVaultState(configDir, vault.id, vault.path, next);
      }
      exitCode = result.exitCode;
    });

  const theme = program.command('theme').description('登记社区主题并维护主题锁');
  theme
    .command('add')
    .description('把主题写入清单和 Profile，并锁定当前 Release')
    .argument('<theme>', '主题名、主题 ID，或 GitHub 仓库地址')
    .option('--profile <name>', '要使用该主题的 Profile', 'default')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (ref: string, opts: { profile: string; registry?: string }) => {
      const registry = await withRegistry(resolveConfigDir(configDirFlag), opts.registry);
      exitCode = await addTheme({
        registry,
        ref,
        profileName: opts.profile,
        log: (line) => console.log(line),
      });
    });
  theme
    .command('update')
    .description('把主题锁推进到最新 Release')
    .argument('[id]', '主题 ID')
    .option('--all', '处理清单中的全部主题')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (id: string | undefined, opts: { all?: boolean; registry?: string }) => {
      if (opts.all && id) throw new AppError('不能同时指定主题 ID 和 --all');
      if (!opts.all && !id) throw new AppError('请指定主题 ID，或使用 --all');
      const registry = await withRegistry(resolveConfigDir(configDirFlag), opts.registry);
      const ids = opts.all ? [...registry.themes.keys()] : [id as string];
      exitCode = await updateThemes(registry, ids, (line) => console.log(line));
    });

  program
    .command('snippet')
    .description('把 CSS 片段加入 Profile')
    .command('add')
    .description('把片段写入仓库和 Profile。参数是片段名、.css 文件，或配合 --vault 从 Vault 读入')
    .argument('<snippet>', '片段名、.css 文件路径，或 Vault 中的片段名')
    .option('--profile <name>', '要加入的 Profile', 'default')
    .option('--disabled', '同步文件但不加入启用列表')
    .option('--vault <id>', '从该 Vault 的 .obsidian/snippets 读入同名片段')
    .option('--registry <name>', '本机仓库名字。只有一个仓库，或当前目录就在该仓库中时可省略')
    .action(async (ref: string, opts: { profile: string; disabled?: boolean; vault?: string; registry?: string }) => {
      const configDir = resolveConfigDir(configDirFlag);
      const parsed = snippetNameFromRef(ref);
      if (opts.vault && parsed.sourcePath) throw new AppError('不能同时指定 CSS 文件和 --vault');
      let vaultFile: string | undefined;
      let registry;
      if (opts.vault) {
        const config = await loadConfig(configDir);
        const vault = selectVault(config, opts.vault);
        const bound = selectRegistry(config, { name: opts.registry, vault });
        await assertRegistry(bound.path);
        registry = await loadRegistry(bound.path);
        vaultFile = path.join(vault.path, '.obsidian', 'snippets', `${parsed.name}.css`);
      } else {
        registry = await withRegistry(configDir, opts.registry);
      }
      exitCode = await addSnippet({
        registry,
        ref,
        profileName: opts.profile,
        enabled: opts.disabled !== true,
        vaultFile,
        log: (line) => console.log(line),
      });
    });

  try {
    const extracted = extractConfigDir(argv);
    configDirFlag = extracted.configDir;
    commandArgv = extracted.argv;
    await program.parseAsync(commandArgv, { from: 'user' });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof AppError) {
      console.error(error.message);
      return error.exitCode;
    }
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
