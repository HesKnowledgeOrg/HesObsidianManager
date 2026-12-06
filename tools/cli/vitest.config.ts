import os from 'node:os';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    env: {
      HES_OBSIDIAN_MANAGER_OBSIDIAN_DIR: path.join(os.tmpdir(), 'hes-obsidian-manager-no-app'),
    },
  },
});
