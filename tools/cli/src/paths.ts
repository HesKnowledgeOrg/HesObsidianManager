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

export function samePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
