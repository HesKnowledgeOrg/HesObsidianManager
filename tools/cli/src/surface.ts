import { compareVersions } from './plan.js';
import { deepEqual } from './settings-merge.js';
import type { HotkeyChord, HotkeyModifier, PlanItem, ThemeLockEntry, ThemeRecord } from './types.js';

const MODIFIER_ORDER: HotkeyModifier[] = ['Alt', 'Ctrl', 'Meta', 'Mod', 'Shift'];

export interface SurfaceNotice {
  items: PlanItem[];
  notices: string[];
}

export interface SnippetDecision {
  write: boolean;
  conflict: boolean;
  hash?: string;
  own: boolean;
}

export interface HotkeyMutation {
  id: string;
  chords: HotkeyChord[] | null;
}

export interface SurfacePlan extends SurfaceNotice {
  snippetWrites: { name: string; hash: string }[];
  ownedSnippets: string[];
  retiredSnippets: string[];
  snippetHashes: Record<string, string>;
  snippetList?: string[];
  hotkeyMutations: HotkeyMutation[];
  hotkeySnapshots: Record<string, HotkeyChord[]>;
  themeFiles: string[];
  cssThemeWrite?: string;
  cssThemeSet: boolean;
  cssThemeValue: string;
  installedThemes: string[];
}

export function canonicalizeChords(chords: readonly HotkeyChord[]): HotkeyChord[] {
  return chords.map((chord) => ({
    modifiers: MODIFIER_ORDER.filter((modifier) => chord.modifiers.includes(modifier)),
    key: chord.key,
  }));
}

export function sameChords(left: readonly HotkeyChord[], right: readonly HotkeyChord[]): boolean {
  return deepEqual(canonicalizeChords(left), canonicalizeChords(right));
}

export function nextSnippetList(
  current: readonly string[],
  resolved: Map<string, boolean>,
  managedNames: readonly string[],
  alreadyRetired: ReadonlySet<string> = new Set(),
): string[] {
  let next = [...current];
  for (const [name, enabled] of resolved) {
    if (enabled) {
      if (!next.includes(name)) next.push(name);
    } else {
      next = next.filter((item) => item !== name);
    }
  }
  for (const name of managedNames) {
    if (!resolved.has(name) && !alreadyRetired.has(name)) {
      next = next.filter((item) => item !== name);
    }
  }
  return next;
}

export function decideSnippet(input: {
  name: string;
  repoHash: string;
  vaultHash?: string;
  snapshot?: string;
  installed: boolean;
}): SnippetDecision {
  if (input.vaultHash === undefined) {
    return { write: true, conflict: false, hash: input.repoHash, own: true };
  }
  if (input.snapshot === undefined) {
    if (input.vaultHash === input.repoHash) return { write: false, conflict: false, hash: input.repoHash, own: input.installed };
    return { write: false, conflict: true, own: input.installed };
  }
  const localSame = input.vaultHash === input.snapshot;
  const repoSame = input.repoHash === input.snapshot;
  if (localSame && !repoSame) return { write: true, conflict: false, hash: input.repoHash, own: input.installed };
  if (!localSame && repoSame) return { write: false, conflict: false, hash: input.snapshot, own: input.installed };
  if (!localSame && !repoSame) return { write: false, conflict: true, hash: input.snapshot, own: input.installed };
  return { write: false, conflict: false, hash: input.snapshot, own: input.installed };
}

export function planSurface(input: {
  snippets: Map<string, boolean>;
  repoSnippetHashes: Map<string, string>;
  vaultSnippetHashes: Map<string, string>;
  snippetSnapshots: Record<string, string>;
  installedSnippets: readonly string[];
  retiredSnippets?: readonly string[];
  hotkeys: Map<string, HotkeyChord[]> | undefined;
  vaultHotkeys: Map<string, HotkeyChord[]>;
  unreadableHotkeys?: ReadonlySet<string>;
  hotkeySnapshots: Record<string, HotkeyChord[]>;
  hotkeysInvalid: boolean;
  theme: { managed: boolean; id: string };
  themeRecord?: ThemeRecord;
  themeLock?: ThemeLockEntry;
  themeReady: boolean;
  themeDirExists?: boolean;
  vaultCssTheme?: string;
  cssThemeSnapshot?: string;
  hasCssThemeSnapshot: boolean;
  appearanceInvalid: boolean;
  cssThemeInvalid?: boolean;
  snippetList: string[] | null;
  installedThemes: readonly string[];
  obsidianVersion?: string;
}): SurfacePlan {
  const items: PlanItem[] = [];
  const notices: string[] = [];
  const snippetWrites: { name: string; hash: string }[] = [];
  const installed = new Set(input.installedSnippets);
  const snippetHashes: Record<string, string> = { ...input.snippetSnapshots };

  for (const name of [...input.snippets.keys()].sort()) {
    const decision = decideSnippet({
      name,
      repoHash: input.repoSnippetHashes.get(name) ?? '',
      vaultHash: input.vaultSnippetHashes.get(name),
      snapshot: input.snippetSnapshots[name],
      installed: installed.has(name),
    });
    if (decision.conflict) {
      items.push({
        id: name,
        action: 'conflict',
        detail: input.snippetSnapshots[name] ? '片段内容两边都已修改' : '片段与仓库不同，未覆盖',
      });
      continue;
    }
    if (decision.hash) snippetHashes[name] = decision.hash;
    if (decision.own) installed.add(name);
    else installed.delete(name);
    if (!decision.write) {
      if (input.snippetSnapshots[name] && input.vaultSnippetHashes.get(name) !== input.repoSnippetHashes.get(name)) {
        notices.push(`${name} 的片段已偏离仓库，保留 Vault 中的文件。`);
      }
      continue;
    }
    snippetWrites.push({ name, hash: decision.hash ?? '' });
    items.push({
      id: name,
      action: 'snippet',
      detail: input.vaultSnippetHashes.has(name) ? '更新文件' : '写入文件',
    });
  }

  let snippetList: string[] | undefined;
  const retiredSnippets = new Set((input.retiredSnippets ?? []).filter((name) => !input.snippets.has(name)));
  if (input.snippetList && (input.snippets.size > 0 || input.installedSnippets.length > 0 || Object.keys(input.snippetSnapshots).length > 0)) {
    const managed = new Set([...input.installedSnippets, ...Object.keys(input.snippetSnapshots)]);
    const next = nextSnippetList(input.snippetList, input.snippets, [...managed], retiredSnippets);
    if (!deepEqual(input.snippetList, next)) {
      snippetList = next;
      for (const [name, enabled] of input.snippets) {
        const has = input.snippetList.includes(name);
        if (enabled && !has) items.push({ id: name, action: 'snippet-on', detail: '加入启用列表' });
        if (!enabled && has) items.push({ id: name, action: 'snippet-off', detail: '移出启用列表' });
      }
      for (const name of managed) {
        if (!input.snippets.has(name) && !retiredSnippets.has(name) && input.snippetList.includes(name)) {
          items.push({ id: name, action: 'snippet-off', detail: '已离开 Profile' });
          retiredSnippets.add(name);
        }
      }
    }
  } else if (input.snippetList === null && input.snippets.size > 0) {
    notices.push('appearance.json 的 enabledCssSnippets 无法读取，已跳过启用列表。');
  }

  const hotkeySnapshots: Record<string, HotkeyChord[]> = { ...input.hotkeySnapshots };
  const hotkeyMutations: HotkeyMutation[] = [];
  if (input.hotkeys && !input.hotkeysInvalid) {
    for (const [id, desired] of input.hotkeys) {
      if (input.unreadableHotkeys?.has(id)) {
        notices.push(`${id} 的快捷键无法读取，已跳过。`);
        continue;
      }
      const canonical = canonicalizeChords(desired);
      const snapshot = input.hotkeySnapshots[id];
      const hasLocal = input.vaultHotkeys.has(id);
      const local = input.vaultHotkeys.get(id) ?? [];
      if (!snapshot) {
        hotkeySnapshots[id] = canonical;
        if (!hasLocal || !sameChords(local, canonical)) {
          hotkeyMutations.push({ id, chords: canonical });
          items.push({ id, action: 'hotkey', detail: hasLocal ? '更新按键' : '写入按键' });
        }
        continue;
      }
      const localSame = hasLocal && sameChords(local, snapshot);
      const desiredSame = sameChords(canonical, snapshot);
      if (localSame && !desiredSame) {
        hotkeySnapshots[id] = canonical;
        hotkeyMutations.push({ id, chords: canonical });
        items.push({ id, action: 'hotkey', detail: '更新按键' });
      } else if (!localSame && desiredSame) {
        notices.push(`${id} 的快捷键已偏离文档，保留 Vault 中的按键。`);
      } else if (!localSame && !desiredSame) {
        items.push({ id, action: 'conflict', detail: '快捷键两边都已修改' });
      }
    }
    for (const id of Object.keys(input.hotkeySnapshots)) {
      if (input.hotkeys.has(id)) continue;
      const snapshot = input.hotkeySnapshots[id];
      const hasLocal = input.vaultHotkeys.has(id);
      const local = input.vaultHotkeys.get(id) ?? [];
      delete hotkeySnapshots[id];
      if (snapshot && hasLocal && sameChords(local, snapshot)) {
        hotkeyMutations.push({ id, chords: null });
        items.push({ id, action: 'forget', detail: '恢复默认快捷键' });
      } else if (snapshot) {
        notices.push(`${id} 的快捷键已偏离文档，停止管理并保留 Vault 中的按键。`);
      }
    }
  } else if (input.hotkeys && input.hotkeysInvalid) {
    notices.push('hotkeys.json 不是对象，已跳过快捷键。');
  }

  let themeFiles: string[] = [];
  let cssTheme: string | undefined;
  let cssThemeSet = input.hasCssThemeSnapshot;
  let cssThemeValue = input.cssThemeSnapshot ?? '';
  const installedThemes = new Set(input.installedThemes);
  if (input.theme.managed && input.theme.id !== '' && input.themeRecord && input.themeLock) {
    const blocked =
      input.obsidianVersion !== undefined &&
      compareVersions(input.obsidianVersion, input.themeLock.minAppVersion) < 0;
    if (blocked) {
      items.push({
        id: input.theme.id,
        action: 'blocked',
        detail: `本机 Obsidian ${input.obsidianVersion} 低于 minAppVersion ${input.themeLock.minAppVersion}`,
      });
    } else if (!input.themeReady) {
      themeFiles = [input.theme.id];
      // 只有目录原本不存在、由 CLI 新建时才记为 CLI 所有；还原已有目录不改变所有权。
      const fresh = input.themeDirExists !== true;
      if (fresh) installedThemes.add(input.theme.id);
      items.push({ id: input.theme.id, action: 'theme', detail: fresh ? '安装主题文件' : '还原主题文件' });
    }
    if (!blocked) {
      const desired = input.themeRecord.name;
      const decision = decideCssTheme({
        desired,
        local: input.vaultCssTheme,
        snapshot: input.cssThemeSnapshot,
        hasSnapshot: input.hasCssThemeSnapshot,
        appearanceInvalid: input.appearanceInvalid,
        cssThemeInvalid: input.cssThemeInvalid === true,
      });
      notices.push(...decision.notices);
      if (decision.conflict) items.push({ id: input.theme.id, action: 'conflict', detail: 'cssTheme 两边都已修改' });
      if (decision.write) {
        cssTheme = desired;
        items.push({ id: input.theme.id, action: 'css-theme', detail: desired });
      }
      if (decision.snapshot) {
        cssThemeSet = true;
        cssThemeValue = desired;
      }
    }
  } else if (input.theme.managed && input.theme.id === '') {
    const decision = decideCssTheme({
      desired: '',
      local: input.vaultCssTheme,
      snapshot: input.cssThemeSnapshot,
      hasSnapshot: input.hasCssThemeSnapshot,
      appearanceInvalid: input.appearanceInvalid,
      cssThemeInvalid: input.cssThemeInvalid === true,
    });
    notices.push(...decision.notices);
    if (decision.conflict) items.push({ id: 'cssTheme', action: 'conflict', detail: 'cssTheme 两边都已修改' });
    if (decision.write) {
      cssTheme = '';
      items.push({ id: 'cssTheme', action: 'css-theme', detail: '关闭社区主题' });
    }
    if (decision.snapshot) {
      cssThemeSet = true;
      cssThemeValue = '';
    }
  }

  return {
    items,
    notices,
    snippetWrites,
    ownedSnippets: [...installed],
    retiredSnippets: [...retiredSnippets],
    snippetHashes,
    snippetList,
    hotkeyMutations,
    hotkeySnapshots,
    themeFiles,
    cssThemeWrite: cssTheme,
    cssThemeSet,
    cssThemeValue,
    installedThemes: [...installedThemes],
  };
}

function decideCssTheme(input: {
  desired: string;
  local?: string;
  snapshot?: string;
  hasSnapshot: boolean;
  appearanceInvalid: boolean;
  cssThemeInvalid: boolean;
}): { write: boolean; conflict: boolean; snapshot: boolean; notices: string[] } {
  if (input.appearanceInvalid) {
    return { write: false, conflict: false, snapshot: false, notices: ['appearance.json 不是对象，已跳过 cssTheme。'] };
  }
  if (input.cssThemeInvalid) {
    return { write: false, conflict: false, snapshot: false, notices: ['appearance.json 的 cssTheme 不是字符串，已跳过。'] };
  }
  const local = input.local ?? '';
  if (!input.hasSnapshot) return { write: local !== input.desired, conflict: false, snapshot: true, notices: [] };
  const base = input.snapshot ?? '';
  const localSame = local === base;
  const desiredSame = input.desired === base;
  if (localSame && !desiredSame) return { write: true, conflict: false, snapshot: true, notices: [] };
  if (!localSame && desiredSame) {
    return { write: false, conflict: false, snapshot: true, notices: ['cssTheme 已偏离 Profile，保留 Vault 中的值。'] };
  }
  if (!localSame && !desiredSame) return { write: false, conflict: true, snapshot: true, notices: [] };
  return { write: false, conflict: false, snapshot: true, notices: [] };
}
