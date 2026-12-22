import { defineConfig } from "@playwright/test";
import { RELAY_HTTP } from "./ports.ts";

export default defineConfig({
  testDir: "./tests",
  timeout: 30_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  globalSetup: "./globalSetup.ts",
  globalTeardown: "./globalTeardown.ts",
  reporter: [["list"]],
  use: {
    baseURL: RELAY_HTTP,
    headless: true,
    viewport: { width: 1280, height: 900 },
    // Notification permission pre-granted so piTetherPush.enable() can
    // subscribe without a permission prompt (push specs).
    permissions: ["notifications"],
    // Flutter web renders to canvas; forcing renderer accessibility makes the
    // engine build the semantics tree (flt-semantics DOM) that Playwright
    // locators can see.
    launchOptions: { args: ["--force-renderer-accessibility"] },
  },
});