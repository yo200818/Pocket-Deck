import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import pkg from "./package.json";

const pkgVersion = pkg.version;

const protocolEntry = decodeURIComponent(
  new URL("../../packages/protocol/src/index.ts", import.meta.url).pathname,
).replace(/^\/([A-Za-z]:)/, "$1");

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "TAURI_");
  const host = env.TAURI_DEV_HOST;

  return {
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(pkgVersion),
    },
    resolve: {
      alias: {
        "@pocketdeck/protocol": protocolEntry,
      },
    },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: host
        ? {
            protocol: "ws",
            host,
            port: 1421,
          }
        : undefined,
      watch: {
        ignored: ["**/src-tauri/**", "**/legacy/**"],
      },
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
    },
  };
});
