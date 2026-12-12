import { newId } from "@knotworking/core";
import { attendanceRollCalls, createDb, migrateDb, users, workspaces } from "@knotworking/db";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { endRollCall } from "./services/attendance";

describe.skipIf(!process.env.TEST_POSTGRES_URL)("attendance on Postgres", () => {
  it("retains the first roll call closure when another close is already waiting", async () => {
    const main = createDb(process.env.TEST_POSTGRES_URL);
    const url = new URL(process.env.TEST_POSTGRES_URL!);
    const applicationName = `roll-call-${newId()}`;
    url.searchParams.set("application_name", applicationName);
    const second = createDb(url.toString());
    const workspaceId = newId();
    const actorId = newId();
    const callId = newId();
    let close: Promise<unknown> | undefined;

    try {
      await migrateDb(main);
      await main.db.insert(users).values({ id: actorId, email: `${actorId}@example.test`, name: "Marshal" });
      const [workspace] = await main.db
        .insert(workspaces)
        .values({ id: workspaceId, slug: `attendance-${workspaceId}`, name: "Attendance test" })
        .returning();
      await main.db.insert(attendanceRollCalls).values({
        id: callId,
        facilityId: workspace!.primaryFacilityId,
        workspaceId,
        kind: "drill",
        startedAt: new Date(),
        startedBy: actorId,
      });

      await main.db.transaction(async (tx) => {
        await tx
          .update(attendanceRollCalls)
          .set({ endedAt: new Date(), endedBy: actorId, notes: "First closure" })
          .where(eq(attendanceRollCalls.id, callId));
        close = endRollCall(second.db, workspaceId, actorId, callId, "Second closure");
        void close.catch(() => {});
        await vi.waitFor(async () => {
          const rows = await main.db.execute(
            sql`select pid from pg_stat_activity
                where application_name = ${applicationName} and wait_event_type = 'Lock'`,
          );
          expect(Array.isArray(rows) ? rows.length : 0).toBe(1);
        });
      });

      await expect(close).rejects.toMatchObject({ code: "roll_call_ended" });
      const [call] = await main.db
        .select()
        .from(attendanceRollCalls)
        .where(eq(attendanceRollCalls.id, callId));
      expect(call?.notes).toBe("First closure");
    } finally {
      await close?.catch(() => {});
      try {
        await main.db.delete(workspaces).where(eq(workspaces.id, workspaceId));
        await main.db.delete(users).where(eq(users.id, actorId));
      } finally {
        await second.close();
        await main.close();
      }
    }
  }, 30_000);
});
