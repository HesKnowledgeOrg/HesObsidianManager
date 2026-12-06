import { AppError } from './errors.js';

const FILE_NAMES = new Set(['manifest.json', 'main.js', 'styles.css', 'theme.css']);
const MAX_BYTES = 32 * 1024 * 1024;

export function releaseFileUrl(repo: string, version: string, fileName: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new AppError(`仓库名无效: ${repo}`);
  }
  if (!/^[A-Za-z0-9._+-]+$/.test(version)) throw new AppError(`版本号无效: ${version}`);
  if (!FILE_NAMES.has(fileName)) throw new AppError(`不允许下载 ${fileName}`);
  return `https://github.com/${repo}/releases/download/${encodeURIComponent(version)}/${fileName}`;
}

export class DownloadError extends AppError {
  readonly status: number;

  constructor(status: number, url: string) {
    super(`下载失败 ${status} ${url}`);
    this.name = 'DownloadError';
    this.status = status;
  }
}

export async function downloadReleaseFile(
  repo: string,
  version: string,
  fileName: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<Buffer> {
  const url = releaseFileUrl(repo, version, fileName);
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
      headers: { 'user-agent': 'obsidian-manager' },
    });
    if (!response.ok) throw new DownloadError(response.status, url);
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BYTES) throw new AppError(`文件过大 ${url}`);
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_BYTES) throw new AppError(`文件过大 ${url}`);
    return body;
  } catch (error) {
    if (error instanceof AppError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new AppError(`下载失败 ${url}: ${message}`);
  }
}
