import { defineConfig } from '@playwright/test';

const API_PORT = 3100;
const WEB_PORT = 4173;

// Runs against the production build, because the offline app shell needs the service worker.
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.e2e.ts',
  fullyParallel: true,
  workers: 4,
  timeout: 60_000,
  use: {
    baseURL: `http://localhost:${WEB_PORT}`,
    channel: process.env.E2E_BROWSER_CHANNEL,
  },
  webServer: [
    {
      command: 'node ../api/dist/main.js',
      url: `http://localhost:${API_PORT}/api/v1/health`,
      env: {
        PORT: String(API_PORT),
        ALLOW_DEV_FAKE_AUTH: 'true',
        RATE_LIMIT_PER_MINUTE: '100000',
        // Empty means in memory, even when .env has a database.
        DATABASE_URL: process.env.E2E_DATABASE_URL ?? '',
        CORS_ORIGIN: `http://localhost:${WEB_PORT}`,
      },
    },
    {
      command: `pnpm exec vite build --outDir dist-e2e && pnpm exec vite preview --outDir dist-e2e --port ${WEB_PORT} --strictPort`,
      url: `http://localhost:${WEB_PORT}`,
      env: { VITE_API_BASE_URL: `http://localhost:${API_PORT}/api/v1` },
    },
  ],
});
