import fs from 'node:fs/promises';
import path from 'node:path';
import AjvModule, { type AnySchema, type ErrorObject, type Options, type ValidateFunction } from 'ajv';
import { AppError } from './errors.js';
import { readJson } from './json-file.js';
import type {
  HotkeyChord,
  HotkeyDocument,
  LockFile,
  PluginRecord,
  ProfileFile,
  SettingsPolicy,
  SettingsTemplate,
  ThemeLockFile,
  ThemeRecord,
} from './types.js';

export type LayerName = 'public' | 'overlay';

export interface LayerMap {
  plugins: Map<string, LayerName>;
  profiles: Map<string, LayerName>;
  snippets: Map<string, LayerName>;
  hotkeys: Map<string, LayerName>;
  themes: Map<string, LayerName>;
  settings: Map<string, LayerName>;
}

export interface LoadedRegistry {
  root: string;
  overlay?: string;
  layers: LayerMap;
  layerLocks: { public: LockFile; overlay: LockFile };
  layerThemeLocks: { public: ThemeLockFile; overlay: ThemeLockFile };
  plugins: Map<string, PluginRecord>;
  lock: LockFile;
  profiles: Map<string, ProfileFile>;
  settings: Map<string, SettingsTemplate>;
  themes: Map<string, ThemeRecord>;
  themeLock: ThemeLockFile;
  hotkeys: Map<string, HotkeyDocument>;
  snippets: Set<string>;
}

export interface SchemaSet {
  plugin: ValidateFunction;
  profile: ValidateFunction;
  lock: ValidateFunction;
  settings: ValidateFunction;
  hotkey: ValidateFunction;
  theme: ValidateFunction;
  themeLock: ValidateFunction;
}

const ID_PATTERN = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;
const SNIPPET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const COMMAND_ID = /^[^\s/\\]+$/;

export function formatErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors?.length) return '校验失败';
  return errors.map((error) => `${error.instancePath || '/'} ${error.message ?? ''}`.trim()).join('; ');
}

function createAjv(options: Options): InstanceType<typeof AjvModule.default> {
  const ctor = (
    typeof AjvModule === 'function' ? AjvModule : AjvModule.default
  ) as new (opts?: Options) => InstanceType<typeof AjvModule.default>;
  return new ctor(options);
}

export async function loadSchemas(root: string): Promise<SchemaSet> {
  const ajv = createAjv({ allErrors: true, strict: false });
  const read = async (rel: string) => readJson(path.join(root, rel)) as Promise<AnySchema>;
  const plugin = await read('schemas/plugin.schema.json');
  const profile = await read('schemas/profile.schema.json');
  const lock = await read('schemas/lock.schema.json');
  const settings = await read('schemas/settings.schema.json');
  const hotkey = await read('schemas/hotkey.schema.json');
  const theme = await read('schemas/theme.schema.json');
  const themeLock = await read('schemas/theme-lock.schema.json');
  return {
    plugin: ajv.compile(plugin),
    profile: ajv.compile(profile),
    lock: ajv.compile(lock),
    settings: ajv.compile(settings),
    hotkey: ajv.compile(hotkey),
    theme: ajv.compile(theme),
    themeLock: ajv.compile(themeLock),
  };
}

function asPlugin(value: unknown, file: string, validate: ValidateFunction): PluginRecord {
  if (!validate(value)) throw new AppError(`${file} ${formatErrors(validate.errors)}`);
  const raw = value as {
    id: string;
    name: string;
    source: 'community' | 'github';
    repo: string;
    settings?: SettingsPolicy;
    tags?: string[];
  };
  return {
    id: raw.id,
    name: raw.name,
    source: raw.source,
    repo: raw.repo,
    settings: raw.settings ?? 'off',
    tags: raw.tags ?? [],
  };
}

function asProfile(value: unknown, file: string, validate: ValidateFunction): ProfileFile {
  if (!validate(value)) throw new AppError(`${file} ${formatErrors(validate.errors)}`);
  const raw = value as {
    name: string;
    extends?: string;
    use?: Record<string, { enabled: boolean }>;
    exclude?: string[];
    theme?: string;
    hotkeys?: string;
    snippets?: { use?: Record<string, { enabled: boolean }>; exclude?: string[] };
  };
  const profile: ProfileFile = {
    name: raw.name,
    extends: raw.extends,
    use: raw.use ?? {},
    exclude: raw.exclude ?? [],
  };
  if (raw.theme !== undefined) profile.theme = raw.theme;
  if (raw.hotkeys !== undefined) profile.hotkeys = raw.hotkeys;
  if (raw.snippets) {
    profile.snippets = { use: raw.snippets.use ?? {}, exclude: raw.snippets.exclude ?? [] };
  }
  return profile;
}

function asLock(value: unknown, file: string, validate: ValidateFunction): LockFile {
  if (!validate(value)) throw new AppError(`${file} ${formatErrors(validate.errors)}`);
  return value as LockFile;
}

async function readDirJson(dir: string): Promise<string[]> {
  try {
    const names = await fs.readdir(dir);
    return names.filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return [];
    throw new AppError(`无法读取目录 ${dir}`);
  }
}

function walkProfile(name: string, profiles: Map<string, ProfileFile>, stack: string[], label: string): ProfileFile {
  if (stack.includes(name)) throw new AppError(`${label}成环: ${[...stack, name].join(' -> ')}`);
  const profile = profiles.get(name);
  if (!profile) throw new AppError(`Profile 不存在: ${name}`);
  return profile;
}

export function resolveProfile(name: string, profiles: Map<string, ProfileFile>, stack: string[] = []): Map<string, boolean> {
  const profile = walkProfile(name, profiles, stack, 'Profile 继承');
  const resolved = profile.extends
    ? new Map(resolveProfile(profile.extends, profiles, [...stack, name]))
    : new Map<string, boolean>();
  for (const [id, spec] of Object.entries(profile.use)) {
    if (!ID_PATTERN.test(id)) throw new AppError(`Profile ${profile.name} 含有无效插件 id: ${id}`);
    resolved.set(id, spec.enabled);
  }
  for (const id of profile.exclude) resolved.delete(id);
  return resolved;
}

export function resolveSnippets(name: string, profiles: Map<string, ProfileFile>, stack: string[] = []): Map<string, boolean> {
  const profile = walkProfile(name, profiles, stack, 'Profile 继承');
  const resolved = profile.extends
    ? new Map(resolveSnippets(profile.extends, profiles, [...stack, name]))
    : new Map<string, boolean>();
  if (!profile.snippets) return resolved;
  for (const [id, spec] of Object.entries(profile.snippets.use)) {
    if (!SNIPPET_NAME.test(id)) throw new AppError(`Profile ${profile.name} 含有无效片段名: ${id}`);
    resolved.set(id, spec.enabled);
  }
  for (const id of profile.snippets.exclude) resolved.delete(id);
  return resolved;
}

export function resolveThemeChoice(
  name: string,
  profiles: Map<string, ProfileFile>,
  stack: string[] = [],
): { managed: boolean; id: string } {
  const profile = walkProfile(name, profiles, stack, 'Profile 继承');
  if (profile.theme !== undefined) return { managed: true, id: profile.theme };
  if (profile.extends) return resolveThemeChoice(profile.extends, profiles, [...stack, name]);
  return { managed: false, id: '' };
}

export function resolveHotkeyName(
  name: string,
  profiles: Map<string, ProfileFile>,
  stack: string[] = [],
): string | undefined {
  const profile = walkProfile(name, profiles, stack, 'Profile 继承');
  if (profile.hotkeys !== undefined) return profile.hotkeys;
  if (profile.extends) return resolveHotkeyName(profile.extends, profiles, [...stack, name]);
  return undefined;
}

export function resolveHotkeys(
  name: string,
  docs: Map<string, HotkeyDocument>,
  stack: string[] = [],
): Map<string, HotkeyChord[]> {
  if (stack.includes(name)) throw new AppError(`快捷键文档继承成环: ${[...stack, name].join(' -> ')}`);
  const doc = docs.get(name);
  if (!doc) throw new AppError(`快捷键文档不存在: ${name}`);
  const resolved = doc.extends ? new Map(resolveHotkeys(doc.extends, docs, [...stack, name])) : new Map<string, HotkeyChord[]>();
  for (const [id, chords] of Object.entries(doc.commands)) {
    if (!COMMAND_ID.test(id)) throw new AppError(`快捷键文档 ${doc.name} 含有无效命令: ${id}`);
    resolved.set(id, chords);
  }
  for (const id of doc.exclude) resolved.delete(id);
  return resolved;
}

export const PRIVATE_CHECKOUT = 'HesObsidianProfiles';

export function layerRoot(registry: LoadedRegistry, layer: LayerName): string {
  if (layer === 'public') return registry.root;
  if (!registry.overlay) throw new AppError(`没有私有检出 ${PRIVATE_CHECKOUT}`);
  return registry.overlay;
}

export async function privateCheckout(root: string): Promise<string | undefined> {
  const dir = path.join(root, PRIVATE_CHECKOUT);
  try {
    const stat = await fs.stat(dir);
    return stat.isDirectory() ? dir : undefined;
  } catch {
    return undefined;
  }
}

export async function assertRegistry(root: string): Promise<void> {
  const required = ['registry/plugins.lock.json', 'schemas/plugin.schema.json'];
  for (const rel of required) {
    try {
      await fs.access(path.join(root, rel));
    } catch {
      throw new AppError(`不是有效的 Registry: ${root} 缺少 ${rel}`);
    }
  }
}

export async function findRegistryRoot(start: string): Promise<string | undefined> {
  let current = path.resolve(start);
  for (;;) {
    try {
      await assertRegistry(current);
      return current;
    } catch (error) {
      if (!(error instanceof AppError) || !error.message.startsWith('不是有效的 Registry')) throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

interface LayerFiles {
  plugins: Map<string, PluginRecord>;
  lock: LockFile;
  profiles: Map<string, ProfileFile>;
  themes: Map<string, ThemeRecord>;
  themeLock: ThemeLockFile;
  hotkeys: Map<string, HotkeyDocument>;
  snippets: Set<string>;
}

function emptyLock(): LockFile {
  return { lockVersion: 1, plugins: {} };
}

function emptyThemeLock(): ThemeLockFile {
  return { lockVersion: 1, themes: {} };
}

function layerText(layer: LayerName): string {
  return layer === 'public' ? '公开仓库' : '私有检出';
}

async function readLock(root: string, schemas: SchemaSet, required: boolean, label: string): Promise<LockFile> {
  const lockFile = path.join(root, 'registry', 'plugins.lock.json');
  try {
    await fs.access(lockFile);
  } catch {
    if (required) throw new AppError(`${label}缺少 registry/plugins.lock.json`);
    return emptyLock();
  }
  const lock = asLock(await readJson(lockFile), `${label}registry/plugins.lock.json`, schemas.lock);
  if (lock.lockVersion !== 1) throw new AppError(`${label}registry/plugins.lock.json 的 lockVersion 必须为 1`);
  return lock;
}

async function readThemeLock(root: string, schemas: SchemaSet, label: string): Promise<ThemeLockFile> {
  const themeLockPath = path.join(root, 'registry', 'themes.lock.json');
  try {
    await fs.access(themeLockPath);
    const raw = await readJson(themeLockPath);
    if (!schemas.themeLock(raw)) throw new AppError(`${label}registry/themes.lock.json ${formatErrors(schemas.themeLock.errors)}`);
    return raw as ThemeLockFile;
  } catch (error) {
    if (error instanceof AppError) throw error;
    return emptyThemeLock();
  }
}

async function loadLayer(root: string, schemas: SchemaSet, label: string, lockRequired: boolean): Promise<LayerFiles> {
  const prefix = label === '' ? '' : `${label} `;
  const rel = (file: string) => `${prefix}${path.relative(root, file)}`;
  const plugins = new Map<string, PluginRecord>();
  for (const fileName of await readDirJson(path.join(root, 'registry', 'plugins'))) {
    const file = path.join(root, 'registry', 'plugins', fileName);
    const plugin = asPlugin(await readJson(file), rel(file), schemas.plugin);
    const stem = fileName.slice(0, -'.json'.length);
    if (plugin.id !== stem) throw new AppError(`${rel(file)} 的 id 是 ${plugin.id}`);
    if (!ID_PATTERN.test(plugin.id)) throw new AppError(`插件 id 无效: ${plugin.id}`);
    plugins.set(plugin.id, plugin);
  }
  const profiles = new Map<string, ProfileFile>();
  for (const fileName of await readDirJson(path.join(root, 'profiles'))) {
    const file = path.join(root, 'profiles', fileName);
    const profile = asProfile(await readJson(file), rel(file), schemas.profile);
    const stem = fileName.slice(0, -'.json'.length);
    if (profile.name !== stem) throw new AppError(`${rel(file)} 的 name 是 ${profile.name}`);
    if (profiles.has(profile.name)) throw new AppError(`Profile 重复: ${profile.name}`);
    profiles.set(profile.name, profile);
  }
  const themes = new Map<string, ThemeRecord>();
  for (const fileName of await readDirJson(path.join(root, 'registry', 'themes'))) {
    const file = path.join(root, 'registry', 'themes', fileName);
    const raw = await readJson(file);
    if (!schemas.theme(raw)) throw new AppError(`${rel(file)} ${formatErrors(schemas.theme.errors)}`);
    const theme = raw as ThemeRecord;
    const stem = fileName.slice(0, -'.json'.length);
    if (theme.id !== stem) throw new AppError(`${rel(file)} 的 id 是 ${theme.id}`);
    assertThemeName(theme.name);
    themes.set(theme.id, theme);
  }
  const hotkeys = new Map<string, HotkeyDocument>();
  for (const fileName of await readDirJson(path.join(root, 'hotkeys'))) {
    const file = path.join(root, 'hotkeys', fileName);
    const raw = await readJson(file);
    if (!schemas.hotkey(raw)) throw new AppError(`${rel(file)} ${formatErrors(schemas.hotkey.errors)}`);
    const body = raw as { extends?: string; exclude?: string[]; commands?: HotkeyDocument['commands'] };
    const stem = fileName.slice(0, -'.json'.length);
    const doc: HotkeyDocument = {
      name: stem,
      extends: body.extends,
      exclude: body.exclude ?? [],
      commands: body.commands ?? {},
    };
    for (const id of Object.keys(doc.commands)) {
      if (!COMMAND_ID.test(id)) throw new AppError(`快捷键文档 ${stem} 含有无效命令: ${id}`);
    }
    hotkeys.set(stem, doc);
  }
  const snippets = new Set<string>();
  const snippetDir = path.join(root, 'snippets');
  try {
    for (const fileName of await fs.readdir(snippetDir)) {
      if (!fileName.endsWith('.css')) continue;
      const stem = fileName.slice(0, -'.css'.length);
      if (!SNIPPET_NAME.test(stem)) throw new AppError(`片段文件名无效: ${fileName}`);
      snippets.add(stem);
    }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT') {
      if (error instanceof AppError) throw error;
      throw new AppError(`无法读取目录 ${snippetDir}`);
    }
  }
  return {
    plugins,
    lock: await readLock(root, schemas, lockRequired, prefix),
    profiles,
    themes,
    themeLock: await readThemeLock(root, schemas, prefix),
    hotkeys,
    snippets,
  };
}

async function loadSettingsFiles(
  root: string,
  plugins: Map<string, PluginRecord>,
  schemas: SchemaSet,
  label: string,
): Promise<Map<string, SettingsTemplate>> {
  const settings = new Map<string, SettingsTemplate>();
  const prefix = label === '' ? '' : `${label} `;
  for (const fileName of await readDirJson(path.join(root, 'settings', 'plugins'))) {
    const file = path.join(root, 'settings', 'plugins', fileName);
    const raw = await readJson(file);
    if (!schemas.settings(raw)) throw new AppError(`${prefix}settings/plugins/${fileName} ${formatErrors(schemas.settings.errors)}`);
    const id = fileName.slice(0, -'.json'.length);
    const plugin = plugins.get(id);
    if (!plugin) throw new AppError(`${prefix}settings/plugins/${fileName} 没有对应的插件清单`);
    if (plugin.settings === 'off') throw new AppError(`${plugin.id} 的 settings 为 off，不应存在配置模板`);
    const body = raw as SettingsTemplate;
    settings.set(id, { keys: body.keys, values: body.values });
  }
  return settings;
}

function takeLayer<T>(
  base: Map<string, T>,
  extra: Map<string, T>,
  replace: boolean,
  noun: string,
): { values: Map<string, T>; layers: Map<string, LayerName> } {
  const values = new Map(base);
  const layers = new Map<string, LayerName>();
  for (const key of base.keys()) layers.set(key, 'public');
  for (const [key, value] of extra) {
    if (!replace && values.has(key)) throw new AppError(`${noun} ${key} 同时出现在公开仓库和私有检出`);
    values.set(key, value);
    layers.set(key, 'overlay');
  }
  return { values, layers };
}

export async function loadRegistry(root: string): Promise<LoadedRegistry> {
  await assertRegistry(root);
  const overlay = await privateCheckout(root);
  const schemas = await loadSchemas(root);
  const pub = await loadLayer(root, schemas, '', true);
  const over = overlay ? await loadLayer(overlay, schemas, '私有检出', false) : undefined;
  const pluginMerge = takeLayer(pub.plugins, over?.plugins ?? new Map(), false, '插件');
  const plugins = pluginMerge.values;
  for (const id of Object.keys(over?.lock.plugins ?? {})) {
    if (pub.lock.plugins[id]) throw new AppError(`插件 ${id} 的锁同时出现在公开仓库和私有检出`);
  }
  const lock: LockFile = { lockVersion: 1, plugins: { ...pub.lock.plugins, ...(over?.lock.plugins ?? {}) } };
  for (const id of Object.keys(lock.plugins)) {
    const catalog = pluginMerge.layers.get(id);
    if (!catalog) continue;
    const lockLayer: LayerName = over?.lock.plugins[id] ? 'overlay' : 'public';
    if (catalog !== lockLayer) {
      throw new AppError(`插件 ${id} 的清单在${layerText(catalog)}，锁在${layerText(lockLayer)}`);
    }
  }
  const profileMerge = takeLayer(pub.profiles, over?.profiles ?? new Map(), true, 'Profile');
  const themeMerge = takeLayer(pub.themes, over?.themes ?? new Map(), false, '主题');
  for (const id of Object.keys(over?.themeLock.themes ?? {})) {
    if (pub.themeLock.themes[id]) throw new AppError(`主题 ${id} 的锁同时出现在公开仓库和私有检出`);
  }
  const themeLock: ThemeLockFile = { lockVersion: 1, themes: { ...pub.themeLock.themes, ...(over?.themeLock.themes ?? {}) } };
  for (const id of Object.keys(themeLock.themes)) {
    const catalog = themeMerge.layers.get(id);
    if (!catalog) continue;
    const lockLayer: LayerName = over?.themeLock.themes[id] ? 'overlay' : 'public';
    if (catalog !== lockLayer) throw new AppError(`主题 ${id} 的清单在${layerText(catalog)}，锁在${layerText(lockLayer)}`);
  }
  const hotkeyMerge = takeLayer(pub.hotkeys, over?.hotkeys ?? new Map(), true, '快捷键文档');
  const snippets = new Set(pub.snippets);
  const snippetLayers = new Map<string, LayerName>();
  for (const name of pub.snippets) snippetLayers.set(name, 'public');
  for (const name of over?.snippets ?? []) {
    snippets.add(name);
    snippetLayers.set(name, 'overlay');
  }
  const publicSettings = await loadSettingsFiles(root, pub.plugins, schemas, '');
  const overlaySettings = overlay ? await loadSettingsFiles(overlay, plugins, schemas, '私有检出') : new Map<string, SettingsTemplate>();
  const settingMerge = takeLayer(publicSettings, overlaySettings, true, '配置模板');
  for (const plugin of plugins.values()) {
    if (plugin.settings === 'off') continue;
    if (!settingMerge.values.has(plugin.id)) {
      throw new AppError(`${plugin.id} 的 settings 为 ${plugin.settings}，缺少 settings/plugins/${plugin.id}.json`);
    }
  }
  return {
    root,
    overlay,
    layers: {
      plugins: pluginMerge.layers,
      profiles: profileMerge.layers,
      snippets: snippetLayers,
      hotkeys: hotkeyMerge.layers,
      themes: themeMerge.layers,
      settings: settingMerge.layers,
    },
    layerLocks: { public: pub.lock, overlay: over?.lock ?? emptyLock() },
    layerThemeLocks: { public: pub.themeLock, overlay: over?.themeLock ?? emptyThemeLock() },
    plugins,
    lock,
    profiles: profileMerge.values,
    settings: settingMerge.values,
    themes: themeMerge.values,
    themeLock,
    hotkeys: hotkeyMerge.values,
    snippets,
  };
}

export function assertThemeName(name: string): void {
  if (name.trim() === '' || name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new AppError(`主题名称无效: ${name}`);
  }
}
