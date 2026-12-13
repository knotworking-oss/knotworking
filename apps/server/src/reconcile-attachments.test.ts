import { Readable } from "node:stream";
import { newId } from "@knotworking/core";
import { attachmentDeletions, attachments, recruitmentCandidates, workspaces } from "@knotworking/db";
import { createTestDb } from "@knotworking/db/testing";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { drainAttachmentDeletions } from "./services/attachment-deletions";
import { findAttachment, listRecordAttachments } from "./services/attachments";
import { reconcileAttachments } from "./services/reconcile-attachments";
import { MemoryStorage } from "./storage";

it("previews and resumes a reviewed inventory, protecting live, omitted and foreign keys", async () => {
  const handle = await createTestDb({ seed: false });
  const { db } = handle;
  try {
    const workspaceId = newId();
    await db.insert(workspaces).values({ id: workspaceId, slug: "cleanup", name: "Cleanup" });
    const key = () => workspaceId + "/" + newId();
    const live = key(),
      old = key(),
      orphan = key(),
      held = key(),
      candidateFile = key();
    const storage = new MemoryStorage();
    for (const name of [live, old, orphan, held, candidateFile])
      await storage.put(name, Readable.from([Buffer.from("file")]), { contentType: "application/pdf" });
    const candidateId = newId();
    const fileId = newId();
    await db.insert(recruitmentCandidates).values({
      id: candidateId,
      workspaceId,
      firstName: "Anonymised",
      lastName: "candidate",
      anonymisedAt: new Date(),
    });
    const file = { workspaceId, filename: "Test-Name.pdf", contentType: "application/pdf", size: 4 };
    await db.insert(attachments).values([
      { ...file, storageKey: live },
      { ...file, storageKey: held, deletedAt: new Date() },
      { ...file, storageKey: old, deletedAt: new Date() },
      {
        ...file,
        id: fileId,
        storageKey: candidateFile,
        entityType: "recruitment_candidate",
        entityId: candidateId,
      },
    ]);
    // A pre-upgrade row left live on an erased candidate must never be served.
    expect(await findAttachment(db, workspaceId, fileId)).toBeNull();
    expect(await listRecordAttachments(db, workspaceId, "recruitment_candidate", candidateId)).toEqual({
      attachments: [],
      locked: true,
    });
    const batch = [live, old, orphan, candidateFile, old];
    await expect(
      reconcileAttachments(db, workspaceId, [old, newId() + "/" + newId()], { apply: true }),
    ).rejects.toThrow("Wrong workspace");
    expect(await reconcileAttachments(db, workspaceId, batch)).toEqual({
      reviewed: 4,
      live: 1,
      historical: 2,
      orphaned: 1,
      pending: 0,
      queued: 0,
    });
    expect(await db.select().from(attachmentDeletions)).toHaveLength(0);
    expect(await db.select().from(attachments).where(eq(attachments.filename, file.filename))).toHaveLength(
      4,
    );
    expect(await reconcileAttachments(db, workspaceId, batch, { apply: true })).toMatchObject({ queued: 2 });
    expect(await reconcileAttachments(db, workspaceId, batch, { apply: true })).toMatchObject({
      pending: 2,
      queued: 0,
    });
    expect(await db.select().from(attachments).where(eq(attachments.filename, file.filename))).toHaveLength(
      3,
    );
    await drainAttachmentDeletions(db, storage);
    expect([...storage.objects.keys()]).toEqual([live, orphan, held]);
    expect(
      await reconcileAttachments(db, workspaceId, [orphan, live], { apply: true, includeOrphans: true }),
    ).toMatchObject({ queued: 1 });
    await drainAttachmentDeletions(db, storage);
    expect([...storage.objects.keys()]).toEqual([live, held]);
  } finally {
    await handle.close();
  }
}, 30_000);
