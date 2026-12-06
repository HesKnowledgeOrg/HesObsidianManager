import type { ProfileFile } from './types.js';

export function profileToJson(profile: ProfileFile): Record<string, unknown> {
  const body: Record<string, unknown> = { name: profile.name };
  if (profile.extends) body.extends = profile.extends;
  body.use = profile.use;
  if (profile.exclude.length > 0) body.exclude = profile.exclude;
  if (profile.theme !== undefined) body.theme = profile.theme;
  if (profile.hotkeys !== undefined) body.hotkeys = profile.hotkeys;
  if (profile.snippets) {
    const snippets: Record<string, unknown> = { use: profile.snippets.use };
    if (profile.snippets.exclude.length > 0) snippets.exclude = profile.snippets.exclude;
    body.snippets = snippets;
  }
  return body;
}
