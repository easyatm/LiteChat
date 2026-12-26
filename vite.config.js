import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(rootDir, 'web'),
  plugins: [vue()],
  publicDir: path.resolve(rootDir, 'web/public'),
  build: {
    outDir: path.resolve(rootDir, 'web/dist'),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '0.0.0.0',
    port: 8420,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8421',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:8421',
        ws: true,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 8420,
    strictPort: true,
    allowedHosts: true,
  },
});
