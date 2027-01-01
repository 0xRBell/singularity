import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const archDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    dir: archDir,
    include: ['**/*.test.ts'],
    environment: 'node',
    testTimeout: 15_000,
  },
});
