import { summarizeSyncChange, type SyncChange, type SyncPage } from "@knotworking/core";
import { describe, expect, it, vi } from "vitest";
import type { Bootstrap } from "./api";
import { projectBootstrap } from "./sync-model";

const sync = vi.hoisted(() => ({ queries: [] as unknown[], pages: [] as unknown[] }));
vi.mock("./auth-client", () => ({
  ApiError: class extends Error {},
  unwrap: (value: unknown) => value,
  browserApi: () => ({
    v1: {
      workspaces: {
        ":slug": {
          sync: {
            $get: async ({ query }: { query: unknown }) => {
              sync.queries.push(query);
              return sync.pages.shift() ?? { changes: [], cursor: "1", hasMore: false };
            },
          },
        },
      },
    },
  }),
}));

const { WorkspaceSync } = await import("./workspace-sync");

const at = "2026-12-13T00:00:00.000Z";
const body = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Synthetic" }] }],
};
const doc = {
  id: "d1",
  workspaceId: "w1",
  parentId: null,
  teamId: null,
  projectId: null,
  title: "Plan",
  icon: null,
  coverUrl: null,
  sortOrder: "a0",
  creatorId: "u1",
  lastEditedById: "u1",
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
};
const task = {
  id: "t1",
  workspaceId: "w1",
  teamId: "team",
  title: "Fix",
  stateId: "s1",
  sortOrder: "a0",
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
};
const boot = {
  cursor: "0",
  documents: [],
  tasks: [],
  taskLabels: [],
  workflowStates: [],
} as unknown as Bootstrap;

const upsert = (id: string, entity: string, data: Record<string, unknown>): SyncChange => ({
  id,
  entity: entity as SyncChange["entity"],
  entityId: String(data.id),
  action: "upsert",
  data,
  actorId: "u1",
  createdAt: at,
});

describe("summary sync in the web client", () => {
  it("asks /sync for the summary format", async () => {
    const live = new WorkspaceSync("acme", boot, () => {});
    await live.store.pull();
    expect(sync.queries).toEqual([{ after: "0", format: "summary" }]);
  });

  it("projects summary rows like bootstrap rows and keeps no body from an earlier full row", async () => {
    sync.pages.push(
      {
        changes: [
          upsert("1", "document", { ...doc, content: body }),
          upsert("2", "task", { ...task, description: body }),
        ],
        cursor: "2",
        hasMore: true,
      } satisfies SyncPage,
      {
        changes: [
          summarizeSyncChange(upsert("3", "document", { ...doc, title: "Renamed", content: body })),
          summarizeSyncChange(upsert("4", "task", { ...task, stateId: "s2", description: body })),
          summarizeSyncChange(upsert("5", "comment", { id: "c1", taskId: "t1", parentId: null, body })),
        ],
        cursor: "5",
        hasMore: false,
      } satisfies SyncPage,
    );
    const live = new WorkspaceSync("acme", boot, () => {});
    await live.store.pull();
    const tables = live.store.getConfirmed();
    for (const [entity, id] of [
      ["document", "d1"],
      ["task", "t1"],
      ["comment", "c1"],
    ] as const) {
      const row = tables[entity]?.get(id);
      expect(row, entity).toBeDefined();
      expect(row).not.toHaveProperty("content");
      expect(row).not.toHaveProperty("description");
      expect(row).not.toHaveProperty("body");
    }
    expect(tables.comment?.get("c1")).toMatchObject({ taskId: "t1" });
    const snapshot = projectBootstrap(tables, boot, live.store.cursor);
    expect(snapshot.documents).toEqual([
      expect.objectContaining({ id: "d1", title: "Renamed", updatedAt: at }),
    ]);
    expect(snapshot.tasks).toEqual([expect.objectContaining({ id: "t1", stateId: "s2", labelIds: [] })]);
    expect(snapshot.cursor).toBe("5");
  });
});
