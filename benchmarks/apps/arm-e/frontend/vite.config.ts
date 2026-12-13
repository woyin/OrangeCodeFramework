import { fileURLToPath } from "node:url";
import { orangeviewRegistry } from "@orangecode/orangeview/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig, loadEnv } from "vite";

const workspaceRoot = fileURLToPath(new URL("../", import.meta.url));

export default defineConfig(({ mode }) => {
  const { OCF_API_ORIGIN } = loadEnv(mode, process.cwd(), "OCF_");
  // xfwd forwards the public host so the API can check the login origin.
  const proxy = { "/api/": { target: OCF_API_ORIGIN || "http://127.0.0.1:8080", xfwd: true } };
  return {
    plugins: [orangeviewRegistry({ workspaceRoot }), vue()],
    server: { proxy },
    preview: { proxy },
  };
});
