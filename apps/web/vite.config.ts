import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  envDir: '../../',
  resolve: {
    alias: {
      '@doc2u/contracts': resolve(import.meta.dirname, '../../packages/contracts/src/index.ts'),
      '@doc2u/api-client': resolve(import.meta.dirname, '../../packages/api-client/src/index.ts'),
      '@doc2u/sync-core': resolve(import.meta.dirname, '../../packages/sync-core/src/index.ts'),
    },
  },
  plugins: [
    react(),
    // Report Section 4.1: Cache ONLY the versioned app shell, NEVER API responses or tokens.
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Doc2U Hospital Telehealth',
        short_name: 'Doc2U',
        description: 'Offline-first hospital telehealth platform for Ghana',
        theme_color: '#0f766e',
        background_color: '#ffffff',
        display: 'standalone',
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/],
        runtimeCaching: [],
      },
    }),
  ],
  server: {
    port: 5173,
  },
});
