import { addDaysToIsoDate, DEFAULT_TIME_ZONE, newId, todayInZone, type ModuleId } from "@knotworking/core";
import { contracts, notifications, syncChanges, workspaces } from "@knotworking/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const base = "/v1/workspaces/acme";
const today = todayInZone(DEFAULT_TIME_ZONE);
const day = (n: number) => addDaysToIsoDate(today, n);

type Session = {
  ctx: TestCtx;
  ada: string;
  marcus: string;
  ids: { workspace: string; ada: string; marcus: string; priya: string };
};

async function open(activeModules?: readonly ModuleId[]): Promise<Session> {
  const ctx = await makeApp({ seed: true, activeModules });
  const ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
  const marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
  const boot = await (await ctx.req(`${base}/bootstrap`, { cookie: ada })).json();
  const user = (email: string) => boot.users.find((u: { email: string }) => u.email === email).id;
  return {
    ctx,
    ada,
    marcus,
    ids: {
      workspace: boot.workspace.id,
      ada: user("ada@knotworking.dev"),
      marcus: user("marcus@knotworking.dev"),
      priya: user("priya@knotworking.dev"),
    },
  };
}

function client(s: Session) {
  const body = async (response: Res, status = 200) => {
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  };
  const req = (method: string, path: string, json?: unknown, cookie = s.ada) =>
    s.ctx.req(`${base}${path}`, { method, cookie, json });
  const grant = async (userId: string, module: string, level: string | null) =>
    body(await req("PUT", `/members/${userId}/module-access/${module}`, { level }));
  const create = async (fields: Record<string, unknown>, cookie = s.ada) =>
    body(
      await req(
        "POST",
        "/contracts",
        { commandId: newId(), title: "Cleaning", partyName: "Sparkle Ltd", currency: "GBP", ...fields },
        cookie,
      ),
      201,
    );
  return { body, req, grant, create };
}

describe("Contracts register", () => {
  let s: Session;
  let api: ReturnType<typeof client>;
  beforeAll(async () => {
    s = await open();
    api = client(s);
  }, 60_000);
  afterAll(() => s?.ctx.handle.close());

  it("is opt-in: members need a grant, and owners need Contracts access", async () => {
    const { body, req, grant, create } = api;
    expect((await req("GET", "/contracts", undefined, s.marcus)).status).toBe(403);
    await grant(s.ids.marcus, "contracts", "read");
    await body(await req("GET", "/contracts", undefined, s.marcus));
    expect((await req("POST", "/contracts", {}, s.marcus)).status).toBe(403);
    // Priya can't read Contracts, so can't own one.
    await body(
      await req("POST", "/contracts", {
        commandId: newId(),
        title: "Lease",
        partyName: "Landlord",
        startDate: today,
        currency: "GBP",
        ownerId: s.ids.priya,
      }),
      400,
    );
    // A party is required, and the end can't come before the start.
    await body(
      await req("POST", "/contracts", { commandId: newId(), title: "X", startDate: today, currency: "GBP" }),
      400,
    );
    await body(
      await req("POST", "/contracts", {
        commandId: newId(),
        title: "X",
        partyName: "Y",
        startDate: today,
        endDate: day(-1),
        currency: "GBP",
      }),
      400,
    );
    const contract = await create({ startDate: today, ownerId: s.ids.marcus });
    expect(contract).toMatchObject({
      reference: expect.stringMatching(/^CT-/),
      status: "active",
      ownerId: s.ids.marcus,
      endDate: null,
      noticeDeadline: null,
    });
  });

  it("creates once per command, and derives status and the notice deadline", async () => {
    const { body, req, create } = api;
    const input = {
      commandId: newId(),
      title: "Office lease",
      type: "lease",
      partyName: "Harbour Estates",
      startDate: day(-300),
      endDate: day(60),
      noticePeriodDays: 90,
      autoRenew: true,
      value: 24000,
      currency: "gbp",
    };
    const lease = await body(await req("POST", "/contracts", input), 201);
    expect(await body(await req("POST", "/contracts", input), 201)).toEqual(lease);
    expect(lease).toMatchObject({
      status: "expiring",
      recordStatus: "active",
      noticeDeadline: day(-30),
      ownerId: s.ids.ada,
      currency: "GBP",
      value: 24000,
      terms: [{ id: lease.id }],
    });
    const ended = await create({ title: "Old maintenance", startDate: day(-400), endDate: day(-2) });
    expect(ended.status).toBe("expired");
    const draft = await create({ title: "Draft NDA", type: "nda", status: "draft", startDate: today });
    expect(draft.status).toBe("draft");

    const ids = async (query: string) =>
      (await body(await req("GET", `/contracts?${query}`))).contracts.map((c: { id: string }) => c.id);
    expect(await ids("status=expiring")).toContain(lease.id);
    expect(await ids("status=expiring")).not.toContain(ended.id);
    expect(await ids("status=expired")).toEqual([ended.id]);
    expect(await ids("status=draft")).toEqual([draft.id]);
    expect(await ids("expiringWithinDays=90")).toContain(lease.id);
    expect(await ids("expiringWithinDays=30")).not.toContain(lease.id);
    expect(await ids("q=harbour")).toEqual([lease.id]);
    expect(await ids(`ownerId=${s.ids.marcus}`)).toHaveLength(1);
    expect(await ids("type=nda")).toEqual([draft.id]);
    // Soonest end first.
    const all = await ids("status=current");
    expect(all.indexOf(ended.id)).toBeLessThan(all.indexOf(lease.id));
  });

  it("links customers and suppliers only for readers of their module", async () => {
    const { body, req, grant, create } = api;
    const customer = await body(
      await req("POST", "/customers", { code: "HARB", name: "Harbour Deli", address: "2 Quay Street" }),
      201,
    );
    const supplier = await body(await req("POST", "/suppliers", { name: "Mill Co" }), 201);
    const contract = await create({
      title: "Supply and sales",
      partyName: null,
      customerId: customer.id,
      supplierId: supplier.id,
      startDate: today,
    });
    expect(contract).toMatchObject({
      customer: { id: customer.id, name: "Harbour Deli" },
      supplier: { id: supplier.id, name: "Mill Co" },
    });
    const found = await body(await req("GET", "/contracts?q=deli"));
    expect(found.contracts.map((c: { id: string }) => c.id)).toEqual([contract.id]);

    // Marcus reads Contracts but not Customers or Items: the links stay ids, the names are hidden.
    const seen = await body(await req("GET", `/contracts/${contract.id}`, undefined, s.marcus));
    expect(seen).toMatchObject({ customerId: customer.id, customer: null, supplier: null });
    expect((await body(await req("GET", "/contracts?q=deli", undefined, s.marcus))).contracts).toEqual([]);
    await grant(s.ids.marcus, "contracts", "write");
    const denied = await req(
      "PATCH",
      `/contracts/${contract.id}`,
      { expectedRevision: contract.revision, customerId: null, partyName: "Harbour" },
      s.marcus,
    );
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("module_forbidden");
    // A field that isn't a link is fine.
    await body(
      await req("PATCH", `/contracts/${contract.id}`, { expectedRevision: 1, notes: "Signed" }, s.marcus),
    );
    // Unlinking every party is refused.
    await body(
      await req("PATCH", `/contracts/${contract.id}`, {
        expectedRevision: 2,
        customerId: null,
        supplierId: null,
      }),
      400,
    );
  });

  it("edits with revisions, activates drafts, and terminates with manage access", async () => {
    const { body, req, create } = api;
    const draft = await create({
      title: "Software licence",
      type: "licence",
      status: "draft",
      startDate: today,
    });
    await body(await req("PATCH", `/contracts/${draft.id}`, { expectedRevision: 9, title: "X" }), 409);
    const active = await body(
      await req(
        "PATCH",
        `/contracts/${draft.id}`,
        { expectedRevision: 1, status: "active", endDate: day(365) },
        s.marcus,
      ),
    );
    expect(active).toMatchObject({ status: "active", revision: 2, updatedBy: s.ids.marcus });
    // Marcus has write, not manage.
    const refused = await req(
      "POST",
      `/contracts/${draft.id}/terminate`,
      { expectedRevision: 2, terminatedOn: today, reason: "Not needed" },
      s.marcus,
    );
    expect(refused.status).toBe(403);
    const ended = await body(
      await req("POST", `/contracts/${draft.id}/terminate`, {
        expectedRevision: 2,
        terminatedOn: today,
        reason: "Not needed",
      }),
    );
    expect(ended).toMatchObject({
      status: "terminated",
      terminationReason: "Not needed",
      terminatedOn: today,
    });
    await body(await req("PATCH", `/contracts/${draft.id}`, { expectedRevision: 3, title: "Y" }), 409);
    await body(
      await req("POST", `/contracts/${draft.id}/renew`, {
        commandId: newId(),
        expectedRevision: 3,
        endDate: day(800),
      }),
      409,
    );
  });

  it("renews into a linked successor and undoes a renewal by deleting it", async () => {
    const { body, req, create } = api;
    const first = await create({
      title: "Waste collection",
      type: "service",
      startDate: day(-365),
      endDate: day(10),
      noticePeriodDays: 30,
      value: 1200,
    });
    // Open-ended terms have nothing to renew.
    const openEnded = await create({ title: "Open", startDate: today });
    await body(
      await req("POST", `/contracts/${openEnded.id}/renew`, {
        commandId: newId(),
        expectedRevision: 1,
        endDate: day(100),
      }),
      409,
    );
    const renew = { commandId: newId(), expectedRevision: 1, endDate: day(375), value: 1300 };
    const second = await body(await req("POST", `/contracts/${first.id}/renew`, renew), 201);
    expect(await body(await req("POST", `/contracts/${first.id}/renew`, renew), 201)).toEqual(second);
    expect(second).toMatchObject({
      status: "active",
      previousId: first.id,
      startDate: day(11),
      endDate: day(375),
      value: 1300,
      noticePeriodDays: 30,
      title: "Waste collection",
    });
    expect(second.terms.map((t: { id: string }) => t.id)).toEqual([first.id, second.id]);
    const old = await body(await req("GET", `/contracts/${first.id}`));
    expect(old).toMatchObject({ status: "renewed", renewedById: second.id, renewedBy: s.ids.ada });
    // A term renews once.
    await body(
      await req("POST", `/contracts/${first.id}/renew`, {
        commandId: newId(),
        expectedRevision: old.revision,
        endDate: day(400),
      }),
      409,
    );
    // The renewed term can't be deleted while its successor exists; the successor can.
    expect((await req("DELETE", `/contracts/${first.id}`)).status).toBe(409);
    expect((await req("DELETE", `/contracts/${second.id}`, undefined, s.marcus)).status).toBe(403);
    await body(await req("DELETE", `/contracts/${second.id}`));
    expect((await req("GET", `/contracts/${second.id}`)).status).toBe(404);
    const restored = await body(await req("GET", `/contracts/${first.id}`));
    expect(restored).toMatchObject({ status: "expiring", recordStatus: "active", renewedById: null });

    const db = s.ctx.handle.db;
    const changes = await db
      .select()
      .from(syncChanges)
      .where(and(eq(syncChanges.workspaceId, s.ids.workspace), eq(syncChanges.entity, "contract")));
    expect(changes.some((c) => c.entityId === second.id && c.action === "delete")).toBe(true);
    expect(
      changes
        .filter((c) => c.data)
        .every(
          (c) =>
            Object.keys(c.data as object)
              .sort()
              .join() === "id,revision",
        ),
    ).toBe(true);
  });

  it("alerts the owner once per term before the notice deadline, before the end, and after it", async () => {
    const { create, grant } = api;
    await grant(s.ids.marcus, "contracts", "read");
    const notice = await create({
      title: "Telephony",
      startDate: day(-300),
      endDate: day(70),
      noticePeriodDays: 60,
      ownerId: s.ids.marcus,
    });
    const ending = await create({
      title: "Vending",
      startDate: day(-300),
      endDate: day(5),
      ownerId: s.ids.marcus,
    });
    const ended = await create({ title: "Printing", startDate: day(-300), endDate: day(-3), ownerId: null });
    const later = await create({ title: "Insurance", startDate: day(-30), endDate: day(200) });
    const db = s.ctx.handle.db;
    const sweep = () =>
      sweepDueNotifications(db, { activeModules: ["contracts"], workspaceId: s.ids.workspace });
    const { created } = await sweep();
    const mine = created.filter((n) => n.module === "contracts");
    const about = (id: string) => mine.filter((n) => n.data.subjectId === id);
    expect(about(notice.id)).toMatchObject([
      { type: "contract_notice_due", userId: s.ids.marcus, data: { dueOn: day(10), dueState: "soon" } },
    ]);
    expect(about(ending.id)).toMatchObject([
      { type: "contract_expiring", userId: s.ids.marcus, data: { dueOn: day(5) } },
    ]);
    // No owner: the managers (Ada, the owner of the workspace) hear about it.
    expect(about(ended.id)).toContainEqual(
      expect.objectContaining({ type: "contract_expired", userId: s.ids.ada }),
    );
    expect(about(ended.id).every((n) => n.type === "contract_expired")).toBe(true);
    expect(about(later.id)).toEqual([]);
    expect((await sweep()).created.filter((n) => n.module === "contracts")).toEqual([]);
    const [row] = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, s.ids.marcus), eq(notifications.type, "contract_expiring")));
    expect(row).toBeDefined();
  });

  it("keeps writes behind token actions that are off by default", async () => {
    const { body, req } = api;
    const minted = await body(
      await s.ctx.req("/v1/me/api-tokens", {
        method: "POST",
        cookie: s.ada,
        json: { name: "Agent", scope: "write", tokenActions: ["contracts.edit"] },
      }),
      201,
    );
    const headers = { authorization: `Bearer ${minted.token}`, origin: "" };
    expect((await s.ctx.req(`${base}/contracts`, { headers })).status).toBe(200);
    const json = { commandId: newId(), title: "Agent", partyName: "Bot", startDate: today, currency: "GBP" };
    const refused = await s.ctx.req(`${base}/contracts`, { method: "POST", headers, json });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe("token_not_allowed");
    await body(await req("PUT", "/token-actions/contracts.edit", { enabled: true }));
    await body(await s.ctx.req(`${base}/contracts`, { method: "POST", headers, json }), 201);
  });
});

describe("Contracts without its soft dependencies", () => {
  let s: Session;
  beforeAll(async () => {
    s = await open(["tasks", "docs", "contracts"]);
  }, 60_000);
  afterAll(() => s?.ctx.handle.close());

  it("works with free-text parties and refuses links to inactive modules", async () => {
    const { body, req, create } = client(s);
    const contract = await create({ startDate: today, endDate: day(90) });
    expect(contract).toMatchObject({ partyName: "Sparkle Ltd", customer: null, supplier: null });
    const refused = await req("POST", "/contracts", {
      commandId: newId(),
      title: "X",
      customerId: newId(),
      startDate: today,
      currency: "GBP",
    });
    expect(refused.status).toBe(404);
    expect((await refused.json()).error.code).toBe("module_inactive");
    const [ws] = await s.ctx.handle.db.select().from(workspaces).where(eq(workspaces.slug, "acme"));
    const rows = await s.ctx.handle.db.select().from(contracts).where(eq(contracts.workspaceId, ws!.id));
    expect(rows).toHaveLength(1);
  });

  it("answers 404 when the module is off", async () => {
    const off = await makeApp({ seed: true, activeModules: ["tasks", "docs"] });
    try {
      const ada = (await signIn(off, "ada@knotworking.dev")).cookie;
      const res = await off.req(`${base}/contracts`, { cookie: ada });
      expect(res.status).toBe(404);
    } finally {
      await off.handle.close();
    }
  }, 60_000);
});
