import fs from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { olderCss } from './older/css.ts';

// The same web UI once more, for Samsung TVs from 2020 and 2021 (Chromium 69 and 76): older code,
// what those browsers lack added, and styles they can read. It sits next to the normal build as
// dist/older.html, and the server gives it only to them (server/src/lib/olderTv.ts).
const forOlderTvs: Plugin = {
  name: 'netfish-older-tvs',
  transform: {
    order: 'pre',
    handler: (code, id) => (id.endsWith('/src/main.tsx') ? code.replace("import './styles.css';", "import './styles.css';\nimport '../older/older.css';") : undefined),
  },
  transformIndexHtml: () => [{ tag: 'script', injectTo: 'head-prepend', children: fs.readFileSync(new URL('./older/page.js', import.meta.url), 'utf8') }],
  generateBundle: {
    order: 'post',
    handler(_, bundle) {
      if (bundle['index.html']) bundle['index.html'].fileName = 'older.html';
    },
  },
};

export default defineConfig({
  plugins: [react(), forOlderTvs],
  css: { postcss: { plugins: [olderCss()] } },
  publicDir: 'public',
  build: {
    outDir: 'dist',
    assetsDir: 'assets/older',
    emptyOutDir: false,
    copyPublicDir: false,
    target: 'chrome69',
    cssTarget: 'chrome69',
    chunkSizeWarningLimit: 900,
  },
});
