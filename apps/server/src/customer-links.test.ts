import { createHash } from "node:crypto";
import { addDays, newId, todayInZone, DEFAULT_TIME_ZONE } from "@knotworking/core";
import {
  customerLinks,
  customers,
  serviceQuotes,
  salesOrders,
  workspaces,
  workspaceMembers,
} from "@knotworking/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prepareDespatch } from "./despatch-test-helpers";
import { makeApp, signIn, type Res, type TestCtx } from "./test-utils";

const ws = "/v1/workspaces/acme";
const today = todayInZone(DEFAULT_TIME_ZONE);
type RecordVersion = { id: string; revision: number };

describe("customer self-service", () => {
  let ctx: TestCtx, ada: string, marcus: string, actorId: string, workspaceId: string, teamId: string;
  let customerId: string, otherCustomerId: string, product: string, location: string;
  const staff = (method: string, path: string, json?: unknown, cookie = ada) =>
    ctx.req(ws + path, { method, cookie, json });
  const publicCall = (token: string, endpoint = "view", json?: unknown) =>
    ctx.req(`/v1/public/customer-links/${endpoint}`, {
      method: json === undefined ? "GET" : "POST",
      json,
      headers: { authorization: `Bearer ${token}` },
    });
  const json = async (request: Promise<Res>, code = 200) => {
    const response = await request;
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(code);
    return body;
  };
  const customer = (code: string) =>
    json(staff("POST", "/customers", { code, name: `Customer ${code}`, address: "Private address" }), 201);
  const path = (kind: string, record: RecordVersion) => `/customer-links/${kind}/${record.id}`;
  const issue = async (kind: string, record: RecordVersion) => {
    const result = await json(
      staff("POST", path(kind, record), { expectedRevision: record.revision, expiresInHours: 24 }),
      201,
    );
    const url = new URL(result.url);
    expect(url.pathname).toBe("/public/customer-access");
    expect(url.search).toBe("");
    expect(url.hash).toMatch(/^#[A-Za-z0-9_-]{43}$/);
    return { id: result.id as string, token: url.hash.slice(1) };
  };
  const accept = (token: string, record: RecordVersion, name = "Sam Buyer") =>
    publicCall(token, "accept", { accept: true, name, revision: record.revision });

  async function serviceQuote() {
    const draft = await json(
      staff("POST", "/client-services", {
        commandId: newId(),
        customerId,
        title: "Workflow review",
        scope: "Review and report",
        currency: "GBP",
        unitPrice: 50,
        quotedMinutes: 120,
        deliveryDate: today,
      }),
      201,
    );
    expect(
      (
        await staff("POST", path("service-quote", draft), {
          expectedRevision: draft.revision,
          expiresInHours: 24,
        })
      ).status,
    ).toBe(404);
    return json(
      staff("POST", `/client-services/${draft.id}/decision`, {
        commandId: newId(),
        action: "issue",
        expectedRevision: draft.revision,
        reason: "Reviewed quote",
      }),
    );
  }

  async function salesRecord(kind: "quote" | "order", validUntil?: string) {
    const draft = await json(
      staff("POST", "/sales/orders", {
        commandId: newId(),
        kind,
        document: {
          customerId,
          currency: "GBP",
          validUntil,
          terms: "Payment within 30 days",
          notes: "Internal discount ceiling",
          lines: [
            {
              itemId: product,
              quantity: 10,
              unit: "kg",
              dueOn: today,
              unitPrice: 10,
              note: "Internal line note",
            },
          ],
        },
      }),
      201,
    );
    return json(
      staff("POST", `/sales/orders/${draft.id}/${kind === "quote" ? "issue" : "confirm"}`, {
        commandId: newId(),
        expectedRevision: draft.revision,
        reason: "Reviewed by sales",
      }),
    );
  }

  beforeAll(async () => {
    ctx = await makeApp({ seed: true, publicRateLimit: { max: 1000, windowMs: 60_000 } });
    ada = (await signIn(ctx, "ada@knotworking.dev")).cookie;
    marcus = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    const boot = await json(staff("GET", "/bootstrap"));
    actorId = boot.users.find((user: { email: string }) => user.email === "ada@knotworking.dev").id;
    workspaceId = boot.workspace.id;
    teamId = boot.teams[0].id;
    customerId = (await customer("SELF-SERVICE")).id;
    otherCustomerId = (await customer("OTHER")).id;
    product = (
      await json(
        staff("POST", "/items", {
          code: "SELF-ITEM",
          name: "Oat cereal",
          type: "finished",
          unit: "kg",
        }),
        201,
      )
    ).id;
    location = (await json(staff("POST", "/stock/locations", { code: "SELF-LOC", name: "Warehouse" }), 201))
      .id;
  }, 60_000);

  afterAll(() => ctx?.handle.close());

  it("records one customer acceptance with evidence and leaves the delivery handoff to staff", async () => {
    const quote = await serviceQuote();
    const link = await issue("service-quote", quote);
    const second = await issue("service-quote", quote);
    const result = await publicCall(link.token);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await result.json()).toEqual({
      accepted: false,
      view: {
        kind: "service-quote",
        reference: quote.reference,
        revision: quote.revision,
        customer: "Customer SELF-SERVICE",
        title: "Workflow review",
        scope: "Review and report",
        deliveryDate: today,
        currency: "GBP",
        unitPrice: 50,
        quotedMinutes: 120,
        total: "100.00",
        statement: "I accept this quote on behalf of the named customer.",
      },
    });
    expect((await ctx.req("/v1/me", { headers: { authorization: `Bearer ${link.token}` } })).status).toBe(
      401,
    );
    expect((await staff("GET", path("service-quote", quote), undefined, marcus)).status).toBe(403);
    expect((await publicCall(link.token, "pdf")).status).toBe(404);
    expect((await accept(link.token, { ...quote, revision: quote.revision + 1 })).status).toBe(404);
    expect(
      (await publicCall(link.token, "accept", { name: "Sam Buyer", revision: quote.revision })).status,
    ).toBe(400);
    const [first, retry] = await Promise.all([accept(link.token, quote), accept(link.token, quote)]);
    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect((await accept(link.token, quote, "Different Buyer")).status).toBe(409);
    expect((await accept(second.token, quote)).status).toBe(409);
    expect(await json(publicCall(second.token))).toMatchObject({ accepted: true });

    const register = await json(staff("GET", path("service-quote", quote)));
    expect(register.acceptances).toHaveLength(1);
    expect(register.acceptances[0]).toMatchObject({
      id: link.id,
      issuedBy: actorId,
      acceptedByName: "Sam Buyer",
      revision: quote.revision,
      evidence: { total: "100.00", statement: "I accept this quote on behalf of the named customer." },
    });
    expect(JSON.stringify(register)).not.toContain(link.token);
    const [stored] = await ctx.handle.db.select().from(customerLinks).where(eq(customerLinks.id, link.id));
    expect(stored?.tokenHash).toBe(createHash("sha256").update(link.token).digest("hex"));

    expect(await json(staff("GET", `/client-services/${quote.id}`))).toMatchObject({
      status: "issued",
      projectId: null,
    });
    const handed = await json(
      staff("POST", `/client-services/${quote.id}/decision`, {
        commandId: newId(),
        action: "accept",
        reason: "Reviewed customer link evidence",
        expectedRevision: quote.revision,
        teamId,
        leadId: actorId,
      }),
    );
    expect(handed.projectId).toBeTruthy();
    expect((await publicCall(link.token)).status).toBe(404);
    expect((await json(staff("GET", path("service-quote", quote)))).acceptances).toHaveLength(1);

    const service = await issue("service-status", handed);
    expect((await json(publicCall(service.token))).view).toEqual({
      kind: "service-status",
      reference: quote.reference,
      customer: "Customer SELF-SERVICE",
      title: "Workflow review",
      deliveryDate: today,
      status: "in progress",
    });
    await json(
      staff("POST", `/client-services/${quote.id}/decision`, {
        commandId: newId(),
        action: "cancel",
        reason: "Project no longer required",
        expectedRevision: handed.revision,
      }),
    );
    expect((await json(publicCall(service.token))).view.status).toBe("cancelled");
  });

  it("enforces tenant, customer, record, revision, activity, expiry and revocation bindings", async () => {
    const quote = await serviceQuote();
    const another = await serviceQuote();
    const link = await issue("service-quote", quote);
    const expired = await issue("service-quote", quote);
    const token = link.token;
    const revoke = (target: RecordVersion, id: string) =>
      staff("DELETE", `${path("service-quote", target)}/${id}`);
    expect((await revoke(another, link.id)).status).toBe(404);
    const [otherWorkspace] = await ctx.handle.db
      .insert(workspaces)
      .values({ slug: "link-tenant", name: "Other tenant" })
      .returning();
    await ctx.handle.db
      .insert(workspaceMembers)
      .values({ workspaceId: otherWorkspace!.id, userId: actorId, role: "owner" });
    expect(
      (
        await ctx.req(`/v1/workspaces/link-tenant${path("service-quote", quote)}/${link.id}`, {
          method: "DELETE",
          cookie: ada,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await ctx.req(`/v1/workspaces/link-tenant${path("service-quote", quote)}`, {
          method: "POST",
          cookie: ada,
          json: { expectedRevision: quote.revision, expiresInHours: 24 },
        })
      ).status,
    ).toBe(404);
    expect((await publicCall("a".repeat(43))).status).toBe(404);
    expect(
      (
        await staff("POST", path("service-quote", quote), {
          expectedRevision: quote.revision + 1,
          expiresInHours: 24,
        })
      ).status,
    ).toBe(409);

    const db = ctx.handle.db;
    await db
      .update(customerLinks)
      .set({ expiresAt: new Date(Date.now() - 1), createdAt: new Date(Date.now() - 60_000) })
      .where(eq(customerLinks.id, expired.id));
    expect((await publicCall(expired.token)).status).toBe(404);
    expect((await accept(expired.token, quote)).status).toBe(404);

    await db
      .update(serviceQuotes)
      .set({ revision: quote.revision + 1 })
      .where(eq(serviceQuotes.id, quote.id));
    expect((await publicCall(token)).status).toBe(404);
    expect((await accept(token, quote)).status).toBe(404);
    await db
      .update(serviceQuotes)
      .set({ revision: quote.revision, customerId: otherCustomerId })
      .where(eq(serviceQuotes.id, quote.id));
    expect((await publicCall(token)).status).toBe(404);
    await db.update(serviceQuotes).set({ customerId }).where(eq(serviceQuotes.id, quote.id));
    await db.update(customers).set({ status: "archived" }).where(eq(customers.id, customerId));
    expect((await accept(token, quote)).status).toBe(404);
    await db.update(customers).set({ status: "active" }).where(eq(customers.id, customerId));
    await db
      .update(workspaces)
      .set({ enabledModules: ["customers"] })
      .where(eq(workspaces.id, workspaceId));
    expect((await publicCall(token)).status).toBe(404);
    await db.update(workspaces).set({ enabledModules: null }).where(eq(workspaces.id, workspaceId));

    expect((await revoke(quote, link.id)).status).toBe(204);
    expect((await revoke(quote, link.id)).status).toBe(204);
    expect((await publicCall(token)).status).toBe(404);
    const cancelled = await issue("service-quote", another);
    await json(
      staff("POST", `/client-services/${another.id}/decision`, {
        commandId: newId(),
        action: "cancel",
        reason: "Withdrawn by staff",
        expectedRevision: another.revision,
      }),
    );
    expect((await accept(cancelled.token, another)).status).toBe(404);
  });

  it("keeps sales acceptance separate from conversion and drops voided deliveries from order status", async () => {
    const quote = await salesRecord("quote", addDays(today, 7));
    const link = await issue("sales-quote", quote);
    const view = (await json(publicCall(link.token))).view;
    expect(view).toMatchObject({ kind: "sales-quote", total: "100.00", terms: "Payment within 30 days" });
    expect(view.lines).toEqual([
      { itemName: "Oat cereal", quantity: 10, unit: "kg", unitPrice: 10, value: "100.00", dueOn: today },
    ]);
    const serialized = JSON.stringify(view);
    for (const hidden of ["Internal", "Private address", customerId, product, actorId]) {
      expect(serialized).not.toContain(hidden);
    }
    expect((await accept(link.token, quote)).status).toBe(200);
    expect(await json(staff("GET", `/sales/orders/${quote.id}`))).toMatchObject({ convertedOrderId: null });
    const converted = await json(
      staff("POST", `/sales/orders/${quote.id}/convert`, {
        commandId: newId(),
        expectedRevision: quote.revision,
        reason: "Reviewed the customer acceptance",
      }),
    );
    expect(converted.status).toBe("draft");
    expect((await publicCall(link.token)).status).toBe(404);

    const expires = await salesRecord("quote", today);
    const expiresLink = await issue("sales-quote", expires);
    await ctx.handle.db
      .update(salesOrders)
      .set({ validUntil: addDays(today, -1) })
      .where(eq(salesOrders.id, expires.id));
    expect((await accept(expiresLink.token, expires)).status).toBe(404);

    const order = await salesRecord("order");
    const orderLink = await issue("order-status", order);
    const status = async () => (await json(publicCall(orderLink.token))).view;
    expect(await status()).toEqual({
      kind: "order-status",
      reference: order.reference,
      customer: "Customer SELF-SERVICE",
      status: "confirmed",
      delivery: { status: "awaiting despatch", hasReturns: false },
    });
    const lot = await json(
      staff("POST", "/stock/receipts", {
        itemId: product,
        locationId: location,
        lotCode: "SELF-LOT",
        quantity: 20,
        unit: "kg",
        receivedOn: today,
        reason: "Opening stock",
        expiresOn: addDays(today, 20),
        expiryType: "best_before",
      }),
      201,
    );
    const despatch = await json(
      staff("POST", "/despatch", {
        customerId,
        despatchedOn: today,
        lines: [{ lotId: lot.id, locationId: location, quantity: 4, unit: "kg" }],
      }),
      201,
    );
    const prepared = await prepareDespatch(staff, despatch.id);
    const shipped = await json(
      staff("POST", `/despatch/${despatch.id}/confirm`, {
        commandId: newId(),
        expectedUpdatedAt: prepared.stamp,
      }),
    );
    await json(
      staff("POST", `/sales/orders/${order.id}/fulfilments`, {
        commandId: newId(),
        expectedRevision: order.revision,
        orderLineId: order.lines[0].id,
        despatchLineId: despatch.lines[0].id,
        reason: "Fulfilled part of the order",
      }),
    );
    expect((await status()).delivery.status).toBe("partially despatched");
    await json(
      staff("POST", `/despatch/${despatch.id}/void`, {
        commandId: newId(),
        expectedUpdatedAt: shipped.updatedAt,
        reason: "Shipment recalled",
      }),
    );
    expect((await status()).delivery.status).toBe("awaiting despatch");
  });

  it("downloads only the bound issued invoice PDF", async () => {
    const draft = await json(
      staff("POST", "/invoicing", {
        commandId: newId(),
        kind: "manual",
        date: today,
        dueDate: addDays(today, 30),
        customerId,
        currency: "GBP",
        lines: [{ description: "Review", unit: "", quantity: "1", unitPrice: "50", taxRate: 0 }],
      }),
      201,
    );
    const issueInput = { expectedRevision: draft.revision, expiresInHours: 24 };
    expect((await staff("POST", path("invoice", draft), issueInput)).status).toBe(404);
    const invoice = await json(
      staff("POST", `/invoicing/${draft.id}/decision`, {
        commandId: newId(),
        action: "issue",
        expectedRevision: draft.revision,
        reason: "Reviewed invoice",
      }),
    );
    const link = await issue("invoice", invoice);
    expect((await json(publicCall(link.token))).view).toEqual({
      kind: "invoice",
      reference: invoice.number,
      customer: "Customer SELF-SERVICE",
      date: today,
      dueDate: addDays(today, 30),
    });
    const pdf = await publicCall(link.token, "pdf");
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(
      Buffer.from(await pdf.arrayBuffer())
        .subarray(0, 5)
        .toString(),
    ).toBe("%PDF-");
    expect((await publicCall(link.token, "pdf?recordId=" + newId())).status).toBe(200);
    expect((await accept(link.token, invoice)).status).toBe(404);
    expect((await staff("DELETE", `${path("invoice", invoice)}/${link.id}`)).status).toBe(204);
    expect((await publicCall(link.token, "pdf")).status).toBe(404);
  });
});
