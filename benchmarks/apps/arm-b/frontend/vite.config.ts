import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

// The dev server proxies /api to the Go backend so the SPA and the API share one
// origin; production deployments do the same behind a reverse proxy.
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET ?? 'http://127.0.0.1:8080',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
