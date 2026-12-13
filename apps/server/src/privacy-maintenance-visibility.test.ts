import { newId } from "@knotworking/core";
import {
  attendanceKioskRejections,
  attendanceRollCallEntries,
  attendanceVisits,
  notifications,
  users,
  workspaces,
} from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signOutVisitorByName } from "./services/attendance";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const WS = "/v1/workspaces/acme";
const DAY = 86_400_000;

/**
 * A visit, refused visitor entry or arrival notification past visitor retention, but not yet deleted
 * by privacy maintenance, never surfaces and can't be changed (audit M1). Synthetic names only.
 */
describe("visitor data past retention, before privacy maintenance runs", () => {
  let ctx: TestCtx;
  let ada: string;
  let adaId: string;
  let workspaceId: string;
  let facilityId: string;
  const expiredAt = new Date(Date.now() - 25 * 31 * DAY);
  const ids: Record<string, string> = {};

  const call = (method: string, path: string, json?: unknown) =>
    ctx.req(`${WS}${path}`, { method, json, cookie: ada });
  const ok = async (res: Awaited<ReturnType<typeof call>>, status = 200) => {
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    const db = ctx.handle.db;
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.slug, "acme"));
    workspaceId = ws!.id;
    facilityId = ws!.primaryFacilityId;
    adaId = (await db.select().from(users).where(eq(users.email, "ada@knotworking.dev")))[0]!.id;
    const [expired, fresh] = await db
      .insert(attendanceVisits)
      .values([
        { workspaceId, facilityId, firstName: "Expired", lastName: "Ghostvisitor", signedInAt: expiredAt },
        {
          workspaceId,
          facilityId,
          firstName: "Fresh",
          lastName: "Guestvisitor",
          signedInAt: new Date(Date.now() - 3_600_000),
        },
      ])
      .returning();
    ids.expired = expired!.id;
    ids.fresh = fresh!.id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("keeps an expired open visit off the on-site register, the Defence overview and a new roll call", async () => {
    const onSite = JSON.stringify(
      await ok(await call("GET", `/attendance/on-site?facilityId=${facilityId}`)),
    );
    expect(onSite).toContain("Guestvisitor");
    expect(onSite).not.toContain("Ghostvisitor");

    const overview = await ok(await call("GET", "/defence/overview"));
    const names = overview.visitors.onSite.map((v: { name: string }) => v.name);
    expect(names).toContain("Fresh Guestvisitor");
    expect(names).not.toContain("Expired Ghostvisitor");

    const call_ = await ok(await call("POST", "/attendance/roll-calls", { kind: "drill", facilityId }), 201);
    const entries = await ctx.handle.db
      .select()
      .from(attendanceRollCallEntries)
      .where(eq(attendanceRollCallEntries.rollCallId, call_.id));
    expect(entries.map((e) => e.name)).toContain("Fresh Guestvisitor");
    expect(entries.map((e) => e.name)).not.toContain("Expired Ghostvisitor");
    expect(entries.some((e) => e.visitId === ids.expired)).toBe(false);
    await ok(await call("POST", `/attendance/roll-calls/${call_.id}/end`, {}));
  });

  it("treats an expired visit as gone when it is read or signed out", async () => {
    expect((await call("GET", `/attendance/visits/${ids.expired}`)).status).toBe(404);
    expect((await call("POST", `/attendance/visits/${ids.expired}/sign-out`)).status).toBe(404);
    await expect(
      signOutVisitorByName(
        ctx.handle.db,
        workspaceId,
        { facilityId, deviceId: null },
        { firstName: "Expired", lastName: "Ghostvisitor" },
      ),
    ).rejects.toMatchObject({ code: "visitor_not_found" });
    const [still] = await ctx.handle.db
      .select()
      .from(attendanceVisits)
      .where(eq(attendanceVisits.id, ids.expired!));
    expect(still!.signedOutAt).toBeNull();
    // A visit inside retention still signs out.
    await ok(await call("POST", `/attendance/visits/${ids.fresh}/sign-out`));
  });

  it("hides expired refused visitor entries, and refuses to dismiss them", async () => {
    const rejection = (type: string, at: Date, detail: string | null) => ({
      workspaceId,
      facilityId,
      clientId: newId(),
      type,
      at,
      code: type.startsWith("visitor") ? "visitor_not_found" : "pin_invalid",
      message: "Synthetic refusal",
      detail,
    });
    const [expired, fresh, clock] = await ctx.handle.db
      .insert(attendanceKioskRejections)
      .values([
        rejection("visitor_in", expiredAt, "Visitor Expired Rejectedvisitor"),
        rejection("visitor_out", new Date(Date.now() - DAY), "Visitor Fresh Rejectedvisitor"),
        rejection("clock_in", expiredAt, null),
      ])
      .returning();
    const { rejections } = await ok(await call("GET", "/attendance/kiosk-rejections?include=all"));
    const shown = rejections.map((r: { id: string }) => r.id);
    expect(shown).toEqual(expect.arrayContaining([fresh!.id, clock!.id]));
    expect(shown).not.toContain(expired!.id);
    expect(JSON.stringify(rejections)).not.toContain("Expired Rejectedvisitor");
    expect((await call("POST", `/attendance/kiosk-rejections/${expired!.id}/dismiss`)).status).toBe(404);
    expect((await call("POST", `/attendance/kiosk-rejections/${fresh!.id}/dismiss`)).status).toBe(200);
  });

  it("hides expired visitor arrival notifications from the Inbox and the unread count", async () => {
    const unread = async () => (await ok(await call("GET", "/notifications/unread-count"))).unreadCount;
    const before = await unread();
    const arrival = (title: string, createdAt: Date) => ({
      workspaceId,
      userId: adaId,
      type: "visitor_arrived" as const,
      data: { title },
      createdAt,
    });
    const [expired, fresh] = await ctx.handle.db
      .insert(notifications)
      .values([arrival("Expired Arrivalvisitor", expiredAt), arrival("Fresh Arrivalvisitor", new Date())])
      .returning();
    expect(await unread()).toBe(before + 1);
    const inbox = await ok(await call("GET", "/notifications?limit=100"));
    const shown = inbox.notifications.map((n: { id: string }) => n.id);
    expect(shown).toContain(fresh!.id);
    expect(shown).not.toContain(expired!.id);
    expect(inbox.unreadCount).toBe(before + 1);
  });
});
