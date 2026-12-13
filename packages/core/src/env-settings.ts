import { DEFAULT_UPLOAD_MAX_BYTES } from "./attachments";

/**
 * Whole-number settings read from the environment at startup (counts, sizes, intervals, ports).
 *
 * One parser and one table, so every service validates the same way: unset or blank gives the
 * default; anything else must be a plain base-10 whole number inside the setting's range. `5m`,
 * `1MB`, `1e3`, `0x10`, `+7`, `-1` and `1.5` are refused at startup, rather than becoming a 1 ms
 * timer or `NaN`. Zero is only accepted where the setting says what it means.
 */

/** Largest delay Node's `setTimeout`/`setInterval` honour; a larger one fires after 1 ms. */
export const MAX_TIMER_MS = 2_147_483_647;
/** Largest interval in whole seconds that still fits a Node timer (about 24.8 days). */
export const MAX_TIMER_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

export interface IntSetting {
  /** The environment variable. */
  name: string;
  /** What the number counts, for messages and docs ("seconds", "bytes", "requests per minute"). */
  unit: string;
  /** Used when the variable is unset or blank. */
  default: number;
  min: number;
  max: number;
  /** What `0` means. Required when `min` is 0, so every setting that accepts zero says why. */
  zero?: string;
}

type Env = Record<string, string | undefined>;

/** The accepted range, as shown in errors: `from 0 to 2147483 (seconds; 0 = off)`. */
export function describeIntSetting(setting: IntSetting): string {
  const zero = setting.min === 0 && setting.zero ? `; 0 = ${setting.zero}` : "";
  return `from ${setting.min} to ${setting.max} (${setting.unit}${zero})`;
}

/**
 * Shows short values only: enough for any numeric typo (`"5m"`, `"10MB"`, `"1048576.5"`), while a
 * secret pasted into the wrong variable is reported by length, never echoed.
 */
const shown = (raw: string) => (raw.length <= 12 ? JSON.stringify(raw) : `a ${raw.length}-character value`);

function parse(env: Env, setting: IntSetting): { value: number } | { error: string } {
  if (setting.min === 0 && !setting.zero)
    throw new Error(`${setting.name}: a setting that accepts 0 must say what 0 means`);
  const raw = env[setting.name]?.trim();
  if (!raw) return { value: setting.default };
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value >= setting.min && value <= setting.max) return { value };
  return {
    error: `${setting.name} must be a whole number ${describeIntSetting(setting)}; got ${shown(raw)}`,
  };
}

/** Reads one setting; throws a startup error naming the variable, its range and its unit. */
export function readIntSetting(env: Env, setting: IntSetting): number {
  const result = parse(env, setting);
  if ("error" in result) throw new Error(result.error);
  return result.value;
}

/** Reads several settings and reports every invalid one in a single error. */
export function readIntSettings<K extends string>(
  env: Env,
  settings: Record<K, IntSetting>,
): Record<K, number> {
  const values = {} as Record<K, number>;
  const errors: string[] = [];
  for (const key of Object.keys(settings) as K[]) {
    const result = parse(env, settings[key]);
    if ("error" in result) errors.push(result.error);
    else values[key] = result.value;
  }
  if (errors.length === 1) throw new Error(errors[0]);
  if (errors.length) throw new Error(`Invalid settings:\n- ${errors.join("\n- ")}`);
  return values;
}

const setting = (name: string, rest: Omit<IntSetting, "name">): IntSetting => ({ name, ...rest });
/** 0 asks the system for a free port (tests and ephemeral runs), as before these checks. */
const TCP_PORT = { unit: "TCP port", min: 0, max: 65_535, zero: "any free port" } as const;
const PER_MINUTE = { min: 0, max: 1_000_000, zero: "off" } as const;

/** The API process (apps/server, packages/db). */
export const API_INT_SETTINGS = {
  port: setting("PORT", { ...TCP_PORT, default: 4000 }),
  /** Only used to build the default `MCP_INTERNAL_URL`. */
  mcpPort: setting("MCP_PORT", { ...TCP_PORT, default: 4100 }),
  apiTokenReadsPerMinute: setting("API_TOKEN_READ_LIMIT_PER_MINUTE", {
    ...PER_MINUTE,
    unit: "requests per minute",
    default: 600,
  }),
  apiTokenWritesPerMinute: setting("API_TOKEN_WRITE_LIMIT_PER_MINUTE", {
    ...PER_MINUTE,
    unit: "requests per minute",
    default: 120,
  }),
  calendarSyncIntervalSeconds: setting("CALENDAR_SYNC_INTERVAL_SECONDS", {
    unit: "seconds",
    default: 300,
    min: 60,
    max: MAX_TIMER_SECONDS,
  }),
  notificationSweepIntervalSeconds: setting("NOTIFICATION_SWEEP_INTERVAL_SECONDS", {
    unit: "seconds",
    default: 900,
    min: 0,
    max: MAX_TIMER_SECONDS,
    zero: "off",
  }),
  /**
   * Visitor and candidate retention (privacy maintenance). No zero: a retention period that
   * silently stops applying is a privacy failure, so the worker always runs.
   */
  privacyMaintenanceIntervalSeconds: setting("PRIVACY_MAINTENANCE_INTERVAL_SECONDS", {
    unit: "seconds",
    default: 3600,
    min: 60,
    max: MAX_TIMER_SECONDS,
  }),
  accountingDispatchIntervalSeconds: setting("ACCOUNTING_DISPATCH_INTERVAL_SECONDS", {
    unit: "seconds",
    default: 300,
    min: 0,
    max: MAX_TIMER_SECONDS,
    zero: "off",
  }),
  /** Uploads are held in memory for S3, and S3 single PUTs stop at 5 GB: keep it at 1 GiB or less. */
  uploadMaxBytes: setting("UPLOAD_MAX_BYTES", {
    unit: "bytes",
    default: DEFAULT_UPLOAD_MAX_BYTES,
    min: 1,
    max: 1024 * 1024 * 1024,
  }),
  /** A hundred years at most: keeps the cutoff a valid date and catches an extra few zeros. */
  syncRetentionDays: setting("SYNC_RETENTION_DAYS", {
    unit: "days",
    default: 0,
    min: 0,
    max: 36_500,
    zero: "off, keep all history",
  }),
  databasePoolSize: setting("DATABASE_POOL_SIZE", {
    unit: "connections per API process",
    default: 10,
    min: 1,
    max: 1000,
  }),
} satisfies Record<string, IntSetting>;

/** The MCP server (apps/mcp). */
export const MCP_INT_SETTINGS = {
  port: setting("MCP_PORT", { ...TCP_PORT, default: 4100 }),
  maxBodyBytes: setting("MCP_MAX_BODY_BYTES", {
    unit: "bytes",
    default: 1_000_000,
    min: 1024,
    max: 100_000_000,
  }),
  /** The MCP SDK's own batch limit is 100. */
  maxBatch: setting("MCP_MAX_BATCH", { unit: "messages per request", default: 10, min: 1, max: 100 }),
  rateLimitPerMinute: setting("MCP_RATE_LIMIT_PER_MINUTE", {
    ...PER_MINUTE,
    unit: "tool calls per minute",
    default: 120,
  }),
} satisfies Record<string, IntSetting>;

/** The web app (apps/web). Its default depends on NODE_ENV: 0 in production, 1 in development. */
export const WEB_INT_SETTINGS = {
  trustedProxies: setting("TRUSTED_PROXIES", {
    unit: "proxies",
    default: 0,
    min: 0,
    max: 10,
    zero: "trust no X-Forwarded-For entry",
  }),
} satisfies Record<string, IntSetting>;

/**
 * Every environment variable each long-running service reads, numeric or not. The API's and the
 * MCP server's config tests check their code reads nothing outside these lists, and the deployment
 * test checks compose.yaml passes them to the right service.
 */
export const SERVICE_ENV = {
  api: [
    "NODE_ENV",
    "PORT",
    "API_HOST",
    "APP_URL",
    "TRUSTED_ORIGINS",
    "BETTER_AUTH_SECRET",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "MICROSOFT_CLIENT_ID",
    "MICROSOFT_CLIENT_SECRET",
    "MICROSOFT_TENANT_ID",
    "KNOTWORKING_MODULES",
    "XERO_CLIENT_ID",
    "XERO_CLIENT_SECRET",
    "INTAKE_EMAIL_SECRET",
    "MCP_INTERNAL_URL",
    "MCP_PORT",
    "API_TOKEN_READ_LIMIT_PER_MINUTE",
    "API_TOKEN_WRITE_LIMIT_PER_MINUTE",
    "CALENDAR_SYNC_INTERVAL_SECONDS",
    "NOTIFICATION_SWEEP_INTERVAL_SECONDS",
    "PRIVACY_MAINTENANCE_INTERVAL_SECONDS",
    "ACCOUNTING_DISPATCH_INTERVAL_SECONDS",
    "SYNC_RETENTION_DAYS",
    "UPLOAD_MAX_BYTES",
    "UPLOAD_DIR",
    "UPLOAD_STORAGE",
    "S3_BUCKET",
    "S3_REGION",
    "S3_ENDPOINT",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "S3_FORCE_PATH_STYLE",
    "S3_PREFIX",
    // Read outside loadConfig: the database client, migrations, mailer and first-run setup.
    "DATABASE_URL",
    "MIGRATE_DATABASE_URL",
    "MIGRATIONS_DIR",
    "DATABASE_POOL_SIZE",
    "DATABASE_POOLED",
    "ALLOW_DEMO_SEED",
    "KNOTWORKING_SYNC_SUMMARY_CUTOVER",
    "SETUP_TOKEN",
    "SMTP_URL",
    "MAIL_FROM",
    "DEV_LOG_EMAILS",
  ],
  mcp: [
    "KNOTWORKING_API_URL",
    "MCP_HOST",
    "MCP_PORT",
    "MCP_ALLOWED_HOSTS",
    "MCP_INTERNAL_URL",
    "APP_URL",
    "TRUSTED_ORIGINS",
    "KNOTWORKING_DEFAULT_WORKSPACE",
    "MCP_MAX_BODY_BYTES",
    "MCP_MAX_BATCH",
    "MCP_RATE_LIMIT_PER_MINUTE",
    "KNOTWORKING_MODULES",
  ],
} as const;
