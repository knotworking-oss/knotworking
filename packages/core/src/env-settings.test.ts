import { describe, expect, it } from "vitest";
import {
  API_INT_SETTINGS,
  describeIntSetting,
  MAX_TIMER_MS,
  MAX_TIMER_SECONDS,
  MCP_INT_SETTINGS,
  readIntSetting,
  readIntSettings,
  WEB_INT_SETTINGS,
  type IntSetting,
} from "./env-settings";

const interval: IntSetting = {
  name: "SWEEP_SECONDS",
  unit: "seconds",
  default: 900,
  min: 0,
  max: MAX_TIMER_SECONDS,
  zero: "off",
};
const size: IntSetting = { name: "BODY_BYTES", unit: "bytes", default: 1000, min: 1024, max: 4096 };
const read = (setting: IntSetting, value: string | undefined) =>
  readIntSetting({ [setting.name]: value }, setting);

describe("readIntSetting", () => {
  it("gives the default when unset, empty or whitespace", () => {
    expect(readIntSetting({}, interval)).toBe(900);
    for (const blank of [undefined, "", "   ", "\t"]) expect(read(interval, blank)).toBe(900);
  });

  it("accepts plain whole numbers in range, trimmed", () => {
    expect(read(interval, "60")).toBe(60);
    expect(read(interval, " 120 ")).toBe(120);
    expect(read(interval, "007")).toBe(7);
    expect(read(size, "1024")).toBe(1024);
    expect(read(size, "4096")).toBe(4096);
  });

  it.each(["5m", "1MB", "abc", "1e3", "0x10", "0b1", "+7", "1_000", "1,000", "Infinity", "NaN", "1 0"])(
    "refuses the malformed value %j",
    (value) => {
      expect(() => read(interval, value)).toThrow(/^SWEEP_SECONDS must be a whole number from 0 to 2147483/);
    },
  );

  it("refuses negative and fractional values", () => {
    for (const value of ["-1", "-0", "1.5", "60.0", ".5"])
      expect(() => read(interval, value)).toThrow("SWEEP_SECONDS");
  });

  it("refuses values outside the range, including intervals beyond Node's timer limit", () => {
    expect(read(interval, String(MAX_TIMER_SECONDS))).toBe(MAX_TIMER_SECONDS);
    expect(MAX_TIMER_SECONDS * 1000).toBeLessThanOrEqual(MAX_TIMER_MS);
    expect(() => read(interval, String(MAX_TIMER_SECONDS + 1))).toThrow("SWEEP_SECONDS");
    expect(() => read(interval, "99999999999999999999")).toThrow("SWEEP_SECONDS");
    expect(() => read(size, "1023")).toThrow(/BODY_BYTES must be a whole number from 1024 to 4096 \(bytes\)/);
    expect(() => read(size, "4097")).toThrow("BODY_BYTES");
  });

  it("only accepts 0 where the setting says what it means", () => {
    expect(read(interval, "0")).toBe(0);
    expect(() => read(size, "0")).toThrow("BODY_BYTES");
    expect(() => read({ ...interval, zero: undefined }, "5")).toThrow(/must say what 0 means/);
  });

  it("names the variable, range, unit and meaning of 0, and never echoes a long value", () => {
    expect(() => read(interval, "5m")).toThrow(
      'SWEEP_SECONDS must be a whole number from 0 to 2147483 (seconds; 0 = off); got "5m"',
    );
    const message = (() => {
      try {
        read(interval, "s".repeat(40));
      } catch (error) {
        return (error as Error).message;
      }
    })();
    // A secret pasted into the wrong variable is reported by length only.
    expect(message).toContain("got a 40-character value");
    expect(message).not.toContain("sss");
    // Short typos are still shown in full.
    expect(() => read(interval, "1048576.5")).toThrow('got "1048576.5"');
  });
});

describe("readIntSettings", () => {
  it("reads every setting", () => {
    expect(readIntSettings({ SWEEP_SECONDS: "30" }, { interval, size })).toEqual({
      interval: 30,
      size: 1000,
    });
  });

  it("reports every invalid setting in one error", () => {
    expect(() => readIntSettings({ SWEEP_SECONDS: "5m", BODY_BYTES: "1MB" }, { interval, size })).toThrow(
      /^Invalid settings:\n- SWEEP_SECONDS must .*"5m"\n- BODY_BYTES must .*"1MB"$/,
    );
    expect(() => readIntSettings({ BODY_BYTES: "1MB" }, { interval, size })).toThrow(/^BODY_BYTES must/);
  });
});

describe("the settings tables", () => {
  const all = [
    ...Object.values(API_INT_SETTINGS),
    ...Object.values(MCP_INT_SETTINGS),
    ...Object.values(WEB_INT_SETTINGS),
  ];

  it("have defaults inside their ranges and say what 0 means wherever it is allowed", () => {
    for (const setting of all) {
      expect(setting.default, setting.name).toBeGreaterThanOrEqual(setting.min);
      expect(setting.default, setting.name).toBeLessThanOrEqual(setting.max);
      expect(Number.isSafeInteger(setting.max), setting.name).toBe(true);
      if (setting.min === 0) expect(setting.zero, setting.name).toBeTruthy();
      expect(readIntSetting({}, setting)).toBe(setting.default);
    }
  });

  it("keep every interval within Node's timer limit once converted to milliseconds", () => {
    for (const setting of all.filter((s) => s.unit === "seconds"))
      expect(setting.max * 1000, setting.name).toBeLessThanOrEqual(MAX_TIMER_MS);
  });

  it("keep the existing defaults", () => {
    expect(
      Object.fromEntries(
        [...Object.values(API_INT_SETTINGS), ...Object.values(MCP_INT_SETTINGS)].map((s) => [
          s.name,
          [s.default, s.min, s.max],
        ]),
      ),
    ).toEqual({
      PORT: [4000, 0, 65535],
      MCP_PORT: [4100, 0, 65535],
      API_TOKEN_READ_LIMIT_PER_MINUTE: [600, 0, 1_000_000],
      API_TOKEN_WRITE_LIMIT_PER_MINUTE: [120, 0, 1_000_000],
      CALENDAR_SYNC_INTERVAL_SECONDS: [300, 60, MAX_TIMER_SECONDS],
      NOTIFICATION_SWEEP_INTERVAL_SECONDS: [900, 0, MAX_TIMER_SECONDS],
      PRIVACY_MAINTENANCE_INTERVAL_SECONDS: [3600, 60, MAX_TIMER_SECONDS],
      ACCOUNTING_DISPATCH_INTERVAL_SECONDS: [300, 0, MAX_TIMER_SECONDS],
      UPLOAD_MAX_BYTES: [10 * 1024 * 1024, 1, 1024 * 1024 * 1024],
      SYNC_RETENTION_DAYS: [0, 0, 36_500],
      DATABASE_POOL_SIZE: [10, 1, 1000],
      MCP_MAX_BODY_BYTES: [1_000_000, 1024, 100_000_000],
      MCP_MAX_BATCH: [10, 1, 100],
      MCP_RATE_LIMIT_PER_MINUTE: [120, 0, 1_000_000],
    });
  });

  it("describe their ranges", () => {
    expect(describeIntSetting(API_INT_SETTINGS.calendarSyncIntervalSeconds)).toBe(
      "from 60 to 2147483 (seconds)",
    );
    expect(describeIntSetting(API_INT_SETTINGS.syncRetentionDays)).toBe(
      "from 0 to 36500 (days; 0 = off, keep all history)",
    );
  });
});
