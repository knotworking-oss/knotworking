import type { Database } from "@knotworking/db";
import { sql } from "drizzle-orm";

/** How long `/health/ready` waits for the database before it reports not ready. */
export const DEFAULT_READINESS_TIMEOUT_MS = 2_000;

/**
 * The readiness probe behind `GET /health/ready`: runs `SELECT 1` and resolves `true` when the
 * database answers within `timeoutMs`, `false` when it errors or is too slow.
 *
 * Probes that arrive while a check is still running share it, so a database that hangs (a
 * suspended hosted one, a full connection pool) never piles up one query per probe. Failures are
 * logged with a reason and, for database errors, the SQLSTATE only: connection errors can carry
 * host names and credentials, and the probe's caller is told nothing beyond `ok: false`.
 */
export function createReadinessCheck(
  db: Pick<Database, "execute">,
  timeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
) {
  let inFlight: Promise<boolean> | undefined;

  const check = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    try {
      const outcome = await Promise.race([db.execute(sql`select 1`).then(() => "ok" as const), timedOut]);
      if (outcome === "timeout") console.error("Readiness check failed", { reason: "timeout", timeoutMs });
      return outcome === "ok";
    } catch (err) {
      const code = err && typeof err === "object" && "cause" in err ? sqlState(err.cause) : sqlState(err);
      console.error("Readiness check failed", { reason: "error", sqlState: code });
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return (): Promise<boolean> => {
    inFlight ??= check().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };
}

function sqlState(err: unknown): string | undefined {
  const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}
