import { newId } from "@knotworking/core";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DbHandle } from "./client";
import { recordChanges } from "./sync";
import { backfillSyncSummaries, SYNC_SUMMARY_CUTOVER_ENV } from "./sync-summary-backfill";
import { syncChanges, workspaces } from "./schema";
import { createTestDb } from "./testing";

const cutover = { [SYNC_SUMMARY_CUTOVER_ENV]: "1" };
const body = (n: number) => ({
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: `Synthetic draft ${n} ${"x".repeat(64)}` }] },
  ],
});

describe("sync summary backfill", () => {
  let handle: DbHandle;
  let first: string;
  let second: string;
  const docId = newId();
  const taskId = newId();
  const facilityId = newId();

  /** Everything but the payload, in cursor order: what the backfill must preserve. */
  const skeleton = async () =>
    (
      await handle.db
        .select({
          id: syncChanges.id,
          workspaceId: syncChanges.workspaceId,
          entity: syncChanges.entity,
          entityId: syncChanges.entityId,
          action: syncChanges.action,
          actorId: syncChanges.actorId,
          facilityId: syncChanges.facilityId,
          createdAt: syncChanges.createdAt,
        })
        .from(syncChanges)
        .orderBy(asc(syncChanges.id))
    ).map((row) => ({ ...row, id: row.id.toString() }));
  const bodies = async () => {
    const has = (field: string) =>
      sql<number>`count(*) filter (where ${syncChanges.data} ? ${field})`.mapWith(Number);
    const [row] = await handle.db
      .select({
        content: has("content"),
        description: has("description"),
        body: has("body"),
        filename: has("filename"),
      })
      .from(syncChanges)
      .where(sql`${syncChanges.entity} <> 'label'`);
    return row;
  };

  beforeAll(async () => {
    handle = await createTestDb();
    const ids = [newId(), newId()].sort();
    first = ids[0]!;
    second = ids[1]!;
    await handle.db.insert(workspaces).values([
      { id: first, slug: "backfill-one", name: "One" },
      { id: second, slug: "backfill-two", name: "Two" },
    ]);
    // Legacy rows as the log holds them today, written with raw SQL: 5 document bodies, a task,
    // a comment, an attachment with a facility stamp, a tombstone and an unrelated entity.
    for (let n = 0; n < 5; n++) {
      await handle.db.execute(sql`
        insert into sync_changes (workspace_id, entity, entity_id, action, data)
        values (${first}, 'document', ${docId}, 'upsert',
                ${JSON.stringify({ id: docId, title: `Doc ${n}`, content: body(n), sortOrder: "a0" })}::jsonb)`);
    }
    await handle.db.execute(sql`
      insert into sync_changes (workspace_id, entity, entity_id, action, data, facility_id) values
        (${first}, 'task', ${taskId}, 'upsert', ${JSON.stringify({ id: taskId, title: "T", description: body(9), stateId: newId() })}::jsonb, null),
        (${first}, 'label', ${newId()}, 'upsert', ${JSON.stringify({ name: "Bug", description: "kept" })}::jsonb, null),
        (${first}, 'document', ${docId}, 'delete', null, null),
        (${second}, 'comment', ${newId()}, 'upsert', ${JSON.stringify({ id: "c", taskId, parentId: null, body: body(1), workspaceId: second })}::jsonb, null),
        (${second}, 'attachment', ${newId()}, 'upsert', ${JSON.stringify({ id: "a", entityType: "purchase_receipt", entityId: newId(), filename: "synthetic.pdf", contentType: "application/pdf", size: 1 })}::jsonb, ${facilityId})`);
  });
  afterAll(() => handle?.close());

  it("refuses to rewrite anything before the cutover", async () => {
    await expect(backfillSyncSummaries(handle.db, { apply: true }, {})).rejects.toThrow(
      SYNC_SUMMARY_CUTOVER_ENV,
    );
  });

  it("rejects options that would widen or misdirect a run", async () => {
    await expect(backfillSyncSummaries(handle.db, { maxBatches: Number.NaN })).rejects.toThrow("maxBatches");
    await expect(backfillSyncSummaries(handle.db, { maxBatches: 0 })).rejects.toThrow("maxBatches");
    await expect(backfillSyncSummaries(handle.db, { workspaceId: "" })).rejects.toThrow("workspaceId");
  });

  it("dry-runs by default: counts per field, changes nothing", async () => {
    const before = await skeleton();
    const data = await handle.db
      .select({ data: syncChanges.data })
      .from(syncChanges)
      .orderBy(asc(syncChanges.id));
    const report = await backfillSyncSummaries(handle.db, {}, cutover);
    expect(report).toMatchObject({ apply: false, scanned: 8, rows: 8, updated: 0, next: null });
    expect(report.fields["document.content"]).toMatchObject({ rows: 5 });
    expect(report.fields["document.content"]!.bytes).toBeGreaterThan(5 * 64);
    expect(report.fields["task.description"]).toMatchObject({ rows: 1 });
    expect(report.fields["comment.body"]).toMatchObject({ rows: 1 });
    expect(report.fields["attachment.filename"]).toMatchObject({ rows: 1 });
    expect(JSON.stringify(report)).not.toContain("Synthetic draft");
    expect(await skeleton()).toEqual(before);
    expect(
      await handle.db.select({ data: syncChanges.data }).from(syncChanges).orderBy(asc(syncChanges.id)),
    ).toEqual(data);
    expect(await bodies()).toEqual({ content: 5, description: 1, body: 1, filename: 1 });
  });

  it("applies in bounded, resumable batches; a second pass changes nothing", async () => {
    const before = await skeleton();
    // Two rows per batch, two batches per run: the first run stops inside the first workspace.
    const run = await backfillSyncSummaries(handle.db, { apply: true, batchSize: 2, maxBatches: 2 }, cutover);
    expect(run.updated).toBe(4);
    expect(run.next).toMatchObject({ workspaceId: first });
    let next = run.next;
    let updated = run.updated;
    while (next) {
      const more = await backfillSyncSummaries(
        handle.db,
        { apply: true, batchSize: 2, maxBatches: 2, resume: next },
        cutover,
      );
      updated += more.updated;
      next = more.next;
    }
    expect(updated).toBe(8);
    expect(await bodies()).toEqual({ content: 0, description: 0, body: 0, filename: 0 });
    // Ids (cursor order), entities, actions, actors, timestamps and facility stamps are untouched.
    expect(await skeleton()).toEqual(before);
    const kept = await handle.db.select().from(syncChanges).where(eq(syncChanges.workspaceId, second));
    expect(kept.find((r) => r.entity === "attachment")).toMatchObject({
      facilityId,
      data: { id: "a", entityType: "purchase_receipt" },
    });
    expect(kept.find((r) => r.entity === "comment")?.data).toEqual({ id: "c", taskId, parentId: null });
    const label = await handle.db.select().from(syncChanges).where(eq(syncChanges.entity, "label"));
    expect(label[0]?.data).toEqual({ name: "Bug", description: "kept" });

    const again = await backfillSyncSummaries(handle.db, { apply: true }, cutover);
    expect(again).toMatchObject({ scanned: 8, rows: 0, updated: 0, fields: {}, next: null });
  });

  it("stores summary rows at write time only after the cutover", async () => {
    const write = (title: string) =>
      handle.db.transaction((tx) =>
        recordChanges(tx, first, null, [
          {
            entity: "document",
            entityId: docId,
            action: "upsert",
            data: { id: docId, title, content: body(7) },
          },
        ]),
      );
    const previous = process.env[SYNC_SUMMARY_CUTOVER_ENV];
    try {
      delete process.env[SYNC_SUMMARY_CUTOVER_ENV];
      const legacy = await write("legacy");
      process.env[SYNC_SUMMARY_CUTOVER_ENV] = "1";
      const summary = await write("summary");
      const rows = await handle.db.select().from(syncChanges).where(eq(syncChanges.entityId, docId));
      expect(rows.find((r) => r.id === legacy)?.data).toHaveProperty("content");
      expect(rows.find((r) => r.id === summary)?.data).toEqual({ id: docId, title: "summary" });
    } finally {
      if (previous === undefined) delete process.env[SYNC_SUMMARY_CUTOVER_ENV];
      else process.env[SYNC_SUMMARY_CUTOVER_ENV] = previous;
    }
  });
});
