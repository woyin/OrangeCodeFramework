import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";

const port = 4174;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: ".",
  testMatch: "*.pw.ts",
  outputDir: "../.ocf/playwright",
  use: {
    baseURL: origin,
    browserName: "chromium",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `corepack pnpm exec vite --host 127.0.0.1 --port ${port} --strictPort`,
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { VITE_OCF_API: "1" },
    url: origin,
  },
});
