import fs from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';
import { writeBufferAtomic, writeJsonAtomic } from './json-file.js';
import { profileToJson } from './profile-file.js';
import { formatErrors, layerRoot, loadSchemas, type LayerName, type LoadedRegistry } from './registry.js';
import type { ProfileFile } from './types.js';

const SNIPPET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function snippetNameFromRef(ref: string): { name: string; sourcePath?: string } {
  const text = ref.trim();
  const asPath = text.toLowerCase().endsWith('.css') || text.includes('/') || text.includes('\\');
  if (!asPath) {
    if (!SNIPPET_NAME.test(text)) throw new AppError(`片段名无效: ${text}`);
    return { name: text };
  }
  const name = path.basename(text).replace(/\.css$/i, '');
  if (!SNIPPET_NAME.test(name)) throw new AppError(`片段名无效: ${name}`);
  return { name, sourcePath: path.resolve(text) };
}

async function readSource(file: string, missing: string): Promise<Buffer> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new AppError(`片段路径不是文件: ${file}`);
    return await fs.readFile(file);
  } catch (error) {
    if (error instanceof AppError) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') throw new AppError(missing);
    throw new AppError(`无法读取 ${file}`);
  }
}

export async function addSnippet(input: {
  registry: LoadedRegistry;
  ref: string;
  profileName: string;
  enabled: boolean;
  vaultFile?: string;
  log: (line: string) => void;
}): Promise<number> {
  const parsed = snippetNameFromRef(input.ref);
  if (parsed.sourcePath && input.vaultFile) throw new AppError('不能同时指定 CSS 文件和 --vault');
  const profile = input.registry.profiles.get(input.profileName);
  if (!profile) throw new AppError(`Profile 不存在: ${input.profileName}`);
  const profileLayer = input.registry.layers.profiles.get(profile.name);
  if (!profileLayer) throw new AppError(`Profile 不存在: ${profile.name}`);
  const sourceFile = parsed.sourcePath ?? input.vaultFile;
  const source = sourceFile
    ? await readSource(
        sourceFile,
        input.vaultFile ? `Vault 里没有片段 ${parsed.name}` : `找不到文件: ${sourceFile}`,
      )
    : undefined;

  const snippetLayer = input.registry.layers.snippets.get(parsed.name);
  const writeLayer: LayerName = !snippetLayer || snippetLayer !== profileLayer ? profileLayer : snippetLayer;
  if (snippetLayer && snippetLayer !== profileLayer && !sourceFile) {
    throw new AppError(`片段 ${parsed.name} 在另一层。请传入 CSS 文件，或使用 --vault`);
  }
  const file = path.join(layerRoot(input.registry, writeLayer), 'snippets', `${parsed.name}.css`);
  let existing: Buffer | undefined;
  try {
    existing = await fs.readFile(file);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT') throw new AppError(`无法读取 ${file}`);
  }
  if (existing && source && !existing.equals(source)) {
    throw new AppError(`snippets/${parsed.name}.css 已存在且内容不同，未覆盖`);
  }

  const snippets = profile.snippets ?? { use: {}, exclude: [] };
  const already = snippets.use[parsed.name]?.enabled === input.enabled && !snippets.exclude.includes(parsed.name);
  const next: ProfileFile | undefined = already
    ? undefined
    : {
        ...profile,
        snippets: {
          use: { ...snippets.use, [parsed.name]: { enabled: input.enabled } },
          exclude: snippets.exclude.filter((name) => name !== parsed.name),
        },
      };
  const schemas = next ? await loadSchemas(input.registry.root) : undefined;
  const body = next ? profileToJson(next) : undefined;
  if (next && body && schemas && !schemas.profile(body)) {
    throw new AppError(`Profile ${profile.name} ${formatErrors(schemas.profile.errors)}`);
  }

  if (!existing) {
    await writeBufferAtomic(file, source ?? Buffer.alloc(0));
    input.registry.snippets.add(parsed.name);
    input.registry.layers.snippets.set(parsed.name, writeLayer);
    input.log(source ? `${parsed.name}  写入片段` : `${parsed.name}  创建片段`);
  } else if (source) {
    input.log(`${parsed.name}  片段没有变化`);
  }
  if (!next || !body) {
    input.log(`${parsed.name}  已在 ${profile.name}`);
    return 0;
  }
  await writeJsonAtomic(path.join(layerRoot(input.registry, profileLayer), 'profiles', `${profile.name}.json`), body);
  input.registry.profiles.set(profile.name, next);
  input.log(`${parsed.name}  加入 ${profile.name}`);
  return 0;
}
