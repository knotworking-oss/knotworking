import { syncChanges } from "@knotworking/db";
import { and, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeApp, signIn, type TestCtx } from "./test-utils";

/**
 * Multi-site Phase 1, part B on the server: a team's facility label (it filters, it never
 * restricts), the viewer's own facility scope in the bootstrap (the switcher's starting point),
 * and an API token's facility allowlist, which can never name a facility its owner can't see.
 */
const ws = "/v1/workspaces/acme";

describe("facility labels, the viewer's scope and token allowlists", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let memberId: string;
  let leeds: string;
  let york: string;
  let teamId: string;

  const req = (
    method: string,
    path: string,
    json?: unknown,
    cookie = owner,
    headers?: Record<string, string>,
  ) => ctx.req(path.startsWith("/v1/me") ? path : ws + path, { method, cookie, json, headers });
  const ok = async (response: ReturnType<TestCtx["req"]>, status = 200) => {
    const res = await response;
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const restrictToLeeds = (defaultFacilityId: string | null = null) =>
    ok(
      req("PUT", `/members/${memberId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: leeds, cap: "full" }],
        defaultFacilityId,
      }),
    );

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await ok(req("GET", "/bootstrap"));
    teamId = boot.teams[0].id;
    memberId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    leeds = (await ok(req("POST", "/facilities", { code: "leeds", name: "Leeds", region: "North" }), 201)).id;
    york = (await ok(req("POST", "/facilities", { code: "york", name: "York" }), 201)).id;
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  describe("the team label", () => {
    it("is set on create and edit, cleared with null, and sent unstamped", async () => {
      const created = await ok(
        req("POST", "/teams", { key: "LDS", name: "Leeds crew", facilityId: leeds }),
        201,
      );
      expect(created.facilityId).toBe(leeds);
      const moved = await ok(req("PATCH", `/teams/${created.id}`, { facilityId: york }));
      expect(moved.facilityId).toBe(york);
      // Leaving it out keeps it.
      expect((await ok(req("PATCH", `/teams/${created.id}`, { name: "Crew" }))).facilityId).toBe(york);
      expect((await ok(req("PATCH", `/teams/${created.id}`, { facilityId: null }))).facilityId).toBeNull();
      const [change] = await ctx.handle.db
        .select({ facilityId: syncChanges.facilityId, data: syncChanges.data })
        .from(syncChanges)
        .where(and(eq(syncChanges.entity, "team"), eq(syncChanges.entityId, created.id)))
        .orderBy(desc(syncChanges.id))
        .limit(1);
      expect(change?.facilityId).toBeNull();
      const boot = await ok(req("GET", "/bootstrap"));
      expect(boot.teams.find((t: { id: string }) => t.id === created.id).facilityId).toBeNull();
    });

    it("refuses an unknown facility, and an archived one unless the team already has it", async () => {
      const unknown = "0190f000-0000-7000-8000-0000000000ff";
      expect((await req("PATCH", `/teams/${teamId}`, { facilityId: unknown })).status).toBe(404);
      const old = (await ok(req("POST", "/facilities", { code: "old", name: "Old site" }), 201)).id;
      await ok(req("PATCH", `/teams/${teamId}`, { facilityId: old }));
      await ok(req("PATCH", `/facilities/${old}`, { status: "archived" }));
      // Kept while it is the team's label already; it can't be newly chosen.
      expect((await ok(req("PATCH", `/teams/${teamId}`, { facilityId: old }))).facilityId).toBe(old);
      const fresh = await req("POST", "/teams", { key: "OLD", name: "Old crew", facilityId: old });
      expect(fresh.status).toBe(409);
      expect((await fresh.json()).error.code).toBe("facility_archived");
      await ok(req("PATCH", `/teams/${teamId}`, { facilityId: null }));
    });

    it("never hides a team or its tasks from a member who can't see its facility", async () => {
      const team = await ok(req("POST", "/teams", { key: "YRK", name: "York crew", facilityId: york }), 201);
      await ok(req("POST", "/tasks", { teamId: team.id, title: "Count the flour" }), 201);
      await restrictToLeeds();
      const boot = await ok(req("GET", "/bootstrap", undefined, member));
      expect(boot.facilities.map((f: { id: string }) => f.id)).toEqual([leeds]);
      // Listed, but without York's id: a label they can't see reads as unlabelled.
      expect(boot.teams.find((t: { id: string }) => t.id === team.id)?.facilityId).toBeNull();
      expect(boot.tasks.some((t: { title: string }) => t.title === "Count the flour")).toBe(true);
      // And its later changes reach them through /sync.
      const cursor = boot.cursor;
      await ok(req("PATCH", `/teams/${team.id}`, { description: "Front of house" }));
      const page = await ok(req("GET", `/sync?after=${cursor}`, undefined, member));
      const change = page.changes.find((c: { entityId: string }) => c.entityId === team.id);
      expect(change?.data.facilityId).toBeNull();
    });
  });

  describe("the viewer's facility scope in the bootstrap", () => {
    it("says whether the viewer sees every facility, and where their switcher starts", async () => {
      expect((await ok(req("GET", "/bootstrap"))).viewerFacilities).toEqual({
        all: true,
        defaultFacilityId: null,
      });
      await restrictToLeeds(leeds);
      expect((await ok(req("GET", "/bootstrap", undefined, member))).viewerFacilities).toEqual({
        all: false,
        defaultFacilityId: leeds,
      });
      // GET /facilities says the same, for clients without the bootstrap (MCP).
      expect((await ok(req("GET", "/facilities", undefined, member))).defaultFacilityId).toBe(leeds);
      // A default the member can no longer see isn't offered.
      await ok(req("PUT", `/members/${memberId}/facility-access`, { scope: "all", defaultFacilityId: york }));
      expect((await ok(req("GET", "/bootstrap", undefined, member))).viewerFacilities).toEqual({
        all: true,
        defaultFacilityId: york,
      });
    });
  });

  describe("an API token's facility allowlist", () => {
    const mint = (cookie: string, facilities: string[] | null) =>
      req("POST", "/v1/me/api-tokens", { name: "Till", scope: "read", facilities }, cookie);
    const seen = async (token: string) =>
      (
        await ok(req("GET", "/facilities", undefined, "", { authorization: `Bearer ${token}` }))
      ).facilities.map((f: { id: string }) => f.id);

    it("never reaches beyond its owner's facilities, whatever it lists", async () => {
      await restrictToLeeds();
      // Naming a facility the owner can't see widens nothing: the token sees what both allow.
      expect(await seen((await ok(mint(member, [york]), 201)).token)).toEqual([]);
      expect(await seen((await ok(mint(member, [leeds, york]), 201)).token)).toEqual([leeds]);
      // Null is "every facility the owner can see".
      expect(await seen((await ok(mint(member, null), 201)).token)).toEqual([leeds]);
      const boot = await ok(
        req("GET", "/bootstrap", undefined, "", {
          authorization: `Bearer ${(await ok(mint(owner, [york]), 201)).token}`,
        }),
      );
      // An owner's token narrowed to York is no longer all-facilities.
      expect(boot.viewerFacilities.all).toBe(false);
      expect(boot.facilities.map((f: { id: string }) => f.id)).toEqual([york]);
    });
  });
});
