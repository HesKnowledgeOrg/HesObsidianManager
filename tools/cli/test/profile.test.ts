import { describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import { resolveProfile } from '../src/registry.js';
import type { ProfileFile } from '../src/types.js';

function profile(partial: Partial<ProfileFile> & Pick<ProfileFile, 'name'>): ProfileFile {
  return {
    use: {},
    exclude: [],
    ...partial,
  };
}

describe('resolveProfile', () => {
  const profiles = new Map<string, ProfileFile>([
    ['default', profile({ name: 'default', use: { alpha: { enabled: true }, beta: { enabled: true } } })],
    [
      'writing',
      profile({
        name: 'writing',
        extends: 'default',
        use: { beta: { enabled: false }, gamma: { enabled: true } },
        exclude: ['alpha'],
      }),
    ],
    ['child', profile({ name: 'child', extends: 'writing', use: { alpha: { enabled: true } } })],
    ['loop-a', profile({ name: 'loop-a', extends: 'loop-b' })],
    ['loop-b', profile({ name: 'loop-b', extends: 'loop-a' })],
  ]);

  it('子 Profile 覆盖同名插件，exclude 在覆盖之后生效', () => {
    const resolved = resolveProfile('writing', profiles);
    expect(resolved.has('alpha')).toBe(false);
    expect(resolved.get('beta')).toBe(false);
    expect(resolved.get('gamma')).toBe(true);
  });

  it('更下层可以把父级排除的插件加回来', () => {
    const resolved = resolveProfile('child', profiles);
    expect(resolved.get('alpha')).toBe(true);
    expect(resolved.get('gamma')).toBe(true);
  });

  it('继承成环时报错', () => {
    expect(() => resolveProfile('loop-a', profiles)).toThrow(AppError);
  });
});
