import { defineConfig } from '@playwright/test';

// Serves the built app (npm run build:web first). The API and Supabase are faked inside the specs; nothing leaves the machine.
export default defineConfig({
  testDir: 'test/web',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  reporter: 'list',
  use: { baseURL: 'http://localhost:4173', channel: process.env.PW_CHANNEL ?? 'chrome', locale: 'en-IN', timezoneId: 'Asia/Kolkata' }, // shortcut: the installed Chrome, so no browser download; CI must have Chrome or set PW_CHANNEL
  webServer: { command: 'npm run preview -w web', url: 'http://localhost:4173', reuseExistingServer: true, timeout: 30_000 },
});
