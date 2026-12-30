'use strict';

// Singularity compiles with TypeScript 7.1+ (native Go tsc), while typescript-eslint 8.x
// still requires the TypeScript 6.x JS compiler API. Bind ESLint's TS packages to TS 6.x
// side-by-side without downgrading the workspace compiler.
const TS6_LINT_PACKAGES = new Set([
  'typescript-eslint',
  '@typescript-eslint/eslint-plugin',
  '@typescript-eslint/parser',
  '@typescript-eslint/project-service',
  '@typescript-eslint/tsconfig-utils',
  '@typescript-eslint/type-utils',
  '@typescript-eslint/typescript-estree',
  '@typescript-eslint/utils',
  'svelte-eslint-parser',
  'ts-api-utils',
]);

module.exports = {
  hooks: {
    readPackage(pkg) {
      if (TS6_LINT_PACKAGES.has(pkg.name)) {
        if (pkg.peerDependencies && pkg.peerDependencies.typescript) {
          delete pkg.peerDependencies.typescript;
        }
        pkg.dependencies = pkg.dependencies || {};
        pkg.dependencies.typescript = '^6.0.3';
      }
      return pkg;
    },
  },
};
