import { defineConfig } from '@playwright/test';

const PORT = 3217;
// Never the real waitlist: these take priority over any .env file.
export const TEST_DB = 'file:node_modules/.cache/waitlist-test.db';

export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  reporter: 'list',
  globalSetup: './tests/setup-db.js',
  // The installed Chrome, so there is no browser to download.
  // The installed Chrome, so there is no browser to download.
  use: { baseURL: `http://localhost:${PORT}`, channel: 'chrome' },
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://localhost:${PORT}`,
    env: { NEXT_TELEMETRY_DISABLED: '1', TURSO_DATABASE_URL: TEST_DB, TURSO_AUTH_TOKEN: '' },
    reuseExistingServer: false,
  },
});
