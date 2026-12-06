import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { resolveProfile, resolveSnippets, resolveThemeChoice, type LoadedRegistry } from './registry.js';
import { readAppearance, writeAppearance } from './surface-io.js';
import { assertPluginId, nextEnabled, readEnabled, sameList, writeEnabled } from './vault.js';

export async function pruneVault(input: {
  registry: LoadedRegistry;
  vault: { id: string; path: string; profile: string };
  installedByTool: readonly string[];
  installedThemes?: readonly string[];
  installedSnippets?: readonly string[];
  snippetHashes?: Readonly<Record<string, string>>;
  isVaultBusy: (vaultPath: string) => Promise<{ busy: boolean; warning?: string }>;
  log: (line: string) => void;
}): Promise<{
  exitCode: number;
  installedByTool: string[];
  installedThemes: string[];
  installedSnippets: string[];
  snippetHashes: Record<string, string>;
}> {
  const resolved = resolveProfile(input.vault.profile, input.registry.profiles);
  const snippets = resolveSnippets(input.vault.profile, input.registry.profiles);
  const theme = resolveThemeChoice(input.vault.profile, input.registry.profiles);
  const pluginCandidates = input.installedByTool.filter((id) => !resolved.has(id));
  const snippetCandidates = (input.installedSnippets ?? []).filter((name) => !snippets.has(name));
  const themeCandidates = theme.managed ? (input.installedThemes ?? []).filter((id) => id !== theme.id) : [];
  const unchanged = {
    exitCode: 0,
    installedByTool: [...input.installedByTool],
    installedThemes: [...(input.installedThemes ?? [])],
    installedSnippets: [...(input.installedSnippets ?? [])],
    snippetHashes: { ...(input.snippetHashes ?? {}) },
  };
  if (pluginCandidates.length === 0 && snippetCandidates.length === 0 && themeCandidates.length === 0) {
    input.log('没有要删除的插件。');
    return unchanged;
  }
  const busy = await input.isVaultBusy(input.vault.path);
  if (busy.warning) input.log(busy.warning);
  if (busy.busy) {
    throw new AppError(
      pluginCandidates.length > 0
        ? 'Obsidian 正在使用此 Vault，未删除插件。'
        : 'Obsidian 正在使用此 Vault，未删除片段和主题。',
    );
  }

  const removedPlugins: string[] = [];
  const removedSnippets: string[] = [];
  const removedThemes: string[] = [];
  let failed = 0;
  for (const id of pluginCandidates) {
    try {
      assertPluginId(id);
      await fs.rm(path.join(input.vault.path, '.obsidian', 'plugins', id), { recursive: true, force: true });
      removedPlugins.push(id);
      input.log(`${id}  已删除`);
    } catch (error) {
      failed += 1;
      input.log(`${id}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const name of snippetCandidates) {
    try {
      await fs.rm(path.join(input.vault.path, '.obsidian', 'snippets', `${name}.css`), { force: true });
      removedSnippets.push(name);
      input.log(`${name}  已删除片段`);
    } catch (error) {
      failed += 1;
      input.log(`${name}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const id of themeCandidates) {
    const record = input.registry.themes.get(id);
    if (!record) {
      failed += 1;
      input.log(`${id}  失败  清单中没有这个主题`);
      continue;
    }
    try {
      await fs.rm(path.join(input.vault.path, '.obsidian', 'themes', record.name), { recursive: true, force: true });
      removedThemes.push(id);
      input.log(`${record.name}  已删除主题`);
    } catch (error) {
      failed += 1;
      input.log(`${id}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (removedPlugins.length > 0) {
    const enabled = await readEnabled(input.vault.path);
    const next = nextEnabled(enabled, removedPlugins.map((id) => ({ id, action: 'retire' as const })));
    if (!sameList(enabled, next)) await writeEnabled(input.vault.path, next);
  }
  if (removedSnippets.length > 0) {
    const appearance = await readAppearance(input.vault.path);
    if (appearance.snippets) {
      const next = appearance.snippets.filter((name) => !removedSnippets.includes(name));
      if (!sameList(appearance.snippets, next)) await writeAppearance(input.vault.path, appearance.raw, { snippetList: next });
    }
  }
  const gonePlugins = new Set(removedPlugins);
  const goneSnippets = new Set(removedSnippets);
  const goneThemes = new Set(removedThemes);
  const snippetHashes = { ...(input.snippetHashes ?? {}) };
  for (const name of removedSnippets) delete snippetHashes[name];
  return {
    exitCode: failed === 0 ? 0 : 1,
    installedByTool: input.installedByTool.filter((id) => !gonePlugins.has(id)),
    installedThemes: (input.installedThemes ?? []).filter((id) => !goneThemes.has(id)),
    installedSnippets: (input.installedSnippets ?? []).filter((name) => !goneSnippets.has(name)),
    snippetHashes,
  };
}
