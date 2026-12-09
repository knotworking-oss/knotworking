import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { createPgliteHandle } from "./src/client";
import {
  MIGRATION_CHECKPOINTS,
  migrationCheckpointsDirEnv,
  readMigrationEntries,
} from "./src/migration-test-utils";
import { testDbTemplateEnv } from "./src/testing";

// Replay the full migration chain ONCE for the entire package test run, dumping a portable PGlite
// snapshot right before each migration tested by the suite and one at the end for `createTestDb()`.
export default async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "knotworking-db-checkpoints-"));
  const previous = {
    checkpoints: process.env[migrationCheckpointsDirEnv],
    template: process.env[testDbTemplateEnv],
  };
  const wanted = new Set<string>(MIGRATION_CHECKPOINTS);
  const client = new PGlite();
  const handle = createPgliteHandle(client);
  try {
    await handle.db.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
    await handle.db.execute(sql`
      CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    for (const entry of readMigrationEntries()) {
      if (wanted.has(entry.tag)) {
        const snapshot = await client.dumpDataDir("none");
        await writeFile(join(directory, `${entry.tag}.tar`), new Uint8Array(await snapshot.arrayBuffer()));
      }
      await handle.db.transaction(async (tx) => {
        for (const statement of entry.sql) {
          if (statement.trim()) await tx.execute(sql.raw(statement));
        }
        await tx.execute(
          sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${entry.hash}, ${entry.folderMillis})`,
        );
      });
    }
    const latest = await client.dumpDataDir("none");
    const latestPath = join(directory, "latest.tar");
    await writeFile(latestPath, new Uint8Array(await latest.arrayBuffer()));
    process.env[migrationCheckpointsDirEnv] = directory;
    process.env[testDbTemplateEnv] = latestPath;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  } finally {
    await handle.close();
  }
  return async () => {
    if (previous.checkpoints === undefined) delete process.env[migrationCheckpointsDirEnv];
    else process.env[migrationCheckpointsDirEnv] = previous.checkpoints;
    if (previous.template === undefined) delete process.env[testDbTemplateEnv];
    else process.env[testDbTemplateEnv] = previous.template;
    await rm(directory, { recursive: true, force: true });
  };
}
