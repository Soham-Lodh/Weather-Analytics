import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:5188';
export default defineConfig({
  testDir: './tests',
  workers: 2,
  fullyParallel: true,
  use: { baseURL, launchOptions: { executablePath: process.env.CHROMIUM_PATH } },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 5188 --strictPort',
    url: baseURL + '/team',
    env: {
      VITE_API_BASE_URL: baseURL,
      VITE_SUPABASE_URL: 'https://fixture.supabase.co',
      VITE_SUPABASE_PUBLISHABLE_KEY: 'fixture',
    },
  },
});
