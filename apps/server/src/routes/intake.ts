import { createHmac, timingSafeEqual } from "node:crypto";
import {
  hasModuleLevel,
  intakeDecisionSchema,
  intakeEmailSchema,
  intakeFormSchema,
  intakePublicSubmitSchema,
  intakeQueueSchema,
  intakeSubmitSchema,
} from "@knotworking/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, WorkspaceEnv } from "../env";
import { ApiError } from "../errors";
import { bearerValue } from "../middleware/auth";
import { limitRequestBody, MAX_PUBLIC_JSON_BYTES } from "../middleware/body-limit";
import { assertModule, requireModuleLevel } from "../middleware/modules";
import { personOrToken } from "../middleware/token-actions";
import {
  decideTriage,
  getIntakeWorkspace,
  getSubmissionForm,
  intakeUnavailable,
  listIntakeForms,
  listTriage,
  saveIntakeForm,
  submitIntake,
} from "../services/intake";
import { emailNotifier } from "../services/notifications";
import { deriveServiceDeskThreadKey } from "../services/service-desk";
import { validate } from "../validate";

const workspaceForm = z.object({ slug: z.string().min(1).max(100), formId: z.uuid().toLowerCase() });
const manage = requireModuleLevel("intake", "manage");
const formAction = personOrToken("intake.manage_forms");
const unavailable = () => new ApiError(400, "invalid_challenge", "Reload the form and try again");

export const intakeRoutes = new Hono<WorkspaceEnv>()
  .get("/intake/forms", async (c) => {
    const { workspace } = c.var;
    assertModule(c, "tasks", "read");
    return c.json({
      forms: await listIntakeForms(
        c.var.db,
        workspace.id,
        hasModuleLevel(workspace.modules.intake, "manage"),
      ),
    });
  })
  .post("/intake/forms", formAction, manage, validate("json", intakeFormSchema), async (c) => {
    assertModule(c, "tasks", "write");
    return c.json(
      await saveIntakeForm(c.var.db, c.var.workspace.id, c.var.user.id, c.req.valid("json")),
      201,
    );
  })
  .put(
    "/intake/forms/:formId",
    formAction,
    manage,
    validate("param", workspaceForm),
    validate("json", z.strictObject({ revision: z.uuid(), form: intakeFormSchema })),
    async (c) => {
      assertModule(c, "tasks", "write");
      const { revision, form } = c.req.valid("json");
      return c.json(
        await saveIntakeForm(c.var.db, c.var.workspace.id, c.var.user.id, form, {
          id: c.req.valid("param").formId,
          revision,
        }),
      );
    },
  )
  .get("/intake/forms/:formId", validate("param", workspaceForm), async (c) => {
    assertModule(c, "tasks", "read");
    return c.json(
      await getSubmissionForm(c.var.db, c.var.workspace.id, c.req.valid("param").formId, "member"),
    );
  })
  .post(
    "/intake/forms/:formId/submit",
    validate("param", workspaceForm),
    validate("json", intakeSubmitSchema),
    async (c) => {
      assertModule(c, "tasks", "write");
      const { slug, formId } = c.req.valid("param");
      const result = await submitIntake(
        c.var.db,
        slug,
        formId,
        c.var.activeModules,
        {
          channel: "member",
          actorId: c.var.user.id,
          workspaceId: c.var.workspace.id,
          input: c.req.valid("json"),
        },
        emailNotifier(c.var),
      );
      return c.json({ taskId: result.taskId }, 202);
    },
  )
  .get("/intake/triage", validate("query", intakeQueueSchema), async (c) => {
    assertModule(c, "tasks", "read");
    const { teamId, before, snoozed } = c.req.valid("query");
    return c.json(await listTriage(c.var.db, c.var.workspace.id, teamId, before, snoozed === "true"));
  })
  .post(
    "/intake/triage/:taskId",
    validate("param", z.object({ taskId: z.uuid() })),
    validate("json", intakeDecisionSchema),
    async (c) => {
      assertModule(c, "tasks", "write");
      await decideTriage(
        c.var.db,
        c.var.workspace.id,
        c.var.user.id,
        c.req.valid("param").taskId,
        c.req.valid("json"),
        c.var.credential.kind,
        emailNotifier(c.var),
      );
      return c.json({ ok: true });
    },
  );

const emailPurpose = "knotworking-intake-email/v1";
const sign = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest("hex");
const matches = (candidate: string | null | undefined, expected: string) =>
  !!candidate &&
  /^[\da-f]{64}$/.test(candidate) &&
  timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(expected, "hex"));

export function publicIntakeRoutes(secret: string, emailSecret?: string) {
  const key = createHmac("sha256", secret).update("knotworking-intake-public/v1").digest();
  const threadKey = deriveServiceDeskThreadKey(secret);
  const route = "/intake/:slug/:formId";
  const challenge = (slug: string, formId: string, issued: number) =>
    sign(key, `${slug}:${formId}:${issued}`);

  return new Hono<AppEnv>()
    .get(route, validate("param", workspaceForm), async (c) => {
      const { slug, formId } = c.req.valid("param");
      const workspace = await getIntakeWorkspace(c.var.db, slug, c.var.activeModules);
      const form = await getSubmissionForm(c.var.db, workspace.id, formId, "public");
      const issued = Date.now();
      return c.json({ ...form, challenge: `${issued}.${challenge(slug, formId, issued)}` });
    })
    .post(route, validate("param", workspaceForm), validate("json", intakePublicSubmitSchema), async (c) => {
      const { slug, formId } = c.req.valid("param");
      const { challenge: answer, website: _website, ...input } = c.req.valid("json");
      const [timestamp, signature] = answer.split(".");
      const issued = Number(timestamp);
      const age = Date.now() - issued;
      if (
        !/^\d{13}\.[\da-f]{64}$/.test(answer) ||
        age < 0 ||
        age > 2 * 60 * 60_000 ||
        !matches(signature, challenge(slug, formId, issued))
      )
        throw unavailable();
      const result = await submitIntake(c.var.db, slug, formId, c.var.activeModules, {
        channel: "public",
        actorId: null,
        input,
      });
      c.var.syncHub.nudge(result.workspaceId);
      return c.json({ received: true }, 202);
    })
    .post(
      `${route}/email`,
      validate("param", workspaceForm),
      async (c, next) => {
        const { slug, formId } = c.req.valid("param");
        if (
          !emailSecret ||
          !matches(bearerValue(c.req.raw.headers), sign(emailSecret, `${emailPurpose}:${slug}:${formId}`))
        ) {
          throw intakeUnavailable();
        }
        await next();
      },
      (c, next) => limitRequestBody(c, next, Math.ceil(c.var.uploadMaxBytes / 3) * 4 + MAX_PUBLIC_JSON_BYTES),
      validate("json", intakeEmailSchema),
      async (c) => {
        const { slug, formId } = c.req.valid("param");
        const result = await submitIntake(c.var.db, slug, formId, c.var.activeModules, {
          channel: "email",
          actorId: null,
          input: c.req.valid("json"),
          threadKey,
          upload: { storage: c.var.storage, maxBytes: c.var.uploadMaxBytes },
        });
        c.var.syncHub.nudge(result.workspaceId);
        return c.json({ received: true }, 202);
      },
    );
}
