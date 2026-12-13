import path from "node:path";
import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { personalPresetsPlugin } from "./scripts/personal-presets-plugin.mjs";

export default defineConfig({
  plugins: [personalPresetsPlugin(__dirname), react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    // CI 留出 1 核给系统与主进程调度，避免 Windows 4 核 runner 满载抢占引发事件循环超时
    maxWorkers: Math.min(process.env.CI ? 3 : 4, availableParallelism()),
    minWorkers: 1,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    include: ["{src,tests}/**/*.{test,spec}.{ts,tsx,js,jsx,mjs}"],
    environment: "jsdom",
    setupFiles: ["./tests/setupGlobals.ts", "./tests/setupTests.ts"],
    globals: true,
    coverage: {
      reporter: ["text", "lcov"],
    },
  },
});
