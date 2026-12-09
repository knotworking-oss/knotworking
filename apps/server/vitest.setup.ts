import { closeActiveTestDbs } from "@knotworking/db/testing";
import { afterAll } from "vitest";

// Return any pooled PGlite handle a test file left open so reused workers never leak WASM memory.
afterAll(() => closeActiveTestDbs());
