import { DEFAULT_UPLOAD_MAX_BYTES, moduleIds, type ModuleId } from "@knotworking/core";
import type { Database } from "@knotworking/db";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono } from "hono";
import type { HonoBase } from "hono/hono-base";
import type { MergeSchemaPath } from "hono/types";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { AssistantHub } from "./assistant-hub";
import { deriveAssistantKeyKey } from "./services/assistant-crypto";
import { createProviderRegistry } from "./services/assistant-providers";
import { createReadinessCheck } from "./services/readiness";
import { AssistantTurnRunner, mcpTools, type AssistantTurnDeps } from "./services/assistant-turn";
import type { Auth } from "./auth";
import type { CalendarDeps } from "./calendar/sync";
import type { AppEnv, WorkspaceEnv } from "./env";
import { ApiError, isPrimaryKeyViolation } from "./errors";
import type { Mailer } from "./mailer";
import { bearerValue, forbidTokens, requireSession } from "./middleware/auth";
import { requestBodyLimit } from "./middleware/body-limit";
import {
  DEFAULT_TOKEN_READS_PER_MINUTE,
  DEFAULT_TOKEN_WRITES_PER_MINUTE,
  apiTokenRateLimit,
  rateLimit,
  type ApiTokenRateLimitOptions,
} from "./middleware/rate-limit";
import { moduleGuard } from "./middleware/modules";
import { facilityRecheckScope } from "./middleware/facility-recheck";
import { facilityGuard } from "./middleware/facilities";
import { tokenActionAudit } from "./middleware/token-actions";
import { workspaceAccess } from "./middleware/workspace";
import { accessRoutes, publicRoutes } from "./routes/access";
import { attachmentLinkRoutes } from "./routes/attachment-links";
import { assistantKeyRoutes, assistantRoutes } from "./routes/assistant";
import { apiTokenRoutes } from "./routes/api-tokens";
import { calendarConnectionRoutes, meetingRoutes } from "./routes/calendar";
import { docRoutes } from "./routes/docs";
import { itemRoutes } from "./routes/items";
import { peopleRoutes } from "./routes/people";
import { trainingRoutes } from "./routes/training";
import { attendanceRoutes } from "./routes/attendance";
import { kioskPairRoutes, kioskRoutes, requireDevice } from "./routes/kiosk";
import { recipeRoutes } from "./routes/recipes";
import { sopRoutes } from "./routes/sops";
import { retailWorkspaceRoutes } from "./routes/retail";
import { stockRoutes } from "./routes/stock";
import { facilityRoutes } from "./routes/facilities";
import { customerRoutes } from "./routes/customers";
import { expenseRoutes } from "./routes/expenses";
import { invoicingRoutes } from "./routes/invoicing";
import { despatchOperationRoutes } from "./routes/despatch-operations";
import { hseRoutes, hseIncidentRoutes } from "./routes/hse";
import { workforceRoutes } from "./routes/workforce";
import { biRoutes } from "./routes/bi";
import { xeroCallbackRoutes } from "./routes/xero";
import type { XeroConnectionService } from "./accounting/xero-connection";
import { accountingRoutes } from "./routes/accounting";
import { salesRoutes } from "./routes/sales";
import { despatchRoutes } from "./routes/despatch";
import { demandRoutes } from "./routes/demand";
import { productionRoutes } from "./routes/production";
import { haccpRoutes } from "./routes/haccp";
import { incidentRoutes } from "./routes/incidents";
import { authenticityRoutes } from "./routes/authenticity";
import { qualityRoutes } from "./routes/quality";
import { purchaseCreditNoteRoutes } from "./routes/purchase-credit-notes";
import { purchaseInvoiceRoutes } from "./routes/purchase-invoices";
import { purchasingRoutes } from "./routes/purchasing";
import { costingRoutes } from "./routes/costing";
import { maintenanceRoutes } from "./routes/maintenance";
import { checklistRoutes } from "./routes/checklists";
import { foodserviceRoutes } from "./routes/foodservice";
import { siteRoutes } from "./routes/site";
import { labelRoutes } from "./routes/labels";
import { specificationRoutes } from "./routes/specifications";
import { testingRoutes } from "./routes/testing";
import { npdRoutes } from "./routes/npd";
import { defenceRoutes } from "./routes/defence";
import { concernRoutes, governanceRoutes } from "./routes/governance";
import { purchaseRequestRoutes } from "./routes/purchase-requests";
import { publicCustomerLinkRoutes, staffCustomerLinkRoutes } from "./routes/customer-links";
import { clientServicesRoutes } from "./routes/client-services";
import { crmRoutes } from "./routes/crm";
import { contractRoutes } from "./routes/contracts";
import { fieldServiceRoutes } from "./routes/field-service";
import { assetRoutes } from "./routes/assets";
import { routingRoutes } from "./routes/routings";
import { notificationRoutes } from "./routes/notifications";
import { privacyMaintenanceRoutes } from "./routes/privacy-maintenance";
import { registerNotificationDelivery } from "./services/notifications";
import { structureRoutes } from "./routes/structure";
import { intakeRoutes, publicIntakeRoutes } from "./routes/intake";
import { riskRegisterRoutes } from "./routes/risk-register";
import { publicServiceDeskRoutes, serviceDeskRoutes } from "./routes/service-desk";
import { bookingRoutes } from "./routes/bookings";
import { recruitmentRoutes } from "./routes/recruitment";
import { registerServiceDeskDelivery } from "./services/service-desk";
import { cycleRoutes } from "./routes/cycles";
import { taskRoutes } from "./routes/tasks";
import { automationPipelineRoutes } from "./routes/automation-pipelines";
import { roadmapRoutes } from "./routes/roadmap";
import { taskAutomationRoutes } from "./routes/task-automation";
import { deriveAutomationKey } from "./services/task-automation";
import { timeRoutes } from "./routes/time";
import { tokenActionRoutes } from "./routes/token-actions";
import { DEFAULT_STREAM_REVALIDATE_MS, workspaceRoutes } from "./routes/workspace";
import { isApiToken } from "./services/api-tokens";
import { deriveAttachmentLinkKey } from "./services/attachment-links";
import { deriveStaffPinKey } from "./services/people";
import { accountSecurity } from "./services/two-factor";
import { listMyWorkspaces } from "./services/workspace";
import type { Storage } from "./storage";
import { SyncHub } from "./sync-hub";
import { createAccountingAdapterRegistry, type AccountingAdapterRegistry } from "./accounting/registry";

export interface AppOptions {
  db: Database;
  auth: Auth;
  mailer: Mailer;
  /** Public URL of the web app (cookies, links in emails, CORS). */
  appUrl: string;
  trustedOrigins?: string[];
  providers?: ("google" | "github" | "microsoft")[];
  calendar: CalendarDeps;
  /** One-time code delivered privately to the operator. */
  setupToken?: string;
  onSetupComplete?: () => Promise<void>;
  /** Defaults to one that watches `db`. */
  syncHub?: SyncHub;
  log?: boolean;
  /** Per-client limit on the unauthenticated `/v1/public/*` endpoints (default 30 per minute). */
  publicRateLimit?: { max: number; windowMs: number };
  /**
   * Per-client limit on Better Auth's two-factor endpoints (`/api/auth/two-factor/*`: codes,
   * enabling, disabling, backup codes), default 10 per minute. On top of Better Auth's own limits.
   */
  twoFactorRateLimit?: { max: number; windowMs: number };
  /**
   * Per-token request budgets for personal API tokens (sessions are not limited). Defaults to 600
   * reads and 120 writes per minute; `0` turns a budget off. Counted per API process.
   */
  apiTokenRateLimit?: ApiTokenRateLimitOptions;
  /** How often an open `/events` stream re-checks its credential (default 30 s). Tests shorten it. */
  streamRevalidateMs?: number;
  /** Attachment storage (see `./storage`). */
  storage: Storage;
  /** Largest accepted upload in bytes (default 10 MB). */
  uploadMaxBytes?: number;
  /** Modules switched on in this environment (default: all). See `parseActiveModules`. */
  activeModules?: readonly ModuleId[];
  /** The server secret (`BETTER_AUTH_SECRET`); kiosk PINs are hashed under a key derived from it. */
  secret: string;
  /** Defaults to one on `db` (docs/assistant.md). */
  assistantHub?: AssistantHub;
  /**
   * What the assistant uses to reach models and tools. Defaults: the real providers, and the MCP
   * server at `assistantMcpUrl`. Tests replace them with fakes.
   */
  assistantDeps?: Partial<AssistantTurnDeps> & {
    turnOptions?: ConstructorParameters<typeof AssistantTurnRunner>[4];
  };
  /** The MCP server's URL as this process reaches it (`MCP_INTERNAL_URL`). */
  assistantMcpUrl?: string;
  /** Installed accounting adapters (default: none, so nothing is ever sent). */
  accountingAdapters?: AccountingAdapterRegistry;
  xero?: XeroConnectionService;
  intakeEmailSecret?: string;
}

const publicRouteGroups = [
  publicRoutes,
  kioskPairRoutes,
  attachmentLinkRoutes,
  publicCustomerLinkRoutes,
] as const;

const meRouteGroups = [apiTokenRoutes, assistantKeyRoutes] as const;

const workspaceRouteGroups = [
  workspaceRoutes,
  taskRoutes,
  intakeRoutes,
  riskRegisterRoutes,
  bookingRoutes,
  recruitmentRoutes,
  roadmapRoutes,
  cycleRoutes,
  automationPipelineRoutes,
  taskAutomationRoutes,
  docRoutes,
  timeRoutes,
  structureRoutes,
  accessRoutes,
  tokenActionRoutes,
  meetingRoutes,
  assetRoutes,
  routingRoutes,
  notificationRoutes,
  privacyMaintenanceRoutes,
  itemRoutes,
  sopRoutes,
  stockRoutes,
  facilityRoutes,
  retailWorkspaceRoutes,
  customerRoutes,
  invoicingRoutes,
  expenseRoutes,
  hseRoutes,
  hseIncidentRoutes,
  workforceRoutes,
  accountingRoutes,
  salesRoutes,
  despatchRoutes,
  despatchOperationRoutes,
  demandRoutes,
  productionRoutes,
  haccpRoutes,
  peopleRoutes,
  trainingRoutes,
  attendanceRoutes,
  qualityRoutes,
  authenticityRoutes,
  incidentRoutes,
  purchasingRoutes,
  purchaseInvoiceRoutes,
  purchaseCreditNoteRoutes,
  costingRoutes,
  siteRoutes,
  checklistRoutes,
  foodserviceRoutes,
  labelRoutes,
  specificationRoutes,
  testingRoutes,
  npdRoutes,
  defenceRoutes,
  governanceRoutes,
  concernRoutes,
  purchaseRequestRoutes,
  clientServicesRoutes,
  staffCustomerLinkRoutes,
  crmRoutes,
  contractRoutes,
  fieldServiceRoutes,
  assistantRoutes,
  biRoutes,
] as const;

export function createApp({
  db,
  auth,
  mailer,
  appUrl,
  calendar,
  setupToken,
  onSetupComplete,
  syncHub = new SyncHub(db),
  trustedOrigins = [],
  providers = [],
  log = false,
  publicRateLimit = { max: 30, windowMs: 60_000 },
  twoFactorRateLimit = { max: 10, windowMs: 60_000 },
  apiTokenRateLimit: tokenLimits = {
    reads: DEFAULT_TOKEN_READS_PER_MINUTE,
    writes: DEFAULT_TOKEN_WRITES_PER_MINUTE,
  },
  streamRevalidateMs = DEFAULT_STREAM_REVALIDATE_MS,
  storage,
  uploadMaxBytes = DEFAULT_UPLOAD_MAX_BYTES,
  activeModules = moduleIds,
  secret,
  assistantHub = new AssistantHub(db),
  assistantDeps,
  assistantMcpUrl = "http://127.0.0.1:4100/mcp",
  xero,
  intakeEmailSecret,
  accountingAdapters = createAccountingAdapterRegistry(xero ? { xero: xero.adapter } : {}),
}: AppOptions) {
  const app = new Hono<AppEnv>();
  const staffPinKey = deriveStaffPinKey(secret);
  const attachmentLinkKey = deriveAttachmentLinkKey(secret);
  const assistantKeyKey = deriveAssistantKeyKey(secret);
  const automationKey = deriveAutomationKey(secret);
  const databaseReady = createReadinessCheck(db);
  const assistantProviders = assistantDeps?.providers ?? createProviderRegistry();
  const assistantTurns = new AssistantTurnRunner(
    db,
    assistantHub,
    assistantKeyKey,
    { providers: assistantProviders, openTools: assistantDeps?.openTools ?? mcpTools(assistantMcpUrl) },
    assistantDeps?.turnOptions,
  );
  // Module write paths and the due-date sweep email their notifications through this.
  registerNotificationDelivery(db, { mailer, appUrl, activeModules });
  registerServiceDeskDelivery(db, { mailer, appUrl, secret, activeModules });

  if (log) {
    app.use("*", async (c, next) => {
      const startedAt = performance.now();
      await next();
      // Public links and OAuth callbacks can put credentials in both the path and query.
      console.log(c.req.method, routePath(c, -1), c.res.status, Math.round(performance.now() - startedAt));
    });
  }
  app.use("*", cors({ origin: [appUrl, ...trustedOrigins], credentials: true }));
  app.use("*", async (c, next) => {
    c.set("db", db);
    c.set("auth", auth);
    c.set("mailer", mailer);
    c.set("appUrl", appUrl);
    c.set("providers", providers);
    c.set("calendar", calendar);
    c.set("setupToken", setupToken);
    c.set("onSetupComplete", onSetupComplete);
    c.set("syncHub", syncHub);
    c.set("streamRevalidateMs", streamRevalidateMs);
    c.set("storage", storage);
    c.set("uploadMaxBytes", uploadMaxBytes);
    c.set("activeModules", activeModules);
    c.set("accountingAdapters", accountingAdapters);
    c.set("xero", xero);
    c.set("staffPinKey", staffPinKey);
    c.set("attachmentLinkKey", attachmentLinkKey);
    c.set("assistantHub", assistantHub);
    c.set("assistantTurns", assistantTurns);
    c.set("assistantProviders", assistantProviders);
    c.set("assistantKeyKey", assistantKeyKey);
    c.set("automationKey", automationKey);
    c.set("internalFetch", (request: Request) => Promise.resolve(app.fetch(request)));
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details } }, err.status);
    }
    if (err instanceof HTTPException) {
      return c.json({ error: { code: "http_error", message: err.message } }, err.status);
    }
    // Creates accept client-generated ids (offline/optimistic clients); reusing one is the
    // client's mistake, not a server failure.
    if (isPrimaryKeyViolation(err)) {
      return c.json({ error: { code: "id_conflict", message: "An item with this id already exists" } }, 409);
    }
    if (err instanceof DrizzleQueryError) {
      const cause = err.cause;
      const code = cause && "code" in cause ? cause.code : undefined;
      // Query errors include bind values and their causes can include the offending row.
      console.error("Database query failed", c.req.method, routePath(c, -1), {
        sqlState: typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined,
      });
    } else {
      console.error(err);
    }
    return c.json({ error: { code: "internal", message: "Internal server error" } }, 500);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: "Route not found" } }, 404));

  app.use("*", requestBodyLimit);
  app.use("*", async (c, next) => {
    // Sessions, invitation details, reset links and pairing credentials must not enter caches.
    await next();
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "private, no-store");
  });

  // Personal API tokens (`knw_…`) are resolved by `requireSession` and never reach Better Auth.
  app.use("/api/auth/*", async (c, next) => {
    const bearer = bearerValue(c.req.raw.headers);
    if (bearer && isApiToken(bearer)) {
      throw new ApiError(403, "token_not_allowed", "API tokens can't be used for sign-in endpoints");
    }
    await next();
  });

  // Second-factor codes are six digits: brake guessing per client, whatever Better Auth's own limits
  // (3 per 10 s in production) and its per-challenge and per-account lockouts already do.
  app.use(
    "/api/auth/two-factor/*",
    rateLimit({ ...twoFactorRateLimit, skip: (method) => method !== "POST" }),
  );

  // Better Auth: sign-in/out, sessions, OAuth callbacks, password reset, two-factor sign-in.
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));

  // CSRF: cookie-authenticated writes must come from Knotworking's own origin.
  // (Bearer-token clients — desktop/mobile — send no cookie and aren't affected.)
  const allowedOrigins = new Set([appUrl, ...trustedOrigins]);
  app.use("/v1/*", async (c, next) => {
    const unsafe = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
    if (unsafe && c.req.header("cookie")) {
      const origin = c.req.header("origin");
      if (!origin || !allowedOrigins.has(origin)) {
        throw new ApiError(403, "bad_origin", "Request blocked: it didn't come from this Knotworking site");
      }
    }
    await next();
  });

  // Server push: after a successful write, wake this workspace's `/events`
  // listeners now rather than on the hub's next poll.
  app.use("/v1/workspaces/:slug/*", async (c, next) => {
    await next();
    const workspace = (c.var as Partial<WorkspaceEnv["Variables"]>).workspace;
    if (workspace && !["GET", "HEAD", "OPTIONS"].includes(c.req.method) && c.res.status < 400)
      syncHub.nudge(workspace.id);
  });

  // Setup and invitation endpoints need no session, so brake token guessing and setup hammering.
  // The login page's config lookup is cheap and read-only, so it is not counted.
  app.use(
    "/v1/public/*",
    rateLimit({
      ...publicRateLimit,
      skip: (method, path) => method === "GET" && path === "/v1/public/auth-config",
    }),
  );

  // Per-token request budgets (tokens only; sessions pass). Must come right after `requireSession`,
  // which resolves the credential. Forbidden routes are counted too: a token hammering them is
  // still a token hammering the API.
  const limitTokens = apiTokenRateLimit(tokenLimits);
  app.use("/v1/me/*", requireSession, limitTokens);
  app.use("/v1/calendar/*", requireSession, limitTokens, forbidTokens, async (c, next) => {
    // Connected calendars belong to the `calendar` module, so they vanish with it.
    if (!c.var.activeModules.includes("calendar")) {
      throw new ApiError(404, "module_inactive", "The calendar module is not enabled on this server");
    }
    return next();
  });
  app.use("/v1/workspaces/*", requireSession, limitTokens);
  // Personal calendar events must stay out of agent reach: the combined calendar view includes
  // the user's own connected-calendar events, and import copies one into the workspace.
  app.use("/v1/workspaces/:slug/calendar", forbidTokens);
  app.use("/v1/workspaces/:slug/meetings/import", forbidTokens);
  // Meeting writes act through the owner's connected Google/Microsoft calendar (invitations go out
  // from their account), so an agent token can read workspace meetings but not create or change them.
  app.use("/v1/workspaces/:slug/meetings/*", async (c, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return next();
    return forbidTokens(c as never, next);
  });
  // The attendance kiosk: a paired tablet's credential only (routes/kiosk.ts).
  app.use("/v1/kiosk/*", requireDevice as never);
  // The assistant spends the person's own AI key and holds personal chats: a signed-in person only, never a token.
  app.use("/v1/workspaces/:slug/assistant/*", forbidTokens);
  app.use("/v1/workspaces/:slug/*", workspaceAccess as never);
  // Audit of token calls through an API access toggle; wraps the module gate so its refusals count.
  app.use("/v1/workspaces/:slug/*", tokenActionAudit as never);
  // Module gate: inactive modules answer 404, modules the member can't use 403 (modules/routes.ts).
  app.use("/v1/workspaces/:slug/*", moduleGuard as never);
  // Facility gate: routes that need every facility refuse restricted members (modules/facility-scope.ts).
  app.use("/v1/workspaces/:slug/*", facilityGuard as never);
  app.use("/v1/workspaces/:slug/*", facilityRecheckScope as never);

  // Mount routes imperatively so TypeScript does not instantiate 80+ nested Hono<E, S1 | ... | Sk>
  // types sequentially. `AppType` below combines the exact same route schemas from the shared lists.
  // Liveness: the process answers. Touches nothing else, so it stays cheap.
  app.get("/health", (c) => c.json({ ok: true }));
  // Readiness: the database answers `SELECT 1` in time. A failure says only `ok: false`.
  app.get("/health/ready", async (c) =>
    (await databaseReady()) ? c.json({ ok: true }) : c.json({ ok: false }, 503),
  );
  for (const group of publicRouteGroups) app.route("/v1/public", group);
  app.route("/v1/public", publicIntakeRoutes(secret, intakeEmailSecret));
  app.route("/v1/public", publicServiceDeskRoutes(secret));
  app.route("/v1/kiosk", kioskRoutes);
  app.get("/v1/me", async (c) =>
    c.json({
      user: c.var.user,
      workspaces: await listMyWorkspaces(c.var.db, c.var.user.id),
      security: await accountSecurity(c.var.db, c.var.user.id),
    }),
  );
  for (const group of meRouteGroups) app.route("/v1/me", group);
  for (const group of workspaceRouteGroups) app.route("/v1/workspaces/:slug", group);
  app.route("/v1/workspaces/:slug", serviceDeskRoutes(secret));
  app.route("/v1/workspaces/:slug/recipes", recipeRoutes);
  app.route("/v1/workspaces/:slug/boms", recipeRoutes);
  app.route("/", xeroCallbackRoutes);
  app.route("/v1/workspaces/:slug/maintenance", maintenanceRoutes);
  app.route("/v1/workspaces/:slug/site/maintenance", maintenanceRoutes);
  app.route("/v1/calendar", calendarConnectionRoutes);

  return app;
}

type RouteSchema<T> = T extends HonoBase<any, infer S, any, any> ? S : never;

type InlineRoutesSchema =
  | { "/health": { $get: { input: {}; output: { ok: boolean }; outputFormat: "json"; status: 200 } } }
  | {
      "/health/ready": {
        $get:
          | { input: {}; output: { ok: boolean }; outputFormat: "json"; status: 200 }
          | { input: {}; output: { ok: boolean }; outputFormat: "json"; status: 503 };
      };
    }
  | {
      "/v1/me": {
        $get: {
          input: {};
          output: {
            user: AppEnv["Variables"]["user"];
            workspaces: Awaited<ReturnType<typeof listMyWorkspaces>>;
            security: Awaited<ReturnType<typeof accountSecurity>>;
          };
          outputFormat: "json";
          status: 200;
        };
      };
    };

type WorkspaceRoutesSchema =
  RouteSchema<(typeof workspaceRouteGroups)[number]> | RouteSchema<ReturnType<typeof serviceDeskRoutes>>;

type PublicRoutesSchema =
  | RouteSchema<(typeof publicRouteGroups)[number]>
  | RouteSchema<ReturnType<typeof publicIntakeRoutes>>
  | RouteSchema<ReturnType<typeof publicServiceDeskRoutes>>;

type AppSchema =
  | InlineRoutesSchema
  | MergeSchemaPath<PublicRoutesSchema, "/v1/public">
  | MergeSchemaPath<RouteSchema<typeof kioskRoutes>, "/v1/kiosk">
  | MergeSchemaPath<RouteSchema<(typeof meRouteGroups)[number]>, "/v1/me">
  | MergeSchemaPath<WorkspaceRoutesSchema, "/v1/workspaces/:slug">
  | MergeSchemaPath<RouteSchema<typeof recipeRoutes>, "/v1/workspaces/:slug/recipes">
  | MergeSchemaPath<RouteSchema<typeof recipeRoutes>, "/v1/workspaces/:slug/boms">
  | MergeSchemaPath<RouteSchema<typeof xeroCallbackRoutes>, "/">
  | MergeSchemaPath<RouteSchema<typeof maintenanceRoutes>, "/v1/workspaces/:slug/maintenance">
  | MergeSchemaPath<RouteSchema<typeof maintenanceRoutes>, "/v1/workspaces/:slug/site/maintenance">
  | MergeSchemaPath<RouteSchema<typeof calendarConnectionRoutes>, "/v1/calendar">;

export type AppType = Hono<AppEnv, AppSchema>;
