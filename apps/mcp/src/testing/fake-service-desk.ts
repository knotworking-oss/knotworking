import { defaultServiceDeskTargets, newId } from "@knotworking/core";
import type { Hono } from "hono";

const err = (code: string, message: string) => ({ error: { code, message } });

/**
 * The service desk routes the MCP tools call, with one queue and one open ticket. Filters, the
 * reply checks and the response shapes follow apps/server/src/services/service-desk.ts.
 */
export function mountFakeServiceDesk(app: Hono, ws: string) {
  const queue = {
    id: newId(),
    teamId: newId(),
    name: "Support",
    enabled: true,
    targets: defaultServiceDeskTargets,
    schedule: null,
    replyAddress: null,
    satisfactionSurvey: false,
    revision: newId(),
  };
  const taskId = newId();
  const canned = {
    id: newId(),
    queueId: queue.id,
    title: "Looking into it",
    body: "Hi {{requester_name}}, we are looking into {{ticket_number}}. {{status_link}}",
    revision: newId(),
  };
  const ticket = {
    taskId,
    queueId: queue.id,
    queueName: queue.name,
    requesterEmail: "sam@example.com" as string | null,
    requesterName: "Sam" as string | null,
    customerId: null,
    title: "Cannot sign in",
    reference: "SUP-1",
    priority: 1,
    assigneeId: null as string | null,
    teamId: queue.teamId,
    stateType: "triage",
    stateName: "Triage",
    createdAt: "2026-11-12T12:00:00.000Z",
    firstRespondedAt: null as string | null,
    resolvedAt: null,
    businessHours: false,
    waitingOnRequester: false,
    waitingSince: null as string | null,
    firstResponse: { dueAt: "2026-11-12T13:00:00.000Z", state: "on_track" },
    resolution: { dueAt: "2026-11-12T20:00:00.000Z", state: "on_track" },
  };
  const messages: {
    id: string;
    direction: "inbound" | "outbound";
    authorId: string | null;
    body: string;
    createdAt: string;
    emailState: string;
    viaEmail: boolean;
  }[] = [];
  /** The query of every ticket list call, so tests can check what the tools forward. */
  const listQueries: Record<string, string>[] = [];

  app.get(`${ws}/service-desk/queues`, (c) => c.json({ queues: [queue] }));
  app.get(`${ws}/service-desk/canned-replies`, (c) =>
    c.json({ replies: !c.req.query("queueId") || c.req.query("queueId") === queue.id ? [canned] : [] }),
  );
  app.get(`${ws}/service-desk/tickets/:taskId/canned-replies/:cannedId`, (c) => {
    if (c.req.param("taskId") !== taskId || c.req.param("cannedId") !== canned.id)
      return c.json(err("not_found", "Saved reply not found"), 404);
    return c.json({
      body: canned.body
        .replace("{{requester_name}}", ticket.requesterName ?? "there")
        .replace("{{ticket_number}}", ticket.reference),
    });
  });
  app.get(`${ws}/service-desk/tickets`, (c) => {
    const query = c.req.query();
    listQueries.push(query);
    const status = query.status ?? "open";
    const matches =
      (!query.queueId || query.queueId === ticket.queueId) &&
      (status === "open" ||
        (status === "breached" &&
          (ticket.firstResponse.state === "breached" || ticket.resolution.state === "breached")));
    return c.json({ items: matches ? [ticket] : [], nextCursor: null });
  });
  app.get(`${ws}/service-desk/tickets/:taskId`, (c) =>
    c.req.param("taskId") === taskId
      ? c.json({ ticket, messages, satisfaction: [] })
      : c.json(err("not_found", "Ticket not found"), 404),
  );
  app.post(`${ws}/service-desk/tickets/:taskId/replies`, async (c) => {
    if (c.req.param("taskId") !== taskId) return c.json(err("not_found", "Ticket not found"), 404);
    const json = (await c.req.json()) as {
      body: string;
      expectedRequesterEmail?: string | null;
      waitOnRequester?: boolean;
    };
    const body = json.body.trim();
    if (!body) return c.json(err("bad_request", "Write a reply"), 400);
    if (json.expectedRequesterEmail !== undefined && json.expectedRequesterEmail !== ticket.requesterEmail)
      return c.json(err("requester_changed", "The ticket's requester changed."), 409);
    const message = {
      id: newId(),
      direction: "outbound" as const,
      authorId: newId(),
      body,
      createdAt: new Date().toISOString(),
      emailState: ticket.requesterEmail ? "pending" : "none",
      viaEmail: false,
    };
    messages.push(message);
    if (json.waitOnRequester) setWaiting(true);
    return c.json({ id: message.id, emailState: message.emailState }, 201);
  });
  const setWaiting = (waiting: boolean) => {
    ticket.waitingOnRequester = waiting;
    ticket.waitingSince = waiting ? (ticket.waitingSince ?? new Date().toISOString()) : null;
  };
  app.patch(`${ws}/service-desk/tickets/:taskId`, async (c) => {
    if (c.req.param("taskId") !== taskId) return c.json(err("not_found", "Ticket not found"), 404);
    const json = (await c.req.json()) as { waitingOnRequester?: unknown };
    if (typeof json.waitingOnRequester !== "boolean") return c.json(err("bad_request", "Invalid body"), 400);
    setWaiting(json.waitingOnRequester);
    return c.json({ ok: true });
  });
  return { taskId, queue, ticket, messages, listQueries, canned };
}
