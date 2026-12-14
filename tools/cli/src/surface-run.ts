import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { sha256 } from './hash.js';
import { downloadReleaseFile } from './download.js';
import {
  assertThemeName,
  resolveHotkeyName,
  resolveHotkeys,
  resolveSnippets,
  resolveThemeChoice,
  layerRoot,
  type LoadedRegistry,
} from './registry.js';
import { planSurface, type SurfacePlan } from './surface.js';
import {
  readAppearance,
  readHotkeys,
  readRepoSnippetHash,
  readSnippetHash,
  themeDirPresent,
  themeFilesReady,
  verifyThemeRelease,
  writeAppearance,
  writeHotkeys,
  writeSnippetFile,
  writeThemeFiles,
  type AppearanceView,
  type HotkeyView,
} from './surface-io.js';
import type { HotkeyChord, VaultState } from './types.js';

export interface PreparedSurface {
  plan: SurfacePlan;
  appearance: AppearanceView;
  hotkeys: HotkeyView;
}

export async function prepareSurface(input: {
  registry: LoadedRegistry;
  profile: string;
  vaultPath: string;
  state: VaultState;
  obsidianVersion?: string;
}): Promise<PreparedSurface> {
  const snippets = resolveSnippets(input.profile, input.registry.profiles);
  const theme = resolveThemeChoice(input.profile, input.registry.profiles);
  const hotkeyName = resolveHotkeyName(input.profile, input.registry.profiles);
  for (const name of snippets.keys()) {
    if (!input.registry.snippets.has(name)) throw new AppError(`缺少片段 snippets/${name}.css`);
  }
  const themeRecord = theme.managed && theme.id !== '' ? input.registry.themes.get(theme.id) : undefined;
  const themeLock = theme.managed && theme.id !== '' ? input.registry.themeLock.themes[theme.id] : undefined;
  if (theme.managed && theme.id !== '') {
    if (!themeRecord) throw new AppError(`缺少主题清单: ${theme.id}`);
    if (!themeLock) throw new AppError(`${theme.id} 缺少主题锁`);
    if (themeLock.repo !== themeRecord.repo || themeLock.name !== themeRecord.name) {
      throw new AppError(`${theme.id} 的主题锁与清单不一致`);
    }
    assertThemeName(themeRecord.name);
  }
  const hotkeys = hotkeyName === undefined ? undefined : resolveHotkeys(hotkeyName, input.registry.hotkeys);

  const appearance = await readAppearance(input.vaultPath);
  const hotkeyView = await readHotkeys(input.vaultPath);
  const repoSnippetHashes = new Map<string, string>();
  const vaultSnippetHashes = new Map<string, string>();
  for (const name of snippets.keys()) {
    const snippetLayer = input.registry.layers.snippets.get(name) ?? 'public';
    repoSnippetHashes.set(name, await readRepoSnippetHash(layerRoot(input.registry, snippetLayer), name));
    const vaultHash = await readSnippetHash(input.vaultPath, name);
    if (vaultHash !== undefined) vaultSnippetHashes.set(name, vaultHash);
  }
  const ready =
    themeRecord !== undefined && themeLock !== undefined
      ? await themeFilesReady(input.vaultPath, themeRecord.name, themeLock)
      : true;
  const themeDirExists = themeRecord !== undefined ? await themeDirPresent(input.vaultPath, themeRecord.name) : false;
  const hasCssThemeSnapshot = Object.prototype.hasOwnProperty.call(input.state, 'cssTheme') && typeof input.state.cssTheme === 'string';
  const plan = planSurface({
    snippets,
    repoSnippetHashes,
    vaultSnippetHashes,
    snippetSnapshots: input.state.snippets ?? {},
    installedSnippets: input.state.installedSnippets ?? [],
    retiredSnippets: input.state.retiredSnippets ?? [],
    hotkeys,
    vaultHotkeys: hotkeyView.commands,
    unreadableHotkeys: hotkeyView.unreadable,
    hotkeySnapshots: input.state.hotkeys ?? {},
    hotkeysInvalid: hotkeyView.invalid,
    theme,
    themeRecord,
    themeLock,
    themeReady: ready,
    themeDirExists,
    vaultCssTheme: appearance.cssTheme,
    cssThemeSnapshot: input.state.cssTheme,
    hasCssThemeSnapshot,
    appearanceInvalid: appearance.invalid,
    cssThemeInvalid: appearance.cssThemeInvalid,
    snippetList: appearance.invalid ? null : appearance.snippets,
    installedThemes: input.state.installedThemes ?? [],
    obsidianVersion: input.obsidianVersion,
  });
  return { plan, appearance, hotkeys: hotkeyView };
}

export async function applySurface(input: {
  registry: LoadedRegistry;
  vaultPath: string;
  prepared: PreparedSurface;
  previous: VaultState;
  busy: boolean;
  download: typeof downloadReleaseFile;
  log: (line: string) => void;
}): Promise<{ failed: number; deferred: boolean; state: VaultState }> {
  const plan = input.prepared.plan;
  const installedSnippets = new Set(plan.ownedSnippets);
  const snippetHashes: Record<string, string> = { ...plan.snippetHashes };
  let failed = 0;
  for (const write of plan.snippetWrites) {
    try {
      const snippetLayer = input.registry.layers.snippets.get(write.name) ?? 'public';
      const body = await fs.readFile(path.join(layerRoot(input.registry, snippetLayer), 'snippets', `${write.name}.css`));
      if (sha256(body) !== write.hash) throw new AppError(`${write.name} 的片段在计划之后变了`);
      await writeSnippetFile(input.vaultPath, write.name, body);
    } catch (error) {
      failed += 1;
      if (!(input.previous.installedSnippets ?? []).includes(write.name)) installedSnippets.delete(write.name);
      const previousHash = input.previous.snippets?.[write.name];
      if (previousHash) snippetHashes[write.name] = previousHash;
      else delete snippetHashes[write.name];
      input.log(`${write.name}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const installedThemes = new Set(plan.installedThemes);
  let themesOk = true;
  for (const id of plan.themeFiles) {
    const record = input.registry.themes.get(id);
    const entry = input.registry.themeLock.themes[id];
    if (!record || !entry) {
      failed += 1;
      themesOk = false;
      if (!(input.previous.installedThemes ?? []).includes(id)) installedThemes.delete(id);
      input.log(`${id}  失败  缺少主题锁`);
      continue;
    }
    try {
      const files = {
        'manifest.json': await input.download(entry.repo, entry.version, 'manifest.json'),
        'theme.css': await input.download(entry.repo, entry.version, 'theme.css'),
      };
      verifyThemeRelease(record.name, files, entry);
      await writeThemeFiles(input.vaultPath, record.name, files);
    } catch (error) {
      failed += 1;
      themesOk = false;
      if (!(input.previous.installedThemes ?? []).includes(id)) installedThemes.delete(id);
      input.log(`${id}  失败  ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const wantsJson = plan.snippetList !== undefined || plan.cssThemeWrite !== undefined || plan.hotkeyMutations.length > 0;
  if (input.busy && wantsJson) {
    input.log('Obsidian 正在使用此 Vault。片段和主题文件已处理，快捷键和外观列表留到关闭后再执行。');
    return {
      failed,
      deferred: true,
      state: surfaceState(input.previous, {
        installedSnippets: [...installedSnippets],
        retiredSnippets: input.previous.retiredSnippets ?? [],
        snippetHashes,
        installedThemes: [...installedThemes],
        hotkeys: input.previous.hotkeys ?? {},
        cssThemeSet: hasSnapshot(input.previous),
        cssThemeValue: input.previous.cssTheme ?? '',
      }),
    };
  }

  const appearancePlan: SurfacePlan = {
    ...plan,
    cssThemeWrite: themesOk ? plan.cssThemeWrite : undefined,
  };
  if (!themesOk && plan.cssThemeWrite !== undefined) {
    input.log('主题文件未能写入，cssTheme 保持原样。');
  }
  await writeAppearance(input.vaultPath, input.prepared.appearance.raw, appearancePlan);
  await writeHotkeys(input.vaultPath, input.prepared.hotkeys.raw, plan);
  return {
    failed,
    deferred: false,
    state: surfaceState(input.previous, {
      installedSnippets: [...installedSnippets],
      retiredSnippets: plan.retiredSnippets,
      snippetHashes,
      installedThemes: [...installedThemes],
      hotkeys: plan.hotkeySnapshots,
      cssThemeSet: themesOk ? plan.cssThemeSet : hasSnapshot(input.previous),
      cssThemeValue: themesOk ? plan.cssThemeValue : input.previous.cssTheme ?? '',
    }),
  };
}

function hasSnapshot(state: VaultState): boolean {
  return Object.prototype.hasOwnProperty.call(state, 'cssTheme') && typeof state.cssTheme === 'string';
}

function surfaceState(
  previous: VaultState,
  next: {
    installedSnippets: string[];
    retiredSnippets: string[];
    snippetHashes: Record<string, string>;
    installedThemes: string[];
    hotkeys: Record<string, HotkeyChord[]>;
    cssThemeSet: boolean;
    cssThemeValue: string;
  },
): VaultState {
  const state: VaultState = { ...previous, installedByTool: previous.installedByTool };
  if (next.installedSnippets.length > 0) state.installedSnippets = [...next.installedSnippets].sort();
  else delete state.installedSnippets;
  if (next.retiredSnippets.length > 0) state.retiredSnippets = [...next.retiredSnippets].sort();
  else delete state.retiredSnippets;
  if (Object.keys(next.snippetHashes).length > 0) state.snippets = next.snippetHashes;
  else delete state.snippets;
  if (next.installedThemes.length > 0) state.installedThemes = [...next.installedThemes].sort();
  else delete state.installedThemes;
  if (Object.keys(next.hotkeys).length > 0) state.hotkeys = next.hotkeys;
  else delete state.hotkeys;
  if (next.cssThemeSet) state.cssTheme = next.cssThemeValue;
  else delete state.cssTheme;
  return state;
}
