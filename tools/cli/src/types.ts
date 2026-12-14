export type SettingsPolicy = 'off' | 'seed' | 'managed';

export interface PluginRecord {
  id: string;
  name: string;
  source: 'community' | 'github';
  repo: string;
  settings: SettingsPolicy;
  tags: string[];
}

export interface LockFileEntry {
  version: string;
  repo: string;
  minAppVersion: string;
  desktopOnly: boolean;
  files: Record<string, { sha256: string }>;
}

export interface LockFile {
  lockVersion: 1;
  plugins: Record<string, LockFileEntry>;
}

export type HotkeyModifier = 'Alt' | 'Ctrl' | 'Meta' | 'Mod' | 'Shift';

export interface HotkeyChord {
  modifiers: HotkeyModifier[];
  key: string;
}

export interface HotkeyDocument {
  name: string;
  extends?: string;
  exclude: string[];
  commands: Record<string, HotkeyChord[]>;
}

export interface ThemeRecord {
  id: string;
  name: string;
  source: 'community' | 'github';
  repo: string;
}

export interface ThemeLockEntry {
  version: string;
  repo: string;
  name: string;
  minAppVersion: string;
  files: {
    'manifest.json': { sha256: string };
    'theme.css': { sha256: string };
  };
}

export interface ThemeLockFile {
  lockVersion: 1;
  themes: Record<string, ThemeLockEntry>;
}

export interface ProfileSnippets {
  use: Record<string, { enabled: boolean }>;
  exclude: string[];
}

export interface ProfileFile {
  name: string;
  extends?: string;
  use: Record<string, { enabled: boolean }>;
  exclude: string[];
  theme?: string;
  hotkeys?: string;
  snippets?: ProfileSnippets;
}

export interface RegistryBinding {
  id: string;
  path: string;
}

export interface VaultBinding {
  id: string;
  path: string;
  profile: string;
  registry: string;
}

export interface LocalConfig {
  registries: RegistryBinding[];
  obsidianVersion?: string;
  vaults: VaultBinding[];
}

export interface SettingsTemplate {
  keys: string[];
  values: Record<string, unknown>;
}

export interface PluginDataFile {
  exists: boolean;
  invalid: boolean;
  value: unknown;
}

export interface VaultState {
  installedByTool: string[];
  retiredPlugins?: string[];
  settings?: Record<string, Record<string, unknown>>;
  installedThemes?: string[];
  installedSnippets?: string[];
  retiredSnippets?: string[];
  hotkeys?: Record<string, HotkeyChord[]>;
  snippets?: Record<string, string>;
  cssTheme?: string;
  [key: string]: unknown;
}

export interface LocalState {
  vaults: Record<string, VaultState>;
}

export type PlanAction =
  | 'install'
  | 'restore'
  | 'ahead'
  | 'enable'
  | 'disable'
  | 'retire'
  | 'settings'
  | 'conflict'
  | 'blocked'
  | 'keep'
  | 'snippet'
  | 'snippet-on'
  | 'snippet-off'
  | 'hotkey'
  | 'forget'
  | 'theme'
  | 'css-theme';

export interface PlanItem {
  id: string;
  action: PlanAction;
  detail?: string;
  settings?: {
    next: Record<string, unknown>;
    snapshot?: Record<string, unknown>;
  };
}

export interface Plan {
  items: PlanItem[];
  notices: string[];
}

export interface VaultView {
  enabled: string[];
  dirs: Set<string>;
  hashes: Map<string, Map<string, string>>;
  versions?: Map<string, string>;
}

export type FileDownloader = (
  repo: string,
  version: string,
  fileName: string,
) => Promise<Buffer>;
