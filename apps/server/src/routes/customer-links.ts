import { customerLinkKinds } from "@knotworking/db";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, WorkspaceEnv } from "../env";
import { forbidTokens } from "../middleware/auth";
import { assertModule, canRead } from "../middleware/modules";
import { notFound } from "../errors";
import { validate } from "../validate";
import {
  acceptCustomerQuote,
  issueCustomerLink,
  linkModules,
  listCustomerLinks,
  readCustomerLink,
  revokeCustomerLink,
} from "../services/customer-links";
import { customerDocumentPdf } from "../services/invoice-pdf";

const record = z.object({ kind: z.enum(customerLinkKinds), recordId: z.uuid() });
const route = "/customer-links/:kind/:recordId";
const issue = z
  .object({
    expectedRevision: z.number().int().positive(),
    expiresInHours: z
      .number()
      .int()
      .min(1)
      .max(30 * 24),
  })
  .strict();

export const staffCustomerLinkRoutes = new Hono<WorkspaceEnv>()
  .get(
    route,
    forbidTokens,
    validate("param", record),
    validate("query", z.object({ page: z.coerce.number().int().min(0).max(100_000).default(0) })),
    async (c) => {
      const params = c.req.valid("param");
      assertModule(c, linkModules[params.kind], "manage");
      const page = c.req.valid("query").page;
      return c.json(await listCustomerLinks(c.var.db, { workspaceId: c.var.workspace.id, ...params }, page));
    },
  )
  .post(route, forbidTokens, validate("param", record), validate("json", issue), async (c) => {
    const params = c.req.valid("param");
    assertModule(c, linkModules[params.kind], "manage");
    const { expectedRevision, expiresInHours } = c.req.valid("json");
    const { token, ...link } = await issueCustomerLink(
      c.var.db,
      { workspaceId: c.var.workspace.id, ...params },
      c.var.user.id,
      expectedRevision,
      expiresInHours,
      params.kind === "order-status" && canRead(c, "despatch") && c.var.facilities.all,
    );
    const url = new URL("/public/customer-access", c.var.appUrl);
    url.hash = token;
    return c.json({ ...link, url: url.href }, 201);
  })
  .delete(
    `${route}/:linkId`,
    forbidTokens,
    validate("param", record.extend({ linkId: z.uuid() })),
    async (c) => {
      const { linkId, ...params } = c.req.valid("param");
      assertModule(c, linkModules[params.kind], "manage");
      await revokeCustomerLink(
        c.var.db,
        { workspaceId: c.var.workspace.id, ...params },
        linkId,
        c.var.user.id,
      );
      return c.body(null, 204);
    },
  );

const decision = z
  .object({
    accept: z.literal(true),
    name: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .regex(/^[^\p{Cc}]+$/u),
    revision: z.number().int().positive(),
  })
  .strict();

function credential(header: string | undefined) {
  return header?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ?? "";
}

export const publicCustomerLinkRoutes = new Hono<AppEnv>()
  .use("/customer-links/*", async (c, next) => {
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Robots-Tag", "noindex, nofollow");
    await next();
  })
  .get("/customer-links/view", async (c) => {
    const { view, accepted } = await readCustomerLink(
      c.var.db,
      credential(c.req.header("authorization")),
      c.var.activeModules,
    );
    return c.json({ view, accepted });
  })
  .get("/customer-links/pdf", async (c) => {
    const source = await readCustomerLink(
      c.var.db,
      credential(c.req.header("authorization")),
      c.var.activeModules,
    );
    if (!source.invoice) throw notFound("Customer link");
    const pdf = await customerDocumentPdf(source.invoice);
    c.header("Content-Type", "application/pdf");
    c.header("Content-Disposition", "attachment");
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(new Uint8Array(pdf));
  })
  .post("/customer-links/accept", validate("json", decision), async (c) => {
    const { name, revision } = c.req.valid("json");
    await acceptCustomerQuote(
      c.var.db,
      credential(c.req.header("authorization")),
      c.var.activeModules,
      name,
      revision,
    );
    return c.json({ accepted: true as const });
  });
