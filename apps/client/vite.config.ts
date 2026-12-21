import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import pkg from "./package.json";

const pkgVersion = pkg.version;

const protocolEntry = decodeURIComponent(
  new URL("../../packages/protocol/src/index.ts", import.meta.url).pathname,
).replace(/^\/([A-Za-z]:)/, "$1");

export default defineConfig({
  base: "/deck/",
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  resolve: {
    alias: {
      "@pocketdeck/protocol": protocolEntry,
    },
  },
  server: {
    host: true,
    port: 5173,
    proxy: {
      "/ws": {
        target: "ws://127.0.0.1:9420",
        ws: true,
      },
      "/api": {
        target: "http://127.0.0.1:9420",
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
