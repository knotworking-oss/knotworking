import { getTable, SYNC_CURSOR_EXPIRED, upsertRow, type SyncChange, type SyncPage } from "@knotworking/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bootstrap } from "./api";

/** Scripted `/sync` and `/bootstrap` responses: each call takes the next handler. */
const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message = code,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    syncCalls: [] as string[],
    bootCalls: [] as unknown[],
    sync: [] as Array<(after: string) => Promise<unknown>>,
    boot: [] as Array<() => Promise<unknown>>,
  };
});
vi.mock("./auth-client", () => ({
  ApiError: api.ApiError,
  unwrap: (value: unknown) => value,
  browserApi: () => ({
    v1: {
      workspaces: {
        ":slug": {
          sync: {
            $get: ({ query }: { query: { after: string } }) => {
              api.syncCalls.push(query.after);
              const next = api.sync.shift();
              return next
                ? next(query.after)
                : Promise.resolve({ changes: [], cursor: query.after, hasMore: false });
            },
          },
          bootstrap: {
            $get: ({ query }: { query: unknown }) => {
              api.bootCalls.push(query);
              const next = api.boot.shift();
              if (!next) throw new Error("unexpected bootstrap");
              return next();
            },
          },
        },
      },
    },
  }),
}));

const { WorkspaceSync } = await import("./workspace-sync");

const at = "2026-12-13T00:00:00.000Z";
const task = (id: string, title: string) => ({
  id,
  workspaceId: "w1",
  teamId: "team",
  title,
  stateId: "s1",
  sortOrder: "a0",
  createdAt: at,
  updatedAt: at,
  deletedAt: null,
});
const boot = (cursor: string, tasks: ReturnType<typeof task>[]) =>
  ({ cursor, documents: [], tasks, taskLabels: [], workflowStates: [] }) as unknown as Bootstrap;
const expired = () => Promise.reject(new api.ApiError(410, SYNC_CURSOR_EXPIRED));
const page = (cursor: string, changes: SyncChange[] = []): Promise<SyncPage> =>
  Promise.resolve({ changes, cursor, hasMore: false });
const upsert = (id: string, row: ReturnType<typeof task>): SyncChange => ({
  id,
  entity: "task",
  entityId: row.id,
  action: "upsert",
  data: row,
  actorId: "u1",
  createdAt: at,
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
const titles = (live: InstanceType<typeof WorkspaceSync>) =>
  [...getTable(live.store.getSnapshot(), "task").values()].map((t) => t.title).sort();

beforeEach(() => {
  api.syncCalls.length = 0;
  api.bootCalls.length = 0;
  api.sync.length = 0;
  api.boot.length = 0;
});

describe("expired sync cursor recovery", () => {
  it("bootstraps again with the same task window, replaces confirmed state, refreshes the page and resumes", async () => {
    const refresh = vi.fn();
    const live = new WorkspaceSync("acme", boot("5", [task("old", "Stale")]), refresh);
    api.sync.push(expired, () => page("21", [upsert("21", task("new", "After"))]));
    api.boot.push(() => Promise.resolve(boot("20", [task("fresh", "Fresh")])));

    live.pull();
    await vi.waitFor(() => expect(live.store.cursor).toBe("21"));
    expect(api.bootCalls).toEqual([{ taskWindow: "recent" }]);
    expect(api.syncCalls).toEqual(["5", "20"]);
    expect(titles(live)).toEqual(["After", "Fresh"]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(live.getSnapshot().cursor).toBe("21");
  });

  it("keeps pending edits on top of the recovered snapshot and never resends them", async () => {
    const live = new WorkspaceSync("acme", boot("5", []), () => {});
    const send = vi.fn(() => new Promise<never>(() => {}));
    void live.store.mutate({ apply: (t) => upsertRow(t, "task", task("draft", "Draft")), send });
    api.sync.push(expired);
    api.boot.push(() => Promise.resolve(boot("20", [task("fresh", "Fresh")])));

    live.pull();
    await vi.waitFor(() => expect(api.syncCalls).toEqual(["5", "20"]));
    await vi.waitFor(() => expect(live.store.cursor).toBe("20"));
    expect(titles(live)).toEqual(["Draft", "Fresh"]);
    expect(live.store.pendingCount).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("retries after an interrupted recovery without losing state", async () => {
    const live = new WorkspaceSync("acme", boot("5", [task("old", "Stale")]), () => {});
    api.sync.push(expired, expired);
    api.boot.push(
      () => Promise.reject(new TypeError("offline")),
      () => Promise.resolve(boot("30", [])),
    );

    live.pull();
    await vi.waitFor(() => expect(api.bootCalls).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Still the old replica: nothing replaced it, nothing pulled past it.
    expect(live.store.cursor).toBe("5");
    expect(titles(live)).toEqual(["Stale"]);

    live.pull(); // the next nudge or poll
    await vi.waitFor(() => expect(live.store.cursor).toBe("30"));
    expect(api.syncCalls).toEqual(["5", "5", "30"]);
    expect(titles(live)).toEqual([]);
  });

  it("acknowledges a write that landed mid-recovery only after a pull from the new snapshot", async () => {
    const live = new WorkspaceSync("acme", boot("5", []), () => {});
    const bootstrap = deferred<Bootstrap>();
    const sent = deferred<{ id: string }>();
    const nextPull = deferred<SyncPage>();
    api.sync.push(expired);
    api.boot.push(() => bootstrap.promise);

    const writing = live.store.mutate({
      apply: (t) => upsertRow(t, "task", task("mine", "Mine")),
      send: () => sent.promise,
    });
    live.pull();
    await vi.waitFor(() => expect(api.bootCalls).toHaveLength(1));
    // The server accepts the write while the snapshot is being fetched; its own pull still hits
    // the expired cursor and must not count as confirming it.
    api.sync.push(expired);
    sent.resolve({ id: "mine" });
    await writing;
    await vi.waitFor(() => expect(api.syncCalls).toEqual(["5", "5"]));
    expect(live.store.pendingCount).toBe(1);

    // The snapshot predates the write; the pull after it carries the write's change.
    api.sync.push(() => nextPull.promise);
    bootstrap.resolve(boot("20", []));
    await vi.waitFor(() => expect(api.syncCalls).toEqual(["5", "5", "20"]));
    expect(live.store.pendingCount).toBe(1);
    expect(titles(live)).toEqual(["Mine"]);
    nextPull.resolve({ changes: [upsert("21", task("mine", "Mine"))], cursor: "21", hasMore: false });
    await vi.waitFor(() => expect(live.store.pendingCount).toBe(0));
    expect(titles(live)).toEqual(["Mine"]);
    expect(live.store.cursor).toBe("21");
  });

  it("hands lost access during recovery to the page without replacing state", async () => {
    const lost = vi.fn();
    const live = new WorkspaceSync("acme", boot("5", [task("old", "Stale")]), lost);
    api.sync.push(expired);
    api.boot.push(() => Promise.reject(new api.ApiError(404, "not_found")));

    live.pull();
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(live.store.cursor).toBe("5");
    expect(api.syncCalls).toEqual(["5"]);
  });

  it("coalesces expirations into one recovery and skips pulls from the expired cursor meanwhile", async () => {
    const live = new WorkspaceSync("acme", boot("5", []), () => {});
    const bootstrap = deferred<Bootstrap>();
    api.sync.push(expired);
    api.boot.push(() => bootstrap.promise);
    live.pull();
    await vi.waitFor(() => expect(api.bootCalls).toHaveLength(1));
    live.pull("9"); // a nudge during recovery
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api.syncCalls).toEqual(["5"]);
    bootstrap.resolve(boot("20", []));
    await vi.waitFor(() => expect(live.store.cursor).toBe("20"));
    await vi.waitFor(() => expect(api.syncCalls).toEqual(["5", "20"]));
    expect(api.bootCalls).toHaveLength(1);
  });

  it("backs off when a recovered snapshot is still below the floor instead of looping", async () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn();
      const live = new WorkspaceSync("acme", boot("5", []), refresh);
      // Every pull expires; each bootstrap returns a cursor that is still too old.
      api.sync.push(expired, expired, expired);
      api.boot.push(
        () => Promise.resolve(boot("6", [])),
        () => Promise.resolve(boot("7", [])),
      );
      live.pull();
      await vi.advanceTimersByTimeAsync(0);
      // One immediate recovery, then its pull expired again: nothing more until the backoff.
      expect(api.bootCalls).toHaveLength(1);
      expect(api.syncCalls).toEqual(["5", "6"]);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(400);
      expect(api.bootCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.bootCalls).toHaveLength(2);
      expect(api.syncCalls).toEqual(["5", "6", "7"]);
      // A successful pull clears the streak.
      await vi.advanceTimersByTimeAsync(60_000);
      live.pull();
      await vi.advanceTimersByTimeAsync(0);
      expect(live.store.cursor).toBe("7");
    } finally {
      vi.useRealTimers();
    }
  });
});
