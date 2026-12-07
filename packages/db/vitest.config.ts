import { defineConfig } from "vitest/config";

// Migration suites replay every SQL migration into PGlite before they assert anything. That takes
// 30–90 seconds on a modest machine, and longer while other packages' tests share the CPU.
export default defineConfig({
  test: {
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
