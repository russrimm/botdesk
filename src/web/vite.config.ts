import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { pwaOptions } from './pwa.config.ts';

const hub = process.env['BOTDESK_HUB_URL'] ?? 'http://localhost:8787';

const proxy = {
  '/api': { target: hub },
  '/files': { target: hub },
  '/hooks': { target: hub },
  '/ws': { target: hub, ws: true },
};

export default defineConfig({
  base: '/',
  plugins: [react(), VitePWA(pwaOptions)],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 900,
  },
  server: { port: 5173, strictPort: true, proxy },
  preview: { port: 4173, proxy },
});
