import { defineConfig } from "vitest/config";

// Only these two suites mock modules (`vi.mock`); the rest create isolated in-memory PGlite DBs
// and can reuse workers (`isolate: false`), avoiding ~175 redundant imports of the server app.
const isolatedTests = ["src/services/automation-webhook-transport.test.ts", "src/task-automation.test.ts"];

export default defineConfig({
  test: {
    globalSetup: "./vitest.db-setup.ts",
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "server",
          exclude: ["**/node_modules/**", "**/dist/**", ...isolatedTests],
          isolate: false,
        },
      },
      {
        extends: true,
        test: {
          name: "server-isolated",
          include: isolatedTests,
          isolate: true,
        },
      },
    ],
  },
});
