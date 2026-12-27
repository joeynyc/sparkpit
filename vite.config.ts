import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { loadSettings } from "./server/settings";

function devProxy() {
  const target = `http://127.0.0.1:${loadSettings().port}`;
  // Present the control plane's Host and Origin. The browser still supplies the session cookie.
  const api = { target, changeOrigin: true, headers: { origin: target } };
  return { "/api": api, "/ws": { ...api, ws: true } };
}

export default defineConfig(({ command }) => ({
  plugins: [react()],
  server: {
    // Same hostname as the control plane, so the session cookie is shared.
    host: "127.0.0.1",
    port: 5173,
    proxy: command === "serve" ? devProxy() : undefined,
  },
  build: { emptyOutDir: true },
}));
