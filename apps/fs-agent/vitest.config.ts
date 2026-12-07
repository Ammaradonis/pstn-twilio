import { defineConfig } from 'vitest/config';

/**
 * The agent has no cross-package imports, so it needs no aliases. Tests live beside
 * the code, matching `apps/api`.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
