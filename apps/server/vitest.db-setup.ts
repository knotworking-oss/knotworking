import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrationsFolder } from "@knotworking/db";
import { dumpTestDbTemplate, testDbTemplateEnv } from "@knotworking/db/testing";
import { readMigrationFiles } from "drizzle-orm/migrator";

// Vitest isolates modules between files. Share one snapshot across those module
// graphs, in a private directory that belongs to this run.
export default async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "knotworking-test-db-"));
  const previous = process.env[testDbTemplateEnv];
  try {
    const hash = createHash("sha256")
      .update(JSON.stringify(readMigrationFiles({ migrationsFolder })))
      .update(await readFile(new URL("../../packages/db/src/seed.ts", import.meta.url)))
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
