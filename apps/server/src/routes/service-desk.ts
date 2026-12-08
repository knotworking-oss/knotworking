import {
  hasModuleLevel,
  SERVICE_DESK_MAX_FILES,
  serviceDeskCannedReplySchema,
  serviceDeskSurveyResponseSchema,
  serviceDeskTargetOverridesSchema,
  serviceDeskPublicReplySchema,
  serviceDeskQueueSchema,
  serviceDeskReplySchema,
  serviceDeskTicketListSchema,
  serviceDeskTicketOpenSchema,
  serviceDeskTicketUpdateSchema,
} from "@knotworking/core";
import { Hono, type Context } from "hono";
import { z } from "zod";
import type { AppEnv, WorkspaceEnv } from "../env";
import { badRequest } from "../errors";
import { discardUploads, receiveUploads, type ParsedUpload } from "../upload";
import { serveAttachment } from "./attachments";
import { bearerValue, forbidTokens } from "../middleware/auth";
import { assertModule, hideUnreadableLinks, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  applyCannedReply,
  deriveServiceDeskLinkKey,
  publicTicketWorkspace,
  readSatisfactionSurvey,
  recordSatisfaction,
  requesterAttachment,
  satisfactionReport,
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
import {
  getCustomerTargets,
  listCannedReplies,
  saveCannedReply,
  saveCustomerTargets,
} from "../services/service-desk-settings";
import { validate } from "../validate";

const ticketParam = z.object({ taskId: z.uuid().toLowerCase() });
const queueParam = z.object({ queueId: z.uuid().toLowerCase() });
const manage = requireModuleLevel("service_desk", "manage");
const manageSettings = personOrToken("service_desk.manage_settings");
const manageQueues = personOrToken("service_desk.manage_queues");
// Replies, and choosing who receives them, send external email: off for tokens by default.
const reply = personOrToken("service_desk.reply");
const customerLink = { customerId: "customers" } as const;

const id = z.uuid().toLowerCase();
const cannedParam = z.object({ cannedId: id });
const customerParam = z.object({ customerId: id });
const revisionQuery = z.object({ revision: id });

async function withReplyFiles<T>(
  c: Context<AppEnv> | Context<WorkspaceEnv>,
  workspaceId: string,
  save: (reply: unknown, files: ParsedUpload["file"][]) => Promise<T>,
) {
  const { storage, uploadMaxBytes } = c.var;
  const { fields, files } = await receiveUploads(c.req.raw, {
    storage,
    maxBytes: uploadMaxBytes,
    workspaceId,
    maxFiles: SERVICE_DESK_MAX_FILES,
    fieldNames: new Set(["reply"]),
  });
  try {
    let input: unknown;
    try {
      input = JSON.parse(fields.reply ?? "");
    } catch {
      throw badRequest("Send the reply as JSON in the reply field");
    }
    return await save(input, files);
  } catch (err) {
    await discardUploads(storage, files);
    throw err;
  }
}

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
      .get(
        "/service-desk/canned-replies",
        validate("query", z.object({ queueId: id.optional() })),
        async (c) =>
          c.json({
            replies: await listCannedReplies(c.var.db, c.var.workspace.id, c.req.valid("query").queueId),
          }),
      )
      .post(
        "/service-desk/canned-replies",
        manageSettings,
        manage,
        validate("json", serviceDeskCannedReplySchema),
        async (c) =>
          c.json(
            await saveCannedReply(c.var.db, c.var.workspace.id, c.var.user.id, {
              kind: "create",
              input: c.req.valid("json"),
            }),
            201,
          ),
      )
      .put(
        "/service-desk/canned-replies/:cannedId",
        manageSettings,
        manage,
        validate("param", cannedParam),
        validate("json", z.strictObject({ revision: id, reply: serviceDeskCannedReplySchema })),
        async (c) => {
          const { revision, reply: input } = c.req.valid("json");
          return c.json(
            await saveCannedReply(c.var.db, c.var.workspace.id, c.var.user.id, {
              kind: "edit",
              id: c.req.valid("param").cannedId,
              revision,
              input,
            }),
          );
        },
      )
      .delete(
        "/service-desk/canned-replies/:cannedId",
        manageSettings,
        manage,
        validate("param", cannedParam),
        validate("query", revisionQuery),
        async (c) => {
          await saveCannedReply(c.var.db, c.var.workspace.id, c.var.user.id, {
            kind: "delete",
            id: c.req.valid("param").cannedId,
            revision: c.req.valid("query").revision,
          });
          return c.body(null, 204);
        },
      )
      .get(
        "/service-desk/customer-targets/:customerId",
        manage,
        validate("param", customerParam),
        async (c) => {
          assertModule(c, "customers", "read");
          return c.json(
            await getCustomerTargets(c.var.db, c.var.workspace.id, c.req.valid("param").customerId),
          );
        },
      )
      .put(
        "/service-desk/customer-targets/:customerId",
        manageSettings,
        manage,
        validate("param", customerParam),
        validate("json", serviceDeskTargetOverridesSchema),
        async (c) => {
          assertModule(c, "customers", "read");
          return c.json(
            await saveCustomerTargets(
              c.var.db,
              c.var.workspace.id,
              c.var.user.id,
              c.req.valid("param").customerId,
              c.req.valid("json"),
            ),
          );
        },
      )
      .get("/service-desk/satisfaction", async (c) => {
        assertModule(c, "tasks", "read");
        return c.json({ queues: await satisfactionReport(c.var.db, c.var.workspace.id) });
      })
      .get("/service-desk/tickets", validate("query", serviceDeskTicketListSchema), async (c) => {
        assertModule(c, "tasks", "read");
        const result = await listTickets(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("query"),
          undefined,
          c.var.activeModules.includes("customers"),
        );
        return c.json(hideUnreadableLinks(c, result, customerLink));
      })
      .post("/service-desk/tickets", reply, validate("json", serviceDeskTicketOpenSchema), async (c) => {
        assertModule(c, "tasks", "write");
        const input = c.req.valid("json");
        if (input.customerId) assertModule(c, "customers", "read");
        return c.json(
          await openTicket(
            c.var.db,
            c.var.workspace.id,
            c.var.user.id,
            input,
            c.var.activeModules.includes("customers"),
          ),
          201,
        );
      })
      .get("/service-desk/tickets/:taskId", validate("param", ticketParam), async (c) => {
        assertModule(c, "tasks", "read");
        const result = await getTicket(
          c.var.db,
          c.var.workspace.id,
          c.req.valid("param").taskId,
          undefined,
          c.var.activeModules.includes("customers"),
        );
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
            c.var.activeModules.includes("customers"),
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
      .get(
        "/service-desk/tickets/:taskId/canned-replies/:cannedId",
        validate("param", ticketParam.extend(cannedParam.shape)),
        async (c) => {
          assertModule(c, "tasks", "read");
          const { taskId, cannedId } = c.req.valid("param");
          return c.json(
            await applyCannedReply(c.var.db, c.var.workspace.id, c.var.user.id, taskId, cannedId),
          );
        },
      )
      .post(
        "/service-desk/tickets/:taskId/replies/with-files",
        reply,
        validate("param", ticketParam),
        async (c) => {
          assertModule(c, "tasks", "write");
          const { taskId } = c.req.valid("param");
          const result = await withReplyFiles(c, c.var.workspace.id, async (input, files) => {
            const parsed = serviceDeskReplySchema.safeParse(input);
            if (!parsed.success) throw badRequest("Invalid reply", parsed.error.issues);
            const { body, expectedRequesterEmail, waitOnRequester } = parsed.data;
            return replyToTicket(
              c.var.db,
              c.var.workspace.id,
              c.var.user.id,
              taskId,
              body,
              expectedRequesterEmail,
              waitOnRequester,
              files,
            );
          });
          return c.json(result, 201);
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
    .get(
      `${route}/attachments/:attachmentId`,
      validate("param", publicParam.extend({ attachmentId: id })),
      async (c) => {
        c.header("Cache-Control", "no-store");
        const { slug, taskId, attachmentId } = c.req.valid("param");
        const token = bearerValue(c.req.raw.headers) ?? "";
        const row = await requesterAttachment(
          c.var.db,
          key,
          slug,
          taskId,
          token,
          c.var.activeModules,
          attachmentId,
        );
        return serveAttachment(c, row, { download: true, revalidate: false });
      },
    )
    .get(`${route}/survey`, validate("param", publicParam), async (c) => {
      c.header("Cache-Control", "no-store");
      const { slug, taskId } = c.req.valid("param");
      const token = bearerValue(c.req.raw.headers) ?? "";
      return c.json(await readSatisfactionSurvey(c.var.db, key, slug, taskId, token, c.var.activeModules));
    })
    .post(
      `${route}/survey`,
      validate("param", publicParam),
      validate("json", serviceDeskSurveyResponseSchema),
      async (c) => {
        c.header("Cache-Control", "no-store");
        const { slug, taskId } = c.req.valid("param");
        const token = bearerValue(c.req.raw.headers) ?? "";
        const workspaceId = await recordSatisfaction(
          c.var.db,
          key,
          slug,
          taskId,
          token,
          c.var.activeModules,
          c.req.valid("json"),
        );
        c.var.syncHub.nudge(workspaceId);
        return c.json({ received: true });
      },
    )
    .post(`${route}/replies/with-files`, validate("param", publicParam), async (c) => {
      c.header("Cache-Control", "no-store");
      const { slug, taskId } = c.req.valid("param");
      const token = bearerValue(c.req.raw.headers) ?? "";
      const { db, activeModules } = c.var;
      const workspaceId = await publicTicketWorkspace(db, key, slug, taskId, token, activeModules);
      const result = await withReplyFiles(c, workspaceId, async (input, files) => {
        const parsed = serviceDeskPublicReplySchema.safeParse(input);
        if (!parsed.success) throw badRequest("Invalid reply", parsed.error.issues);
        return replyAsRequester(
          db,
          key,
          slug,
          taskId,
          token,
          parsed.data.body,
          activeModules,
          undefined,
          files,
        );
      });
      c.var.syncHub.nudge(result.workspaceId);
      return c.json({ received: true }, 201);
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
