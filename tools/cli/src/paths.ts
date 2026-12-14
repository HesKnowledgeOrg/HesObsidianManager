import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultConfigDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA ?? path.join(homedir, 'AppData', 'Roaming');
    return path.join(appData, 'hes-obsidian-manager');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'hes-obsidian-manager');
  }
  const configHome = env.XDG_CONFIG_HOME ?? path.join(homedir, '.config');
  return path.join(configHome, 'hes-obsidian-manager');
}

export function resolveConfigDir(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const fromFlag = flag?.trim();
  if (fromFlag) return path.resolve(fromFlag);
  const fromEnv = env.HES_OBSIDIAN_MANAGER_CONFIG_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return defaultConfigDir(process.platform, env);
}

export function obsidianConfigPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const appData = env.APPDATA ?? path.join(homedir, 'AppData', 'Roaming');
    return path.join(appData, 'obsidian', 'obsidian.json');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  }
  const configHome = env.XDG_CONFIG_HOME ?? path.join(homedir, '.config');
  return path.join(configHome, 'obsidian', 'obsidian.json');
}

/** 列出 Obsidian 可能使用的 obsidian.json 路径（Linux 额外覆盖 Flatpak / Snap）。 */
export function obsidianConfigPaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir: string = os.homedir(),
): string[] {
  const primary = obsidianConfigPath(platform, env, homedir);
  if (platform !== 'linux') return [primary];
  return [
    primary,
    path.join(homedir, '.var', 'app', 'md.obsidian.Obsidian', 'config', 'obsidian', 'obsidian.json'),
    path.join(homedir, 'snap', 'obsidian', 'current', '.config', 'obsidian', 'obsidian.json'),
  ];
}

function canonicalPath(value: string, platform: NodeJS.Platform): string {
  if (platform === process.platform) {
    const resolved = path.resolve(value);
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  return platform === 'win32' ? path.win32.resolve(value) : path.posix.resolve(value);
}

export function samePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = canonicalPath(left, platform);
  const b = canonicalPath(right, platform);
  return platform === 'win32' || platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
