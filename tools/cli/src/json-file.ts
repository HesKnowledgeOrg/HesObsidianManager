import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { errorCode } from './util.js';

export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') throw new AppError(`找不到文件: ${file}`);
    throw new AppError(`无法读取 ${file}`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError(`JSON 无法解析: ${file}`);
  }
}

export async function writeBufferAtomic(file: string, data: Buffer): Promise<void> {
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmp, data);
    try {
      await fs.rename(tmp, file);
    } catch (error) {
      const code = errorCode(error);
      // Windows 上覆盖目标文件偶发 EPERM/EEXIST，退回删除后重命名。
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EEXIST')) {
        await fs.rm(file, { force: true });
        await fs.rename(tmp, file);
      } else {
        throw error;
      }
    }
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeBufferAtomic(file, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'));
}
