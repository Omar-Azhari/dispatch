import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The dev server proxies the API so the browser sees one origin (cookies stay first-party and
// the API's Origin check sees http://127.0.0.1:5173, which is in its default allow-list).
const api = process.env.DISPATCH_API ?? "http://127.0.0.1:8088";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false, ws: true },
      "/healthz": api,
      "/readyz": api,
    },
  },
  worker: { format: "es" },
  build: {
    sourcemap: true,
    chunkSizeWarningLimit: 1200,
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
  },
} as never);
