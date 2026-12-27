import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const evalsDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    dir: evalsDir,
    include: ['**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
