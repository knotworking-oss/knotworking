import {
  newId,
  summarizeSyncChange,
  summarizeSyncData,
  type ModuleAccessMap,
  type SyncChange,
} from "@knotworking/core";
import { syncChanges } from "@knotworking/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filterChangesByModule } from "./services/redact";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
const text = (t: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: t }] }],
});
const BODY_FIELDS = ["content", "description", "body", "filename", "contentType", "size"];

describe("summary sync format", () => {
  let ctx: TestCtx;
  let ada: string; // owner
  let marcus: string; // member
  let marcusId: string;
  let workspaceId: string;
  let taskId: string;

  const json = async (path: string, cookie = ada) => {
    const res = await ctx.req(path, { cookie });
    expect(res.status, path).toBe(200);
    return res.json();
  };
  /** Every page of the feed after `after`, in one list. */
  const feed = async (after: string, format?: "full" | "summary", cookie = ada) => {
    const changes: SyncChange[] = [];
    for (let cursor = after; ;) {
      const page = await json(
        `${WS}/sync?after=${cursor}&limit=1000${format ? `&format=${format}` : ""}`,
        cookie,
      );
      changes.push(...page.changes);
      if (!page.hasMore) return changes;
      cursor = page.cursor;
    }
  };
  /** The workspace's current cursor, as a bootstrap reports it. */
  const latest = async () => (await json(`${WS}/bootstrap`)).cursor as string;
  const bodyKeys = (changes: SyncChange[]) =>
    changes.flatMap((c) => BODY_FIELDS.filter((f) => c.data && f in c.data).map((f) => `${c.entity}.${f}`));

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await json(`${WS}/bootstrap`);
    workspaceId = boot.workspace.id;
    taskId = boot.tasks[0].id;
    marcusId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
  }, 60_000);
  afterAll(() => ctx.handle.close());

  it("leaves document, task, comment and attachment bodies out; the legacy feed is unchanged", async () => {
    const after = await latest();
    const doc = await (
      await ctx.req(`${WS}/documents`, {
        method: "POST",
        cookie: ada,
        json: { title: "Plan", content: text("Secret plan") },
      })
    ).json();
    expect(
      (
        await ctx.req(`${WS}/documents/${doc.id}`, {
          method: "PATCH",
          cookie: ada,
          json: { content: text("Plan v2") },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await ctx.req(`${WS}/tasks/${taskId}`, {
          method: "PATCH",
          cookie: ada,
          json: { description: text("Steps") },
        })
      ).status,
    ).toBe(200);
    const comment = await (
      await ctx.req(`${WS}/tasks/${taskId}/comments`, {
        method: "POST",
        cookie: marcus,
        json: { body: text("Note") },
      })
    ).json();
    // An attachment row as the upload path records it (the upload itself is covered elsewhere).
    const attachmentId = newId();
    await ctx.handle.db.insert(syncChanges).values({
      workspaceId,
      entity: "attachment",
      entityId: attachmentId,
      action: "upsert",
      data: {
        id: attachmentId,
        taskId,
        documentId: null,
        entityType: null,
        entityId: null,
        filename: "synthetic.png",
        contentType: "image/png",
        size: 3,
      },
    });
    await ctx.req(`${WS}/comments/${comment.id}`, { method: "DELETE", cookie: marcus });

    const legacy = await feed(after);
    const explicit = await feed(after, "full");
    const summary = await feed(after, "summary");
    expect(explicit).toEqual(legacy);
    expect(bodyKeys(legacy)).toEqual(
      expect.arrayContaining(["document.content", "task.description", "comment.body", "attachment.filename"]),
    );
    expect(bodyKeys(summary)).toEqual([]);
    // Same changes, in the same order, with the same identity and actions: only the data shrinks.
    expect(summary).toEqual(legacy.map(summarizeSyncChange));
    expect(summary.map((c) => [c.id, c.entity, c.entityId, c.action])).toEqual(
      legacy.map((c) => [c.id, c.entity, c.entityId, c.action]),
    );
    const docRow = summary.find((c) => c.entity === "document" && c.entityId === doc.id)!;
    expect(docRow.data).toMatchObject({ id: doc.id, title: "Plan", sortOrder: expect.any(String) });
    expect(summary.find((c) => c.entity === "comment" && c.action === "upsert")?.data).toMatchObject({
      id: comment.id,
      taskId,
      parentId: null,
      authorId: marcusId,
    });
    expect(summary.find((c) => c.entity === "comment" && c.action === "delete")?.data).toBeNull();
    expect(summary.find((c) => c.entity === "attachment")?.data).toEqual(
      expect.objectContaining({ id: attachmentId, taskId, documentId: null }),
    );
    expect((await ctx.req(`${WS}/sync?after=${after}&format=bodies`, { cookie: ada })).status).toBe(400);
  });

  it("keeps the editor's precondition: summary updatedAt guards saves, conflicts return the body", async () => {
    const after = await latest();
    const doc = await (
      await ctx.req(`${WS}/documents`, {
        method: "POST",
        cookie: ada,
        json: { title: "Draft", content: text("Mine") },
      })
    ).json();
    const seen = (await feed(after, "summary")).find((c) => c.entityId === doc.id)!.data!;
    expect(seen).not.toHaveProperty("content");
    // The body comes from the authorised document endpoint, with the same version as the summary row.
    const detail = await json(`${WS}/documents/${doc.id}`);
    expect(detail).toMatchObject({ updatedAt: seen.updatedAt, content: text("Mine") });
    const saved = await ctx.req(`${WS}/documents/${doc.id}`, {
      method: "PATCH",
      cookie: ada,
      json: { content: text("Theirs"), expectedUpdatedAt: seen.updatedAt },
    });
    expect(saved.status).toBe(200);
    const stale = await ctx.req(`${WS}/documents/${doc.id}`, {
      method: "PATCH",
      cookie: ada,
      json: { content: text("Mine again"), expectedUpdatedAt: seen.updatedAt },
    });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(await stale.json())).toContain("Theirs");
  });

  it("still applies module and facility filtering to summary rows", async () => {
    // A facility the member can't see: stamped rows (and an unstamped file on a scoped record) stay hidden.
    const create = (code: string) =>
      ctx.req(`${WS}/facilities`, {
        method: "POST",
        cookie: ada,
        json: { code, name: code, kind: "factory" },
      });
    const leeds = (await (await create("sumleeds")).json()).id;
    const york = (await (await create("sumyork")).json()).id;
    expect(
      (
        await ctx.req(`${WS}/members/${marcusId}/facility-access`, {
          method: "PUT",
          cookie: ada,
          json: {
            scope: "selected",
            facilities: [{ facilityId: leeds, cap: "full" }],
            defaultFacilityId: leeds,
          },
        })
      ).status,
    ).toBe(200);
    const after = await latest();
    // Task files (readable by the member's modules) stamped with each facility, and an unstamped
    // file on a facility-scoped module record.
    const file = (id: string, onTask = true) => ({
      id,
      taskId: onTask ? taskId : null,
      documentId: null,
      entityType: onTask ? null : "purchase_receipt",
      entityId: onTask ? null : newId(),
      filename: `${id}.pdf`,
      contentType: "application/pdf",
      size: 1,
    });
    const [visible, hidden, unstamped] = [newId(), newId(), newId()];
    await ctx.handle.db.insert(syncChanges).values([
      {
        workspaceId,
        entity: "attachment",
        entityId: visible,
        action: "upsert",
        data: file(visible),
        facilityId: leeds,
      },
      {
        workspaceId,
        entity: "attachment",
        entityId: hidden,
        action: "upsert",
        data: file(hidden),
        facilityId: york,
      },
      {
        workspaceId,
        entity: "attachment",
        entityId: unstamped,
        action: "upsert",
        data: file(unstamped, false),
        facilityId: null,
      },
    ]);
    const ids = (changes: SyncChange[]) =>
      changes.filter((c) => c.entity === "attachment").map((c) => c.entityId);
    for (const format of ["full", "summary"] as const) {
      expect(ids(await feed(after, format, marcus)), format).toEqual([visible]);
      expect(ids(await feed(after, format, ada)), format).toEqual([visible, hidden, unstamped]);
    }
    expect(bodyKeys(await feed(after, "summary", marcus))).toEqual([]);

    // Module filtering reads only routing fields, which summary rows keep: it drops the same rows.
    const rows: SyncChange[] = [
      { entity: "document", data: { id: "d", title: "T", content: text("x") } },
      { entity: "task", data: { id: "t", title: "T", description: text("x") } },
      { entity: "comment", data: { id: "c", taskId: "t", body: text("x") } },
      { entity: "attachment", data: { id: "a", documentId: "d", filename: "x.png" } },
      { entity: "attachment", data: { id: "b", taskId: "t", filename: "x.png" } },
    ].map((r, i) => ({
      id: String(i + 1),
      entity: r.entity as SyncChange["entity"],
      entityId: r.data.id,
      action: "upsert" as const,
      data: r.data,
      actorId: null,
      createdAt: new Date(0).toISOString(),
    }));
    const summaries = rows.map(summarizeSyncChange);
    const scopes: ModuleAccessMap[] = [
      { tasks: "none", docs: "read" },
      { tasks: "read", docs: "none" },
      { tasks: "none", docs: "none" },
    ];
    for (const modules of scopes) {
      expect(filterChangesByModule(modules, summaries).map((c) => c.id)).toEqual(
        filterChangesByModule(modules, rows).map((c) => c.id),
      );
    }
    await ctx.req(`${WS}/members/${marcusId}/facility-access`, {
      method: "PUT",
      cookie: ada,
      json: { scope: "all" },
    });
  });

  it("re-runs the 103-body reproduction: the summary feed returns no bodies (storage keeps them until cutover)", async () => {
    const after = await latest();
    const draft = (n: number) => text(`Synthetic draft ${n} ${"x".repeat(1024)}`);
    const created = await ctx.req(`${WS}/documents`, {
      method: "POST",
      cookie: ada,
      json: { title: "Reproduction", content: draft(0) },
    });
    expect(created.status).toBe(201);
    const { id } = await created.json();
    for (let n = 1; n <= 102; n++) {
      const res = await ctx.req(`${WS}/documents/${id}`, {
        method: "PATCH",
        cookie: ada,
        json: { content: draft(n) },
      });
      expect(res.status).toBe(200);
    }
    expect((await ctx.req(`${WS}/documents/${id}`, { method: "DELETE", cookie: ada })).status).toBe(204);
    expect((await ctx.req(`${WS}/documents/${id}`, { cookie: ada })).status).toBe(404);

    const mine = (changes: SyncChange[]) =>
      changes.filter((c) => c.entity === "document" && c.entityId === id);
    const summary = mine(await feed(after, "summary"));
    expect(summary.filter((c) => c.action === "upsert")).toHaveLength(103);
    expect(summary.filter((c) => c.action === "delete")).toHaveLength(1);
    expect(summary.filter((c) => c.data && "content" in c.data)).toHaveLength(0);
    expect(JSON.stringify(summary)).not.toContain("Synthetic draft");

    // Legacy clients still get every body, and the log still stores them: the backfill and
    // write-time projection only run after the cutover (docs/plans/sync-retention.md).
    expect(mine(await feed(after)).filter((c) => c.data && "content" in c.data)).toHaveLength(103);
    const [stored] = await ctx.handle.db
      .select({
        bodies: sql<number>`count(*) filter (where ${syncChanges.data} ? 'content')`.mapWith(Number),
      })
      .from(syncChanges)
      .where(and(eq(syncChanges.entity, "document"), eq(syncChanges.entityId, id)));
    expect(stored!.bodies).toBe(103);
    expect(summarizeSyncData("document", { id, content: draft(1) })).toEqual({ id });
  }, 120_000);
});
