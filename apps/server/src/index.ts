import { AssistantHub } from "./assistant-hub";
import { startAttachmentDeletionWorker } from "./services/attachment-deletions";
import { startNotificationEmailWorker } from "./services/notifications";
import { startServiceDeskEmailWorker } from "./services/service-desk";
import { serve } from "@hono/node-server";
import { createDb } from "@knotworking/db";
import { createApp } from "./app";
import { deriveAutomationKey, startTaskAutomation } from "./services/task-automation";
import { createAuth, enabledProviders } from "./auth";
import { createCalendarDeps } from "./calendar";
import { startCalendarScheduler } from "./calendar/scheduler";
import { startCycleSweep } from "./services/cycles";
import { startFieldServiceSweep } from "./services/field-service";
import { startNotificationSweep } from "./services/notification-sweep";
import { startPrivacyMaintenance } from "./services/privacy-maintenance";
import { startSyncRetentionSweep } from "./services/sync-retention";
import { startAccountingDispatcher } from "./accounting/dispatcher";
import { createXeroConnectionService, startXeroAttemptSweep } from "./accounting/xero-connection";
import { createAccountingAdapterRegistry } from "./accounting/registry";
import { prepareSetup } from "./services/setup";
import { loadConfig } from "./config";
import { createMailer } from "./mailer";
import { createStorage } from "./storage";

const config = loadConfig();
const handle = createDb();
const mailer = createMailer();
const auth = createAuth({ db: handle.db, mailer, ...config });
// Calendar sync is behind the `calendar` module flag: with it off no provider is wired, so nothing
// polls Google or Microsoft and the connection routes stay shut.
const calendar = createCalendarDeps(handle.db, auth, config.activeModules.includes("calendar") ? config : {});
const storage = createStorage(config.uploads.storage);

const setup = await prepareSetup(handle.db);
const assistantHub = new AssistantHub(handle.db);
const xero =
  config.xero && config.activeModules.includes("accounting")
    ? createXeroConnectionService(handle.db, { ...config.xero, appUrl: config.appUrl, secret: config.secret })
    : undefined;
const accountingAdapters = createAccountingAdapterRegistry(xero ? { xero: xero.adapter } : {});
const app = createApp({
  assistantHub,
  assistantMcpUrl: config.assistantMcpUrl,
  db: handle.db,
  auth,
  mailer,
  appUrl: config.appUrl,
  trustedOrigins: config.trustedOrigins,
  providers: enabledProviders(config),
  calendar,
  setupToken: setup?.token,
  onSetupComplete: setup?.dispose,
  apiTokenRateLimit: config.apiTokenRateLimit,
  storage,
  uploadMaxBytes: config.uploads.maxBytes,
  activeModules: config.activeModules,
  secret: config.secret,
  accountingAdapters,
  xero,
  intakeEmailSecret: config.intakeEmailSecret,
  log: true,
});

const stopCalendar = Object.keys(calendar.providers).length
  ? startCalendarScheduler(calendar, config.calendarSyncIntervalMs)
  : () => {};

const stopSweep = config.notificationSweepIntervalMs
  ? startNotificationSweep(handle.db, {
      activeModules: config.activeModules,
      intervalMs: config.notificationSweepIntervalMs,
    })
  : () => {};

const stopCycles = config.activeModules.includes("cycles")
  ? startCycleSweep(handle.db, config.activeModules)
  : async () => {};
const stopFieldService = config.activeModules.includes("field_service")
  ? startFieldServiceSweep(handle.db, config.activeModules)
  : async () => {};
const stopAttachmentDeletions = startAttachmentDeletionWorker(handle.db, storage);
// Visitor and candidate retention: always on, whatever notifications or modules are set to.
const stopPrivacyMaintenance = startPrivacyMaintenance(handle.db, {
  intervalMs: config.privacyMaintenanceIntervalMs,
  storage,
});
// Off unless SYNC_RETENTION_DAYS is set: without it no history is pruned and no cursor expires.
const stopSyncRetention = config.syncRetentionDays
  ? startSyncRetentionSweep(handle.db, { days: config.syncRetentionDays })
  : async () => {};
const stopEmails = startNotificationEmailWorker(handle.db);
const stopServiceDeskEmails = config.activeModules.includes("service_desk")
  ? startServiceDeskEmailWorker(handle.db)
  : async () => {};
const stopAutomation = config.activeModules.includes("automation")
  ? startTaskAutomation(handle.db, config.activeModules, deriveAutomationKey(config.secret))
  : async () => {};

// Abandoned Xero sign-ins hold encrypted, unconfirmed credentials until they are deleted.
const stopXeroSweep = xero ? startXeroAttemptSweep(xero, { intervalMs: 10 * 60_000 }) : () => {};

const accountingDispatch =
  config.activeModules.includes("accounting") &&
  accountingAdapters.providers.length > 0 &&
  config.accountingDispatchIntervalMs > 0;
const stopAccounting = accountingDispatch
  ? startAccountingDispatcher(handle.db, accountingAdapters, {
      intervalMs: config.accountingDispatchIntervalMs,
    })
  : () => {};

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.hostname }, (info) => {
  console.log(`▲ Knotworking API listening on http://localhost:${info.port} (${handle.driver})`);
  console.log(`  public URL ${config.appUrl} · email ${mailer.configured ? "SMTP" : "disabled"}`);
  console.log(`  modules ${config.activeModules.join(", ") || "none (platform only)"}`);
  const up = config.uploads;
  console.log(
    `  uploads ${up.storage.kind === "s3" ? `S3 bucket ${up.storage.bucket}` : `on disk at ${up.storage.dir}`} · max ${Math.round(up.maxBytes / 1024 / 1024)} MB`,
  );
  if (setup) console.log(setup.hint);
  const cal = Object.keys(calendar.providers);
  console.log(
    `  sync history ${config.syncRetentionDays ? `pruned after ${config.syncRetentionDays} days` : "kept (no retention)"}`,
  );
  console.log(`  privacy maintenance every ${config.privacyMaintenanceIntervalMs / 1000}s`);
  console.log(
    `  due-date notifications ${config.notificationSweepIntervalMs ? `every ${config.notificationSweepIntervalMs / 1000}s` : "off"}`,
  );
  if (config.activeModules.includes("accounting"))
    console.log(
      `  accounting dispatch ${accountingDispatch ? `every ${config.accountingDispatchIntervalMs / 1000}s` : "off"}`,
    );
  console.log(
    `  calendar sync ${cal.length ? `${cal.join(" + ")} every ${config.calendarSyncIntervalMs / 1000}s` : "off (no Google/Microsoft OAuth configured)"}`,
  );
});

const shutdown = async () => {
  await setup?.dispose?.();
  // End running assistant replies (and revoke their tokens) before the database closes.
  await assistantHub.drain();
  assistantHub.stop();
  stopCalendar();
  stopSweep();
  stopAccounting();
  stopXeroSweep();
  await stopCycles();
  await stopFieldService();
  await stopAutomation();
  await stopAttachmentDeletions();
  await stopPrivacyMaintenance();
  await stopSyncRetention();
  await stopEmails();
  await stopServiceDeskEmails();
  server.close();
  await handle.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
