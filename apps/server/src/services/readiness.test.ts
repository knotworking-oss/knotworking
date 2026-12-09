import { afterEach, describe, expect, it, vi } from "vitest";
import { createReadinessCheck } from "./readiness";

const fakeDb = (execute: () => Promise<unknown>) => ({ execute: vi.fn(execute) }) as never;

describe("createReadinessCheck", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is ready when the database answers", async () => {
    const db = fakeDb(async () => ({ rows: [{ "?column?": 1 }] }));
    expect(await createReadinessCheck(db)()).toBe(true);
  });

  it("is not ready when the query fails, and logs only the SQLSTATE", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = Object.assign(new Error("connect to db.example:5432 as synthetic-user failed"), {
      code: "57P03",
    });
    const db = fakeDb(async () => {
      throw failure;
    });
    expect(await createReadinessCheck(db)()).toBe(false);
    expect(log.mock.calls).toEqual([["Readiness check failed", { reason: "error", sqlState: "57P03" }]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("synthetic-user");
  });

  it("is not ready when the database is slower than the timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(() => new Promise(() => {}));
    const ready = createReadinessCheck(db, 50)();
    await vi.advanceTimersByTimeAsync(50);
    expect(await ready).toBe(false);
  });

  it("shares one query between probes that overlap, then checks afresh", async () => {
    let answer!: () => void;
    const execute = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const check = createReadinessCheck({ execute } as never, 10_000);
    const first = check();
    const second = check();
    expect(execute).toHaveBeenCalledTimes(1);
    answer();
    expect(await Promise.all([first, second])).toEqual([true, true]);

    const third = check();
    answer();
    expect(await third).toBe(true);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("reads the SQLSTATE from a wrapped driver error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(async () => {
      throw Object.assign(new Error("Failed query: select 1"), { cause: { code: "57P03" } });
    });
    expect(await createReadinessCheck(db)()).toBe(false);
    expect(log.mock.calls).toEqual([["Readiness check failed", { reason: "error", sqlState: "57P03" }]]);
  });

  it("falls back to the error's own SQLSTATE when its cause has none", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = fakeDb(async () => {
      throw Object.assign(new Error("failed"), { code: "08006", cause: undefined });
    });
    expect(await createReadinessCheck(db)()).toBe(false);
    expect(log.mock.calls).toEqual([["Readiness check failed", { reason: "error", sqlState: "08006" }]]);
  });

  it("keeps one query pending after a probe times out, and later probes share it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let answer!: () => void;
    const execute = vi.fn(() => new Promise<void>((resolve) => (answer = resolve)));
    const check = createReadinessCheck({ execute } as never, 50);

    const first = check();
    await vi.advanceTimersByTimeAsync(50);
    expect(await first).toBe(false);

    const second = check();
    await vi.advanceTimersByTimeAsync(0);
    expect(execute).toHaveBeenCalledTimes(1);
    answer();
    expect(await second).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
