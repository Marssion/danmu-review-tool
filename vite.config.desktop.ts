import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'strip-external-fonts-for-desktop',
      transformIndexHtml(html) {
        return html
          .replace(/<link[^>]*fonts\.googleapis\.com[^>]*\/?>/gi, '')
          .replace(/<link[^>]*fonts\.gstatic\.com[^>]*\/?>/gi, '');
      },
    },
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    },
  },
  build: {
    outDir: 'dist-desktop',
    emptyOutDir: true,
    chunkSizeWarningLimit: 3000,
  },
});
