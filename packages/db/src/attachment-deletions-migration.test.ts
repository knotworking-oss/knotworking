import { newId } from "@knotworking/core";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { attachmentDeletions, attachments, workspaces } from "./schema";

it("upgrades without scheduling unreviewed historical objects and preserves queued work on restart", async () => {
  const handle = await createDbBeforeMigration("0177_attachment_deletions");
  try {
    const { db } = handle;
    const workspaceId = newId();
    await db.insert(workspaces).values({ id: workspaceId, slug: "upgrade", name: "Upgrade" });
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
