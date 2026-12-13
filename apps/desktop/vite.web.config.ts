import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  root: resolve('src/renderer'),
  resolve: {
    alias: {
      $lib: resolve('src/renderer/src/lib'),
    },
  },
  plugins: [tailwindcss(), svelte()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
  },
});
