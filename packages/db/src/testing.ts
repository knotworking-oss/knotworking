import { openAsBlob } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createPgliteHandle, type DbHandle } from "./client";
import { migrateDb } from "./migrate";
import { seed } from "./seed";

export const testDbTemplateEnv = "KNOTWORKING_VITEST_DB_TEMPLATE";

/** A portable snapshot of the migrated schema, with no demo data. */
export async function dumpTestDbTemplate(): Promise<Blob> {
  const client = new PGlite();
  const handle = createPgliteHandle(client);
  try {
    await migrateDb(handle);
    return await client.dumpDataDir("none");
  } finally {
    await handle.close();
  }
}

let template: Promise<Blob> | undefined;

function testDbTemplate(): Promise<Blob> {
  const path = process.env[testDbTemplateEnv];
  template ??= (path ? openAsBlob(path) : dumpTestDbTemplate()).catch((error) => {
    template = undefined;
    throw error;
  });
  return template;
}

/** Fresh, migrated (and optionally seeded) in-memory database for tests. */
export async function createTestDb(options: { seed?: boolean } = {}): Promise<DbHandle> {
  const client = new PGlite({ loadDataDir: await testDbTemplate() });
  const handle = createPgliteHandle(client);
  try {
    await client.waitReady;
    // Demo dates and timestamps follow the caller's clock, including across midnight.
    if (options.seed) await seed(handle.db);
    return handle;
  } catch (error) {
    if (client.ready) await handle.close();
    throw error;
  }
}
