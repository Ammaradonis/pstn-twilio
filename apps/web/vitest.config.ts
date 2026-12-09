import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { mergeConfig, defineConfig as defineViteConfig } from 'vite';
import { defineConfig } from 'vitest/config';

export default mergeConfig(
  defineViteConfig({
    plugins: [react()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
        '@pstn-twilio/shared': resolve(__dirname, '../../packages/shared/src/index.ts'),
      },
    },
  }),
  defineConfig({
    test: {
      globals: true,
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      // The Dial pages mount the whole shared workspace, which takes a second or two
      // per test in jsdom and more than five on a loaded machine or a shared CI
      // runner. The default 5 s timeout turned a green suite red at random; assertion
      // failures still fail, they just are not racing the clock any more.
      testTimeout: 30_000,
      hookTimeout: 30_000,
    },
  }),
);
