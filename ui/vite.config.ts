import { defineConfig } from "vitest/config";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { fileURLToPath } from "node:url";

const bindings = fileURLToPath(new URL("../bindings/bindings.ts", import.meta.url));

// Le front est servi par Tauri : port fixe (devUrl = http://localhost:5173),
// build dans ui/dist (frontendDist de src-tauri/tauri.conf.json).
export default defineConfig({
  plugins: [svelte()],
  clearScreen: false,
  resolve: {
    alias: { $bindings: bindings },
    // bindings.ts est hors de ui/ : ses imports @tauri-apps/api doivent se
    // résoudre depuis ui/node_modules.
    dedupe: ["@tauri-apps/api"],
  },
  server: {
    port: 5173,
    strictPort: true,
    fs: { allow: [".", "../bindings"] },
  },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
