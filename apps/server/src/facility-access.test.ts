import { newId } from "@knotworking/core";
import {
  addWorkspaceMember,
  createPasswordUser,
  notifications,
  recordChanges,
  workspaces,
} from "@knotworking/db";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkspaceEnv } from "./env";
import { ApiError } from "./errors";
import {
  assertFacility,
  facilityFilter,
  filterChangesByFacility,
  requireAllFacilities,
} from "./middleware/facilities";
import { DEMO_PASSWORD, makeApp, signIn, type TestCtx } from "./test-utils";

const ws = "/v1/workspaces/acme";

type Facility = { id: string; code: string; cap: string; status: string };

describe("facility access", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let ownerId: string;
  let workspaceId: string;
  let main: string;
  let leeds: string;
  let york: string;

  const req = (method: string, path: string, json?: unknown, cookie = owner) =>
    ctx.req(ws + path, { method, cookie, json });
  const ok = async (response: ReturnType<TestCtx["req"]>, status = 200) => {
    const res = await response;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const setAccess = (userId: string, body: unknown) => req("PUT", `/members/${userId}/facility-access`, body);
  const visible = async (cookie: string) =>
    (await ok(req("GET", "/bootstrap", undefined, cookie))).facilities.map((f: Facility) => f.code);

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await ok(req("GET", "/bootstrap"));
    workspaceId = boot.workspace.id;
    main = boot.workspace.primaryFacilityId;
    memberId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    ownerId = boot.users.find((u: { email: string }) => u.email === "ada@knotworking.dev").id;
    leeds = (
      await ok(
        req("POST", "/facilities", {
          code: "leeds",
          name: "Leeds bakery",
          kind: "factory",
          region: "North",
          timeZone: "Europe/London",
        }),
        201,
      )
    ).id;
    york = (await ok(req("POST", "/facilities", { code: "york", name: "York", kind: "outlet" }), 201)).id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  describe("the register", () => {
    it("behaves as before for a workspace with one facility: MAIN, primary, visible to everyone", async () => {
      const single = await ctx.handle.db
        .insert(workspaces)
        .values({ slug: "solo", name: "Solo Ltd" })
        .returning();
      await addWorkspaceMember(ctx.handle.db, single[0]!.id, ownerId, "owner");
      const boot = await ok(ctx.req("/v1/workspaces/solo/bootstrap", { cookie: owner }));
      expect(boot.facilities).toEqual([
        expect.objectContaining({
          id: boot.workspace.primaryFacilityId,
          code: "MAIN",
          name: "Solo Ltd",
          kind: "other",
          status: "active",
          timeZone: null,
          cap: "full",
        }),
      ]);
      expect(boot.workspace.facilityNoun).toBeNull();
    });

    it("stores attributes, records facility changes stamped with themselves, and refuses duplicates", async () => {
      const created = await ok(req("GET", `/facilities/${leeds}`));
      expect(created).toMatchObject({
        code: "LEEDS",
        kind: "factory",
        region: "North",
        timeZone: "Europe/London",
        revision: 1,
      });
      const updated = await ok(
        req("PATCH", `/facilities/${leeds}`, { address: "1 Mill Lane", phone: "0113 000" }),
      );
      expect(updated).toMatchObject({ address: "1 Mill Lane", name: "Leeds bakery", revision: 2 });
      expect((await req("POST", "/facilities", { code: "LEEDS", name: "Again" })).status).toBe(409);
      expect((await req("PATCH", `/facilities/${york}`, { code: "leeds" })).status).toBe(409);
      expect((await req("PATCH", `/facilities/${newId()}`, { name: "Nowhere" })).status).toBe(404);
      expect((await req("POST", "/facilities", { code: "x", name: "X" }, member)).status).toBe(403);
      const sync = await ok(req("GET", "/sync?after=0"));
      const leedsChanges = sync.changes.filter((c: { entityId: string }) => c.entityId === leeds);
      expect(leedsChanges.map((c: { data: { revision: number } }) => c.data.revision)).toEqual([1, 2]);
    });

    it("archives and restores a facility, but never the primary one, and sets the primary and the noun", async () => {
      const before = (await ok(req("GET", "/sync?after=0"))).cursor;
      expect((await req("PATCH", `/facilities/${main}`, { status: "archived" })).status).toBe(409);
      expect((await ok(req("PATCH", `/facilities/${york}`, { status: "archived" }))).status).toBe("archived");
      const archived = (await ok(req("GET", `/sync?after=${before}`))).changes;
      expect(archived.map((c: { entity: string }) => c.entity)).toEqual(["facility", "facility_scope"]);
      expect(archived[1].data).toEqual({ facilityId: york, reason: "archived" });
      // An archived facility stays readable (its history), and can't become the primary.
      expect((await ok(req("GET", "/facilities"))).facilities.map((f: Facility) => f.code)).toContain("YORK");
      expect((await req("PATCH", "/facilities/settings", { primaryFacilityId: york })).status).toBe(409);
      await ok(req("PATCH", `/facilities/${york}`, { status: "active" }));

      expect(
        await ok(req("PATCH", "/facilities/settings", { primaryFacilityId: leeds, facilityNoun: "outlet" })),
      ).toEqual({
        primaryFacilityId: leeds,
        facilityNoun: "outlet",
      });
      const boot = await ok(req("GET", "/bootstrap"));
      expect(boot.workspace).toMatchObject({ primaryFacilityId: leeds, facilityNoun: "outlet" });
      expect((await req("PATCH", "/facilities/settings", { primaryFacilityId: newId() })).status).toBe(404);
      expect((await req("PATCH", "/facilities/settings", {})).status).toBe(400);
      await ok(req("PATCH", "/facilities/settings", { primaryFacilityId: main, facilityNoun: null }));
    });
  });

  describe("member scope", () => {
    it("starts everyone with every facility, and owners and admins can't be restricted", async () => {
      expect(await visible(member)).toEqual(["LEEDS", "MAIN", "YORK"]);
      const list = await ok(req("GET", "/members/facility-access"));
      expect(list.members.find((m: { userId: string }) => m.userId === ownerId)).toMatchObject({
        locked: true,
        scope: "all",
      });
      expect(list.members.find((m: { userId: string }) => m.userId === memberId)).toMatchObject({
        locked: false,
        scope: "all",
        facilities: [],
      });
      const refused = await setAccess(ownerId, { scope: "selected", facilities: [] });
      expect(refused.status).toBe(409);
      expect((await refused.json()).error.code).toBe("always_all_facilities");
      expect((await req("GET", "/members/facility-access", undefined, member)).status).toBe(403);
    });

    it("limits a selected member to their facilities, with a cap each, and tells their clients", async () => {
      const before = (await ok(req("GET", "/sync?after=0"))).cursor;
      const saved = await ok(
        setAccess(memberId, {
          scope: "selected",
          facilities: [
            { facilityId: leeds, cap: "full" },
            { facilityId: york, cap: "read" },
          ],
          defaultFacilityId: york,
        }),
      );
      expect(saved).toMatchObject({ scope: "selected", defaultFacilityId: york, locked: false });
      expect(await ok(req("GET", `/members/${memberId}/facility-access`))).toEqual({
        ...saved,
        facilities: expect.arrayContaining(saved.facilities),
      });
      const changes = (await ok(req("GET", `/sync?after=${before}`))).changes;
      expect(changes).toEqual([
        expect.objectContaining({
          entity: "facility_access",
          data: expect.objectContaining({ userId: memberId, scope: "selected" }),
        }),
      ]);

      const boot = await ok(req("GET", "/bootstrap", undefined, member));
      expect(boot.facilities.map((f: Facility) => [f.code, f.cap])).toEqual([
        ["LEEDS", "full"],
        ["YORK", "read"],
      ]);
      const register = await ok(req("GET", "/facilities", undefined, member));
      expect(register.allFacilities).toBe(false);
      expect((await req("GET", `/facilities/${main}`, undefined, member)).status).toBe(404);
      expect((await ok(req("GET", `/facilities/${york}`, undefined, member))).cap).toBe("read");

      // A new facility is invisible to them until someone grants it, also through /sync.
      const hull = (await ok(req("POST", "/facilities", { code: "hull", name: "Hull" }), 201)).id;
      const mine = await ok(req("GET", `/sync?after=${before}`, undefined, member));
      expect(JSON.stringify(mine)).not.toContain(hull);
      const theirs = await ok(req("GET", `/sync?after=${before}`));
      expect(theirs.changes.map((c: { entityId: string }) => c.entityId)).toContain(hull);
      // The cursor still advances past what they may not see.
      expect(mine.cursor).toBe(theirs.cursor);
    });

    it("refuses unknown or foreign facilities and a default outside the list", async () => {
      const [other] = await ctx.handle.db
        .insert(workspaces)
        .values({ slug: "elsewhere", name: "Elsewhere" })
        .returning();
      const foreign = other!.primaryFacilityId;
      expect(
        (await setAccess(memberId, { scope: "selected", facilities: [{ facilityId: foreign }] })).status,
      ).toBe(404);
      expect(
        (await setAccess(memberId, { scope: "selected", facilities: [{ facilityId: newId() }] })).status,
      ).toBe(404);
      expect(
        (
          await setAccess(memberId, {
            scope: "selected",
            facilities: [{ facilityId: leeds }],
            defaultFacilityId: main,
          })
        ).status,
      ).toBe(400);
      expect((await setAccess(memberId, { scope: "all", facilities: [{ facilityId: leeds }] })).status).toBe(
        400,
      );
      expect((await setAccess(newId(), { scope: "all" })).status).toBe(404);
      // A stale default is cleared when the list no longer has it.
      expect(
        await ok(setAccess(memberId, { scope: "selected", facilities: [{ facilityId: leeds }] })),
      ).toMatchObject({ defaultFacilityId: null });
    });

    it("gives new guests no facility until an admin grants one", async () => {
      const user = await createPasswordUser(ctx.handle.db, {
        email: "visitor@partner.test",
        name: "Visitor",
        password: DEMO_PASSWORD,
      });
      await addWorkspaceMember(ctx.handle.db, workspaceId, user.id, "guest");
      const guest = (await signIn(ctx, "visitor@partner.test")).cookie;
      expect(await visible(guest)).toEqual([]);
      await ok(setAccess(user.id, { scope: "selected", facilities: [{ facilityId: main }] }));
      expect(await visible(guest)).toEqual(["MAIN"]);
    });

    it("hides notifications about a facility the recipient can no longer see", async () => {
      await ok(setAccess(memberId, { scope: "selected", facilities: [{ facilityId: leeds }] }));
      const about = (facilityId: string | null) => ({
        workspaceId,
        userId: memberId,
        type: "task_assigned" as const,
        data: { title: `About ${facilityId ?? "the group"}` },
        facilityId,
      });
      await ctx.handle.db.insert(notifications).values([about(leeds), about(york), about(null)] as never);
      const titles = async () =>
        (await ok(req("GET", "/notifications?limit=50", undefined, member))).notifications
          .map((n: { data: { title?: string } }) => n.data.title)
          .filter((t: string | undefined) => t?.startsWith("About"));
      expect((await titles()).sort()).toEqual([`About ${leeds}`, "About the group"].sort());
      await ok(setAccess(memberId, { scope: "all" }));
      expect(await titles()).toHaveLength(3);
      await ctx.handle.db.delete(notifications).where(eq(notifications.userId, memberId));
    });
  });

  describe("API tokens", () => {
    it("narrow the owner's facilities and never widen them", async () => {
      const mint = async (cookie: string, json: Record<string, unknown>) =>
        ok(ctx.req("/v1/me/api-tokens", { method: "POST", cookie, json }), 201);
      const narrowed = await mint(owner, { name: "Till", scope: "write", facilities: [york, york] });
      expect(narrowed.apiToken.facilities).toEqual([york]);
      const headers = { authorization: `Bearer ${narrowed.token}` };
      const list = await ok(ctx.req(`${ws}/facilities`, { headers }));
      expect(list.facilities.map((f: Facility) => f.code)).toEqual(["YORK"]);
      expect(list.allFacilities).toBe(false);
      expect((await ctx.req(`${ws}/facilities/${leeds}`, { headers })).status).toBe(404);

      await ok(setAccess(memberId, { scope: "selected", facilities: [{ facilityId: leeds }] }));
      const memberToken = await mint(member, { name: "Mine", scope: "read", facilities: [leeds, york] });
      const theirs = await ok(
        ctx.req(`${ws}/facilities`, { headers: { authorization: `Bearer ${memberToken.token}` } }),
      );
      expect(theirs.facilities.map((f: Facility) => f.code)).toEqual(["LEEDS"]);

      // A session edit replaces the list; null gives back everything the owner can see.
      const edited = await ok(
        ctx.req(`/v1/me/api-tokens/${narrowed.apiToken.id}`, {
          method: "PATCH",
          cookie: owner,
          json: { facilities: null },
        }),
      );
      expect(edited.apiToken.facilities).toBeNull();
      expect((await ok(ctx.req(`${ws}/facilities`, { headers }))).facilities).toHaveLength(4);
      await ok(setAccess(memberId, { scope: "all" }));
    });
  });
});

describe("facility helpers", () => {
  const restricted = { all: false as const, ids: new Set(["a"]), caps: new Map([["a", "read" as const]]) };
  const app = (access: WorkspaceEnv["Variables"]["facilities"]) =>
    new Hono<WorkspaceEnv>()
      .use(async (c, next) => {
        c.set("facilities", access);
        await next();
      })
      .onError((err, c) =>
        err instanceof ApiError ? c.json({ code: err.code }, err.status) : c.json({ code: "boom" }, 500),
      )
      .get("/all", requireAllFacilities, (c) => c.json({ ok: true }))
      .get("/assert/:id/:needed", (c) => {
        assertFacility(c, c.req.param("id"), c.req.param("needed") as "read" | "write");
        return c.json({ ok: true });
      })
      .get("/filter", (c) => c.json({ filter: facilityFilter(c, notifications.facilityId) === undefined }));

  it("refuses all-facilities routes to restricted members with a useful 403", async () => {
    expect((await app({ all: true }).request("/all")).status).toBe(200);
    const res = await app(restricted).request("/all");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ code: "facility_scope_required" });
  });

  it("answers 404 for an invisible facility and 403 for a write under a read cap", async () => {
    const restrictedApp = app(restricted);
    expect((await restrictedApp.request("/assert/a/read")).status).toBe(200);
    expect(await (await restrictedApp.request("/assert/a/write")).json()).toEqual({
      code: "facility_read_only",
    });
    expect(await (await restrictedApp.request("/assert/b/read")).json()).toEqual({ code: "not_found" });
    expect((await app({ all: true }).request("/assert/b/write")).status).toBe(200);
  });

  it("adds no filter for all-facilities access", async () => {
    expect(await (await app({ all: true }).request("/filter")).json()).toEqual({ filter: true });
    expect(await (await app(restricted).request("/filter")).json()).toEqual({ filter: false });
  });

  it("drops changes of invisible facilities and never sends the stamp", () => {
    const change = (id: string, facilityId: string | null) => ({
      id,
      entity: "facility" as const,
      entityId: id,
      action: "upsert" as const,
      data: {},
      actorId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      facilityId,
    });
    const changes = [change("1", "a"), change("2", "b"), change("3", null)];
    const kept = filterChangesByFacility(restricted, changes);
    expect(kept.map((c) => c.id)).toEqual(["1", "3"]);
    expect(kept.every((c) => !("facilityId" in c))).toBe(true);
    expect(filterChangesByFacility({ all: true }, changes)).toHaveLength(3);
  });
});

describe("recordChanges facility stamps", () => {
  let ctx: TestCtx;
  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("refuses a stamp on a never entity and a missing stamp on a required one", async () => {
    const [workspace] = await ctx.handle.db.select({ id: workspaces.id }).from(workspaces).limit(1);
    const write = (change: Parameters<typeof recordChanges>[3][number]) =>
      ctx.handle.db.transaction((tx) => recordChanges(tx, workspace!.id, null, [change]));
    await expect(
      write({ entity: "task", entityId: newId(), action: "upsert", data: {}, facilityId: newId() }),
    ).rejects.toThrow(/never for facility scope, so its sync change must not carry/);
    await expect(
      write({ entity: "facility", entityId: newId(), action: "upsert", data: {} }),
    ).rejects.toThrow(/needs a facilityId/);
    await expect(
      write({ entity: "task", entityId: newId(), action: "upsert", data: {} }),
    ).resolves.toBeTypeOf("bigint");
  });
});
