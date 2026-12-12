import { AsyncLocalStorage } from "node:async_hooks";
import { facilityIdsQuery, type FacilityAccess } from "@knotworking/core";
import { setWorkspaceLockHook, type Executor } from "@knotworking/db";
import { createMiddleware } from "hono/factory";
import type { WorkspaceEnv } from "../env";
import { assertGroupWrite } from "../services/production-facilities";
import { badRequest } from "../errors";
import { narrowFacilityAccess, assertFacilityAccess } from "./facilities";

/**
 * Facility checks that hold until the write commits.
 *
 * A route checks the facility of the record it acts on before the service opens its transaction.
 * The record can move in between (its line is reassigned, its batch is moved to another line), and
 * the write would then commit at a facility the caller can't write at. So each check a route makes
 * is remembered for the request, and run again inside the write's transaction as soon as it takes
 * the workspace lock (`lockWorkspaceLog`, which every write that records sync changes takes, and
 * which reassignments take too): after that nothing can move the record until the commit.
 */

/** Where a record is: its facility, `null` for a group record; throws 404 when it doesn't exist. */
export type FacilityLookup = (db: Executor, workspaceId: string, id: string) => Promise<string | null>;

interface Check {
  lookup: FacilityLookup;
  id: string;
  level: "read" | "write";
  what: string;
}

interface Scope {
  workspaceId: string;
  access: FacilityAccess;
  checks: Check[];
  /** Transactions already checked (the lock is taken again by `recordChanges`). */
  done: WeakSet<object>;
}

const scopes = new AsyncLocalStorage<Scope>();

/** Access for services in a facilityRecheckScope. Fail closed if a route forgot the scope. */
export function requestFacilityAccess(workspaceId: string) {
  const scope = scopes.getStore();
  if (!scope || scope.workspaceId !== workspaceId) throw new Error("Missing facility request scope");
  return scope.access;
}

/** Checks `access` at the record's facility (`at` on the production routes). */
export async function checkFacilityOf(
  db: Executor,
  workspaceId: string,
  access: FacilityAccess,
  { lookup, id, level, what }: Check,
) {
  const facilityId = await lookup(db, workspaceId, id);
  if (facilityId === null) {
    if (level === "write") assertGroupWrite(access);
    return;
  }
  assertFacilityAccess(access, facilityId, level, what);
}

/** Remembers a check the route made, to repeat it inside the write's transaction. */
export function recheckInTransaction(check: Check) {
  scopes.getStore()?.checks.push(check);
}

/**
 * Runs `fn` with its own set of remembered checks for `access`. The workspace middleware wraps each
 * request in one (`facilityRecheckScope`); tests call it directly.
 */
export function withFacilityRechecks<T>(workspaceId: string, access: FacilityAccess, fn: () => Promise<T>) {
  return scopes.run({ workspaceId, access, checks: [], done: new WeakSet() }, fn);
}

export const facilityRecheckScope = createMiddleware<WorkspaceEnv>((c, next) =>
  withFacilityRechecks(c.var.workspace.id, c.var.facilities, next),
);

/** Apply the switcher only to reads. A selection never grants access or changes write caps. */
export const facilityReadSelection = createMiddleware<WorkspaceEnv>((c, next) => {
  if (c.req.method !== "GET" || c.req.query("facilityIds") === undefined) return next();
  const selection = facilityIdsQuery.safeParse(c.req.query("facilityIds"));
  if (!selection.success) throw badRequest("Choose valid facilities");
  return withFacilityRechecks(
    c.var.workspace.id,
    narrowFacilityAccess(c.var.facilities, selection.data),
    next,
  );
});

setWorkspaceLockHook(async (tx, workspaceId) => {
  const scope = scopes.getStore();
  if (!scope || scope.workspaceId !== workspaceId || scope.checks.length === 0 || scope.done.has(tx)) return;
  scope.done.add(tx);
  for (const check of scope.checks) await checkFacilityOf(tx, workspaceId, scope.access, check);
});
