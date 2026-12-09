import { defineConfig } from "vitest/config";

// Pure unit tests with no module mocks or shared globals: reuse workers across files.
export default defineConfig({
  test: {
    isolate: false,
  },
});
