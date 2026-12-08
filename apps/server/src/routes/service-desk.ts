import {
  hasModuleLevel,
  serviceDeskPublicReplySchema,
  serviceDeskQueueSchema,
  serviceDeskReplySchema,
  serviceDeskTicketListSchema,
  serviceDeskTicketOpenSchema,
  serviceDeskTicketUpdateSchema,
} from "@knotworking/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, WorkspaceEnv } from "../env";
import { bearerValue, forbidTokens } from "../middleware/auth";
import { assertModule, hideUnreadableLinks, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  deriveServiceDeskLinkKey,
  getTicket,
  listServiceDeskQueues,
  listTickets,
  openTicket,
  readPublicTicket,
  replyAsRequester,
  replyToTicket,
  rotateTicketLink,
  saveServiceDeskQueue,
  ticketStatusLink,
  updateTicket,
} from "../services/service-desk";
import { validate } from "../validate";

const ticketParam = z.object({ taskId: z.uuid().toLowerCase() });
const queueParam = z.object({ queueId: z.uuid().toLowerCase() });
const manage = requireModuleLevel("service_desk", "manage");
const manageQueues = personOrToken("service_desk.manage_queues");
// Replies, and choosing who receives them, send external email: off for tokens by default.
const reply = personOrToken("service_desk.reply");
const customerLink = { customerId: "customers" } as const;

export function serviceDeskRoutes(secret: string) {
  const key = deriveServiceDeskLinkKey(secret);

  return (
    new Hono<WorkspaceEnv>()
      .get("/service-desk/queues", async (c) => {
        assertModule(c, "tasks", "read");
        return c.json({ queues: await listServiceDeskQueues(c.var.db, c.var.workspace.id) });
      })
      .post(
        "/service-desk/queues",
        manageQueues,
        manage,
        validate("json", serviceDeskQueueSchema),
        async (c) => {
          assertModule(c, "tasks", "read");
          return c.json(
            await saveServiceDeskQueue(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json")),
            201,
          );
        },
      )
      .put(
        "/service-desk/queues/:queueId",
        manageQueues,
        manage,
        validate("param", queueParam),
        validate("json", z.strictObject({ revision: z.uuid(), queue: serviceDeskQueueSchema })),
        async (c) => {
          assertModule(c, "tasks", "read");
          const { revision, queue } = c.req.valid("json");
          return c.json(
            await saveServiceDeskQueue(c.var.db, c.var.workspace.id, c.var.user.id, queue, {
              id: c.req.valid("param").queueId,
              revision,
            }),
          );
        },
      )
      .get("/service-desk/tickets", validate("query", serviceDeskTicketListSchema), async (c) => {
        assertModule(c, "tasks", "read");
        const result = await listTickets(c.var.db, c.var.workspace.id, c.req.valid("query"));
        return c.json(hideUnreadableLinks(c, result, customerLink));
      })
      .post("/service-desk/tickets", reply, validate("json", serviceDeskTicketOpenSchema), async (c) => {
        assertModule(c, "tasks", "write");
        const input = c.req.valid("json");
        if (input.customerId) assertModule(c, "customers", "read");
        return c.json(await openTicket(c.var.db, c.var.workspace.id, c.var.user.id, input), 201);
      })
      .get("/service-desk/tickets/:taskId", validate("param", ticketParam), async (c) => {
        assertModule(c, "tasks", "read");
        const result = await getTicket(c.var.db, c.var.workspace.id, c.req.valid("param").taskId);
        return c.json(hideUnreadableLinks(c, result, customerLink));
      })
      .patch(
        "/service-desk/tickets/:taskId",
        reply,
        validate("param", ticketParam),
        validate("json", serviceDeskTicketUpdateSchema),
        async (c) => {
          assertModule(c, "tasks", "write");
          const patch = c.req.valid("json");
          if (patch.customerId !== undefined) assertModule(c, "customers", "read");
          await updateTicket(
            c.var.db,
            c.var.workspace.id,
            c.var.user.id,
            c.req.valid("param").taskId,
            patch,
            hasModuleLevel(c.var.workspace.modules.service_desk, "manage"),
          );
          return c.json({ ok: true });
        },
      )
      .post(
        "/service-desk/tickets/:taskId/replies",
        reply,
        validate("param", ticketParam),
        validate("json", serviceDeskReplySchema),
        async (c) => {
          assertModule(c, "tasks", "write");
          return c.json(
            await replyToTicket(
              c.var.db,
              c.var.workspace.id,
              c.var.user.id,
              c.req.valid("param").taskId,
              c.req.valid("json").body,
              c.req.valid("json").expectedRequesterEmail,
              c.req.valid("json").waitOnRequester,
            ),
            201,
          );
        },
      )
      // The status link is the requester's credential: a person copies or rotates it, never a token.
      .get(
        "/service-desk/tickets/:taskId/link",
        forbidTokens,
        manage,
        validate("param", ticketParam),
        async (c) => {
          assertModule(c, "tasks", "read");
          const { taskId } = c.req.valid("param");
          const { ticket } = await getTicket(c.var.db, c.var.workspace.id, taskId);
          return c.json({
            url: await ticketStatusLink(c.var.db, key, c.var.appUrl, c.var.workspace, ticket.taskId),
          });
        },
      )
      .post(
        "/service-desk/tickets/:taskId/link",
        forbidTokens,
        manage,
        validate("param", ticketParam),
        async (c) => {
          assertModule(c, "tasks", "write");
          const { taskId } = c.req.valid("param");
          await rotateTicketLink(c.var.db, c.var.workspace.id, c.var.user.id, taskId);
          return c.json({
            url: await ticketStatusLink(c.var.db, key, c.var.appUrl, c.var.workspace, taskId),
          });
        },
      )
  );
}

const publicParam = z.object({ slug: z.string().min(1).max(100), taskId: z.uuid().toLowerCase() });

/** The requester's status page: the token travels in the Authorization header, never the URL. */
export function publicServiceDeskRoutes(secret: string) {
  const key = deriveServiceDeskLinkKey(secret);
  const route = "/service-desk/:slug/:taskId";
  return new Hono<AppEnv>()
    .get(route, validate("param", publicParam), async (c) => {
      const { slug, taskId } = c.req.valid("param");
      const token = bearerValue(c.req.raw.headers) ?? "";
      c.header("Cache-Control", "no-store");
      return c.json(await readPublicTicket(c.var.db, key, slug, taskId, token, c.var.activeModules));
    })
    .post(
      `${route}/replies`,
      validate("param", publicParam),
      validate("json", serviceDeskPublicReplySchema),
      async (c) => {
        const { slug, taskId } = c.req.valid("param");
        const token = bearerValue(c.req.raw.headers) ?? "";
        const result = await replyAsRequester(
          c.var.db,
          key,
          slug,
          taskId,
          token,
          c.req.valid("json").body,
          c.var.activeModules,
        );
        c.var.syncHub.nudge(result.workspaceId);
        c.header("Cache-Control", "no-store");
        return c.json({ received: true }, 201);
      },
    );
}
