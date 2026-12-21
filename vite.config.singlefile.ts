import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const OFFLINE_FILENAME = '弹幕审核-离线版.html';

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'strip-external-fonts-for-offline',
      transformIndexHtml(html) {
        // Strip Google Fonts external links so the offline single HTML opens instantly without internet access
        return html
          .replace(/<link[^>]*fonts\.googleapis\.com[^>]*\/?>/gi, '')
          .replace(/<link[^>]*fonts\.gstatic\.com[^>]*\/?>/gi, '');
      },
    },
    viteSingleFile({
      removeViteModuleLoader: true,
    }),
    {
      name: 'emit-named-offline-html',
      closeBundle(error?: Error) {
        if (error) return;
        const outDir = path.resolve(import.meta.dirname, 'dist-singlefile');
        const indexPath = path.join(outDir, 'index.html');
        const namedPath = path.join(outDir, OFFLINE_FILENAME);
        if (fs.existsSync(indexPath)) {
          fs.copyFileSync(indexPath, namedPath);
        }
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  build: {
    outDir: 'dist-singlefile',
    emptyOutDir: true,
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 5000,
  },
});
