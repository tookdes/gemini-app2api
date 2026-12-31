import { defineConfig } from "@playwright/test";
import os from "node:os";
import path from "node:path";

const envWorkers = Number.parseInt(process.env.PW_WORKERS || "", 10);
const cpuCount = (typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length) || 4;
const defaultWorkers = process.env.CI
  ? Math.max(2, Math.min(4, cpuCount))
  : Math.max(2, Math.min(6, cpuCount > 2 ? cpuCount - 2 : cpuCount));
const workers = Number.isSafeInteger(envWorkers) && envWorkers > 0 ? envWorkers : defaultWorkers;

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: "**/*.spec.mjs",
  fullyParallel: true,
  workers,
  retries: 0,
  timeout: 30000,
  outputDir: process.env.PI_SCRATCH_DIR
    ? path.join(process.env.PI_SCRATCH_DIR, "gateway-browser-results")
    : path.resolve(import.meta.dirname, "../../test-results"),
  reporter: "list",
  use: {
    browserName: "chromium",
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
});
