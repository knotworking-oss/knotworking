import { newId } from "@knotworking/core";
import { attachmentDeletions, createDb, migrateDb } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { drainAttachmentDeletions } from "./services/attachment-deletions";

it.skipIf(!process.env.TEST_POSTGRES_URL)(
  "two workers cannot claim the same in-flight file",
  async () => {
    const first = createDb(process.env.TEST_POSTGRES_URL);
    const second = createDb(process.env.TEST_POSTGRES_URL);
    const workspaceId = newId();
    const target = { workspaceId, storageKey: workspaceId + "/" + newId() };
    try {
      await migrateDb(first);
      await first.db.insert(attachmentDeletions).values(target);
      const other = { delete: vi.fn(async () => {}) };
      const storage = {
        delete: vi.fn(async () => {
          // Interleave a second claim after the first lease commits, before acknowledgement.
          await drainAttachmentDeletions(second.db, other, target);
        }),
      };
      await drainAttachmentDeletions(first.db, storage, target);
      expect(storage.delete).toHaveBeenCalledExactlyOnceWith(target.storageKey);
      expect(other.delete).not.toHaveBeenCalled();
      expect(
        await second.db
          .select()
          .from(attachmentDeletions)
          .where(eq(attachmentDeletions.workspaceId, workspaceId)),
      ).toEqual([]);
    } finally {
      try {
        await first.db.delete(attachmentDeletions).where(eq(attachmentDeletions.workspaceId, workspaceId));
      } finally {
        await Promise.all([first.close(), second.close()]);
      }
    }
  },
  30_000,
);
