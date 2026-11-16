import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/e2e/web-sw",
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  use: {
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
  },
  reporter: "list",
});
