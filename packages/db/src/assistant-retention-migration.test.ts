import { newId } from "@knotworking/core";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { migrateDb } from "./migrate";
import { createDbBeforeMigration } from "./migration-test-utils";
import { workspaces } from "./schema";

it("gives existing workspaces the 30-day chat limit once, and keeps a later choice to switch it off", async () => {
  const handle = await createDbBeforeMigration("0180_assistant_retention");
  try {
    const { db } = handle;
    await db.execute(sql`insert into workspaces (id, slug, name) values (${newId()}, 'upgrade', 'Upgrade')`);
    await migrateDb(handle);
    const days = async () =>
      (await db.select({ days: workspaces.assistantRetentionDays }).from(workspaces)).map((w) => w.days);
    expect(await days()).toEqual([30]);
    await db.update(workspaces).set({ assistantRetentionDays: null });
    await migrateDb(handle);
    expect(await days()).toEqual([null]);
  } finally {
    await handle.close();
  }
}, 60_000);
