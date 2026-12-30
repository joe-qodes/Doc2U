import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-e2e/**',
      '**/build/**',
      '**/.turbo/**',
      '**/.expo/**',
      '**/android/**',
      '**/ios/**',
      '**/node_modules/**',
      '**/coverage/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'warn',
    },
  },
  {
    files: ['apps/api/src/**/*.ts'],
    rules: {
      // NestJS emitDecoratorMetadata needs runtime class references in constructor DI
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  // ADR-001 & Build Plan: Enforce NestJS modular monolith boundaries.
  // Modules must communicate via another module's exported service/public index,
  // never by reaching into another module's internal repositories, tables, or helpers.
  {
    files: ['apps/api/src/modules/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../*/*.repository',
                '../*/*.repository.*',
                '../../*/*.repository',
                '../../*/*.repository.*',
                '../*/internal/**',
                '../../*/internal/**',
                '../*/repositories/**',
                '../../*/repositories/**',
                '../*/schema*',
                '../../*/schema*',
              ],
              message:
                'Cross-module internal imports are forbidden (ADR-001). Import from the other module public service or index instead.',
            },
          ],
        },
      ],
    },
  },
);
