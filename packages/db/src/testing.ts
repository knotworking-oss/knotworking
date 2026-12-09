import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { openAsBlob } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { verifyPassword } from "better-auth/crypto";
import { createPgliteHandle, type DbHandle } from "./client";
import { migrateDb } from "./migrate";
import { seed } from "./seed";

export const testDbTemplateEnv = "KNOTWORKING_VITEST_DB_TEMPLATE";

const nativeDateNow = Date.now;

/** Calendar day key (local + UTC) used to verify a cached seed snapshot still matches today's clock. */
function testDbDateKey(now = new Date()): string {
  return `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}|${now.toISOString().slice(0, 10)}`;
}

/**
 * Fast test-only password hasher/verifier for `makeApp` and test seeding.
 * Never used in production (`apps/server/src/index.ts` uses Better Auth's default scrypt).
 * Falls back to Better Auth's real scrypt `verifyPassword` for any account hashed with `createPasswordUser`.
 */
const TEST_HASH_PREFIX = "test-sha256:";

export const testPassword = {
  async hash(password: string): Promise<string> {
    const salt = randomBytes(8).toString("hex");
    const digest = createHash("sha256").update(`${salt}:${password}`).digest("hex");
    return `${TEST_HASH_PREFIX}${salt}:${digest}`;
  },
  async verify({ hash, password }: { hash: string; password: string }): Promise<boolean> {
    if (!hash.startsWith(TEST_HASH_PREFIX)) return verifyPassword({ hash, password });
    const rest = hash.slice(TEST_HASH_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep === -1) return false;
    const salt = rest.slice(0, sep);
    const expected = Buffer.from(rest.slice(sep + 1), "hex");
    const actual = createHash("sha256").update(`${salt}:${password}`).digest();
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  },
};

/** A portable snapshot of the migrated schema, with no demo data. */
export async function dumpTestDbTemplate(): Promise<Blob> {
  const client = new PGlite();
  const handle = createPgliteHandle(client);
  try {
    await migrateDb(handle);
    return await client.dumpDataDir("none");
  } finally {
    await handle.close();
  }
}

let template: Promise<Blob> | undefined;

function testDbTemplate(): Promise<Blob> {
  const path = process.env[testDbTemplateEnv];
  template ??= (path ? openAsBlob(path) : dumpTestDbTemplate()).catch((error) => {
    template = undefined;
    throw error;
  });
  return template;
}

interface PooledPglite {
  client: PGlite;
  /** SQL to restore seeded rows & sequences in one pass, built once per worker/day. */
  restoreSeedSql: string | null;
  /** Calendar day key when `_seed_snap` was built. */
  seededDateKey: string | null;
  dirty: boolean;
}

// Keep at most 2 warm PGlite instances per worker (covers tests that open a second DB concurrently
// while bounding WASM memory). Any forgotten handles are auto-returned by `closeActiveTestDbs()`.
const MAX_IDLE_PGLITE = 2;
const idlePool: PooledPglite[] = [];
const activeHandles = new Set<DbHandle>();

/** Closes any test DB handles still open in this worker (guards against tests without `afterAll`). */
export async function closeActiveTestDbs(): Promise<void> {
  await Promise.all([...activeHandles].map((h) => h.close()));
}

const quoteIdent = (name: string) => `"${name.replaceAll('"', '""')}"`;

const CLEAR_PUBLIC_SQL = `
  DO $$
  DECLARE
    tbl text;
    has_row boolean;
    seq text;
  BEGIN
    FOR tbl IN
      SELECT c.relname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r' AND pg_relation_size(c.oid) > 0
    LOOP
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I LIMIT 1)', tbl) INTO has_row;
      IF has_row THEN
        EXECUTE format('DELETE FROM public.%I', tbl);
      END IF;
    END LOOP;
    FOR seq IN
      SELECT sequencename FROM pg_sequences WHERE schemaname = 'public'
    LOOP
      EXECUTE format('ALTER SEQUENCE public.%I RESTART', seq);
    END LOOP;
  END $$;
`;

async function bootPooledPglite(): Promise<PooledPglite> {
  const client = new PGlite({ loadDataDir: await testDbTemplate() });
  await client.waitReady;
  return {
    client,
    restoreSeedSql: null,
    seededDateKey: null,
    dirty: false,
  };
}

/** Clears every non-empty table in `public` without TRUNCATE CASCADE's 200-table relation rewrite. */
async function clearPublic(pooled: PooledPglite): Promise<void> {
  await pooled.client.exec(`
    RESET ALL;
    BEGIN;
    SET LOCAL session_replication_role = 'replica';
    ${CLEAR_PUBLIC_SQL}
    COMMIT;
  `);
}

async function buildSeedSnapshot(pooled: PooledPglite): Promise<void> {
  const dateKey = testDbDateKey();
  const handle = createPgliteHandle(pooled.client);
  await seed(handle.db, { hashPassword: testPassword.hash });

  const candidates = await pooled.client.query<{ relname: string }>(`
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND pg_relation_size(c.oid) > 0
    ORDER BY c.relname
  `);
  const nonEmpty: string[] = [];
  await pooled.client.exec(`DROP SCHEMA IF EXISTS _seed_snap CASCADE; CREATE SCHEMA _seed_snap;`);
  for (const { relname: tbl } of candidates.rows) {
    const check = await pooled.client.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM public.${quoteIdent(tbl)} LIMIT 1) AS exists`,
    );
    if (check.rows[0]?.exists) {
      nonEmpty.push(tbl);
      await pooled.client.exec(
        `CREATE TABLE _seed_snap.${quoteIdent(tbl)} AS TABLE public.${quoteIdent(tbl)}`,
      );
    }
  }
  const seqRows = await pooled.client.query<{ sequencename: string }>(
    `SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`,
  );
  const seqResets: string[] = [];
  for (const { sequencename } of seqRows.rows) {
    const state = await pooled.client.query<{ last_value: string; is_called: boolean }>(
      `SELECT last_value::text, is_called FROM public.${quoteIdent(sequencename)}`,
    );
    const row = state.rows[0];
    if (row) {
      seqResets.push(
        `SELECT setval('public.${sequencename.replaceAll("'", "''")}', ${row.last_value}, ${row.is_called ? "true" : "false"});`,
      );
    }
  }
  const inserts = nonEmpty
    .map(
      (tbl) =>
        `INSERT INTO public.${quoteIdent(tbl)} OVERRIDING SYSTEM VALUE SELECT * FROM _seed_snap.${quoteIdent(tbl)};`,
    )
    .join("\n");
  pooled.restoreSeedSql = `${inserts}\n${seqResets.join("\n")}`;
  pooled.seededDateKey = dateKey;
}

function createGuardedHandle(pooled: PooledPglite): DbHandle {
  let closed = false;
  const closedError = () => new Error("PGlite is closed");
  const guardedClient = new Proxy(pooled.client, {
    get(target, prop, receiver) {
      if (prop === "closed") return closed || target.closed;
      if (prop === "ready") return !closed && target.ready;
      if (prop === "query" || prop === "exec" || prop === "transaction") {
        const fn = Reflect.get(target, prop, target);
        return (...args: unknown[]) => {
          if (closed) return Promise.reject(closedError());
          return (fn as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const base = createPgliteHandle(guardedClient);
  const handle: DbHandle = {
    db: base.db,
    driver: "pglite",
    close: async () => {
      if (closed) return;
      closed = true;
      activeHandles.delete(handle);
      pooled.dirty = true;
      if (pooled.client.closed || idlePool.length >= MAX_IDLE_PGLITE) {
        if (!pooled.client.closed) await pooled.client.close();
      } else {
        idlePool.push(pooled);
      }
    },
  };
  activeHandles.add(handle);
  return handle;
}

/** Fresh, migrated (and optionally seeded) in-memory database for tests. */
export async function createTestDb(options: { seed?: boolean } = {}): Promise<DbHandle> {
  const pooled = idlePool.pop() ?? (await bootPooledPglite());
  try {
    const liveClock = Date.now === nativeDateNow;
    const canRestore = Boolean(
      options.seed && liveClock && pooled.restoreSeedSql && pooled.seededDateKey === testDbDateKey(),
    );
    if (canRestore) {
      await pooled.client.exec(`
        RESET ALL;
        BEGIN;
        SET LOCAL session_replication_role = 'replica';
        ${pooled.dirty ? CLEAR_PUBLIC_SQL : ""}
        ${pooled.restoreSeedSql}
        COMMIT;
      `);
      pooled.dirty = false;
    } else {
      if (pooled.dirty) {
        await clearPublic(pooled);
        pooled.dirty = false;
      }
      if (options.seed) {
        if (liveClock) {
          await buildSeedSnapshot(pooled);
        } else {
          // Fake timers: seed directly against the caller's fake clock.
          const raw = createPgliteHandle(pooled.client);
          await seed(raw.db, { hashPassword: testPassword.hash });
        }
      }
    }
    return createGuardedHandle(pooled);
  } catch (error) {
    if (!pooled.client.closed) await pooled.client.close();
    throw error;
  }
}
