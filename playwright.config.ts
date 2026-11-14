import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 45000,
  use: {
    baseURL: "http://127.0.0.1:15976",
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npx tsx tests/e2e/server.ts",
    url: "http://127.0.0.1:15976/api/v2/health",
    reuseExistingServer: false,
    timeout: 30000,
  },
  reporter: "list",
});
