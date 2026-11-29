import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/pglite/migrator";
import { expect, it } from "vitest";
import { createDb } from "./client";
import { migrateDb, migrationsFolder } from "./migrate";
import { retailSaleKeys, workspaces } from "./schema";

it("upgrades an existing workspace through the retail migration and scopes line IDs by workspace and source", async () => {
  const previous = await mkdtemp(join(tmpdir(), "knotworking-pre-retail-"));
  const handle = createDb("memory://");
  try {
    await cp(migrationsFolder, previous, { recursive: true });
    const journalPath = join(previous, "meta", "_journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { tag: string }[] };
    const retail = journal.entries.findIndex((entry) => entry.tag.endsWith("_retail"));
    expect(retail).toBeGreaterThan(0);
    journal.entries = journal.entries.slice(0, retail);
    await writeFile(journalPath, JSON.stringify(journal));

    await migrate(handle.db as never, { migrationsFolder: previous });
    const [first, second] = await handle.db
      .insert(workspaces)
      .values([
        { slug: "old-retail", name: "Pre-retail" },
        { slug: "other-retail", name: "Other" },
      ])
      .returning({ id: workspaces.id });
    expect(await handle.db.execute(sql`select to_regclass('retail_records') as name`)).toEqual(
      expect.objectContaining({ rows: [{ name: null }] }),
    );
    await migrateDb(handle);
    await migrateDb(handle);
    const key = { workspaceId: first!.id, externalId: "1", source: "till", fingerprint: "original" };
    await handle.db
      .insert(retailSaleKeys)
      .values([key, { ...key, workspaceId: second!.id }, { ...key, source: "secondary" }]);
    await expect(
      handle.db.insert(retailSaleKeys).values({ ...key, fingerprint: "changed" }),
    ).rejects.toThrow();
    await handle.db.delete(workspaces).where(eq(workspaces.id, first!.id));
    expect(await handle.db.select().from(retailSaleKeys)).toEqual([{ ...key, workspaceId: second!.id }]);
  } finally {
    await handle.close();
    await rm(previous, { recursive: true, force: true });
  }
}, 120_000);
