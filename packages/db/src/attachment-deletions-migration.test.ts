import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { attachmentDeletions, attachments } from "./schema";

it("upgrades without scheduling unreviewed historical objects and preserves queued work on restart", async () => {
  const handle = await createDbBeforeMigration("0177_attachment_deletions");
  try {
    const { db } = handle;
    const workspaceId = newId();
    // Raw SQL: the schema's columns are newer than this database.
    await db.execute(
      sql`insert into workspaces (id, slug, name) values (${workspaceId}, 'upgrade', 'Upgrade')`,
    );
    const old = {
      workspaceId,
      storageKey: workspaceId + "/" + newId(),
      filename: "old.pdf",
      contentType: "application/pdf",
      size: 10,
      deletedAt: new Date(),
    };
    await db
      .insert(attachments)
      .values([old, { ...old, storageKey: workspaceId + "/" + newId(), deletedAt: null }]);
    await migrateDb(handle);
    expect(await db.select().from(attachmentDeletions)).toEqual([]);
    expect(await db.select().from(attachments)).toHaveLength(2);
    const job = { workspaceId, storageKey: old.storageKey };
    await db.insert(attachmentDeletions).values(job);
    await migrateDb(handle);
    expect(await db.select().from(attachmentDeletions)).toMatchObject([job]);
  } finally {
    await handle.close();
  }
}, 60_000);
