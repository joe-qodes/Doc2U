import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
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
