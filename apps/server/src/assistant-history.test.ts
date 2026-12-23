import { newId } from "@knotworking/core";
import {
  addWorkspaceMember,
  assistantConversations,
  assistantMessages,
  assistantTurns,
  privacyMaintenanceRuns,
  users,
  workspaces,
} from "@knotworking/db";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AssistantHub } from "./assistant-hub";
import { startTurn, updateConversation } from "./services/assistant";
import { privacyMaintenanceDue, runPrivacyMaintenance } from "./services/privacy-maintenance";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const DAY = 86_400_000;
const CHATS = "/v1/workspaces/acme/assistant/conversations";

/** Finding, deleting and expiring stored chats (docs/assistant.md#chat-history). Synthetic text only. */
describe("assistant chat history", () => {
  let ctx: TestCtx;
  let ada: string, marcus: string;
  let adaId: string, marcusId: string;
  let acme: string, other: string;

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const db = ctx.handle.db;
    const idOf = async (email: string) =>
      (await db.select({ id: users.id }).from(users).where(eq(users.email, email)))[0]!.id;
    adaId = await idOf("ada@knotworking.dev");
    marcusId = await idOf("marcus@knotworking.dev");
    acme = (await db.select().from(workspaces).where(eq(workspaces.slug, "acme")))[0]!.id;
    other = (await db.insert(workspaces).values({ slug: "other", name: "Other" }).returning())[0]!.id;
    await addWorkspaceMember(db, other, adaId, "owner");
    const granted = await ctx.req(`/v1/workspaces/acme/members/${marcusId}/module-access/assistant`, {
      method: "PUT",
      cookie: ada,
      json: { level: "write" },
    });
    expect(granted.status).toBe(200);
  }, 60_000);
  afterAll(() => ctx.handle.close());
  beforeEach(async () => {
    await ctx.handle.db.delete(assistantConversations);
    await setRetention(null);
  });

  const setRetention = (days: number | null) =>
    ctx.handle.db
      .update(workspaces)
      .set({ assistantRetentionDays: days })
      .where(inArray(workspaces.id, [acme, other]));
  const addChats = async (
    count: number,
    input: { userId?: string; workspaceId?: string; usedAt?: (i: number) => Date } = {},
  ) => {
    const rows = Array.from({ length: count }, (_, i) => ({
      id: newId(),
      workspaceId: input.workspaceId ?? acme,
      userId: input.userId ?? adaId,
      title: `Synthetic ${i}`,
      updatedAt: input.usedAt?.(i) ?? new Date(Date.now() - i * 1000),
    }));
    await ctx.handle.db.insert(assistantConversations).values(rows);
    await ctx.handle.db
      .insert(assistantMessages)
      .values(rows.map((r) => ({ conversationId: r.id, role: "user" as const, text: "Synthetic prompt" })));
    return rows.map((r) => r.id);
  };
  const list = async (query = "", cookie = ada, path = CHATS) => {
    const res = await ctx.req(`${path}${query}`, { cookie });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      conversations: { id: string }[];
      nextCursor: string | null;
      total: number;
    };
  };
  const everyPage = async (limit: number) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await list(`?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      ids.push(...page.conversations.map((c) => c.id));
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 50);
    return { ids, pages };
  };

  describe("listing", () => {
    it("reaches every retained chat, past the first hundred, newest first", async () => {
      const ids = await addChats(123);
      await addChats(2, { userId: marcusId });
      await addChats(3, { workspaceId: other });
      const first = await list();
      expect(first.conversations).toHaveLength(50);
      expect(first.total).toBe(123);
      expect(await everyPage(50)).toEqual({ ids, pages: 3 });
    });

    it("skips and repeats nothing when chats share a time, or differ by microseconds", async () => {
      const at = new Date("2026-05-01T10:00:00.000Z");
      const ids = await addChats(9, { usedAt: () => at });
      // Postgres keeps microseconds; a cursor rounded to a JS date would lose these.
      for (const [i, id] of ids.slice(0, 4).entries())
        await ctx.handle.db.execute(
          sql`update assistant_conversations set updated_at = updated_at + make_interval(secs => ${(i + 1) / 1e6}) where id = ${id}`,
        );
      for (const limit of [1, 2, 4]) {
        const { ids: seen } = await everyPage(limit);
        expect(seen).toHaveLength(9);
        expect(new Set(seen)).toEqual(new Set(ids));
      }
    });

    it("has no next page when the last one is exactly full, and refuses a bad cursor or limit", async () => {
      await addChats(4);
      expect(await list("?limit=4")).toMatchObject({ nextCursor: null, total: 4 });
      for (const query of [
        "?cursor=nope",
        `?cursor=2026-13-45T10:00:00.000000Z_${newId()}`,
        "?cursor=2026-05-01T10:00:00.000000Z_nope",
        "?limit=0",
        "?limit=101",
      ])
        expect((await ctx.req(`${CHATS}${query}`, { cookie: ada })).status, query).toBe(400);
    });

    it("gives another member's cursor nothing of theirs", async () => {
      await addChats(5);
      const { nextCursor } = await list("?limit=2");
      const page = await list(`?cursor=${encodeURIComponent(nextCursor!)}`, marcus);
      expect(page).toEqual({ conversations: [], nextCursor: null, total: 0 });
    });
  });

  describe("deleting all", () => {
    it("removes the caller's chats and messages here, and nobody else's or in another workspace", async () => {
      const mine = await addChats(120);
      const theirs = await addChats(2, { userId: marcusId });
      const elsewhere = await addChats(3, { workspaceId: other });
      const res = await ctx.req(CHATS, { method: "DELETE", cookie: ada });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: 120 });
      const db = ctx.handle.db;
      const left = (await db.select({ id: assistantConversations.id }).from(assistantConversations)).map(
        (c) => c.id,
      );
      expect(new Set(left)).toEqual(new Set([...theirs, ...elsewhere]));
      expect(
        await db.select().from(assistantMessages).where(inArray(assistantMessages.conversationId, mine)),
      ).toEqual([]);
      expect(await db.select().from(assistantMessages)).toHaveLength(5);
      // Again: nothing left to delete.
      expect(await (await ctx.req(CHATS, { method: "DELETE", cookie: ada })).json()).toEqual({ deleted: 0 });
    });

    it("stops a reply that is still running", async () => {
      const [id] = await addChats(1);
      const messageId = newId(),
        turnId = newId();
      await ctx.handle.db
        .insert(assistantMessages)
        .values({ id: messageId, conversationId: id!, role: "assistant", status: "running" });
      const hub = new AssistantHub(ctx.handle.db, { sweepMs: 0 });
      await hub.startTurn({ turnId, conversationId: id!, userId: adaId, workspaceId: acme, messageId });
      expect(await hub.touch(turnId)).toBe(true);
      expect((await ctx.req(CHATS, { method: "DELETE", cookie: ada })).status).toBe(200);
      expect(await hub.touch(turnId)).toBe(false);
      expect(await hub.ingest(turnId, [{ type: "text", text: "late" }])).toBe(false);
      expect(await ctx.handle.db.select().from(assistantTurns)).toEqual([]);
      hub.stop();
    });
  });

  describe("what a finished reply keeps", () => {
    it("drops successful tool results and keeps inputs and errors", async () => {
      const [id] = await addChats(1);
      const messageId = newId(),
        turnId = newId();
      const db = ctx.handle.db;
      await db
        .insert(assistantMessages)
        .values({ id: messageId, conversationId: id!, role: "assistant", status: "running" });
      const hub = new AssistantHub(db, { sweepMs: 0 });
      await hub.startTurn({ turnId, conversationId: id!, userId: adaId, workspaceId: acme, messageId });
      await hub.ingest(turnId, [
        { type: "tool_use", id: "a", name: "list_staff", input: "{}" },
        { type: "tool_result", id: "a", isError: false, output: "Synthetic Person" },
        { type: "tool_use", id: "b", name: "get_task", input: '{"id":"x"}' },
        { type: "tool_result", id: "b", isError: true, output: "Task not found" },
      ]);
      // Live: a tab that opens the chat now still sees it.
      expect(JSON.stringify(await hub.liveReply(messageId))).toContain("Synthetic Person");
      await hub.ingest(turnId, [{ type: "text", text: "One person." }, { type: "done" }]);
      const [message] = await db.select().from(assistantMessages).where(eq(assistantMessages.id, messageId));
      expect(message!.parts).toEqual([
        { type: "tool", id: "a", name: "list_staff", input: "{}", status: "done" },
        {
          type: "tool",
          id: "b",
          name: "get_task",
          input: '{"id":"x"}',
          status: "error",
          output: "Task not found",
        },
        { type: "text", text: "One person." },
      ]);
      const [turn] = await db.select().from(assistantTurns).where(eq(assistantTurns.id, turnId));
      expect(JSON.stringify(turn!.reply)).not.toContain("Synthetic Person");
      hub.stop();
    });
  });

  describe("retention", () => {
    const old = () => new Date(Date.now() - 100 * DAY);

    it("is 30 days for a workspace that never chose, counted from the last use", async () => {
      const db = ctx.handle.db;
      const [fresh] = await db.insert(workspaces).values({ slug: "fresh", name: "Fresh" }).returning();
      expect(fresh!.assistantRetentionDays).toBe(30);
      const usedDaysAgo = (days: number) => () => new Date(Date.now() - days * DAY);
      const [kept] = await addChats(1, { workspaceId: fresh!.id, usedAt: usedDaysAgo(29) });
      await addChats(1, { workspaceId: fresh!.id, usedAt: usedDaysAgo(31) });
      expect(await runPrivacyMaintenance(db, { workspaceId: fresh!.id })).toMatchObject({
        assistantChats: 1,
      });
      const left = await db
        .select({ id: assistantConversations.id })
        .from(assistantConversations)
        .where(eq(assistantConversations.workspaceId, fresh!.id));
      expect(left).toEqual([{ id: kept }]);
      await db.delete(workspaces).where(eq(workspaces.id, fresh!.id));
    });

    it("can be switched off: then no chat expires, however old", async () => {
      const ids = await addChats(2, { usedAt: () => new Date("2020-01-01T00:00:00Z") });
      expect((await privacyMaintenanceDue(ctx.handle.db, acme)).assistantChats).toBe(0);
      await runPrivacyMaintenance(ctx.handle.db, { workspaceId: acme });
      expect((await list()).conversations.map((c) => c.id).sort()).toEqual([...ids].sort());
    });

    it("is set by owners and admins only, within bounds, and shown to everyone", async () => {
      const patch = (cookie: string, assistantRetentionDays: unknown) =>
        ctx.req("/v1/workspaces/acme/settings", {
          method: "PATCH",
          cookie,
          json: { assistantRetentionDays },
        });
      expect((await patch(marcus, 3)).status).toBe(403);
      for (const bad of [0, -1, 1.5, 3651, "3"]) expect((await patch(ada, bad)).status, `${bad}`).toBe(400);
      expect((await (await patch(ada, 3)).json()).assistantRetentionDays).toBe(3);
      const seen = await (await ctx.req("/v1/workspaces/acme/settings", { cookie: marcus })).json();
      expect(seen.assistantRetentionDays).toBe(3);
      expect((await (await patch(ada, null)).json()).assistantRetentionDays).toBeNull();
    });

    it("treats an expired chat as gone before the worker has run", async () => {
      const [expired] = await addChats(1, { usedAt: old });
      const [kept] = await addChats(1);
      await setRetention(90);
      expect(await list()).toMatchObject({ conversations: [{ id: kept }], total: 1 });
      expect((await ctx.req(`${CHATS}/${expired}`, { cookie: ada })).status).toBe(404);
      const send = await ctx.req(`${CHATS}/${expired}/messages`, {
        method: "POST",
        cookie: ada,
        json: { text: "hi" },
      });
      expect(send.status).toBe(404);
      expect((await ctx.req(`${CHATS}/${kept}`, { cookie: ada })).status).toBe(200);
    });

    it("deletes every member's expired chats with their messages, in batches, in this workspace only", async () => {
      const db = ctx.handle.db;
      await addChats(5, { usedAt: old });
      await addChats(2, { usedAt: old, userId: marcusId });
      const kept = await addChats(2);
      const elsewhere = await addChats(1, { usedAt: old, workspaceId: other });
      await db.update(workspaces).set({ assistantRetentionDays: 90 }).where(eq(workspaces.id, acme));
      expect((await privacyMaintenanceDue(db, acme)).assistantChats).toBe(7);

      const partial = await runPrivacyMaintenance(db, { workspaceId: acme, chatBatch: 2, maxBatches: 2 });
      expect(partial).toMatchObject({ assistantChats: 4, backlog: 1 });
      const rest = await runPrivacyMaintenance(db, { workspaceId: acme, chatBatch: 2 });
      expect(rest).toMatchObject({ assistantChats: 3, backlog: 0 });
      expect(await runPrivacyMaintenance(db)).toMatchObject({ assistantChats: 0, failed: 0 });

      const left = (await db.select({ id: assistantConversations.id }).from(assistantConversations)).map(
        (c) => c.id,
      );
      expect(new Set(left)).toEqual(new Set([...kept, ...elsewhere]));
      expect(await db.select().from(assistantMessages)).toHaveLength(3);
      const [run] = await db
        .select()
        .from(privacyMaintenanceRuns)
        .where(eq(privacyMaintenanceRuns.workspaceId, acme));
      expect(run).toMatchObject({ assistantChatsDeleted: 0, drained: true });
    });

    it("answers 404, not 500, when the chat is deleted between opening it and using it", async () => {
      const [id] = await addChats(1);
      const db = ctx.handle.db;
      const [row] = await db.select().from(assistantConversations).where(eq(assistantConversations.id, id!));
      await db.delete(assistantConversations).where(eq(assistantConversations.id, id!));
      await expect(startTurn(db, row!, "hi", null)).rejects.toMatchObject({ status: 404 });
      await expect(updateConversation(db, row!, { title: "Renamed" })).rejects.toMatchObject({ status: 404 });
    });
  });
});
