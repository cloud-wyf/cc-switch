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
    maxWorkers: Math.min(4, availableParallelism()),
    minWorkers: 1,
    include: ["{src,tests}/**/*.{test,spec}.{ts,tsx,js,jsx,mjs}"],
    environment: "jsdom",
    setupFiles: ["./tests/setupGlobals.ts", "./tests/setupTests.ts"],
    globals: true,
    coverage: {
      reporter: ["text", "lcov"],
    },
  },
});
