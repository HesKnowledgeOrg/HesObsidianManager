import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AppError } from './errors.js';

const execFileAsync = promisify(execFile);

function gitFailure(label: string, action: string, target: string, error: unknown): AppError {
  const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '') : '';
  const message = error instanceof Error ? error.message : String(error);
  return new AppError(`${label} ${action} 失败: ${target}\n${stderr || message}`.trim());
}

export async function pullRegistry(registry: string, label = 'Registry'): Promise<void> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['pull', '--ff-only'], {
      cwd: registry,
      windowsHide: true,
    });
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  } catch (error) {
    throw gitFailure(label, 'git pull --ff-only', registry, error);
  }
}

export async function hasGitDir(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

export async function isGitSubmodule(repoRoot: string, submodulePath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--stage', '--', submodulePath], {
      cwd: repoRoot,
      windowsHide: true,
    });
    return stdout.trimStart().startsWith('160000 ');
  } catch {
    return false;
  }
}

export async function updateSubmodule(repoRoot: string, submodulePath: string, label = '子模块'): Promise<void> {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['submodule', 'update', '--init', '--', submodulePath], {
      cwd: repoRoot,
      windowsHide: true,
    });
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  } catch (error) {
    throw gitFailure(label, 'git submodule update --init', path.join(repoRoot, submodulePath), error);
  }
}
