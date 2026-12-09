import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrationsFolder } from "@knotworking/db";
import { dumpTestDbTemplate, testDbTemplateEnv } from "@knotworking/db/testing";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Share one migrated PGlite snapshot across Vitest workers in a private directory that belongs to
// this run, so it is rebuilt from the current migrations every run and cannot go stale. Workers
// reuse a small pool of warm PGlite instances and snapshot/restore demo seed data in-place.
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
