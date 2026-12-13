import { SYNC_CURSOR_EXPIRED, type SyncChange, type SyncPage } from "@knotworking/core";

/**
 * `/sync` answered 410 `sync_cursor_expired`: retention (`SYNC_RETENTION_DAYS`,
 * docs/plans/sync-retention.md) pruned history after the cursor, and the response names the floor.
 */
export class SyncReplayExpired extends Error {
  constructor(readonly floor: string) {
    super(`Sync history is pruned up to cursor ${floor}`);
  }
}

/**
 * The floor from a 410 `sync_cursor_expired` response; null for any other response, including a
 * malformed one or a floor of 0 (which no pruned log can have), so callers treat it as a failure.
 */
export function expiredFloor(res: { status: number; body: any }): string | null {
  if (res.status !== 410 || res.body?.error?.code !== SYNC_CURSOR_EXPIRED) return null;
  const floor = res.body?.error?.details?.floor;
  if ((typeof floor !== "string" && typeof floor !== "number") || !/^\d+$/.test(String(floor))) return null;
  return BigInt(floor) > 0n ? String(floor) : null;
}

/**
 * Replay the entire retained log: redaction can leave an empty page with a later cursor and more
 * to read. On a pruned database `fetchPage("0")` throws `SyncReplayExpired` and the replay starts
 * from the floor instead, which returns every retained change.
 */
export async function* replaySync(
  fetchPage: (after: string) => Promise<SyncPage>,
): AsyncGenerator<SyncChange> {
  let after = "0";
  while (true) {
    let page: SyncPage;
    try {
      page = await fetchPage(after);
    } catch (err) {
      // Restart from the floor once: only the first request may expire, and the floor is > 0.
      if (!(err instanceof SyncReplayExpired) || after !== "0" || BigInt(err.floor) <= 0n) throw err;
      after = err.floor;
      continue;
    }
    yield* page.changes;
    if (!page.hasMore) return;
    if (BigInt(page.cursor) <= BigInt(after)) throw new Error("Sync replay cursor did not advance");
    after = page.cursor;
  }
}
