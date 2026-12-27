import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const monacoNlsZhPath = path.resolve(rootDir, 'web/src/lib/monaco-nls-zh.js');
const plantumlDir = path.resolve(rootDir, 'node_modules/@plantuml/core');
const PLANTUML_STATIC_FILES = ['viz-global.js', 'themes.js'];

// 在开发与构建时将 @plantuml/core 依赖的本地脚本暴露在 /plantuml/ 下，确保完全离线可用
function plantumlAssetsPlugin() {
  return {
    name: 'plantuml-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanUrl = (req.url || '').split('?')[0];
        const match = cleanUrl.match(/^\/plantuml\/([^/]+)$/);
        if (!match || !PLANTUML_STATIC_FILES.includes(match[1])) return next();
        const filePath = path.join(plantumlDir, match[1]);
        if (!fs.existsSync(filePath)) return next();
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(filePath).pipe(res);
      });
    },
    generateBundle() {
      for (const fileName of PLANTUML_STATIC_FILES) {
        const filePath = path.join(plantumlDir, fileName);
        if (!fs.existsSync(filePath)) continue;
        this.emitFile({
          type: 'asset',
          fileName: `plantuml/${fileName}`,
          source: fs.readFileSync(filePath),
        });
      }
    },
  };
}

// 将 Monaco Editor 的内置 NLS 模块替换为简体中文映射（同时覆盖开发态 esbuild 预构建与发布态 Rollup 打包）
function monacoNlsZhPlugin() {
  return {
    name: 'monaco-nls-zh',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !source.endsWith('nls.js')) return null;
      const normImporter = importer.replace(/\\/g, '/');
      if (!normImporter.includes('/node_modules/monaco-editor/esm/vs/')) return null;
      const resolved = path.resolve(path.dirname(importer), source).replace(/\\/g, '/');
      if (resolved.endsWith('/node_modules/monaco-editor/esm/vs/nls.js')) {
        return monacoNlsZhPath;
      }
      return null;
    },
  };
}

function monacoNlsZhEsbuildPlugin() {
  return {
    name: 'monaco-nls-zh-esbuild',
    setup(build) {
      build.onResolve({ filter: /nls\.js$/ }, (args) => {
        if (!args.importer) return null;
        const normImporter = args.importer.replace(/\\/g, '/');
        if (!normImporter.includes('/node_modules/monaco-editor/esm/vs/')) return null;
        const resolved = path.resolve(args.resolveDir || path.dirname(args.importer), args.path).replace(/\\/g, '/');
        if (resolved.endsWith('/node_modules/monaco-editor/esm/vs/nls.js')) {
          return { path: monacoNlsZhPath };
        }
        return null;
      });
    },
  };
}

export default defineConfig({
  root: path.resolve(rootDir, 'web'),
  plugins: [monacoNlsZhPlugin(), plantumlAssetsPlugin(), vue()],
  publicDir: path.resolve(rootDir, 'web/public'),
  optimizeDeps: {
    esbuildOptions: {
      plugins: [monacoNlsZhEsbuildPlugin()],
    },
  },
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
      '/mcp': {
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
