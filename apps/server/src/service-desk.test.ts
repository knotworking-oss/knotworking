import { createHmac } from "node:crypto";
import { defaultServiceDeskTargets, newId, type ServiceDeskQueueInput } from "@knotworking/core";
import { notifications, serviceDeskMessages, serviceDeskTickets } from "@knotworking/db";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sweepDueNotifications } from "./services/notification-sweep";
import { deriveServiceDeskLinkKey, sendServiceDeskEmails, ticketToken } from "./services/service-desk";
import { APP_URL, makeApp, signIn, TEST_SECRET, type TestCtx } from "./test-utils";

// Built, not a literal: a fake relay credential of the shape secret scanners flag.
const emailSecret = "relay-".padEnd(40, "test-");
const modules = ["tasks", "intake", "service_desk", "customers"] as const;

describe("service desk", () => {
  let ctx: TestCtx;
  let owner: string;
  let member: string;
  let workspaceId: string;
  let teamId: string;
  let otherTeamId: string;
  let triageStateId: string;
  let doneStateId: string;
  let ownerId: string;
  let queue: { id: string; revision: string };
  const key = deriveServiceDeskLinkKey(TEST_SECRET);
  const call = (path: string, method = "GET", json?: unknown, cookie = owner) =>
    ctx.req(`/v1/workspaces/acme${path}`, { method, json, cookie });
  const statusPage = (taskId: string, token: string, method = "GET", json?: unknown) =>
    ctx.req(`/v1/public/service-desk/acme/${taskId}${method === "POST" ? "/replies" : ""}`, {
      method,
      json,
      headers: { authorization: `Bearer ${token}` },
    });
  const queueInput = (patch: Partial<ServiceDeskQueueInput> = {}): ServiceDeskQueueInput => ({
    name: "Support",
    teamId,
    enabled: true,
    targets: defaultServiceDeskTargets,
    ...patch,
  });
  const nonceOf = async (taskId: string) =>
    (await ctx.handle.db.select().from(serviceDeskTickets).where(eq(serviceDeskTickets.taskId, taskId)))[0]!
      .accessNonce;

  async function publicForm() {
    const res = await call("/intake/forms", "POST", {
      name: "Support request",
      teamId,
      projectId: null,
      triageStateId,
      acceptStateId: (await (await call("/bootstrap")).json()).workflowStates.find(
        (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === "unstarted",
      ).id,
      enabled: true,
      emailEnabled: true,
      visibility: "public",
      fields: [
        { target: "title", label: "Subject", required: true },
        { target: "description", label: "Details", required: false },
        { target: "requesterEmail", label: "Your email", required: false },
        { target: "requesterName", label: "Your name", required: false },
      ],
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string; revision: string };
  }

  async function submitPublic(form: { id: string; revision: string }, answers: Record<string, string>) {
    const { challenge } = await (await ctx.req(`/v1/public/intake/acme/${form.id}`)).json();
    const res = await ctx.req(`/v1/public/intake/acme/${form.id}`, {
      method: "POST",
      json: { key: newId(), revision: form.revision, challenge, answers },
    });
    expect(res.status, await res.clone().text()).toBe(202);
    const [ticket] = await ctx.handle.db
      .select()
      .from(serviceDeskTickets)
      .where(eq(serviceDeskTickets.requesterEmail, (answers.requesterEmail ?? "missing").toLowerCase()));
    expect(ticket).toBeDefined();
    return ticket!;
  }

  beforeAll(async () => {
    ctx = await makeApp({
      seed: true,
      activeModules: [...modules],
      intakeEmailSecret: emailSecret,
      publicRateLimit: { max: 500, windowMs: 60_000 },
    });
    const ada = await signIn(ctx, "ada@knotworking.dev");
    owner = ada.cookie;
    member = (await signIn(ctx, "marcus@knotworking.dev")).cookie;
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
    const boot = await (await call("/bootstrap")).json();
    workspaceId = boot.workspace.id;
    ownerId = boot.users.find((u: { email: string }) => u.email === "ada@knotworking.dev").id;
    teamId = boot.teams[0].id;
    otherTeamId = boot.teams[1].id;
    doneStateId = boot.workflowStates.find(
      (s: { teamId: string; type: string }) => s.teamId === teamId && s.type === "completed",
    ).id;
    const state = await call(`/teams/${teamId}/states`, "POST", { name: "Triage", type: "triage" });
    expect(state.status, await state.clone().text()).toBe(201);
    triageStateId = (await state.json()).id;
  }, 120_000);
  afterAll(async () => ctx?.handle.close());

  it("keeps one queue per team, needs manage and rejects stale revisions", async () => {
    expect((await call("/service-desk/queues", "POST", queueInput(), member)).status).toBe(403);
    const res = await call("/service-desk/queues", "POST", queueInput());
    expect(res.status, await res.clone().text()).toBe(201);
    queue = await res.json();
    expect((await call("/service-desk/queues", "POST", queueInput({ name: "Again" }))).status).toBe(409);
    const moved = await call(`/service-desk/queues/${queue.id}`, "PUT", {
      revision: queue.revision,
      queue: queueInput({ teamId: otherTeamId }),
    });
    expect(moved.status).toBe(400);
    const renamed = await call(`/service-desk/queues/${queue.id}`, "PUT", {
      revision: queue.revision,
      queue: queueInput({ name: "Customer support" }),
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const stale = await call(`/service-desk/queues/${queue.id}`, "PUT", {
      revision: queue.revision,
      queue: queueInput(),
    });
    expect(stale.status).toBe(409);
    queue = await renamed.json();
    const { queues } = await (await call("/service-desk/queues", "GET", undefined, member)).json();
    expect(queues).toEqual([expect.objectContaining({ id: queue.id, name: "Customer support" })]);
  });

  it("turns public submissions into tickets with derived targets", async () => {
    const form = await publicForm();
    const saved = await submitPublic(form, {
      title: "Printer is on fire",
      description: "Please help",
      requesterEmail: "Requester@Example.com",
      requesterName: "Robin",
    });
    expect(saved).toMatchObject({ queueId: queue.id, requesterName: "Robin", openedBy: null });
    const detail = await (await call(`/service-desk/tickets/${saved!.taskId}`)).json();
    expect(detail.ticket).toMatchObject({
      title: "Printer is on fire",
      firstRespondedAt: null,
      firstResponse: { state: "on_track" },
      resolution: { state: "none" },
    });
    expect(detail.ticket).not.toHaveProperty("accessNonce");
    const list = await (await call(`/service-desk/tickets?queueId=${queue.id}`)).json();
    expect(list.items.map((t: { taskId: string }) => t.taskId)).toContain(saved!.taskId);

    expect(
      (await call(`/service-desk/tickets/${saved!.taskId}`, "PATCH", { requesterEmail: "nope" })).status,
    ).toBe(400);
  });

  it("emails replies with a status link the requester can read and answer", async () => {
    const form = await publicForm();
    const { taskId } = await submitPublic(form, {
      title: "Cannot sign in",
      requesterEmail: "sam@example.com",
    });
    const comment = await call(`/tasks/${taskId}/comments`, "POST", {
      body: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Internal only" }] }],
      },
    });
    expect(comment.status, await comment.clone().text()).toBe(201);

    const reply = await call(`/service-desk/tickets/${taskId}/replies`, "POST", { body: "We are on it." });
    expect(reply.status, await reply.clone().text()).toBe(201);
    // The reply sends in the background; the worker's drain picks up anything it left.
    await vi.waitFor(async () => {
      await sendServiceDeskEmails(ctx.handle.db);
      expect(ctx.mailer.sent.some((m) => m.to === "sam@example.com")).toBe(true);
    });
    const mail = ctx.mailer.sent.find((m) => m.to === "sam@example.com");
    expect(mail?.text).toContain("We are on it.");
    const token = ticketToken(key, taskId, await nonceOf(taskId));
    expect(mail?.text).toContain(`${APP_URL}/public/service-desk/acme/${taskId}#${token}`);
    const [message] = await ctx.handle.db
      .select()
      .from(serviceDeskMessages)
      .where(eq(serviceDeskMessages.taskId, taskId));
    expect(message).toMatchObject({ direction: "outbound", emailState: "sent" });
    const detail = await (await call(`/service-desk/tickets/${taskId}`)).json();
    expect(detail.ticket.firstResponse.state).toBe("met");

    const page = await statusPage(taskId, token);
    expect(page.status, await page.clone().text()).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const view = await page.json();
    expect(Object.keys(view).sort()).toEqual(
      ["messages", "openedAt", "reference", "status", "title", "updatedAt", "workspaceName"].sort(),
    );
    expect(view.status).toBe("received");
    expect(view.messages.map((m: { body: string }) => m.body)).toEqual(["We are on it."]);
    expect(JSON.stringify(view)).not.toContain("Internal only");

    expect((await statusPage(taskId, "x".repeat(43))).status).toBe(404);
    expect((await statusPage(newId(), token)).status).toBe(404);
    const answered = await statusPage(taskId, token, "POST", { body: "Thanks!" });
    expect(answered.status, await answered.clone().text()).toBe(201);
    const notices = await ctx.handle.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.type, "service_desk_reply_received"), eq(notifications.userId, ownerId)));
    expect(notices.some((n) => n.data.subjectId === taskId)).toBe(true);

    // Rotating the link revokes every copy sent so far.
    expect((await call(`/service-desk/tickets/${taskId}/link`, "POST", undefined, member)).status).toBe(403);
    const rotated = await call(`/service-desk/tickets/${taskId}/link`, "POST");
    expect(rotated.status).toBe(200);
    const { url } = await rotated.json();
    expect((await statusPage(taskId, token)).status).toBe(404);
    expect((await statusPage(taskId, url.split("#")[1])).status).toBe(200);
  });

  it("limits requester replies and closes the page with the module", async () => {
    const form = await publicForm();
    const ticket = await submitPublic(form, { title: "Busy requester", requesterEmail: "busy@example.com" });
    const token = ticketToken(key, ticket.taskId, ticket.accessNonce);
    for (let i = 0; i < 20; i++)
      expect((await statusPage(ticket.taskId, token, "POST", { body: `Reply ${i}` })).status).toBe(201);
    expect((await statusPage(ticket.taskId, token, "POST", { body: "One more" })).status).toBe(429);
    expect((await statusPage(ticket.taskId, token, "POST", { body: "   " })).status).toBe(400);
    expect(
      (await call("/module-settings", "PATCH", { modules: ["tasks", "intake", "customers"] })).status,
    ).toBe(200);
    expect((await statusPage(ticket.taskId, token)).status).toBe(404);
    expect((await call("/module-settings", "PATCH", { modules: [...modules] })).status).toBe(200);
  });

  it("opens tickets on existing tasks and takes the requester from relayed email", async () => {
    const task = await call("/tasks", "POST", { title: "Phone call", teamId });
    expect(task.status, await task.clone().text()).toBe(201);
    const { id: taskId } = await task.json();
    const open = { taskId, requesterEmail: "caller@example.com", requesterName: null, customerId: null };
    expect((await call("/service-desk/tickets", "POST", open)).status).toBe(201);
    expect((await call("/service-desk/tickets", "POST", open)).status).toBe(409);
    const other = await call("/tasks", "POST", { title: "Elsewhere", teamId: otherTeamId });
    const { id: otherTask } = await other.json();
    expect((await call("/service-desk/tickets", "POST", { ...open, taskId: otherTask })).status).toBe(400);

    // Email-enabled forms can't require requester fields; the verified sender fills them.
    const form = await publicForm();
    const relay = createHmac("sha256", emailSecret)
      .update(`knotworking-intake-email/v1:acme:${form.id}`)
      .digest("hex");
    const res = await ctx.req(`/v1/public/intake/acme/${form.id}/email`, {
      method: "POST",
      headers: { authorization: `Bearer ${relay}` },
      json: {
        messageId: "<ticket@relay.test>",
        subject: "Invoice question",
        text: "Hello",
        from: { address: "Billing@Customer.test", name: "Billing team" },
      },
    });
    expect(res.status, await res.clone().text()).toBe(202);
    const [ticket] = await ctx.handle.db
      .select()
      .from(serviceDeskTickets)
      .where(eq(serviceDeskTickets.requesterEmail, "billing@customer.test"));
    expect(ticket).toMatchObject({ requesterName: "Billing team", queueId: queue.id });
  });

  it("drops queued email once the requester changes, even back to the same address", async () => {
    const task = await call("/tasks", "POST", { title: "Shared inbox", teamId });
    const { id: taskId } = await task.json();
    const open = { taskId, requesterEmail: "first@example.com", requesterName: null, customerId: null };
    expect((await call("/service-desk/tickets", "POST", open)).status).toBe(201);
    const [queued] = await ctx.handle.db
      .insert(serviceDeskMessages)
      .values({
        workspaceId,
        taskId,
        direction: "outbound",
        authorId: ownerId,
        body: "Queued for the first requester",
        emailTo: "first@example.com",
        emailRequesterVersion: 0,
        emailState: "pending",
      })
      .returning();
    for (const requesterEmail of ["second@example.com", "first@example.com"])
      expect((await call(`/service-desk/tickets/${taskId}`, "PATCH", { requesterEmail })).status).toBe(200);
    await sendServiceDeskEmails(ctx.handle.db, [queued!.id]);
    const [after] = await ctx.handle.db
      .select()
      .from(serviceDeskMessages)
      .where(eq(serviceDeskMessages.id, queued!.id));
    expect(after!.emailState).toBe("skipped");
    expect(ctx.mailer.sent.some((m) => m.text.includes("Queued for the first requester"))).toBe(false);

    // A reply written for another requester is refused rather than sent to the current one.
    const stale = await call(`/service-desk/tickets/${taskId}/replies`, "POST", {
      body: "Written for the second requester",
      expectedRequesterEmail: "second@example.com",
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("requester_changed");
    const current = await call(`/service-desk/tickets/${taskId}/replies`, "POST", {
      body: "Written for the first requester",
      expectedRequesterEmail: "first@example.com",
    });
    expect(current.status, await current.clone().text()).toBe(201);
  });

  it("notifies missed targets once and stops counting resolved tickets", async () => {
    const task = await call("/tasks", "POST", { title: "Overdue", teamId, priority: 1 });
    const { id: taskId } = await task.json();
    await call("/service-desk/tickets", "POST", {
      taskId,
      requesterEmail: null,
      requesterName: null,
      customerId: null,
    });
    // Urgent: first response within an hour. Backdate the ticket two hours.
    await ctx.handle.db
      .update(serviceDeskTickets)
      .set({ createdAt: new Date(Date.now() - 2 * 3_600_000) })
      .where(eq(serviceDeskTickets.taskId, taskId));
    const breached = await (await call("/service-desk/tickets?status=breached")).json();
    expect(breached.items.map((t: { taskId: string }) => t.taskId)).toContain(taskId);
    const sweep = () => sweepDueNotifications(ctx.handle.db, { activeModules: [...modules], workspaceId });
    const first = await sweep();
    expect(first.created).toContainEqual(
      expect.objectContaining({
        type: "service_desk_sla_breached",
        userId: ownerId,
        data: expect.objectContaining({ subjectId: taskId, serviceTarget: "first_response" }),
      }),
    );
    expect((await sweep()).created.filter((n) => n.data.subjectId === taskId)).toHaveLength(0);

    expect((await call(`/tasks/${taskId}`, "PATCH", { stateId: doneStateId })).status).toBe(200);
    const resolved = await (await call("/service-desk/tickets?status=resolved")).json();
    expect(resolved.items.find((t: { taskId: string }) => t.taskId === taskId)).toMatchObject({
      resolution: { state: "met" },
      firstResponse: { state: "breached" },
    });
  });

  it("keeps replies behind the token action and refuses tokens the status link", async () => {
    const tokenRes = await ctx.req("/v1/me/api-tokens", {
      method: "POST",
      cookie: owner,
      json: { name: "Agent", scope: "write", modules: ["tasks", "intake", "service_desk"] },
    });
    expect(tokenRes.status, await tokenRes.clone().text()).toBe(201);
    const { token } = await tokenRes.json();
    const headers = { authorization: `Bearer ${token}` };
    const listed = await ctx.req("/v1/workspaces/acme/service-desk/tickets", { headers });
    expect(listed.status, await listed.clone().text()).toBe(200);
    const { items } = await listed.json();
    expect(items.length).toBeGreaterThan(0);
    const replyRes = await ctx.req(`/v1/workspaces/acme/service-desk/tickets/${items[0].taskId}/replies`, {
      method: "POST",
      headers,
      json: { body: "From an agent" },
    });
    expect(replyRes.status).toBe(403);
    expect((await replyRes.json()).error.code).toBe("token_not_allowed");
    const link = await ctx.req(`/v1/workspaces/acme/service-desk/tickets/${items[0].taskId}/link`, {
      headers,
    });
    expect(link.status).toBe(403);
  });
});
