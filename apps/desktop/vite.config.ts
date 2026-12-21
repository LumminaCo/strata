import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    watch: { usePolling: process.env.STRATA_WATCH_POLL === "1" },
  },
  // The content security policy only allows files from the app itself.
  build: { assetsInlineLimit: 0 },
  clearScreen: false,
});
