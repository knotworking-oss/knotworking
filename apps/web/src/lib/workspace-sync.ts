import {
  backoffDelay,
  compareCursors,
  SYNC_CURSOR_EXPIRED,
  SyncStore,
  type SyncChange,
  type SyncFormat,
  type SyncPage,
  type SyncTables,
} from "@knotworking/core";
import type { Bootstrap } from "./api";
import { ApiError, browserApi, unwrap } from "./auth-client";
import { projectBootstrap, refetchOn, seedTables } from "./sync-model";
import { connectSyncPush, type PushStatus } from "./sync-push";

/** The web and desktop clients never need bodies from the log (docs/plans/sync-retention.md). */
export const SYNC_FORMAT = "summary" satisfies SyncFormat;

/** Changes that also re-render the server-rendered page, after the snapshot is fetched again. */
const rerenderOn: ReadonlySet<string> = new Set([
  "module_access",
  "workspace_modules",
  "token_action",
  "facility_access",
  "facility_scope",
  "facility",
]);

/**
 * One workspace's live data in the browser: a `SyncStore` seeded from the
 * server-rendered bootstrap, caught up through `/sync` and kept current by
 * server push (`/events`). Exposes a `Bootstrap`-shaped snapshot so components
 * read it the same way they read the server's.
 */
export class WorkspaceSync {
  readonly store: SyncStore;
  /** The latest full snapshot: source of the collections that aren't synced row by row (users, workspace). */
  private base: Bootstrap;
  private cache: { tables: SyncTables; base: Bootstrap; value: Bootstrap } | null = null;
  private listeners = new Set<() => void>();
  private changeListeners = new Set<(changes: readonly SyncChange[]) => void>();
  private refetching: Promise<void> | null = null;
  private refetchRequested = false;
  private recovering: Promise<void> | null = null;
  /** Recoveries since the last successful pull; a repeat expiry backs off instead of looping. */
  private expiries = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Counts snapshot resets, so an expiry reported for state a newer snapshot replaced is ignored. */
  private resets = 0;
  private countsRefresh: Promise<void> | null = null;
  private countsRequested = false;
  status: PushStatus = "connecting";

  constructor(
    private readonly slug: string,
    boot: Bootstrap,
    private readonly onLostAccess: () => void,
  ) {
    this.base = boot;
    this.store = new SyncStore({
      tables: seedTables(boot),
      cursor: boot.cursor,
      pull: (after) => this.fetchPage(after),
      onChanges: (changes) => {
        for (const listener of this.changeListeners) listener(changes);
        // Module and facility access also shape server-rendered pages (navigation, guards, the
        // facility reports), and an API access toggle is in no snapshot at all (only Settings → API
        // access shows it): all of them re-render those pages.
        const rerender = changes.some((c) => rerenderOn.has(c.entity));
        const cutoff = this.base.closedWindow?.cutoff;
        // An older task can return to the working set with its next edit. Fetch
        // unchanged label links and time entries that had been left out of the seed.
        const promoted =
          cutoff &&
          changes.some(
            (c) =>
              c.entity === "task" &&
              c.action === "upsert" &&
              typeof c.data?.createdAt === "string" &&
              c.data.createdAt < cutoff &&
              typeof c.data.updatedAt === "string" &&
              c.data.updatedAt >= cutoff &&
              !this.base.tasks.some((task) => task.id === c.entityId),
          );
        if (promoted || changes.some((c) => refetchOn.has(c.entity)))
          void this.refetch().then(() => rerender && this.onLostAccess());
        else if (rerender) this.onLostAccess();
        else if (
          cutoff &&
          changes.some(
            ({ entity }) =>
              entity === "task" ||
              entity === "task_label" ||
              entity === "time_entry" ||
              entity === "workflow_state" ||
              entity === "team",
          )
        )
          this.refreshCounts();
      },
    });
    this.store.subscribe(() => this.emit());
  }

  /** Reconcile full-history metrics without re-downloading the recent-task snapshot. */
  private refreshCounts() {
    this.countsRequested = true;
    this.countsRefresh ??= (async () => {
      try {
        do {
          this.countsRequested = false;
          const base = this.base;
          const cutoff = base.closedWindow?.cutoff;
          if (!cutoff) return;
          const counts = await unwrap(
            browserApi().v1.workspaces[":slug"].tasks.counts.$get({
              param: { slug: this.slug },
              query: { cutoff },
            }),
          );
          if (this.base === base) {
            this.base = { ...base, closedWindow: counts };
            this.emit();
          }
        } while (this.countsRequested);
      } catch (err) {
        this.failed(err);
      } finally {
        this.countsRefresh = null;
      }
    })();
  }

  getSnapshot = (): Bootstrap => {
    const tables = this.store.getSnapshot();
    if (this.cache?.tables !== tables || this.cache.base !== this.base) {
      this.cache = { tables, base: this.base, value: projectBootstrap(tables, this.base, this.store.cursor) };
    }
    return this.cache.value;
  };

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  onChanges(listener: (changes: readonly SyncChange[]) => void) {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * A server-rendered snapshot arrived (navigation, `router.refresh()`). Adopt
   * it unless we're already further along the log; pending edits stay on top.
   */
  adopt(boot: Bootstrap) {
    if (boot === this.base) return;
    if (compareCursors(boot.cursor, this.store.cursor) < 0) return;
    this.replace(boot);
  }

  /** Pulls `/sync` if `cursor` (from a nudge) is ahead of ours, or unconditionally without one. */
  pull = (cursor?: string) => {
    if (cursor && compareCursors(cursor, this.store.cursor) <= 0) return;
    // The cursor is known to be expired until recovery replaces it; recovery pulls when done.
    if (this.recovering || this.recoveryTimer) return;
    const resets = this.resets;
    this.store.pull().then(
      () => {
        this.expiries = 0;
      },
      (err) => this.failed(err, resets),
    );
  };

  /** Replaces confirmed state with a snapshot; pending edits stay on top. */
  private replace(boot: Bootstrap) {
    this.base = boot;
    this.resets++;
    this.store.reset(seedTables(boot), boot.cursor);
  }

  /** Connects server push. Returns a cleanup function. */
  connect() {
    return connectSyncPush({
      url: `/api/v1/workspaces/${encodeURIComponent(this.slug)}/events`,
      onPull: this.pull,
      onStatus: (status) => {
        this.status = status;
      },
    });
  }

  /** Reloads the full snapshot (e.g. members changed). A fresh snapshot always replaces ours. */
  refetch(): Promise<void> {
    this.refetchRequested = true;
    this.refetching ??= (async () => {
      try {
        do {
          this.refetchRequested = false;
          const boot = await this.fetchBootstrap();
          this.replace(boot);
          await this.store.pull();
        } while (this.refetchRequested);
      } catch (err) {
        this.failed(err);
      } finally {
        this.refetching = null;
      }
    })();
    return this.refetching;
  }

  /**
   * Recovers from an expired cursor (410 `sync_cursor_expired`): retention pruned history after
   * our cursor, so no pull can catch up (docs/plans/sync-retention.md). Fetches a fresh snapshot
   * with the same task window, replaces confirmed state with it (`SyncStore.reset`: pending
   * overlays and their client ids stay on top, and an acknowledged write is only dropped by a pull
   * that started after its ack), re-renders the server-rendered page so detail reads (documents,
   * tasks, comments, module pages) run again, then resumes pulling.
   *
   * Called after the failed pull settled, never awaited from inside one. Nothing is resent: the
   * cursor says nothing about which writes landed. Lost access during recovery redirects as usual.
   */
  private recover(): Promise<void> {
    this.recovering ??= (async () => {
      const expired = this.store.cursor;
      try {
        const boot = await this.fetchBootstrap();
        // Only completed recoveries count: a failed one pulls nothing, so it cannot loop.
        this.expiries++;
        // A snapshot that arrived meanwhile (navigation, refetch) and is further along wins.
        if (this.store.cursor === expired || compareCursors(boot.cursor, this.store.cursor) >= 0) {
          this.replace(boot);
        }
      } catch (err) {
        this.recovering = null;
        this.failed(err); // offline: the next nudge or poll pulls, gets 410 again and retries
        return;
      }
      this.recovering = null;
      this.onLostAccess();
      this.pull();
    })();
    return this.recovering;
  }

  private fetchBootstrap(): Promise<Bootstrap> {
    return unwrap(
      browserApi().v1.workspaces[":slug"].bootstrap.$get({
        param: { slug: this.slug },
        query: { taskWindow: "recent" },
      }),
    );
  }

  /**
   * One page of the log in the summary format: document, task, comment and attachment rows come
   * without their bodies (each replaces the whole row, so no older body lingers). Pages read
   * bodies through their own authorised endpoints (`getDocument`, `getTask`, the comment thread,
   * attachment lists), re-rendered on the invalidations below and in `module-invalidation.ts`.
   */
  private async fetchPage(after: string): Promise<SyncPage> {
    const page = await unwrap(
      browserApi().v1.workspaces[":slug"].sync.$get({
        param: { slug: this.slug },
        query: { after, format: SYNC_FORMAT },
      }),
    );
    return page as unknown as SyncPage;
  }

  /** `resets`: the snapshot generation the failed pull started from, when known. */
  private failed(err: unknown, resets = this.resets) {
    if (err instanceof ApiError && err.status === 410 && err.code === SYNC_CURSOR_EXPIRED) {
      // A newer snapshot already replaced the state whose cursor expired (and pulls from it).
      if (resets !== this.resets || this.recovering || this.recoveryTimer) return;
      if (this.expiries === 0) {
        void this.recover();
        return;
      }
      // Expired again straight after recovering (a snapshot still below the floor, a concurrent
      // prune): back off rather than loop through bootstrap, sync and page refreshes.
      this.recoveryTimer = setTimeout(
        () => {
          this.recoveryTimer = null;
          void this.recover();
        },
        backoffDelay(this.expiries - 1, { base: 1000, max: 60_000 }),
      );
      return;
    }
    // Signed out, removed from the workspace, or the workspace now requires two-factor sign-in:
    // let the server-rendered page redirect.
    if (err instanceof ApiError && ([401, 404].includes(err.status) || err.code === "two_factor_required"))
      this.onLostAccess();
    // Anything else (offline, API restarting) is retried by the next nudge or poll.
  }

  private emit() {
    for (const listener of [...this.listeners]) listener();
  }
}
