// Flat ESLint config (ESLint 9). One workspace-wide config; per-package overrides below.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactPlugin from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import importPlugin from 'eslint-plugin-import';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/.venv/**',
      '**/.cache/**',
      'workers/email-finder/reports/**',
      'Google-search-engine-configuration-files/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/.vite/**',
      'apps/web/dist/**',
      'apps/api/dist/**',
      'packages/shared/dist/**',
      'packages/shared/src/**/*.js',
      'packages/shared/src/**/*.js.map',
      '**/*.d.ts',
      'tmp/**',
      'temp/**',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
    plugins: {
      import: importPlugin,
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      // NestJS DI relies on `Reflect.getMetadata('design:paramtypes', ...)` for
      // constructor injection. Marking class imports as type-only erases them from
      // emitted JS, so the metadata becomes `Object` and Nest can't resolve.
      '@typescript-eslint/consistent-type-imports': 'off',
      'no-console': ['warn', { allow: ['warn', 'error', 'info'] }],
      'import/order': [
        'warn',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],
    },
  },

  // React rules only for the web app
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    plugins: { react: reactPlugin, 'react-hooks': reactHooks },
    settings: { react: { version: 'detect' } },
    rules: {
      ...reactPlugin.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',
    },
  },

  // Test files get a slightly looser ruleset
  {
    files: ['**/*.{test,spec}.{ts,tsx}', '**/test/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-console': 'off',
    },
  },

  {
    files: [
      'apps/api/webpack.config.js',
      'apps/api/webpack.signalwire.config.js',
      'apps/web/*.config.js',
    ],
    languageOptions: {
      globals: globals.node,
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },

  // The reference browser-extension engine runs in Chrome's background context.
  {
    files: ['background.js'],
    languageOptions: {
      globals: { ...globals.browser, chrome: 'readonly' },
    },
  },

  // The voice app's service worker runs in the ServiceWorkerGlobalScope.
  {
    files: ['apps/web/public/*sw.js', 'apps/web/public/voice-sw.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: { ...globals.serviceworker, ...globals.browser },
    },
  },

  // Ad-hoc Node.js helper scripts (CommonJS or plain Node ESM)
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    // Node helper scripts that are CommonJS on purpose: `require`, `module`,
    // `process` and `__dirname` are the language here. `infra/jobs` runs on the
    // FreeSWITCH host, which has no build step and loads these files directly —
    // without this override `pnpm lint` failed on them and the deploy job never
    // ran (CI runs lint before it deploys).
    files: ['scripts/**/*.{js,cjs}', 'workers/**/*.cjs', 'infra/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
      'no-console': 'off',
    },
  },

  {
    files: ['apps/api/prisma/**/*.ts', 'apps/*/scripts/**/*.ts', 'scripts/**/*.ts'],
    rules: {
      'no-console': 'off',
    },
  },

  // Disable stylistic rules that conflict with Prettier
  prettier,
];
