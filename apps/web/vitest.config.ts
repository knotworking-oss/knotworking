import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Date helpers are local-time based and Intl falls back to the environment locale. Pin both to a
// non-UTC zone (with DST) so tests catch time-zone bugs and don't depend on the machine running them.
process.env.TZ = "America/New_York";
process.env.LC_ALL = "en_US.UTF-8";

// Pure `.test.ts` files run in Node without spawning jsdom; `.test.tsx` and the few `.test.ts`
// suites that touch browser APIs share one jsdom instance per vmThread (preserving per-file isolation).
const domUnitTests = [
  "src/app/kiosk/offline-queue.test.ts",
  "src/components/doc-editor/extensions.test.ts",
  "src/components/doc-editor/image.test.ts",
  "src/lib/content-search.test.ts",
  "src/lib/keyboard-dom.test.ts",
];
// Suites that mock modules with `vi.mock` another suite also mocks.
const isolatedNodeTests = ["src/lib/quality-audit-records.test.ts", "src/lib/workspace-sync.test.ts"];

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    restoreMocks: true,
    projects: [
      {
        extends: true,
        test: {
          name: "web-node",
          environment: "node",
          isolate: false,
          include: ["src/**/*.test.ts"],
          exclude: [...domUnitTests, ...isolatedNodeTests],
        },
      },
      {
        extends: true,
        test: {
          name: "web-node-isolated",
          environment: "node",
          isolate: true,
          include: isolatedNodeTests,
        },
      },
      {
        extends: true,
        test: {
          name: "web-dom",
          environment: "jsdom",
          pool: "vmThreads",
          include: ["src/**/*.test.tsx", ...domUnitTests],
          setupFiles: ["./vitest.setup.ts"],
        },
      },
    ],
  },
});
