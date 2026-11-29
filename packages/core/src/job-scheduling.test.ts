import { describe, expect, it } from "vitest";
import { jobSchedulePreviewSchema, planJobSchedule } from "./job-scheduling";
import { workingCalendar } from "./production-calendar";

const monday = "2026-11-30";
const tuesday = "2026-12-01";
const wednesday = "2026-12-02";
const thursday = "2026-12-03";
const range = { from: monday, to: thursday };
const centre = { id: "machine", code: "M1", hoursPerDay: 8, stations: 1, active: true };
type Card = Parameters<typeof planJobSchedule>[1][number];
const card = (id: string, fields: Partial<Card> = {}): Card => ({
  id,
  name: id,
  batchId: id,
  batchCode: id,
  position: 1,
  plannedOn: monday,
  batchOpen: true,
  centreId: centre.id,
  lineId: null,
  status: "pending",
  scheduledOn: null,
  minutes: 300,
  ...fields,
});
const days = (plan: ReturnType<typeof planJobSchedule>) => plan.proposals.map((p) => [p.id, p.day]);

describe("job schedule", () => {
  it("flags an existing date before the batch plan and keeps successors blocked", () => {
    const plan = planJobSchedule(
      range,
      [
        card("cut", { batchId: "batch", plannedOn: tuesday, scheduledOn: monday }),
        card("weld", { batchId: "batch", plannedOn: tuesday, position: 2 }),
      ],
      [centre],
      [],
      workingCalendar([]),
    );
    expect(plan.proposals).toEqual([]);
    expect(plan.issues).toMatchObject([
      { id: "cut", existing: true, reason: expect.stringContaining("before the batch") },
      { id: "weld", existing: false, reason: expect.stringContaining("Waiting for cut") },
    ]);
  });

  it("keeps assignments, checks individual stations, and sequences a batch across days off", () => {
    const plan = planJobSchedule(
      range,
      [
        card("fixed-one", { scheduledOn: monday, status: "completed", batchOpen: false }),
        card("fixed-two", { scheduledOn: monday }),
        card("cut", { batchId: "batch" }),
        card("weld", { batchId: "batch", position: 2 }),
      ],
      [{ ...centre, stations: 2 }],
      [],
      workingCalendar([{ date: tuesday, reason: "Maintenance", lineId: null }]),
    );
    // Monday has 360 aggregate minutes free, but each station has just 180.
    expect(days(plan)).toEqual([
      ["cut", wednesday],
      ["weld", thursday],
    ]);
    expect(plan.issues).toEqual([]);
  });

  it("respects shift windows, overnight overlaps and unresolved dependencies", () => {
    const line = {
      id: "line",
      active: true,
      hoursPerDay: 8,
      shifts: [
        { name: "Night", weekdays: [1], startMinute: 1320, endMinute: 1560 },
        { name: "Early", weekdays: [2, 3], startMinute: 0, endMinute: 120 },
      ],
    };
    const plan = planJobSchedule(
      range,
      [
        card("night", { lineId: line.id, minutes: 240, scheduledOn: monday }),
        card("early", { lineId: line.id, minutes: 60, plannedOn: tuesday }),
        card("missing", { batchId: "next", minutes: 0 }),
        card("dependent", { batchId: "next", position: 2 }),
      ],
      [centre],
      [line],
      workingCalendar([]),
    );
    expect(days(plan)).toEqual([["early", wednesday]]);
    expect(plan.issues).toMatchObject([
      { id: "missing", reason: expect.stringContaining("estimated duration") },
      { id: "dependent", reason: expect.stringContaining("Waiting for missing") },
    ]);
  });

  it("checks existing shifts across the end of the planning window", () => {
    const line = {
      id: "line",
      active: true,
      hoursPerDay: 8,
      shifts: [
        { name: "Night", weekdays: [1], startMinute: 1320, endMinute: 1560 },
        { name: "Early", weekdays: [2], startMinute: 0, endMinute: 120 },
      ],
    };
    const plan = planJobSchedule(
      { from: monday, to: monday },
      [
        card("night", { lineId: line.id, minutes: 240 }),
        card("early", { lineId: line.id, minutes: 120, plannedOn: tuesday, scheduledOn: tuesday }),
      ],
      [centre],
      [line],
      workingCalendar([]),
    );
    expect(plan.proposals).toEqual([]);
    expect(plan.issues).toMatchObject([{ id: "night", existing: false }]);
  });

  it("skips line closures and protects active work with unknown capacity", () => {
    const other = { ...centre, id: "other" };
    const plan = planJobSchedule(
      range,
      [
        card("active", { status: "in_progress" }),
        card("waiting"),
        card("line-job", { centreId: other.id, lineId: "line", minutes: 60 }),
      ],
      [centre, other],
      [{ id: "line", active: true, hoursPerDay: 8, shifts: [] }],
      workingCalendar([{ date: monday, reason: null, lineId: "line" }]),
    );
    expect(days(plan)).toEqual([["line-job", tuesday]]);
    expect(plan.issues).toMatchObject([
      { id: "active", existing: true },
      { id: "waiting", existing: false, reason: expect.stringContaining("in-progress work") },
    ]);
  });

  it("flags existing overloads and preserves earlier dates for prerequisites", () => {
    const plan = planJobSchedule(
      range,
      [
        card("overload", { scheduledOn: monday, minutes: 500 }),
        card("prerequisite", { batchId: "assembly" }),
        card("fixed", { batchId: "assembly", position: 2, scheduledOn: tuesday }),
        card("independent"),
      ],
      [centre],
      [],
      workingCalendar([]),
    );
    expect(days(plan)).toEqual([["independent", wednesday]]);
    expect(plan.issues).toMatchObject([
      { id: "overload", reason: expect.stringContaining("exceeds") },
      { id: "prerequisite", reason: expect.stringContaining("existing assignment for fixed") },
      { id: "fixed", reason: expect.stringContaining("earlier valid date") },
    ]);
  });

  it("bounds the date range", () => {
    expect(jobSchedulePreviewSchema.safeParse(range).success).toBe(true);
    expect(jobSchedulePreviewSchema.safeParse({ from: monday, to: "2026-12-31" }).success).toBe(false);
    expect(jobSchedulePreviewSchema.safeParse({ from: tuesday, to: monday }).success).toBe(false);
  });
});
