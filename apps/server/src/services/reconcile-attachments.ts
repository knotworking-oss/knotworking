import {
  attachmentDeletions,
  attachments,
  lockWorkspaceLog,
  recruitmentCandidates,
  workspaces,
  type Database,
} from "@knotworking/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { assertStorageKey } from "../storage";
import { queueAttachmentDeletion } from "./attachment-deletions";

/**
 * Offline repair from a reviewed inventory. Never infer that a missing DB row
 * alone authorises deletion: a staged upload can precede its transaction.
 */
export async function reconcileAttachments(
  db: Database,
  workspaceId: string,
  inventory: string[],
  options: { apply?: boolean; includeOrphans?: boolean } = {},
) {
  const keys = [...new Set(inventory)];
  if (!keys.length || keys.length > 1000) throw new Error("Supply 1 to 1000 distinct keys");
  for (const key of keys) {
    assertStorageKey(key);
    if (!key.startsWith(workspaceId + "/")) throw new Error("Wrong workspace");
  }
  return db.transaction(async (tx) => {
    if (options.apply) await lockWorkspaceLog(tx, workspaceId);
    const [workspace] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.deletedAt)));
    if (!workspace) throw new Error("Unknown workspace");
    const rows = await tx
      .select({ file: attachments, anonymisedAt: recruitmentCandidates.anonymisedAt })
      .from(attachments)
      .leftJoin(
        recruitmentCandidates,
        and(
          eq(attachments.entityType, "recruitment_candidate"),
          eq(attachments.entityId, recruitmentCandidates.id),
          eq(attachments.workspaceId, recruitmentCandidates.workspaceId),
        ),
      )
      .where(inArray(attachments.storageKey, keys));
    const files = new Map(rows.map((row) => [row.file.storageKey, row]));
    if (files.size !== rows.length || rows.some((r) => r.file.workspaceId !== workspaceId))
      throw new Error("Ambiguous storage key ownership");
    const outstanding = await tx
      .select({ key: attachmentDeletions.storageKey })
      .from(attachmentDeletions)
      .where(inArray(attachmentDeletions.storageKey, keys));
    const pending = new Set(outstanding.map((r) => r.key));
    const counts = { reviewed: keys.length, live: 0, historical: 0, orphaned: 0, pending: 0, queued: 0 };
    for (const key of keys) {
      const row = files.get(key);
      if (pending.has(key)) {
        counts.pending++;
      } else if (row) {
        if (!row.file.deletedAt && !row.anonymisedAt) {
          counts.live++;
          continue;
        }
        counts.historical++;
        if (options.apply) {
          await queueAttachmentDeletion(tx, row.file);
          counts.queued++;
        }
      } else {
        counts.orphaned++;
        if (options.apply && options.includeOrphans) {
          const queued = await tx
            .insert(attachmentDeletions)
            .values({ workspaceId, storageKey: key })
            .onConflictDoNothing()
            .returning({ key: attachmentDeletions.storageKey });
          counts.queued += queued.length;
        }
      }
    }
    return counts;
  });
}
