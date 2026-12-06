import fs from 'node:fs/promises';
import path from 'node:path';
import { compareVersions } from './plan.js';
import { obsidianConfigPath } from './paths.js';

const APP_VERSION = /^[0-9]+(\.[0-9]+){0,3}$/;
const ASAR_NAME = /^obsidian-([0-9]+(?:\.[0-9]+){0,3})\.asar$/;

export function isAppVersion(value: string): boolean {
  return APP_VERSION.test(value);
}

export function obsidianAppDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homedir?: string,
): string {
  const override = env.HES_OBSIDIAN_MANAGER_OBSIDIAN_DIR?.trim();
  if (override) return path.resolve(override);
  return path.dirname(obsidianConfigPath(platform, env, homedir));
}

export async function detectObsidianVersion(dir: string = obsidianAppDir()): Promise<string | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return undefined;
  }
  let best: string | undefined;
  for (const name of names) {
    const version = ASAR_NAME.exec(name)?.[1];
    if (!version) continue;
    if (!best || compareVersions(version, best) > 0) best = version;
  }
  return best;
}
