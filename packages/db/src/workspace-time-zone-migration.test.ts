import { newId } from "@knotworking/core";
import { sql as dsql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { applyMigration, createDbBeforeMigration } from "./migration-test-utils";

const TAG = "0037_workspace_time_zone";

describe("0037 workspace time zone migration", () => {
  it("carries over valid zones in canonical spelling and drops fixed-offset ones", async () => {
    const handle = await createDbBeforeMigration(TAG);
    try {
      const saved: Record<string, string | null> = {
        "America/New_York": "America/New_York",
        "europe/paris": "Europe/Paris",
        utc: "UTC",
        "Etc/UTC": "UTC",
        GMT: "Europe/London",
        EST: "Europe/London",
        CET: "Europe/London",
        "+01:00": "Europe/London",
        "Etc/GMT+1": "Europe/London",
        "Not/AZone": "Europe/London",
        none: "Europe/London", // no attendance settings row at all
      };
      const ids = new Map<string, string>();
      let n = 0;
      for (const zone of Object.keys(saved)) {
        const id = newId();
        ids.set(zone, id);
        await handle.db.execute(
          dsql`INSERT INTO workspaces (id, slug, name) VALUES (${id}, ${`tz-${n++}`}, 'Tz')`,
        );
        if (zone === "none") continue;
        await handle.db.execute(dsql`
          INSERT INTO attendance_settings
            (workspace_id, time_zone, rounding_minutes, break_minutes, max_shift_hours, payroll_format, visitor_retention_months)
          VALUES (${id}, ${zone}, 0, 0, 12, 'csv', 12)`);
      }

      await applyMigration(handle, TAG);

      for (const [zone, expected] of Object.entries(saved)) {
        const result = await handle.db.execute(
          dsql`SELECT time_zone FROM workspaces WHERE id = ${ids.get(zone)!}`,
        );
        const rows = (result as unknown as { rows: { time_zone: string }[] }).rows;
        expect([zone, rows[0]?.time_zone]).toEqual([zone, expected]);
      }
    } finally {
      await handle.close();
    }
  });
});
