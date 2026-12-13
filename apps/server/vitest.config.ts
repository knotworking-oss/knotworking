import { defineConfig } from "vitest/config";

// Most suites create isolated in-memory PGlite DBs and can reuse workers (`isolate: false`),
// avoiding ~175 redundant imports of the server app. These run in a fresh worker: the first two
// mock modules (`vi.mock`); the privacy maintenance suite builds a large backlog (over 1,200 visits
// and 500 candidates) that pushed a reused worker past its heap limit late in a full run.
const isolatedTests = [
  "src/services/automation-webhook-transport.test.ts",
  "src/task-automation.test.ts",
  "src/privacy-maintenance.test.ts",
];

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
