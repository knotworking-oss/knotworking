import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { newId } from "@knotworking/core";
import { attachmentDeletions, attachments, createDb, migrateDb, workspaces } from "@knotworking/db";
import { expect, it, vi } from "vitest";
import {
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
