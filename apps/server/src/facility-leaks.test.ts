import {
  facilityScopedEntities,
  facilityScopeOf,
  isScopedClass,
  platformFacilityScope,
  type SyncEntityType,
} from "@knotworking/core";
import { notifications } from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { attachmentTargetRegistry } from "./services/attachment-targets";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

/**
 * The facility leak suite (docs/plans/multi-site.md, section 10), generated from the registry.
 *
 * It seeds facilities A and B, a member restricted to A, an all-facilities member and an owner's
 * API token narrowed to A, then creates one record of every scoped entity at each facility through
 * its fixture and asserts that nothing at B reaches the A-only viewers through any surface: list,
 * get (404), write (404), bootstrap and `/sync`, plus the surfaces a fixture declares (search,
 * exports and CSV, BI, MCP) and the platform's notifications and attachments. The all-facilities
 * member sees both, so a fixture can't pass by returning nothing.
 *
 * Every entity a module declares `required`, `optional` or `derived` (core `facilityScope`), and
 * every scoped platform entity, needs a fixture here: the suite fails otherwise. A fixture names
 * every surface, either with a check or with the reason it doesn't apply, so a phase can't skip
 * one by leaving it out.
 */

type Viewer = "restricted" | "token" | "everyone";
interface Harness {
  ctx: TestCtx;
  req(viewer: Viewer | "owner", method: string, path: string, json?: unknown): Promise<Res>;
}
type Surface = ((h: Harness, at: { a: string; b: string }) => Promise<void>) | `n/a: ${string}`;

interface LeakFixture {
  /** Creates one record at `facilityId`, as the owner; returns its id. */
  create(h: Harness, facilityId: string): Promise<string>;
  /** A list route below the workspace whose JSON mentions each visible record's id. */
  list: string | `n/a: ${string}`;
  /** A route reading one record. */
  get: ((id: string) => string) | `n/a: ${string}`;
  /** A write to one record that a restricted member could otherwise make. */
  write: ((id: string) => { method: string; path: string; json?: unknown }) | `n/a: ${string}`;
  /** The bootstrap collection that holds the entity. */
  bootstrap: string | `n/a: ${string}`;
  search: Surface;
  exports: Surface;
  bi: Surface;
  mcp: Surface;
}

const FIXTURES: Partial<Record<SyncEntityType, LeakFixture>> = {
  stock_location: {
    create: async (h, facilityId) => {
      const res = await h.req("owner", "POST", "/stock/locations", { name: "Store", facilityId });
      expect(res.status).toBe(201);
      return (await res.json()).id;
    },
    list: "/stock/locations",
    get: "n/a: locations are read via the list",
    write: (id) => ({ method: "PATCH", path: `/stock/locations/${id}`, json: { name: "Changed" } }),
    bootstrap: "n/a: stock is fetched on demand",
    search: "n/a: stock locations are not indexed for search",
    exports: "n/a: locations have no export",
    bi: async (h, ids) => {
      const spec = {
        dataset: "stock_movements",
        measures: ["movement_count"],
        groupBy: [{ dim: "location" }],
      };
      for (const viewer of ["everyone", "restricted", "token"] as const) {
        const res = await h.req(viewer, "GET", `/bi/query?spec=${encodeURIComponent(JSON.stringify(spec))}`);
        expect(res.status).toBe(200);
        const result = JSON.stringify(await res.json());
        expect(result).toContain(ids.a);
        expect(result.includes(ids.b)).toBe(viewer === "everyone");
      }
    },
    mcp: "n/a: list_stock_locations uses the token list route exercised above",
  },
  stock_movement: {
    create: async (h, facilityId) => {
      const loc = (await (await h.req("owner", "GET", "/stock/locations")).json()).locations.find(
        (l: { facilityId: string }) => l.facilityId === facilityId,
      );
      const item = await h.req("owner", "POST", "/items", {
        code: facilityId.slice(-12),
        name: "Ingredient",
        type: "ingredient",
        unit: "kg",
      });
      const receipt = await h.req("owner", "POST", "/stock/receipts", {
        locationId: loc.id,
        itemId: (await item.json()).id,
        quantity: 1,
        unit: "kg",
        receivedOn: "2026-01-01",
      });
      expect(receipt.status).toBe(201);
      return (await receipt.json()).movements[0].id;
    },
    list: "/stock/movements",
    get: "n/a: movements are read via the ledger",
    write: "n/a: movements are append-only",
    bootstrap: "n/a: stock is fetched on demand",
    search: "n/a: movements are not indexed for search",
    exports: async (h) => {
      expect((await h.req("restricted", "GET", "/costing/export.csv")).status).toBe(403);
    },
    bi: "n/a: stock location fixture checks the grouped movement dataset",
    mcp: "n/a: movement listing goes through the token ledger route exercised above",
  },
  facility: {
    // The facility itself is the record: "at B" is B.
    create: async (_h, facilityId) => facilityId,
    list: "/facilities",
    get: (id) => `/facilities/${id}`,
    write: "n/a: only owners and admins change facilities, and they always see every facility",
    bootstrap: "facilities",
    search: "n/a: facilities aren't a search kind",
    exports: "n/a: the register has no export",
    bi: "n/a: no dataset reads facilities yet",
    mcp: "n/a: MCP reads facilities through GET /facilities (part B), covered by the token viewer",
  },
};

/**
 * Platform entities with a test of their own instead of a fixture: attachments take their facility
 * from the record they hang on (the attachments surface), and `facility_scope` changes are about a
 * facility rather than a record (the archive and restore check).
 */
const OWN_CHECK = new Set<SyncEntityType>(["attachment", "facility_scope"]);

/** Entities that need a fixture: every scoped module entity, and every other scoped platform one. */
function entitiesNeedingFixtures(scoped = facilityScopedEntities()): SyncEntityType[] {
  const platform = (Object.entries(platformFacilityScope) as [SyncEntityType, string][])
    .filter(([entity]) => !OWN_CHECK.has(entity) && isScopedClass(facilityScopeOf(entity)))
    .map(([entity]) => entity);
  return [...platform, ...scoped.map((e) => e.entity)];
}

const missingFixtures = (entities: readonly SyncEntityType[]) => entities.filter((e) => !FIXTURES[e]);

describe("facility leak suite", () => {
  let ctx: TestCtx;
  let owner: string;
  let restrictedCookie: string;
  let everyoneCookie: string;
  let narrowedToken: string;
  let restrictedId: string;
  let a: string;
  let b: string;
  const ws = "/v1/workspaces/acme";
  const h: Harness = {
    get ctx() {
      return ctx;
    },
    req(viewer, method, path, json) {
      if (viewer === "token")
        return ctx.req(ws + path, { method, json, headers: { authorization: `Bearer ${narrowedToken}` } });
      const cookie = viewer === "owner" ? owner : viewer === "restricted" ? restrictedCookie : everyoneCookie;
      return ctx.req(ws + path, { method, json, cookie });
    },
  };
  const okJson = async (res: Promise<Res>, status = 200) => {
    const r = await res;
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(status);
    return body;
  };
  const records = new Map<SyncEntityType, { a: string; b: string }>();

  beforeAll(async () => {
    ctx = await makeApp({ seed: true });
    owner = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    restrictedCookie = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    everyoneCookie = (await signIn(ctx, "priya@knotworking.dev")).cookie;
    const boot = await okJson(h.req("owner", "GET", "/bootstrap"));
    restrictedId = boot.users.find((u: { email: string }) => u.email === "marcus@knotworking.dev").id;
    for (const email of ["marcus@knotworking.dev", "priya@knotworking.dev"]) {
      const id = boot.users.find((u: { email: string }) => u.email === email).id;
      for (const module of ["items", "stock", "bi"])
        await okJson(h.req("owner", "PUT", `/members/${id}/module-access/${module}`, { level: "write" }));
    }
    a = (await okJson(h.req("owner", "POST", "/facilities", { code: "A", name: "Facility A" }), 201)).id;
    b = (await okJson(h.req("owner", "POST", "/facilities", { code: "B", name: "Facility B" }), 201)).id;
    await okJson(
      h.req("owner", "PUT", `/members/${restrictedId}/facility-access`, {
        scope: "selected",
        facilities: [{ facilityId: a }],
      }),
    );
    narrowedToken = (
      await okJson(
        ctx.req("/v1/me/api-tokens", {
          method: "POST",
          cookie: owner,
          json: { name: "Outlet A", scope: "write", facilities: [a] },
        }),
        201,
      )
    ).token;
    for (const entity of entitiesNeedingFixtures()) {
      const fixture = FIXTURES[entity];
      if (!fixture) continue;
      records.set(entity, { a: await fixture.create(h, a), b: await fixture.create(h, b) });
    }
  }, 60_000);
  afterAll(() => ctx?.handle.close());

  it("has a fixture for every scoped entity", () => {
    expect(missingFixtures(entitiesNeedingFixtures())).toEqual([]);
    // It bites: a module declaring a scoped entity without a fixture fails here.
    expect(
      missingFixtures(
        entitiesNeedingFixtures([{ module: "production", entity: "production_batch", cls: "required" }]),
      ),
    ).toEqual(["production_batch"]);
  });

  it("runs against every registered facility fixture", () => {
    expect([...records.keys()]).toEqual(entitiesNeedingFixtures());
  });

  for (const [entity, fixture] of Object.entries(FIXTURES) as [SyncEntityType, LeakFixture][]) {
    describe(entity, () => {
      const ids = () => records.get(entity)!;

      it("lists nothing at B to A-only viewers, and both to everyone", async () => {
        if (typeof fixture.list === "string" && fixture.list.startsWith("n/a:")) return;
        for (const viewer of ["restricted", "token"] as const) {
          const text = JSON.stringify(await okJson(h.req(viewer, "GET", fixture.list)));
          expect(text, viewer).toContain(ids().a);
          expect(text, viewer).not.toContain(ids().b);
        }
        const all = JSON.stringify(await okJson(h.req("everyone", "GET", fixture.list)));
        expect(all).toContain(ids().a);
        expect(all).toContain(ids().b);
      });

      it("answers 404 for B's record on a get and a write", async () => {
        if (typeof fixture.get === "function") {
          for (const viewer of ["restricted", "token"] as const) {
            expect((await h.req(viewer, "GET", fixture.get(ids().b))).status, viewer).toBe(404);
            expect((await h.req(viewer, "GET", fixture.get(ids().a))).status, viewer).toBe(200);
          }
          expect((await h.req("everyone", "GET", fixture.get(ids().b))).status).toBe(200);
        }
        if (typeof fixture.write === "function") {
          const { method, path, json } = fixture.write(ids().b);
          for (const viewer of ["restricted", "token"] as const) {
            expect((await h.req(viewer, method, path, json)).status, viewer).toBe(404);
          }
        }
      });

      it("leaves B's record out of the bootstrap and /sync", async () => {
        for (const viewer of ["restricted", "token"] as const) {
          const boot = await okJson(h.req(viewer, "GET", "/bootstrap"));
          if (!fixture.bootstrap.startsWith("n/a:")) {
            const text = JSON.stringify(boot[fixture.bootstrap]);
            expect(text, viewer).toContain(ids().a);
            expect(text, viewer).not.toContain(ids().b);
          }
          const sync = JSON.stringify(await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000")));
          expect(sync, viewer).not.toContain(ids().b);
        }
        const everything = JSON.stringify(await okJson(h.req("everyone", "GET", "/sync?after=0&limit=1000")));
        expect(everything).toContain(ids().b);
      });

      for (const surface of ["search", "exports", "bi", "mcp"] as const) {
        it(`keeps B's record out of ${surface}`, async () => {
          const check = fixture[surface];
          if (typeof check === "string") {
            expect(check).toMatch(/^n\/a: .+/);
            return;
          }
          await check(h, ids());
        });
      }
    });
  }

  it("sends a facility's archive and restore only to its viewers", async () => {
    const scopeChanges = async (viewer: Viewer | "owner", facilityId: string) =>
      (
        (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          entityId: string;
          data: { facilityId?: string; reason?: string } | null;
        }[]
      ).filter((c) => c.entity === "facility_scope" && c.entityId === facilityId);
    for (const id of [a, b]) {
      await okJson(h.req("owner", "PATCH", `/facilities/${id}`, { status: "archived" }));
      await okJson(h.req("owner", "PATCH", `/facilities/${id}`, { status: "active" }));
    }
    for (const viewer of ["restricted", "token", "everyone"] as const) {
      const atA = await scopeChanges(viewer, a);
      expect(
        atA.map((c) => c.data?.reason),
        viewer,
      ).toEqual(["archived", "restored"]);
      const atB = await scopeChanges(viewer, b);
      expect(
        atB.map((c) => c.data?.reason),
        viewer,
      ).toEqual(viewer === "everyone" ? ["archived", "restored"] : []);
    }
  });

  it("sends a member's facility access only to that member and admins", async () => {
    const { users } = await okJson(h.req("owner", "GET", "/bootstrap"));
    const everyoneId = users.find((u: { email: string }) => u.email === "priya@knotworking.dev").id;
    await okJson(h.req("owner", "PUT", `/members/${everyoneId}/facility-access`, { scope: "all" }));
    const accessChanges = async (viewer: Viewer | "owner") =>
      (
        (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          data: { userId?: string } | null;
        }[]
      )
        .filter((c) => c.entity === "facility_access")
        .map((c) => c.data?.userId);
    expect(new Set(await accessChanges("owner"))).toEqual(new Set([restrictedId, everyoneId]));
    expect(new Set(await accessChanges("restricted"))).toEqual(new Set([restrictedId]));
    expect(new Set(await accessChanges("everyone"))).toEqual(new Set([everyoneId]));
  });

  it("never sends B's id as a reference: the primary facility and a team's label", async () => {
    const boot = await okJson(h.req("owner", "GET", "/bootstrap"));
    const primary = boot.workspace.primaryFacilityId as string;
    const team = boot.teams[0] as { id: string; facilityId: string | null };
    await okJson(h.req("owner", "PATCH", "/facilities/settings", { primaryFacilityId: b }));
    await okJson(h.req("owner", "PATCH", `/teams/${team.id}`, { facilityId: b }));
    try {
      for (const viewer of ["restricted", "token"] as const) {
        const register = await okJson(h.req(viewer, "GET", "/facilities"));
        expect(register.primaryFacilityId, viewer).toBeNull();
        expect(JSON.stringify(register), viewer).not.toContain(b);
        const snapshot = await okJson(h.req(viewer, "GET", "/bootstrap"));
        expect(snapshot.workspace.primaryFacilityId, viewer).toBeNull();
        expect(snapshot.teams.find((t: { id: string }) => t.id === team.id).facilityId, viewer).toBeNull();
        expect(JSON.stringify(snapshot), viewer).not.toContain(b);
        const changes = (await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000"))).changes as {
          entity: string;
          data: Record<string, unknown> | null;
        }[];
        expect(
          changes.some((c) => c.entity === "team"),
          viewer,
        ).toBe(true);
        expect(
          changes.some((c) => c.entity === "workspace"),
          viewer,
        ).toBe(true);
        expect(JSON.stringify(changes), viewer).not.toContain(b);
      }
      // The everyone viewer sees B, so the references arrive intact.
      expect((await okJson(h.req("everyone", "GET", "/facilities"))).primaryFacilityId).toBe(b);
      const snapshot = await okJson(h.req("everyone", "GET", "/bootstrap"));
      expect(snapshot.workspace.primaryFacilityId).toBe(b);
      expect(snapshot.teams.find((t: { id: string }) => t.id === team.id).facilityId).toBe(b);
    } finally {
      await okJson(h.req("owner", "PATCH", "/facilities/settings", { primaryFacilityId: primary }));
      await okJson(h.req("owner", "PATCH", `/teams/${team.id}`, { facilityId: team.facilityId }));
    }
  });

  it("hides notifications about B from the A-only member", async () => {
    const { workspace } = await okJson(h.req("owner", "GET", "/bootstrap"));
    await ctx.handle.db.insert(notifications).values(
      [a, b].map((facilityId) => ({
        workspaceId: workspace.id,
        userId: restrictedId,
        type: "task_assigned" as const,
        data: { title: `Leak check ${facilityId}` },
        facilityId,
      })) as never,
    );
    const list = JSON.stringify(await okJson(h.req("restricted", "GET", "/notifications?limit=50")));
    expect(list).toContain(`Leak check ${a}`);
    expect(list).not.toContain(`Leak check ${b}`);
    const count = await okJson(h.req("restricted", "GET", "/notifications/unread-count"));
    expect(count.unreadCount).toBeGreaterThanOrEqual(1);
    await ctx.handle.db.delete(notifications).where(eq(notifications.userId, restrictedId));
  });

  it("keeps files on a record at B away from A-only viewers, and stamps their sync changes", async () => {
    // No attachment target is facility-scoped yet, so give one a resolver for this check: items
    // whose code ends in "@B" are at B.
    const target = attachmentTargetRegistry.item;
    const facilityOfItem = new Map<string, string>();
    target.facility = async (_db, _ws, id) => facilityOfItem.get(id) ?? null;
    try {
      const itemAt = async (facilityId: string, code: string) => {
        const item = await okJson(
          h.req("owner", "POST", "/items", { code, name: code, type: "ingredient", unit: "kg" }),
          201,
        );
        facilityOfItem.set(item.id, facilityId);
        return item.id as string;
      };
      const [itemA, itemB] = [await itemAt(a, "LEAK-A"), await itemAt(b, "LEAK-B")];
      const { users } = await okJson(h.req("owner", "GET", "/bootstrap"));
      const everyoneId = users.find((u: { email: string }) => u.email === "priya@knotworking.dev").id;
      for (const userId of [restrictedId, everyoneId]) {
        await okJson(h.req("owner", "PUT", `/members/${userId}/module-access/items`, { level: "write" }));
      }
      const upload = async (entityId: string) => {
        const form = new FormData();
        form.set("entityType", "item");
        form.set("entityId", entityId);
        form.set("file", new File(["certificate"], "cert.txt", { type: "text/plain" }));
        const res = await ctx.app.request(`${ws}/attachments`, {
          method: "POST",
          body: form,
          headers: { cookie: owner, origin: "http://localhost:3000" },
        });
        const body = (await res.json()) as { id: string };
        expect(res.status, JSON.stringify(body)).toBe(201);
        return body.id;
      };
      const [fileA, fileB] = [await upload(itemA), await upload(itemB)];
      const list = (entityId: string, viewer: Viewer) =>
        h.req(viewer, "GET", `/attachments?entityType=item&entityId=${entityId}`);
      for (const viewer of ["restricted", "token"] as const) {
        expect((await list(itemA, viewer)).status, viewer).toBe(200);
        expect((await list(itemB, viewer)).status, viewer).toBe(404);
        expect((await h.req(viewer, "GET", `/attachments/${fileB}/content`)).status, viewer).toBe(404);
        expect((await h.req(viewer, "DELETE", `/attachments/${fileB}`)).status, viewer).toBe(404);
        const sync = JSON.stringify(await okJson(h.req(viewer, "GET", "/sync?after=0&limit=1000")));
        expect(sync, viewer).toContain(fileA);
        expect(sync, viewer).not.toContain(fileB);
      }
      expect((await list(itemB, "everyone")).status).toBe(200);
    } finally {
      delete target.facility;
    }
  });
});
