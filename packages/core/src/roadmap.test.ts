import { describe, expect, it } from "vitest";
import { assignedMinutes, mondayIndex, roadmapWorkloadQuerySchema } from "./roadmap";

describe("roadmap workload", () => {
  it("allocates whole minutes consistently across clipped ranges and a DST weekend", () => {
    const start = "2026-10-23";
    const end = "2026-10-26";
    expect(assignedMinutes(401, start, end, start, "2026-10-24")).toBe(200);
    expect(assignedMinutes(401, start, end, "2026-10-25", end)).toBe(201);
    expect(assignedMinutes(401, start, end, "2026-10-18", "2026-10-22")).toBe(0);
    expect(assignedMinutes(401, start, end, "2026-10-27", "2026-10-31")).toBe(0);
    expect(mondayIndex(end)).toBe(0);
  });

  it("validates an inclusive date range of at most thirteen weeks", () => {
    const range = { teamId: "10101010-1010-4010-8010-101010101010", from: "2026-11-02" };
    expect(roadmapWorkloadQuerySchema.safeParse({ ...range, to: "2027-01-31" }).success).toBe(true);
    expect(roadmapWorkloadQuerySchema.safeParse({ ...range, to: "2027-02-01" }).success).toBe(false);
    expect(roadmapWorkloadQuerySchema.safeParse({ ...range, to: "2026-11-01" }).success).toBe(false);
  });
});
