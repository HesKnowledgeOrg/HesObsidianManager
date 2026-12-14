import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { sha256 } from './hash.js';
import { resolveProfile, resolveSnippets, resolveThemeChoice, type LoadedRegistry } from './registry.js';
import { readAppearance, writeAppearance } from './surface-io.js';
import { errorCode } from './util.js';
import { assertPluginId, nextEnabled, readEnabled, sameList, writeEnabled } from './vault.js';

export interface PruneResult {
  exitCode: number;
  installedByTool: string[];
  retiredPlugins: string[];
  installedThemes: string[];
  installedSnippets: string[];
  retiredSnippets: string[];
  snippetHashes: Record<string, string>;
}

async function readOptional(file: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw new AppError(`无法读取 ${file}`);
  }
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export async function pruneVault(input: {
  registry: LoadedRegistry;
  vault: { id: string; path: string; profile: string };
  installedByTool: readonly string[];
  retiredPlugins?: readonly string[];
  installedThemes?: readonly string[];
  installedSnippets?: readonly string[];
  retiredSnippets?: readonly string[];
  snippetHashes?: Readonly<Record<string, string>>;
  isVaultBusy: (vaultPath: string) => Promise<{ busy: boolean; warning?: string }>;
  log: (line: string) => void;
  /** 只打印将要删除的内容，不改 Vault 与本机状态。 */
  dryRun?: boolean;
  /** 删除插件目录前，把其中的 data.json 备份到这里。省略时不备份。 */
  backupDir?: string;
}): Promise<PruneResult> {
  const resolved = resolveProfile(input.vault.profile, input.registry.profiles);
  const snippets = resolveSnippets(input.vault.profile, input.registry.profiles);
  const theme = resolveThemeChoice(input.vault.profile, input.registry.profiles);
  const pluginCandidates = input.installedByTool.filter((id) => !resolved.has(id));
  const snippetCandidates = (input.installedSnippets ?? []).filter((name) => !snippets.has(name));
  const themeCandidates = theme.managed ? (input.installedThemes ?? []).filter((id) => id !== theme.id) : [];
  const unchanged: PruneResult = {
    exitCode: 0,
    installedByTool: [...input.installedByTool],
    retiredPlugins: [...(input.retiredPlugins ?? [])],
    installedThemes: [...(input.installedThemes ?? [])],
    installedSnippets: [...(input.installedSnippets ?? [])],
    retiredSnippets: [...(input.retiredSnippets ?? [])],
    snippetHashes: { ...(input.snippetHashes ?? {}) },
  };
  if (pluginCandidates.length === 0 && snippetCandidates.length === 0 && themeCandidates.length === 0) {
    input.log('没有要删除的插件、主题或片段。');
    return unchanged;
  }

  const obsidianDir = path.join(input.vault.path, '.obsidian');
  const snippetHashes = { ...(input.snippetHashes ?? {}) };
  const appearance = await readAppearance(input.vault.path);

  // 先决定每一项是删除还是保留，再统一打印计划。
  const plan: { kind: 'plugin' | 'snippet' | 'theme'; id: string; label: string; remove: boolean; release: boolean; note: string }[] = [];
  for (const id of pluginCandidates) {
    assertPluginId(id);
    const hasData = (await readOptional(path.join(obsidianDir, 'plugins', id, 'data.json'))) !== undefined;
    plan.push({
      kind: 'plugin',
      id,
      label: id,
      remove: true,
      release: false,
      note: hasData ? (input.backupDir ? '删除插件目录（data.json 先备份）' : '删除插件目录（含 data.json）') : '删除插件目录',
    });
  }
  for (const name of snippetCandidates) {
    const body = await readOptional(path.join(obsidianDir, 'snippets', `${name}.css`));
    const snapshot = snippetHashes[name];
    if (body === undefined) {
      plan.push({ kind: 'snippet', id: name, label: name, remove: false, release: true, note: '文件已不存在，移出管理' });
    } else if (snapshot === undefined || sha256(body) !== snapshot) {
      // 本地改过（或无从判断），删除会丢掉用户的 CSS。放弃所有权，文件保留。
      plan.push({ kind: 'snippet', id: name, label: name, remove: false, release: true, note: '本地已修改，保留文件并移出管理' });
    } else {
      plan.push({ kind: 'snippet', id: name, label: name, remove: true, release: true, note: '删除片段' });
    }
  }
  for (const id of themeCandidates) {
    const record = input.registry.themes.get(id);
    if (!record) {
      plan.push({ kind: 'theme', id, label: id, remove: false, release: true, note: '清单中已没有这个主题，移出管理，目录保留' });
      continue;
    }
    if (!appearance.invalid && appearance.cssTheme === record.name) {
      plan.push({ kind: 'theme', id, label: record.name, remove: false, release: false, note: '仍是 Vault 当前的 cssTheme，未删除' });
      continue;
    }
    plan.push({ kind: 'theme', id, label: record.name, remove: true, release: true, note: '删除主题目录' });
  }

  for (const item of plan) input.log(`  ${item.label}  ${item.remove ? 'prune' : 'skip'}  ${item.note}`);
  if (input.dryRun) {
    input.log('--dry-run：未修改 Vault。');
    return unchanged;
  }

  if (plan.some((item) => item.remove)) {
    const busy = await input.isVaultBusy(input.vault.path);
    if (busy.warning) input.log(busy.warning);
    if (busy.busy) {
      throw new AppError(
        plan.some((item) => item.kind === 'plugin' && item.remove)
          ? 'Obsidian 正在使用此 Vault，未删除插件。'
          : 'Obsidian 正在使用此 Vault，未删除片段和主题。',
      );
    }
  }

  const gonePlugins = new Set<string>();
  const goneSnippets = new Set<string>();
  const goneThemes = new Set<string>();
  const removedSnippetNames: string[] = [];
  let failed = 0;
  const stamp = timestamp();
  for (const item of plan) {
    try {
      if (item.kind === 'plugin') {
        const dir = path.join(obsidianDir, 'plugins', item.id);
        const data = await readOptional(path.join(dir, 'data.json'));
        if (data !== undefined && input.backupDir) {
          const target = path.join(input.backupDir, input.vault.id, `${item.id}.${stamp}.data.json`);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, data);
          input.log(`${item.id}  data.json 已备份到 ${target}`);
        }
        await fs.rm(dir, { recursive: true, force: true });
        gonePlugins.add(item.id);
        input.log(`${item.id}  已删除`);
      } else if (item.kind === 'snippet') {
        if (item.remove) {
          await fs.rm(path.join(obsidianDir, 'snippets', `${item.id}.css`), { force: true });
          removedSnippetNames.push(item.id);
          input.log(`${item.id}  已删除片段`);
        } else {
          input.log(`${item.id}  ${item.note}`);
        }
        if (item.release) {
          goneSnippets.add(item.id);
          delete snippetHashes[item.id];
        }
      } else {
        if (item.remove) {
          await fs.rm(path.join(obsidianDir, 'themes', item.label), { recursive: true, force: true });
          input.log(`${item.label}  已删除主题`);
        } else {
          input.log(`${item.label}  ${item.note}`);
        }
        if (item.release) goneThemes.add(item.id);
      }
    } catch (error) {
      failed += 1;
      input.log(`${item.label}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (gonePlugins.size > 0) {
    const enabled = await readEnabled(input.vault.path);
    const next = nextEnabled(enabled, [...gonePlugins].map((id) => ({ id, action: 'retire' as const })));
    if (!sameList(enabled, next)) await writeEnabled(input.vault.path, next);
  }
  if (removedSnippetNames.length > 0) {
    const current = await readAppearance(input.vault.path);
    if (current.snippets) {
      const next = current.snippets.filter((name) => !removedSnippetNames.includes(name));
      if (!sameList(current.snippets, next)) await writeAppearance(input.vault.path, current.raw, { snippetList: next });
    }
  }
  return {
    exitCode: failed === 0 ? 0 : 1,
    installedByTool: input.installedByTool.filter((id) => !gonePlugins.has(id)),
    retiredPlugins: (input.retiredPlugins ?? []).filter((id) => !gonePlugins.has(id)),
    installedThemes: (input.installedThemes ?? []).filter((id) => !goneThemes.has(id)),
    installedSnippets: (input.installedSnippets ?? []).filter((name) => !goneSnippets.has(name)),
    retiredSnippets: (input.retiredSnippets ?? []).filter((name) => !goneSnippets.has(name)),
    snippetHashes,
  };
}
