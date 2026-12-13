import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { newId } from "@knotworking/core";
import { attachmentDeletions, attachments, createDb, migrateDb, workspaces } from "@knotworking/db";
import { createTestDb } from "@knotworking/db/testing";
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import {
  discardStagedUploads,
  drainAttachmentDeletions,
  eraseCandidateFiles,
  startAttachmentDeletionWorker,
} from "./services/attachment-deletions";
import { LocalStorage } from "./storage";

it("rolls back with the erasure and replays committed jobs on a fresh worker after restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "knw-cleanup-"));
  const url = "pglite://" + join(root, "db");
  const uploads = join(root, "uploads");
  const workspaceId = newId(),
    candidate = newId();
  const key = workspaceId + "/" + newId();
  let handle = createDb(url);
  try {
    await migrateDb(handle);
    const db = handle.db;
    await db.insert(workspaces).values({ id: workspaceId, slug: "cleanup", name: "Cleanup" });
    await new LocalStorage(uploads).put(key, Readable.from([Buffer.from("test")]));
    await db.insert(attachments).values({
      workspaceId,
      entityType: "recruitment_candidate",
      entityId: candidate,
      storageKey: key,
      filename: "Test-Candidate.pdf",
      contentType: "application/pdf",
      size: 4,
    });
    await expect(
      db.transaction(async (tx) => {
        await eraseCandidateFiles(tx, workspaceId, candidate);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(attachmentDeletions)).toEqual([]);
    expect((await db.select().from(attachments))[0]?.filename).toBe("Test-Candidate.pdf");
    await db.transaction((tx) => eraseCandidateFiles(tx, workspaceId, candidate));
    await handle.close();
    handle = createDb(url);
    const storage = new LocalStorage(uploads);
    const remove = vi.spyOn(storage, "delete");
    expect(await handle.db.select().from(attachmentDeletions)).toMatchObject([{ storageKey: key }]);
    const stop = startAttachmentDeletionWorker(handle.db, storage);
    await stop();
    await drainAttachmentDeletions(handle.db, storage);
    expect(remove).toHaveBeenCalledExactlyOnceWith(key);
    expect(await storage.get(key)).toBeNull();
    expect(await handle.db.select().from(attachmentDeletions)).toEqual([]);
  } finally {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it("backs off persistent failures, isolates acknowledgement errors and queues rejected uploads", async () => {
  const handle = await createTestDb();
  try {
    const db = handle.db;
    const workspaceId = newId();
    await db.insert(workspaces).values({ id: workspaceId, slug: "backoff", name: "Backoff" });
    const old = workspaceId + "/" + newId(),
      fresh = workspaceId + "/" + newId();
    await db.insert(attachmentDeletions).values([
      { workspaceId, storageKey: old, queuedAt: sql`now() - interval '2 hours'` },
      { workspaceId, storageKey: fresh },
    ]);
    const failing = { delete: vi.fn().mockRejectedValue(new Error("s3 down /secret/key")) };
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await drainAttachmentDeletions(db, failing);
    const delay = async (key: string) => {
      const [row] = await db
        .select({ minutes: sql<number>`extract(epoch from next_attempt_at - now()) / 60` })
        .from(attachmentDeletions)
        .where(eq(attachmentDeletions.storageKey, key));
      return Number(row!.minutes);
    };
    // Older failures wait roughly their age; new ones retry after a minute.
    expect(await delay(old)).toBeGreaterThan(110);
    expect(await delay(fresh)).toBeLessThan(2);

    // Empty keys from tombstoned rows never enter the queue.
    const candidate = newId();
    await db.insert(attachments).values({
      workspaceId,
      entityType: "recruitment_candidate",
      entityId: candidate,
      storageKey: "",
      filename: "",
      contentType: "",
      size: 0,
    });
    await db.transaction((tx) => eraseCandidateFiles(tx, workspaceId, candidate));
    expect(await db.select().from(attachmentDeletions)).toHaveLength(2);

    // A rejected upload whose delete fails is queued instead of orphaned, without logging the key.
    const staged = workspaceId + "/" + newId();
    await discardStagedUploads(failing, [staged], { db, workspaceId });
    expect(
      await db.select().from(attachmentDeletions).where(eq(attachmentDeletions.storageKey, staged)),
    ).toHaveLength(1);
    // Keys outside the workspace are refused.
    await discardStagedUploads(failing, [newId() + "/" + newId()], { db, workspaceId });
    expect(await db.select().from(attachmentDeletions)).toHaveLength(3);
    expect(JSON.stringify(error.mock.calls)).not.toContain(workspaceId);
    expect(JSON.stringify(error.mock.calls)).not.toContain("secret");

    // A failed acknowledgement does not abandon the rest of the leased batch.
    await db.update(attachmentDeletions).set({ nextAttemptAt: sql`now() - interval '1 second'` });
    const removed: string[] = [];
    const ok = { delete: vi.fn(async (key: string) => void removed.push(key)) };
    const realDelete = db.delete.bind(db);
    let first = true;
    const spy = vi.spyOn(db, "delete").mockImplementation(((table: typeof attachmentDeletions) => {
      if (first) {
        first = false;
        return { where: () => Promise.reject(new Error("db blip")) };
      }
      return realDelete(table);
    }) as never);
    await drainAttachmentDeletions(db, ok);
    spy.mockRestore();
    expect(removed).toHaveLength(3);
    // Only the job whose acknowledgement failed stays leased for a later retry.
    expect(await db.select().from(attachmentDeletions)).toHaveLength(1);
    error.mockRestore();
  } finally {
    await handle.close();
  }
}, 60_000);
