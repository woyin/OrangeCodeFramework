import vue from "@vitejs/plugin-vue";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ["OCF_", "VITE_"]);
  const proxy =
    env.VITE_OCF_API === "1"
      ? { "/api/": env.OCF_API_ORIGIN || "http://127.0.0.1:8080" }
      : undefined;

  return {
    plugins: [vue()],
    server: { proxy },
    preview: { proxy },
    test: {
      coverage: {
        include: ["src/**/*.{ts,vue}"],
        exclude: ["src/generated/**"],
        thresholds: { lines: 90, statements: 90, functions: 90, branches: 85 },
      },
    },
  };
});
