import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "tests/e2e",
  testIgnore: ["desktop/**", "web-sw/**"],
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
    command:
      process.env.CADENCE_E2E_CLIENT_BUILT === "1"
        ? "npx tsx tests/e2e/server.ts"
        : "npm run build -w client && npx tsx tests/e2e/server.ts",
    url: "http://127.0.0.1:15976/api/v2/health",
    reuseExistingServer: false,
    timeout: 60000,
  },
  reporter: "list",
});
