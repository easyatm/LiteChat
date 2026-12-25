import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

function loadDevHttpsConfig() {
  const certPath = process.env.VITE_SSL_CERT || 'E:\\备忘信息\\ssl证书文件\\server.crt';
  const keyPath = process.env.VITE_SSL_KEY || 'E:\\备忘信息\\ssl证书文件\\server.key';
  try {
    if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
      return {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath),
      };
    }
  } catch (err) {
    console.warn(`读取开发 HTTPS 证书失败，将回退 HTTP：${err.message}`);
  }
  return undefined;
}

const httpsConfig = loadDevHttpsConfig();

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
    port: 8421,
    strictPort: true,
    https: httpsConfig,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8420',
        changeOrigin: false,
      },
      '/ws': {
        target: 'ws://127.0.0.1:8420',
        ws: true,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 8421,
    strictPort: true,
    https: httpsConfig,
  },
});
