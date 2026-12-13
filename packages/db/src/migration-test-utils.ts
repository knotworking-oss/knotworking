import { existsSync, readFileSync } from "node:fs";
import { openAsBlob } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { createPgliteHandle, type DbHandle } from "./client";
import { migrationsFolder } from "./migrate";

export const migrationCheckpointsDirEnv = "KNOTWORKING_VITEST_DB_CHECKPOINTS_DIR";

/**
 * Migration tags snapshotted during one linear pass in `vitest.db-setup.ts`.
 * Any tag listed here loads its pre-migration PGlite snapshot in ~50ms instead of replaying every
 * earlier SQL file from 0000. Tags not listed still work via the linear replay fallback.
 */
export const MIGRATION_CHECKPOINTS = [
  "0007_reserved_workspace_slugs",
  "0037_workspace_time_zone",
  "0055_module_information_flow",
  "0073_accounting_connections",
  "0084_stock_balances",
  "0097_assets",
  "0098_maintenance",
  "0099_checklists",
  "0105_food_items",
  "0149_retail",
  "0161_planner_window_perf",
  "0163_facility_foundation",
  "0177_attachment_deletions",
  "0178_sync_floors",
] as const;

interface JournalEntry {
  tag: string;
  when: number;
}

export function readMigrationEntries(): Array<{
  tag: string;
  sql: string[];
  hash: string;
  folderMillis: number;
}> {
  const journal = JSON.parse(readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as {
    entries: JournalEntry[];
  };
  const files = readMigrationFiles({ migrationsFolder });
  return journal.entries.map((entry, index) => ({
    tag: entry.tag,
    sql: files[index]!.sql,
    hash: files[index]!.hash,
    folderMillis: files[index]!.folderMillis,
  }));
}

/** Applies one migration file inside a single transaction, matching Drizzle's migrator. */
export async function applyMigration(handle: DbHandle, tag: string): Promise<void> {
  const text = readFileSync(join(migrationsFolder, `${tag}.sql`), "utf8");
  await handle.db.transaction(async (tx) => {
    for (const statement of text.split("--> statement-breakpoint")) {
      if (statement.trim()) await tx.execute(sql.raw(statement));
    }
  });
}

const checkpointBlobs = new Map<string, Promise<Blob>>();

/**
 * Fresh in-memory PGlite database with every migration before `tag` applied (and recorded in
 * `drizzle.__drizzle_migrations`, so `migrateDb(handle)` resumes cleanly from `tag`).
 */
export async function createDbBeforeMigration(tag: string): Promise<DbHandle> {
  const dir = process.env[migrationCheckpointsDirEnv];
  const filePath = dir ? join(dir, `${tag}.tar`) : undefined;
  if (filePath && existsSync(filePath)) {
    let blob = checkpointBlobs.get(filePath);
    if (!blob) {
      blob = openAsBlob(filePath).catch((error) => {
        checkpointBlobs.delete(filePath);
        throw error;
      });
      checkpointBlobs.set(filePath, blob);
    }
    const client = new PGlite({ loadDataDir: await blob });
    const handle = createPgliteHandle(client);
    try {
      await client.waitReady;
      return handle;
    } catch (error) {
      if (client.ready) await handle.close();
      throw error;
    }
  }

  // Fallback when running outside vitest.db-setup or for a tag not yet in MIGRATION_CHECKPOINTS.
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
      if (entry.tag === tag) break;
      await handle.db.transaction(async (tx) => {
        for (const statement of entry.sql) {
          if (statement.trim()) await tx.execute(sql.raw(statement));
        }
        await tx.execute(
          sql`INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at") VALUES (${entry.hash}, ${entry.folderMillis})`,
        );
      });
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
