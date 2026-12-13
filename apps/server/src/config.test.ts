import { API_INT_SETTINGS, SERVICE_ENV } from "@knotworking/core";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "./config";

const long = "x".repeat(32);

describe("BETTER_AUTH_SECRET", () => {
  it("is required in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/required in production/);
    expect(() => loadConfig({ NODE_ENV: "production", BETTER_AUTH_SECRET: "" })).toThrow(/required/);
  });

  it("must be at least 32 characters in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production", BETTER_AUTH_SECRET: "short-secret" })).toThrow(
      /at least 32 characters/,
    );
    expect(() => loadConfig({ NODE_ENV: "production", BETTER_AUTH_SECRET: "x".repeat(31) })).toThrow(
      /at least 32/,
    );
    expect(loadConfig({ NODE_ENV: "production", BETTER_AUTH_SECRET: long }).secret).toBe(long);
  });

  it("keeps the development fallback and short secrets outside production", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(loadConfig({}).secret).toMatch(/development-secret/);
    warn.mockRestore();
    expect(loadConfig({ BETTER_AUTH_SECRET: "short" }).secret).toBe("short");
  });

  it("rejects the public development secret even though it is long enough", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const developmentSecret = loadConfig({}).secret;
    warn.mockRestore();
    expect(() => loadConfig({ NODE_ENV: "production", BETTER_AUTH_SECRET: developmentSecret })).toThrow(
      /public development secret/,
    );
  });
});

describe("API_HOST", () => {
  it("defaults to loopback and accepts an explicit private-network binding", () => {
    expect(loadConfig({ BETTER_AUTH_SECRET: long }).hostname).toBe("127.0.0.1");
    expect(loadConfig({ BETTER_AUTH_SECRET: long, API_HOST: " 0.0.0.0 " }).hostname).toBe("0.0.0.0");
  });
});

describe("numeric settings", () => {
  const base = { BETTER_AUTH_SECRET: long };

  it("keeps the defaults when nothing is set, or values are blank", () => {
    for (const env of [
      base,
      {
        ...base,
        PORT: "",
        CALENDAR_SYNC_INTERVAL_SECONDS: " ",
        NOTIFICATION_SWEEP_INTERVAL_SECONDS: "",
        PRIVACY_MAINTENANCE_INTERVAL_SECONDS: "",
        ACCOUNTING_DISPATCH_INTERVAL_SECONDS: "",
        SYNC_RETENTION_DAYS: "",
        UPLOAD_MAX_BYTES: "",
      },
    ]) {
      const config = loadConfig(env);
      expect(config).toMatchObject({
        port: 4000,
        assistantMcpUrl: "http://127.0.0.1:4100/mcp",
        apiTokenRateLimit: { reads: 600, writes: 120 },
        calendarSyncIntervalMs: 300_000,
        notificationSweepIntervalMs: 900_000,
        privacyMaintenanceIntervalMs: 3_600_000,
        accountingDispatchIntervalMs: 300_000,
        syncRetentionDays: 0,
      });
      expect(config.uploads.maxBytes).toBe(10 * 1024 * 1024);
    }
  });

  it("converts valid intervals to milliseconds and reads the rest as given", () => {
    const config = loadConfig({
      ...base,
      PORT: "4001",
      MCP_PORT: "4200",
      CALENDAR_SYNC_INTERVAL_SECONDS: "60",
      NOTIFICATION_SWEEP_INTERVAL_SECONDS: "1800",
      ACCOUNTING_DISPATCH_INTERVAL_SECONDS: "2147483",
      UPLOAD_MAX_BYTES: "1073741824",
    });
    expect(config).toMatchObject({
      port: 4001,
      assistantMcpUrl: "http://127.0.0.1:4200/mcp",
      calendarSyncIntervalMs: 60_000,
      notificationSweepIntervalMs: 1_800_000,
      accountingDispatchIntervalMs: 2_147_483_000,
    });
    expect(config.accountingDispatchIntervalMs).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(config.uploads.maxBytes).toBe(1024 ** 3);
  });

  it("turns the sweeps off with 0, but never the calendar poll", () => {
    expect(
      loadConfig({
        ...base,
        NOTIFICATION_SWEEP_INTERVAL_SECONDS: "0",
        ACCOUNTING_DISPATCH_INTERVAL_SECONDS: "0",
      }),
    ).toMatchObject({ notificationSweepIntervalMs: 0, accountingDispatchIntervalMs: 0 });
    expect(() => loadConfig({ ...base, CALENDAR_SYNC_INTERVAL_SECONDS: "0" })).toThrow(
      /CALENDAR_SYNC_INTERVAL_SECONDS must be a whole number from 60 to 2147483 \(seconds\)/,
    );
    expect(() => loadConfig({ ...base, CALENDAR_SYNC_INTERVAL_SECONDS: "59" })).toThrow(
      "CALENDAR_SYNC_INTERVAL_SECONDS",
    );
    // Privacy maintenance (retention) cannot be switched off, even with the notification sweep off.
    expect(() => loadConfig({ ...base, PRIVACY_MAINTENANCE_INTERVAL_SECONDS: "0" })).toThrow(
      /PRIVACY_MAINTENANCE_INTERVAL_SECONDS must be a whole number from 60 to 2147483 \(seconds\)/,
    );
    expect(
      loadConfig({
        ...base,
        NOTIFICATION_SWEEP_INTERVAL_SECONDS: "0",
        PRIVACY_MAINTENANCE_INTERVAL_SECONDS: "60",
      }),
    ).toMatchObject({ notificationSweepIntervalMs: 0, privacyMaintenanceIntervalMs: 60_000 });
    // 0 still asks the system for a free port, as it did before these checks.
    expect(loadConfig({ ...base, PORT: "0" }).port).toBe(0);
    expect(() => loadConfig({ ...base, PORT: "65536" })).toThrow(
      /PORT must be a whole number from 0 to 65535/,
    );
    expect(() => loadConfig({ ...base, MCP_PORT: "0" })).toThrow(/MCP_PORT=0 needs MCP_INTERNAL_URL/);
    expect(
      loadConfig({ ...base, MCP_PORT: "0", MCP_INTERNAL_URL: "http://mcp:4100/mcp" }).assistantMcpUrl,
    ).toBe("http://mcp:4100/mcp");
    // Every invalid setting is named in one error, including the upload limit.
    expect(() =>
      loadConfig({ ...base, CALENDAR_SYNC_INTERVAL_SECONDS: "5m", UPLOAD_MAX_BYTES: "10MB" }),
    ).toThrow(/CALENDAR_SYNC_INTERVAL_SECONDS[\s\S]*UPLOAD_MAX_BYTES/);
    // A secret pasted into a numeric setting is never echoed.
    const pasted = "s3cr3t-0123456789abcdef0123456789";
    expect(() => loadConfig({ ...base, PORT: pasted })).toThrow(`got a ${pasted.length}-character value`);
    expect(() => loadConfig({ ...base, PORT: pasted })).not.toThrow(/s3cr3t/);
    expect(() => loadConfig({ ...base, UPLOAD_MAX_BYTES: "0" })).toThrow("UPLOAD_MAX_BYTES");
  });

  const names = [
    "PORT",
    "CALENDAR_SYNC_INTERVAL_SECONDS",
    "NOTIFICATION_SWEEP_INTERVAL_SECONDS",
    "PRIVACY_MAINTENANCE_INTERVAL_SECONDS",
    "ACCOUNTING_DISPATCH_INTERVAL_SECONDS",
    "API_TOKEN_READ_LIMIT_PER_MINUTE",
    "API_TOKEN_WRITE_LIMIT_PER_MINUTE",
    "SYNC_RETENTION_DAYS",
    "UPLOAD_MAX_BYTES",
    "MCP_PORT",
  ];
  const bad = ["5m", "1MB", "abc", "1e3", "0x10", "+7", "-1", "1.5", "99999999999"];

  it.each(names)("refuses malformed, negative, fractional and oversized %s at startup", (name) => {
    for (const value of bad)
      expect(() => loadConfig({ ...base, [name]: value }), `${name}=${value}`).toThrow(
        new RegExp(`${name} must be a whole number from \\d+ to \\d+`),
      );
  });

  it("refuses intervals Node's timers would cut to 1 ms", () => {
    for (const name of names.filter((n) => n.endsWith("_SECONDS")))
      expect(() => loadConfig({ ...base, [name]: "2147484" }), name).toThrow(name);
  });

  it("names every invalid setting in one error, without other values from the environment", () => {
    let message = "";
    try {
      loadConfig({
        ...base,
        CALENDAR_SYNC_INTERVAL_SECONDS: "5m",
        NOTIFICATION_SWEEP_INTERVAL_SECONDS: "-1",
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/^Invalid settings:/);
    expect(message).toContain(
      'CALENDAR_SYNC_INTERVAL_SECONDS must be a whole number from 60 to 2147483 (seconds); got "5m"',
    );
    expect(message).toContain(
      'NOTIFICATION_SWEEP_INTERVAL_SECONDS must be a whole number from 0 to 2147483 (seconds; 0 = off); got "-1"',
    );
    expect(message).not.toContain(long);
  });

  it("ignores MCP_PORT when MCP_INTERNAL_URL says where the MCP server is", () => {
    expect(
      loadConfig({ ...base, MCP_INTERNAL_URL: "http://mcp:4100/mcp", MCP_PORT: "bad" }).assistantMcpUrl,
    ).toBe("http://mcp:4100/mcp");
  });

  it("reads only the variables SERVICE_ENV.api lists for the API (so compose can pass them all)", () => {
    const read = new Set<string>();
    const recording = (values: NodeJS.ProcessEnv) =>
      new Proxy(values, {
        get: (target, key) => {
          if (typeof key === "string") read.add(key);
          return target[key as string];
        },
      });
    loadConfig(recording({ ...base }));
    // The branches that read more: S3 storage and Microsoft sign-in.
    loadConfig(
      recording({
        ...base,
        UPLOAD_STORAGE: "s3",
        S3_BUCKET: "bucket",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
        MICROSOFT_CLIENT_ID: "id",
        MICROSOFT_CLIENT_SECRET: "secret",
      }),
    );
    expect(read).toContain("S3_PREFIX");
    const listed = new Set<string>(SERVICE_ENV.api);
    expect([...read].filter((name) => !listed.has(name))).toEqual([]);
    for (const setting of Object.values(API_INT_SETTINGS))
      expect(listed.has(setting.name), setting.name).toBe(true);
  });
});
