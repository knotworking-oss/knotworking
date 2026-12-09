import { defineConfig } from "vitest/config";

// `vitest.db-setup.ts` replays the migration chain once and snapshots the pre-migration states
// that the migration tests exercise. All suites are isolated by per-test PGlite instances (no
// module mocks), so workers can be reused across files (`isolate: false`).
export default defineConfig({
  test: {
    globalSetup: "./vitest.db-setup.ts",
    isolate: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
