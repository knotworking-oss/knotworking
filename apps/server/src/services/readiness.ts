import type { Database } from "@knotworking/db";
import { sql } from "drizzle-orm";

/** How long `/health/ready` waits for the database before it reports not ready. */
export const DEFAULT_READINESS_TIMEOUT_MS = 2_000;

/**
 * The readiness probe behind `GET /health/ready`: runs `SELECT 1` and resolves `true` when the
 * database answers within `timeoutMs`, `false` when it errors or is too slow.
 *
 * At most one `SELECT 1` is pending at a time. Probes that arrive while it runs share it, even
 * after an earlier probe has given up on it: the query can't be cancelled, so a database that hangs
 * (a suspended hosted one, a full connection pool) would otherwise collect one query per probe.
 * Each probe still answers within `timeoutMs`. Failures are logged with a reason and, for database
 * errors, the SQLSTATE only: connection errors can carry host names and credentials, and the
 * probe's caller is told nothing beyond `ok: false`.
 */
export function createReadinessCheck(
  db: Pick<Database, "execute">,
  timeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
) {
  let pending: Promise<boolean> | undefined;

  const query = (): Promise<boolean> => {
    // The executor runs now, so the query starts with the first probe and a synchronous throw rejects.
    pending ??= new Promise((resolve) => resolve(db.execute(sql`select 1`)))
      .then(
        () => true,
        (err: unknown) => {
          // Drizzle wraps driver errors, so the SQLSTATE is usually on `cause`.
          const cause = err && typeof err === "object" && "cause" in err ? err.cause : undefined;
          console.error("Readiness check failed", {
            reason: "error",
            sqlState: sqlState(cause) ?? sqlState(err),
          });
          return false;
        },
      )
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  return async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const outcome = await Promise.race([query(), timedOut]);
      if (outcome === "timeout") console.error("Readiness check failed", { reason: "timeout", timeoutMs });
      return outcome === true;
    } finally {
      clearTimeout(timer);
    }
  };
}

function sqlState(err: unknown): string | undefined {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}
