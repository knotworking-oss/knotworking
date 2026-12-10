import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { retailSaleKeys, workspaces } from "./schema";

it("upgrades an existing workspace through the retail migration and scopes line IDs by workspace and source", async () => {
  const handle = await createDbBeforeMigration("0149_retail");
  try {
    // Raw SQL: the current schema has columns that later migrations add.
    const first = { id: newId() };
    const second = { id: newId() };
    await handle.db.execute(sql`
      insert into workspaces (id, slug, name)
      values (${first.id}, 'old-retail', 'Pre-retail'), (${second.id}, 'other-retail', 'Other')
    `);
    expect(await handle.db.execute(sql`select to_regclass('retail_records') as name`)).toEqual(
      expect.objectContaining({ rows: [{ name: null }] }),
    );
    await migrateDb(handle);
    await migrateDb(handle);
    const key = { workspaceId: first.id, externalId: "1", source: "till", fingerprint: "original" };
    await handle.db
      .insert(retailSaleKeys)
      .values([key, { ...key, workspaceId: second.id }, { ...key, source: "secondary" }]);
    await expect(
      handle.db.insert(retailSaleKeys).values({ ...key, fingerprint: "changed" }),
    ).rejects.toThrow();
    await handle.db.delete(workspaces).where(eq(workspaces.id, first.id));
    expect(await handle.db.select().from(retailSaleKeys)).toEqual([{ ...key, workspaceId: second.id }]);
  } finally {
    await handle.close();
  }
}, 120_000);
