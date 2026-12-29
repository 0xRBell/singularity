import fs from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

const configDir = dirname(fileURLToPath(import.meta.url));

function copyOfflineHtmlPlugin() {
  const sourcePath = resolve(configDir, 'src/main/offline.html');
  const destPath = resolve(configDir, 'out/main/offline.html');

  return {
    name: 'singularity-copy-offline-html',
    closeBundle() {
      fs.mkdirSync(dirname(destPath), { recursive: true });
      fs.copyFileSync(sourcePath, destPath);
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copyOfflineHtmlPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
});
