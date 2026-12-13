import { fileURLToPath } from "node:url";
import { defineConfig } from "@playwright/test";

const frontend = fileURLToPath(new URL("../", import.meta.url));
const backend = fileURLToPath(new URL("../../backend/", import.meta.url));
const apiOrigin = "http://127.0.0.1:28181";
const browserOrigin = "http://127.0.0.1:24173";

export default defineConfig({
  testDir: ".",
  outputDir: "../.ocf/browser-results",
  use: { baseURL: browserOrigin },
  webServer: [
    {
      command: "go run ./cmd/server",
      cwd: backend,
      env: { GOWORK: "off", OCF_ADDR: "127.0.0.1:28181" },
      url: `${apiOrigin}/api/articles`,
    },
    {
      command: "corepack pnpm run preview --host 127.0.0.1 --port 24173 --strictPort",
      cwd: frontend,
      env: { OCF_API_ORIGIN: apiOrigin },
      url: browserOrigin,
    },
  ],
});
