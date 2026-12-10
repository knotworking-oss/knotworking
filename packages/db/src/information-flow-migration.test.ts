import { newId } from "@knotworking/core";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";
import { notifications } from "./schema";

describe("information-flow migration", () => {
  it("skips historical inbox email while new notifications enter the durable queue", async () => {
    const handle = await createDbBeforeMigration("0055_module_information_flow");
    try {
      const userId = newId(),
        workspaceId = newId(),
        oldId = newId();
      await handle.db.execute(
        sql`insert into users (id, email, name) values (${userId}, 'upgrade@example.test', 'Upgrade')`,
      );
      await handle.db.execute(
        sql`insert into workspaces (id, slug, name) values (${workspaceId}, 'upgrade', 'Upgrade')`,
      );
      await handle.db.execute(
        sql`insert into notifications (id, workspace_id, user_id, type, data) values (${oldId}, ${workspaceId}, ${userId}, 'task_assigned', '{}')`,
      );
      await applyMigration(handle, "0055_module_information_flow");
      // Only columns that exist at 0055: later migrations add more (0163 adds facility_id).
      const queue = {
        emailState: notifications.emailState,
        emailAttempts: notifications.emailAttempts,
        emailLeaseToken: notifications.emailLeaseToken,
      };
      const [historical] = await handle.db
        .select(queue)
        .from(notifications)
        .where(eq(notifications.id, oldId));
      expect(historical?.emailState).toBe("skipped");
      const freshId = newId();
      await handle.db.execute(
        sql`insert into notifications (id, workspace_id, user_id, type, data) values (${freshId}, ${workspaceId}, ${userId}, 'task_assigned', '{"taskTitle":"New"}')`,
      );
      const [fresh] = await handle.db.select(queue).from(notifications).where(eq(notifications.id, freshId));
      expect(fresh).toMatchObject({ emailState: "pending", emailAttempts: 0, emailLeaseToken: null });
    } finally {
      await handle.close();
    }
  });
});
