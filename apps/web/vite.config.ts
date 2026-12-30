import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';

const daemonTarget = `http://127.0.0.1:${process.env.SINGULARITY_PORT ?? '43010'}`;
const allowedDevOrigins = new Set(['http://127.0.0.1:5173', 'http://localhost:5173']);

function rewriteDevOriginHeader(proxyReq: {
  getHeader(name: string): number | string | string[] | undefined;
  setHeader(name: string, value: string): void;
}): void {
  const rawOrigin = proxyReq.getHeader('origin');
  const origin = Array.isArray(rawOrigin)
    ? rawOrigin[0]
    : typeof rawOrigin === 'string'
      ? rawOrigin
      : null;
  if (origin && allowedDevOrigins.has(origin.trim().replace(/\/+$/, ''))) {
    proxyReq.setHeader('origin', daemonTarget);
  }
}

export default defineConfig({
  resolve: {
    alias: {
      $lib: resolve('src/lib'),
    },
  },
  plugins: [tailwindcss(), svelte()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: daemonTarget,
        changeOrigin: true,
        ws: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            rewriteDevOriginHeader(proxyReq);
          });
          proxy.on('proxyReqWs', (proxyReq) => {
            rewriteDevOriginHeader(proxyReq);
          });
        },
      },
    },
  },
});
