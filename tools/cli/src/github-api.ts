import { AppError } from './errors.js';

const COMMUNITY_URL = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json';
const THEME_URL = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-css-themes.json';
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_PATTERN = /^[A-Za-z0-9._+-]+$/;

export interface CommunityPlugin {
  id: string;
  repo: string;
  name: string;
}

export interface CommunityTheme {
  name: string;
  repo: string;
  legacy: boolean;
}

function requestInit(url: string): RequestInit {
  const headers: Record<string, string> = {
    'user-agent': 'hom',
    accept: 'application/vnd.github+json',
  };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token && url.startsWith('https://api.github.com/')) headers.authorization = `Bearer ${token}`;
  return { redirect: 'follow', signal: AbortSignal.timeout(30_000), headers };
}

export async function fetchCommunityIndex(fetchImpl: typeof fetch = globalThis.fetch): Promise<Map<string, CommunityPlugin>> {
  const response = await fetchImpl(COMMUNITY_URL, requestInit(COMMUNITY_URL));
  if (!response.ok) throw new AppError(`无法读取官方插件列表 ${response.status}`);
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) throw new AppError('官方插件列表不是数组');
  const index = new Map<string, CommunityPlugin>();
  for (const item of body) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as { id?: unknown; repo?: unknown; name?: unknown };
    if (typeof record.id !== 'string' || typeof record.repo !== 'string') continue;
    if (!REPO_PATTERN.test(record.repo)) continue;
    index.set(record.id, {
      id: record.id,
      repo: record.repo,
      name: typeof record.name === 'string' && record.name.trim() !== '' ? record.name : record.id,
    });
  }
  return index;
}

export async function fetchCommunityThemes(fetchImpl: typeof fetch = globalThis.fetch): Promise<CommunityTheme[]> {
  const response = await fetchImpl(THEME_URL, requestInit(THEME_URL));
  if (!response.ok) throw new AppError(`无法读取官方主题列表 ${response.status}`);
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) throw new AppError('官方主题列表不是数组');
  const themes: CommunityTheme[] = [];
  for (const item of body) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const record = item as { name?: unknown; repo?: unknown; legacy?: unknown };
    if (typeof record.name !== 'string' || record.name.trim() === '' || typeof record.repo !== 'string') continue;
    if (!REPO_PATTERN.test(record.repo)) continue;
    themes.push({ name: record.name, repo: record.repo, legacy: record.legacy === true });
  }
  return themes;
}

export async function fetchLatestTag(repo: string, fetchImpl: typeof fetch = globalThis.fetch): Promise<string> {
  if (!REPO_PATTERN.test(repo)) throw new AppError(`仓库名无效: ${repo}`);
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const response = await fetchImpl(url, requestInit(url));
  if (!response.ok) {
    const hint = response.status === 403 ? '（可能触发 GitHub API 限额，可设置环境变量 GITHUB_TOKEN 后重试）' : '';
    throw new AppError(`无法读取 ${repo} 的最新 Release ${response.status}${hint}`);
  }
  const body = (await response.json()) as { tag_name?: unknown; draft?: unknown };
  if (body.draft === true) throw new AppError(`${repo} 的最新 Release 是草稿`);
  if (typeof body.tag_name !== 'string' || !TAG_PATTERN.test(body.tag_name)) {
    throw new AppError(`${repo} 的 Release 标签无法用作版本`);
  }
  return body.tag_name;
}
