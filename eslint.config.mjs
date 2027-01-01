import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import svelteParser from 'svelte-eslint-parser';
import tseslint from 'typescript-eslint';

const svelteCompilerConfig = {
  compilerOptions: {
    runes: true,
  },
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      '**/build/**',
      '.cache/**',
      'coverage/**',
      '.agents/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs['flat/recommended'],
  eslintConfigPrettier,
  ...svelte.configs['flat/prettier'],
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
      'no-console': 'off',
    },
  },
  {
    ignores: ['apps/web/src/**'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['apps/web/src/**/*.{ts,mts,js,mjs,svelte}'],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ['apps/web/*.{ts,js,mjs}', 'apps/web/**/*.test.ts'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parser: svelteParser,
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.svelte'],
        svelteConfig: svelteCompilerConfig,
      },
    },
    rules: {
      'svelte/require-each-key': 'error',
      'svelte/valid-compile': 'error',
      'svelte/no-at-html-tags': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ExportNamedDeclaration[declaration.kind="let"]',
          message: "Svelte 4 'export let' is forbidden; use $props() rune.",
        },
        {
          selector: 'LabeledStatement[label.name="$"]',
          message: "Svelte 4 '$:' reactive statements are forbidden; use $derived() or $effect().",
        },
        {
          selector: 'ImportSpecifier[imported.name="createEventDispatcher"]',
          message: 'Svelte 4 createEventDispatcher is forbidden; use callback props.',
        },
        {
          selector: 'SvelteElement[name.name="slot"]',
          message: 'Svelte 4 <slot> is forbidden; use {@render} snippets.',
        },
      ],
    },
  },
);
