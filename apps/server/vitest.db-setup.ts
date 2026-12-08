import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrationsFolder } from "@knotworking/db";
import { dumpTestDbTemplate, testDbTemplateEnv } from "@knotworking/db/testing";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Vitest isolates modules between files. Share one migrated snapshot across those module
// graphs, in a private directory that belongs to this run, so it is rebuilt from the current
// migrations every run and cannot go stale. The file name records which migrations it holds.
// Demo data is not in the snapshot: createTestDb seeds each database against the caller's
// clock, so date-relative fixtures (and fake timers) behave exactly as before.
export default async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "knotworking-test-db-"));
  const previous = process.env[testDbTemplateEnv];
  try {
    const hash = createHash("sha256")
      .update(JSON.stringify(readMigrationFiles({ migrationsFolder })))
      .digest("hex");
    const path = join(directory, `${hash}.tar`);
    const snapshot = await dumpTestDbTemplate();
    await writeFile(path, new Uint8Array(await snapshot.arrayBuffer()));
    process.env[testDbTemplateEnv] = path;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    if (previous === undefined) delete process.env[testDbTemplateEnv];
    else process.env[testDbTemplateEnv] = previous;
    await rm(directory, { recursive: true, force: true });
  };
}
