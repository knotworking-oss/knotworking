import { describe, expect, it } from "vitest";
import {
  applyChanges,
  getRow,
  summarizeSyncChange,
  summarizeSyncData,
  syncQuerySchema,
  syncSummaryRemovedFields,
  tablesFromRows,
  type SyncChange,
} from "./index";

const body = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Synthetic" }] }],
};
const at = "2026-12-13T00:00:00.000Z";

const document = {
  id: "d1",
  workspaceId: "w1",
  parentId: null,
  teamId: null,
  projectId: "p1",
  title: "Plan",
  icon: null,
  coverUrl: null,
  content: body,
  sortOrder: "a0",
  creatorId: "u1",
  lastEditedById: "u1",
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
};
const task = {
  id: "t1",
  teamId: "team",
  title: "Fix",
  description: body,
  stateId: "s1",
  cycleId: null,
  updatedAt: at,
};
const comment = {
  id: "c1",
  workspaceId: "w1",
  taskId: "t1",
  documentId: null,
  parentId: null,
  authorId: "u1",
  body,
  editedAt: null,
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
};
const attachment = {
  id: "a1",
  uploaderId: "u1",
  taskId: null,
  documentId: null,
  entityType: "purchase_receipt",
  entityId: "r1",
  kind: "photo",
  replacesId: null,
  filename: "synthetic-delivery-note.pdf",
  contentType: "application/pdf",
  size: 42,
  createdAt: at,
  updatedAt: at,
};

const change = (entity: string, data: Record<string, unknown> | null, id = "1"): SyncChange => ({
  id,
  entity: entity as SyncChange["entity"],
  entityId: String(data?.id ?? "x"),
  action: data ? "upsert" : "delete",
  data,
  actorId: "u1",
  createdAt: at,
});

describe("summary sync rows", () => {
  it("leaves document content and task descriptions out of otherwise complete rows", () => {
    const { content: _content, ...meta } = document;
    expect(summarizeSyncData("document", document)).toEqual(meta);
    const { description: _description, ...summary } = task;
    expect(summarizeSyncData("task", task)).toEqual(summary);
  });

  it("turns comments and attachments into invalidations that keep their routing fields", () => {
    expect(summarizeSyncData("comment", comment)).toEqual({
      id: "c1",
      taskId: "t1",
      documentId: null,
      parentId: null,
      authorId: "u1",
      editedAt: null,
      createdAt: at,
      updatedAt: at,
      deletedAt: null,
    });
    const file = summarizeSyncData("attachment", attachment);
    expect(file).toMatchObject({
      taskId: null,
      documentId: null,
      entityType: "purchase_receipt",
      entityId: "r1",
    });
    expect(file).not.toHaveProperty("filename");
    expect(file).not.toHaveProperty("contentType");
    expect(file).not.toHaveProperty("size");
  });

  it("is idempotent and leaves other entities and tombstones untouched", () => {
    const once = summarizeSyncData("document", document);
    expect(summarizeSyncData("document", once)).toBe(once);
    const label = { id: "l1", name: "Bug", description: "kept: not a record body" };
    expect(summarizeSyncData("label", label)).toBe(label);
    const tombstone = change("comment", null);
    expect(summarizeSyncChange(tombstone)).toBe(tombstone);
    expect(syncSummaryRemovedFields("comment", comment)).toEqual(["workspaceId", "body"]);
    expect(syncSummaryRemovedFields("label", label)).toEqual([]);
  });

  it("keeps the change's identity, cursor and action", () => {
    const full = change("comment", comment, "41");
    const summary = summarizeSyncChange(full);
    expect(summary).toMatchObject({
      id: "41",
      entity: "comment",
      entityId: "c1",
      action: "upsert",
      actorId: "u1",
    });
    expect(summary.data).not.toHaveProperty("body");
    expect(full.data).toHaveProperty("body"); // the input is not mutated
  });

  it("replaces, never merges: a summary row drops a body an earlier full row left in the store", () => {
    let tables = tablesFromRows({ document: [document], task: [task] });
    tables = applyChanges(tables, [
      summarizeSyncChange(
        change("document", { ...document, title: "Renamed", updatedAt: "2026-12-14T00:00:00.000Z" }),
      ),
      summarizeSyncChange(change("task", { ...task, stateId: "s2" }, "2")),
    ]);
    expect(getRow(tables, "document", "d1")).toMatchObject({
      title: "Renamed",
      updatedAt: "2026-12-14T00:00:00.000Z",
    });
    expect(getRow(tables, "document", "d1")).not.toHaveProperty("content");
    expect(getRow(tables, "task", "t1")).toMatchObject({ stateId: "s2" });
    expect(getRow(tables, "task", "t1")).not.toHaveProperty("description");
  });

  it("is negotiated: the sync query defaults to the legacy full format", () => {
    expect(syncQuerySchema.parse({}).format).toBe("full");
    expect(syncQuerySchema.parse({ format: "summary" }).format).toBe("summary");
    expect(syncQuerySchema.safeParse({ format: "bodies" }).success).toBe(false);
  });
});
