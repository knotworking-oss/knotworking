import { newId } from "@knotworking/core";
import { sql as dsql, type SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { DbHandle } from "./client";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";

const TAG = "0163_facility_foundation";

const rows = async <T>(handle: DbHandle, query: SQL) =>
  ((await handle.db.execute(query)) as unknown as { rows: T[] }).rows;

/** Legacy rows, written with SQL against the schema as it was before the migration. */
async function legacyWorkspace(handle: DbHandle, slug: string, facilityCodes: string[]) {
  const workspaceId = newId();
  await handle.db.execute(
    dsql`INSERT INTO workspaces (id, slug, name) VALUES (${workspaceId}, ${slug}, ${`Ws ${slug}`})`,
  );
  const facilityIds: string[] = [];
  for (const code of facilityCodes) {
    const id = newId();
    facilityIds.push(id);
    await handle.db.execute(
      dsql`INSERT INTO facilities (id, workspace_id, code, name) VALUES (${id}, ${workspaceId}, ${code}, ${code})`,
    );
  }
  return { workspaceId, facilityIds };
}

async function legacyMember(handle: DbHandle, workspaceId: string, role: string) {
  const userId = newId();
  const memberId = newId();
  await handle.db.execute(
    dsql`INSERT INTO users (id, email, name) VALUES (${userId}, ${`${userId}@example.test`}, 'Person')`,
  );
  await handle.db.execute(
    dsql`INSERT INTO workspace_members (id, workspace_id, user_id, role) VALUES (${memberId}, ${workspaceId}, ${userId}, ${role})`,
  );
  return { userId, memberId };
}

describe("0163 facility foundation migration", () => {
  it("gives every workspace a primary facility, keeps everyone's visibility and drops report grants", async () => {
    const handle = await createDbBeforeMigration(TAG);
    try {
      const empty = await legacyWorkspace(handle, "empty", []);
      const single = await legacyWorkspace(handle, "single", ["LEEDS"]);
      const three = await legacyWorkspace(handle, "three", ["A", "B", "C"]);
      // One facility with an assigned location and line; three with only some of them assigned.
      const location = newId();
      await handle.db.execute(
        dsql`INSERT INTO stock_locations (id, workspace_id, name) VALUES (${location}, ${single.workspaceId}, 'Store')`,
      );
      await handle.db.execute(
        dsql`INSERT INTO facility_stock_locations (location_id, facility_id) VALUES (${location}, ${single.facilityIds[0]})`,
      );
      const granted = await legacyMember(handle, three.workspaceId, "member");
      const ungranted = await legacyMember(handle, three.workspaceId, "member");
      const guest = await legacyMember(handle, three.workspaceId, "guest");
      await handle.db.execute(
        dsql`INSERT INTO facility_view_grants (facility_id, member_id) VALUES (${three.facilityIds[1]}, ${granted.memberId})`,
      );
      await handle.db.execute(
        dsql`INSERT INTO sync_changes (workspace_id, entity, entity_id, action) VALUES (${three.workspaceId}, 'task', ${newId()}, 'upsert')`,
      );

      await applyMigration(handle, TAG);

      const facilities = await rows<{
        workspace_id: string;
        id: string;
        code: string;
        name: string;
        kind: string;
        status: string;
        revision: number;
      }>(
        handle,
        dsql`SELECT workspace_id, id, code, name, kind, status, revision FROM facilities ORDER BY code`,
      );
      const of = (workspaceId: string) => facilities.filter((f) => f.workspace_id === workspaceId);
      // A workspace without facilities gets MAIN, named after the workspace; others keep theirs.
      expect(of(empty.workspaceId)).toEqual([
        expect.objectContaining({
          code: "MAIN",
          name: "Ws empty",
          kind: "other",
          status: "active",
          revision: 1,
        }),
      ]);
      expect(of(single.workspaceId).map((f) => f.id)).toEqual(single.facilityIds);
      expect(of(three.workspaceId).map((f) => f.id)).toEqual(three.facilityIds);

      const primaries = new Map(
        (
          await rows<{ id: string; primary_facility_id: string }>(
            handle,
            dsql`SELECT id, primary_facility_id FROM workspaces`,
          )
        ).map((w) => [w.id, w.primary_facility_id]),
      );
      expect(primaries.get(empty.workspaceId)).toBe(of(empty.workspaceId)[0]!.id);
      expect(primaries.get(single.workspaceId)).toBe(single.facilityIds[0]);
      // The oldest facility (UUIDv7, so the first created) is the primary.
      expect(primaries.get(three.workspaceId)).toBe(three.facilityIds[0]);

      // Everyone keeps every facility, guests included: nobody loses visibility.
      const scopes = await rows<{ user_id: string; facility_scope: string }>(
        handle,
        dsql`SELECT user_id, facility_scope FROM workspace_members WHERE workspace_id = ${three.workspaceId}`,
      );
      expect(new Set(scopes.map((s) => s.facility_scope))).toEqual(new Set(["all"]));
      expect(scopes.map((s) => s.user_id).sort()).toEqual(
        [granted.userId, ungranted.userId, guest.userId].sort(),
      );
      expect(await rows(handle, dsql`SELECT 1 FROM member_facility_access`)).toEqual([]);
      expect(await rows(handle, dsql`SELECT to_regclass('public.facility_view_grants') AS t`)).toEqual([
        { t: null },
      ]);
      // Assignments stay, old sync rows stay unscoped.
      expect(await rows(handle, dsql`SELECT location_id FROM facility_stock_locations`)).toEqual([
        { location_id: location },
      ]);
      expect(await rows(handle, dsql`SELECT facility_id FROM sync_changes`)).toEqual([{ facility_id: null }]);
    } finally {
      await handle.close();
    }
  });

  it("gives a workspace created afterwards its MAIN facility, also from raw SQL", async () => {
    const handle = await createDbBeforeMigration(TAG);
    try {
      await applyMigration(handle, TAG);
      const id = newId();
      await handle.db.execute(
        dsql`INSERT INTO workspaces (id, slug, name) VALUES (${id}, 'later', 'Later Ltd')`,
      );
      const [workspace] = await rows<{ primary_facility_id: string }>(
        handle,
        dsql`SELECT primary_facility_id FROM workspaces WHERE id = ${id}`,
      );
      expect(
        await rows(handle, dsql`SELECT id, code, name FROM facilities WHERE workspace_id = ${id}`),
      ).toEqual([{ id: workspace!.primary_facility_id, code: "MAIN", name: "Later Ltd" }]);
      // An id given by the insert is used for the facility.
      const given = newId();
      const second = newId();
      await handle.db.execute(
        dsql`INSERT INTO workspaces (id, slug, name, primary_facility_id) VALUES (${second}, 'given', 'Given', ${given})`,
      );
      expect(await rows(handle, dsql`SELECT id FROM facilities WHERE workspace_id = ${second}`)).toEqual([
        { id: given },
      ]);
      // The primary must exist: the deferred key refuses a dangling one at commit.
      await expect(
        handle.db.transaction(async (tx) => {
          await tx.execute(dsql`UPDATE workspaces SET primary_facility_id = ${newId()} WHERE id = ${id}`);
        }),
      ).rejects.toThrow();
      // Deleting a workspace takes its facilities with it.
      await handle.db.execute(dsql`DELETE FROM workspaces WHERE id = ${id}`);
      expect(await rows(handle, dsql`SELECT 1 FROM facilities WHERE workspace_id = ${id}`)).toEqual([]);
    } finally {
      await handle.close();
    }
  });
});
