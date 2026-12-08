import { newId, type NotificationType } from "@knotworking/core";
import { bookings, notifications, syncChanges } from "@knotworking/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isBookingOverlap } from "./services/bookings";
import { makeApp, signIn, type TestCtx } from "./test-utils";

const modules = ["tasks", "calendar", "assets", "bookings"] as const;
const HOUR = 3_600_000;

describe("bookings", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let workspaceId: string;
  let ownerId: string;
  let memberId: string;
  /** 09:00 UTC three days from now: inside every booking window used here. */
  const base = new Date(Date.now() + 3 * 86_400_000);
  base.setUTCHours(9, 0, 0, 0);
  const at = (hours: number) => new Date(base.getTime() + hours * HOUR).toISOString();
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
  const created = async (res: Awaited<ReturnType<typeof call>>) => {
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json();
  };
  const notificationsOf = (userId: string, type: NotificationType) =>
    ctx.handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.type, type)));

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, activeModules: [...modules] });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
    const boot = await (await call("/bootstrap")).json();
    workspaceId = boot.workspace.id;
    ownerId = boot.users.find((u: { email: string }) => u.email === "ada@knotworking.dev").id;
    memberId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("lets managers keep resources, linked to an asset only while Assets is on", async () => {
    const room = { name: "Board room", kind: "room", capacity: 10 };
    expect((await call("/bookings/resources", "POST", room, member)).status).toBe(403);
    const made = await created(await call("/bookings/resources", "POST", room));
    expect(made).toMatchObject({
      name: "Board room",
      status: "active",
      requiresApproval: false,
      asset: null,
    });

    const asset = await created(
      await call("/assets", "POST", { kind: "vehicle", name: "Van 1", code: "VAN-1" }),
    );
    const van = await created(
      await call("/bookings/resources", "POST", { name: "Van", kind: "vehicle", assetId: asset.id }),
    );
    expect(van.asset).toMatchObject({ id: asset.id, code: "VAN-1" });
    const again = await call("/bookings/resources", "POST", {
      name: "Van again",
      kind: "vehicle",
      assetId: asset.id,
    });
    expect(again.status).toBe(409);
    expect((await again.json()).error.code).toBe("asset_taken");
    // Members can read bookings but not the asset register: the link's id stays, the asset doesn't.
    const seen = await (await call(`/bookings/resources/${van.id}`, "GET", undefined, member)).json();
    expect(seen).toMatchObject({ assetId: asset.id, asset: null });

    // With Assets off, linking is refused.
    expect(
      (await call("/module-settings", "PATCH", { modules: modules.filter((m) => m !== "assets") })).status,
    ).toBe(200);
    const off = await call("/bookings/resources", "POST", {
      name: "Van 2",
      kind: "vehicle",
      assetId: asset.id,
    });
    expect(off.status).toBe(404);
    expect((await off.json()).error.code).toBe("module_inactive");
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);

    const stale = await call(`/bookings/resources/${made.id}`, "PATCH", {
      name: "Boardroom",
      expectedRevision: 9,
    });
    expect(stale.status).toBe(409);
    const renamed = await call(`/bookings/resources/${made.id}`, "PATCH", {
      name: "Boardroom",
      expectedRevision: 1,
    });
    expect((await renamed.json()).revision).toBe(2);
    const listed = await (await call("/bookings/resources?q=boardroom")).json();
    expect(listed.resources.map((r: { id: string }) => r.id)).toEqual([made.id]);
  });

  it("never double-books a resource, keeping its buffer", async () => {
    const room = await created(
      await call("/bookings/resources", "POST", { name: "Room A", kind: "room", bufferMinutes: 15 }),
    );
    const book = (startsAt: string, endsAt: string, cookie = member) =>
      call("/bookings", "POST", { resourceId: room.id, title: "Sync", startsAt, endsAt }, cookie);
    const first = await created(await book(at(0), at(1)));
    expect(first).toMatchObject({ status: "confirmed", bookedBy: memberId, resourceName: "Room A" });

    const overlap = await book(at(0.5), at(1.5));
    expect(overlap.status).toBe(409);
    expect(await overlap.json()).toMatchObject({
      error: { code: "booking_conflict", details: { bookingId: first.id } },
    });
    // Touching is fine without a buffer, but this room keeps 15 minutes between bookings.
    expect((await book(at(1), at(2))).status).toBe(409);
    await created(await book(at(1.25), at(2)));
    // Managers are bound by overlap and the buffer too.
    expect((await book(at(-0.5), at(0.1), owner)).status).toBe(409);

    // Two people racing for the same slot: exactly one wins.
    const race = await Promise.all([book(at(5), at(6)), book(at(5.5), at(6.5), owner)]);
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);

    // A cancelled booking frees its slot.
    const cancelled = await call(`/bookings/${first.id}/cancel`, "POST", {}, member);
    expect((await cancelled.json()).status).toBe("cancelled");
    await created(await book(at(0), at(1)));
  });

  it("refuses overlapping writes at the database level too", async () => {
    const room = await created(await call("/bookings/resources", "POST", { name: "Room B", kind: "room" }));
    await created(
      await call("/bookings", "POST", {
        resourceId: room.id,
        title: "Held",
        startsAt: at(10),
        endsAt: at(12),
      }),
    );
    const direct = (startsAt: string, endsAt: string, status: "confirmed" | "pending" | "cancelled") =>
      ctx.handle.db.insert(bookings).values({
        id: newId(),
        workspaceId,
        resourceId: room.id,
        title: "Direct",
        startsAt: new Date(startsAt),
        endsAt: new Date(endsAt),
        status,
      });
    const refused = await direct(at(11), at(13), "pending").then(
      () => null,
      (err: unknown) => err,
    );
    expect(isBookingOverlap(refused)).toBe(true);
    // Cancelled rows don't hold the slot, and the end must come after the start.
    await direct(at(11), at(13), "cancelled");
    await expect(direct(at(14), at(14), "confirmed")).rejects.toThrow();
    await direct(at(12), at(13), "confirmed");
  });

  it("applies a resource's rules to members, not to managers", async () => {
    const room = await created(
      await call("/bookings/resources", "POST", {
        name: "Focus pod",
        kind: "room",
        minDurationMinutes: 30,
        maxDurationMinutes: 120,
        maxAdvanceDays: 7,
      }),
    );
    const book = (startsAt: string, endsAt: string, cookie = member) =>
      call("/bookings", "POST", { resourceId: room.id, title: "Focus", startsAt, endsAt }, cookie);
    const code = async (res: Awaited<ReturnType<typeof call>>) => (await res.json()).error?.code;
    expect(await code(await book(at(20), at(20.25)))).toBe("booking_too_short");
    expect(await code(await book(at(20), at(23)))).toBe("booking_too_long");
    expect(await code(await book(at(24 * 8), at(24 * 8 + 1)))).toBe("booking_too_far_ahead");
    const past = new Date(Date.now() - 2 * HOUR).toISOString();
    expect(await code(await book(past, new Date(Date.now() + HOUR).toISOString()))).toBe(
      "booking_in_the_past",
    );
    await created(await book(at(24 * 8), at(24 * 8 + 3), owner));
    // Only managers book for someone else.
    expect(
      (
        await call(
          "/bookings",
          "POST",
          { resourceId: room.id, title: "For Ada", startsAt: at(30), endsAt: at(31), bookedById: ownerId },
          member,
        )
      ).status,
    ).toBe(403);
  });

  it("holds bookings that need approval until a manager decides, and tells people", async () => {
    const van = await created(
      await call("/bookings/resources", "POST", {
        name: "Pool car",
        kind: "vehicle",
        requiresApproval: true,
      }),
    );
    const pending = await created(
      await call(
        "/bookings",
        "POST",
        {
          resourceId: van.id,
          title: "Site visit",
          startsAt: at(40),
          endsAt: at(44),
          notes: "Gate code 1234",
        },
        member,
      ),
    );
    expect(pending.status).toBe("pending");
    const asked = await notificationsOf(ownerId, "booking_approval_requested");
    expect(asked.map((n) => n.data.subjectId)).toContain(pending.id);
    // Pending holds the slot.
    const clash = await call("/bookings", "POST", {
      resourceId: van.id,
      title: "Other",
      startsAt: at(41),
      endsAt: at(42),
    });
    expect(clash.status).toBe(409);

    const awaiting = await (await call("/bookings?awaitingDecision=true")).json();
    expect(awaiting.bookings.map((b: { id: string }) => b.id)).toContain(pending.id);
    expect((await call("/bookings?awaitingDecision=true", "GET", undefined, member)).status).toBe(403);
    expect((await call(`/bookings/${pending.id}/approve`, "POST", {}, member)).status).toBe(403);

    const approved = await (await call(`/bookings/${pending.id}/approve`, "POST", { note: "Fine" })).json();
    expect(approved).toMatchObject({ status: "confirmed", decidedBy: ownerId, decisionNote: "Fine" });
    expect((await call(`/bookings/${pending.id}/approve`, "POST", {})).status).toBe(409);
    const decided = await notificationsOf(memberId, "booking_decided");
    expect(decided.find((n) => n.data.subjectId === pending.id)?.data).toMatchObject({
      stateName: "confirmed",
    });

    // Moving it sends it back for approval; rejecting frees the slot.
    const moved = await call(
      `/bookings/${pending.id}`,
      "PATCH",
      { startsAt: at(45), endsAt: at(47), expectedRevision: approved.revision },
      member,
    );
    expect((await moved.json()).status).toBe("pending");
    const rejected = await (await call(`/bookings/${pending.id}/reject`, "POST", {})).json();
    expect(rejected.status).toBe("rejected");
    await created(
      await call("/bookings", "POST", {
        resourceId: van.id,
        title: "Other",
        startsAt: at(45),
        endsAt: at(46),
      }),
    );

    // Sync carries times and status, never notes or the title.
    const [logged] = await ctx.handle.db
      .select()
      .from(syncChanges)
      .where(and(eq(syncChanges.entity, "booking"), eq(syncChanges.entityId, pending.id)));
    expect(logged?.data).toMatchObject({ resourceId: van.id, bookedBy: memberId });
    expect(JSON.stringify(logged?.data)).not.toContain("Gate code");
    expect(JSON.stringify(logged?.data)).not.toContain("Site visit");
  });

  it("lets the booker or a manager change and cancel, and tells the booker when a manager cancels", async () => {
    const room = await created(await call("/bookings/resources", "POST", { name: "Room C", kind: "room" }));
    const mine = await created(
      await call(
        "/bookings",
        "POST",
        { resourceId: room.id, title: "Retro", startsAt: at(50), endsAt: at(51) },
        member,
      ),
    );
    const theirs = await created(
      await call("/bookings", "POST", {
        resourceId: room.id,
        title: "Board",
        startsAt: at(52),
        endsAt: at(53),
      }),
    );
    expect((await call(`/bookings/${theirs.id}`, "PATCH", { title: "Mine now" }, member)).status).toBe(403);
    expect((await call(`/bookings/${theirs.id}/cancel`, "POST", {}, member)).status).toBe(403);
    expect((await call(`/bookings/${mine.id}`, "PATCH", { title: "Team retro" }, member)).status).toBe(200);

    const res = await call(`/bookings/${mine.id}/cancel`, "POST", { reason: "Room needed for interviews" });
    expect((await res.json()).cancelledBy).toBe(ownerId);
    const told = await notificationsOf(memberId, "booking_cancelled");
    expect(told.map((n) => n.data.subjectId)).toContain(mine.id);
    expect((await call(`/bookings/${mine.id}/cancel`, "POST", {})).status).toBe(409);

    const listed = await (
      await call(`/bookings?mine=true&resourceId=${room.id}`, "GET", undefined, member)
    ).json();
    expect(listed.bookings.map((b: { id: string }) => b.id)).toEqual([mine.id]);
  });

  it("shows a timeline and finds free slots", async () => {
    const room = await created(
      await call("/bookings/resources", "POST", {
        name: "Room D",
        kind: "room",
        capacity: 6,
        bufferMinutes: 30,
      }),
    );
    await created(
      await call("/bookings", "POST", {
        resourceId: room.id,
        title: "Morning",
        startsAt: at(72),
        endsAt: at(74),
      }),
    );
    const timeline = await (
      await call(
        `/bookings/timeline?kind=room&from=${encodeURIComponent(at(71))}&to=${encodeURIComponent(at(80))}`,
      )
    ).json();
    expect(timeline.resources.map((r: { id: string }) => r.id)).toContain(room.id);
    expect(timeline.bookings.filter((b: { resourceId: string }) => b.resourceId === room.id)).toHaveLength(1);

    const free = await (
      await call(
        `/bookings/free-slots?resourceId=${room.id}&durationMinutes=60&from=${encodeURIComponent(at(71))}&to=${encodeURIComponent(at(76))}`,
      )
    ).json();
    expect(free.results[0].slots).toEqual([{ startsAt: at(74.5), endsAt: at(76) }]);
    const big = await (
      await call(
        `/bookings/free-slots?kind=room&minCapacity=7&durationMinutes=60&from=${encodeURIComponent(at(71))}&to=${encodeURIComponent(at(76))}`,
      )
    ).json();
    expect(big.results.map((r: { resource: { id: string } }) => r.resource.id)).not.toContain(room.id);
  });

  it("links a booking to a meeting only while Calendar is readable", async () => {
    const room = await created(await call("/bookings/resources", "POST", { name: "Room E", kind: "room" }));
    const boot = await (await call("/bootstrap")).json();
    const meetingId = boot.meetings[0].id;
    const linked = await created(
      await call("/bookings", "POST", {
        resourceId: room.id,
        title: "Linked",
        startsAt: at(90),
        endsAt: at(91),
        meetingId,
      }),
    );
    expect(linked.meeting).toMatchObject({ id: meetingId });
    expect(
      (await call("/module-settings", "PATCH", { modules: modules.filter((m) => m !== "calendar") })).status,
    ).toBe(200);
    const hidden = await (await call(`/bookings/${linked.id}`)).json();
    expect(hidden).toMatchObject({ meetingId, meeting: null });
    const refused = await call("/bookings", "POST", {
      resourceId: room.id,
      title: "Linked",
      startsAt: at(92),
      endsAt: at(93),
      meetingId,
    });
    expect(refused.status).toBe(404);
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
  });
});
